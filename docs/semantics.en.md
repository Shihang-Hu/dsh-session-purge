# Delete and redaction semantics (detailed)

This file is the detailed companion to the README: the full delete/redact pipeline, the routes, and the repository layout. It wins over the README summary when the two differ; the code wins over both.

## Delete semantics

```
ctx.get('sessionQuery').listSessions()           → unified live-preferred corpus for sessions/residency/subagent graph (fallback: public store + persistence)
ctx.get('sessionProjectionCache')                → header-validated projection rows (primary title source; headerless rows fall back to the raw domain record)
ctx.get('sessions')                              → live session: flush (resident object evicted when no proxy holds it)
ctx.get('sessionPersistence').list()/stat()      → panel sizes (snapshot sizeBytes) and log-location cross-check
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
- **Deferred residue is reaped automatically**: every successful purge (cascade and workspace members included) records the id in `$DSH_HOME/state/dsh-session-purge/tombstones.json`. 0.5.29 and earlier kept the same file under `$DSH_HOME/storages/dsh-session-purge/`; 0.5.30 migrates it on first read (copy to the new location, then remove the old file). The first `/list` of the next plugin instance re-runs the delete pipeline for those ids — after the shutdown checkpoint that used to recreate the cache row. `deletedAt < instance start` is the process fence: an id deleted by the current process is never reaped by itself, avoiding a race with the checkpoint that follows. The tombstone file is removed once everything is clean (entries written by the current process stay until the next start). A corrupt/unreadable file is **kept untouched** (never overwritten) and reported as `tombstoneError`; a workspace delete records its deleted members from a `finally` block, so a partial failure or a record-delete error cannot lose them. **Residue from deletes made before 0.5.23 has no tombstone and still needs one manual cleanup**;
- `live[]` entries are `{ sessionId, flushed, evicted, existed }`: `flushed: true && evicted: false` means the host still holds the session, and the client says a restart is needed for it to disappear;
- The TEMP sweep is **content-attributed** (only directories whose content mentions the id are deleted), bounded by a file-count/byte budget (`budgetHit`; when the budget stops the sweep, the deduplicated `tempSweepTotal` carries `budgetHit: true` too, even if directories were already swept, so the client still warns that residue may remain); one sweep per cascade, so per-session `tempSweep[].dirs` can sum to more than actually deleted (the client summary uses the deduplicated `tempSweepTotal`). Repeated deletes (the archived batch especially) reuse a short-TTL content cache of the temp tree (32 MB cap) instead of re-reading it, and files written within the last 2 seconds never enter it, so freshly written output is always judged from its latest bytes. A temp directory that cannot be removed (locked/denied) no longer fails the completed delete: it is counted in `tempSweepErrors` and the client summary says "N temp-output directories could not be removed (locked or denied; clean up manually later)";
- **"Delete all archived" adds no route**: the client calls `POST /api/session-purge/delete` once per archived id, so tombstoning, cascade, temp sweep and resident handling are exactly the single-session ones; it runs per item, not as a transaction;
- Panel sizes: when the host's `sessionPersistence.list()` carries a snapshot for the session, the row size is that snapshot's `sizeBytes` (no directory walk); only cache-only and disk-only rows are measured by walking. The `freedBytes` in a delete report is still the actual byte count of the directories removed.

## Redaction semantics

Frame-by-frame decompress → single-pass replacement → recompress; frame count and line structure preserved. Every secret and prefix rule is combined into one match: at the same position a secret wins over a prefix and longer values win, later rules never rescan inserted masks, and hits that produce the same mask (same first 4 chars and length) are added up. The rewritten bytes are first written to a same-directory staging file (keeping the original permissions) and verified in full (identical content + secrets absent + identical frame count); only then are they atomically renamed over the log, followed by one more verification read. A failure before the rename leaves the log untouched and removes the staging file and backup; a post-rename verification failure restores the log from the backup (a failed rollback reports the backup path). **The backup is deleted immediately on success**. A failed backup cleanup does not roll back (that would restore plaintext); it reports `backupResidual`/`backupError`, and the completion dialog lists the backup paths that could not be removed. One file failing never interrupts the others.

- Mutual exclusion: one session accepts only one redaction at a time — an in-process active set plus exclusive creation of `$DSH_HOME/state/dsh-session-purge/redact-locks/<lowercase sessionId>.lock`; a second request gets 409 (Chinese `reason` + English `reasonEn`). The winner releases the lock from `finally` on success or failure. The lock stores `pid`/`acquiredAt`/`token` and release checks the token; a lock whose owning process no longer exists or that is older than 30 minutes is stale and reclaimed.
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
├── docs/semantics*.md    # this file, in both languages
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

Error responses (list/delete/workspace/redact) are `{ ok: false, reason, reasonEn }`: `reason` is Chinese and `reasonEn` is the English copy of every error the plugin raises explicitly (including accounting/workspace problem details); unexpected non-plugin exceptions pass through their underlying text. Per-file entries in a redaction report carry `errorEn` on failure and `noteEn` when no zstd frame was found. Lock files live under `$DSH_HOME/state/dsh-session-purge/redact-locks/` (one `.lock` per session) and are not session content.
