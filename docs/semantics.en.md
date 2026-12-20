# Deletion, redaction and conversation-display contracts

This is the detailed companion to README; code and this file take precedence over summaries. Every integration point is an undocumented DSH internal surface; the compatibility baseline is 0.3.0-rc.4.

## Deletion

### Sources and ordering

```
sessionQuery.listSessions()             unified live-preferred sessions / running flags / subagent graph (fallback: sessions + persistence)
sessionProjectionCache                  validated header/title and projection rows
sessionPersistence.list()/stat()        panel size snapshots and log-location cross-check
sessions / agents                       resident object flush and live-agent ownership
storageDomain session_projcache         projection cache domain (plus on-disk fallback)
storageDomain workspace / registry      workspace records, pinned/archived sets
$DSH_HOME/sessions/<projectKey>/<id>/   on-disk session log directory
TEMP/dsh-{subprocess,spill,acl-skill,shell,workspace-changes}-*   tool-output temp directories
```

For each session (descendants before parents, breadth first, depth limit `MAX_CASCADE_DEPTH=8`):

1. Preflight running state. Session/workspace deletes inspect the entire forest to be touched (all workspace members and their subagents); any running member returns 409 for the whole request before an idle child is removed. Workspace deletion prefers `workspaceRegistry.delete()`; without it the fallback writes version-guarded registry files and rolls back on failure.
2. Flush the resident object (`sessions.flush`). An object still owned by an agent is not evicted and is reported as resident. Symlinks and paths outside their roots are refused; `stat().location` is cross-checked against the expected log directories; outside/mismatched locations fail closed with 503.
3. Remove log directories and verify absence, then clear projection/workspace domains and files (including pinned/archive refs), sweep temp outputs, and report. `purgeOne` is idempotent/retryable; an already-absent target reports `existed:false` without claiming freed bytes.
4. Record tombstones and emit `ctx.emit('api-session/removed')`. A workspace record is deleted only after every member succeeds; partial failures keep it and report `failures[]`.

### Tombstones and deferred cleanup

- Successful deletes store lowercase ids in `$DSH_HOME/state/dsh-session-purge/tombstones.json`. Legacy `$DSH_HOME/storages/dsh-session-purge/tombstones.json` migrates on a successful first read. Atomic writes preserve old permissions; unreadable/corrupt files are preserved and reported via `tombstoneError` (write failures are also reported).
- A new plugin instance's first `/list` replays entries with `deletedAt < instance start`: still-running ids stay; clean log/accounting/resident state is forgotten; otherwise the delete pipeline reruns, retaining the entry when still resident. Entries written by this process are deferred. `housekeeping` is `{checked,cleaned,removed,remaining,problems,retry}`; `retry:true` invites another `/list` attempt (services not ready, tombstone write failure, etc.).
- Disk-only directories without header/projection rows are listed (`headered:false`) and individually deletable. Orphan subagents whose parent is gone are listed too; direct subagents whose parent still exists are represented through their parent.

### Temp sweep

- Directory names are limited to `dsh-subprocess-*`, `dsh-spill-*`, `dsh-acl-skill-*`, `dsh-shell-*`, `dsh-workspace-changes-*`. Files are read as latin1 and matched against every id/variant of the deletion tree; a matching directory is removed as a whole. Symlinks are skipped.
- One sweep covers the whole tree. Budgets: `SWEEP_MAX_FILES=4000`, `SWEEP_MAX_TOTAL_BYTES=512 MiB`, depth 10; files `>32 MiB` are skipped without counting against the budget. Exhaustion sets `budgetHit:true` and warns of possible residue. Undeletable directories increment `tempSweepErrors` instead of failing the already-complete purge.
- In-process text cache: path+size+mtime, 32 MiB cap, 60 s TTL. Files modified within 2 s are neither cached nor served, so rewritten content in the same timestamp tick is read fresh. Per-directory failures skip that directory and continue.

### Archived batch delete

Client-only. Scope is fixed to every session badged archived in the panel dataset, independent of search and filters. It invokes the single-session `/delete` route sequentially in list order; clicking again stops after the in-flight request. Running items are skipped/reported, resident items are deleted. Results count deleted / already gone / unprocessed / skipped / failed and their reasons. There is no batch route and no transaction.

