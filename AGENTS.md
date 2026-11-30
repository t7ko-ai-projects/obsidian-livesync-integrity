# Notes for AI coding agents: LiveSync Integrity

An Obsidian plugin (TypeScript, esbuild, no runtime dependencies) that compares file hashes
across the devices sharing one Self-hosted LiveSync S3 bucket. Local, non-versioned details
are in `AGENTS.local.md` (imported by `CLAUDE.md`); keep anything personal there.

## Rules

- Write in English. No emoji. Braces on every control-flow body. ESLint and Prettier
  (`npm run lint:fix`, `npm run format`); the pre-commit hook runs lint-staged.
- The plugin must never write a vault file and must never write to any bucket key outside
  `<bucketPrefix>_integrity/`. Keep it that way: every S3 write goes through
  `S3Client.put` with a key from `manifestKey()`.
- Desktop and Android: WebCrypto and Obsidian's `requestUrl` only, no Node APIs and no
  `fetch` (CORS). `esbuild.config.mjs` marks Node built-ins external so a stray import
  fails at load time instead of silently bundling.
- Credentials come from LiveSync at run time (`src/livesync-credentials.ts`) and are never
  persisted or logged. Reading `app.plugins.plugins["obsidian-livesync"].core.settings` (`.settings` on older versions) is an
  undocumented internal; validate every field and fail with a reason.
- Never test against a real vault or a real bucket; the manual plan uses a test vault and a
  test bucket (`docs/MANUAL-TEST-PLAN.md`). `npm test` runs on synthetic data only.

## Layout

| Path                                  | Role                                                                    |
| ------------------------------------- | ----------------------------------------------------------------------- |
| `src/main.ts`                         | Plugin lifecycle, commands, scheduler tick, status bar, notices.        |
| `src/check.ts`                        | One run: hash, upload own manifest, list, download, compare.            |
| `src/manifest.ts`                     | Manifest format, exclusions, build, encrypt/decrypt/validate.           |
| `src/compare.ts`                      | Pure comparison and mismatch counting/keys.                             |
| `src/remote-manifests.ts`             | List and download the other devices' manifests under the caps.          |
| `src/digest.ts`, `src/digest-run.ts`  | Daily digest: pure diff against the baseline, and the scan/fetch run.   |
| `src/crypto/manifest-crypto.ts`       | PBKDF2 key derivation, HMAC file hash, AES-GCM container.               |
| `src/s3/sigv4.ts`, `src/s3/client.ts` | SigV4 signer (WebCrypto) and PUT/GET/LIST over `requestUrl`.            |
| `src/livesync-credentials.ts`         | Reads and validates LiveSync's settings.                                |
| `src/settings.ts`, `src/ui/`          | Plugin settings, settings tab, report and digest modals.                |
| `tests/`                              | Node test runner through esbuild (`test.config.mjs`), Obsidian stubbed. |
| `scripts/release-github.mjs`          | BRAT-compatible GitHub release (tag = version, three assets).           |

## Design decisions

- **Bucket key `_integrity/`, not `integrity/`.** LiveSync's journal receiver
  (commonlib `JournalSyncCore.ts`) lists everything under the prefix after its last
  received key and treats every key as a journal pack unless it starts with `_`
  (`isJournalKey`). Anything else would be downloaded as a journal and fail.
- **Grace window counted from the older manifest.** A file is flagged only when its mtime
  on both sides is older than `min(localCreatedAt, remoteCreatedAt) - grace`; otherwise the
  other device may simply not have scanned since the change. Mtimes decide only "settled",
  never which side is right (LiveSync preserves them, but Android may not).
- **Hash is HMAC keyed from the passphrase** (PBKDF2 with a fixed salt so all devices
  agree), and the manifest is AES-256-GCM under a PBKDF2 key (600k iterations) with a
  random salt and IV prefixed (`[1][salt 16][iv 12][ct]`) and the device id as AES-GCM
  additional data. The plaintext is padded to 4 KiB multiples. A manifest that fails to
  decrypt, names another device inside, or is not a manifest is reported as a problem
  for that device and skipped.
