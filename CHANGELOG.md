# Changelog

## 0.1.13

- "Show digest" is much faster on a large vault: it rereads only files whose size or
  mtime changed since the last scan and takes the other hashes from that scan. The
  integrity check still reads and hashes every file, and refreshes those hashes.
- The file-hash key (600k PBKDF2 iterations) is derived once per session instead of on
  every run.

## 0.1.12

- The digest lists files alphabetically by path within each group (case-insensitive,
  numbers in natural order) instead of newest first.

## 0.1.11

- The digest has an "Expand all" button next to "Mark as seen"; once every group is
  open it reads "Collapse all".

## 0.1.10

- On a wide window the digest shows one line per change, the path and its details in
  two columns; a narrow window keeps the details under the path. The digest opens wider
  on desktop.

## 0.1.9

- Closing LiveSync's history window opened from the daily digest returns to the
  digest instead of closing both.
- The digest and the history window opened from it have a button that makes them fill
  the app window (not on phones).
- Digest groups are collapsible instead of scrolling: all expanded with fewer than 15
  changes, all collapsed otherwise.

## 0.1.8

- A file renamed, moved or deleted while a check or the daily digest is scanning the
  vault is skipped instead of failing the whole run with "no such file or directory".
  The next scan picks it up under its new path.

## 0.1.7

- A mismatch is reported only when two consecutive checks see it; a first sighting is
  listed as unconfirmed, not counted and not notified. A check that runs before LiveSync
  has pulled the other device's changes no longer produces false mismatches.

## 0.1.6

- The integrity report shows when the last check failed and why, says when a check or
  digest is running, and has Check now and Show digest buttons.
- The daily digest at start-up waits for a running check or for LiveSync instead of
  silently skipping, and scheduled checks wait until the digest is done.

## 0.1.5

- On a phone an overdue check starts the moment Obsidian opens or returns to the
  foreground, with no quiet period, since the app is rarely open for long.

## 0.1.4

- A file with the same content under different paths on the two devices is reported as
  "moved, not yet confirmed" instead of two mismatches.
- On a phone the scheduled check waits at most 2 minutes of quiet, ticks every 15 s and
  also runs when Obsidian returns to the foreground, so the phone actually publishes
  manifests.

## 0.1.3

- Clicking the status bar item opens the integrity report.

## 0.1.2

- The daily digest no longer resets its baseline when shown. "Mark as seen" in the digest
  window saves the new baseline; closing the window keeps the digest, and the automatic
  window comes back once a day until it is marked as seen.

## 0.1.1

- Fix "Not usable: Self-hosted LiveSync is not loaded or has no settings" with LiveSync
  1.0.x, which keeps its settings on the core object rather than on the plugin object.
  Both places are now read.

## 0.1.0

- Daily digest (off by default): a modal with the files renamed, added, modified and
  deleted since the digest was last shown, attributed to the device whose manifest carries
  the change, with click-through to LiveSync's document history. Scan-based baseline in
  `data.json`; nothing written to the vault or the bucket.

- Hardening after a security review: device id kept in device-local storage, device id
  bound to the manifest ciphertext, padded manifests, caps on manifest size, count and
  listing pages, stale, rolled-back and vanished manifests reported as problems, failed
  scheduled runs back off, S3 error bodies reduced to code and message, http(s)-only
  endpoints.

- First release: encrypted per-device manifests under `_integrity/` in the LiveSync bucket,
  scheduled and manual checks, a report modal, a status-bar count, and notices for new
  mismatches. Credentials are taken from the running LiveSync plugin.