## Redaction

### Rules and input

- Only running sessions are refused (409); a resident UI view receives a warning only. `secrets` are full values of 6–512 characters (up to 64, any UTF-8-encodable text); `prefixes` are 4–32 `[A-Za-z0-9_-]` characters (up to 64).
- `secrets` become `[REDACTED:xxxx…lenNN]` (first four characters plus total length retained); short 6–8 character values leak most of themselves, so prefer prefix mode or rotation. Prefix mode keeps the prefix and replaces the following non-empty run of `[A-Za-z0-9_-]` with `[REDACTED]`.
- One alternation regex runs once over each frame's original text, longer secrets/prefixes first; a full secret wins over a prefix at the same position. Inserted masks are never rescanned; identical masks accumulate counts. Matching is raw text: JSON-escaped quotes/backslashes/newlines in a stored value do not match its literal form.
- The file is read only when both `stat` size and actual buffer size fit the log cap. Empty/corrupt no-zstd input is unchanged with `note/noteEn`. Genuinely malformed UTF-8 bytes are copied verbatim while valid UTF-8 runs are decoded/replaced/reencoded. A secret present only across a frame boundary is still detected by the global watcher and refused (500), never reported as no match.

### Limits and failure isolation

| Constant | Default | Meaning |
|---|---:|---|
| `REDACT_MAX_LOG_BYTES` | 64 MiB | input file size and compressed result size |
| `REDACT_MAX_OUTPUT_BYTES` | 256 MiB | cumulative decompressed bytes and cumulative redacted text bytes, each |
| `REDACT_MAX_FRAME_BYTES` | 32 MiB | one frame's decompressed or redacted output |
| `REDACT_MAX_LINE_BYTES` | 8 MiB | each logical UTF-8 line, original and redacted separately, checked across frames before join/parse |
| `REDACT_MAX_FRAMES` | 500000 | input/read-back frame count |
| `REDACT_WRITE_CHUNK_BYTES` | 1 MiB | staging coalescing target and strict per-`writeFile` ceiling |

An over-limit file is a per-file bilingual 413 validation error (`error/errorEn`): its bytes are untouched and other files continue. Reaching the cumulative output cap exactly still accepts trailing legal empty zstd frames; any non-empty tail frame is refused. All decompression/compression uses Node ≥24.9 native async zstd.

### Two-pass processing and write-back

1. Pass 1 decompresses frames asynchronously: it tracks raw newline/JSON-parse statistics, performs per-frame replacement counts, records a SHA-256 of each redacted frame, and feeds a global watcher (keeping the longest `secret.length - 1` suffix across chunks). Line statistics use `StringDecoder`; exceeding the line cap raises 413 before join/parse.
2. If structure statistics change or the final text still contains a secret (including cross-frame-only matches), the file is refused untouched. With no replacement, return `changed:false` without backup/staging.
3. Otherwise write plaintext backup `<file>.dsh-session-purge.bak`, then Pass 2 re-decompresses each frame, recomputes the same lossless redaction, proves its SHA-256, recompresses frame by frame, and appends bounded pieces to a unique staging file `<file>.<pid>.<time>.<rand>.dsh-session-purge.tmp` (first `wx` with original mode, later `a`, each write ≤ chunk cap). No full `segments/after/written` array is retained.
4. Verify staging by a complete async read-back: frame count, total output bytes, per-frame digest and secret absence. Pre-rename failures remove staging and backup while the original is untouched. On success atomically rename over the log and read-back verify again; a post-rename mismatch restores the backup (or reports its path if rollback fails).
5. After a successful redaction, delete the backup. Cleanup failure does **not** roll back the redacted log; the entry carries `backupResidual` and `backupError`. Report fields: `files[{file,changed,frames,bytesBefore,bytesAfter,replacements,note?,noteEn?,backupResidual?,backupError?,error?,errorEn?}]`, `changedFiles`, `totalReplacements`, `backupsResidual`, `failures`.
6. Peak memory is roughly one compressed input buffer (≤64 MiB, released before read-back) plus one frame buffer, at most one unterminated line buffer per tracker (≤8 MiB), and a ≤1 MiB write chunk. Two decompression passes, recompression and read-back cost more CPU/time than a synchronous single pass. A forced kill can leave plaintext `.bak/.tmp` files that are never auto-cleaned. Malformed bytes remain but line/watcher accounting sees the U+FFFD decoding, so many invalid bytes can reach the line cap early.