- **Device id is device-local** (`app.loadLocalStorage`/`saveLocalStorage`, key in
  `settings.ts`), validated against `^[0-9a-f]{16}$` on load and regenerated otherwise.
  Never move it into `data.json`: LiveSync's customisation sync could copy it.
- **Hostile-bucket limits** (`check.ts`, `client.ts`): size cap 16 MB checked against the
  listing before GET and against the body after, at most 64 manifests, at most 100 listing
  pages, a repeated continuation token aborts, only `<16 hex>.json` directly under
  `_integrity/` is a manifest, undecodable listing entries are counted and skipped, and
  S3 error bodies are reduced to `<Code>` plus 80 chars of `<Message>` (ASCII only).
- **Suspect results are "problems"**, not silence: stale manifests (older than 3
  intervals), a manifest whose createdAt went backwards against `seenManifests`, a
  device that vanished, and "no other device" all show in the status bar and report.
- **Failed runs back off** (`schedule.ts`): `lastAttemptAt` is written at every start;
  a retry waits `min(interval, 1 h)`; the scheduled-run failure notice repeats only when
  the message changes.
- **Moves are not mismatches** (`pairMoves` in `compare.ts`): a path only here and a path
  only there with the same hash are paired one to one into `moved` ("old -> new"), excluded
  from the mismatch count and shown muted in the report. A move keeps the mtime, so the
  grace window alone would flag it against an older manifest.
- **Mobile scheduling**: no quiet period (`MOBILE_QUIET_MINUTES` is 0), a tick runs right
  after layout ready and on every `visibilitychange` to visible, and the interval tick is
  15 s, because the phone is typically open for seconds and Android freezes timers in the
  background. The grace window, not the quiet period, keeps a check during sync honest.
- **Scheduling survives missed days**: on every minute tick, a run is due when
  `now - lastRunAt >= interval`, and it waits until the vault has been quiet (no vault
  event) for the quiet period; plugin load counts as a change so LiveSync's startup sync
  settles first.
- **Config folder always excluded** through `vault.configDir` (the ESLint rule forbids a
  literal `.obsidian`); `vault.getFiles()` does not list it anyway. File maps are read
  with own-property checks (`fileEntry`) so a note named `constructor` compares right.
- **Report state** (`lastReport`, `knownMismatchKeys`) lives in `data.json`; a notice fires
  only for mismatch keys not seen in the previous report.
- **Daily digest is scan-based and local-only.** `digestBaseline` in `data.json` holds the
  last scan (path, keyed hash, size, mtime); `computeDigest` diffs the live scan against it,
  pairs a deleted hash with an added one as a rename, and attributes a change to the first
  other device whose manifest is newer than the baseline and carries the same hash at that
  path (or lacks a deleted file). The digest never uploads anything; it only reads the
  other manifests through `fetchRemoteManifests` (shared with the check, same caps), and a
  failed fetch degrades to an unattributed list. Showing the digest never moves the
  baseline: only the first run (no baseline) and the modal's "Mark as seen" button do
  (`markDigestSeen`); closing or clicking an entry keeps it. The automatic show is due
  (`isAutoDigestDue`) when enabled and the baseline is missing, or is from an earlier local
  calendar day and `digestLastShownAt` (set by automatic shows only, `noteDigestShown`) is
  not today, 30 s after layout ready. Paths are rendered as text nodes, never HTML.
- **Digest history links use two LiveSync command ids**, `obsidian-livesync:livesync-history`
  (document history of the active file; the entry opens the file first) and
  `obsidian-livesync:livesync-filehistory` (picker over all documents, used for deleted
  files). Checked against LiveSync v1.0.45, commit 24a1bfc1,
  `src/modules/features/ModuleObsidianDocumentHistory.ts`. They are run through
  `app.commands.executeCommandById` (undocumented internal, probed before use); when
  either is missing the entry still opens the file and a notice says so. The digest stays
  open while LiveSync's history (or its file picker) opens on top, so closing the history
  returns to the digest. Nothing else of LiveSync's internals is touched, except DOM and
  CSS below.
