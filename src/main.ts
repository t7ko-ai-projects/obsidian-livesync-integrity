import { Notice, Platform, Plugin } from "obsidian";
import { runIntegrityCheck } from "./check";
import {
	hasProblems,
	confirmMismatches,
	mismatchCount,
	mismatchKeys,
	unconfirmedCount,
	type IntegrityReport,
} from "./compare";
import { isAutoDigestDue, markDigestSeen, noteDigestShown } from "./digest";
import { runDigest } from "./digest-run";
import { readLiveSyncCredentials } from "./livesync-credentials";
import { compileExclusions, emptyHashCache, isValidDeviceId } from "./manifest";
import {
	DESKTOP_TICK_MS,
	effectiveQuietMinutes,
	isRunDue,
	MOBILE_TICK_MS,
} from "./schedule";
import {
	DEFAULT_SETTINGS,
	DEVICE_ID_STORAGE_KEY,
	generateDeviceId,
	type IntegritySettings,
} from "./settings";
import { BaselineRecordedModal, DigestModal } from "./ui/digest-modal";
import { ReportModal } from "./ui/report-modal";
import { IntegritySettingTab } from "./ui/settings-tab";

const MINUTE = 60_000;
/** A remote manifest older than this many intervals is stale. */
const STALE_INTERVALS = 3;
/** Wait after load before the daily digest scans, so the vault is indexed. */
const DIGEST_DELAY_MS = 30_000;
/** How the automatic digest waits for a running check or for LiveSync. */
const DIGEST_RETRY_MS = 5_000;
const DIGEST_MAX_WAIT_MS = 10 * MINUTE;

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => window.setTimeout(resolve, ms));
}

/** Never hash the configuration folder, whatever the user's patterns say. */
function configFolderPattern(configDir: string): RegExp {
	const escaped = configDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	return new RegExp(`^${escaped}/`);
}

export default class LiveSyncIntegrityPlugin extends Plugin {
	settings: IntegritySettings = { ...DEFAULT_SETTINGS };
	/** Device-local (Obsidian local storage), never in data.json. */
	deviceId = "";
	private statusBar: HTMLElement | null = null;
	private running = false;
	private runningKind: "check" | "digest" | null = null;
	/** Last vault change; plugin load counts as one, so startup sync settles. */
	private lastChangeAt = Date.now();
	/** Failure text of the last scheduled run, shown once until it changes. */
	private lastScheduledFailure = "";
	/** The automatic digest is waiting or scanning; scheduled checks hold. */
	private digestPending = false;
	/** File hashes of the last scan: the check refreshes it with a full scan,
	 * the digest rereads only files whose size or mtime changed. */
	private readonly hashCache = emptyHashCache();
	/** Callbacks for open windows that show the running state. */
	private readonly listeners = new Set<() => void>();

	async onload(): Promise<void> {
		await this.loadSettings();
		this.deviceId = this.loadDeviceId();
		this.statusBar = this.addStatusBarItem();
		this.statusBar.addClass("t7li-status");
		this.statusBar.setAttribute("aria-label", "Open the integrity report");
		this.registerDomEvent(this.statusBar, "click", () => this.showReport());
		this.updateStatusBar();

		this.addCommand({
			id: "run-check",
			name: "Run integrity check now",
			callback: () => void this.runCheck(true),
		});
		this.addCommand({
			id: "show-report",
			name: "Show integrity report",
			callback: () => this.showReport(),
		});
		this.addCommand({
			id: "show-digest",
			name: "Show daily digest",
			callback: () => void this.showDigest(true),
		});
		this.addSettingTab(new IntegritySettingTab(this.app, this));

		this.app.workspace.onLayoutReady(() => {
			if (isAutoDigestDue(this.settings, Date.now())) {
				this.digestPending = true;
				window.setTimeout(
					() => void this.showDigest(false),
					DIGEST_DELAY_MS,
				);
			}
			const touch = () => {
				this.lastChangeAt = Date.now();
			};
			this.registerEvent(this.app.vault.on("create", touch));
			this.registerEvent(this.app.vault.on("modify", touch));
			this.registerEvent(this.app.vault.on("delete", touch));
			this.registerEvent(this.app.vault.on("rename", touch));
			this.registerInterval(
				window.setInterval(
					() => void this.tick(),
					Platform.isMobile ? MOBILE_TICK_MS : DESKTOP_TICK_MS,
				),
			);
			// Android freezes timers in the background; check when we return.
			this.registerDomEvent(document, "visibilitychange", () => {
				if (document.visibilityState === "visible") {
					void this.tick();
				}
			});
			// Do not wait for the first tick: on a phone the app may be gone
			// by then. On desktop the quiet period still applies.
			void this.tick();
		});
	}