### Concurrency lock

- Process-local `activeRedactions` plus cross-process `$DSH_HOME/state/dsh-session-purge/redact-locks/<lowercase id>.lock`. JSON holds `pid`, `acquiredAt`, `token`; exclusive `wx` creation; a concurrent request gets 409. Release verifies the owner token and never deletes a newer owner.
- Liveness is PID-only. A live recorded PID is never reclaimed by age. A dead PID is stale immediately; a damaged/no-PID lock becomes stale only after its 5-second freshness window.
- Reclaim uses a generation guard: key is `token:<token>` for valid locks or raw-byte SHA-256 otherwise; guard path `<lock>.reclaim/<key>.<epoch>.guard`, published with `link()` from a unique temp JSON. Exactly one epoch wins a generation. A live guard owner causes a retryable 409; a dead owner's guard can be superseded by a higher epoch; corrupt/unreadable guards return 503. The winner re-reads the lock, proves it is still the observed stale generation, removes only that lock, and creates its own with `wx`. Late reclaimers cannot delete the new lock. The winner cleans that key's guards and attempts to remove an empty directory. Hard links are required (else guarded error); corrupt guards need manual cleanup; PID reuse conservatively prevents reclaim.

## Conversation display: auto-expand and collapse

### Candidates and decisions

- Only collapsible Think rows (`[data-variant="think"][data-state]`) and non-flat step groups (`[data-step-process]:not([data-group-expanded-mode])`) with `button[data-process-activity][aria-expanded]`. Any node carrying `data-tool`, `data-sample`, or `data-program-call` is rejected before collection/read/manual ownership, including artificial Think/group overlaps. Flat groups, historical/non-collapsible rows and command/tool status rows are ignored.
- Think `data-state` is active for `preparing`/`running` and settled for `ok`/`error`/`stopped`. Group state maps presence of `[data-shimmer]` inside its header control to active vs settled. `aria-expanded` must be exactly `'true'` or `'false'`; a changed contract releases ownership.
- Active + collapsed → `expand`; settled + open + `owned:true` → `collapse`; otherwise null. Same action retries are spaced 1000 ms; `attempts ≥ 3` never dispatches again. Only a dispatched click counts (`click()` returns without throwing and control is not disabled); confirming an expansion resets attempts so collapse has its own budget. After the third attempt without confirmation, the element is added to a weak `exhausted` set and removed from `tracked`; it is never auto-clicked or owned again while alive.

### Ownership and host commits

The runtime keeps `WeakSet readerOwned` (sticky manual takeover), weak `exhausted`, and `tracked: Map<row, entry>` only for elements that may need later action:

```
entry = { owned, awaitingExpand, attempts, lastAction, lastAttemptAt }
```

- Dispatching expand sets `awaitingExpand=true`; a subsequent read with `aria-expanded=true` sets `owned=true`, `attempts=0`. Still false keeps awaiting and consumes retry budget. Reading false for an `owned` row deletes the entry immediately (host reset/fold or our collapse committed).
- Dispatching collapse keeps `owned`; a sync/late `aria-expanded=false` deletes the entry. A third unconfirmed collapse attempt marks `exhausted` and deletes it without more retries.
- Losing candidate/control shape, manual takeover, removal from the DOM (including an entire removed wrapper), and `dispose()` all release entries. `stop()` / switching off clears all `tracked` and `pending`, releasing prior ownership; passive listeners still remember manual and IME state while off.

### Triggers, gates and interaction

