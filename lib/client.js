/**
 * dsh-session-purge — client half (web bundle).
 *
 * The Settings panel (`settings.section`, grouped by workspace) is the only
 * entry point. It owns per-session delete (two clicks in one fixed slot),
 * workspace delete, the archived batch (every archived row in the panel
 * dataset — search and the cache-only filter do not narrow it — deleted one by
 * one through the same `/delete` route), and the in-place redaction dialog.
 *
 * The sidebar session-row menu and its delete dialog were removed: deleting a
 * session while the host still held it could leave a projection-cache row
 * behind when the host flushed it on shutdown. The panel lists exactly what is
 * still on disk/accounting and reports a resident session explicitly, so
 * deletion stays in one place and does not depend on the sidebar being open.
 * The host now tombstones completed purges and reaps the shutdown leftovers on
 * the next panel load, so that cache-only row no longer needs a second delete.
 *
 * The redaction dialog lives in `shell.overlay` and opens on the window event
 * `dsh-session-purge:redact` carrying { sessionId, title }.
 *
 * A "Conversation display" block at the bottom of the Session cleanup settings
 * panel toggles automatic disclosure for running reasoning (Think) and the live
 * step-group headers that expose it: the plugin clicks a running Think row's
 * own disclosure control open and expands a live step group header. It clicks
 * them closed again after they settle only when the reader has not touched
 * that row or group, the native `ui-chat` work-details preference still wants
 * completion-time folding, and the native running-turn marker is gone:
 * `next-input` and `verbose` suppress plugin collapse, and folding mid-turn
 * would make the host reserve reading room and pause visible streaming. The
 * host stays the sole owner of its later fold or reset. That preference is
 * read-only through the optional `configForms` client service
 * (`ctx.get('configForms')`, never a required injection); loading, malformed
 * or unreadable services/forms/snapshots never trigger a premature collapse.
 * Tool-call cards (`data-tool`,
 * `data-sample`, `data-program-call`) are never auto-expanded, auto-collapsed
 * or tracked. The switch is persisted in localStorage (default on); the
 * observer is internal DOM automation, not a host API, so every lookup fails
 * soft.
 *
 * Bundle format: classic script registering a factory with the module loader;
 * only `react` is required, all styling is inline with theme-variable
 * fallbacks so a UI update cannot break the plugin on a missing icon export.
 */