	async loadSettings(): Promise<void> {
		const stored =
			(await this.loadData()) as Partial<IntegritySettings> | null;
		this.settings = { ...DEFAULT_SETTINGS, ...(stored ?? {}) };
	}

	async saveSettings(): Promise<void> {
		await this.saveData(this.settings);
	}

	/** Read the device id from local storage; regenerate anything invalid. */
	private loadDeviceId(): string {
		const stored: unknown = this.app.loadLocalStorage(
			DEVICE_ID_STORAGE_KEY,
		);
		if (isValidDeviceId(stored)) {
			return stored;
		}
		const fresh = generateDeviceId();
		this.app.saveLocalStorage(DEVICE_ID_STORAGE_KEY, fresh);
		return fresh;
	}

	/** Scheduled run when due, backed off after failures, and the vault quiet. */
	private async tick(): Promise<void> {
		const s = this.settings;
		if (!s.scheduleEnabled || this.running || this.digestPending) {
			return;
		}
		const state = {
			...s,
			quietMinutes: effectiveQuietMinutes(
				s.quietMinutes,
				Platform.isMobile,
			),
			lastChangeAt: this.lastChangeAt,
		};
		if (isRunDue(state, Date.now())) {
			await this.runCheck(false);
		}
	}

	async runCheck(manual: boolean): Promise<void> {
		if (this.running) {
			if (manual) {
				new Notice("Integrity check is already running");
			}
			return;
		}
		const creds = readLiveSyncCredentials(this.app);
		if (!creds.ok) {
			if (manual) {
				new Notice(`Integrity check skipped: ${creds.reason}`, 10_000);
			}
			return;
		}
		const { regexes, invalid } = compileExclusions(
			this.settings.excludePatterns,
		);
		regexes.push(configFolderPattern(this.app.vault.configDir));
		if (invalid.length > 0 && manual) {
			new Notice(
				`Ignoring invalid exclusion pattern(s): ${invalid.join(", ")}`,
			);
		}
		this.setRunning("check");
		this.settings.lastAttemptAt = Date.now();
		await this.saveSettings();
		this.setStatus("Integrity: running");
		const progress = manual
			? new Notice("Integrity check: starting", 0)
			: null;
		try {
			const intervalMs = this.settings.intervalHours * 60 * MINUTE;
			const report = await runIntegrityCheck(this.app, creds.creds, {
				deviceId: this.deviceId,
				deviceName: this.settings.deviceName,
				exclusions: regexes,
				graceMs: this.settings.graceMinutes * MINUTE,
				staleMs: STALE_INTERVALS * intervalMs,
				previouslySeen: this.settings.seenManifests,
				hashCache: this.hashCache,
				onProgress: (message) =>
					progress?.setMessage(`Integrity check: ${message}`),
			});
			this.lastScheduledFailure = "";
			await this.storeReport(report, manual);
		} catch (error) {
			const message =
				error instanceof Error ? error.message : String(error);
			if (manual || message !== this.lastScheduledFailure) {
				new Notice(`Integrity check failed: ${message}`, 10_000);
			}
			if (!manual) {
				this.lastScheduledFailure = message;
			}
			this.settings.lastFailure = { at: Date.now(), message };
			await this.saveSettings();
			this.updateStatusBar();
		} finally {
			progress?.hide();
			this.setRunning(null);
		}
	}

	private async storeReport(
		report: IntegrityReport,
		manual: boolean,
	): Promise<void> {
		const s = this.settings;
		const seenNow = mismatchKeys(report);
		confirmMismatches(
			report,
			new Set([...s.lastSeenMismatchKeys, ...s.knownMismatchKeys]),
		);
		const keys = mismatchKeys(report);
		const known = new Set(s.knownMismatchKeys);
		const fresh = keys.filter((k) => !known.has(k));
		s.lastRunAt = report.createdAt;
		s.lastReport = report;
		s.lastFailure = null;
		s.knownMismatchKeys = keys;
		s.lastSeenMismatchKeys = seenNow;
		for (const device of report.devices) {
			const before = s.seenManifests[device.deviceId] ?? 0;
			s.seenManifests[device.deviceId] = Math.max(
				before,
				device.manifestCreatedAt,
			);
		}
		await this.saveSettings();
		this.updateStatusBar();
		const total = mismatchCount(report);
		const unconfirmed = unconfirmedCount(report);
		if (manual) {
			new Notice(
				`Integrity check done: ${total} mismatch(es) across ${report.devices.length} other device(s)` +
					(unconfirmed ? `, ${unconfirmed} unconfirmed` : "") +
					(report.errors.length
						? `, ${report.errors.length} problem(s)`
						: ""),
			);
		} else if (fresh.length > 0 && s.notifyOnNewMismatch) {
			new Notice(
				`LiveSync integrity: ${fresh.length} new mismatch(es). Open the integrity report.`,
				15_000,
			);
		}
	}