- `MutationObserver` watches subtree childList and attributes `data-state`, `data-expanded`, `aria-expanded`, `data-shimmer`, `data-group-expanded-mode`, `data-chat-running`, `data-variant`, `data-tool`, `data-sample`, `data-program-call`. Added/removed nodes, attribute changes, and mutations on an already tracked row enter `pending`; one microtask evaluates the whole batch, and `refresh()` requeues `tracked` when native permission becomes allowed. There are no `requestAnimationFrame`, polling/cooling timers, `scrollend` waits, or scroll-position writes; only IME settlement uses one macrotask.
- While `[data-chat-running="true"]` exists (including `data-holding`), every collapse is skipped and ownership retained. The observer remembers the previous global value and re-queues `tracked.keys()` only on true→false. Hosts with no marker use legacy collapse-after-settled behavior. The query spans the runtime root; simultaneous chat views share this global gate.
- Collapse proceeds only when optional native `env.collapseAllowed()` returns strict `true`. `startAutoDisclosure` builds it with `autoDisclosureNativeGate(configForms)`. Missing/null `configForms` or `get('ui-chat') === null` → `null` gate (legacy host, collapsing allowed). Present false/malformed services, throwing getters or missing `getSnapshot` → always deny. Each snapshot read starts denied; only `status === 'ready'` or `'unavailable'` can supply `value`; other/throwing/malformed snapshots stay denied until a valid update. `autoDisclosureNativePolicy`: Desktop default `standard`, Web default `detailed`; `compact/standard/detailed/verbose` pass through, legacy `normal/expanded` mean `detailed`; `collapseTiming` accepts `next-input` or `completion`, invalid means `completion`. Collapse is allowed only when mode is not `verbose` and timing is `completion`. All gate listeners share one native subscription and are notified only when effective permission changes; unsubscribing the last releases it. `runtime.refresh()` only requeues `tracked`. Native controls update optimistically while the shared form reflects Host-accepted values, so the short window before acceptance may follow the previous snapshot.
- Manual takeover: document bubble `click` and `keydown` (`Enter`/`Space`). The target must be inside a candidate's own disclosure header/row or `button[data-process-activity]` and be/inside that candidate's actual control. Links/accessories in the body and inner actions that stop propagation do not count. A match adds sticky `readerOwned` and releases the entry. `autoClicking` prevents synthetic clicks from counting as manual.
- Focus: plain Think controls are never pre-focused. After any automatic click that moved focus, the prior reading focus is restored with `preventScroll` (or the clicked control is blurred when there was no meaningful prior focus). Before clicking a step-group header, that button is pre-focused with `preventScroll`, making the host header's own unconditional `focus()` a no-scroll no-op. Restoration runs in `finally`, including when the host handler throws after moving focus. Keyboard focus already inside open content skips collapse and releases ownership.
- IME: `compositionstart` sets composing and defers all automatic clicks/focus moves. `compositionend` keeps scheduling blocked and uses a one-shot `setTimeout(run, 0)` task to rescan, so the host/editor's own `compositionend` handlers finish first; browsers may run microtask checkpoints between listeners, so a microtask is insufficient. A generation counter invalidates tasks left by a new composition, switching off/re-enabling, or disposal. Passive listeners remain while off; `dispose()` removes listeners, disconnects the observer, and clears state.

## Layout and interfaces

```
lib/index.js         host: delete/redact/locks
lib/client.js        client: panel/redaction dialog/auto-disclosure runtime
locale/{en,zh}.json  title and description metadata
docs/semantics*.md   these contracts
test/                host and client Node tests
scripts/self-check.mjs  package surface, metadata, documentation counts
```

Four routes register on `ctx.connection.fetch` (DSH authentication/Origin checks; owner peers only):

```
GET  /api/session-purge/list             → { ok, sessions[], housekeeping }
POST /api/session-purge/delete           { sessionId } → report (deleted[],freedBytes,projRows,wsRefs,tempSweep[],tempSweepTotal,tempSweepErrors,live[],descendants[],cascadeTruncated,existed,tombstoneError?)
POST /api/session-purge/delete-workspace { workspaceId } → report (deleted[],failures[],freedBytes,...,workspaceRecordDeleted,cascadeTruncated,tombstoneError?)
POST /api/session-purge/redact           { sessionId, secrets?, prefixes? } → { ok, sessionId, files[], changedFiles, totalReplacements, backupsResidual, failures }
```

Errors are `{ ok:false, reason, reasonEn }`: Chinese `reason` plus English `reasonEn` for explicit plugin errors; unexpected exceptions propagate as 500. Routes lowercase/normalize and validate ids (UUID, `session-<uuid>`, or `qqb-p-<QQ>-<hex32>`); workspace ids are ≤200 characters without newlines. Locks/guards live in the plugin state directory, not session content.
