# dsh-session-purge

[![self-check](https://github.com/Shihang-Hu/dsh-session-purge/actions/workflows/self-check.yml/badge.svg?branch=main)](https://github.com/Shihang-Hu/dsh-session-purge/actions/workflows/self-check.yml)

English | [简体中文](README.md)

> [!IMPORTANT]
> Community third-party plugin, not affiliated with DeepSeek. Every integration point is an internal Harness surface (undocumented API).
> Compatibility baseline: `@deepseek-ai/dsh-desktop` **0.3.0-rc.4** on Windows x64, Node **≥24.9**. Nightly/alpha updates may break compatibility silently; after upgrading DSH, recheck auto-disclosure in a live page and run `npm run verify` (expect **157/157**). See [Known limitations](#known-limitations-verbatim).

> [!WARNING]
> **Deletion is permanent; there is no recycle bin.** Logs, projection cache, workspace accounting and tool-output temp directories are removed. Redaction only rewrites local logs and is **not a substitute for key rotation**.

This plugin manages DeepSeek Harness session data:

- **Permanent deletion** of one session, a workspace, or all archived sessions in the panel, including subagent cascades and managed residue.
- **In-place redaction** of full secret values or prefix matches inside the session's zstd log, preserving conversation history and frame layout with verification, rollback or no-write on failure.
- **Conversation display** that can auto-expand running reasoning (Think) rows and live step-group headers, then collapse only plugin-owned items after the turn ends when native settings allow.

## Entry points

| Location | Function |
|---|---|
| Settings → **Session cleanup** | Workspace-grouped session list (collapsed by default, expanded while searching), refresh/search, "Cache accounting only" filter, per-session redact/copy ID/two-click delete, two-click workspace delete, and the "Delete all archived" strip above the list. |
| Bottom **Conversation display** block | Switch **"Auto-expand reasoning and step groups while running"** (on by default). Only Think/reasoning rows and live step-group headers participate; tool cards never do. |
| Bottom **Reset page UI layout** block | Console instructions that clear only the layout whitelist; see [Page layout reset](#page-layout-reset). |

Session, workspace and archived-batch deletes use a two-click confirmation in the same slot; `Esc`, 10 seconds, or clicking elsewhere disarms it. Running checks include sessions/subagent descendants hidden by the current view; a partially failed workspace delete keeps its record and reports each failure. The archived batch calls the single-session route once per id, is not a transaction, skips running sessions, deletes resident ones, and can stop after the current request. Results appear in a fixed bottom notice (it never shifts list scroll; close with ×/`Esc` or after 15 seconds).

The panel, notices and redaction dialog follow the DSH `locale` service (Chinese/English). Host errors carry `reason` and `reasonEn`; per-file redaction details carry `errorEn`/`noteEn`, falling back to Chinese on older hosts.

## Conversation display: auto-expand and collapse

**Scope**: only two candidate kinds, and any node carrying a tool marker is rejected before collection or evaluation.

- Think/reasoning rows: `[data-variant="think"][data-state]`, toggled through their own disclosure control. `preparing`/`running` are active; `ok`/`error`/`stopped` are settled.
- Step-group headers: a non-flat `[data-step-process]` (no `data-group-expanded-mode`) containing `button[data-process-activity][aria-expanded]`. A header is live while it contains `[data-shimmer]`, and settled once that disappears.
- Tool cards (`data-tool`, `data-sample`, `data-program-call`), history rows, non-collapsible cards and other rows are never clicked, tracked or claimed.

**Actions**:

- Active + collapsed → expand automatically. Active + already open → do nothing.
- Settled + open → auto-collapse only when this plugin confirmed expanding it, the reader never took it over, native settings allow it, and the native turn is no longer running.
- While `[data-chat-running="true"]` is present (including the brief `data-holding` settlement placeholder), the plugin only expands and never collapses. This avoids the large native `keepAboveClosing` fold reservation below streaming output. When the marker goes away the runtime requeues its owned items. Older hosts without the marker keep the legacy "collapse after settling" behavior.
- **Read-only native settings**: an optional `ctx.get('configForms')` gives access to accepted `ui-chat` snapshots. The plugin never writes them, copies native controls, or adds them to hard `inject` dependencies. Auto-collapse is allowed only when Work details is not `verbose` and When to Collapse is `completion`; under `next-input` or `verbose` it only expands and keeps ownership, letting a host reset or a later permissive setting handle folding. `loading`, malformed/empty/unknown snapshots, throwing services/getters conservatively forbid collapsing. `unavailable` keeps the last accepted value; a missing legacy form keeps legacy behavior. Native controls update optimistically and the shared form publishes after Host acceptance, so that short window may still follow the old value. All listeners share one native subscription and are notified only when the effective permission changes.
- **No scroll or polling scheduler**: DOM changes coalesce into one microtask, and `refresh()` requeues tracked items when native permission becomes allowed. The runtime never writes `scrollTop`, does not wait for `scrollend`, and has no cooling/polling timers, layout barriers or global serial gate. A live group and its running Think rows may expand in the same pass; the only timed task is the one-shot macrotask after IME composition.

**Manual input, focus and IME first**:

- Only clicking or keyboard-activating a candidate's own control counts as manual takeover; it releases ownership permanently. Clicks in the open body, links or accessory buttons do not count. Keyboard focus inside open content protects it from auto-collapse and releases ownership. Host resets (`aria-expanded=false`) and node removal also release it.
- Only a step-group header is pre-focused with `focus({preventScroll:true})` before its click, neutralizing the host header's own unconditional `focus()` so the transcript does not scroll; the previous reading focus is restored. Plain Think controls are not pre-focused. Focus restoration also runs in `finally` if the host click handler throws after moving focus.
- Automatic clicks pause during an IME composition (`compositionstart` to `compositionend`). After composition ends, work stays blocked until a one-shot macrotask, so the host/editor's own `compositionend` handlers finish first (browsers can run microtask checkpoints between listeners). A new composition, switching off, or disposal invalidates the stale task. Each action is attempted with a one-second same-action interval and at most three dispatches; a confirmed expansion resets the budget for collapsing. A third unconfirmed attempt is terminal (remembered weakly), so later DOM mutations cannot restart retries and detached nodes are not retained. Closing the switch immediately releases current ownership and clears queued work; passive listeners still remember manual and IME state while off, and re-enabling scans only currently mounted active/collapsed candidates.

**Switch and lifecycle**: stored in `localStorage['dsh.session-purge.auto-disclosure']` (`'1'`/`'0'`; missing or invalid means on), on by default and effective immediately. Turn it off by unchecking the switch, or run `localStorage.setItem('dsh.session-purge.auto-disclosure','0')` and reload; delete the key to restore the default. Changing it in another tab is not observed live (DSH Desktop's single window is unaffected). The plugin tears down observers/listeners on dispose. These features rely on internal DOM/`configForms` contracts; host changes can make automation skip silently without affecting the delete/redact panel or other UI.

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

Current suite: **157/157** (host 105, client 52). GitHub Actions runs self-check, the full suite and `npm pack --dry-run` on Ubuntu and Windows with Node 24 for pushes and pull requests; runtimes without zstd skip redaction cases as designed. Self-check verifies package/docs counts.

For 0.6.0, verification covers `npm run verify`, an independent read-only audit and final review, `npm pack --dry-run`, and an installed-copy sync hash check. The 0.5.49 isolated real DSH Web Host 0.3.0-rc.4 + Edge 159 headless/CDP scripted-model run recorded 390 samples with `followingTail=true`, max gap 0, zero fold spacer and zero mid-turn collapse. That historical result is not a live end-to-end validation of 0.6.0; this round did not call an external real model or manually accept the UI in native Electron.

## Known limitations (verbatim)

- **Deletion is irreversible** and does not reclaim `attachments` reference counts. Archived batching is not transactional or all-or-nothing. Temp cleanup is content-attributed: output that never mentions an id survives; another session's directory that mentions the id is removed wholly, even while live. Files >32 MiB are skipped silently and budget exhaustion may leave residue. A tiny race remains between cascade preflight and per-node deletes; a retry cleans the survivors.
- Non-canonical mixed-case on-disk directories may be missed on case-sensitive filesystems. A resident session still owned by an agent is conservatively skipped and reported for a restart; pre-tombstone historical residue needs one manual cleanup; Electron's renderer cache may briefly show old content (inferred).
- **Redaction matches raw text**: logs are JSONL, so quotes/backslashes/newlines in a secret are escaped and a literal full-value search misses them; use prefix mode or rotate. Logs with any line >8 MiB are refused with 413 (not deleted) and need external splitting/rotation; multi-pass asynchronous verification costs more CPU/wall time than the old synchronous version. Force-killing a write-back may leave plaintext `*.dsh-session-purge.bak`/`.tmp` files that are not auto-cleaned; delete them manually. Malformed bytes are preserved but line accounting and the watcher use the U+FFFD view, so many invalid bytes can hit the line cap earlier; recycled live PIDs can block lock reclaim; guards require hard-link support and corrupt guards need manual attention.
- **Auto-disclosure** depends on undocumented chat DOM and optional `configForms`; host changes, renamed fields, multiple chat views, or a late service registration can make it skip silently or let a global running marker affect other views. `unavailable` with no accepted value and a missing legacy form use compatibility fallbacks rather than strict denial. The plugin does not replace native whole-turn folding. Turning the switch off releases current ownership; re-enabling handles only currently active candidates.
- Only Chinese/English client copy is provided; other UI languages fall back to English/static Chinese dictionaries. Cancelling a redaction wait abandons only the client wait; the host operation may still finish in the background.