window.__ModuleLoader__.load({
  id: 'dsh-session-purge',
  factory: (require) => {
    const React = require('react')
    const { useCallback, useEffect, useRef, useState } = React
    // react-dom is part of the frozen platform module table the shell seeds for
    // every dynamic bundle (the shipped boot table carries react-dom and
    // react-dom/client); the fallback only guards a future table change.
    const createPortal = (() => {
      try {
        const reactDom = require('react-dom')
        return typeof reactDom?.createPortal === 'function' ? reactDom.createPortal : null
      } catch {
        return null
      }
    })()
    const REACT_CREATE = React.createElement
    /**
     * The panel writes its static copy in Chinese at the call site; this
     * wrapper translates the complete strings it knows when the interface
     * language is English. Children and the user-visible string props pass
     * through `tr`; sentences that interpolate values are built by `copy()`
     * instead of literals, because only those can reorder a language's words.
     */
    const createElement = (type, props, ...children) => {
      const mapped = children.map((child) => (typeof child === 'string' ? tr(child) : child))
      let next = props
      if (props !== null && typeof props === 'object') {
        for (const key of ['title', 'aria-label', 'aria-description', 'placeholder']) {
          const value = props[key]
          if (typeof value !== 'string' || value === '') continue
          const translated = tr(value)
          if (translated === value) continue
          if (next === props) next = { ...props }
          next[key] = translated
        }
      }
      return REACT_CREATE(type, next, ...mapped)
    }
    const REDACT_EVENT = 'dsh-session-purge:redact'
    /**
     * App-owned browser routes resolve against `document.baseURI`, not the
     * origin root: a deployment served under a path prefix (`publicUrl`) would
     * 404 on a root-absolute URL. The fallback keeps the root-relative form
     * when `document` cannot answer (e.g. a non-browser smoke environment).
     */
    function apiUrl(path) {
      try {
        return new URL(path, document.baseURI).toString()
      } catch {
        return `/${path}`
      }
    }
    const LIST_URL = apiUrl('api/session-purge/list')
    const DELETE_URL = apiUrl('api/session-purge/delete')
    const DELETE_WORKSPACE_URL = apiUrl('api/session-purge/delete-workspace')
    const REDACT_URL = apiUrl('api/session-purge/redact')

    const SLOT_OVERLAY = 'shell.overlay'
    const SLOT_SETTINGS = 'settings.section'
    // Marks the one delete control whose second click must confirm. Every
    // pointer-down outside it disarms the two-click state (see PurgePanel).
    const CONFIRM_TARGET_ATTR = 'data-session-purge-confirm'

    /** True when the event target is the armed delete control itself. */
    function isConfirmTarget(target) {
      return typeof target?.closest === 'function' && target.closest(`[${CONFIRM_TARGET_ATTR}="1"]`) !== null
    }

    /**
     * Bounded waits for the dangerous routes. The redaction dialog refuses to
     * close while a request is in flight, and the panel disables its controls;
     * fetch would otherwise wait for minutes on a hung host. On timeout the
     * request is abandoned CLIENT-SIDE only: the UI unlocks and says the
     * operation may still be running server-side.
     */
    const DELETE_TIMEOUT_MS = 180000
    const REDACT_TIMEOUT_MS = 600000
    // A workspace delete purges every member tree plus one union temp sweep,
    // so it can legitimately take longer than a single session delete.
    const WORKSPACE_TIMEOUT_MS = 600000

    // --- helpers ---------------------------------------------------------------

    /**
     * One POST-and-parse shared by every route call; gives up after `timeoutMs`.
     * `cancelSignal` lets a dialog abandon only its wait — the host request may
     * still finish, so the caller must treat that as "result unknown" rather
     * than as a failed operation.
     */
    // --- locale and copy ---------------------------------------------------------
    // The client half loads as a plain script, so it follows the interface
    // language the shell exposes on <html lang> (falling back to the browser
    // preference) and refreshes from the client `locale` service when one is
    // reachable. Static copy stays written in Chinese at the call site and is
    // translated by `tr`/`createElement`; sentences that interpolate values are
    // built by `DYN` so each language controls its own word order.
    const EN = {
      '脱敏': 'Redact',
      '会话清理': 'Session cleanup',
      '对话显示': 'Conversation display',
      '运行中自动展开思考与步骤分组': 'Auto-expand reasoning and step groups while running',
      '运行中的思考行和活跃步骤分组会自动展开；结束后是否自动收起，取决于原生工作步骤相关设置。手动操作优先，工具调用不参与。': 'Running reasoning rows and active step groups expand automatically. Whether they collapse after finishing depends on the native work-details settings. Manual actions win; tool calls are not included.',
      '会话日志脱敏': 'Redact session log',
      '关闭': 'Close',
      '关闭对话框': 'Close dialog',
      '关闭通知': 'Close notice',
      '取消': 'Cancel',
      '取消等待': 'Cancel wait',
      '停止等待；宿主可能仍在后台执行该操作': 'Cancel the wait; the host may still be running the operation',
      '（未命名会话）': '(Untitled session)',
      '敏感值（每行一个，完整值将被替换为掩码）：': 'Secrets (one per line; each full value is replaced by a mask):',
      '敏感值（每行一个）': 'Secrets (one per line)',
      '例如从凭据文件复制的完整密钥（不会在结果中回显）': 'e.g. a full key copied from a credentials file (never echoed back)',
      '前缀（可选，每行一个：保留前缀、清除其后的连续字母数字）：': 'Prefixes (optional, one per line: keep the prefix, clear the following alphanumeric run):',
      '前缀（每行一个）': 'Prefixes (one per line)',
      '例如已公开的密钥前 8–10 位': 'e.g. the first 8–10 characters of an already public key',
      '将原地把磁盘日志中的匹配值替换为掩码（保留对话历史，帧结构不变，写回前备份、校验失败自动回滚）。此操作不可逆；若为密钥泄露，脱敏不能替代轮换。': 'Matching values are masked inside the on-disk log in place (history kept, frame layout unchanged, backup before write-back, automatic rollback if verification fails). This cannot be undone; for a leaked key, redaction is not a substitute for rotation.',
      '掩码保留值的前 4 位与长度，便于核对替换的是哪个值——因此 6–8 位的短值会泄露大半；短值建议改用「前缀」方式，或考虑全部轮换。': 'The mask keeps the first 4 characters and the length of the value so you can tell which one was replaced — which means short values of 6–8 characters leak most of themselves; prefer the "prefix" mode for those, or rotate them all.',
      '该会话当前在界面中打开（驻留）。脱敏只改磁盘日志，界面可能仍显示脱敏前的内容；建议先切换到其它会话再执行。': 'This session is open in the interface (resident). Redaction rewrites the log only, so the view may keep showing the pre-redaction content; switch to another session first if you can.',
      '已放弃等待：宿主可能仍在后台执行该操作。请先关闭对话框并刷新列表确认结果，再重新打开脱敏。': 'Wait abandoned: the host may still be running the operation. Close the dialog, refresh the list to confirm the result, then reopen redaction.',
      '请先填写至少一个敏感值或前缀': 'Enter at least one secret or prefix',
      '脱敏中…': 'Redacting…',
      '执行脱敏': 'Run redaction',
      '该会话正在界面中打开；删除后界面可能在刷新或重启客户端前继续显示它': 'This session is open in the interface; after deletion the view may keep showing it until a refresh or client restart.',
      '全部会话': 'All sessions',
      '✓ 全部会话': '✓ All sessions',
      '仅缓存记账': 'Cache accounting only',
      '✓ 仅缓存记账': '✓ Cache accounting only',
      '删除操作进行中，请稍候': 'A delete is running; please wait',
      '另一个删除操作正在进行，请稍候': 'Another delete is running; please wait',
      '重新加载会话列表': 'Reload the session list',
      '刷新中…': 'Refreshing…',
      '刷新': 'Refresh',
      '搜索标题 / id / 目录…': 'Search title / id / directory…',
      '搜索会话': 'Search sessions',
      '运行中': 'Running',
      '驻留': 'Resident',
      '已归档': 'Archived',
      '仅磁盘日志': 'Disk log only',
      '孤儿子代理': 'Orphan subagent',
      '已复制会话 ID': 'Session ID copied',
      '复制会话 ID': 'Copy session ID',
      '已复制': 'Copied',
      '复制 ID': 'Copy ID',
      '运行中的会话不可操作': 'A running session cannot be operated on',
      '把敏感值掩码写入该会话日志（保留会话）': 'Write masked values into this session log (session kept)',
      '运行中的会话不可删除': 'A running session cannot be deleted',
      '删除需点击两次：第一次进入确认，第二次执行': 'Deletion takes two clicks: the first arms it, the second executes',
      '再次点击确认永久删除（Esc / 10 秒后取消，点击别处撤防）': 'Click again to delete permanently (Esc / 10 s cancels, clicking elsewhere disarms)',
      '删除中…': 'Deleting…',
      '确认删除': 'Confirm delete',
      '删除': 'Delete',
      '未分组': 'Ungrouped',
      '搜索时自动展开全部工作区': 'All workspaces expand while searching',
      '工作区内有运行中的会话（含当前视图未显示的），请先停止': 'The workspace has running sessions (including ones the current view hides); stop them first',
      '工作区内有运行中的会话，请先停止': 'The workspace has running sessions; stop them first',
      '再次点击确认永久删除工作区（Esc / 10 秒后取消，点击别处撤防）': 'Click again to delete the workspace permanently (Esc / 10 s cancels, clicking elsewhere disarms)',
      '删除该工作区及其全部会话（含子代理级联），不可恢复；点击两次确认': 'Delete this workspace and all its sessions (subagent cascade included); irreversible; click twice to confirm',
      '确认删除工作区': 'Confirm workspace delete',
      '删除工作区': 'Delete workspace',
      '加载中…': 'Loading…',
      '没有匹配的会话。': 'No matching sessions.',
      '没有任何会话。': 'No sessions.',
      '没有仅剩缓存记账的残留会话。': 'No cache-accounting residue.',
      '按工作区分组查看会话。删除不可恢复；脱敏只改写本地日志。上次删除的缓存残留会在下次打开面板时自动收尾。': 'Sessions grouped by workspace. Deletion is irreversible; redaction rewrites local logs only. Cache residue from an earlier delete is finished automatically the next time this panel opens.',
      '重置页面 UI 布局': 'Reset the page UI layout',
      '按 F12 打开控制台，粘贴下面两行并回车：清除布局记录后立即重载界面。不动快捷键与草稿；若重载后页面空白，手动重启客户端。': 'Press F12, paste the two lines below into the console and press Enter: the layout records are cleared and the interface reloads. Keybindings and drafts are untouched; if the reload lands blank, restart the client manually.',
      '复制指令到剪贴板': 'Copy the command to the clipboard',
      '复制': 'Copy',
    }

    const DYN = {
      zh: {
        cancelled: '已放弃等待；宿主可能仍在后台执行该操作，请刷新列表确认结果后再操作',
        timeout: (seconds) => `请求超时：宿主 ${seconds}s 内未响应；操作可能仍在后台执行，请稍后确认结果`,
        requestFailed: (message) => `请求失败：${message}`,
        tempSweep: ({ dirs, files, budgetHit, errors }) => {
          const swept = dirs === 0 ? '' : `清扫临时输出 ${dirs} 个目录（${files} 个文件）`
          const limited = budgetHit ? '清扫达到预算上限，可能仍有临时输出残留' : ''
          const failed = errors > 0 ? `${errors} 个临时输出目录未能删除（可能被占用，可稍后手动清理）` : ''
          return `，${[swept, limited, failed].filter((part) => part !== '').join('；')}`
        },
        cascadeTruncated: '，级联已达深度上限（可能仍有更深的子代理未删除）',
        tombstoneFailed: '，延迟收尾记录写入失败，下次打开面板可能仍需手动清理残留',
        residentHeld: '宿主仍驻留该会话，彻底消失需重启客户端',
        workspaceFallback: '工作区',
        listSeparator: '，',
        anotherBusy: '另一个删除操作正在进行，请稍候',
        deleteGone: (sessionId, cascaded) => `会话 ${sessionId} 原本已不存在${cascaded > 0 ? `，已级联清理 ${cascaded} 个子代理会话` : '，未做改动'}`,
        deleteDone: ({ sessionId, freed, cascaded, truncated, temp, resident, tombstone }) =>
          `已删除 ${sessionId}（释放 ${freed}${cascaded > 0 ? `，级联 ${cascaded} 个子代理会话` : ''}${truncated}${temp}${resident !== '' ? `，${resident}` : ''}${tombstone}）`,
        workspaceMissing: (title) => `工作区「${title}」不存在或已被删除，未做任何改动`,
        workspaceKept: ({ title, deleted, freed, truncated, temp, tombstone, failures }) =>
          `工作区「${title}」未删除（记录保留）：${deleted > 0 ? `已删除 ${deleted} 个会话（释放 ${freed}${truncated}${temp}${tombstone}）；` : ''}${failures}`,
        workspaceDeleted: ({ title, count, freed, truncated, temp, tombstone, recordMissing, failures }) =>
          `已删除工作区「${title}」：${count} 个会话（释放 ${freed}${truncated}${temp}${tombstone}）${recordMissing ? '（工作区记录本就不存在）' : ''}${failures !== '' ? `，${failures}` : ''}`,
        workspaceFailures: (count, ids) => `${count} 个会话删除失败：${ids.join('、')}（可单独重试删除）`,
        archivedBatch: ({ state, done, total, armedIds, armedBytes, armedSkipped, totalArchived, bytes, idsCount, skippedCount }) => {
          const size = (value) => (value > 0 ? ` · ${formatBytes(value)}` : '')
          const facts = []
          if (bytes > 0) facts.push(`可释放 ${formatBytes(bytes)}`)
          if (skippedCount > 0) facts.push(`${skippedCount} 个运行中的将跳过`)
          if (state === 'busy' || state === 'stopping') {
            return {
              label: state === 'stopping' ? '停止中…' : `删除中 ${done}/${total}`,
              headline: '正在删除已归档会话…',
              hint: state === 'stopping' ? '正在停止：当前会话完成后不再继续' : '再次点击按钮会在当前会话完成后停止',
              title: state === 'stopping' ? '当前删除完成后停止，不再处理剩余会话' : '再次点击停止：当前删除完成后不再处理剩余会话',
            }
          }
          if (state === 'armed') {
            return {
              label: `确认删除 ${armedIds} 个${size(armedBytes)}`,
              headline: `即将永久删除 ${armedIds} 个已归档会话${armedBytes > 0 ? `（${formatBytes(armedBytes)}）` : ''}`,
              hint: `不可恢复；再点一次确认，Esc / 10 秒后或点击别处取消${armedSkipped > 0 ? `；另有 ${armedSkipped} 个运行中，将跳过` : ''}`,
              title: '再次点击确认永久删除；不可恢复（Esc / 10 秒后取消，点击别处撤防）',
            }
          }
          if (state === 'empty') {
            return {
              label: '暂无可删除',
              headline: `全部已归档 ${totalArchived} 个会话${size(bytes)}`,
              hint: skippedCount > 0 ? `${skippedCount} 个已归档会话正在运行，需先停止后再删除` : '没有已归档的会话',
              title: skippedCount > 0 ? `${skippedCount} 个已归档会话正在运行，请先停止后再删除` : '没有已归档的会话',
            }
          }
          return {
            label: `删除全部已归档（${idsCount}）`,
            headline: `全部已归档 ${totalArchived} 个会话${size(bytes)}`,
            hint: `不受搜索与「仅缓存记账」筛选影响${skippedCount > 0 ? `；其中 ${skippedCount} 个运行中，将跳过` : ''}`,
            title: `删除面板数据中全部 ${idsCount} 个已归档会话${facts.length > 0 ? `（${facts.join('；')}）` : ''}，不受搜索与筛选影响；点击两次确认，不可恢复`,
          }
        },
        archivedSummary: ({ deleted, freed, cascaded, truncated, temp, residents, tombstones, gone, stopped, remaining, skipped, failed }) => {
          const parts = []
          if (deleted === 0) parts.push('未删除任何已归档会话')
          else {
            parts.push(`已删除 ${deleted} 个已归档会话（释放 ${freed}${cascaded > 0 ? `，级联 ${cascaded} 个子代理会话` : ''}${truncated}${temp}${
              residents > 0 ? `，宿主仍驻留其中 ${residents} 个会话，彻底消失需重启客户端` : ''
            }${tombstones > 0 ? `，其中 ${tombstones} 个会话的延迟收尾记录写入失败，下次打开面板可能仍需手动清理残留` : ''}）`)
          }
          if (gone > 0) parts.push(`${gone} 个原本已不存在（已随父会话级联清理或此前已删），未做改动`)
          if (stopped) parts.push(`已停止，剩余 ${remaining} 个未处理`)
          if (skipped.length > 0) parts.push(`跳过 ${skipped.length} 个运行中：${skipped.join('、')}`)
          if (failed.length > 0) parts.push(`${failed.length} 个删除失败：${failed.map((item) => `${item.sessionId}（${item.error}）`).join('；')}（可单独重试删除）`)
          return parts.join('；')
        },
        redactFile: ({ name, error, frames, detail, note, changed }) => {
          if (error !== null) return `${name}：失败（${error}）`
          if (changed) return `${name}：${frames} 帧，${detail}`
          if (note !== null) return `${name}：${note}`
          return `${name}：无需改动，${detail}`
        },
        redactNoMatch: '无匹配',
        redactDone: ({ changed, total, failed }) =>
          `完成：${changed} 个文件被改写，共替换 ${total} 处。${failed > 0 ? `另有 ${failed} 个文件处理失败（其余文件不受影响）。` : ''}`,
        redactResiduals: (count) => `警告：${count} 个备份文件未能删除，其中仍是脱敏前的明文，请手动删除：`,
        redactResidualLine: (path, error) => `${path}${error !== null ? `（${error}）` : ''}`,
        redactSession: (title) => `会话：${title}`,
        redactId: (sessionId) => `id：${sessionId}`,
        redactIdMissing: 'id：未能定位',
        rowDetail: (sessionId, cwd) => `id：${sessionId}${cwd !== null ? `\ncwd：${cwd}` : ''}`,
        lockNoSession: '未能定位该会话，请刷新后重试。',
        lockRunning: (verb) => `该会话正在运行任务，请先停止后再${verb}。`,
        unknownError: '未知错误',
        reaped: (count) => `已自动清理 ${count} 条上次删除后残留的“仅缓存记账”，无需再次手动删除`,
        pending: (count) => `仍有 ${count} 条上次删除后的残留未能自动清理，请手动检查删除`,
        archivedError: (message) => `删除已归档会话时出错：${message}`,
        copyFailed: (sessionId) => `复制失败；会话 ID：${sessionId}`,
        searchCount: (count) => `共 ${count} 条`,
        groupLine: (count, bytes) => `${count} 个会话 · ${bytes}`,
        groupRunning: (hidden) => (hidden ? ' · 有运行中（含未显示）' : ' · 有运行中'),
        residue: (count) => `⚠ ${count} 残留`,
        toggleOpen: (name) => `收起「${name}」的会话列表`,
        toggleClosed: (name) => `展开「${name}」的会话列表`,
        copyAria: (label) => `复制会话 ID：${label}`,
        redactAria: (label) => `脱敏会话：${label}`,
        deleteAria: (label) => `删除会话：${label}`,
      },
      en: {
        cancelled: 'Wait abandoned; the host may still be running the operation. Refresh the list to confirm the result.',
        timeout: (seconds) => `Request timed out: the host did not answer within ${seconds}s; the operation may still be running, confirm the result later`,
        requestFailed: (message) => `Request failed: ${message}`,
        tempSweep: ({ dirs, files, budgetHit, errors }) => {
          const parts = []
          if (dirs > 0) parts.push(`swept ${dirs} temp-output director${dirs === 1 ? 'y' : 'ies'} (${files} file${files === 1 ? '' : 's'})`)
          if (budgetHit) parts.push('the sweep hit its budget; temp output may remain')
          if (errors > 0) parts.push(`${errors} temp-output directories could not be removed (locked or denied; clean up manually later)`)
          return `; ${parts.join('; ')}`
        },
        cascadeTruncated: '; cascade depth limit reached (deeper subagents may remain)',
        tombstoneFailed: '; the deferred-cleanup record could not be written, so residue may need a manual cleanup after the next restart',
        residentHeld: 'the host still holds this session; a client restart is needed for it to disappear',
        workspaceFallback: 'workspace',
        listSeparator: ', ',
        anotherBusy: 'Another delete is running; please wait',
        deleteGone: (sessionId, cascaded) => `Session ${sessionId} was already gone${cascaded > 0 ? `; ${cascaded} subagent sessions were cascaded` : '; nothing was changed'}`,
        deleteDone: ({ sessionId, freed, cascaded, truncated, temp, resident, tombstone }) =>
          `Deleted ${sessionId} (freed ${freed}${cascaded > 0 ? `, cascaded ${cascaded} subagent sessions` : ''}${truncated}${temp}${resident !== '' ? `, ${resident}` : ''}${tombstone})`,
        workspaceMissing: (title) => `Workspace "${title}" does not exist or was already deleted; nothing was changed`,
        workspaceKept: ({ title, deleted, freed, truncated, temp, tombstone, failures }) =>
          `Workspace "${title}" was not deleted (its record is kept): ${deleted > 0 ? `deleted ${deleted} sessions (freed ${freed}${truncated}${temp}${tombstone}); ` : ''}${failures}`,
        workspaceDeleted: ({ title, count, freed, truncated, temp, tombstone, recordMissing, failures }) =>
          `Deleted workspace "${title}": ${count} sessions (freed ${freed}${truncated}${temp}${tombstone})${recordMissing ? ' (the workspace record was already absent)' : ''}${failures !== '' ? `, ${failures}` : ''}`,
        workspaceFailures: (count, ids) => `${count} session deletes failed: ${ids.join(', ')} (retry them individually)`,
        archivedBatch: ({ state, done, total, armedIds, armedBytes, armedSkipped, totalArchived, bytes, idsCount, skippedCount }) => {
          const size = (value) => (value > 0 ? ` · ${formatBytes(value)}` : '')
          const facts = []
          if (bytes > 0) facts.push(`${formatBytes(bytes)} can be freed`)
          if (skippedCount > 0) facts.push(`${skippedCount} running will be skipped`)
          if (state === 'busy' || state === 'stopping') {
            return {
              label: state === 'stopping' ? 'Stopping…' : `Deleting ${done}/${total}`,
              headline: 'Deleting archived sessions…',
              hint: state === 'stopping' ? 'Stopping: no further sessions after the current one' : 'Click again to stop after the current session',
              title: state === 'stopping' ? 'Stop after the current delete; remaining sessions are left untouched' : 'Click again to stop: no further sessions after the current one',
            }
          }
          if (state === 'armed') {
            return {
              label: `Confirm delete ${armedIds}${size(armedBytes)}`,
              headline: `About to permanently delete ${armedIds} archived sessions${armedBytes > 0 ? ` (${formatBytes(armedBytes)})` : ''}`,
              hint: `Irreversible; click once more to confirm; Esc / 10 s / click elsewhere cancels${armedSkipped > 0 ? `; ${armedSkipped} running will be skipped` : ''}`,
              title: 'Click again to delete permanently; irreversible (Esc / 10 s cancels, clicking elsewhere disarms)',
            }
          }
          if (state === 'empty') {
            return {
              label: 'Nothing to delete',
              headline: `${totalArchived} archived sessions${size(bytes)}`,
              hint: skippedCount > 0 ? `${skippedCount} archived sessions are running; stop them first` : 'No archived sessions',
              title: skippedCount > 0 ? `${skippedCount} archived sessions are running; stop them first` : 'No archived sessions',
            }
          }
          return {
            label: `Delete all archived (${idsCount})`,
            headline: `${totalArchived} archived sessions${size(bytes)}`,
            hint: `Unaffected by search and the "cache accounting only" filter${skippedCount > 0 ? `; ${skippedCount} running will be skipped` : ''}`,
            title: `Delete all ${idsCount} archived sessions in the panel dataset${facts.length > 0 ? ` (${facts.join('; ')})` : ''}; unaffected by search and filters; click twice to confirm, irreversible`,
          }
        },
        archivedSummary: ({ deleted, freed, cascaded, truncated, temp, residents, tombstones, gone, stopped, remaining, skipped, failed }) => {
          const parts = []
          if (deleted === 0) parts.push('No archived sessions were deleted')
          else {
            parts.push(`Deleted ${deleted} archived sessions (freed ${freed}${cascaded > 0 ? `, cascaded ${cascaded} subagent sessions` : ''}${truncated}${temp}${
              residents > 0 ? `; the host still holds ${residents} of them, a client restart is needed for them to disappear` : ''
            }${tombstones > 0 ? `; the deferred-cleanup record failed for ${tombstones} of them, residue may need a manual cleanup after the next restart` : ''})`)
          }
          if (gone > 0) parts.push(`${gone} were already gone (cascaded with a parent or deleted earlier); nothing was changed`)
          if (stopped) parts.push(`Stopped; ${remaining} left unprocessed`)
          if (skipped.length > 0) parts.push(`Skipped ${skipped.length} running: ${skipped.join(', ')}`)
          if (failed.length > 0) parts.push(`${failed.length} failed: ${failed.map((item) => `${item.sessionId} (${item.error})`).join('; ')} (retry them individually)`)
          return parts.join('; ')
        },
        redactFile: ({ name, error, frames, detail, note, changed }) => {
          if (error !== null) return `${name}: failed (${error})`
          if (changed) return `${name}: ${frames} frames, ${detail}`
          if (note !== null) return `${name}: ${note}`
          return `${name}: no changes needed, ${detail}`
        },
        redactNoMatch: 'no match',
        redactDone: ({ changed, total, failed }) =>
          `Done: ${changed} file(s) rewritten, ${total} replacement(s).${failed > 0 ? ` ${failed} file(s) failed (the rest are unaffected).` : ''}`,
        redactResiduals: (count) => `Warning: ${count} backup file(s) could not be removed and still contain the pre-redaction plaintext; delete them manually:`,
        redactResidualLine: (path, error) => `${path}${error !== null ? ` (${error})` : ''}`,
        redactSession: (title) => `Session: ${title}`,
        redactId: (sessionId) => `id: ${sessionId}`,
        redactIdMissing: 'id: not located',
        rowDetail: (sessionId, cwd) => `id: ${sessionId}${cwd !== null ? `\ncwd: ${cwd}` : ''}`,
        lockNoSession: 'This session could not be located; refresh and retry.',
        lockRunning: (verb) => `This session is running a task; stop it before you ${verb === '脱敏' ? 'redact' : 'delete'}.`,
        unknownError: 'unknown error',
        reaped: (count) => `Automatically cleared ${count} "cache accounting only" rows left by an earlier delete; no second manual delete is needed`,
        pending: (count) => `${count} rows left by an earlier delete could not be cleared automatically; check and delete them manually`,
        archivedError: (message) => `Error while deleting archived sessions: ${message}`,
        copyFailed: (sessionId) => `Copy failed; session ID: ${sessionId}`,
        searchCount: (count) => `${count} rows`,
        groupLine: (count, bytes) => `${count} sessions · ${bytes}`,
        groupRunning: (hidden) => (hidden ? ' · running (hidden ones included)' : ' · running'),
        residue: (count) => `⚠ ${count} residue`,
        toggleOpen: (name) => `Collapse the sessions in "${name}"`,
        toggleClosed: (name) => `Expand the sessions in "${name}"`,
        copyAria: (label) => `Copy session ID: ${label}`,
        redactAria: (label) => `Redact session: ${label}`,
        deleteAria: (label) => `Delete session: ${label}`,
      },
    }

    /** Interface language from the shell, the browser, or an explicit id. */
    function initialLocale(explicit) {
      let active = typeof explicit === 'string' ? explicit : ''
      if (active === '') {
        try { active = String(document?.documentElement?.lang ?? '') } catch { active = '' }
      }
      if (active === '') {
        try {
          const nav = typeof navigator === 'undefined' ? undefined : navigator
          active = String(nav?.languages?.[0] ?? nav?.language ?? '')
        } catch { active = '' }
      }
      return /^en\b/i.test(active) ? 'en' : 'zh'
    }

    let localeService = null
    let currentLocale = initialLocale()
    /** Take the active interface language from a reachable `locale` service. */
    function refreshLocale(service = localeService) {
      try {
        const active = service?.getLocale?.()?.active
        if (typeof active === 'string' && active !== '') currentLocale = initialLocale(active)
      } catch { /* keep the last known language */ }
    }
    /** The sentence builders for the active language. */
    function copy() { return DYN[currentLocale] }
    /** Translate one complete static string the call site still writes in Chinese. */
    function tr(text) {
      if (typeof text !== 'string' || text === '' || currentLocale !== 'en') return text
      return EN[text] ?? text
    }
    /** Host error text in the active interface language (new hosts send both). */
    function hostMessage(payload, status) {
      if (currentLocale === 'en' && typeof payload?.reasonEn === 'string' && payload.reasonEn !== '') return payload.reasonEn
      if (typeof payload?.reason === 'string' && payload.reason !== '') return payload.reason
      return `HTTP ${status}`
    }
    /** Re-render once the shell reports a locale change (when it can). */
    function useLocaleTick() {
      const [, setTick] = useState(0)
      useEffect(() => {
        if (!localeService || typeof localeService.subscribe !== 'function') return undefined
        const sync = () => {
          refreshLocale()
          setTick((value) => value + 1)
        }
        sync()
        return localeService.subscribe(sync)
      }, [])
    }

    async function postJson(url, body, timeoutMs, cancelSignal) {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), timeoutMs)
      const onCancel = () => controller.abort()
      if (cancelSignal?.aborted) controller.abort()
      else cancelSignal?.addEventListener?.('abort', onCancel, { once: true })
      let response
      try {
        response = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: controller.signal,
        })
      } catch (error) {
        if (error?.name === 'AbortError') {
          if (cancelSignal?.aborted) {
            return { ok: false, cancelled: true, error: copy().cancelled }
          }
          return { ok: false, timedOut: true, error: copy().timeout(Math.round(timeoutMs / 1000)) }
        }
        return { ok: false, error: copy().requestFailed(String(error?.message ?? error)) }
      } finally {
        clearTimeout(timer)
        cancelSignal?.removeEventListener?.('abort', onCancel)
      }
      const payload = await response.json().catch(() => null)
      if (payload && payload.ok) return { ok: true, payload }
      return { ok: false, error: hostMessage(payload, response.status) }
    }

    /**
     * Human summary of a delete report's temp-output sweep, '' when none.
     * Prefers the host's deduplicated `tempSweepTotal`: per-session entries
     * attribute a shared directory to every session that mentioned it, so
     * summing those can overstate what was actually removed.
     *
     * A budget stop must not read as a complete sweep: the host emits
     * `tempSweepTotal` only after deleting something OR hitting its
     * file/byte budget, so a present-but-empty total is a budget stop, and
     * per-session entries carry `budgetHit` when the limit was reached after
     * some directories were already attributed. `tempSweepErrors` counts
     * directories the host could not remove (locked/denied): the purge itself
     * succeeded, so they are reported as leftover residue instead of failing
     * the request.
     */
    function tempSweepNote(report) {
      const total = report?.tempSweepTotal
      const sweeps = Array.isArray(report?.tempSweep) ? report.tempSweep : []
      const hostTotal = total && typeof total === 'object' ? total : null
      const dirs = hostTotal ? Number(hostTotal.dirs) || 0 : sweeps.reduce((sum, item) => sum + (Number(item?.dirs) || 0), 0)
      const files = hostTotal ? Number(hostTotal.files) || 0 : sweeps.reduce((sum, item) => sum + (Number(item?.files) || 0), 0)
      const errors = Number(report?.tempSweepErrors) || 0
      const budgetHit = hostTotal?.budgetHit === true
        || (hostTotal !== null && dirs === 0)
        || sweeps.some((item) => item?.budgetHit === true)
      if (dirs === 0 && !budgetHit && errors === 0) return ''
      return copy().tempSweep({ dirs, files, budgetHit, errors })
    }

    /**
     * A completed purge that failed to record its deferred-cleanup id may need
     * one more manual delete of the cache-only residue after the next restart.
     */
    function tombstoneNote(report) {
      return typeof report?.tombstoneError === 'string' && report.tombstoneError !== ''
        ? copy().tombstoneFailed
        : ''
    }

    /**
     * Note for a session the host still holds after the purge: flushed but not
     * evicted means the root object survived, so the ghost row returns after a
     * reload. '' when it was not resident, or was evicted.
     */
    function residentNote(report) {
      const entries = Array.isArray(report?.live) ? report.live : []
      const root = entries.find((entry) => entry?.sessionId === report?.sessionId)
      return root?.flushed === true && root?.evicted === false
        ? copy().residentHeld
        : ''
    }

    /** One wording for every completed purge (fixed toast). */
    function deleteSummary(sessionId, report) {
      const d = copy()
      const cascaded = Array.isArray(report?.descendants) ? report.descendants.length : 0
      if (report?.existed === false) {
        return d.deleteGone(sessionId, cascaded)
      }
      return d.deleteDone({
        sessionId,
        freed: formatBytes(report?.freedBytes),
        cascaded,
        truncated: report?.cascadeTruncated === true ? d.cascadeTruncated : '',
        temp: tempSweepNote(report),
        resident: residentNote(report),
        tombstone: tombstoneNote(report),
      })
    }

    /** One wording for a completed workspace delete (fixed toast). */
    function deleteWorkspaceSummary(report) {
      const d = copy()
      const title = typeof report?.workspaceTitle === 'string' && report.workspaceTitle !== ''
        ? report.workspaceTitle
        : (report?.workspaceId ?? d.workspaceFallback)
      const count = Array.isArray(report?.deleted) ? report.deleted.length : 0
      const failedIds = Array.isArray(report?.failures)
        ? report.failures.map((item) => item?.sessionId).filter((id) => typeof id === 'string' && id !== '')
        : []
      // `workspaceRecordDeleted === false` with no failures means the record was
      // already absent; with failures the host keeps the record on purpose, so
      // the summary must not claim the workspace itself was deleted.
      const recordMissing = report?.workspaceRecordDeleted === false && failedIds.length === 0
      const recordKept = report?.workspaceRecordDeleted === false && failedIds.length > 0
      if (recordMissing && count === 0) return d.workspaceMissing(title)
      const facts = {
        title,
        freed: formatBytes(report?.freedBytes),
        truncated: report?.cascadeTruncated === true ? d.cascadeTruncated : '',
        temp: tempSweepNote(report),
        tombstone: tombstoneNote(report),
        failures: failedIds.length > 0 ? d.workspaceFailures(failedIds.length, failedIds) : '',
      }
      if (recordKept) return d.workspaceKept({ ...facts, deleted: count })
      return d.workspaceDeleted({ ...facts, count, recordMissing })
    }

    // --- archived batch (pure half) ----------------------------------------------
    // The batch is the per-session delete repeated: one `/delete` request per
    // archived id, each judged on its own. Nothing here touches the host
    // directly, so the helpers below run headless in the tests.

    /**
     * Scope and exclusions of the archived batch. Callers pass the panel's
     * whole dataset (`listableRows`), never the searched/filtered view: the
     * label's count is exactly what the second click deletes, so a search or
     * the "cache only" switch must not shrink the candidate set. A running
     * session is skipped up front — the host refuses it with 409 and the row
     * button is disabled for the same reason, so asking would only produce a
     * known failure. `bytes` covers the deletable ids only.
     */
    function archivedTargets(rows) {
      const ids = []
      const skipped = []
      let bytes = 0
      for (const row of Array.isArray(rows) ? rows : []) {
        if (row?.archived !== true) continue
        if (row.running === true) skipped.push(row.id)
        else {
          ids.push(row.id)
          bytes += Number(row.sizeBytes) || 0
        }
      }
      return { ids, skipped, bytes }
    }

    /**
     * Every visible fact of the archived batch strip — visibility, label, the
     * two text lines, tooltip and disabled state — derived from the live scope
     * (`archivedTargets`), the frozen armed snapshot (or null) and the running
     * progress (or null). Pure, so the wording matrix is testable without a
     * renderer and the component only renders the result.
     *
     * `headline` reports the whole archived set (deletable + running) while the
     * button label counts only what the second click deletes; they differ when
     * running sessions are skipped, which the hint spells out. `bytes` only
     * covers the deletable rows. An armed snapshot stays visible and executable
     * even when a refresh shrank the live scope meanwhile; only an unarmed
     * empty scope disables the button. A running batch is never disabled —
     * clicking it stops after the in-flight request.
     */
    function archivedBatchView({ scope, armed, busy, otherBusy = false } = {}) {
      const ids = Array.isArray(scope?.ids) ? scope.ids : []
      const skipped = Array.isArray(scope?.skipped) ? scope.skipped : []
      const bytes = Number(scope?.bytes) || 0
      const total = ids.length + skipped.length
      const armedIds = Array.isArray(armed?.ids) ? armed.ids : []
      const armedSkipped = Array.isArray(armed?.skipped) ? armed.skipped.length : 0
      const armedBytes = Number(armed?.bytes) || 0
      const armedNow = armed !== null && armed !== undefined
      const busyNow = busy !== null && busy !== undefined
      const done = Number(busy?.done) || 0
      const totalTodo = Number(busy?.total) || 0
      const stopping = busy?.stopping === true
      // Armed outranks "no archived rows": an armed snapshot stays executable
      // after a refresh emptied the live scope. `otherBusy` only overrides the
      // tooltip; it never turns a runnable batch into a disabled one.
      const state = busyNow
        ? (stopping ? 'stopping' : 'busy')
        : armedNow
          ? 'armed'
          : ids.length === 0
            ? 'empty'
            : 'idle'
      const strings = copy().archivedBatch({
        state,
        done,
        total: totalTodo,
        armedIds: armedIds.length,
        armedBytes,
        armedSkipped,
        totalArchived: total,
        bytes,
        idsCount: ids.length,
        skippedCount: skipped.length,
      })
      return {
        visible: busyNow || armedNow || total > 0,
        disabled: !busyNow && (otherBusy || (!armedNow && ids.length === 0)),
        hintWarn: !busyNow && !armedNow && ids.length === 0,
        ...strings,
        title: !busyNow && otherBusy ? copy().anotherBusy : strings.title,
      }
    }

    /**
     * Sequential batch over `ids`: one request at a time, a failure never
     * stops the loop, and `shouldStop` is polled BETWEEN requests so a stop
     * never abandons an in-flight delete client-side (that would leave a
     * "result unknown" request behind). A purge that reports `existed: false`
     * is neither a success nor a failure: an earlier id in this batch (or an
     * earlier session) cascaded it away, so it is counted as `gone`.
     * `skipped` is carried through untouched for the summary.
     */
    async function runArchivedPurge(ids, { post, onProgress, shouldStop, skipped } = {}) {
      const outcome = {
        deleted: [], gone: [], failed: [],
        skipped: Array.isArray(skipped) ? [...skipped] : [],
        stopped: false, remaining: 0,
      }
      const list = Array.isArray(ids) ? ids : []
      for (let index = 0; index < list.length; index++) {
        if (shouldStop?.() === true) {
          outcome.stopped = true
          outcome.remaining = list.length - index
          break
        }
        const sessionId = list[index]
        onProgress?.(index, list.length)
        const result = await post(sessionId)
        if (result?.ok) {
          if (result.payload?.existed === false) outcome.gone.push(sessionId)
          else outcome.deleted.push({ sessionId, report: result.payload })
        } else {
          outcome.failed.push({ sessionId, error: result?.error ?? copy().unknownError })
        }
      }
      return outcome
    }

    /**
     * One temp-sweep total for a batch, in the shape `tempSweepNote` reads.
     * Each request deduplicates its own sweep; summing across requests does
     * not double count, because a directory one request removed no longer
     * exists for the next. A present-but-empty total is a budget stop (see
     * `tempSweepNote`), and so is any single stop in the batch; locked/denied
     * directories are summed into `tempSweepErrors` instead.
     */
    function batchSweepReport(reports) {
      let dirs = 0
      let files = 0
      let errors = 0
      let budgetHit = false
      let any = false
      for (const report of reports) {
        errors += Number(report?.tempSweepErrors) || 0
        const total = report?.tempSweepTotal
        if (total && typeof total === 'object') {
          any = true
          const totalDirs = Number(total.dirs) || 0
          dirs += totalDirs
          files += Number(total.files) || 0
          if (total.budgetHit === true || totalDirs === 0) budgetHit = true
        } else if (Array.isArray(report?.tempSweep) && report.tempSweep.length > 0) {
          any = true
          for (const item of report.tempSweep) {
            dirs += Number(item?.dirs) || 0
            files += Number(item?.files) || 0
            if (item?.budgetHit === true) budgetHit = true
          }
        }
      }
      if (!any) return errors > 0 ? { tempSweepErrors: errors } : {}
      return { tempSweepTotal: { dirs, files, budgetHit }, ...(errors > 0 ? { tempSweepErrors: errors } : {}) }
    }

    /**
     * One wording for a finished archived batch (fixed toast): deleted count
     * and freed bytes first, then the batch-level facts (cascade, sweep,
     * residency, tombstone), then what was NOT deleted and why — already
     * gone, stopped, skipped (running), failed with each reason.
     */
    function deleteArchivedSummary(outcome) {
      const d = copy()
      const deleted = Array.isArray(outcome?.deleted) ? outcome.deleted : []
      const gone = Array.isArray(outcome?.gone) ? outcome.gone : []
      const skipped = Array.isArray(outcome?.skipped) ? outcome.skipped : []
      const failed = Array.isArray(outcome?.failed) ? outcome.failed : []
      const reports = deleted.map((item) => item?.report)
      const freed = reports.reduce((sum, report) => sum + (Number(report?.freedBytes) || 0), 0)
      const cascaded = reports.reduce((sum, report) => sum + (Array.isArray(report?.descendants) ? report.descendants.length : 0), 0)
      return d.archivedSummary({
        deleted: deleted.length,
        freed: formatBytes(freed),
        cascaded,
        truncated: reports.some((report) => report?.cascadeTruncated === true) ? d.cascadeTruncated : '',
        temp: tempSweepNote(batchSweepReport(reports)),
        residents: reports.filter((report) => residentNote(report) !== '').length,
        tombstones: reports.filter((report) => tombstoneNote(report) !== '').length,
        gone: gone.length,
        stopped: outcome?.stopped === true,
        remaining: Number(outcome?.remaining) || 0,
        skipped,
        failed: failed.map((item) => ({ sessionId: item?.sessionId, error: item?.error })),
      })
    }

    function formatBytes(bytes) {
      const value = Number(bytes)
      if (!Number.isFinite(value) || value <= 0) return '0 B'
      const units = ['B', 'KB', 'MB', 'GB']
      let size = value
      let unit = 0
      while (size >= 1024 && unit < units.length - 1) {
        size /= 1024
        unit++
      }
      return `${size >= 100 || unit === 0 ? Math.round(size) : size.toFixed(1)} ${units[unit]}`
    }

    function formatTime(ms) {
      // `Number(null)` is 0, which used to render every session with a missing
      // timestamp as 1970; treat absent and non-positive values as "unknown".
      const value = Number(ms)
      if (ms === null || ms === undefined || ms === '' || !Number.isFinite(value) || value <= 0) return ''
      const date = new Date(value)
      const pad = (n) => (n < 10 ? `0${n}` : String(n))
      return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
    }

    // --- conversation auto disclosure --------------------------------------------
    // DSH keeps each disclosure row's open state in component-local React state
    // (no service or setting can change it from outside), so this plugin drives
    // the row's own disclosure control instead. Its automatic scope is limited
    // to running reasoning (Think) rows and the step-group headers that expose
    // the reasoning inside a group: a collapsed running Think row is clicked
    // open. A live step-group header (active `[data-shimmer]`) is expanded
    // too. When one settles, only an owned row/group the reader never touched
    // may be clicked closed, and only while the native `ui-chat` work-details
    // policy permits completion-time collapsing: `next-input` and `verbose`
    // keep expansion enabled but suppress that collapse, leaving the host's
    // own reset or fold in charge. Tool-call cards (`[data-tool]`, the bash sample `[data-sample]`
    // and `[data-program-call]`) are never candidates: the plugin neither
    // clicks, tracks nor claims them; their open state belongs to the host and
    // the reader. The selectors and attributes below mirror the installed
    // 0.3.0-rc.4 DOM contracts; a missing root/control or an unexpected
    // aria-expanded value just skips the candidate — nothing here may break the
    // conversation view.

    const AUTO_DISCLOSURE_KEY = 'dsh.session-purge.auto-disclosure'
    // Shared decision vocabulary: `preparing`/`running` are active and a
    // settled Think row (`ok`/`error`/`stopped`) only collapses if this plugin
    // opened it. A step group maps its shimmer to these synthetic states.
    const AUTO_DISCLOSURE_RUNNING = ['preparing', 'running']
    const AUTO_DISCLOSURE_SETTLED = ['ok', 'error', 'stopped']
    const AUTO_CLICK_MIN_INTERVAL_MS = 1000
    const AUTO_CLICK_MAX_ATTEMPTS = 3
    // A freshly mounted ChatView restores its reading position during the
    // first frames (the host may clamp it once more when its layout settles).
    // Auto-disclosure waits for that scroll to end, or for this fallback when
    // the view does not scroll at all, before touching a row in the new view.
    const AUTO_DISCLOSURE_SETTLE_MS = 120
    const AUTO_DISCLOSURE_FLOW_SELECTOR = '[data-chat-flow]'
    // Automatic candidates are ONLY:
    //   - a Think/reasoning row (`data-variant="think"` plus a non-empty
    //     `data-state`, toggled through its own DisclosureRow control);
    //   - a standard/compact step group (`data-step-process`; flat-mode groups
    //     carry `data-group-expanded-mode` and are skipped in
    //     readAutoDisclosureRow; its header is
    //     `button[data-process-activity][aria-expanded]` and is live while it
    //     contains `[data-shimmer]`).
    // Tool-call cards (`[data-tool][data-state]`), the standalone bash sample
    // (`[data-sample][data-state]`) and `ProgramCallRow`
    // (`[data-program-call][data-state]`) are deliberately absent: they are
    // never auto-clicked, tracked or manually claimed. Non-tool status rows are
    // not selected either. A synthetic overlap node that also matches the
    // Think/group selector but carries any tool marker is explicitly rejected
    // by autoDisclosureHasToolMarker in the control/read helpers and filtered
    // from row collection as well.
    const AUTO_DISCLOSURE_ROW_SELECTOR = '[data-variant="think"][data-state], [data-step-process]'
    // These markers are mutually exclusive with Think rows and step groups in
    // the real host DOM; checking them explicitly keeps an artificial overlap
    // node from ever being auto-clicked, tracked or claimed from the reader.
    const AUTO_DISCLOSURE_TOOL_ATTRS = ['data-tool', 'data-sample', 'data-program-call']
    // DSH's native work-details preferences. The plugin only reads these to
    // avoid closing rows when the host deliberately keeps the latest segment
    // open; the host remains the sole owner of whole-turn folding, delayed
    // transitions, focus guards and inner-disclosure resets.
    const AUTO_DISCLOSURE_NATIVE_NAMESPACE = 'ui-chat'
    const AUTO_DISCLOSURE_VIEW_MODES = ['compact', 'standard', 'detailed', 'verbose']
    const AUTO_DISCLOSURE_LEGACY_DETAILED = ['normal', 'expanded']

    /** Browser storage when reachable; a blocked or absent store yields null. */
    function autoDisclosureStorage() {
      try {
        if (typeof localStorage !== 'undefined' && localStorage) return localStorage
      } catch { /* access can throw in sandboxed frames */ }
      try {
        const win = typeof window !== 'undefined' ? window : null
        return win?.localStorage ?? null
      } catch { return null }
    }

    /**
     * Whether automatic disclosure is on: only the explicit stored '0' turns it
     * off; a missing, unreadable or unexpected value means on.
     */
    function readAutoDisclosure(storage = autoDisclosureStorage()) {
      try {
        return storage?.getItem?.(AUTO_DISCLOSURE_KEY) !== '0'
      } catch { return true }
    }

    /** Persist the switch as '1'/'0'; returns the effective boolean. */
    function writeAutoDisclosure(enabled, storage = autoDisclosureStorage()) {
      const next = enabled === true
      try { storage?.setItem?.(AUTO_DISCLOSURE_KEY, next ? '1' : '0') } catch { /* keep the in-memory choice */ }
      return next
    }

    let autoDisclosureEnabled = readAutoDisclosure()
    const autoDisclosureWatchers = new Set()

    /** Persist the switch and notify the running observer, so it takes effect at once. */
    function setAutoDisclosureEnabled(enabled) {
      const next = writeAutoDisclosure(enabled === true)
      autoDisclosureEnabled = next
      for (const watcher of [...autoDisclosureWatchers]) {
        try { watcher(next) } catch { /* one broken watcher must not block the switch */ }
      }
      return next
    }

    /**
     * Resolve the installed `ui-chat` Host section into whether this plugin
     * may auto-collapse. Defaults and legacy aliases mirror DSH 0.3.0-rc.4's
     * TranscriptViewPolicy. `next-input` defers the latest turn's folding and
     * `verbose` never folds completed turns, so both leave expansion only.
     */
    function autoDisclosureNativePolicy(section, desktop = false) {
      let mode = desktop ? 'standard' : 'detailed'
      let collapseTiming = 'completion'
      if (section !== null && typeof section === 'object' && !Array.isArray(section)) {
        const view = section.transcriptView
        if (AUTO_DISCLOSURE_VIEW_MODES.includes(view)) mode = view
        else if (AUTO_DISCLOSURE_LEGACY_DETAILED.includes(view)) mode = 'detailed'
        if (section.collapseTiming === 'next-input') collapseTiming = 'next-input'
        else if (section.collapseTiming === 'completion') collapseTiming = 'completion'
      }
      return {
        mode,
        collapseTiming,
        collapseAllowed: mode !== 'verbose' && collapseTiming !== 'next-input',
      }
    }

    /**
     * Read the shared `ui-chat` ConfigForm without writing to it. Missing
     * services/forms return null so older hosts keep the legacy behavior.
     * Loading, malformed, unreadable or unknown snapshots fail closed;
     * `unavailable` keeps its last accepted value, or platform defaults when
     * none was ever accepted. Subscribers are notified only when the effective
     * permission changes.
     */
    function autoDisclosureNativeGate(configForms) {
      if (configForms === null || configForms === undefined) return null
      const deny = { collapseAllowed: () => false, subscribe: () => () => {} }
      let getForm
      try { getForm = configForms.get } catch { return deny }
      if (typeof getForm !== 'function') return deny
      let form = null
      try { form = getForm.call(configForms, AUTO_DISCLOSURE_NATIVE_NAMESPACE) ?? null } catch { return deny }
      if (form === null) return null
      let getSnapshot
      let subscribe
      try {
        getSnapshot = form.getSnapshot
        subscribe = form.subscribe
      } catch { return deny }
      if (typeof getSnapshot !== 'function') return deny
      let desktop = false
      try { desktop = 'dshDesktop' in globalThis } catch { /* treat as Web default */ }
      let collapseAllowed = false
      const read = () => {
        collapseAllowed = false
        try {
          const snapshot = getSnapshot.call(form)
          if (snapshot?.status !== 'ready' && snapshot?.status !== 'unavailable') return
          collapseAllowed = autoDisclosureNativePolicy(snapshot.value, desktop).collapseAllowed
        } catch { /* keep the fail-closed value */ }
      }
      read()
      return {
        collapseAllowed: () => collapseAllowed,
        subscribe(listener) {
          if (typeof subscribe !== 'function') return () => {}
          let seen = collapseAllowed
          const changed = () => {
            read()
            if (seen === collapseAllowed) return
            seen = collapseAllowed
            try { listener() } catch { /* a stale listener must not break the form */ }
          }
          let unsubscribe
          try {
            unsubscribe = subscribe.call(form, changed)
          } catch { return () => {} }
          read()
          if (seen !== collapseAllowed) {
            seen = collapseAllowed
            try { listener() } catch { /* the runtime still reads the latest gate later */ }
          }
          return typeof unsubscribe === 'function' ? unsubscribe : () => {}
        },
      }
    }

    /**
     * The one next click for a candidate (Think row or step group), or null.
     * Pure, so the whole matrix is testable without a DOM:
     *  - running ('preparing' included) and still collapsed → 'expand';
     *  - settled, still open and opened by this plugin → 'collapse';
     *  - a candidate the user touched, an already-open active candidate, a
     *    settled candidate this plugin never opened, or an unknown/missing state
     *    → null;
     *  - retries of the SAME action are at least `minIntervalMs` apart and
     *    `attempts` caps repeated clicks so an ignored click cannot be looped.
     *    The runtime counts only dispatched clicks and resets the counter after
     *    a successful expansion, giving the collapse its own budget.
     */
    function autoDisclosureAction(input) {
      const {
        state, expanded, autoExpanded = false, userTouched = false,
        attempts = 0, lastAction = null, lastAttemptAt = -Infinity,
        now = Date.now(), minIntervalMs = AUTO_CLICK_MIN_INTERVAL_MS, maxAttempts = AUTO_CLICK_MAX_ATTEMPTS,
      } = input ?? {}
      if (userTouched === true) return null
      if (typeof expanded !== 'boolean') return null
      const active = AUTO_DISCLOSURE_RUNNING.includes(state)
      const settled = AUTO_DISCLOSURE_SETTLED.includes(state)
      if (!active && !settled) return null
      const used = Number(attempts)
      if (!Number.isFinite(used) || used < 0 || used >= maxAttempts) return null
      if (active) {
        if (expanded) return null
        if (lastAction === 'expand' && Number(now) - Number(lastAttemptAt) < minIntervalMs) return null
        return 'expand'
      }
      if (!expanded || autoExpanded !== true) return null
      if (lastAction === 'collapse' && Number(now) - Number(lastAttemptAt) < minIntervalMs) return null
      return 'collapse'
    }

    /** True when a candidate-shaped node also carries any tool-card marker. */
    function autoDisclosureHasToolMarker(row) {
      try {
        if (typeof row?.hasAttribute !== 'function') return false
        return AUTO_DISCLOSURE_TOOL_ATTRS.some((name) => row.hasAttribute(name) === true)
      } catch { return true }
    }

    /**
     * The toggle control of one candidate: a collapsible step group's header
     * button (`button[data-process-activity][aria-expanded]`), or the control
     * inside a Think row's OWN disclosure header. A flat step group
     * (`data-group-expanded-mode` is present when `!grouped`, header hidden) and
     * a candidate without a disclosure control return null. Anything that is
     * not a step group must carry `data-variant="think"`, and a node carrying
     * any tool-card marker is always rejected.
     */
    function findAutoDisclosureControl(row) {
      try {
        if (!row || typeof row.querySelector !== 'function') return null
        if (autoDisclosureHasToolMarker(row)) return null
        if (row.hasAttribute?.('data-step-process') === true) {
          if (row.hasAttribute('data-group-expanded-mode')) return null
          return row.querySelector('button[data-process-activity][aria-expanded]') ?? null
        }
        if (row.getAttribute?.('data-variant') !== 'think') return null
        const header = row.querySelector('[data-disclosure-header]')
        if (!header) return null
        const rowEl = header.querySelector('[data-disclosure-row]')
        if (!rowEl) return null
        if (rowEl.getAttribute?.('role') === 'button' && rowEl.hasAttribute?.('aria-expanded')) return rowEl
        return rowEl.querySelector?.('button[aria-expanded]') ?? null
      } catch { return null }
    }

    /**
     * A step group is live while its header title's TextShimmer is active:
     * `ProcessGroupHeader` wraps the title in `<TextShimmer active={!data.closed}>`
     * and TextShimmer renders `data-shimmer` on its outer span only while active
     * (nested TextShimmer instances inherit the context and carry no such
     * attribute). Maps the group to the synthetic state the shared decision
     * function already knows: 'running' while live, 'ok' once closed.
     */
    function autoDisclosureGroupState(control) {
      try {
        if (typeof control?.querySelector !== 'function') return null
        return control.querySelector('[data-shimmer]') ? 'running' : 'ok'
      } catch { return null }
    }

    /** true/false for a real aria-expanded, null for a contract mismatch. */
    function autoDisclosureExpanded(control) {
      try {
        const value = control?.getAttribute?.('aria-expanded')
        return value === 'true' ? true : value === 'false' ? false : null
      } catch { return null }
    }

    /**
     * The outer ChatView columns carried by a node. Step-group bodies repeat
     * `data-chat-flow` on their inner content container; only the outer column
     * marks a newly mounted conversation view. A node that is itself an outer
     * column is returned without descending into it.
     */
    function autoDisclosureFlows(node) {
      const flows = []
      const isFlow = (candidate) => candidate?.hasAttribute?.('data-step-process-content') !== true
        && typeof candidate?.matches === 'function' && candidate.matches(AUTO_DISCLOSURE_FLOW_SELECTOR)
      try {
        if (!node || typeof node !== 'object') return flows
        if (isFlow(node)) { flows.push(node); return flows }
        if (typeof node.querySelectorAll === 'function') {
          for (const flow of node.querySelectorAll(AUTO_DISCLOSURE_FLOW_SELECTOR)) if (isFlow(flow)) flows.push(flow)
        }
      } catch { /* malformed nodes are ignored */ }
      return flows
    }

    /** The scrollport whose restore a freshly mounted column belongs to. */
    function autoDisclosureScrollerOf(flow) {
      try { return flow?.closest?.('[data-conversation-scroll]') ?? null } catch { return null }
    }

    /**
     * The mounted ChatView column containing `node`, if any. A step-group body
     * repeats `[data-chat-flow]`; climb past it to the outer conversation column.
     */
    function autoDisclosureOwningFlow(node) {
      try {
        let current = node?.parentNode ?? null
        while (current) {
          if (current.nodeType === 1 && current.matches?.(AUTO_DISCLOSURE_FLOW_SELECTOR)
            && current.hasAttribute?.('data-step-process-content') !== true) return current
          current = current.parentNode ?? null
        }
      } catch { /* malformed nodes are ignored */ }
      return null
    }

    /** Whether a chat column currently holds a row this runtime can evaluate. */
    function autoDisclosureHasRows(flow) {
      try {
        return flow?.isConnected !== false && autoDisclosureRowsIn(flow, true).length > 0
      } catch { return false }
    }

    /**
     * Whether the host is still streaming a turn. Collapsing owned rows
     * mid-turn makes the host reserve fold room below the last visible row,
     * which pauses visual growth until new output fills that room. Waiting for
     * the native turn to finish keeps expansion live without those pauses.
     */
    function autoDisclosureTurnRunning(root) {
      try {
        return root?.querySelector?.('[data-chat-running="true"]') !== null
      } catch { return true }
    }

    /**
     * Candidate rows carried by `node`; optionally excluding `node` itself.
     * Tool-marked overlap nodes are filtered out before they can enter `pending`.
     */
    function autoDisclosureRowsIn(node, includeSelf = true) {
      const rows = []
      try {
        if (!node || typeof node !== 'object') return rows
        if (includeSelf && typeof node.matches === 'function' && node.matches(AUTO_DISCLOSURE_ROW_SELECTOR)
          && !autoDisclosureHasToolMarker(node)) rows.push(node)
        if (typeof node.querySelectorAll === 'function') {
          for (const row of node.querySelectorAll(AUTO_DISCLOSURE_ROW_SELECTOR)) {
            if (!autoDisclosureHasToolMarker(row)) rows.push(row)
          }
        }
      } catch { /* malformed nodes are ignored */ }
      return rows
    }

    /**
     * One read of a row's host contract, shared by every runtime decision:
     *  - a step group (data-step-process) takes its state from the header
     *    shimmer and is skipped when flat (data-group-expanded-mode, hidden header);
     *  - any other candidate must be a Think row (`data-variant="think"`) with a
     *    non-empty data-state and its own disclosure control; tool cards and
     *    other rows are rejected even if they were passed in directly;
     *  - a node carrying any tool-card marker is rejected before the group or
     *    Think branch, even if it also matches the candidate selector;
     *  - aria-expanded must be exactly 'true' or 'false'.
     * A missing control or an unexpected shape returns null: the row is skipped.
     */
    function readAutoDisclosureRow(row) {
      try {
        if (!row || typeof row.hasAttribute !== 'function' || typeof row.getAttribute !== 'function') return null
        if (autoDisclosureHasToolMarker(row)) return null
        const group = row.hasAttribute('data-step-process') === true
        if (!group && row.getAttribute('data-variant') !== 'think') return null
        if (group && row.hasAttribute('data-group-expanded-mode')) return null
        let state = group ? null : row.getAttribute('data-state')
        if (!group && (typeof state !== 'string' || state === '')) return null
        const control = findAutoDisclosureControl(row)
        if (control === null) return null
        if (group) state = autoDisclosureGroupState(control)
        if (typeof state !== 'string' || state === '') return null
        const expanded = autoDisclosureExpanded(control)
        if (expanded === null) return null
        return { group, state, control, expanded }
      } catch { return null }
    }

    /**
     * Click one host control without moving the chat viewport, and put focus
     * back where the reader left it. Only a step-group header is pre-focused:
     * its host handler calls `focus()` before toggling, and `preventScroll`
     * makes that second focus a no-op so a freshly appended, partially visible
     * header does not scroll the reading region and start a reader-scroll
     * sample. DisclosureRow controls never focus themselves, so pre-focusing
     * them would only add a blur→focus pair — and cut an active IME composition.
     */
    function autoDisclosureClick(control, doc, setAutoClicking, prefocus = false) {
      try {
        if (typeof control?.click !== 'function' || control.disabled === true) return false
        const before = doc?.activeElement ?? null
        if (prefocus && typeof control.focus === 'function') {
          try { control.focus({ preventScroll: true }) } catch { /* best effort: never block the click */ }
        }
        setAutoClicking(true)
        try { control.click() } finally { setAutoClicking(false) }
        const after = doc?.activeElement ?? null
        if (after !== before) {
          if (before === null || before === undefined || before === doc?.body || before === doc?.documentElement) {
            // Nothing meaningful was focused before: return focus to <body>.
            if (typeof after?.blur === 'function') after.blur()
          } else if (typeof before.focus === 'function' && before.isConnected !== false) {
            try { before.focus({ preventScroll: true }) } catch { /* best effort: focus stays where the host moved it */ }
          }
        }
        return true
      } catch { return false }
    }

    /**
     * The candidate (Think row or step group) whose own disclosure control is
     * `target`, or null.
     * Only activating that control is a manual takeover. This runs in the
     * bubble phase, after the host toggled the control:
     *  - nested links/buttons that stop propagation never get here;
     *  - header accessories outside the control fail the containment check;
     *  - clicking text inside the row control itself does toggle the host row,
     *    so that still counts;
     *  - content in an expanded body does not count as touching the header.
     */
    function autoDisclosureManualRow(target) {
      try {
        if (!target || typeof target.closest !== 'function') return null
        const header = target.closest('[data-disclosure-header]')
        let row = header ? header.closest(AUTO_DISCLOSURE_ROW_SELECTOR) : null
        if (!row) {
          const activity = target.closest('button[data-process-activity]')
          row = activity ? activity.closest('[data-step-process]') : null
        }
        if (!row) return null
        const control = findAutoDisclosureControl(row)
        if (control === null) return null
        const onControl = target === control
          || (typeof control.contains === 'function' && control.contains(target))
        return onControl ? row : null
      } catch { return null }
    }

    /**
     * Whether keyboard focus sits in the row's expanded content rather than on
     * its toggle. Auto-collapsing then would unmount or hide the focused
     * element and drop the user's reading position.
     */
    function autoDisclosureFocusInContent(row, control, active) {
      try {
        if (active === null || active === undefined || active === control) return false
        if (typeof control?.contains === 'function' && control.contains(active)) return false
        return typeof row.contains === 'function' && row.contains(active)
      } catch { return false }
    }

    /** The browser document when present; headless tests have none. */
    function autoDisclosureDocument() {
      try { return typeof document !== 'undefined' && document !== null ? document : null } catch { return null }
    }

    /** The platform MutationObserver constructor when present. */
    function autoDisclosureObserver() {
      try { if (typeof MutationObserver === 'function') return MutationObserver } catch { /* fall through */ }
      try {
        const win = typeof window !== 'undefined' ? window : null
        return typeof win?.MutationObserver === 'function' ? win.MutationObserver : null
      } catch { return null }
    }

    /** Coalesce scans in one microtask (no requestAnimationFrame dependency). */
    function autoDisclosureDefer(flush) {
      try { queueMicrotask(flush); return } catch { /* fall through */ }
      try { Promise.resolve().then(flush) } catch { /* nothing else to do */ }
    }

    /**
     * Run after the current event dispatch has finished. Composition end is
     * observed in the capture phase so a stopped propagation cannot hide it;
     * the rescan therefore waits a macrotask, letting the composer's own
     * compositionend handlers finish before any deferred focus move or click.
     */
    function autoDisclosureTask(run) {
      try { setTimeout(run, 0); return } catch { /* fall through */ }
      try { queueMicrotask(run) } catch { /* nothing else to do */ }
    }

    /**
     * The DOM observer behind the feature, organised as a small serial
     * scheduler. Every dependency is injectable so the wiring (incremental
     * candidate collection, click, focus restore, retry caps, settle barriers
     * and teardown) is exercised without a browser. It never queries the whole
     * document except for the startup/re-enable scan.
     *
     * Invariants
     *  1. Every flow (or the null bucket for rows outside a column) has at most
     *     one settle barrier. A barrier ends only on its own scrollport's
     *     scrollend or its one-shot fallback timer; stale callbacks are inert.
     *  2. Automatic clicks are globally serial: while any barrier marked
     *     `click` exists (post-click cooling or a late owned-collapse commit),
     *     no flow may dispatch a click. Several flows can hold such a barrier
     *     at once, and all of them must release before the next click. A
     *     dispatched click ends the evaluation pass and requeues the rest of
     *     the batch.
     *  3. A row belongs to the reader for good after manual activation; a row
     *     owned by the plugin is in exactly one of opening/owned/closing (or
     *     paused after a switch-off), and only dispatched clicks consume budget.
     *  4. Nothing is clicked while composing; pending rows are rescanned in a
     *     macrotask after compositionend. stop()/dispose() drop all barriers,
     *     queued work and (on dispose) passive listeners.
     */
    function createAutoDisclosureRuntime(env = {}) {
      const doc = env.document !== undefined ? env.document : autoDisclosureDocument()
      const Observer = env.MutationObserver !== undefined ? env.MutationObserver : autoDisclosureObserver()
      const root = doc?.body ?? doc?.documentElement ?? null
      const now = typeof env.now === 'function' ? env.now : () => Date.now()
      const defer = typeof env.defer === 'function' ? env.defer : autoDisclosureDefer
      const deferTask = typeof env.deferTask === 'function' ? env.deferTask : autoDisclosureTask
      const setTimer = typeof env.setTimeout === 'function' ? env.setTimeout : (run, ms) => setTimeout(run, ms)
      const clearTimer = typeof env.clearTimeout === 'function' ? env.clearTimeout : (id) => clearTimeout(id)
      const settleMs = Number.isFinite(env.settleMs) && env.settleMs >= 0 ? env.settleMs : AUTO_DISCLOSURE_SETTLE_MS
      const collapseGate = env.collapseAllowed

      /** Whether native policy currently permits automatic collapsing. */
      function collapseAllowedNow() {
        if (typeof collapseGate === 'function') {
          try { return collapseGate() === true } catch { return false }
        }
        return collapseGate !== false
      }

      // --- row ownership -----------------------------------------------------
      // tracked maps a candidate element (Think row or step group) to the small
      // state this runtime knows about:
      //   phase    'opening' | 'owned' | 'closing' | null
      //            opening: we dispatched an expand click, aria=true not seen yet;
      //            owned:   confirmed open because this plugin expanded it;
      //            closing: we dispatched a collapse click, aria=false not seen yet;
      //            null:    nothing is owned (an entry may still hold retry state).
      //            `phase !== null` is exactly what the pure action helper calls
      //            `autoExpanded`.
      //   paused   set while the switch was off; a tracked row that settled in
      //            the meantime is history and is dropped on its first read.
      //   attempts, lastAction, lastActionAt
      //            the per-row retry throttle/budget consumed only by dispatched
      //            clicks; a confirmed expand resets attempts for the collapse.
      const tracked = new Map()
      // Sticky manual takeover (click or keyboard activation of the Think row's
      // or step group's own control). It also records choices made while the
      // switch is off.
      let readerOwned = new WeakSet()
      // A flow is ready once its first real rows have passed a settle barrier.
      // An empty loading column stays unready, so its first opened rows wait
      // for the host restore that the opening commit runs.
      let readyFlows = new WeakSet()
      const pending = new Set()
      // flow element (or null for rows outside any data-chat-flow column) ->
      // its one active settle barrier. A barrier protects the host handoff for
      // either a mount/first-open restore or the cooling after an auto click.
      const barriers = new Map()
      // The global click gate is derived from the barriers themselves rather
      // than from a single pointer: a late owned-collapse commit in flow A can
      // add a second click barrier while flow B's post-click barrier is still
      // cooling. Every barrier with `click === true` must release before any
      // flow may dispatch another automatic click.
      let observer = null
      let enabled = false
      let disposed = false
      let scheduled = false
      let autoClicking = false
      let composing = false
      let compositionGeneration = 0
      let listening = false
      let lastTurnRunning = autoDisclosureTurnRunning(root)

      // --- settle barriers ---------------------------------------------------

      /** Remove one barrier and cancel its timer/listener without side effects. */
      function dropBarrier(barrier) {
        if (barrier === null || barrier === undefined) return
        if (barriers.get(barrier.key) === barrier) barriers.delete(barrier.key)
        barrier.release()
      }

      /** Whether any flow currently holds a post-click/commit cooling barrier. */
      function hasClickBarrier() {
        for (const barrier of barriers.values()) if (barrier.click === true) return true
        return false
      }

      /**
       * Arm the single settle barrier for `flow` (null keys the rows that are
       * not inside a conversation column, which only have the fallback timer).
       * Every barrier — mount hold, first-open hold, post-click cooling, or a
       * late owned-collapse commit — waits for the same two things: the flow's
       * own [data-conversation-scroll] scrollport emitting scrollend with
       * target === scroller, or its one-shot fallback timer. Later rows and
       * render commits reuse the active barrier and never restart its timer.
       * The one intentional restart is an empty loading column: its mount hold
       * began before the host restore, so the commit that opens its first real
       * rows replaces that still-waiting barrier with a fresh window.
       *
       * `click` marks the barrier as post-click cooling (or a late collapse
       * commit). Any number of flows may hold such a barrier at once; automatic
       * clicks stay globally gated until all of them release. Mount barriers
       * only gate their own flow's rows.
       */
      function armBarrier(flow, { click = false } = {}) {
        if (disposed || !enabled) return null
        const existing = barriers.get(flow)
        if (existing !== undefined) {
          const openingFirstRows = existing.click !== true && existing.awaitingRows === true
            && flow !== null && autoDisclosureHasRows(flow)
          if (!openingFirstRows) {
            if (click && existing.click !== true) {
              existing.click = true
            }
            return existing
          }
          dropBarrier(existing)
        }
        const scroller = flow === null ? null : autoDisclosureScrollerOf(flow)
        const barrier = {
          key: flow, flow, scroller, click,
          awaitingRows: flow !== null && !autoDisclosureHasRows(flow),
          timer: null, timerPending: false, listening: false, finished: false,
        }
        function stopWatching() {
          if (barrier.timerPending) {
            barrier.timerPending = false
            try { clearTimer(barrier.timer) } catch { /* ignore */ }
          }
          if (barrier.listening) {
            barrier.listening = false
            try { scroller?.removeEventListener?.('scrollend', onScrollEnd) } catch { /* ignore */ }
          }
        }
        function finish() {
          if (barrier.finished) return
          if (barriers.get(flow) !== barrier) { barrier.release(); return }
          barrier.finished = true
          barriers.delete(flow)
          stopWatching()
          if (flow !== null && flow.isConnected !== false && autoDisclosureHasRows(flow)) readyFlows.add(flow)
          if (pending.size > 0) schedule()
        }
        function onScrollEnd(event) {
          try { if (event?.target === scroller) finish() } catch { /* ignore */ }
        }
        barrier.release = () => {
          if (barrier.finished) return
          barrier.finished = true
          stopWatching()
        }
        barriers.set(flow, barrier)
        if (flow !== null && scroller !== null) {
          try {
            if (typeof scroller.addEventListener === 'function') {
              scroller.addEventListener('scrollend', onScrollEnd)
              if (!barrier.finished) barrier.listening = true
              else { try { scroller.removeEventListener?.('scrollend', onScrollEnd) } catch { /* ignore */ } }
            }
          } catch { barrier.listening = false }
        }
        if (!barrier.finished) {
          try {
            const id = setTimer(finish, settleMs)
            if (!barrier.finished) { barrier.timer = id; barrier.timerPending = true }
            else { try { clearTimer(id) } catch { /* ignore */ } }
          } catch { /* rely on the scrollport listener when there is no timer */ }
        }
        if (!barrier.finished && !barrier.timerPending && !barrier.listening) finish()
        return barrier
      }

      // --- host mutation intake ----------------------------------------------

      /** Queue the candidate rows carried by an added node or surrounding row. */
      function queueRows(node) {
        for (const row of autoDisclosureRowsIn(node)) pending.add(row)
        try {
          const host = typeof node?.closest === 'function' ? node.closest(AUTO_DISCLOSURE_ROW_SELECTOR) : null
          if (host !== null && host !== undefined && !autoDisclosureHasToolMarker(host)) pending.add(host)
        } catch { /* malformed node: ignore */ }
      }

      /**
       * React may commit an owned collapse after click() has returned. When its
       * aria-expanded=false mutation is observed, make sure the flow is inside a
       * settle barrier: a still-active post-click barrier is reused without
       * restarting its timer, while a commit that lands after that barrier has
       * already released gets a fresh cooling window from the commit itself.
       */
      function noteOwnedCollapse(row) {
        const entry = tracked.get(row)
        if (entry?.phase !== 'closing') return
        const view = readAutoDisclosureRow(row)
        if (view === null || view.expanded !== false) return
        armBarrier(autoDisclosureOwningFlow(row), { click: true })
      }

      /**
       * Drop tracked/pending rows in a removed subtree immediately. Removing a
       * whole wrapper produces no candidate additions, so waiting for the next
       * flush (which might never be scheduled) would retain the detached DOM
       * through the strong `tracked` Map. Nodes moved elsewhere in the same
       * batch are still connected when the observer runs and keep their entry.
       * A removed column/scroller also releases its barrier (timer + listener).
       */
      function forgetRemoved(node) {
        try {
          if (!node || typeof node !== 'object' || node.isConnected !== false) return
          for (const row of autoDisclosureRowsIn(node)) {
            if (row?.isConnected !== false) continue
            tracked.delete(row)
            pending.delete(row)
          }
          for (const barrier of [...barriers.values()]) {
            if (barrier.flow === null) continue
            if (barrier.flow.isConnected === false
              || (barrier.scroller !== null && barrier.scroller.isConnected === false)) dropBarrier(barrier)
          }
        } catch { /* malformed node: ignore */ }
      }

      function onMutations(records) {
        if (disposed || !enabled) return
        try {
          for (const record of Array.isArray(records) ? records : []) {
            if (record?.type === 'attributes') {
              const host = typeof record.target?.closest === 'function'
                ? record.target.closest(AUTO_DISCLOSURE_ROW_SELECTOR)
                : null
              if (host !== null && host !== undefined && !autoDisclosureHasToolMarker(host)) {
                pending.add(host)
                noteOwnedCollapse(host)
              }
            } else if (record?.type === 'childList') {
              for (const added of record.addedNodes ?? []) {
                const flows = autoDisclosureFlows(added)
                if (flows.length > 0) {
                  for (const flow of flows) armBarrier(flow)
                } else {
                  const owner = autoDisclosureOwningFlow(added)
                  if (owner !== null && !readyFlows.has(owner)) armBarrier(owner)
                }
                queueRows(added)
              }
              for (const removed of record.removedNodes ?? []) forgetRemoved(removed)
              // Removed nodes (e.g. the shimmer decoration leaving a step group
              // header) only name their parent; queue the candidate around it.
              const host = typeof record.target?.closest === 'function'
                ? record.target.closest(AUTO_DISCLOSURE_ROW_SELECTOR)
                : null
              if (host !== null && host !== undefined && !autoDisclosureHasToolMarker(host)) {
                pending.add(host)
                noteOwnedCollapse(host)
              }
            }
          }
          const turnRunning = autoDisclosureTurnRunning(root)
          if (lastTurnRunning && !turnRunning && tracked.size > 0) {
            for (const row of tracked.keys()) pending.add(row)
          }
          lastTurnRunning = turnRunning
        } catch { /* a malformed record must not stop observation */ }
        if (pending.size > 0) schedule()
      }

      // --- serial evaluation -------------------------------------------------

      function schedule() {
        if (disposed || !enabled || scheduled || composing || hasClickBarrier()) return
        scheduled = true
        try {
          defer(() => {
            scheduled = false
            if (disposed || !enabled) { pending.clear(); return }
            if (composing || hasClickBarrier()) return
            flush()
          })
        } catch { scheduled = false }
      }

      /** Whether any queued row belongs to a flow that is not behind a barrier. */
      function hasReadyPending() {
        for (const row of pending) {
          if (row?.isConnected === false) { pending.delete(row); continue }
          if (!barriers.has(autoDisclosureOwningFlow(row))) return true
        }
        return false
      }

      function flush() {
        if (disposed || !enabled) { pending.clear(); return }
        if (composing || hasClickBarrier()) return
        const at = now()
        const rows = [...pending]
        pending.clear()
        for (let index = 0; index < rows.length; index += 1) {
          if (evaluate(rows[index], at) !== true) continue
          // One dispatched click ends this pass immediately. Everything not
          // evaluated yet goes back to the queue; it is reconsidered only after
          // the barrier releases. No other row is clicked from this batch.
          for (let rest = index + 1; rest < rows.length; rest += 1) {
            if (rows[rest]?.isConnected !== false) pending.add(rows[rest])
          }
          break
        }
        for (const row of [...tracked.keys()]) {
          if (row?.isConnected === false) tracked.delete(row)
        }
        if (pending.size > 0 && !hasClickBarrier() && hasReadyPending()) schedule()
      }

      /**
       * Evaluate one candidate. Returns true only when an automatic click was
       * dispatched, which tells flush to stop the rest of the batch.
       */
      function evaluate(row, at) {
        if (disposed || !enabled || !row) return false
        try {
          if (row.isConnected === false) { tracked.delete(row); return false }
          const flow = autoDisclosureOwningFlow(row)
          // A barrier owns this flow's next evaluation; while any click barrier
          // exists, every flow waits for its turn. Rows stay queued, untouched.
          if (hasClickBarrier() || barriers.has(flow) || composing) {
            pending.add(row)
            return false
          }
          // A manual activation hands the row back for the runtime lifetime.
          if (readerOwned.has(row)) { tracked.delete(row); return false }
          const view = readAutoDisclosureRow(row)
          if (view === null) return false
          const { group, state, control, expanded } = view
          const active = AUTO_DISCLOSURE_RUNNING.includes(state)
          const settled = AUTO_DISCLOSURE_SETTLED.includes(state)
          let entry = tracked.get(row)
          const wasTracked = entry !== undefined
          if (entry === undefined) {
            entry = { phase: null, paused: false, attempts: 0, lastAction: null, lastActionAt: -Infinity }
          }
          if (entry.paused === true) {
            entry.paused = false
            // A row that settled while the switch was off is history now.
            if (!active) { tracked.delete(row); return false }
          }
          // Reconcile ownership with the aria-expanded the host has committed.
          if (expanded === true) {
            if (entry.phase === 'opening') { entry.phase = 'owned'; entry.attempts = 0 }
          } else if (entry.phase === 'owned' || entry.phase === 'closing') {
            entry.phase = null
          }
          const action = autoDisclosureAction({
            state, expanded,
            autoExpanded: entry.phase !== null,
            userTouched: false,
            attempts: entry.attempts,
            lastAction: entry.lastAction,
            lastAttemptAt: entry.lastActionAt,
            now: at,
          })
          // Keep ownership while native policy defers or forbids folding:
          // returning before the null-cleanup below preserves a tracked row or
          // group so a later switch back to an immediate-collapse preference
          // can close it. The host may also fold/reset it on its own schedule;
          // the resulting aria=false mutation then releases the entry normally.
          if (action === 'collapse' && !collapseAllowedNow()) return false
          if (action === 'collapse' && autoDisclosureTurnRunning(root)) return false
          if (action === null) {
            // Keep a plugin-owned collapse that is still waiting for the host's
            // asynchronous aria-expanded=false commit while it has retry budget,
            // or while the final (third) collapse attempt is still inside its
            // one-second same-action throttle/confirmation window. A
            // childList/attribute mutation inside the open body can requeue the
            // row during the post-click cooling window; this pass is throttled
            // back to null and must not drop `closing`, or noteOwnedCollapse
            // would miss the late commit (losing its cooling barrier and the
            // remaining attempts). Once the final attempt's throttle window has
            // passed, a lazy re-evaluation releases the exhausted entry instead
            // of pinning it forever; historical, confirmed, unknown and
            // disconnected entries are still released here or at the top.
            const retryBudgetLeft = entry.attempts < AUTO_CLICK_MAX_ATTEMPTS
            const finalAttemptCooling = entry.lastAction === 'collapse'
              && at - entry.lastActionAt < AUTO_CLICK_MIN_INTERVAL_MS
            const awaitingCloseCommit = settled && expanded === true
              && entry.phase === 'closing' && (retryBudgetLeft || finalAttemptCooling)
            if (wasTracked && !active && !awaitingCloseCommit) tracked.delete(row)
            return false
          }
          // Tab-ing into the open body (copy / inspect / links) is the reader
          // using that row: never yank the content away by auto-collapsing it.
          if (action === 'collapse' && autoDisclosureFocusInContent(row, control, doc?.activeElement)) {
            tracked.delete(row)
            return false
          }
          tracked.set(row, entry)
          const before = {
            phase: entry.phase, attempts: entry.attempts,
            lastAction: entry.lastAction, lastActionAt: entry.lastActionAt,
          }
          entry.attempts += 1
          entry.lastAction = action
          entry.lastActionAt = at
          const clicked = autoDisclosureClick(control, doc, (value) => { autoClicking = value === true }, group)
          if (!clicked) {
            // No click was dispatched (disabled/missing/throwing toggle):
            // do not burn an attempt or throttle the next mutation.
            entry.phase = before.phase
            entry.attempts = before.attempts
            entry.lastAction = before.lastAction
            entry.lastActionAt = before.lastActionAt
            if (!wasTracked) tracked.delete(row)
            return false
          }
          // The host may commit aria-expanded synchronously inside click(), or
          // later. Keep the requested ownership until a following mutation
          // confirms it; a collapse stays `closing` until aria=false is seen.
          const after = autoDisclosureExpanded(control)
          if (action === 'expand') {
            if (after === true) { entry.phase = 'owned'; entry.attempts = 0 }
            else entry.phase = 'opening'
          } else if (after === false) {
            entry.phase = null
            tracked.delete(row)
          } else {
            entry.phase = 'closing'
          }
          // Every automatic click — expand or collapse, row or group — starts
          // the flow's cooling barrier and ends this evaluation pass.
          armBarrier(flow, { click: true })
          if (group && action === 'expand') {
            // The inner Think rows are mounted even while the group is collapsed;
            // queue them for the passes after the barrier releases. Tool cards are
            // not candidates, so they can never be queued or clicked here.
            for (const inner of autoDisclosureRowsIn(row, false)) pending.add(inner)
          }
          return true
        } catch { return false }
      }

      // --- IME, manual takeover, lifecycle -----------------------------------

      function onCompositionStart() {
        if (disposed) return
        composing = true
        compositionGeneration += 1
      }

      function onCompositionEnd() {
        if (disposed) return
        composing = false
        const generation = ++compositionGeneration
        // Rows that became actionable while composing are still in `pending`:
        // nothing was clicked and no attempt was counted. Rescan them after the
        // current event dispatch has finished, so the composer's own handlers
        // run before any deferred focus move or click.
        if (pending.size === 0) return
        deferTask(() => {
          if (disposed || !enabled || composing || generation !== compositionGeneration) return
          if (pending.size > 0) schedule()
        })
      }

      function onManual(event) {
        if (disposed || autoClicking) return
        try {
          const row = autoDisclosureManualRow(event?.target)
          if (row === null) return
          readerOwned.add(row)
          tracked.delete(row)
        } catch { /* ignore */ }
      }

      function onKeydown(event) {
        const key = event?.key
        if (key !== 'Enter' && key !== ' ' && key !== 'Spacebar') return
        onManual(event)
      }

      // Passive listeners stay installed for the runtime lifetime: they never
      // click anything, and keep remembering the reader's manual takeovers and
      // an in-flight IME composition while the switch is temporarily off.
      function listen() {
        if (listening || disposed) return
        listening = true
        try {
          doc?.addEventListener?.('click', onManual, false)
          doc?.addEventListener?.('keydown', onKeydown, false)
          doc?.addEventListener?.('compositionstart', onCompositionStart, true)
          doc?.addEventListener?.('compositionend', onCompositionEnd, true)
        } catch { listening = false }
      }

      function unlisten() {
        if (!listening) return
        listening = false
        try {
          doc?.removeEventListener?.('click', onManual, false)
          doc?.removeEventListener?.('keydown', onKeydown, false)
          doc?.removeEventListener?.('compositionstart', onCompositionStart, true)
          doc?.removeEventListener?.('compositionend', onCompositionEnd, true)
        } catch { /* ignore */ }
      }

      function start() {
        if (disposed || enabled) return
        if (typeof Observer !== 'function' || root === null) return
        lastTurnRunning = autoDisclosureTurnRunning(root)
        listen()
        let instance = null
        try {
          instance = new Observer(onMutations)
          instance.observe(root, {
            subtree: true,
            childList: true,
            attributes: true,
            attributeFilter: ['data-state', 'data-expanded', 'aria-expanded', 'data-shimmer', 'data-group-expanded-mode', 'data-chat-running'],
          })
          observer = instance
        } catch {
          try { instance?.disconnect?.() } catch { /* ignore */ }
          observer = null
        }
        if (observer === null) return
        enabled = true
        // Existing views restore their reading position on startup/re-enable too.
        for (const flow of autoDisclosureFlows(root)) armBarrier(flow)
        for (const [row, entry] of [...tracked]) {
          if (row?.isConnected === false) tracked.delete(row)
          else entry.paused = true
        }
        for (const row of autoDisclosureRowsIn(root)) pending.add(row)
        if (pending.size > 0) schedule()
      }

      function stop() {
        enabled = false
        compositionGeneration += 1
        for (const barrier of [...barriers.values()]) dropBarrier(barrier)
        barriers.clear()
        pending.clear()
        try { observer?.disconnect?.() } catch { /* ignore */ }
        observer = null
      }

      function setEnabled(next) {
        if (disposed) return
        if (next === true) start()
        else stop()
      }

      /**
       * Re-evaluate existing candidates after native policy changes. Normal
       * mutations already queue rows; a preference change has no DOM record of
       * its own, so this gives the latest gate a chance to collapse rows that
       * are no longer protected (or leave them open under a new deferral).
       */
      function refresh() {
        if (disposed || !enabled) return
        for (const row of autoDisclosureRowsIn(root)) pending.add(row)
        if (pending.size > 0) schedule()
      }

      function dispose() {
        if (disposed) return
        stop()
        disposed = true
        unlisten()
        scheduled = false
        tracked.clear()
        readerOwned = new WeakSet()
        readyFlows = new WeakSet()
        pending.clear()
      }

      listen()
      if (env.enabled !== undefined ? env.enabled === true : autoDisclosureEnabled) setEnabled(true)
      return { dispose, setEnabled, refresh, get trackedCount() { return tracked.size } }
    }
    /** Start observing for the plugin lifetime; the returned function is the ctx.effect cleanup. */
    function startAutoDisclosure(env = {}) {
      const { configForms = null, ...runtimeEnv } = env ?? {}
      const gate = configForms === null ? null : autoDisclosureNativeGate(configForms)
      if (gate !== null) runtimeEnv.collapseAllowed = gate.collapseAllowed
      const runtime = createAutoDisclosureRuntime(runtimeEnv)
      const unsubscribe = gate === null ? () => {} : gate.subscribe(() => runtime.refresh())
      autoDisclosureWatchers.add(runtime.setEnabled)
      return () => {
        autoDisclosureWatchers.delete(runtime.setEnabled)
        try { unsubscribe() } catch { /* teardown must still dispose the runtime */ }
        runtime.dispose()
      }
    }

    // --- styles ----------------------------------------------------------------
    // Every colour comes from a token the client actually declares (verified
    // against the shipped theme sheets): surfaces `--dsw-alias-bg-layer-*`,
    // text `--dsw-alias-label-primary`, inputs `--dsw-specific-input-major`.
    // The earlier names (`bg-elevated`, `text-primary`, `bg-sunken`) exist
    // nowhere, so their dark/light literals froze the dialog in dark mode
    // while the rest of the client followed the system theme.

    const backdrop = {
      position: 'fixed', inset: 0, zIndex: 2400,
      background: 'var(--dsw-alias-bg-mask-1, rgba(0,0,0,.32))', display: 'flex',
      alignItems: 'center', justifyContent: 'center', padding: 24,
    }
    const panel = {
      width: 'min(560px, 100%)', maxHeight: '80vh', overflow: 'auto',
      background: 'var(--dsw-alias-bg-layer-2, Canvas)', color: 'var(--dsw-alias-label-primary, CanvasText)',
      border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.35))',
      borderRadius: 'var(--dsw-radius-lg, 12px)', padding: 20, fontSize: 13, lineHeight: 1.7,
      boxShadow: 'var(--dsw-elevation-panel, 0 18px 48px rgba(0,0,0,.28))',
    }
    const danger = 'var(--dsw-alias-state-error-primary, #e5484d)'
    // Danger is reserved for destructive actions; running is its own (business)
    // state, residue is warning, archived/resident are muted. The armed wash uses
    // the host's danger-hover surface token so custom themes keep matching.
    const dangerWash = 'var(--dsw-alias-interactive-bg-hover-danger, rgba(229,72,77,.06))'
    const hoverNeutral = 'var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.08))'
    const runningColor = 'var(--dsw-alias-state-business-primary, #4176e6)'
    const warnText = 'var(--dsw-alias-state-warn-label, #b26b00)'
    const warnDot = 'var(--dsw-alias-state-warn-primary, #f59e0b)'
    const mutedStatus = 'var(--dsw-alias-label-tertiary, #81858c)'
    const muted = { color: 'var(--dsw-alias-label-secondary, currentColor)', opacity: .8, fontSize: 12 }
    // Shipped theme values, read from dsh-client-ui-theme:
    //   border-l1 #0000000a (4% black) · l2 #0000001a (10%) · l3 #0000001f (12%)
    //   dark: l1 #ffffff0f · l2 #ffffff1f · l3 #ffffff29
    // The workspace card deliberately uses l3 for its outline and l2 for the
    // inner rules — the earlier l1 outline was a 4% line that visually vanished.
    const cardBorder = 'var(--dsw-alias-border-l3, rgba(128,128,128,.45))'
    const ruleBorder = 'var(--dsw-alias-border-l2, rgba(128,128,128,.32))'
    const btn = {
      padding: '4px 12px', borderRadius: 'var(--dsw-radius-md, 6px)', fontSize: 12, cursor: 'pointer',
      border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.4))',
      background: 'transparent', color: 'inherit', boxSizing: 'border-box',
    }
    /** The disabled twin of any control style: same metrics, dimmed, inert. */
    const disabledStyle = (style) => ({ ...style, opacity: .4, cursor: 'default' })
    const btnDanger = { ...btn, border: `1px solid ${danger}`, color: danger }
    const btnDisabled = disabledStyle(btnDanger)
    // Fixed width/height keeps the same-position two-click delete from shifting
    // the row or the workspace header when the label changes.
    const rowAction = {
      ...btn, padding: '5px 8px', minHeight: 28, lineHeight: '16px', fontSize: 11,
      display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
      whiteSpace: 'nowrap', flexShrink: 0,
    }
    const rowCopy = { ...rowAction, width: 72, padding: '5px 6px', gap: 4 }
    const rowRedact = { ...rowAction, width: 56 }
    const rowDelete = {
      ...btnDanger, width: 72, minHeight: 28, padding: '5px 0', lineHeight: '16px',
      fontSize: 11, textAlign: 'center', flexShrink: 0, whiteSpace: 'nowrap',
    }
    const rowDeleteArmed = { ...rowDelete, background: danger, color: 'var(--dsw-alias-label-primary-foreground, #fff)' }
    const rowDeleteDisabled = disabledStyle(rowDelete)
    const wsDelete = { ...rowDelete, width: 96 }
    const wsDeleteArmed = { ...wsDelete, background: danger, color: 'var(--dsw-alias-label-primary-foreground, #fff)' }
    const wsDeleteDisabled = disabledStyle(wsDelete)
    const actionDivider = {
      width: 1, alignSelf: 'stretch', background: ruleBorder, margin: '2px 0', flexShrink: 0,
    }
    // The archived batch strip above the list: a fixed two-line text block and
    // an auto-width danger button whose growth eats the ellipsized text instead
    // of the toolbar. Armed recolours the whole strip.
    const batchBar = {
      display: 'flex', alignItems: 'center', gap: 12,
      padding: '8px 12px', marginBottom: 12,
      border: `1px solid ${cardBorder}`, borderRadius: 'var(--dsw-radius-md, 8px)',
      background: 'transparent',
    }
    const batchBarArmed = { ...batchBar, borderColor: danger, background: dangerWash }
    const batchText = { flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2 }
    const batchHeadline = {
      fontSize: 12, fontWeight: 600, lineHeight: '17px',
      overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
    }
    const batchHint = {
      ...muted, lineHeight: '16px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
    }
    const batchDelete = { ...rowDelete, width: 'auto', minWidth: 96, padding: '5px 12px' }
    const batchDeleteArmed = { ...batchDelete, background: danger, color: 'var(--dsw-alias-label-primary-foreground, #fff)' }
    const batchDeleteDisabled = disabledStyle(batchDelete)

    /** A 5px status dot + label; colour carries the state, no pill border. */
    function statusBadge(key, text, dotColor, textColor) {
      return createElement('span', {
        key,
        style: { display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11, color: textColor, whiteSpace: 'nowrap', flexShrink: 0 },
      },
        createElement('span', { style: { width: 5, height: 5, borderRadius: '50%', background: dotColor, flexShrink: 0 } }),
        text,
      )
    }

    const COPY_ICON = createElement('svg', {
      width: 12, height: 12, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true',
    }, createElement('path', {
      d: 'M5.5 5.5V3.5A1.5 1.5 0 0 1 7 2h5A1.5 1.5 0 0 1 13.5 3.5v5A1.5 1.5 0 0 1 12 10h-2M2.5 6.5A1.5 1.5 0 0 1 4 5h5A1.5 1.5 0 0 1 10.5 6.5v5A1.5 1.5 0 0 1 9 13H4A1.5 1.5 0 0 1 2.5 11.5v-5Z',
      stroke: 'currentColor', strokeWidth: 1.2, strokeLinecap: 'round', strokeLinejoin: 'round',
    }))

    const CHECK_ICON = createElement('svg', {
      width: 12, height: 12, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true',
    }, createElement('path', {
      d: 'm3 8.5 3.2 3.2L13 5',
      stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round', strokeLinejoin: 'round',
    }))

    // --- shared dialog plumbing --------------------------------------------------

    /** Lock facts for one dialog target, carried by the opening row. */
    function dialogFacts(target) {
      const sessionId = typeof target?.sessionId === 'string' ? target.sessionId : null
      const title = typeof target?.title === 'string' && target.title !== '' ? target.title : null
      const running = target?.running === true
      const open = target?.open === true
      return { sessionId, title, running, open }
    }

    /** The lock hint for a dialog verb ('删除' / '脱敏'); null when runnable. */
    function lockHint(verb, facts) {
      if (facts.sessionId === null) return copy().lockNoSession
      if (facts.running) return copy().lockRunning(verb)
      return null
    }

    /**
     * Open-event subscription, Escape/backdrop dismissal and the shared lock
     * facts for one dialog. `resetOnOpen` restores the dialog's own fields.
     * The only client lock is a live run — the host's 409 responses (running
     * included) stay the authoritative second line for every other case.
     */
    function useDialogShell(eventName, verb, resetOnOpen) {
      const [target, setTarget] = useState(null)
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState(null)
      const [done, setDone] = useState(null)
      const resetRef = useRef(resetOnOpen)
      resetRef.current = resetOnOpen

      useEffect(() => {
        const onOpen = (event) => {
          setTarget(event?.detail ?? {})
          setBusy(false)
          setError(null)
          setDone(null)
          if (resetRef.current) resetRef.current()
        }
        window.addEventListener(eventName, onOpen)
        return () => window.removeEventListener(eventName, onOpen)
      }, [eventName])

      const close = useCallback(() => {
        if (busy) return
        setTarget(null)
      }, [busy])

      useEffect(() => {
        if (target === null) return undefined
        const onKey = (event) => {
          if (event.key === 'Escape') close()
        }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
      }, [target, close])

      const facts = target === null ? null : dialogFacts(target)
      const hint = facts === null ? null : lockHint(verb, facts)
      const locked = facts === null || facts.running
      return { target, setTarget, busy, setBusy, error, setError, done, setDone, close, facts, hint, locked }
    }

    /** Tab stops inside the dialog, in DOM order, skipping disabled/hidden ones. */
    function focusableIn(root) {
      if (!root || typeof root.querySelectorAll !== 'function') return []
      return [...root.querySelectorAll('textarea, input, button, select, a[href], [tabindex]:not([tabindex="-1"])')]
        .filter((element) => !element.disabled && element.offsetParent !== null)
    }

    function DialogShell(props) {
      const panelRef = useRef(null)
      // Keep keyboard focus inside the modal: focus the first control on open,
      // pull focus back after the view switches (form → completion) and give it
      // back to the opener on close. Tab cycles inside the panel.
      useEffect(() => {
        const opener = document.activeElement
        return () => {
          if (opener && typeof opener.focus === 'function' && opener.isConnected) opener.focus()
        }
      }, [])
      useEffect(() => {
        const root = panelRef.current
        if (!root || (typeof root.contains === 'function' && root.contains(document.activeElement))) return
        const first = focusableIn(root)[0]
        if (first && typeof first.focus === 'function') first.focus()
      })
      useEffect(() => {
        const onKey = (event) => {
          if (event.key !== 'Tab') return
          const root = panelRef.current
          const focusable = focusableIn(root)
          if (focusable.length === 0) return
          if (!root.contains(document.activeElement)) {
            event.preventDefault()
            focusable[0].focus()
            return
          }
          const first = focusable[0]
          const last = focusable[focusable.length - 1]
          if (event.shiftKey && document.activeElement === first) {
            event.preventDefault()
            last.focus()
          } else if (!event.shiftKey && document.activeElement === last) {
            event.preventDefault()
            first.focus()
          }
        }
        document.addEventListener('keydown', onKey, true)
        return () => document.removeEventListener('keydown', onKey, true)
      }, [])
      const dialog = createElement('div', {
        style: backdrop,
        onMouseDown: (event) => { if (event.target === event.currentTarget) props.onClose() },
      }, createElement('div', {
        style: panel,
        role: 'dialog',
        'aria-modal': 'true',
        'aria-labelledby': 'dsh-session-purge-dialog-title',
        ref: panelRef,
      },
        createElement('div', {
          id: 'dsh-session-purge-dialog-title',
          style: { fontSize: 15, fontWeight: 600, marginBottom: 10 },
        }, props.title),
        props.children,
      ))
      // Portal to <body>. The overlay slot sits deep inside the conversation
      // tree, and an ancestor stacking context there can paint below the
      // settings page, which put the dialog behind it. As a direct child of
      // body its z-index competes only at the root, above the app's own
      // overlay layer (<= 1100).
      return createPortal ? createPortal(dialog, document.body) : dialog
    }

    // --- redact dialog -----------------------------------------------------------

    /**
     * One line per processed log file in the redact completion view: failures
     * say so, frameless (corrupt/empty) files carry the host's note, changed
     * files list the masks with their hit counts.
     */
    function redactFileLine(file) {
      const name = (file?.file ?? '').split(/[\\/]/).pop()
      const d = copy()
      const detail = Object.entries(file?.replacements ?? {}).map(([mask, hits]) => `${mask} × ${hits}`).join(d.listSeparator) || d.redactNoMatch
      const error = typeof file?.error === 'string'
        ? (currentLocale === 'en' && typeof file?.errorEn === 'string' && file.errorEn !== '' ? file.errorEn : file.error)
        : null
      const note = typeof file?.note === 'string' && file.note !== ''
        ? (currentLocale === 'en' && typeof file?.noteEn === 'string' && file.noteEn !== '' ? file.noteEn : file.note)
        : null
      return d.redactFile({
        name,
        error,
        frames: file?.frames ?? 0,
        detail,
        note,
        changed: file?.changed === true,
      })
    }

    /** One secret per line; prefixes keep their head and mask the rest. */
    function RedactDialog() {
      useLocaleTick()
      const [secrets, setSecrets] = useState('')
      const [prefixes, setPrefixes] = useState('')
      // A cancelled or timed-out wait does not prove the host stopped, so the
      // dialog locks further submits until it is reopened (the user can then
      // check the refreshed list first).
      const [abandoned, setAbandoned] = useState(false)
      const requestRef = useRef(null)
      const shell = useDialogShell(REDACT_EVENT, '脱敏', () => {
        setSecrets('')
        setPrefixes('')
        setAbandoned(false)
        requestRef.current = null
      })
      if (shell.target === null) return null
      const { facts, hint, locked } = shell
      const sessionId = facts.sessionId
      // The confirm gate replaces the old acknowledgement checkbox: there must
      // be something to mask, and the host still validates every value.
      const hasInput = secrets.trim() !== '' || prefixes.trim() !== ''

      const inputStyle = {
        width: '100%', boxSizing: 'border-box', marginTop: 4, marginBottom: 8,
        padding: '6px 8px', borderRadius: 'var(--dsw-radius-md, 6px)', fontSize: 12, fontFamily: 'inherit',
        background: 'var(--dsw-specific-input-major, rgba(128,128,128,.10))',
        border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.4))', color: 'inherit',
      }

      const confirm = async () => {
        if (sessionId === null || shell.busy || abandoned) return
        const secretList = secrets.split('\n').map((line) => line.trim()).filter(Boolean)
        const prefixList = prefixes.split('\n').map((line) => line.trim()).filter(Boolean)
        const controller = new AbortController()
        requestRef.current = controller
        shell.setBusy(true)
        shell.setError(null)
        const result = await postJson(REDACT_URL, { sessionId, secrets: secretList, prefixes: prefixList }, REDACT_TIMEOUT_MS, controller.signal)
        requestRef.current = null
        if (result.ok) shell.setDone(result.payload)
        else {
          shell.setError(result.error)
          if (result.cancelled === true || result.timedOut === true) setAbandoned(true)
        }
        shell.setBusy(false)
      }

      const done = shell.done
      const residuals = done !== null && Array.isArray(done.files)
        ? done.files.filter((file) => typeof file?.backupResidual === 'string' && file.backupResidual !== '')
        : []

      return createElement(DialogShell, {
        title: '会话日志脱敏',
        onClose: shell.close,
        children: done !== null
          ? createElement('div', null,
              createElement('div', { style: { marginBottom: 10 } },
                copy().redactDone({
                  changed: done.changedFiles ?? 0,
                  total: done.totalReplacements ?? 0,
                  failed: done.failures ?? 0,
                })),
              residuals.length > 0
                ? createElement('div', { style: { marginBottom: 10, color: danger, whiteSpace: 'pre-wrap' }, role: 'alert' },
                    copy().redactResiduals(residuals.length),
                    residuals.map((file) => createElement('div', {
                      key: file.backupResidual, style: { wordBreak: 'break-all' },
                    }, copy().redactResidualLine(
                      file.backupResidual,
                      typeof file.backupError === 'string' && file.backupError !== '' ? file.backupError : null,
                    ))))
                : null,
              createElement('div', { style: muted },
                copy().redactSession(facts.title ?? sessionId),
                Array.isArray(done.files) ? done.files.map((file, index) => createElement('div', {
                  key: index, style: { marginTop: 6, wordBreak: 'break-all' },
                }, redactFileLine(file))) : null,
              ),
              createElement('div', { style: { display: 'flex', justifyContent: 'flex-end', marginTop: 16 } },
                createElement('button', { type: 'button', style: btn, onClick: () => shell.setTarget(null) }, '关闭')),
            )
          : createElement('div', null,
              createElement('div', { style: { marginBottom: 6 } },
                createElement('span', { style: { fontWeight: 600 } }, facts.title ?? '（未命名会话）')),
              createElement('div', { style: muted }, sessionId !== null ? copy().redactId(sessionId) : copy().redactIdMissing),
              createElement('div', { style: { marginTop: 10 } },
                '敏感值（每行一个，完整值将被替换为掩码）：'),
              createElement('textarea', {
                style: { ...inputStyle, minHeight: 64 }, value: secrets, disabled: shell.busy,
                'aria-label': '敏感值（每行一个）',
                onChange: (event) => setSecrets(event.target.value),
                placeholder: '例如从凭据文件复制的完整密钥（不会在结果中回显）',
              }),
              createElement('div', null, '前缀（可选，每行一个：保留前缀、清除其后的连续字母数字）：'),
              createElement('textarea', {
                style: { ...inputStyle, minHeight: 48 }, value: prefixes, disabled: shell.busy,
                'aria-label': '前缀（每行一个）',
                onChange: (event) => setPrefixes(event.target.value),
                placeholder: '例如已公开的密钥前 8–10 位',
              }),
              createElement('div', { style: { marginTop: 8, color: danger } },
                '将原地把磁盘日志中的匹配值替换为掩码（保留对话历史，帧结构不变，写回前备份、校验失败自动回滚）。此操作不可逆；若为密钥泄露，脱敏不能替代轮换。'),
              createElement('div', { style: { marginTop: 6, ...muted } },
                '掩码保留值的前 4 位与长度，便于核对替换的是哪个值——因此 6–8 位的短值会泄露大半；短值建议改用「前缀」方式，或考虑全部轮换。'),
              hint !== null ? createElement('div', { style: { marginTop: 8, ...muted } }, hint) : null,
              // The host only refuses a live run; a resident session (opened in
              // the UI) may still render its stale pre-redaction content. Warn
              // without blocking: the log rewrite itself is safe.
              facts.open && !facts.running
                ? createElement('div', { style: { marginTop: 8, color: warnText, lineHeight: 1.6 } },
                    '该会话当前在界面中打开（驻留）。脱敏只改磁盘日志，界面可能仍显示脱敏前的内容；建议先切换到其它会话再执行。')
                : null,
              abandoned
                ? createElement('div', { style: { marginTop: 10, color: warnText, whiteSpace: 'pre-wrap' }, role: 'alert' },
                    '已放弃等待：宿主可能仍在后台执行该操作。请先关闭对话框并刷新列表确认结果，再重新打开脱敏。')
                : null,
              shell.error !== null
                ? createElement('div', { style: { marginTop: 10, color: danger, whiteSpace: 'pre-wrap' }, role: 'alert' }, shell.error)
                : null,
              createElement('div', { style: { display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 16 } },
                createElement('button', {
                  type: 'button',
                  style: btn,
                  title: shell.busy ? '停止等待；宿主可能仍在后台执行该操作' : '关闭对话框',
                  onClick: () => {
                    if (shell.busy) {
                      requestRef.current?.abort()
                      return
                    }
                    shell.close()
                  },
                }, shell.busy ? '取消等待' : '取消'),
                createElement('button', {
                  type: 'button',
                  style: locked || !hasInput || shell.busy || abandoned ? btnDisabled : btnDanger,
                  disabled: locked || !hasInput || shell.busy || abandoned,
                  title: hasInput ? '' : '请先填写至少一个敏感值或前缀',
                  onClick: confirm,
                }, shell.busy ? '脱敏中…' : '执行脱敏')),
            ),
      })
    }

    // --- settings panel --------------------------------------------------------

    /**
     * A subagent row is normally hidden because the parent's cascade removes it.
     * When the parent is not in the listed dataset (a truncated cascade, or
     * residue from an older delete) that cascade can never reach it, so the row
     * is surfaced as an orphan that can be deleted on its own.
     */
    function isOrphanSubagent(row, knownIds) {
      if (row?.origin !== 'subagent') return false
      return typeof row?.parentSession !== 'string' || !knownIds.has(row.parentSession)
    }

    /**
     * The armed state of a row whose session is still open in the interface:
     * the host does not refuse it (there is no window guard), so the panel says
     * what will happen instead — the log disappears, the open view may keep
     * showing it until a refresh or restart.
     */
    function armedResidentNote(row, armed) {
      if (!armed || row?.open !== true) return null
      return '该会话正在界面中打开；删除后界面可能在刷新或重启客户端前继续显示它'
    }

    /**
     * The panel's dataset: every non-subagent session plus the orphan subagents
     * whose parent is absent. Parented subagents are left out because their
     * parent's cascade already owns them. Search and the cache-only switch are
     * view filters applied after this, so the archived batch scope (which uses
     * this dataset) can never be silently reduced by the current view.
     */
    function listableRows(allRows) {
      const list = Array.isArray(allRows) ? allRows : []
      const knownIds = new Set(list.map((row) => row?.id))
      return list.filter((row) => row?.origin !== 'subagent' || isOrphanSubagent(row, knownIds))
    }

    /**
     * Running state for a workspace delete. The button deletes the WHOLE
     * workspace on the host, so it must consider every session the host knows
     * for it — not only the rows the current search or the cache-only filter
     * shows. `hidden` marks a running member the view does not display.
     */
    function workspaceRunningState(visibleRows, allRows, workspaceId) {
      const members = (Array.isArray(allRows) ? allRows : [])
        .filter((row) => (row?.workspaceId ?? '') === workspaceId)
      const running = members.some((row) => row?.running === true)
      const visibleRunning = (Array.isArray(visibleRows) ? visibleRows : []).some((row) => row?.running === true)
      return { running, hidden: running && !visibleRunning }
    }

    function PurgePanel() {
      useLocaleTick()
      const [state, setState] = useState({ loading: true, rows: [], error: null })
      const [confirmId, setConfirmId] = useState(null)
      const [busyId, setBusyId] = useState(null)
      const [confirmWsId, setConfirmWsId] = useState(null)
      const [busyWs, setBusyWs] = useState(null)
      // The archived batch arms with a SNAPSHOT of its scope (ids + skipped):
      // the count and bytes the preview showed are exactly what the second
      // click executes, even if a list refresh lands in between. The host
      // still validates every id. `busyArchived` carries the progress.
      const [confirmArchived, setConfirmArchived] = useState(null)
      const [busyArchived, setBusyArchived] = useState(null)
      const stopArchivedRef = useRef(false)
      // Focus lands here after a destructive action removes the control that
      // had it (the row, the group header or the batch button); without it the
      // caret drops to <body> and keyboard users lose their place.
      const purgePanelRef = useRef(null)
      // Expanded workspace ids — groups always start collapsed (no auto-expand);
      // the set only remembers explicit opens for the lifetime of this mount.
      // A search still opens every group so matches are never hidden.
      const [expanded, setExpanded] = useState(() => new Set())
      // The conversation-display switch lives at the bottom of this panel (not a
      // separate settings section); setAutoDisclosureEnabled pushes changes to
      // the running DOM observer immediately.
      const [disclosureEnabled, setDisclosureEnabled] = useState(() => autoDisclosureEnabled)
      const [copied, setCopied] = useState(false)
      const [copiedId, setCopiedId] = useState(null)
      const [notice, setNotice] = useState(null)
      const [showAll, setShowAll] = useState(true)
      const [query, setQuery] = useState('')
      // Only the newest list request may commit its result: the delete flow
      // refreshes on its own, and a slower earlier request (manual refresh,
      // initial load) must not overwrite the post-delete truth.
      const loadSeq = useRef(0)

      const load = useCallback(async () => {
        const seq = ++loadSeq.current
        setState((prev) => ({ ...prev, loading: true, error: null }))
        try {
          const response = await fetch(LIST_URL, { headers: { Accept: 'application/json' } })
          const payload = await response.json().catch(() => null)
          if (seq !== loadSeq.current) return
          if (payload && payload.ok) {
            setState({ loading: false, rows: payload.sessions ?? [], error: null })
            const housekeeping = payload.housekeeping
            if (housekeeping && housekeeping.removed > 0) {
              setNotice(copy().reaped(housekeeping.removed))
            } else if (housekeeping && housekeeping.remaining > 0) {
              setNotice(copy().pending(housekeeping.remaining))
            }
          } else {
            setState({ loading: false, rows: [], error: hostMessage(payload, response.status) })
          }
        } catch (err) {
          if (seq !== loadSeq.current) return
          setState({ loading: false, rows: [], error: String(err?.message ?? err) })
        }
      }, [])

      useEffect(() => { load() }, [load])

      const q = query.trim().toLowerCase()
      const searching = q !== ''

      const titleOfRow = (row) => (typeof row?.title === 'string' && row.title !== '' ? row.title : null)

      // Two scopes: `listable` is the panel's dataset and feeds the archived
      // batch (so search and the cache-only switch cannot shrink it), while
      // `rows`/`matched` are the current view and only draw the list.
      const knownIds = new Set(state.rows.map((row) => row.id))
      const listable = listableRows(state.rows)
      const rows = listable.filter((row) => (showAll ? true : !row.exists))
      const matched = q === ''
        ? rows
        : rows.filter((row) => [titleOfRow(row), row.id, row.cwd, row.workspace]
            .some((value) => typeof value === 'string' && value.toLowerCase().includes(q)))

      // One destructive request at a time: the row buttons and the keyboard
      // confirm both read this, so a second Enter cannot start a parallel
      // delete while the first is still in flight. The archived batch holds
      // it for its whole run.
      const anyBusy = busyId !== null || busyWs !== null || busyArchived !== null

      // Exactly one confirm can be armed — a session row, a workspace, or the
      // archived batch — so every "cancel" path clears all three.
      const disarmAll = () => {
        setConfirmId(null)
        setConfirmWsId(null)
        setConfirmArchived(null)
      }

      const remove = async (id) => {
        if (anyBusy) return
        setBusyId(id)
        setState((prev) => ({ ...prev, error: null }))
        const result = await postJson(DELETE_URL, { sessionId: id }, DELETE_TIMEOUT_MS)
        if (result.ok) {
          setNotice(deleteSummary(id, result.payload))
          setConfirmId(null)
          await load()
          purgePanelRef.current?.focus?.()
        } else {
          // A failed delete disarms: the toast/error explains the failure and a
          // retry needs the deliberate two-click gesture again.
          setNotice(null)
          disarmAll()
          setState((prev) => ({ ...prev, error: result.error }))
        }
        setBusyId(null)
      }

      const removeWorkspace = async (workspaceId) => {
        if (anyBusy) return
        setBusyWs(workspaceId)
        setState((prev) => ({ ...prev, error: null }))
        const result = await postJson(DELETE_WORKSPACE_URL, { workspaceId }, WORKSPACE_TIMEOUT_MS)
        if (result.ok) {
          setNotice(deleteWorkspaceSummary(result.payload))
          setConfirmWsId(null)
          await load()
          purgePanelRef.current?.focus?.()
        } else {
          setNotice(null)
          disarmAll()
          setState((prev) => ({ ...prev, error: result.error }))
        }
        setBusyWs(null)
      }

      /**
       * Delete every archived session in the armed snapshot, one request per
       * id through the same route the row button uses (tombstones, cascade,
       * temp sweep and the resident flush all come with it; no new route, so
       * no client restart either). Clicking the button while it runs asks the
       * loop to stop after the current request; the result is one toast. A
       * total failure (nothing deleted, not stopped) goes to the inline
       * error like a failed single delete, so the reason is not lost in a
       * toast that auto-dismisses.
       */
      const removeArchived = async (snapshot) => {
        if (anyBusy) return
        const ids = Array.isArray(snapshot?.ids) ? snapshot.ids : []
        const skipped = Array.isArray(snapshot?.skipped) ? snapshot.skipped : []
        // Execution ends the armed state: the snapshot above is what runs, and
        // a button that still looked "confirm" while deleting would read wrong.
        setConfirmArchived(null)
        setBusyArchived({ done: 0, total: ids.length, stopping: false })
        setState((prev) => ({ ...prev, error: null }))
        stopArchivedRef.current = false
        let outcome
        try {
          outcome = await runArchivedPurge(ids, {
            post: (id) => postJson(DELETE_URL, { sessionId: id }, DELETE_TIMEOUT_MS),
            onProgress: (done, total) => setBusyArchived({ done, total, stopping: stopArchivedRef.current }),
            shouldStop: () => stopArchivedRef.current,
            skipped,
          })
        } catch (error) {
          // postJson normalizes its own failures; this only catches a defect.
          // Without it a throw would leave `busyArchived` set and lock every
          // delete control for the rest of the mount.
          setBusyArchived(null)
          setState((prev) => ({ ...prev, error: copy().archivedError(String(error?.message ?? error)) }))
          return
        }
        // The strip stays busy through the automatic refresh: in the window
        // between "batch finished" and "list reloaded" its scope is stale, and
        // arming that snapshot would only produce a batch of "already gone"
        // results. A total failure (nothing deleted, not stopped) goes to the
        // inline error, but only AFTER the refresh — `load` clears `error` at
        // its start and on success, so writing it first would erase it unseen.
        const nothingDeleted = outcome.deleted.length === 0 && outcome.gone.length === 0 && outcome.failed.length > 0 && !outcome.stopped
        if (nothingDeleted) setNotice(null)
        else setNotice(deleteArchivedSummary(outcome))
        await load()
        purgePanelRef.current?.focus?.()
        setBusyArchived(null)
        if (nothingDeleted) setState((prev) => ({ ...prev, error: deleteArchivedSummary(outcome) }))
      }

      const toggleGroup = (id) => {
        disarmAll()
        setExpanded((prev) => {
          const next = new Set(prev)
          if (next.has(id)) next.delete(id)
          else next.add(id)
          return next
        })
      }

      // Clipboard feedback is transient; both timers are cleared on unmount so a
      // late callback cannot set state after the panel is gone.
      const copiedTimerRef = useRef(null)
      const copiedCommandTimerRef = useRef(null)
      useEffect(() => () => {
        clearTimeout(copiedTimerRef.current)
        clearTimeout(copiedCommandTimerRef.current)
      }, [])

      const copyId = async (id) => {
        try {
          await navigator.clipboard.writeText(id)
          setCopiedId(id)
          clearTimeout(copiedTimerRef.current)
          copiedTimerRef.current = setTimeout(() => setCopiedId((current) => (current === id ? null : current)), 1500)
        } catch {
          setNotice(copy().copyFailed(id))
        }
      }

      const copyResetCommand = async () => {
        try {
          await navigator.clipboard.writeText(RESET_UI_COMMAND)
          setCopied(true)
          clearTimeout(copiedCommandTimerRef.current)
          copiedCommandTimerRef.current = setTimeout(() => setCopied(false), 1500)
        } catch { /* clipboard unavailable: the command text is selectable anyway */ }
      }

      // The armed row disarms itself after a while, so a stale "确认删除" can
      // never be hit by a later stray click. The armed button itself is the
      // same fixed-position control (second click confirms); Enter on an
      // interactive control is left to that control, and Escape cancels.
      // Exactly one confirm can be armed — a session row, a workspace, or
      // the archived batch — so one keydown listener decides.
      useEffect(() => {
        if (confirmId === null && confirmWsId === null && confirmArchived === null) return undefined
        const timer = setTimeout(disarmAll, 10000)
        const onKey = (event) => {
          if (busyId !== null || busyWs !== null || busyArchived !== null) return
          if (event.key === 'Escape') { disarmAll(); return }
          if (event.key !== 'Enter' || event.defaultPrevented) return
          const tag = String(event.target?.tagName ?? '').toUpperCase()
          if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'BUTTON' || tag === 'SELECT' || tag === 'A') return
          if (confirmId !== null) remove(confirmId)
          else if (confirmWsId !== null) removeWorkspace(confirmWsId)
          else if (confirmArchived !== null) removeArchived(confirmArchived)
        }
        window.addEventListener('keydown', onKey)
        return () => { clearTimeout(timer); window.removeEventListener('keydown', onKey) }
      }, [confirmId, confirmWsId, confirmArchived, busyId, busyWs, busyArchived])

      // Any pointer press outside the armed delete control cancels the
      // two-click confirm. Capture runs before the pressed control's own
      // handler, so pressing another delete button first reverts the previous
      // row and then arms the new one; pressing blank space or another control
      // only reverts. The armed button is excluded so its second click still
      // confirms instead of being disarmed a moment before the click handler.
      useEffect(() => {
        if (confirmId === null && confirmWsId === null && confirmArchived === null) return undefined
        const disarmOutside = (event) => {
          if (isConfirmTarget(event.target)) return
          disarmAll()
        }
        document.addEventListener('pointerdown', disarmOutside, true)
        return () => document.removeEventListener('pointerdown', disarmOutside, true)
      }, [confirmId, confirmWsId, confirmArchived])

      // A fixed toast is transient: Escape closes it, and it retires on its
      // own so it cannot cover the list indefinitely.
      useEffect(() => {
        if (notice === null) return undefined
        const timer = setTimeout(() => setNotice(null), 15000)
        const onKey = (event) => {
          if (event.key !== 'Escape' || event.defaultPrevented) return
          const tag = String(event.target?.tagName ?? '').toUpperCase()
          if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return
          setNotice(null)
        }
        window.addEventListener('keydown', onKey)
        return () => { clearTimeout(timer); window.removeEventListener('keydown', onKey) }
      }, [notice])

      // 全部会话 / 仅缓存记账 as one segmented control: the active side gets
      // the tinted background, which reads as a state rather than two buttons.
      const segmented = createElement('div', {
        style: {
          display: 'inline-flex', overflow: 'hidden',
          border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.4))',
          borderRadius: 'var(--dsw-radius-md, 6px)',
        },
      },
        createElement('button', {
          type: 'button',
          'aria-pressed': showAll,
          style: {
            padding: '3px 10px', fontSize: 12, border: 'none', cursor: 'pointer', color: 'inherit',
            background: showAll ? 'var(--dsw-specific-input-major, rgba(128,128,128,.18))' : 'transparent',
          },
          onClick: () => setShowAll(true),
        }, showAll ? '✓ 全部会话' : '全部会话'),
        createElement('button', {
          type: 'button',
          'aria-pressed': !showAll,
          style: {
            padding: '3px 10px', fontSize: 12, border: 'none', borderLeft: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.4))', cursor: 'pointer', color: 'inherit',
            background: !showAll ? 'var(--dsw-specific-input-major, rgba(128,128,128,.18))' : 'transparent',
          },
          onClick: () => setShowAll(false),
        }, !showAll ? '✓ 仅缓存记账' : '仅缓存记账'),
      )

      // The archived batch lives in its own strip above the list, not in the
      // toolbar: it is a destructive action on the panel's whole dataset, not a
      // view control. Scope is `listable` (search and the cache-only switch
      // never shrink it) and a snapshot of it is what gets armed.
      const archived = archivedTargets(listable)
      const archivedArmed = confirmArchived !== null
      const archivedBusy = busyArchived !== null
      const archivedView = archivedBatchView({
        scope: archived,
        armed: confirmArchived,
        busy: busyArchived,
        otherBusy: busyId !== null || busyWs !== null,
      })
      const archivedButton = createElement('button', {
        type: 'button',
        style: archivedView.disabled ? batchDeleteDisabled : (archivedArmed ? batchDeleteArmed : batchDelete),
        disabled: archivedView.disabled,
        'data-session-purge-confirm': archivedArmed ? '1' : undefined,
        title: archivedView.title,
        onMouseEnter: (event) => {
          if (archivedView.disabled) return
          event.currentTarget.style.background = archivedArmed ? danger : dangerWash
        },
        onMouseLeave: (event) => {
          event.currentTarget.style.background = archivedArmed ? danger : 'transparent'
        },
        onClick: () => {
          // The loop polls the flag before its NEXT request and then exits
          // without another progress tick, so the "stopping" state is set
          // here; otherwise the label would jump from "删除中 i/n" straight
          // to the result.
          if (archivedBusy) {
            stopArchivedRef.current = true
            setBusyArchived((prev) => (prev === null ? prev : { ...prev, stopping: true }))
            return
          }
          if (archivedView.disabled) return
          if (archivedArmed) removeArchived(confirmArchived)
          else {
            // Same as the row delete: keep the previous result while arming.
            setConfirmId(null)
            setConfirmWsId(null)
            setConfirmArchived(archived)
          }
        },
      }, archivedView.label)

      // The strip disappears when nothing is archived (and no batch is running
      // or armed — an armed snapshot stays clickable through a refresh). Its
      // fixed two-line text block keeps the panel from reflowing when the
      // button label lengthens on arming.
      const archivedBar = archivedView.visible
        ? createElement('div', { style: archivedArmed ? batchBarArmed : batchBar },
            createElement('div', {
              // The strip's text is the confirmation surface for a destructive
              // batch: announce arm / busy / warning transitions once each
              // (progress lives on the button label, so this is not chatty).
              role: 'status',
              'aria-live': 'polite',
              'aria-atomic': 'true',
              style: batchText,
            },
              createElement('span', {
                title: archivedView.headline,
                style: archivedArmed ? { ...batchHeadline, color: danger } : batchHeadline,
              }, archivedView.headline),
              createElement('span', {
                title: archivedView.hint,
                style: archivedView.hintWarn ? { ...batchHint, color: warnText, opacity: 1 } : batchHint,
              }, archivedView.hint),
            ),
            archivedButton,
          )
        : null

      // The toolbar holds view controls only; the archived batch and the row /
      // workspace deletes stay out of it, so nothing wraps or shifts when a
      // destructive control changes its label.
      const head = createElement('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 12 } },
        segmented,
        createElement('button', {
          type: 'button',
          style: anyBusy ? disabledStyle(btn) : btn,
          disabled: anyBusy,
          title: anyBusy ? '删除操作进行中，请稍候' : '重新加载会话列表',
          onClick: load,
        }, state.loading ? '刷新中…' : '刷新'),
        createElement('input', {
          type: 'search',
          value: query,
          placeholder: '搜索标题 / id / 目录…',
          'aria-label': '搜索会话',
          onChange: (event) => {
            setQuery(event.target.value)
            disarmAll()
          },
          style: { ...btn, flex: '0 1 220px', minWidth: 140, padding: '3px 8px', cursor: 'text' },
        }),
        createElement('span', { style: muted }, copy().searchCount(matched.length)),
      )

      // A session renders as a flat list item INSIDE its workspace container:
      // hairline separators instead of boxed cards, so the group reads as one
      // unit. `ri === 0` skips the divider under the header's own separator.
      const renderRow = (row, ri) => {
        const locked = row.running || anyBusy
        const busyHint = anyBusy && !row.running && busyId !== row.id ? '另一个删除操作正在进行，请稍候' : null
        const armed = confirmId === row.id
        const badges = []
        if (row.running) badges.push(statusBadge('running', '运行中', runningColor, runningColor))
        if (row.open === true) badges.push(statusBadge('resident', '驻留', mutedStatus, mutedStatus))
        if (row.archived) badges.push(statusBadge('archived', '已归档', mutedStatus, mutedStatus))
        if (!row.exists) badges.push(statusBadge('cache', '仅缓存记账', warnDot, warnText))
        else if (row.headered === false) badges.push(statusBadge('disk', '仅磁盘日志', warnDot, warnText))
        if (isOrphanSubagent(row, knownIds)) badges.push(statusBadge('orphan', '孤儿子代理', warnDot, warnText))
        const title = row.title ?? '（未命名会话）'
        const detail = copy().rowDetail(row.id, typeof row.cwd === 'string' && row.cwd !== '' ? row.cwd : null)
        const meta = [formatBytes(row.sizeBytes), formatTime(row.createdAt)].filter(Boolean).join(' · ')
        const shortId = row.id.length > 12 ? `…${row.id.slice(-10)}` : row.id
        const deleteStyle = locked ? rowDeleteDisabled : (armed ? rowDeleteArmed : rowDelete)
        return createElement('div', {
          key: row.id,
          title: detail,
          style: {
            display: 'flex', alignItems: 'center', gap: 10, padding: '8px 12px 8px 32px',
            borderTop: ri === 0 ? undefined : `1px solid ${ruleBorder}`,
            transition: 'background .12s ease',
            background: armed ? dangerWash : 'transparent',
          },
          onMouseEnter: (event) => { event.currentTarget.style.background = armed ? dangerWash : hoverNeutral },
          onMouseLeave: (event) => { event.currentTarget.style.background = armed ? dangerWash : 'transparent' },
        },
          createElement('div', { style: { flex: 1, minWidth: 0 } },
            createElement('div', { style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', minWidth: 0 } },
              createElement('span', {
                title,
                style: { fontWeight: 600, lineHeight: '18px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0, flex: '0 1 auto' },
              }, title),
              badges.length > 0 ? badges : null,
            ),
            createElement('div', { style: { ...muted, marginTop: 2, lineHeight: '16px', display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 } },
              createElement('span', { style: { whiteSpace: 'nowrap', flexShrink: 0 } }, meta),
              createElement('span', {
                title: row.id,
                style: { fontFamily: 'Consolas, Menlo, monospace', fontSize: 11, opacity: .65, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 },
              }, shortId),
            ),
            armedResidentNote(row, armed) !== null
              ? createElement('div', { style: { color: warnText, marginTop: 2, lineHeight: '16px' } }, armedResidentNote(row, armed))
              : null,
          ),
          createElement('div', { style: { display: 'flex', gap: 6, flexShrink: 0, alignItems: 'center' } },
            createElement('button', {
              type: 'button',
              style: rowCopy,
              title: copiedId === row.id ? '已复制会话 ID' : '复制会话 ID',
              'aria-label': copy().copyAria(titleOfRow(row) ?? row.id),
              onClick: () => copyId(row.id),
              onMouseEnter: (event) => { event.currentTarget.style.background = hoverNeutral },
              onMouseLeave: (event) => { event.currentTarget.style.background = 'transparent' },
            }, copiedId === row.id ? CHECK_ICON : COPY_ICON, copiedId === row.id ? '已复制' : '复制 ID'),
            createElement('button', {
              type: 'button',
              style: locked ? disabledStyle(rowRedact) : rowRedact,
              disabled: locked,
              title: row.running ? '运行中的会话不可操作' : (busyHint ?? '把敏感值掩码写入该会话日志（保留会话）'),
              'aria-label': copy().redactAria(titleOfRow(row) ?? row.id),
              onMouseEnter: (event) => {
                if (locked) return
                event.currentTarget.style.background = hoverNeutral
              },
              onMouseLeave: (event) => { event.currentTarget.style.background = 'transparent' },
              onClick: () => {
                setNotice(null)
                setConfirmId(null)
                window.dispatchEvent(new CustomEvent(REDACT_EVENT, {
                  detail: { sessionId: row.id, title: row.title, running: row.running, open: row.open },
                }))
              },
            }, '脱敏'),
            createElement('span', { key: 'divider', style: actionDivider, 'aria-hidden': true }),
            createElement('button', {
              type: 'button',
              style: deleteStyle,
              disabled: locked,
              'aria-label': copy().deleteAria(titleOfRow(row) ?? row.id),
              'data-session-purge-confirm': armed ? '1' : undefined,
              title: armed
                ? '再次点击确认永久删除（Esc / 10 秒后取消，点击别处撤防）'
                : row.running
                  ? '运行中的会话不可删除'
                  : (busyHint ?? '删除需点击两次：第一次进入确认，第二次执行'),
              onMouseEnter: (event) => {
                if (locked) return
                event.currentTarget.style.background = armed ? danger : dangerWash
              },
              onMouseLeave: (event) => {
                event.currentTarget.style.background = armed ? danger : 'transparent'
              },
              onClick: () => {
                if (armed) remove(row.id)
                else {
                  // Keep the previous result readable while arming; the next
                  // successful delete replaces it and a failed one clears it.
                  // The toast lives outside the flow, so it cannot move the
                  // pane before the second click.
                  setConfirmWsId(null)
                  setConfirmArchived(null)
                  setConfirmId(row.id)
                }
              },
            }, busyId === row.id ? '删除中…' : (armed ? '确认删除' : '删除')),
          ),
        )
      }

      // Group the matched rows by their workspace. Named groups come first
      // (Chinese collation), the ungrouped tail last; rows inside a group keep
      // the global newest-first order.
      const groupList = []
      const groupsById = new Map()
      for (const row of matched) {
        const key = typeof row.workspaceId === 'string' && row.workspaceId !== '' ? row.workspaceId : ''
        let group = groupsById.get(key)
        if (group === undefined) {
          group = { id: key, name: key === '' ? null : (row.workspace ?? key), rows: [] }
          groupsById.set(key, group)
          groupList.push(group)
        }
        group.rows.push(row)
      }
      const collator = new Intl.Collator('zh')
      groupList.sort((a, b) => {
        if (a.id === '') return 1
        if (b.id === '') return -1
        return collator.compare(a.name ?? a.id, b.name ?? b.id)
      })

      // A workspace renders as ONE container card: a single toggle row (the
      // whole left side expands/collapses) and a fixed-position delete control.
      // The delete keeps the same slot across its two clicks: first click arms,
      // second click deletes; Escape / 10 s cancel. No separate cancel button
      // and no layout shift. Ungrouped stays deliberately quieter.
      const renderGroup = (group, isFirst) => {
        const bytes = group.rows.reduce((sum, row) => sum + (Number(row.sizeBytes) || 0), 0)
        // Workspace delete is workspace-scoped on the host: a running member
        // the current view filters out must still block the button (the host
        // would answer 409 after the fact).
        const workspaceRun = group.id === ''
          ? { running: false, hidden: false }
          : workspaceRunningState(group.rows, state.rows, group.id)
        const running = workspaceRun.running
        const residue = group.rows.filter((row) => !row.exists || row.headered === false).length
        const busy = busyWs === group.id
        const otherBusy = busyId !== null || busyArchived !== null || (busyWs !== null && !busy)
        const armed = confirmWsId === group.id
        // A non-empty search forces every group open: matches hidden inside a
        // collapsed group would look like the filter lost them.
        const open = searching || expanded.has(group.id)
        const container = {
          border: `1px solid ${armed ? danger : (group.id === '' ? ruleBorder : cardBorder)}`,
          borderRadius: 'var(--dsw-radius-md, 8px)',
          // Default settings card lists use 8–10px (models 8, plugins 10);
          // 16px made a column of collapsed groups read as separate pages.
          marginTop: isFirst ? 0 : 10,
          overflow: 'hidden',
          background: armed ? dangerWash : 'transparent',
        }
        const headerBox = {
          display: 'flex', alignItems: 'center', gap: 10, padding: '9px 12px',
          borderBottom: open ? `1px solid ${ruleBorder}` : undefined,
        }
        const name = group.id === '' ? '未分组' : (group.name ?? group.id)
        // A non-empty search forces every group open; a collapse control that
        // then ignored clicks would look broken, so it is inert while searching.
        const canToggle = !searching
        const toggleTitle = canToggle
          ? (open ? copy().toggleOpen(name) : copy().toggleClosed(name))
          : '搜索时自动展开全部工作区'
        const nameStyle = group.id === ''
          ? { fontWeight: 600, fontSize: 14, color: 'var(--dsw-alias-label-secondary, inherit)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0, flex: '0 1 auto' }
          : { fontWeight: 700, fontSize: 14, letterSpacing: '.2px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0, flex: '0 1 auto' }
        const toggle = createElement('div', {
          role: 'button',
          tabIndex: canToggle ? 0 : -1,
          'aria-expanded': open,
          'aria-disabled': canToggle ? undefined : true,
          style: { flex: 1, minWidth: 0, cursor: canToggle ? 'pointer' : 'default', display: 'flex', flexDirection: 'column', gap: 3 },
          title: toggleTitle,
          onClick: () => { if (canToggle) toggleGroup(group.id) },
          onKeyDown: (event) => {
            if (!canToggle) return
            if (event.key !== 'Enter' && event.key !== ' ') return
            event.preventDefault()
            toggleGroup(group.id)
          },
        },
          createElement('div', { style: { display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, lineHeight: '20px' } },
            createElement('span', {
              style: { flexShrink: 0, width: 12, textAlign: 'center', color: 'var(--dsw-alias-label-secondary, inherit)' },
            }, open ? '▾' : '▸'),
            createElement('span', { style: nameStyle }, name),
            residue > 0 ? createElement('span', {
              style: { fontSize: 11, color: warnText, whiteSpace: 'nowrap', flexShrink: 0 },
            }, copy().residue(residue)) : null,
          ),
          createElement('div', {
            style: { ...muted, marginLeft: 20, lineHeight: '16px', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' },
          }, copy().groupLine(group.rows.length, formatBytes(bytes)), running
            ? createElement('span', { style: { color: runningColor } }, copy().groupRunning(workspaceRun.hidden))
            : null),
        )
        const deleteButton = group.id !== '' ? createElement('button', {
          type: 'button',
          style: (busy || otherBusy || running)
            ? wsDeleteDisabled
            : (armed ? wsDeleteArmed : wsDelete),
          disabled: busy || otherBusy || running,
          'data-session-purge-confirm': armed ? '1' : undefined,
          title: otherBusy
            ? '另一个删除操作正在进行，请稍候'
            : running
              ? (workspaceRun.hidden
                ? '工作区内有运行中的会话（含当前视图未显示的），请先停止'
                : '工作区内有运行中的会话，请先停止')
              : armed
                ? '再次点击确认永久删除工作区（Esc / 10 秒后取消，点击别处撤防）'
                : '删除该工作区及其全部会话（含子代理级联），不可恢复；点击两次确认',
          onMouseEnter: (event) => {
            if (busy || otherBusy || running) return
            event.currentTarget.style.background = armed ? danger : dangerWash
          },
          onMouseLeave: (event) => {
            event.currentTarget.style.background = armed ? danger : 'transparent'
          },
          onClick: () => {
            if (armed) removeWorkspace(group.id)
            else {
              // Same as the row delete: keep the previous result while arming.
              setConfirmId(null)
              setConfirmArchived(null)
              setConfirmWsId(group.id)
            }
          },
        }, busy ? '删除中…' : (armed ? '确认删除工作区' : '删除工作区')) : null
        const header = createElement('div', { style: headerBox }, toggle, deleteButton)
        return createElement('div', { key: `ws:${group.id}`, style: container },
          [header, ...(open ? group.rows.map((row, ri) => renderRow(row, ri)) : [])])
      }

      const body = state.loading && state.rows.length === 0
        ? createElement('div', { style: muted }, '加载中…')
        : state.error !== null && state.rows.length === 0
          // The error block above already explains the failure; an empty-state
          // line beside it would claim the list is genuinely empty.
          ? null
          : matched.length === 0
            ? createElement('div', { style: muted }, q !== '' ? '没有匹配的会话。' : (showAll ? '没有任何会话。' : '没有仅剩缓存记账的残留会话。'))
            : groupList.flatMap((group, gi) => [renderGroup(group, gi === 0)])

      const preStyle = {
        flex: 1, minWidth: 0, margin: 0, padding: '6px 8px', fontSize: 11, lineHeight: 1.5,
        fontFamily: 'Consolas, Menlo, monospace', whiteSpace: 'pre-wrap', wordBreak: 'break-all',
        userSelect: 'all', color: 'inherit',
        background: 'var(--dsw-specific-input-major, rgba(128,128,128,.10))',
        border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.4))',
        borderRadius: 'var(--dsw-radius-md, 6px)',
      }

      const intro = createElement('div', {
        style: {
          marginBottom: 12, paddingBottom: 10,
          borderBottom: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.28))',
        },
      },
        createElement('div', {
          role: 'heading',
          'aria-level': 2,
          style: { fontSize: 15, fontWeight: 600, letterSpacing: '.1px' },
        }, '会话清理'),
        createElement('div', { style: { ...muted, marginTop: 4, lineHeight: 1.7 } },
          '按工作区分组查看会话。删除不可恢复；脱敏只改写本地日志。上次删除的缓存残留会在下次打开面板时自动收尾。'),
      )

      // A fixed toast replaces the old in-flow notice. Inserting/removing a
      // line above the list changed the settings page's scroll height and made
      // the pane move; a portal to <body> with position: fixed contributes
      // nothing to layout, so the list stays put. A narrow bottom-center box
      // reduces overlap with the right-side row actions; its own area stays
      // click-blocking so a click cannot fall through. Esc / × / 15 s close it.
      const noticeToast = notice === null ? null : createElement('div', {
        style: {
          position: 'fixed', left: '50%', bottom: 24, transform: 'translateX(-50%)',
          zIndex: 2300,
          display: 'flex', alignItems: 'flex-start', gap: 8,
          maxWidth: 'min(420px, calc(100vw - 48px))', boxSizing: 'border-box',
          padding: '10px 12px', fontSize: 12, lineHeight: 1.6,
          background: 'var(--dsw-alias-bg-layer-2, Canvas)',
          color: 'var(--dsw-alias-label-primary, CanvasText)',
          border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.35))',
          borderRadius: 'var(--dsw-radius-md, 8px)',
          boxShadow: 'var(--dsw-elevation-panel, 0 18px 48px rgba(0,0,0,.28))',
        },
      },
        createElement('span', {
          'aria-hidden': 'true',
          style: {
            flex: 1, minWidth: 0, whiteSpace: 'pre-wrap', wordBreak: 'break-word',
            maxHeight: 'min(50vh, 360px)', overflowY: 'auto',
          },
        }, notice),
        createElement('button', {
          type: 'button',
          title: '关闭通知',
          'aria-label': '关闭通知',
          onClick: () => {
            setNotice(null)
            disarmAll()
          },
          style: {
            flexShrink: 0, border: 'none', background: 'transparent', color: 'inherit',
            cursor: 'pointer', fontSize: 16, lineHeight: 1, padding: '0 4px',
            minWidth: 24, minHeight: 24, display: 'inline-flex', alignItems: 'center',
            justifyContent: 'center', opacity: .65,
          },
        }, '×'),
      )

      // Click capture inside the panel is the keyboard-friendly twin of the
      // document pointerdown listener: keyboard activation of copy/redact/
      // group/refresh produces a click that bubbles here before the target's
      // own handler, so the previous confirm is cleared first. The armed button
      // itself is excluded and still performs its second-click delete.
      const disarmOnClick = (event) => {
        if (isConfirmTarget(event.target)) return
        disarmAll()
      }

      const panelBody = createElement('div', {
        ref: purgePanelRef,
        tabIndex: -1,
        'aria-label': '会话清理',
        style: { padding: '10px 0 24px', fontSize: 13 },
        onClickCapture: disarmOnClick,
      },
        // Persistent visually-hidden live region: a status region that is
        // inserted together with its text is not announced by every screen
        // reader, so keep the region mounted and only update its contents.
        createElement('span', {
          role: 'status',
          'aria-live': 'polite',
          'aria-atomic': 'true',
          style: {
            position: 'absolute', width: 1, height: 1, padding: 0, margin: -1,
            overflow: 'hidden', clip: 'rect(0 0 0 0)', whiteSpace: 'nowrap', border: 0,
          },
        }, notice ?? ''),
        intro,
        head,
        archivedBar,
        state.error !== null ? createElement('div', { style: { color: danger, marginBottom: 8, whiteSpace: 'pre-wrap' }, role: 'alert' }, state.error) : null,
        body,
        createElement('div', { style: { marginTop: 18, paddingTop: 10, borderTop: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.28))' } },
          createElement('div', { style: { fontWeight: 600, marginBottom: 4 } }, '重置页面 UI 布局'),
          createElement('div', { style: { ...muted, marginBottom: 6, lineHeight: 1.7 } },
            '按 F12 打开控制台，粘贴下面两行并回车：清除布局记录后立即重载界面。不动快捷键与草稿；若重载后页面空白，手动重启客户端。'),
          createElement('div', { style: { display: 'flex', gap: 8, alignItems: 'stretch' } },
            createElement('pre', { style: preStyle }, RESET_UI_COMMAND),
            createElement('button', {
              type: 'button',
              style: copied ? { ...btn, opacity: .6 } : btn,
              title: '复制指令到剪贴板',
              onClick: copyResetCommand,
            }, copied ? '已复制' : '复制'),
          ),
        ),
        // Second block at the bottom of the cleanup panel: the automatic
        // disclosure switch. Native checkbox so keyboard and screen-reader
        // semantics come with it; its label is the accessible name.
        createElement('div', { style: { marginTop: 18, paddingTop: 10, borderTop: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.28))' } },
          createElement('div', { style: { fontWeight: 600, marginBottom: 4 } }, '对话显示'),
          createElement('label', { style: { display: 'flex', alignItems: 'flex-start', gap: 8, cursor: 'pointer', marginTop: 6 } },
            createElement('input', {
              type: 'checkbox',
              checked: disclosureEnabled,
              onChange: (event) => {
                setDisclosureEnabled(setAutoDisclosureEnabled(event?.target?.checked === true))
              },
              style: { marginTop: 3, flexShrink: 0, accentColor: 'var(--dsw-alias-state-business-primary, #4176e6)' },
            }),
            createElement('span', { style: { fontWeight: 600 } }, '运行中自动展开思考与步骤分组'),
          ),
          createElement('div', { style: { ...muted, marginTop: 6, lineHeight: 1.7 } },
            '运行中的思考行和活跃步骤分组会自动展开；结束后是否自动收起，取决于原生工作步骤相关设置。手动操作优先，工具调用不参与。'),
        ),
      )

      // Always return the same root shape. Returning the bare panel when there
      // is no toast and a Fragment once a toast exists would make React remount
      // the whole panel subtree, re-inserting the live region with its text and
      // defeating the persistent-region announcement.
      // react-dom is in the platform module table; if it is ever absent the
      // fallback still keeps the toast fixed, but an ancestor transform or
      // overflow could clip it (the dialog has the same portal dependency).
      return createElement(React.Fragment, null,
        panelBody,
        noticeToast === null
          ? null
          : (createPortal ? createPortal(noticeToast, document.body) : noticeToast),
      )
    }

    // --- layout reset (console command) ------------------------------------------
    // The panel only offers the instruction: resetting the page layout is a
    // rare, console-shaped operation. The command clears ONLY the layout
    // whitelist (shortcuts and drafts stay) and is two semicolon-terminated
    // statements on two lines, because the DevTools console executes a pasted
    // multi-line input on the next Enter.
    const RESET_UI_COMMAND = "['dsh.sidebar-right.v1','dsh.sidebar-browser.v1','dsh.workspace.view.v5','dsh.conversation.contentWidth','dsh.trajectory'].forEach(p=>Object.keys(localStorage).filter(k=>k.startsWith(p)).forEach(k=>localStorage.removeItem(k)));\nlocation.reload();"

    // --- apply -----------------------------------------------------------------

    function apply(ctx) {
      let configForms = null
      try { configForms = ctx?.get?.('configForms') ?? ctx?.configForms ?? null } catch { configForms = false }
      try {
        localeService = ctx?.get?.('locale') ?? null
        refreshLocale()
      } catch { localeService = null }
      // Follow the shell for the whole plugin lifetime: the settings nav label
      // must change even when the panel is not mounted to keep its own tick.
      if (localeService && typeof localeService.subscribe === 'function') {
        const service = localeService
        const subscribe = () => service.subscribe(() => refreshLocale(service))
        try {
          if (typeof ctx?.effect === 'function') ctx.effect(subscribe, 'session-purge: locale')
          else subscribe()
        } catch { /* locale is optional after apply; keep the current copy */ }
      }
      ctx.slots.inject(SLOT_OVERLAY, () => ctx.slots.register({
        name: SLOT_OVERLAY,
        id: 'session-purge-redact',
        order: 121,
      }, RedactDialog))
      ctx.slots.inject(SLOT_SETTINGS, () => ctx.slots.register({
        name: SLOT_SETTINGS,
        id: 'session-purge',
        order: 45,
        // The settings shell re-reads a label thunk after a language switch.
        label: () => tr('会话清理'),
      }, PurgePanel))
      // The chat DOM observer lives for the plugin lifetime and is torn down by
      // the effect disposer. Without `ctx.effect` there is no teardown hook, so
      // skip starting it rather than leaking an observer/listeners forever;
      // outside a browser `startAutoDisclosure` itself is a no-op.
      try {
        if (typeof ctx?.effect === 'function') {
          ctx.effect(() => startAutoDisclosure({ configForms }), 'session-purge: auto-disclosure')
        }
      } catch { /* the optional DOM automation must never break the panel */ }
    }

    // Test-only surface: `test/client.test.mjs` exercises the pure helpers
    // without a DOM or a renderer, mirroring the host half's `__internals`.
    // The shell only reads `apply` and `inject`; extra keys are ignored.
    const __internals = {
      routes: Object.freeze({ list: LIST_URL, delete: DELETE_URL, deleteWorkspace: DELETE_WORKSPACE_URL, redact: REDACT_URL }),
      apiUrl,
      postJson,
      hostMessage,
      formatBytes,
      formatTime,
      tempSweepNote,
      tombstoneNote,
      residentNote,
      deleteSummary,
      deleteWorkspaceSummary,
      redactFileLine,
      dialogFacts,
      lockHint,
      archivedTargets,
      archivedBatchView,
      listableRows,
      runArchivedPurge,
      deleteArchivedSummary,
      isOrphanSubagent,
      armedResidentNote,
      workspaceRunningState,
      autoDisclosureKey: AUTO_DISCLOSURE_KEY,
      readAutoDisclosure,
      writeAutoDisclosure,
      setAutoDisclosureEnabled,
      autoDisclosureNativePolicy,
      autoDisclosureNativeGate,
      autoDisclosureAction,
      findAutoDisclosureControl,
      autoDisclosureGroupState,
      createAutoDisclosureRuntime,
      startAutoDisclosure,
      tr,
      EN,
      DYN,
    }

    // `locale` is a hard dependency: its service is provided only after the
    // desktop bridge's async read, so applying earlier would lock the copy to
    // the served <html lang="en">. Wait for it before registering any UI.
    return { apply, inject: ['slots', 'locale'], __internals }
  },
})
