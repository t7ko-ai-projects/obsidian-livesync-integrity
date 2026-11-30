/** The manifest one device publishes: a keyed hash, size and mtime per file. */
import type { App, TFile } from "obsidian";
import { fromUtf8, utf8 } from "./bytes";
import {
	decryptBytes,
	encryptBytes,
	hashFile,
	ManifestFormatError,
} from "./crypto/manifest-crypto";

export const MANIFEST_FORMAT = "t7-livesync-integrity/1";
/** Folder under LiveSync's bucket prefix. The underscore keeps LiveSync's
 * journal receiver away from it (it skips keys starting with "_"). */
export const MANIFEST_FOLDER = "_integrity/";
/** Device ids are 8 random bytes in hex; nothing else may name a manifest. */
export const DEVICE_ID_PATTERN = /^[0-9a-f]{16}$/;
/** Plaintext is padded to this multiple so sizes do not leak file counts. */
export const MANIFEST_PAD_BYTES = 4096;

export interface ManifestEntry {
	/** HMAC-SHA256 of the content, hex. */
	h: string;
	/** Size in bytes. */
	s: number;
	/** Modification time, ms since the epoch. */
	m: number;
}

export interface Manifest {
	format: typeof MANIFEST_FORMAT;
	deviceId: string;
	deviceName: string;
	createdAt: number;
	files: Record<string, ManifestEntry>;
}

export function isValidDeviceId(id: unknown): id is string {
	return typeof id === "string" && DEVICE_ID_PATTERN.test(id);
}

export function manifestKey(bucketPrefix: string, deviceId: string): string {
	if (!isValidDeviceId(deviceId)) {
		throw new Error("invalid device id");
	}
	return `${bucketPrefix}${MANIFEST_FOLDER}${deviceId}.json`;
}

/** The device id named by a manifest key, or undefined for any other key. */
export function deviceIdFromKey(
	bucketPrefix: string,
	key: string,
): string | undefined {
	const folder = `${bucketPrefix}${MANIFEST_FOLDER}`;
	if (!key.startsWith(folder)) {
		return undefined;
	}
	const name = key.slice(folder.length);
	const id = name.endsWith(".json") ? name.slice(0, -5) : "";
	return isValidDeviceId(id) ? id : undefined;
}

/** Own-property lookup, so a file named "constructor" is not confused with
 * Object.prototype on the side that lacks it. */
export function fileEntry(
	files: Record<string, ManifestEntry>,
	path: string,
): ManifestEntry | undefined {
	return Object.prototype.hasOwnProperty.call(files, path)
		? files[path]
		: undefined;
}

/** Compile the user's exclusion patterns; invalid ones are reported, not used. */
export function compileExclusions(patterns: string[]): {
	regexes: RegExp[];
	invalid: string[];
} {
	const regexes: RegExp[] = [];
	const invalid: string[] = [];
	for (const pattern of patterns) {
		const trimmed = pattern.trim();
		if (!trimmed) {
			continue;
		}
		try {
			regexes.push(new RegExp(trimmed));
		} catch {
			invalid.push(trimmed);
		}
	}
	return { regexes, invalid };
}

export function isExcluded(path: string, regexes: RegExp[]): boolean {
	return regexes.some((r) => r.test(path));
}

export interface ManifestBuildOptions {
	deviceId: string;
	deviceName: string;
	exclusions: RegExp[];
	hashKey: CryptoKey;
	now?: number;
	/**
	 * Hashes from earlier scans. Every scan stores its result here. When
	 * `useCache` is set and the cache was made with the same `hashKey`, a file
	 * whose size and mtime are unchanged keeps its cached hash without being
	 * read; otherwise every file is read (a full scan).
	 */
	cache?: HashCache;
	useCache?: boolean;
	/** Called after every file, so the UI can show progress. */
	onProgress?: (done: number, total: number) => void;
}

/**
 * Read a file listed at the start of a scan, or null when it has gone since (renamed,
 * moved or deleted while the scan ran): the next scan sees it under its new path. Any
 * other read error still fails the run.
 */
async function readIfStillPresent(
	app: App,
	file: TFile,
	path: string,
): Promise<ArrayBuffer | null> {
	try {
		return await app.vault.readBinary(file);
	} catch (e) {
		const vanished =
			isNotFoundError(e) || app.vault.getFileByPath(path) !== file;
		if (vanished) {
			return null;
		}
		throw e;
	}
}

function isNotFoundError(e: unknown): boolean {
	if (typeof e !== "object" || e === null) {
		return false;
	}
	const { code, message } = e as { code?: unknown; message?: unknown };
	return (
		code === "ENOENT" ||
		(typeof message === "string" && message.includes("ENOENT"))
	);
}