	/** Scan, diff against the baseline, show the modal. The baseline moves only
	 * on the first run (nothing to show yet) or when the user marks the digest
	 * as seen; closing the window leaves it alone. */
	async showDigest(manual: boolean): Promise<void> {
		try {
			await this.showDigestInner(manual);
		} finally {
			if (!manual && this.digestPending) {
				this.digestPending = false;
				this.notify();
				void this.tick();
			}
		}
	}

	/** The automatic show waits (bounded) for a running check to end and for
	 * LiveSync to be ready, instead of giving up silently at start-up. */
	private async showDigestInner(manual: boolean): Promise<void> {
		const deadline = Date.now() + DIGEST_MAX_WAIT_MS;
		let creds = readLiveSyncCredentials(this.app);
		while (
			!manual &&
			(this.running || !creds.ok) &&
			Date.now() < deadline
		) {
			await sleep(DIGEST_RETRY_MS);
			creds = readLiveSyncCredentials(this.app);
		}
		if (this.running) {
			new Notice(
				manual
					? "Integrity check is already running; try again later"
					: "Daily digest skipped: the integrity check is still running. Use the Show daily digest command later.",
				10_000,
			);
			return;
		}
		if (!creds.ok) {
			new Notice(`Daily digest skipped: ${creds.reason}`, 10_000);
			return;
		}
		const { regexes } = compileExclusions(this.settings.excludePatterns);
		regexes.push(configFolderPattern(this.app.vault.configDir));
		this.setRunning("digest");
		const progress = manual
			? new Notice("Daily digest: starting", 0)
			: null;
		try {
			const result = await runDigest(this.app, creds.creds, {
				deviceId: this.deviceId,
				exclusions: regexes,
				baseline: this.settings.digestBaseline,
				hashCache: this.hashCache,
				onProgress: (message) =>
					progress?.setMessage(`Daily digest: ${message}`),
			});
			const since = this.settings.digestBaseline?.savedAt ?? 0;
			noteDigestShown(this.settings, Date.now(), manual);
			if (result.entries === null) {
				markDigestSeen(this.settings, result.baseline);
				await this.saveSettings();
				new BaselineRecordedModal(
					this.app,
					Object.keys(result.baseline.files).length,
				).open();
			} else {
				await this.saveSettings();
				new DigestModal(
					this.app,
					result.entries,
					since,
					result.notes,
					async () => {
						markDigestSeen(this.settings, result.baseline);
						await this.saveSettings();
						new Notice("Digest marked as seen");
					},
				).open();
			}
		} catch (error) {
			new Notice(
				`Daily digest failed: ${error instanceof Error ? error.message : String(error)}`,
				10_000,
			);
		} finally {
			progress?.hide();
			this.setRunning(null);
		}
	}

	/** Drop the digest baseline; the next digest records a new one. */
	async resetDigestBaseline(): Promise<void> {
		this.settings.digestBaseline = null;
		await this.saveSettings();
	}

	/** Clear the rollback memory, e.g. after a device was retired. */
	async forgetDevices(): Promise<void> {
		this.settings.seenManifests = {};
		await this.saveSettings();
	}

	showReport(): void {
		new ReportModal(this.app, this).open();
	}

	/** What is running right now, if anything. */
	runningTask(): "check" | "digest" | null {
		return this.runningKind;
	}

	/** Subscribe to running-state and report changes; returns unsubscribe. */
	onStateChange(callback: () => void): () => void {
		this.listeners.add(callback);
		return () => this.listeners.delete(callback);
	}

	private setRunning(kind: "check" | "digest" | null): void {
		this.running = kind !== null;
		this.runningKind = kind;
		this.notify();
	}

	private notify(): void {
		for (const callback of this.listeners) {
			callback();
		}
	}

	private setStatus(text: string): void {
		this.statusBar?.setText(text);
	}

	private updateStatusBar(): void {
		const report = this.settings.lastReport;
		const failure = this.settings.lastFailure;
		if (failure && (!report || failure.at > report.createdAt)) {
			this.setStatus("Integrity: failed");
			return;
		}
		if (!report) {
			this.setStatus("Integrity: not checked");
			return;
		}
		const total = mismatchCount(report);
		const unconfirmed = unconfirmedCount(report);
		const suffix =
			(unconfirmed ? `, ${unconfirmed} unconfirmed` : "") +
			(hasProblems(report) ? ", problems" : "");
		if (total > 0) {
			this.setStatus(`Integrity: ${total} mismatches${suffix}`);
		} else if (report.devices.length === 0) {
			this.setStatus(`Integrity: no other device${suffix}`);
		} else {
			this.setStatus(
				`Integrity: OK (${report.devices.length} devices${suffix})`,
			);
		}
	}
}
