# dsh-session-purge

[![self-check](https://github.com/Shihang-Hu/dsh-session-purge/actions/workflows/self-check.yml/badge.svg?branch=main)](https://github.com/Shihang-Hu/dsh-session-purge/actions/workflows/self-check.yml)

English | [简体中文](README.md)

> [!IMPORTANT]
> Community third-party plugin, not affiliated with DeepSeek. All touchpoints are internal Harness implementation surfaces (undocumented API).
> Compatibility baseline: `@deepseek-ai/dsh-desktop` **0.2.2-rc.5** (Windows x64, nightly channel; 0.2.1-rc.3/rc.5 touchpoint audits 2026-10-26/30; 0.2.2-rc.2 re-checked 2026-11-12; 0.2.2-rc.5 touchpoints re-checked against the installed build on 2026-12-04 — `sessionQuery`/`connection.fetch`/`sessions`/`sessionPersistence`/`storageDomain`/`workspaceRegistry`/`agents`/client slots/theme tokens, no breaking drift found; delete and redact were not re-run end-to-end on rc.5). Nightly updates may **break compatibility silently** — after upgrading DSH, run `npm test` (expect 77/77).

> [!WARNING]
> **Deletion is permanent; there is no recycle bin.** Redaction only rewrites local log files and is **not a substitute for key rotation**.

Two operations for DeepSeek Harness session data:

- **Permanent delete**: on-disk logs + projection cache + workspace accounting + tool-output temp files, cascading to all subagent sessions;
- **In-place redaction**: masks secret values (full value / prefix) inside the session's zstd log, preserving history and the frame structure.

## Entry points

| Entry | Location |
|---|---|
| Settings → **Session cleanup** | Session list grouped by workspace, all groups collapsed by default (search opens them); single-session delete (two clicks in the same fixed slot; Esc, a 10 s timeout, or clicking another control/blank space disarms), redaction dialog, "Delete workspace" (two clicks in a fixed group-header slot; any member running → 409 for the whole request; partial failure keeps the workspace and reports `failures[]`), "Delete all archived" (a dedicated strip above the list; scope = every session badged "archived" in the panel dataset, unaffected by search and the "cache accounting only" filter; two-click confirm, one single-session delete request per id, running ones skipped, resident ones deleted, stoppable between requests; the result reports deleted / already gone / not processed / skipped / failed with reasons), search and "cache accounting only" filter; disk-only directories without a header are listed too (badge "disk log only"), and a subagent whose parent no longer exists is listed with an "orphan subagent" badge. Cache accounting left by an earlier delete is finished automatically the next time the panel opens, so a second manual delete is no longer needed |

The panel starts with a "Session cleanup" title, a one-line description and a divider. State colors: red = delete/armed, blue = running, amber = cache/disk residue, gray = archived/resident/metadata. Each session row has a dedicated "Copy ID" button (it shows "Copied" in place for a moment), and the delete button stays fixed at the far right. The toolbar holds view, search and refresh controls only; the batch strip above the list leads with "All archived N sessions · size" (N includes running ones, the size counts deletable ones only and is hidden at 0) and carries "Delete all archived (M)" on its right (M = deletable now). The first click turns the strip red, makes its first line a delete preview (count and size) and the button "Confirm delete M · X MB", and freezes that scope; the second click executes. It shares the disarm rules with the row and workspace deletes and only one confirm can be armed at a time. It runs one single-session delete request at a time, the button shows "deleting i/n", and clicking again stops after the current request; running sessions are skipped, resident ones are deleted. When every archived session is running, the button shows "nothing to delete" and is disabled with a warning hint; the strip is hidden when nothing is archived (an armed snapshot excepted: it stays visible and clickable after a refresh). Delete results appear in a fixed bottom-center notice (freed bytes, cascade count and depth truncation, temp-sweep summary and budget stop, resident and deferred-cleanup hints; the batch also lists sessions already gone, not processed, skipped and failed with their reasons) that is outside the list layout and never shifts the scroll position; close it with × or Esc, or let it auto-dismiss after 15 s. The redaction completion view lists frame counts and replacements. The redaction dialog colors come from host theme tokens and follow light/dark themes; while a request is waiting, "Cancel wait" abandons only the client-side wait (the host may still be running, so refresh the list before retrying).

## Page layout reset

The client has no built-in entry; the "Session cleanup" panel footer offers the instruction (F12 → Console, paste, execute; if the reload lands blank, restart the client manually):

```js
['dsh.sidebar-right.v1','dsh.sidebar-browser.v1','dsh.workspace.view.v5','dsh.conversation.contentWidth','dsh.trajectory'].forEach(p=>Object.keys(localStorage).filter(k=>k.startsWith(p)).forEach(k=>localStorage.removeItem(k)));
location.reload();
```

Clears the layout whitelist only (prefix matching covers per-session keys); keybindings, drafts, terminal and schedules untouched. Alternatives: wider `localStorage.clear()`; stricter (exact boundaries + legacy boot-flag key):

```js
['dsh.sidebar-right.v1','dsh.sidebar-browser.v1','dsh.workspace.view.v5','dsh.conversation.contentWidth','dsh.trajectory.duration','dsh.trajectory.jsonStringWrapping','dsh.session-purge.reset-layout-on-boot'].forEach((p)=>Object.keys(localStorage).filter((k)=>k===p||k.startsWith(p+'.')).forEach((k)=>localStorage.removeItem(k)));location.reload()
```

## Delete semantics

```
ctx.get('sessionQuery').listSessions()           → unified live-preferred corpus for sessions/residency/subagent graph (fallback: public store + persistence)
ctx.get('sessions')                              → live session: flush (resident object evicted when no proxy holds it)
ctx.get('storageDomain') → 'session_projcache'   → projection cache rows (domain + file, two layers)
ctx.get('storageDomain') → 'workspace'           → workspace accounting + archived/pinned sets (domain + file, two layers)
$DSH_HOME/sessions/<projectKey>/<id>/            → on-disk log directory
%TEMP%/dsh-{subprocess,spill,acl-skill,...}-*    → tool-output directories whose content mentions the session id (attributed sweep)
header.parentSession === id                      → subagent cascade
ctx.emit('api-session/removed')                  → notify all clients to refresh
```

- Ordering: logs are deleted and verified first, then the accounting (a half-deleted session never falls out of its group); post-verification per layer — anything not cleaned reports an explicit error and can be retried directly;
- Workspace records go through the harness's `workspaceRegistry.delete()` (pendingMutation protocol: a process that exits mid-delete is completed at next startup); without that service the fallback writes the same marker and rolls the order back when the record write fails;
- Guardrails: session id must match `session-<uuid>`, a bare uuid, or a bridge id (case-insensitive: the route normalises the request to lowercase, `idVariants` derives lowercase lookup variants and keeps the exact spelling for the on-disk directory index, and tombstones are written lowercase); **running sessions refuse (409)**: a cascade delete and a workspace delete preflight the whole cascade that is about to be deleted (a depth-truncated tail is not deleted anyway; for a workspace, all members' subagent forests) before the first file is removed, so an idle child is never deleted before the refusal; cascade depth cap `MAX_CASCADE_DEPTH = 8`, reported as `cascadeTruncated: true`; resident sessions are allowed (flushed first); paths must stay inside the expected roots; **symlinks always refused**; Node `fs` only, never a shell;
- Layout guard: before deleting or redacting, the host's `sessionPersistence.stat().location` is cross-checked; a log outside `$DSH_HOME/sessions/`, or not inside a directory about to be removed, is refused with **503** (fail closed instead of cleaning accounting or rewriting a stale file while the real log survives); hosts without that API skip the check;
- Missing targets stay idempotent: a session returns `ok` with `existed: false` (the client says it was already gone); a workspace reports `workspaceRecordDeleted: false` instead of claiming a record was removed;
- Disk-only residue: a directory that outlived both its header and its projection row is listed too (`headered: false`, badged "disk log only") and can be deleted on its own; its subagent parentage is unknown;
- **Deferred residue is reaped automatically**: every successful purge (cascade and workspace members included) records the id in `$DSH_HOME/storages/dsh-session-purge/tombstones.json`. The first `/list` of the next plugin instance re-runs the delete pipeline for those ids — after the shutdown checkpoint that used to recreate the cache row. `deletedAt < instance start` is the process fence: an id deleted by the current process is never reaped by itself, avoiding a race with the checkpoint that follows. The tombstone file is removed once everything is clean (entries written by the current process stay until the next start). A corrupt/unreadable file is **kept untouched** (never overwritten) and reported as `tombstoneError`; a workspace delete records its deleted members from a `finally` block, so a partial failure or a record-delete error cannot lose them. **Residue from deletes made before 0.5.23 has no tombstone and still needs one manual cleanup**; later deletes are automatic;
- `live[]` entries are `{ sessionId, flushed, evicted, existed }`: `flushed: true && evicted: false` means the host still holds the session, and the client says a restart is needed for it to disappear;
- The TEMP sweep is **content-attributed** (only directories whose content mentions the id are deleted), bounded by a file-count/byte budget (`budgetHit`); one sweep per cascade, so per-session `tempSweep[].dirs` can sum to more than actually deleted (the client summary uses the deduplicated `tempSweepTotal`). A temp directory that cannot be removed (locked/denied) no longer fails the completed delete: it is counted in `tempSweepErrors` and the client summary says "N temp-output directories could not be removed (locked or denied; clean up manually later)";
- **"Delete all archived" adds no route**: the client calls `POST /api/session-purge/delete` once per archived id, so tombstoning, cascade, temp sweep and resident handling are exactly the single-session ones; it runs per item, not as a transaction.

## Redaction semantics

Frame-by-frame decompress → replace → recompress; frame count and line structure preserved. Backup before write-back, full re-read verification after (content identical + secrets absent + frame count identical); failure rolls back automatically; **the backup is deleted immediately on success**. A failed backup cleanup does not roll back (that would restore plaintext); it reports `backupResidual`/`backupError`, and the completion dialog lists the backup paths that could not be removed. One file failing never interrupts the others.

- `secrets`: full values (6–512 chars, ≤64 items) → masked as `[REDACTED:xxxx…lenNN]` (first 4 chars + total length kept); 6–8 char values leak most of themselves — prefer `prefixes` or key rotation;
- `prefixes`: known prefixes (4–32 chars of `[A-Za-z0-9_-]`, ≤64 items); prefix kept, the trailing `[A-Za-z0-9_-]` run cleared;
- Only "running" is refused (409); redacting a session that is **open in the UI** shows a warning (the rewrite touches the log only, so the view may keep stale content) but is not blocked — the host has no window guard and the UI state is unverified;
- Requires the zlib zstd API of Node ≥ 24.9 (DSH 0.2.2 baseline; redaction no longer has a runtime fallback).

## Layout and interface

```
dsh-session-purge/
├── package.json          # manifest: dsh.bundle.patch + dsh.client declarations
├── cordis.patch.yml      # bundle layer: inserts the plugin row into a profile
├── lib/index.js          # host half: delete/redact pipelines + four authenticated Fetch routes
├── lib/client.js         # client half: settings panel / redaction dialog
├── locale/{en,zh}.json   # Plugin Manager title/description metadata
├── icon.svg              # Plugin Manager icon
├── test/purge.test.mjs   # host-half unit tests (fake ctx + temp DSH home)
└── test/client.test.mjs  # headless client tests (bundle contract + pure helpers, no DOM)
```

The four routes register on `ctx.connection.fetch`, so DSH applies its Host/Origin fence and browser/API Peer authentication, and only an owner Peer is admitted. The plugin keeps no loopback/Origin check of its own.

```
GET  /api/session-purge/list             → { ok, sessions: [...], housekeeping } (rows carry workspaceId / workspace / headered; housekeeping reports checked / cleaned / removed / remaining / problems / retry; removed counts residues actually cleared and retry means the next /list tries again)
POST /api/session-purge/delete           → { sessionId } → { ok, sessionId, deleted[], freedBytes, projRows, wsRefs, tempSweep[], tempSweepTotal, tempSweepErrors, live[], descendants[], cascadeTruncated, existed }; adds tombstoneError when the deferred-cleanup record could not be written
POST /api/session-purge/delete-workspace → { workspaceId } → { ok, sessionId (=workspaceId), workspaceId, workspaceTitle, deleted[], failures[], freedBytes, projRows, wsRefs, tempSweep[], tempSweepTotal, tempSweepErrors, live[], workspaceRecordDeleted, cascadeTruncated }; a partial failure keeps the workspace record, and the deferred-cleanup failure adds tombstoneError
POST /api/session-purge/redact           → { sessionId, secrets?, prefixes? } → { ok, sessionId, files[], changedFiles, totalReplacements, backupsResidual, failures }
```

## Install (modifies your DSH profile)

Clone or download this repository (no npm dependencies), then **choose exactly one**: add `dsh-session-purge` to the profile's bundles list, or `insert` a row `name: 'dsh-session-purge'` into the profile's `cordis.patch.yml`. Doing both loads the plugin twice.

> Since 0.5.22 the host routes register on `ctx.connection.fetch`; 0.5.23's deferred-residue reaping and the 0.5.29 hardening also live in the host half. **Host-half releases** need one client restart after updating an installed copy (HMR reloads the plugin row/client bundle but does not replace an already-registered old `/_dsh/...` route or rebuild the plugin instance — the reaping process fence depends on a new instance); **client-only releases** (0.5.27/0.5.28) just need a page reload to load the new bundle.

## Tests

GitHub Actions runs the self-check on every **push (any branch)** and every **pull request** (Ubuntu + Windows × Node 24): syntax check, package/metadata/documentation self-check, the full runtime test suite, and `npm pack --dry-run`. Status badge at the top.

Local equivalent (repository clone, Node ≥ 24.9):

```bash
npm run verify   # check + self-check + test
```

Currently **77/77** (Node 24.21; runtimes without zstd skip the redaction cases, but the DSH 0.2.2 baseline requires Node ≥ 24.9). `test/purge.test.mjs` covers the host delete/redact pipeline plus the 0.5.29 hardening cases (cascade/workspace running preflight, temp-sweep removal failures through both `sweepTempOutputs` and `purgeTree`, tombstone read-failure preservation and lower-casing, route id normalisation); `test/client.test.mjs` covers the client bundle contract and pure helpers without a DOM or renderer, including the archived batch's full-dataset scope (search/filter never shrink it), the strip's wording matrix, the formatting/dialog helpers, the temp-sweep note, sequential run / between-request stop and summary.

> The `files` whitelist excludes `test/`: an installed npm / github dependency carries runtime files only. Run the post-upgrade self-check from a repository clone (or this workspace).

## Known limitations (stated as-is)

- **No recycle bin**; `attachments` reference counting is not reclaimed;
- **"Delete all archived" is per-item, not a transaction**: it is the single-session delete repeated, so a mid-way failure or a manual stop does not roll back sessions already deleted (deletion is irreversible); failures are listed individually and can be retried one by one. Running sessions are skipped; resident ones are deleted with the same residency hint as a single delete;
- The TEMP sweep is content-attributed: outputs that never mention the session id survive; conversely, **another session's temp-output directory is removed wholesale as soon as its content mentions a deleted id** (no ownership check — a live run directory included);
- **Redaction matches plain text only**: session logs are JSONL, so secrets containing quotes, backslashes or newlines are stored JSON-escaped and the raw match finds nothing (it reports "no match" while the plaintext may survive). Prefer the "prefix" mode for such credentials (prefixes are limited to `[A-Za-z0-9_-]`, unaffected by escaping) or rotate them;
- **Temp-sweep per-file cap**: files larger than 32MB are skipped during the scan and do not count toward `budgetHit`; a directory whose only mention of the id is such a file is left unswept with no report;
- **Redaction write-back is not atomic**: the log is rewritten in place (the backup is deleted only on success). A crash or kill during the write window can leave a truncated log and a plaintext `*.bak`, and the plugin does not restore or clean them up; concurrent redaction of one session is not locked (fixed `.bak` name + rollback), so do not redact the same session from two windows at once;
- **Deleting the currently viewed session is not blocked host-side** (no window guard); its subsequent UI behavior is unverified end-to-end;
- **Residual race in the cascade running preflight**: a session can still become running between the preflight and the per-node delete, which then refuses midway with 409 (a much smaller window than before; the host offers no cross-tree lock, so retrying finishes the remaining nodes);
- **Legacy non-lowercase disk directories**: on a case-sensitive filesystem, a session directory whose name is not canonical lowercase (the Harness never creates one) may not be located by an upper- or lower-case request and is reported as "already gone"; the canonical lowercase layout is unaffected;
- Subagents are hidden by default (cleanup relies on the main-session cascade); an orphan whose parent no longer exists (truncated cascade or residue from an older delete) is listed with an "orphan subagent" badge and can be deleted alone, and header-less orphans appear as "disk log only" rows; neither can cascade by parent; the conversation page's subagent family entries are a derived projection of the parent log and linger until rebuilt (disk and accounting are already clean);
- After deleting a resident session: if the host still holds an agent object, it is conservatively skipped; the client says the host still holds it and a restart is needed for it to disappear; the ghost row stays until restart, and the first panel load after that restart reaps it automatically (provided the successful delete recorded a tombstone);
- Electron render cache may retain recently rendered content briefly (inferred, not verified end-to-end);
- End-to-end status: the three routes and two entries were verified on a real DSH 0.2.0-rc.2; since 0.2.1-rc.3 compatibility rests on static touchpoint audits (2026-10-26); on 0.2.2-rc.1 (2026-11-09) the host touchpoints were re-checked and the list route exercised; on 0.2.2-rc.2 (2026-11-12) the `sessionQuery`/`connection.fetch` touchpoints were re-checked, and after a restart an authenticated `/api/session-purge/list` returned 200 (9 rows) while an invalid delete body returned 400; on 0.2.2-rc.5 (2026-12-04) every touchpoint was re-checked against the installed build's sources (delete/redact not re-run end-to-end; that build has side evidence of a completed delete — a tombstone was recorded — but the guards and redaction were not re-tested); the 0.5.29 hardening passed a 14-check real-machine smoke on 2026-12-05: a real `$DSH_HOME` session log parsed frame by frame (911 frames), redaction of a copy of that real log (a fake secret injected, frame count preserved, masked, backup removed, original untouched), and the purge pipeline plus the whole-tree "running descendant" 409 preflight on a temporary DSH home. **Delete/redact on the live host were still not exercised through the GUI** (no browser control) — verify once manually after installing 0.5.29.

Change history: [CHANGELOG.md](CHANGELOG.md) (from 0.3.4).