/** Hashes of the last scan, kept in memory between runs. */
export interface HashCache {
	key: CryptoKey | null;
	files: Record<string, ManifestEntry>;
}

export function emptyHashCache(): HashCache {
	return {
		key: null,
		files: Object.create(null) as Record<string, ManifestEntry>,
	};
}

/** Hash every non-excluded vault file. Reads only; never writes. */
export async function buildManifest(
	app: App,
	options: ManifestBuildOptions,
): Promise<Manifest> {
	const files = app.vault
		.getFiles()
		.filter((f: TFile) => !isExcluded(f.path, options.exclusions))
		.sort((a, b) => (a.path < b.path ? -1 : 1));
	const entries: Record<string, ManifestEntry> = Object.create(
		null,
	) as Record<string, ManifestEntry>;
	const cache = options.cache;
	const cached =
		cache && options.useCache && cache.key === options.hashKey
			? cache.files
			: null;
	let done = 0;
	for (const file of files) {
		const path = file.path;
		const { size, mtime } = file.stat;
		const hit = cached ? fileEntry(cached, path) : undefined;
		if (hit && hit.s === size && hit.m === mtime) {
			entries[path] = hit;
			done += 1;
			options.onProgress?.(done, files.length);
			continue;
		}
		const content = await readIfStillPresent(app, file, path);
		if (content !== null) {
			entries[path] = {
				h: await hashFile(options.hashKey, content),
				s: size,
				m: mtime,
			};
		}
		done += 1;
		options.onProgress?.(done, files.length);
	}
	if (cache) {
		cache.key = options.hashKey;
		cache.files = entries;
	}
	return {
		format: MANIFEST_FORMAT,
		deviceId: options.deviceId,
		deviceName: options.deviceName,
		createdAt: options.now ?? Date.now(),
		files: entries,
	};
}

/** JSON plus trailing spaces up to a multiple of MANIFEST_PAD_BYTES. */
export function padManifestJson(json: string): Uint8Array {
	const bytes = utf8(json);
	const padded = new Uint8Array(
		Math.ceil(bytes.length / MANIFEST_PAD_BYTES) * MANIFEST_PAD_BYTES,
	);
	padded.fill(0x20);
	padded.set(bytes);
	return padded;
}

export async function serializeManifest(
	manifest: Manifest,
	passphrase: string,
): Promise<Uint8Array> {
	return encryptBytes(
		passphrase,
		padManifestJson(JSON.stringify(manifest)),
		manifest.deviceId,
	);
}

function isEntry(value: unknown): value is ManifestEntry {
	if (typeof value !== "object" || value === null) {
		return false;
	}
	const e = value as Record<string, unknown>;
	return (
		typeof e.h === "string" &&
		typeof e.s === "number" &&
		typeof e.m === "number"
	);
}

/**
 * Decrypt and validate a manifest that was stored under the key of
 * `expectedDeviceId`; the id is the authenticated context, and the inner id
 * must match it too.
 */
export async function parseManifest(
	container: Uint8Array,
	passphrase: string,
	expectedDeviceId: string,
): Promise<Manifest> {
	let parsed: unknown;
	try {
		parsed = JSON.parse(
			fromUtf8(
				await decryptBytes(passphrase, container, expectedDeviceId),
			),
		);
	} catch (error) {
		if (error instanceof ManifestFormatError) {
			throw error;
		}
		throw new ManifestFormatError("manifest is not valid JSON");
	}
	if (typeof parsed !== "object" || parsed === null) {
		throw new ManifestFormatError("manifest is not an object");
	}
	const m = parsed as Record<string, unknown>;
	if (m.format !== MANIFEST_FORMAT) {
		throw new ManifestFormatError(
			`unknown manifest format ${String(m.format)}`,
		);
	}
	if (
		typeof m.deviceId !== "string" ||
		typeof m.deviceName !== "string" ||
		typeof m.createdAt !== "number" ||
		typeof m.files !== "object" ||
		m.files === null
	) {
		throw new ManifestFormatError("manifest has missing fields");
	}
	if (m.deviceId !== expectedDeviceId) {
		throw new ManifestFormatError(
			"manifest names a different device than its key",
		);
	}
	for (const entry of Object.values(m.files as Record<string, unknown>)) {
		if (!isEntry(entry)) {
			throw new ManifestFormatError(
				"manifest has a malformed file entry",
			);
		}
	}
	return parsed as Manifest;
}