- **Maximize toggle** (`src/ui/maximize.ts`): the digest and any `.modal` stacked on top
  of it while it is open (found with a `MutationObserver` on the body, stopped on close)
  get a button left of the close button that makes the modal fill the app window. The
  history window's diff is LiveSync's `.op-scrollable`, capped at 280px; `styles.css`
  lifts that cap only inside a maximized modal. If LiveSync renames the class, the
  window still maximizes, only the diff stays short. The history's maximized state is
  remembered for the session (in memory). No button on phones.
- **Digest groups are collapsible** (`<details>`): all expanded up to
  `DIGEST_EXPANDED_MAX` (14) entries in total, all collapsed above it; no inner scroll
  areas. An "Expand all" / "Collapse all" button (label follows the groups' `toggle`
  events) sits next to "Mark as seen". Layout by CSS container query on the group (not the viewport, so maximizing
  switches it): from 640px wide the list is a two-column grid (`li` is
  `display: contents`, path wraps, details stay on one line); narrower, the details
  sit under the path. The digest modal is `min(1100px, 95vw)` wide except on phones and
  when maximized.

- **Hash cache for the digest** (`HashCache` in `manifest.ts`, one per plugin instance in
  `main.ts`, memory only): every scan stores its entries there. The digest passes
  `useCache`, so a file whose size and mtime match the cache keeps its cached hash
  unread; the integrity check never uses it and always reads every file, which keeps
  same-size, same-mtime changes (disk corruption) detectable within one check interval and
  refreshes the cache. The cache applies only under the same `hashKey` object;
  `deriveHashKey` memoizes the last passphrase's key so that identity holds and PBKDF2 runs
  once per session. After a restart the first digest is a full scan unless a check ran.

- **Second-sighting rule** (`confirmMismatches` in `compare.ts`, applied in
  `storeReport`): a mismatch key counts only if the previous check saw it
  (`lastSeenMismatchKeys` or `knownMismatchKeys` in `data.json`); first sightings go to
  `DeviceReport.unconfirmed`, are shown muted, not counted and not notified. Zero extra
  load; real drift is reported one interval later. The daily digest is unaffected.

## Things to watch for

Corner cases met in use. Each is handled as noted; the list is here so the next one is
recognised quickly.

- **A check before LiveSync caught up** (2026-11-10): the PC started, the scheduler ran
  after 10 quiet vault minutes, but LiveSync's S3 journal pull has its own timer and had
  not run, so six files edited on the phone the night before were hashed as their old
  copies and reported as "different content". Mtimes could not tell: the old copies were
  weeks old and the phone's edits were older than the grace window at the phone's manifest.
  "Check now" cleared it. Handled by the second-sighting rule above. Quiet vault time says
  nothing about whether LiveSync has pulled; do not try to read LiveSync's sync state.
- **A file renamed during a scan failed the whole run** (2026-11-16): "Show digest" right
  after renaming files ended in `ENOENT` on the old path, because `buildManifest` lists the
  files first and reads them afterwards. Handled in `readIfStillPresent` (`manifest.ts`): a
  file that is gone (ENOENT, or no longer at its listed path) is skipped for this scan and
  picked up under its new path by the next one; any other read error still fails the run.
- **The phone never published a manifest** (2026-11-08): the 10 minute quiet period was
  never reached on a phone that is open for seconds, and Android freezes timers in the
  background. Handled by the zero quiet period and the tick on load and on
  `visibilitychange` (mobile scheduling above).
- **A move looked like two mismatches** (2026-11-08): a rename keeps the mtime, so a file
  moved on the PC and not yet reflected in the phone's manifest was "only here" plus "only
  there". Handled by `pairMoves`.
- **Still open**: a device whose manifest is older than every change (stale, three
  intervals) is flagged as a problem but its mismatches are still listed; a change that
  took longer than the grace window to sync is reported once and then clears; a file
  edited on both devices (a LiveSync conflict) is real drift and should stay reported.

## Checks before a commit

`npm test`, `npm run lint`, `npm run format:check`, `npm run build`, `git diff --check`,
and a scan of the staged diff for personal details (paths, hostnames, bucket names, keys).
