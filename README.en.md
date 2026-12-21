# dsh-session-purge

[![self-check](https://github.com/Shihang-Hu/dsh-session-purge/actions/workflows/self-check.yml/badge.svg?branch=main)](https://github.com/Shihang-Hu/dsh-session-purge/actions/workflows/self-check.yml)

English | [简体中文](README.md)

> [!IMPORTANT]
> Community third-party plugin, not affiliated with DeepSeek. Every integration point is an internal Harness surface (undocumented API).
> Compatibility baseline: `@deepseek-ai/dsh-desktop` **0.3.0-rc.4** on Windows x64, Node **≥24.9**. Nightly/alpha updates may break compatibility silently; after upgrading DSH, recheck auto-disclosure in a live page and run `npm run verify` (expect **155/155**). See [Known limitations](#known-limitations-verbatim).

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

**Scope**: only two active candidate kinds, and any node carrying a tool marker is rejected before collection or evaluation.

- Think/reasoning rows: `[data-variant="think"][data-state]`, toggled through their own disclosure control. `preparing`/`running` are active; `ok`/`error`/`stopped` are settled.
- Step-group headers: a non-flat `[data-step-process]` (no `data-group-expanded-mode`) containing `button[data-process-activity][aria-expanded]`. A header is live while it contains `[data-shimmer]`, and settled once that disappears.
- Tool cards (`data-tool`, `data-sample`, `data-program-call`), history rows, settled rows, non-collapsible cards and other rows are never clicked or tracked.

**Actions**:

- Active + collapsed → expand automatically after the first-dispatch settle window. Active + already open → do nothing.
- **Every fresh request waits 800 ms before its first dispatch**: if the native restore scroll of a newly mounted view is followed immediately by a synthetic expansion, Electron can mistake that growth for reader movement and clear its follow state. Each fresh request therefore stays in `tracked` until its timer is due, then clicks only if the row is still connected, active, collapsed and not manually claimed. Retries after that dispatch keep the one-second throttle and three-attempt cap measured from the actual dispatch; they do not wait another settle window. If the host later folds an active row after confirmation, that is a fresh request with a fresh wait. Manual activation, a host expansion, lost eligibility, removal, a tool marker or switching off cancels the timer. A removal record always cancels the old timer: even when a real asynchronous `MutationObserver` delivers its batch after the same node was reattached, the matching addition starts a fresh complete window. Tradeoff: a row that is already collapsed when first observed and becomes settled within 800 ms is not expanded later by the plugin; rows the native UI opens itself are unaffected.
- **No collapse click is ever sent**: settled rows, rows already open, or rows just folded by the host are never closed by the plugin. After a turn ends, whether and when to fold is entirely the native interface's decision. When the host folds a settled row under its own settings, the plugin only keeps observing and does not reopen it. The plugin does not read or write `ui-chat` preferences, does not read `configForms`, and does not depend on a running marker, so it cannot create the native `keepAboveClosing` fold reservation during a turn.
- **No scroll writes, scroll listeners or polling**: DOM changes coalesce into one microtask. The only timed tasks are at most one one-shot 800 ms settle timer per tracked fresh request and the one-shot macrotask after IME composition; there are no `scroll`/`scrollend` listeners, cooling/polling timers, layout barriers or global serial gate. The settle window only gives native restoration room: the plugin never writes `scrollTop` and never reads or overwrites the native follow switch.
- **Bounded expansion retries**: after the settle window, an actual dispatch is not repeated on the same control within one second, with at most three dispatched attempts. A disabled control or a synchronous throw from the `control.click()` call itself does not count as dispatched; in real browsers an exception from a host event handler is reported separately and does not propagate out of `click()`, so that dispatch still counts. `aria-expanded=true` (synchronously or from a late commit, including after the third dispatch) confirms and clears both the tracked entry and the exhausted mark; if the host then folds that row again while it is still active, that is a fresh expansion request with a fresh budget. Only a third attempt that remains unconfirmed enters the weak terminal set, where it is never clicked again or retained strongly.

**Manual input, focus, IME and switching**:

- Only clicking or keyboard-activating a candidate's own control counts as manual takeover and permanently blocks automatic action on that row. Clicks in the body, links or accessory buttons do not count. Manual choices made while the switch is off are remembered too. Node removal or loss of the candidate/control contract (inactive state, flat group, malformed `aria-expanded`, a later tool marker) immediately releases tracked entries and cancels their scheduled settle timers.
- Only a step-group header is pre-focused with `focus({preventScroll:true})` before its click, neutralizing the host header's own unconditional `focus()` so the transcript does not scroll; the previous reading focus is then restored. Plain Think controls are not pre-focused. Focus restoration also runs in `finally` if the host click handler throws after moving focus.
- Automatic clicks pause during an IME composition. A settle timer that becomes due during composition only queues work and never clicks. After `compositionend`, work stays blocked until a one-shot macrotask, so the host/editor's own composition handlers finish first (browsers can run microtask checkpoints between listeners). A new composition, switching off, or disposal invalidates the stale task.

**Switch and lifecycle**: stored in `localStorage['dsh.session-purge.auto-disclosure']` (`'1'`/`'0'`; missing or invalid means on), on by default and effective immediately. Turn it off by unchecking the switch, or run `localStorage.setItem('dsh.session-purge.auto-disclosure','0')` and reload; delete the key to restore the default. Changing it in another tab is not observed live (DSH Desktop's single window is unaffected). Switching off immediately clears queued expansion requests and attempt counters; sticky manual choices and the weak exhausted memory remain until disposal, and re-enabling scans only currently mounted active collapsed candidates. The plugin tears down observers/listeners on dispose. This feature relies only on internal chat DOM; host changes can make automation skip silently without affecting the delete/redact panel or other UI.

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

Current suite: **155/155** (host 105, client 50). GitHub Actions runs self-check, the full suite and `npm pack --dry-run` on Ubuntu and Windows with Node 24 for pushes and pull requests; runtimes without zstd skip redaction cases as designed. Self-check verifies package/docs counts.

For 0.6.2, the delivered build passes `npm run verify` (**155/155**, self-check 53), `npm pack --dry-run`, installed-copy hash checks and independent read-only code review. **The real Electron desktop evidence comes from the executable candidate before the review hardening** (the main settle-window path is identical; the follow-up only makes removal cancel an old timer when the same node is reattached in one task, and adds an asynchronous batched observer plus production real-timer regressions). On 0.6.1, switching from a running conversation to another completed one and back stopped at an old position with the native "back to bottom" arrow three consecutive times. In two runs a passive probe recorded the first plugin expansion during restoration (`isTrusted=false`, target `aria-expanded=false`, no collapse click), after which the native UI cleared `followingTail`; there was no `keepAboveClosing` fold reservation. An in-memory control that only delayed synthetic clicks by about 800 ms still expanded the active group and Think rows and kept following: all 139 return samples had `followingTail=true`, with a largest transient bottom gap of 334.3 px while growth was being caught up. The candidate was genuinely reloaded in the desktop renderer (updated `performance.timeOrigin`, old instrumentation gone). Its first synthetic clicks occurred 926 ms and 953.4 ms after detection of the two returns, consistent with mount latency plus the 800 ms settle window (telemetry did not directly record timer creation). Both actually opened the step group after native restoration had already settled at `followingTail=true` and gap 0.3 px; native scrolling then advanced `scrollTop` from 4486.7 to 4894.7 and from 4614.7 to 5022.7. The **complete** first-return window had 2704/2704 samples with `followingTail=true`: 2703 were within 0.3 px of the bottom, while after two trusted non-plugin clicks inside the scrollport there was **one** isolated sample with gap 452 px (`tail` still true), and the next observation returned to gap 0. The earlier exported first 136 samples were all within 0.3 px; the full window is not described as continuously flush. The second return had 154/154 samples following with maximum absolute gap **0.3 px**. All 23 plugin synthetic clicks observed in the candidate session targeted controls with pre-click `aria-expanded=false`, and every one occurred while following at gap 0.3 px: zero collapse clicks. **The final committed build was not re-run on the real desktop**: repeated overwrite installs during testing triggered a DSH hot-reload defect that left the external plugin's rebuilt bundle URL returning 404; reloading the page cannot recover it and the desktop app must be restarted to reactivate the plugin. Delivery claims for the final build are limited to automated tests, packing, hashes and code review. The desktop run did not wait for the long turn to finish to re-verify final native folding, and used no external model or native-settings UI; this narrow settle window does not claim to fix the native scrolling implementation or cover every Electron version.

## Known limitations (verbatim)

- **Deletion is irreversible** and does not reclaim `attachments` reference counts. Archived batching is not transactional or all-or-nothing. Temp cleanup is content-attributed: output that never mentions an id survives; another session's directory that mentions the id is removed wholly, even while live. Files >32 MiB are skipped silently and budget exhaustion may leave residue. A tiny race remains between cascade preflight and per-node deletes; a retry cleans the survivors.
- Non-canonical mixed-case on-disk directories may be missed on case-sensitive filesystems. A resident session still owned by an agent is conservatively skipped and reported for a restart; pre-tombstone historical residue needs one manual cleanup; Electron's renderer cache may briefly show old content (inferred).
- **Redaction matches raw text**: logs are JSONL, so quotes/backslashes/newlines in a secret are escaped and a literal full-value search misses them; use prefix mode or rotate. Logs with any line >8 MiB are refused with 413 (not deleted) and need external splitting/rotation; multi-pass asynchronous verification costs more CPU/wall time than the old synchronous version. Force-killing a write-back may leave plaintext `*.dsh-session-purge.bak`/`.tmp` files that are not auto-cleaned; delete them manually. Malformed bytes are preserved but line accounting and the watcher use the U+FFFD view, so many invalid bytes can hit the line cap earlier; recycled live PIDs can block lock reclaim; guards require hard-link support and corrupt guards need manual attention.
- **Auto-disclosure** depends on undocumented chat DOM; host changes or renamed fields can make it skip silently. Because the plugin never auto-collapses, settled reasoning stays open through a long turn until the native interface folds it under its own work-details settings. Turning the plugin switch off stops expansion and clears queued requests and attempt counters (the weak exhausted memory lasts until disposal) but never folds anything.
- Only Chinese/English client copy is provided; other UI languages fall back to English/static Chinese dictionaries. Cancelling a redaction wait abandons only the client wait; the host operation may still finish in the background.
