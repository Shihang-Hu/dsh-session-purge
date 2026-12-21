# dsh-session-purge

[![self-check](https://github.com/Shihang-Hu/dsh-session-purge/actions/workflows/self-check.yml/badge.svg?branch=main)](https://github.com/Shihang-Hu/dsh-session-purge/actions/workflows/self-check.yml)

English | [简体中文](README.md)

> [!IMPORTANT]
> Community third-party plugin, not affiliated with DeepSeek. Every integration point is an internal Harness surface (undocumented API).
> Compatibility baseline: `@deepseek-ai/dsh-desktop` **0.3.0-rc.4** on Windows x64, Node **≥24.9**. Nightly/alpha updates may break compatibility silently; after upgrading DSH, recheck auto-disclosure in a live page and run `npm run verify` (expect **161/161**). See [Known limitations](#known-limitations-verbatim).

> [!WARNING]
> **Deletion is permanent; there is no recycle bin.** Logs, projection cache, workspace accounting and tool-output temp directories are removed. Redaction only rewrites local logs and is **not a substitute for key rotation**.

This plugin manages DeepSeek Harness session data:

- **Permanent deletion** of one session, a workspace, or all archived sessions in the panel, including subagent cascades and managed residue.
- **In-place redaction** of full secret values or prefix matches inside the session's zstd log, preserving conversation history and frame layout with verification, rollback or no-write on failure.
- **Conversation display** that auto-expands active reasoning (Think) rows and live step-group headers while running. It never auto-collapses; all collapsing belongs to the native interface and its settings.

## Entry points

| Location | Function |
|---|---|
| Settings → **Session cleanup** | Workspace-grouped session list (collapsed by default, expanded while searching), refresh/search, "Cache accounting only" filter, per-session redact/copy ID/two-click delete, two-click workspace delete, and the "Delete all archived" strip above the list. |
| Bottom **Conversation display** block | Switch **"Auto-expand reasoning and step groups while running"** (on by default). Only Think/reasoning rows and live step-group headers participate; tool cards never do. |
| Bottom **Reset page UI layout** block | Console instructions that clear only the layout whitelist; see [Page layout reset](#page-layout-reset). |

Session, workspace and archived-batch deletes use a two-click confirmation in the same slot; `Esc`, 10 seconds, or clicking elsewhere disarms it. Running checks include sessions/subagent descendants hidden by the current view; a partially failed workspace delete keeps its record and reports each failure. The archived batch calls the single-session route once per id, is not a transaction, skips running sessions, deletes resident ones, and can stop after the current request. Results appear in a fixed bottom notice (it never shifts list scroll; close with ×/`Esc` or after 15 seconds).

The panel, notices and redaction dialog follow the DSH `locale` service (Chinese/English). Host errors carry `reason` and `reasonEn`; per-file redaction details carry `errorEn`/`noteEn`, falling back to Chinese on older hosts.

## Conversation display: expand only, never collapse

There is only one automatic action: expand an **active, collapsed** candidate once after waiting and rechecking. The plugin never sends a collapse click.

**Only two candidate kinds**

| Candidate | Structure and active condition |
|---|---|
| Think/reasoning row | `[data-variant="think"][data-state]`, clicked through its own disclosure control; `preparing`/`running` are active, `ok`/`error`/`stopped` settled. |
| Step-group header | `button[data-process-activity][aria-expanded]` inside a non-flat `[data-step-process]` (no `data-group-expanded-mode`); active while the control contains `[data-shimmer]`. |

Nodes carrying `data-tool`, `data-sample` or `data-program-call`, plus open, settled, flat, malformed or other rows, are never clicked or tracked; tool-call cards never participate.

**One expansion request**

1. **Wait an 800 ms settle window**: each fresh request stays in `tracked` behind one timer, giving a newly mounted view's native restore scroll room. Repeated observations in the window do not push the deadline out. A removal record always cancels the old timer, even if the same node was reattached before the asynchronous callback ran; the addition then starts a complete fresh window.
2. **Recheck, then dispatch once**: when due, the row must still be connected, active, collapsed, control-shaped and unclaimed. `aria-expanded=true` (synchronous or late) confirms and releases the request.
3. **Bounded retries**: an actual dispatch is not repeated within one second, up to three times, without another settle wait. Only a later observed DOM mutation retries; nothing self-schedules a throttle timer. A third unconfirmed dispatch enters the weak `exhausted` set. A disabled control or a synchronous throw by `control.click()` itself does not count as dispatched; browsers report host handler exceptions separately and `click()` returns normally, so that dispatch still counts. If the first dispatch never happens (zero prior dispatches), the request is released; an observed change such as removing `disabled` re-queues it for a full settle window. If an unconfirmed dispatch already exists, only the failed retry is rolled back: its throttle, remaining budget and elapsed settle window are retained, and later observed changes may retry. Any later valid `aria-expanded=true` confirms and clears exhaustion. If the host folds an active row again after confirmation, that is a fresh request with a new 800 ms wait; settled rows the host closed are not reopened.

Tradeoff: a row already collapsed when first observed that settles within 800 ms is not expanded later by the plugin; rows the native UI opens itself are unaffected. **Priorities and cost**: the plugin never collapses, never reads/writes `ui-chat`/`configForms`, does not depend on a running marker, and therefore cannot trigger the native `keepAboveClosing` fold reservation. It never writes `scrollTop`, listens to scrolling or polls. DOM changes coalesce into one microtask; the only timed work is at most one 800 ms settle timer per request and a one-shot macrotask after IME composition. Collapsing always belongs to the native interface and settings.

**Manual input, focus, IME and switch**

- Only clicking or keyboard-activating (`Enter`/`Space`) a candidate's own control counts as manual takeover and permanently blocks automatic action on that row, including choices made while the switch is off. Body clicks, links and accessory buttons do not count. Host expansion, inactivity, a tool marker, lost candidate/control shape, removal or switching off releases the request and cancels its timer.
- Plain Think controls are never pre-focused. Only a step-group header is pre-focused with `focus({preventScroll:true})` before its click, and the previous reading focus is restored, including in `finally` if the host handler throws.
- Automatic clicks and focus moves pause during IME composition; a due settle timer only queues. After `compositionend`, work still waits a one-shot macrotask so host/editor handlers finish first; a new composition, switching off or disposal invalidates stale tasks.
- The switch lives in `localStorage['dsh.session-purge.auto-disclosure']` (on by default; `'0'` off, `'1'`/missing/invalid on) and is effective immediately; other tabs are not watched live. Switching off immediately clears queued requests, timers and attempt counters; sticky manual choices and weak exhausted memory last until disposal, and re-enabling scans only currently mounted candidates. Auto-disclosure relies on undocumented chat DOM; host changes may make it skip silently without affecting delete/redact.

See the [semantics reference](docs/semantics.en.md) for complete fields and failure boundaries.

## Page layout reset

Copy the instruction from the bottom of Session cleanup and run it in F12 → Console (if the reload lands blank, restart the client manually):

```js
['dsh.sidebar-right.v1','dsh.sidebar-browser.v1','dsh.workspace.view.v5','dsh.conversation.contentWidth','dsh.trajectory'].forEach(p=>Object.keys(localStorage).filter(k=>k.startsWith(p)).forEach(k=>localStorage.removeItem(k)));
location.reload();
```

Only the layout whitelist prefixes (including per-session keys) are cleared; shortcuts, drafts, terminals and scheduled tasks are untouched.

## Deletion semantics

- Four routes on `ctx.connection.fetch` (`GET /api/session-purge/list`, `POST .../delete`, `.../delete-workspace`, `.../redact`) use DSH authentication and Host/Origin checks and admit only owner peers.
- Enumeration prefers `sessionQuery.listSessions()`; titles prefer validated projection-cache rows; sizes prefer persistence snapshots. Disk-only directories without headers and orphan subagents whose parent no longer exists are listed and can be deleted individually. Older hosts fall back to public store/persistence APIs.
- Logs are deleted and verified gone before projection/workspace accounting is cleared and verified. Paths are confined to expected roots, symlinks are refused, and `sessionPersistence.stat().location` is cross-checked before delete/redact (mismatch → 503 fail-closed). Any running session (including a cascade descendant or a workspace member's subagent forest) rejects the whole operation before the first file is removed. Resident sessions are flushed then cleaned; those still held by an agent are reported. Cascade depth is capped at 8 and truncation is reported as `cascadeTruncated`.
- Workspace deletion prefers `workspaceRegistry.delete()` (recoverable across restart). Only without it does the plugin fall back to guarded registry files with version-header checks and rollback; partial member failure keeps the workspace record.
- Successful deletes record ids in `$DSH_HOME/state/dsh-session-purge/tombstones.json` (legacy `storages/` file migrates on first read). The next plugin instance's first `/list` replays those ids to clear cache rows written by shutdown; `deletedAt < instance start` fences deletes from the current process. Corrupt tombstones are preserved and reported.
- Temp cleanup is content-attributed: only directories matching `dsh-{subprocess,spill,acl-skill,shell,workspace-changes}-*` whose content mentions an id are removed. A cascade tree is swept once under a 4000-file/512 MiB scan budget, files over 32 MiB are skipped, and a bounded short-TTL text cache avoids rereading across batch deletes. Undeletable directories count in `tempSweepErrors` instead of failing the delete; budget exhaustion reports possible residue. Full ordering, fields and guards are in the [semantics reference](docs/semantics.en.md).

## Redaction semantics

- Only running sessions are refused. A resident session open in the UI gets a warning (the view may keep showing old content) but is not blocked. Full values (6–512 characters, masked keeping the first 4 and the length) and prefixes (4–32 characters, keeping the prefix and clearing the following alphanumerics/`_`/`-`) are matched in one pass, longest first, without rewriting inserted masks.
- Same-session mutex: an in-process set plus `$DSH_HOME/state/dsh-session-purge/redact-locks/<lowercase id>.lock`. A live PID's lock is never stolen by age. Dead-PID locks are immediately stale; damaged/no-PID locks become stale after a 5-second freshness window. Stale reclaim uses a per-generation atomic guard (requires hard links) so only one reclaimer wins and late reclaimers never delete a new lock. Release is token-checked in `finally`.
- zstd is processed frame by frame asynchronously. The redacted log is staged in the same directory, verified, atomically renamed over the original and read back. Failures keep/restore the original and clean staging. Backup cleanup failure does not undo a verified redaction; it is reported as `backupResidual/backupError`. Line structure and a global residual-secret watcher must pass; a secret only spanning frames is refused rather than reported as "no match". Genuinely invalid UTF-8 bytes are preserved verbatim while valid runs are still redacted.
- Limits: **64 MiB** original/result log, **256 MiB** cumulative decompressed and redacted text, **32 MiB** per frame, **8 MiB** per logical UTF-8 line (original and redacted checked separately before join/parse), at most **500000** frames, and every staging `writeFile` is strictly **≤1 MiB**. Oversized files fail individually with bilingual 413 or write-back verification errors while other files continue and the original stays untouched. Complete bounds and memory/CPU tradeoffs are in the [semantics reference](docs/semantics.en.md).

## Layout and installation

```
lib/index.js        host half: deletion/redaction pipelines, locks, authenticated fetch routes
lib/client.js       client half: settings panel, redaction dialog, auto-disclosure runtime
docs/semantics*.md  detailed contracts in English/Chinese
locale/ icon.svg    plugin-manager metadata and icon
test/               Node tests (host + client with a minimal fake DOM)
scripts/self-check.mjs  package surface, metadata and documentation-count checks
```

No npm dependencies; Node ≥24.9. Install the repository as `node_modules/dsh-session-purge` in a DSH profile and load it there, or use the host plugin manager (this modifies the profile). Client-only updates need a page reload; host-half changes also need a client restart.

## Tests

```bash
npm run verify   # syntax + self-check + all tests
```

Current suite: **161/161** (host 105, client 56). GitHub Actions runs self-check, the full suite and `npm pack --dry-run` on Ubuntu and Windows with Node 24 for pushes and pull requests; runtimes without zstd skip redaction cases as designed. Self-check verifies package/docs counts.

Current verification: `npm run verify` (**161/161**, self-check 53), pack preflight and independent review. This release is an internal consolidation and regression hardening, not a new real-desktop retest. The latest desktop evidence remains the executable candidate for the 0.6.2 settle window: 0.6.1 stopped above the tail in three runs, an 800 ms-delay control still expanded and kept following (139/139), and first synthetic clicks in two reloaded candidate runs occurred after native restoration and actually expanded the step group. The final committed build was not revalidated after a desktop restart; full samples, limits and untested items are in the 0.6.2 entry of `CHANGELOG.md`.

## Known limitations (verbatim)

- **Deletion is irreversible** and does not reclaim `attachments` reference counts. Archived batching is not transactional or all-or-nothing. Temp cleanup is content-attributed: output that never mentions an id survives; another session's directory that mentions the id is removed wholly, even while live. Files >32 MiB are skipped silently and budget exhaustion may leave residue. A tiny race remains between cascade preflight and per-node deletes; a retry cleans the survivors.
- Non-canonical mixed-case on-disk directories may be missed on case-sensitive filesystems. A resident session still owned by an agent is conservatively skipped and reported for a restart; pre-tombstone historical residue needs one manual cleanup; Electron's renderer cache may briefly show old content (inferred).
- **Redaction matches raw text**: logs are JSONL, so quotes/backslashes/newlines in a secret are escaped and a literal full-value search misses them; use prefix mode or rotate. Logs with any line >8 MiB are refused with 413 (not deleted) and need external splitting/rotation; multi-pass asynchronous verification costs more CPU/wall time than the old synchronous version. Force-killing a write-back may leave plaintext `*.dsh-session-purge.bak`/`.tmp` files that are not auto-cleaned; delete them manually. Malformed bytes are preserved but line accounting and the watcher use the U+FFFD view, so many invalid bytes can hit the line cap earlier; recycled live PIDs can block lock reclaim; guards require hard-link support and corrupt guards need manual attention.
- **Auto-disclosure** depends on undocumented chat DOM; host changes or renamed fields can make it skip silently. Because the plugin never auto-collapses, settled reasoning stays open through a long turn until the native interface folds it under its own work-details settings. Turning the plugin switch off stops expansion and clears queued requests and attempt counters (the weak exhausted memory lasts until disposal) but never folds anything.
- Only Chinese/English client copy is provided; other UI languages fall back to English/static Chinese dictionaries. Cancelling a redaction wait abandons only the client wait; the host operation may still finish in the background.
