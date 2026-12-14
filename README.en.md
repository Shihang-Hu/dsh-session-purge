# dsh-session-purge

[![self-check](https://github.com/Shihang-Hu/dsh-session-purge/actions/workflows/self-check.yml/badge.svg?branch=main)](https://github.com/Shihang-Hu/dsh-session-purge/actions/workflows/self-check.yml)

English | [简体中文](README.md)

> [!IMPORTANT]
> Community third-party plugin, not affiliated with DeepSeek. All touchpoints are internal Harness implementation surfaces (undocumented API).
> Compatibility baseline: `@deepseek-ai/dsh-desktop` **0.3.0-rc.1** (Windows x64, stable channel; 0.2.1-rc.3/rc.5 touchpoint audits 2026-10-26/30; 0.2.2-rc.2 re-checked 2026-11-12; 0.2.2-rc.5 re-checked on 2026-12-04; 0.3.0-rc.1 touchpoints re-checked on 2026-12-13 — `dshHomePath`/`sessionQuery`/`sessions`/`sessionProjectionCache`/`sessionPersistence`/`storageDomain`/`workspaceRegistry`/`agents`/`connection.fetch`/`api-session/removed`/client slots/theme tokens, no breaking drift found; the live record is the last bullet of Known limitations). Nightly/alpha updates may **break compatibility silently** — after upgrading DSH, run `npm test` (expect **95/95**).

> [!WARNING]
> **Deletion is permanent; there is no recycle bin.** Redaction only rewrites local log files and is **not a substitute for key rotation**.

Two operations for DeepSeek Harness session data:

- **Permanent delete**: on-disk logs + projection cache + workspace accounting + tool-output temp files, cascading to all subagent sessions;
- **In-place redaction**: masks secret values (full value / prefix) inside the session's zstd log, preserving history and the frame structure.

## Entry points

| Entry | Location |
|---|---|
| Settings → **Session cleanup** | Session list grouped by workspace, all groups collapsed by default (search opens them); single-session delete (two clicks in the same fixed slot; Esc, a 10 s timeout, or clicking another control/blank space disarms), redaction dialog, "Delete workspace" (two clicks in a fixed group-header slot; any member running → 409 for the whole request; partial failure keeps the workspace and reports `failures[]`), "Delete all archived" (a dedicated strip above the list; scope = every session badged "archived" in the panel dataset, unaffected by search and the "cache accounting only" filter; two-click confirm, one single-session delete request per id, running ones skipped, resident ones deleted, stoppable between requests; the result reports deleted / already gone / not processed / skipped / failed with reasons), search and "cache accounting only" filter; disk-only directories without a header are listed too (badge "disk log only"), and a subagent whose parent no longer exists is listed with an "orphan subagent" badge. Cache accounting left by an earlier delete is finished automatically the next time the panel opens, so a second manual delete is no longer needed |

The panel starts with a "Session cleanup" title, a one-line description and a divider. State colors: red = delete/armed, blue = running, amber = cache/disk residue, gray = archived/resident/metadata. Each session row has a dedicated "Copy ID" button (it shows "Copied" in place for a moment), and the delete button stays fixed at the far right. The toolbar holds view, search and refresh controls only; the batch strip above the list leads with "All archived N sessions · size" (N includes running ones, the size counts deletable ones only and is hidden at 0) and carries "Delete all archived (M)" on its right (M = deletable now). The first click turns the strip red, makes its first line a delete preview (count and size) and the button "Confirm delete M · X MB", and freezes that scope; the second click executes. It shares the disarm rules with the row and workspace deletes and only one confirm can be armed at a time. It runs one single-session delete request at a time, the button shows "deleting i/n", and clicking again stops after the current request; running sessions are skipped, resident ones are deleted. When every archived session is running, the button shows "nothing to delete" and is disabled with a warning hint; the strip is hidden when nothing is archived (an armed snapshot excepted: it stays visible and clickable after a refresh). Delete results appear in a fixed bottom-center notice (freed bytes, cascade count and depth truncation, temp-sweep summary and budget stop, resident and deferred-cleanup hints; the batch also lists sessions already gone, not processed, skipped and failed with their reasons) that is outside the list layout and never shifts the scroll position; close it with × or Esc, or let it auto-dismiss after 15 s. The redaction completion view lists frame counts and replacements. The redaction dialog colors come from host theme tokens and follow light/dark themes; while a request is waiting, "Cancel wait" abandons only the client-side wait (the host ... (line truncated to 2000 chars)

## Language

The settings navigation entry, panel and redaction dialog follow the client `locale` service's active language. The client plugin declares a `locale` dependency, so it registers only after the Host provides that service (it no longer misreads the served `<html lang="en">` while the desktop bridge reads the language asynchronously), and it subscribes for the whole plugin lifetime: Chinese copy stays as-is and an English interface uses the built-in English dictionary (static copy, every generated summary and host errors are covered); the navigation label, an open panel and dialog all update after a switch. Only a degraded environment without access to the `locale` service falls back to `<html lang>` and the browser preference. Host error payloads carry both Chinese `reason` and English `reasonEn`; per-file redaction entries also carry `errorEn`/`noteEn`, and the client selects by the active language (older hosts without those fields fall back to `reason`).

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

Summary (the full ordering, guardrails and route fields live in [docs/semantics.en.md](docs/semantics.en.md)):

- Sources: `sessionQuery.listSessions()` supplies the session/residency/subagent corpus; titles prefer `sessionProjectionCache` (header-validated) and panel sizes prefer `sessionPersistence.list()` snapshots, so only cache-only and disk-only rows walk their directories; projection rows and workspace accounting are cleared through the `session_projcache` and `workspace` storage domains, with a file-level fallback;
- Order and guardrails: logs are deleted and verified first, then accounting; running sessions refuse (409, with the whole cascade preflighted for both a session and a workspace), cascade depth cap 8, symlinks always refused, paths confined to the expected roots, and `sessionPersistence.stat().location` cross-checked before delete/redact (a mismatch fails closed with 503);
- Deferred residue: every successful delete records the id in `$DSH_HOME/state/dsh-session-purge/tombstones.json` (0.5.29 and earlier kept the same file under `storages/`; 0.5.30 migrates it on first read); the next panel load reaps it automatically, so no second manual delete is needed;
- The TEMP sweep is content-attributed and budget-bounded; when the budget stops the sweep the deduplicated `tempSweepTotal` carries `budgetHit: true` too (even if directories were already swept, the panel still warns that residue may remain); repeated deletes reuse a short-TTL content cache (files written within 2 s bypass it); locked directories are counted in `tempSweepErrors` instead of failing a completed delete;
- "Delete all archived" adds no route: it calls the single-session delete once per id, runs per item, and is not a transaction.

## Redaction semantics

Summary (the full verification/rollback rules live in [docs/semantics.en.md](docs/semantics.en.md)): frame-by-frame decompress → replace → recompress, preserving the frame count and line structure; every secret and prefix rule is matched in one pass (longer values first, later rules never rewrite an inserted mask, hits that produce the same mask are added up); the rewrite goes to a same-directory staging file for full verification, then atomically replaces the log (permissions preserved); backup before write-back, another verification read after the rename, the original is restored or left untouched on failure, and **the backup is deleted on success**; `secrets` (full values, masked keeping the first 4 chars and the length) and `prefixes` (prefix kept, the trailing alphanumeric run cleared); only running sessions are refused (409); an open session gets a warning but is not blocked. Redactions of one session are mutually exclusive: a second request while one is in flight gets 409 (with an English message); the lock is released on success or failure, and a stale lock (owning process gone or older than 30 minutes) is reclaimed.

## Layout and interface

The full directory tree and the request/response fields of the four routes live in [docs/semantics.en.md](docs/semantics.en.md). The routes register on `ctx.connection.fetch`, so DSH applies its Host/Origin fence and Peer authentication and admits only an owner Peer; the plugin keeps no loopback/Origin check of its own.

## Install (modifies your DSH profile)

Clone or download this repository (no npm dependencies), then **choose exactly one**: add `dsh-session-purge` to the profile's bundles list, or `insert` a row `name: 'dsh-session-purge'` into the profile's `cordis.patch.yml`. Doing both loads the plugin twice.

> Since 0.5.22 the host routes register on `ctx.connection.fetch`; 0.5.23's deferred-residue reaping, the 0.5.29 hardening, and 0.5.30's title/size sources, temp-sweep content cache and tombstone migration also live in the host half. **Host-half releases** need one client restart after updating an installed copy (HMR reloads the plugin row/client bundle but does not replace an already-registered old `/_dsh/...` route or rebuild the plugin instance — the reaping process fence depends on a new instance); **client-only releases** (0.5.27/0.5.28) just need a page reload to load the new bundle.

## Tests

GitHub Actions runs the self-check on every **push (any branch)** and every **pull request** (Ubuntu + Windows × Node 24): syntax check, package/metadata/documentation self-check, the full runtime test suite, and `npm pack --dry-run`. Status badge at the top.

Local equivalent (repository clone, Node ≥ 24.9):

```bash
npm run verify   # check + self-check + test
```

Currently **95/95** (Node 24.21.0; runtimes without zstd skip the redaction cases, but the DSH 0.2.2 baseline requires Node ≥ 24.9). `test/purge.test.mjs` covers the host delete/redact pipeline, including the 0.5.33 cases (single-pass replacement with colliding mask counts, staging verification before the atomic replace, a failed rename keeping the original intact, post-rename read-back rollback, the sweep budget flag in `tempSweepTotal`), the 0.5.34 cases (host English `reasonEn`/`errorEn`/`noteEn`, concurrent redaction 409 with in-process and file locks, stale-lock reclamation), plus the 0.5.29/0.5.30 cases (cascade/workspace running preflight, temp-sweep removal failures through both `sweepTempOutputs` and `purgeTree`, tombstone read-failure preservation and lower-casing, header-validated title source, persistence-snapshot sizes, an agent without a `status` treated as running, the sweep content cache, the legacy tombstone migration, route id normalisation); `test/client.test.mjs` covers the client bundle contract and pure helpers without a DOM or renderer, including the archived batch's full-dataset scope (search/filter never shrink it), the strip's wording matrix, the formatting/dialog helpers, the temp-sweep note, sequential run / between-request stop and summary, the resident-delete warning, missing timestamps, hidden running workspace members, English copy plus dictionary coverage, and the 0.5.35 locale lifecycle regression (declared dependency, service language over static `<html lang>`, nav label and plugin-scope subscription following switches with cleanup).

> The `files` whitelist excludes `test/`: an installed npm / github dependency carries runtime files only. Run the post-upgrade self-check from a repository clone (or this workspace).

## Known limitations (stated as-is)

- **No recycle bin**; `attachments` reference counting is not reclaimed;
- **"Delete all archived" is per-item, not a transaction**: it is the single-session delete repeated, so a mid-way failure or a manual stop does not roll back sessions already deleted (deletion is irreversible); failures are listed individually and can be retried one by one. Running sessions are skipped; resident ones are deleted with the same residency hint as a single delete;
- The TEMP sweep is content-attributed: outputs that never mention the session id survive; conversely, **another session's temp-output directory is removed wholesale as soon as its content mentions a deleted id** (no ownership check — a live run directory included);
- **Redaction matches plain text only**: session logs are JSONL, so secrets containing quotes, backslashes or newlines are stored JSON-escaped and the raw match finds nothing (it reports "no match" while the plaintext may survive). Prefer the "prefix" mode for such credentials (prefixes are limited to `[A-Za-z0-9_-]`, unaffected by escaping) or rotate them;
- **Temp-sweep per-file cap**: files larger than 32MB are skipped during the scan and do not count toward `budgetHit`; a directory whose only mention of the id is such a file is left unswept with no report;
- **Redaction can still leave plaintext temp files**: write-back now writes a same-directory staging file, verifies it, and atomically renames it over the log (permissions preserved), so an in-place overwrite can no longer truncate the log. If the process is killed during write-back, `*.dsh-session-purge.bak` or `*.dsh-session-purge.tmp` files containing pre-redaction plaintext may remain; the plugin does not clean them on the next start, delete them manually. Concurrent redactions of one session are now locked: a conflicting request gets 409, the lock is released on success or failure, and a stale lock (owning process gone or older than 30 minutes) is reclaimed;
- **Deleting the currently viewed session is not blocked host-side** (no window guard); its subsequent UI behavior is unverified end-to-end;
- **Residual race in the cascade running preflight**: a session can still become running between the preflight and the per-node delete, which then refuses midway with 409 (a much smaller window than before; the host offers no cross-tree lock, so retrying finishes the remaining nodes);
- **Legacy non-lowercase disk directories**: on a case-sensitive filesystem, a session directory whose name is not canonical lowercase (the Harness never creates one) may not be located by an upper- or lower-case request and is reported as "already gone"; the canonical lowercase layout is unaffected;
- Subagents are hidden by default (cleanup relies on the main-session cascade); an orphan whose parent no longer exists (truncated cascade or residue from an older delete) is listed with an "orphan subagent" badge and can be deleted alone, and header-less orphans appear as "disk log only" rows; neither can cascade by parent; the conversation page's subagent family entries are a derived projection of the parent log and linger until rebuilt (disk and accounting are already clean);
- After deleting a resident session: if the host still holds an agent object, it is conservatively skipped; the client says the host still holds it and a restart is needed for it to disappear; the ghost row stays until restart, and the first panel load after that restart reaps it automatically (provided the successful delete recorded a tombstone);
- Electron render cache may retain recently rendered content briefly (inferred, not verified end-to-end);
- End-to-end status: the three routes and two entries were verified on a real DSH 0.2.0-rc.2; since 0.2.1-rc.3 compatibility rests on static touchpoint audits (2026-10-26); on 0.2.2-rc.1 (2026-11-09) the host touchpoints were re-checked and the list route exercised; on 0.2.2-rc.2 (2026-11-12) the `sessionQuery`/`connection.fetch` touchpoints were re-checked, and after a restart an authenticated `/api/session-purge/list` returned 200 (9 rows) while an invalid delete body returned 400; on 0.2.2-rc.5 (2026-12-04) every touchpoint was re-checked against the installed build's sources; the 0.5.29 hardening passed a 14-check real-machine smoke on 2026-12-05 (a real `$DSH_HOME` log parsed frame by frame, redaction of a copy of that real log, the purge pipeline and the whole-tree "running descendant" 409 preflight on a temporary DSH home); 0.3.0-rc.1 was re-checked on 2026-12-13 (`dshHomePath` provided by app-boot, the `sessionProjectionCache`/`sessionPersistence.list`/`storageDomain` shapes, the runtime `agents.get().status` getter, `api-session/removed`, `connection.fetch`, settings slots and theme tokens), and the running desktop app showed the entry in the Settings navigation; 0.5.35 was verified on 2026-12-15 on 0.3.0-rc.2: with General → Language set to 中文, both the Settings navigation entry ("会话清理") and panel copy are Chinese (before the fix the locale startup race left them English); **a real delete/redact inside the panel still needs one manual click-through**.

Change history: [CHANGELOG.md](CHANGELOG.md) (from 0.3.4).
