/**
 * Headless tests for the client half: the bundle contract and the pure helpers.
 *
 * lib/client.js is a classic script, not a module: it registers a factory with
 * `window.__ModuleLoader__`. It is evaluated here inside a `new Function`
 * wrapper with the browser globals it touches (`window`, `document`, `fetch`,
 * timers) supplied as parameters, then the returned `__internals` are
 * exercised. No DOM and no renderer are involved — this covers the parts a
 * broken bundle or a regressed summary helper would take down first, while the
 * React tree itself is still only covered by a real client session.
 *
 * Run: node --test test/client.test.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const source = readFileSync(join(here, '..', 'lib', 'client.js'), 'utf8')

/** Only what the factory touches at registration time; nothing renders here. */
const React = {
  createElement: (type, props, ...children) => ({ type, props, children }),
  Fragment: Symbol('Fragment'),
  useCallback: (fn) => fn,
  useEffect: () => {},
  useRef: (value) => ({ current: value ?? null }),
  useState: (value) => [typeof value === 'function' ? value() : value, () => {}],
}

/**
 * Evaluate the bundle and return its loader entry and plugin export. Each call
 * gets its own `window`/`document`, so route resolution can be checked for a
 * root deployment, a path-prefixed one, and a non-browser environment. A fake
 * `fetch` is injected per call; the real one is used when none is given. The
 * `navigator` stub keeps the locale deterministic across CI machines (a bare
 * Node process would otherwise report the runner's own language).
 */
function loadBundle({ baseURI = 'http://127.0.0.1:54216/', hasDocument = true, lang, languages = ['zh-CN'], fetchImpl } = {}) {
  let entry = null
  const window = { __ModuleLoader__: { load: (value) => { entry = value } } }
  const document = hasDocument ? { baseURI, documentElement: lang === undefined ? undefined : { lang } } : undefined
  const navigatorStub = { language: languages[0], languages }
  const run = new Function(
    'window', 'document', 'URL', 'setTimeout', 'clearTimeout', 'AbortController', 'fetch', 'navigator',
    source,
  )
  run(window, document, URL, setTimeout, clearTimeout, AbortController, fetchImpl ?? fetch, navigatorStub)
  assert.notEqual(entry, null, 'the bundle must register itself with the module loader')
  const plugin = entry.factory((id) => {
    if (id === 'react') return React
    if (id === 'react-dom') return {}
    throw new Error(`unexpected platform module: ${id}`)
  })
  return { entry, plugin }
}

/** Minimal `locale` service: the `getLocale` + `subscribe` face the shell provides. */
function makeLocale(active) {
  const listeners = new Set()
  return {
    getLocale: () => ({ active }),
    subscribe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    setActive(next) {
      active = next
      for (const listener of [...listeners]) listener()
    },
    listenerCount: () => listeners.size,
  }
}

/** Context stub for `apply`: slot capture, locale/config lookup, and Cordis effect plumbing. */
function applyContext(locale, { configForms } = {}) {
  const injected = []
  const registered = []
  const effects = []
  const requested = []
  const ctx = {
    get: (name) => {
      requested.push(name)
      if (name === 'locale') return locale
      if (name === 'configForms') return configForms
      return undefined
    },
    effect: (callback, label) => {
      const dispose = callback()
      effects.push({ label, dispose })
      return dispose
    },
    slots: {
      inject: (name, register) => {
        injected.push(name)
        register()
      },
      register: (meta, component) => registered.push({ meta, component }),
    },
  }
  return { ctx, injected, registered, effects, requested }
}

test('the bundle registers the plugin contract under the expected id', () => {
  const { entry, plugin } = loadBundle()

  assert.equal(entry.id, 'dsh-session-purge')
  assert.equal(typeof entry.factory, 'function')
  assert.equal(typeof plugin.apply, 'function')
  assert.deepEqual(plugin.inject, ['slots', 'locale'], 'configForms stays optional so an older host can still load the panel')
  assert.equal(typeof plugin.__internals, 'object')
})

test('apply registers the settings panel and the redact overlay', () => {
  const { plugin } = loadBundle()
  const { ctx, injected, registered } = applyContext(makeLocale('zh'))

  plugin.apply(ctx)

  assert.deepEqual(injected, ['shell.overlay', 'settings.section'])
  assert.equal(registered.length, 2, 'the conversation display switch is not a separate settings section anymore')
  assert.equal(registered.some((item) => item.meta.id === 'session-purge-disclosure'), false)
  assert.deepEqual(registered[0].meta, { name: 'shell.overlay', id: 'session-purge-redact', order: 121 })
  const { label, ...settingsMeta } = registered[1].meta
  assert.deepEqual(settingsMeta, { name: 'settings.section', id: 'session-purge', order: 45 })
  assert.equal(typeof label, 'function', 'the settings nav label must be a locale-following thunk')
  assert.equal(label(), '会话清理')
  for (const item of registered) assert.equal(typeof item.component, 'function')
})

test('apply takes the language from the locale service and the nav label follows later switches', () => {
  // Desktop serves <html lang="en"> first; the locale plugin provides its
  // service only after an async bridge read. Declaring the `locale` inject
  // dependency is what makes the shell hold apply until that service exists.
  const { plugin } = loadBundle({ lang: 'en', languages: ['en-US'] })
  const locale = makeLocale('zh')
  const { ctx, registered, effects } = applyContext(locale)

  plugin.apply(ctx)
  const label = registered[1].meta.label
  assert.equal(label(), '会话清理', 'the active service language wins over the served lang="en"')
  assert.equal(plugin.__internals.tr('刷新'), '刷新')
  assert.equal(effects.length, 2)
  assert.equal(effects[0].label, 'session-purge: locale')
  assert.equal(effects[1].label, 'session-purge: auto-disclosure')
  assert.equal(typeof effects[1].dispose, 'function')

  // The subscription lives at plugin scope: currentLocale follows a switch
  // even while no panel component is mounted to subscribe on its own.
  locale.setActive('en')
  assert.equal(label(), 'Session cleanup')
  assert.equal(plugin.__internals.tr('刷新'), 'Refresh')
  locale.setActive('zh')
  assert.equal(label(), '会话清理')
  assert.equal(plugin.__internals.tr('刷新'), '刷新')

  // Cordis disposes the effect on unload; a stale listener must not survive.
  effects[0].dispose()
  assert.equal(locale.listenerCount(), 0)
  effects[1].dispose()
  effects[1].dispose()
})

test('route URLs resolve against document.baseURI and fall back to root-relative', () => {
  const prefixed = loadBundle({ baseURI: 'http://127.0.0.1:54216/prefix/page' }).plugin.__internals.routes
  assert.deepEqual(prefixed, {
    list: 'http://127.0.0.1:54216/prefix/api/session-purge/list',
    delete: 'http://127.0.0.1:54216/prefix/api/session-purge/delete',
    deleteWorkspace: 'http://127.0.0.1:54216/prefix/api/session-purge/delete-workspace',
    redact: 'http://127.0.0.1:54216/prefix/api/session-purge/redact',
  })

  const rooted = loadBundle({ baseURI: 'http://127.0.0.1:54216/' }).plugin.__internals.routes
  assert.equal(rooted.list, 'http://127.0.0.1:54216/api/session-purge/list')

  const noDocument = loadBundle({ hasDocument: false }).plugin.__internals.routes
  assert.equal(noDocument.list, '/api/session-purge/list')
  const invalidDocument = loadBundle({ baseURI: 'not a url' }).plugin.__internals.routes
  assert.equal(invalidDocument.redact, '/api/session-purge/redact')
})

test('the temp-sweep note prefers the deduplicated total and flags a budget stop', () => {
  const { tempSweepNote } = loadBundle().plugin.__internals

  assert.equal(tempSweepNote({}), '')
  assert.equal(tempSweepNote({ tempSweep: [{ dirs: 1, files: 1 }] }), '，清扫临时输出 1 个目录（1 个文件）')
  // The per-session entries attribute one shared directory twice; the host's
  // deduplicated total is the only count that should be shown.
  assert.equal(
    tempSweepNote({ tempSweep: [{ dirs: 3, files: 3 }, { dirs: 3, files: 3 }], tempSweepTotal: { dirs: 3, files: 3 } }),
    '，清扫临时输出 3 个目录（3 个文件）',
  )
  // A present-but-empty total is how the host reports a budget stop.
  assert.equal(
    tempSweepNote({ tempSweepTotal: { dirs: 0, files: 0 } }),
    '，清扫达到预算上限，可能仍有临时输出残留',
  )
  assert.equal(
    tempSweepNote({ tempSweepTotal: { dirs: 1, files: 2, budgetHit: true } }),
    '，清扫临时输出 1 个目录（2 个文件）；清扫达到预算上限，可能仍有临时输出残留',
  )
  assert.equal(
    tempSweepNote({ tempSweep: [{ dirs: 1, files: 1, budgetHit: true }] }),
    '，清扫临时输出 1 个目录（1 个文件）；清扫达到预算上限，可能仍有临时输出残留',
  )
  // Locked/denied directories are leftover residue, not a failed purge: the
  // note says so and combines with a completed sweep.
  assert.equal(
    tempSweepNote({ tempSweepTotal: { dirs: 1, files: 2 }, tempSweepErrors: 3 }),
    '，清扫临时输出 1 个目录（2 个文件）；3 个临时输出目录未能删除（可能被占用，可稍后手动清理）',
  )
  assert.equal(
    tempSweepNote({ tempSweepErrors: 2 }),
    '，2 个临时输出目录未能删除（可能被占用，可稍后手动清理）',
  )
})

test('a purge summary reports cascade depth, budget stop, residency and tombstone failure', () => {
  const { deleteSummary } = loadBundle().plugin.__internals

  const summary = deleteSummary('session-abc', {
    sessionId: 'session-abc',
    existed: true,
    freedBytes: 2048,
    descendants: ['child-1'],
    cascadeTruncated: true,
    tempSweepTotal: { dirs: 2, files: 3, budgetHit: true },
    live: [{ sessionId: 'session-abc', flushed: true, evicted: false }],
    tombstoneError: 'disk full',
  })

  assert.match(summary, /^已删除 session-abc（释放 2\.0 KB，级联 1 个子代理会话/)
  assert.match(summary, /级联已达深度上限（可能仍有更深的子代理未删除）/)
  assert.match(summary, /清扫临时输出 2 个目录（3 个文件）；清扫达到预算上限/)
  assert.match(summary, /宿主仍驻留该会话，彻底消失需重启客户端/)
  assert.match(summary, /延迟收尾记录写入失败/)
  assert.match(summary, /）$/)
})

test('an already-gone purge says so instead of reporting freed bytes', () => {
  const { deleteSummary } = loadBundle().plugin.__internals

  assert.equal(deleteSummary('s1', { existed: false }), '会话 s1 原本已不存在，未做改动')
  assert.equal(
    deleteSummary('s1', { existed: false, descendants: ['a', 'b'] }),
    '会话 s1 原本已不存在，已级联清理 2 个子代理会话',
  )
})

test('a workspace summary distinguishes a missing record, a kept record and partial failures', () => {
  const { deleteWorkspaceSummary } = loadBundle().plugin.__internals

  assert.equal(
    deleteWorkspaceSummary({ workspaceId: 'ws-1', workspaceRecordDeleted: false, deleted: [] }),
    '工作区「ws-1」不存在或已被删除，未做任何改动',
  )

  // The host keeps the workspace record when any member failed to purge, so a
  // summary that opens with "已删除工作区" would be a lie.
  const kept = deleteWorkspaceSummary({
    workspaceId: 'ws-1',
    workspaceTitle: '工作区 A',
    workspaceRecordDeleted: false,
    deleted: ['a'],
    failures: [{ sessionId: 'b' }, { sessionId: '' }],
    freedBytes: 1024,
  })
  assert.match(kept, /^工作区「工作区 A」未删除（记录保留）：已删除 1 个会话（释放 1\.0 KB）；/)
  assert.match(kept, /1 个会话删除失败：b（可单独重试删除）$/)

  assert.equal(
    deleteWorkspaceSummary({
      workspaceId: 'ws-2',
      workspaceRecordDeleted: false,
      deleted: [],
      failures: [{ sessionId: 'x' }],
    }),
    '工作区「ws-2」未删除（记录保留）：1 个会话删除失败：x（可单独重试删除）',
  )

  // Record deleted and members deleted with an explicit list, plus the missing
  // record with some members still purged; both keep the plain wording.
  const done = deleteWorkspaceSummary({
    workspaceId: 'ws-3',
    workspaceTitle: '工作区 B',
    workspaceRecordDeleted: true,
    deleted: ['a', 'b'],
    freedBytes: 2048,
  })
  assert.equal(done, '已删除工作区「工作区 B」：2 个会话（释放 2.0 KB）')
  assert.match(
    deleteWorkspaceSummary({ workspaceId: 'ws-4', workspaceRecordDeleted: false, deleted: ['a'] }),
    /^已删除工作区「ws-4」：1 个会话（释放 0 B）（工作区记录本就不存在）$/,
  )
})

test('the archived batch targets the archived rows in list order and skips running ones up front', () => {
  const { archivedTargets } = loadBundle().plugin.__internals
  const rows = [
    { id: 'live', archived: false, sizeBytes: 999 },
    { id: 'a', archived: true, sizeBytes: 100 },
    { id: 'run', archived: true, running: true, sizeBytes: 500 },
    { id: 'b', archived: true, open: true, sizeBytes: 23 }, // resident is deleted, not skipped
    { id: 'c', archived: true },
  ]

  assert.deepEqual(archivedTargets(rows), {
    ids: ['a', 'b', 'c'],
    skipped: ['run'],
    bytes: 123, // the running row's bytes are not part of what will be freed
  })
  assert.deepEqual(archivedTargets([]), { ids: [], skipped: [], bytes: 0 })
  assert.deepEqual(archivedTargets(null), { ids: [], skipped: [], bytes: 0 })
})

test('the archived batch scope is the panel dataset, independent of search and the cache filter', () => {
  const { archivedTargets, listableRows } = loadBundle().plugin.__internals
  const allRows = [
    { id: 'main', archived: true, exists: true, sizeBytes: 100 },
    { id: 'cache', archived: true, exists: false, sizeBytes: 30 },
    { id: 'parented-sub', origin: 'subagent', parentSession: 'main', archived: true, sizeBytes: 10 },
    { id: 'orphan-sub', origin: 'subagent', parentSession: 'gone', archived: true, sizeBytes: 20 },
    { id: 'plain', archived: false },
  ]

  // Search and the cache-only switch narrow the list, never this dataset: the
  // panel feeds `listableRows(state.rows)` to the batch, so neither view
  // filter can shrink the armed scope. Parented subagents stay out (the parent
  // cascade owns them); orphan subagents are listable and deletable on their
  // own.
  assert.deepEqual(listableRows(allRows).map((row) => row.id), ['main', 'cache', 'orphan-sub', 'plain'])
  assert.deepEqual(archivedTargets(listableRows(allRows)), {
    ids: ['main', 'cache', 'orphan-sub'],
    skipped: [],
    bytes: 150,
  })

  assert.deepEqual(listableRows(undefined), [])
  assert.deepEqual(listableRows({}), [])
})

test('the archived strip wording follows scope, arm and progress without a renderer', () => {
  const { archivedBatchView } = loadBundle().plugin.__internals
  const view = (patch) => archivedBatchView({
    scope: { ids: ['a', 'b'], skipped: [], bytes: 1536 },
    armed: null,
    busy: null,
    ...patch,
  })

  // Unarmed: the strip reports the whole archived set (deletable + running)
  // and states that search/filters do not narrow it.
  assert.deepEqual(view({}), {
    visible: true,
    disabled: false,
    hintWarn: false,
    label: '删除全部已归档（2）',
    headline: '全部已归档 2 个会话 · 1.5 KB',
    hint: '不受搜索与「仅缓存记账」筛选影响',
    title: '删除面板数据中全部 2 个已归档会话（可释放 1.5 KB），不受搜索与筛选影响；点击两次确认，不可恢复',
  })

  // Running archived rows are skipped, not asked for; the deletable count is
  // the label's count while the headline keeps the whole archived total.
  const mixed = view({ scope: { ids: ['a'], skipped: ['run'], bytes: 1024 } })
  assert.equal(mixed.label, '删除全部已归档（1）')
  assert.equal(mixed.headline, '全部已归档 2 个会话 · 1.0 KB')
  assert.equal(mixed.hint, '不受搜索与「仅缓存记账」筛选影响；其中 1 个运行中，将跳过')
  assert.equal(mixed.title, '删除面板数据中全部 1 个已归档会话（可释放 1.0 KB；1 个运行中的将跳过），不受搜索与筛选影响；点击两次确认，不可恢复')

  // All archived are running: visible warning, disabled button.
  assert.deepEqual(view({ scope: { ids: [], skipped: ['r1', 'r2'], bytes: 0 } }), {
    visible: true,
    disabled: true,
    hintWarn: true,
    label: '暂无可删除',
    headline: '全部已归档 2 个会话',
    hint: '2 个已归档会话正在运行，需先停止后再删除',
    title: '2 个已归档会话正在运行，请先停止后再删除',
  })

  // Nothing archived: the strip is hidden.
  const hidden = view({ scope: { ids: [], skipped: [], bytes: 0 } })
  assert.equal(hidden.visible, false)
  assert.equal(hidden.disabled, true)
  assert.equal(hidden.hintWarn, true)

  // Armed: the strip previews the frozen snapshot (size omitted when 0) and
  // stays executable even if a refresh emptied the live scope meanwhile.
  const armed = view({ armed: { ids: ['a', 'b'], skipped: [], bytes: 1024 } })
  assert.equal(armed.label, '确认删除 2 个 · 1.0 KB')
  assert.equal(armed.headline, '即将永久删除 2 个已归档会话（1.0 KB）')
  assert.equal(armed.hint, '不可恢复；再点一次确认，Esc / 10 秒后或点击别处取消')
  assert.equal(armed.disabled, false)
  const armedEmptyScope = view({ scope: { ids: [], skipped: [], bytes: 0 }, armed: { ids: ['a'], bytes: 0 } })
  assert.equal(armedEmptyScope.visible, true)
  assert.equal(armedEmptyScope.disabled, false)
  assert.equal(armedEmptyScope.label, '确认删除 1 个')
  assert.equal(armedEmptyScope.headline, '即将永久删除 1 个已归档会话')
  assert.equal(armedEmptyScope.title, '再次点击确认永久删除；不可恢复（Esc / 10 秒后取消，点击别处撤防）')
  // The armed snapshot still knows which running rows it skips, so the strip
  // keeps saying so after the first click.
  const armedSkipping = view({ armed: { ids: ['a'], skipped: ['run'], bytes: 512 } })
  assert.equal(armedSkipping.label, '确认删除 1 个 · 512 B')
  assert.equal(armedSkipping.hint, '不可恢复；再点一次确认，Esc / 10 秒后或点击别处取消；另有 1 个运行中，将跳过')

  // A running batch stays clickable (click = stop after the in-flight request).
  const busy = view({ busy: { done: 1, total: 3, stopping: false } })
  assert.equal(busy.label, '删除中 1/3')
  assert.equal(busy.headline, '正在删除已归档会话…')
  assert.equal(busy.hint, '再次点击按钮会在当前会话完成后停止')
  assert.equal(busy.disabled, false)
  assert.equal(busy.title, '再次点击停止：当前删除完成后不再处理剩余会话')
  const stopping = view({ busy: { done: 1, total: 3, stopping: true } })
  assert.equal(stopping.label, '停止中…')
  assert.equal(stopping.hint, '正在停止：当前会话完成后不再继续')
  assert.equal(stopping.title, '当前删除完成后停止，不再处理剩余会话')

  // Another delete in flight disables the strip; malformed input never throws.
  assert.equal(view({ otherBusy: true }).disabled, true)
  assert.equal(view({ otherBusy: true }).title, '另一个删除操作正在进行，请稍候')

  // A cache-only scope has nothing to free: no "0 B" anywhere.
  const noBytes = view({ scope: { ids: ['a'], skipped: [], bytes: 0 } })
  assert.equal(noBytes.label, '删除全部已归档（1）')
  assert.equal(noBytes.headline, '全部已归档 1 个会话')
  assert.equal(noBytes.title.includes('0 B'), false)

  // A running batch outranks another busy control: it must stay clickable so
  // the user can request the stop.
  assert.equal(view({ busy: { done: 1, total: 2, stopping: false }, otherBusy: true }).disabled, false)

  assert.deepEqual(archivedBatchView(), {
    visible: false,
    disabled: true,
    hintWarn: true,
    label: '暂无可删除',
    headline: '全部已归档 0 个会话',
    hint: '没有已归档的会话',
    title: '没有已归档的会话',
  })
})

test('the archived batch runs one request at a time, judges each id on its own and stops only between requests', async () => {
  const { runArchivedPurge } = loadBundle().plugin.__internals

  const order = []
  let inFlight = 0
  let peak = 0
  const post = async (id) => {
    order.push(id)
    inFlight += 1
    peak = Math.max(peak, inFlight)
    await new Promise((resolve) => setTimeout(resolve, 1))
    inFlight -= 1
    if (id === 'b') return { ok: false, error: 'HTTP 409' }
    if (id === 'c') return { ok: true, payload: { sessionId: 'c', existed: false } }
    return { ok: true, payload: { sessionId: id, existed: true, freedBytes: 10 } }
  }
  const progress = []
  const outcome = await runArchivedPurge(['a', 'b', 'c', 'd'], {
    post,
    onProgress: (done, total) => progress.push([done, total]),
    shouldStop: () => false,
  })

  assert.deepEqual(order, ['a', 'b', 'c', 'd'], 'requests are sequential and in list order')
  assert.equal(peak, 1, 'never more than one delete in flight')
  assert.deepEqual(progress, [[0, 4], [1, 4], [2, 4], [3, 4]])
  assert.deepEqual(outcome.deleted.map((item) => item.sessionId), ['a', 'd'], 'a failure does not stop the loop')
  assert.deepEqual(outcome.failed, [{ sessionId: 'b', error: 'HTTP 409' }])
  assert.deepEqual(outcome.gone, ['c'], 'existed:false is neither a success nor a failure')
  assert.equal(outcome.stopped, false)
  assert.equal(outcome.remaining, 0)

  // A stop requested while the second request is in flight lets that request
  // finish, then exits before the third: nothing is abandoned client-side.
  let stop = false
  const seen = []
  const stopped = await runArchivedPurge(['a', 'b', 'c'], {
    post: async (id) => { seen.push(id); stop = id === 'b'; return { ok: true, payload: { existed: true } } },
    shouldStop: () => stop,
  })
  assert.deepEqual(seen, ['a', 'b'])
  assert.equal(stopped.deleted.length, 2)
  assert.equal(stopped.stopped, true)
  assert.equal(stopped.remaining, 1)

  const empty = await runArchivedPurge(undefined, { post: async () => { throw new Error('must not run') } })
  assert.deepEqual(empty, { deleted: [], gone: [], failed: [], skipped: [], stopped: false, remaining: 0 })

  // A stop before the very first request posts nothing and reports the whole
  // list as unprocessed.
  const neverPosted = []
  const stoppedUpFront = await runArchivedPurge(['a', 'b'], {
    post: async (id) => { neverPosted.push(id); return { ok: true, payload: {} } },
    shouldStop: () => true,
  })
  assert.deepEqual(neverPosted, [])
  assert.equal(stoppedUpFront.stopped, true)
  assert.equal(stoppedUpFront.remaining, 2)

  // Skipped ids travel with the outcome untouched, for the summary.
  const carried = await runArchivedPurge([], { post: async () => { throw new Error('must not run') }, skipped: ['run'] })
  assert.deepEqual(carried.skipped, ['run'])

  // A post that resolves to nothing is a failure with a usable reason, never
  // a crash that would strand the panel in its busy state.
  const bogus = await runArchivedPurge(['x', 'y'], { post: async (id) => (id === 'x' ? undefined : { ok: true, payload: {} }) })
  assert.deepEqual(bogus.failed, [{ sessionId: 'x', error: '未知错误' }])
  assert.deepEqual(bogus.deleted.map((item) => item.sessionId), ['y'])
})

test('an archived batch summary counts what was deleted and spells out everything that was not', () => {
  const { deleteArchivedSummary } = loadBundle().plugin.__internals

  const full = deleteArchivedSummary({
    deleted: [
      { sessionId: 'a', report: { freedBytes: 1024, descendants: ['x'], tempSweepTotal: { dirs: 2, files: 3 } } },
      {
        sessionId: 'b',
        report: {
          sessionId: 'b', freedBytes: 2048, cascadeTruncated: true, tempSweepTotal: { dirs: 0, files: 0 },
          live: [{ sessionId: 'b', flushed: true, evicted: false }], tombstoneError: 'disk full',
        },
      },
    ],
    gone: ['c', 'd'],
    skipped: ['e'],
    failed: [{ sessionId: 'f', error: '该会话正在运行任务' }],
    stopped: true,
    remaining: 2,
  })
  assert.match(full, /^已删除 2 个已归档会话（释放 3\.0 KB，级联 1 个子代理会话，级联已达深度上限/)
  assert.match(full, /清扫临时输出 2 个目录（3 个文件）；清扫达到预算上限/)
  assert.match(full, /宿主仍驻留其中 1 个会话，彻底消失需重启客户端，其中 1 个会话的延迟收尾记录写入失败，下次打开面板可能仍需手动清理残留）/)
  assert.match(full, /；2 个原本已不存在（已随父会话级联清理或此前已删），未做改动；已停止，剩余 2 个未处理；跳过 1 个运行中：e；1 个删除失败：f（该会话正在运行任务）（可单独重试删除）$/)

  // Nothing deleted: the headline says so instead of "0 个（释放 0 B）".
  assert.equal(
    deleteArchivedSummary({ failed: [{ sessionId: 'f', error: 'HTTP 500' }] }),
    '未删除任何已归档会话；1 个删除失败：f（HTTP 500）（可单独重试删除）',
  )
  assert.equal(
    deleteArchivedSummary({ gone: ['c'] }),
    '未删除任何已归档会话；1 个原本已不存在（已随父会话级联清理或此前已删），未做改动',
  )
  assert.equal(deleteArchivedSummary({}), '未删除任何已归档会话')
  assert.equal(deleteArchivedSummary(undefined), '未删除任何已归档会话')
  assert.equal(
    deleteArchivedSummary({ deleted: [{ sessionId: 'a', report: { freedBytes: 1 } }] }),
    '已删除 1 个已归档会话（释放 1 B）',
  )
  // A host that only reports the per-session sweeps (no deduplicated total) is
  // summed into the same aggregate, budget stop included.
  assert.equal(
    deleteArchivedSummary({
      deleted: [
        { sessionId: 'a', report: { freedBytes: 0, tempSweep: [{ dirs: 1, files: 2 }] } },
        { sessionId: 'b', report: { freedBytes: 0, tempSweep: [{ dirs: 2, files: 4, budgetHit: true }] } },
      ],
    }),
    '已删除 2 个已归档会话（释放 0 B，清扫临时输出 3 个目录（6 个文件）；清扫达到预算上限，可能仍有临时输出残留）',
  )
  // Locked/denied temp directories in individual reports are summed into the
  // same batch note instead of turning any of the per-item results into a loss.
  assert.equal(
    deleteArchivedSummary({
      deleted: [
        { sessionId: 'a', report: { freedBytes: 0, tempSweepErrors: 1 } },
        { sessionId: 'b', report: { freedBytes: 0, tempSweepErrors: 2 } },
      ],
    }),
    '已删除 2 个已归档会话（释放 0 B，3 个临时输出目录未能删除（可能被占用，可稍后手动清理））',
  )
})

test('the pure formatting and dialog helpers keep their edge-case behaviour', () => {
  const { formatBytes, redactFileLine, dialogFacts, lockHint } = loadBundle().plugin.__internals

  assert.equal(formatBytes(0), '0 B')
  assert.equal(formatBytes(-1), '0 B')
  assert.equal(formatBytes('nope'), '0 B')
  assert.equal(formatBytes(999), '999 B')
  assert.equal(formatBytes(1024), '1.0 KB')
  assert.equal(formatBytes(1536), '1.5 KB')
  assert.equal(formatBytes(100 * 1024), '100 KB')
  assert.equal(formatBytes(2 * 1024 ** 3), '2.0 GB')

  assert.equal(
    redactFileLine({ file: 'C:\\logs\\a.zstd', changed: true, frames: 3, replacements: { '[REDACTED:abcd…len20]': 2 } }),
    'a.zstd：3 帧，[REDACTED:abcd…len20] × 2',
  )
  assert.equal(redactFileLine({ file: '/tmp/b.zstd', error: 'boom' }), 'b.zstd：失败（boom）')
  assert.equal(redactFileLine({ file: 'c.zstd', note: '空文件，跳过' }), 'c.zstd：空文件，跳过')
  assert.equal(redactFileLine({ file: 'd.zstd', replacements: {} }), 'd.zstd：无需改动，无匹配')

  assert.deepEqual(dialogFacts({ sessionId: 's1', title: 't', running: true, open: true }), {
    sessionId: 's1', title: 't', running: true, open: true,
  })
  assert.deepEqual(dialogFacts({}), { sessionId: null, title: null, running: false, open: false })
  assert.equal(lockHint('删除', { sessionId: null, running: false }), '未能定位该会话，请刷新后重试。')
  assert.equal(lockHint('脱敏', { sessionId: 's1', running: true }), '该会话正在运行任务，请先停止后再脱敏。')
  assert.equal(lockHint('删除', { sessionId: 's1', running: false }), null)
})

test('only subagents whose parent is absent are surfaced as orphans', () => {
  const { isOrphanSubagent } = loadBundle().plugin.__internals
  const knownIds = new Set(['session-parent'])

  assert.equal(isOrphanSubagent({ origin: 'human', id: 'session-a' }, knownIds), false)
  assert.equal(isOrphanSubagent({ origin: 'subagent', parentSession: 'session-parent' }, knownIds), false)
  assert.equal(isOrphanSubagent({ origin: 'subagent', parentSession: 'session-gone' }, knownIds), true)
  assert.equal(isOrphanSubagent({ origin: 'subagent' }, knownIds), true)
})

test('postJson normalizes success, HTTP rejection, cancellation and timeout outcomes', async () => {
  const ok = loadBundle({ fetchImpl: async () => ({ status: 200, json: async () => ({ ok: true, sessionId: 's1' }) }) })
  assert.deepEqual(await ok.plugin.__internals.postJson('/x', {}, 1000), { ok: true, payload: { ok: true, sessionId: 's1' } })

  const rejected = loadBundle({ fetchImpl: async () => ({ status: 409, json: async () => ({ ok: false, reason: '该会话正在运行' }) }) })
  assert.deepEqual(await rejected.plugin.__internals.postJson('/x', {}, 1000), { ok: false, error: '该会话正在运行' })

  const noJson = loadBundle({ fetchImpl: async () => ({ status: 502, json: async () => { throw new SyntaxError('bad json') } }) })
  assert.deepEqual(await noJson.plugin.__internals.postJson('/x', {}, 1000), { ok: false, error: 'HTTP 502' })

  const offline = loadBundle({ fetchImpl: async () => { throw new Error('boom') } })
  assert.deepEqual(await offline.plugin.__internals.postJson('/x', {}, 1000), { ok: false, error: '请求失败：boom' })

  const hanging = (url, init) => new Promise((resolve, reject) => {
    const abort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
    if (init.signal.aborted) {
      abort()
      return
    }
    init.signal.addEventListener('abort', abort, { once: true })
  })
  const stalled = loadBundle({ fetchImpl: hanging })
  const cancelled = await stalled.plugin.__internals.postJson('/x', {}, 1000, AbortSignal.abort())
  assert.equal(cancelled.cancelled, true)
  assert.match(cancelled.error, /已放弃等待/)
  const timedOut = await stalled.plugin.__internals.postJson('/x', {}, 20)
  assert.equal(timedOut.timedOut, true)
  assert.match(timedOut.error, /请求超时：宿主 \d+s 内未响应/)
})


test('English host errors, per-file errors and notes prefer the host English copies', async () => {
  const payload = { ok: false, reason: '该会话正在运行', reasonEn: 'The session is running' }
  const en = loadBundle({ lang: 'en', fetchImpl: async () => ({ status: 409, json: async () => payload }) }).plugin.__internals
  assert.deepEqual(await en.postJson('/x', {}, 1000), { ok: false, error: 'The session is running' })
  assert.equal(en.hostMessage(payload, 409), 'The session is running')
  assert.equal(en.hostMessage({ reason: '只有中文' }, 409), '只有中文', 'old hosts fall back to reason')
  assert.equal(en.hostMessage(null, 502), 'HTTP 502')

  const zh = loadBundle({ fetchImpl: async () => ({ status: 409, json: async () => payload }) }).plugin.__internals
  assert.deepEqual(await zh.postJson('/x', {}, 1000), { ok: false, error: '该会话正在运行' })

  assert.equal(en.redactFileLine({ file: 'b.zstd', error: '中文错误', errorEn: 'English failure' }), 'b.zstd: failed (English failure)')
  assert.equal(en.redactFileLine({ file: 'c.zstd', note: '中文说明', noteEn: 'English note' }), 'c.zstd: English note')
  assert.equal(en.redactFileLine({ file: 'd.zstd', error: '旧宿主错误' }), 'd.zstd: failed (旧宿主错误)')
  assert.equal(zh.redactFileLine({ file: 'b.zstd', error: '中文错误', errorEn: 'English failure' }), 'b.zstd：失败（中文错误）')
})

test('an armed delete on a resident session explains the stale open view', () => {
  const { plugin } = loadBundle()
  const note = plugin.__internals.armedResidentNote

  assert.equal(note({ open: true }, true), '该会话正在界面中打开；删除后界面可能在刷新或重启客户端前继续显示它')
  assert.equal(note({ open: true }, false), null, 'the note only appears while the delete is armed')
  assert.equal(note({ open: false }, true), null, 'a closed session needs no warning')
  assert.equal(note(null, true), null)
})

test('formatTime ignores missing timestamps instead of rendering 1970', () => {
  const { plugin } = loadBundle()
  const { formatTime } = plugin.__internals

  assert.equal(formatTime(null), '')
  assert.equal(formatTime(undefined), '')
  assert.equal(formatTime(''), '')
  assert.equal(formatTime('not-a-number'), '')
  assert.equal(formatTime(0), '')
  assert.match(formatTime(1797024693428), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/)
})

test('a workspace delete is blocked by running members hidden by the view', () => {
  const { plugin } = loadBundle()
  const { workspaceRunningState } = plugin.__internals
  const visible = [{ workspaceId: 'w1', running: false }]
  const all = [...visible, { workspaceId: 'w1', running: true }]

  assert.deepEqual(workspaceRunningState(visible, all, 'w1'), { running: true, hidden: true })
  assert.deepEqual(workspaceRunningState([{ workspaceId: 'w1', running: true }], all, 'w1'), { running: true, hidden: false })
  assert.deepEqual(workspaceRunningState(visible, visible, 'w1'), { running: false, hidden: false })
  assert.deepEqual(workspaceRunningState([], [], 'w2'), { running: false, hidden: false })
})

test('the panel follows the interface language for copy and summaries', () => {
  const zh = loadBundle().plugin.__internals
  const en = loadBundle({ lang: 'en' }).plugin.__internals

  assert.equal(zh.tr('刷新'), '刷新')
  assert.equal(en.tr('刷新'), 'Refresh')
  assert.equal(en.tr('会话清理'), 'Session cleanup')
  assert.equal(en.tr('not a dictionary key'), 'not a dictionary key')
  assert.equal(
    en.tr('运行中自动展开思考与步骤分组'),
    'Auto-expand reasoning and step groups while running',
  )
  assert.equal(
    en.tr('运行中的思考行和活跃步骤分组会自动展开；结束后是否自动收起，取决于原生工作步骤相关设置。手动操作优先，工具调用不参与。'),
    'Running reasoning rows and active step groups expand automatically. Whether they collapse after finishing depends on the native work-details settings. Manual actions win; tool calls are not included.',
  )

  assert.equal(zh.deleteSummary('s1', { existed: false }), '会话 s1 原本已不存在，未做改动')
  assert.equal(en.deleteSummary('s1', { existed: false }), 'Session s1 was already gone; nothing was changed')
  assert.equal(en.tempSweepNote({ tempSweep: [{ dirs: 1, files: 1 }] }), '; swept 1 temp-output directory (1 file)')
  assert.equal(en.redactFileLine({ file: 'b.zstd', error: 'boom' }), 'b.zstd: failed (boom)')
  assert.equal(en.archivedBatchView({ scope: { ids: [], skipped: [], bytes: 0 }, armed: null, busy: null }).label, 'Nothing to delete')
  assert.equal(en.lockHint('脱敏', { sessionId: 's1', running: true }), 'This session is running a task; stop it before you redact.')
  // Interpolated summaries use the active language's separators, not a
  // hardcoded Chinese comma, and the row tooltip follows the language too.
  assert.equal(
    en.deleteSummary('s2', { freedBytes: 1024, cascadeTruncated: true }),
    'Deleted s2 (freed 1.0 KB; cascade depth limit reached (deeper subagents may remain))',
  )
  assert.equal(en.DYN.en.rowDetail('s1', 'C:/work'), 'id: s1\ncwd: C:/work')
  assert.equal(zh.DYN.zh.rowDetail('s1', null), 'id：s1')
})

test('auto disclosure chooses expansion or owned collapse with throttled, capped retries', () => {
  const { autoDisclosureAction } = loadBundle().plugin.__internals
  const at = (patch) => autoDisclosureAction({
    state: 'running', expanded: false, owned: false,
    attempts: 0, lastAction: null, lastAttemptAt: -Infinity, now: 5000,
    ...patch,
  })

  // Running + collapsed expands, regardless of prior ownership.
  assert.equal(at({}), 'expand')
  assert.equal(at({ state: 'preparing' }), 'expand')
  assert.equal(at({ owned: true }), 'expand')
  assert.equal(at({ expanded: true }), null, 'an already open running row is left alone')

  // Settled rows collapse only when this plugin owns the open row.
  for (const state of ['ok', 'error', 'stopped']) {
    assert.equal(
      at({ state, expanded: true, owned: true, lastAction: 'expand', lastAttemptAt: 4800 }),
      'collapse', `${state} clears instantly after its expand with no same-action throttle`,
    )
  }
  assert.equal(at({ state: 'ok', expanded: true }), null, 'a settled row this plugin never expanded is history')
  assert.equal(at({ state: 'ok', expanded: false, owned: true }), null)

  // Unknown state, malformed expanded and unusable attempt counts never act.
  assert.equal(at({ state: 'mystery' }), null)
  assert.equal(at({ state: undefined }), null)
  assert.equal(at({ expanded: null }), null)
  assert.equal(autoDisclosureAction(), null)
  for (const attempts of [3, 4, -1, NaN, 'many']) assert.equal(at({ attempts }), null)
  assert.equal(at({ attempts: 2 }), 'expand', 'the third attempt is still allowed')

  // Only same-action retries are throttled; switching from expand to collapse is not.
  assert.equal(at({ lastAction: 'expand', lastAttemptAt: 4800 }), null, 'expand is not retried within 1 s')
  assert.equal(at({ lastAction: 'expand', lastAttemptAt: 3999 }), 'expand', 'one second later a retry is allowed')
  assert.equal(
    at({ state: 'ok', expanded: true, owned: true, lastAction: 'expand', lastAttemptAt: 4800 }),
    'collapse', 'collapse right after expand is not a retry',
  )
  assert.equal(
    at({ state: 'ok', expanded: true, owned: true, lastAction: 'collapse', lastAttemptAt: 4800 }),
    null, 'collapse retries are spaced too',
  )
  assert.equal(
    at({ state: 'ok', expanded: true, owned: true, lastAction: 'collapse', lastAttemptAt: 4000 }),
    'collapse', 'the throttle boundary is inclusive',
  )
})

test('the auto-disclosure preference defaults on and stores only 1/0 under its own key', () => {
  const { autoDisclosureKey, readAutoDisclosure, writeAutoDisclosure } = loadBundle().plugin.__internals
  assert.equal(autoDisclosureKey, 'dsh.session-purge.auto-disclosure')
  const makeStorage = (initial) => {
    const data = new Map(initial === undefined ? [] : Object.entries(initial))
    return {
      data,
      getItem: (key) => (data.has(key) ? data.get(key) : null),
      setItem: (key, value) => { data.set(key, String(value)) },
    }
  }
  const KEY = autoDisclosureKey
  assert.equal(readAutoDisclosure(makeStorage()), true, 'missing → on')
  assert.equal(readAutoDisclosure(makeStorage({ [KEY]: '1' })), true)
  assert.equal(readAutoDisclosure(makeStorage({ [KEY]: '0' })), false)
  assert.equal(readAutoDisclosure(makeStorage({ [KEY]: '' })), true, 'an empty value is invalid → on')
  assert.equal(readAutoDisclosure(makeStorage({ [KEY]: 'false' })), true, 'unknown values mean on')
  assert.equal(readAutoDisclosure(null), true)
  assert.equal(readAutoDisclosure({ getItem() { throw new Error('blocked') } }), true)
  // The module-level default in a non-browser environment is on as well.
  assert.equal(loadBundle({ hasDocument: false }).plugin.__internals.readAutoDisclosure(), true)

  const storage = makeStorage()
  assert.equal(writeAutoDisclosure(false, storage), false)
  assert.equal(storage.data.get(KEY), '0')
  assert.equal(readAutoDisclosure(storage), false)
  assert.equal(writeAutoDisclosure(true, storage), true)
  assert.equal(storage.data.get(KEY), '1')
  assert.equal(readAutoDisclosure(storage), true)
  // A storage that refuses writes still reports the caller's intended value.
  assert.equal(writeAutoDisclosure(false, { setItem() { throw new Error('quota') } }), false)
  assert.equal(writeAutoDisclosure(undefined, storage), false, 'only an explicit true turns it on')
})

test('the conversation display switch lives inside the cleanup panel and apply survives a missing DOM', () => {
  // No document at all, and a document without body/MutationObserver: both
  // must leave apply happy and hand ctx.effect a cleanup function. The switch
  // is no longer a separate settings section: only the cleanup section is
  // registered, while the observer effect keeps running for the plugin lifetime.
  for (const options of [{ hasDocument: false }, {}]) {
    const { plugin } = loadBundle(options)
    const { ctx, injected, registered, effects } = applyContext(makeLocale('zh'))
    assert.doesNotThrow(() => plugin.apply(ctx))
    assert.deepEqual(injected, ['shell.overlay', 'settings.section'])
    assert.equal(registered.length, 2)
    assert.deepEqual(registered.map((item) => item.meta.id), ['session-purge-redact', 'session-purge'])
    assert.equal(registered.some((item) => item.meta.id === 'session-purge-disclosure'), false, 'no separate settings section')
    assert.deepEqual(effects.map((item) => item.label), ['session-purge: locale', 'session-purge: auto-disclosure'])
    assert.equal(typeof effects[1].dispose, 'function')
    assert.doesNotThrow(() => effects[1].dispose())
    assert.doesNotThrow(() => effects[1].dispose())
  }
})

test('the cleanup panel renders the conversation display switch as its bottom block, checked by default', () => {
  const { plugin } = loadBundle()
  const { ctx, registered } = applyContext(makeLocale('zh'))
  plugin.apply(ctx)

  // PurgePanel is a plain function component; the headless React stub lets us
  // call it once and inspect the element tree without a renderer or DOM.
  const tree = registered[1].component()
  const leaves = []
  const inputs = []
  const walk = (node) => {
    if (node === null || node === undefined || node === true || node === false) return
    if (Array.isArray(node)) { for (const child of node) walk(child); return }
    if (typeof node !== 'object') { leaves.push(String(node)); return }
    if (node.type === 'input') inputs.push(node)
    for (const child of node.children ?? []) walk(child)
  }
  walk(tree)

  const checkbox = inputs.find((node) => node.props?.type === 'checkbox')
  assert.notEqual(checkbox, undefined, 'the cleanup panel must render the display checkbox')
  assert.equal(checkbox.props.checked, true, 'default on')
  assert.equal(typeof checkbox.props.onChange, 'function')
  const labelIndex = leaves.indexOf('运行中自动展开思考与步骤分组')
  const titleIndex = leaves.indexOf('对话显示')
  const resetIndex = leaves.indexOf('重置页面 UI 布局')
  assert.notEqual(labelIndex, -1, 'the checkbox label is rendered')
  assert.notEqual(titleIndex, -1, 'the block title is rendered')
  assert.notEqual(resetIndex, -1, 'the layout reset block is still rendered')
  assert.ok(resetIndex < titleIndex, 'the conversation display block comes after the layout reset block')
  assert.ok(titleIndex < labelIndex, 'the block title precedes its checkbox label')
  assert.ok(leaves[labelIndex].length <= 24, 'the switch title stays short')
  const explanation = leaves.find((text) => text.startsWith('运行中的思考行和活跃步骤分组'))
  assert.notEqual(explanation, undefined, 'the explanation sentence is rendered too')
  assert.ok(explanation.length <= 80, 'the settings description stays concise')
  assert.match(explanation, /手动操作优先/)
  assert.match(explanation, /工具调用不参与/)
  assert.doesNotMatch(explanation, /完整展开|下次新消息|输入法/)
  assert.equal(
    leaves.some((text) => text.includes('思考与工具调用')),
    false,
    'the switch no longer promises automatic tool-call disclosure',
  )
  // The new block is inside the same panel tree as the existing reset block,
  // i.e. not a second settings section: the whole tree has one root panel.
  const labels = leaves.filter((text) => text === '会话清理')
  assert.equal(labels.length, 1, 'only one settings panel root heading remains')
})

test('the display switch drives the runtime through the preference setter and its watcher', async () => {
  const { plugin } = loadBundle({ hasDocument: false })
  const { setAutoDisclosureEnabled, startAutoDisclosure } = plugin.__internals
  const { ctx, registered, effects } = applyContext(makeLocale('zh'))
  plugin.apply(ctx)

  // The rendered checkbox's real onChange turns the module preference off.
  const tree = registered[1].component()
  const inputs = []
  const walk = (node) => {
    if (node === null || node === undefined || typeof node !== 'object') return
    if (Array.isArray(node)) { for (const child of node) walk(child); return }
    if (node.type === 'input') inputs.push(node)
    for (const child of node.children ?? []) walk(child)
  }
  walk(tree)
  const checkbox = inputs.find((node) => node.props?.type === 'checkbox')
  assert.notEqual(checkbox, undefined)
  checkbox.props.onChange({ target: { checked: false } })
  assert.equal(setAutoDisclosureEnabled(false), false)

  const { document, makeRow, FakeMutationObserver } = makeFakeDom()
  const settle = async () => { for (let i = 0; i < 240; i++) await Promise.resolve() }
  let clock = 470000
  // Starts from the module preference the checkbox just stored: off.
  const dispose = startAutoDisclosure({
    document, MutationObserver: FakeMutationObserver, now: () => clock, defer: (run) => queueMicrotask(run),
  })
  const row = makeRow({ 'data-variant': 'think', 'data-state': 'running' })
  await settle()
  assert.equal(row.clicks, 0, 'a runtime started while the checkbox preference is off does not observe or click')
  assert.equal(row.toggle.getAttribute('aria-expanded'), 'false')

  // The checkbox's onChange(true) calls this setter; the live runtime must
  // receive it through the watcher registry without any reload.
  assert.equal(setAutoDisclosureEnabled(true), true)
  await settle()
  assert.equal(row.clicks, 1, 'turning the preference on immediately starts the existing runtime')
  assert.equal(row.toggle.getAttribute('aria-expanded'), 'true')

  // Turning it off again stops automatic actions at once.
  assert.equal(setAutoDisclosureEnabled(false), false)
  row.root.setAttribute('data-state', 'ok')
  await settle()
  assert.equal(row.toggle.getAttribute('aria-expanded'), 'true', 'turning the preference off stops automatic collapse immediately')
  assert.equal(row.clicks, 1)

  // The effect disposer unregisters the watcher as well as disposing the runtime.
  dispose()
  const late = makeRow({ 'data-variant': 'think', 'data-state': 'running' })
  assert.equal(setAutoDisclosureEnabled(true), true)
  clock += 1000
  await settle()
  assert.equal(late.clicks, 0, 'a disposed runtime is no longer notified by the preference setter')
  effects.find((item) => item.label === 'session-purge: auto-disclosure')?.dispose()
})

/**
 * Minimal browser-shaped DOM for the auto-disclosure runtime: attributes, tree
 * queries, synthetic clicks and a synchronous MutationObserver. Only the
 * selectors the runtime itself uses are supported.
 */
function makeFakeDom() {
  const matchesSimple = (element, simple) => {
    const match = /^([a-z]+)?((?:\[[^\]]+\])*)$/i.exec(simple.trim())
    assert.notEqual(match, null, `unsupported selector part: ${simple}`)
    if (match[1] !== undefined && element.tagName !== match[1].toUpperCase()) return false
    for (const part of match[2].matchAll(/\[([^=\]]+)(?:="([^"]*)")?\]/g)) {
      if (!element.hasAttribute(part[1])) return false
      if (part[2] !== undefined && element.getAttribute(part[1]) !== part[2]) return false
    }
    return true
  }
  const matches = (element, selector) => selector.split(',').some((branch) => {
    const parts = branch.trim().split(/\s*>\s*/)
    if (parts.length === 1) return matchesSimple(element, parts[0])
    assert.equal(parts.length, 2, `unsupported selector: ${branch}`)
    return matchesSimple(element, parts[1]) && element.parentNode?.nodeType === 1 && matchesSimple(element.parentNode, parts[0])
  })

  class FakeElement {
    constructor(tagName, attributes, document) {
      this.nodeType = 1
      this.tagName = tagName.toUpperCase()
      this.attributes = new Map(Object.entries(attributes ?? {}))
      this.children = []
      this.parentNode = null
      this.ownerDocument = document
      this.onClick = null
      this.disabled = false
      this.focusCalls = []
      this.blurCalls = 0
      this.scrollCalls = 0
    }
    get isConnected() { let node = this; while (node.parentNode) node = node.parentNode; return node === this.ownerDocument.body }
    getAttribute(name) { return this.attributes.has(name) ? this.attributes.get(name) : null }
    hasAttribute(name) { return this.attributes.has(name) }
    setAttribute(name, value) {
      const next = String(value)
      if (this.attributes.get(name) === next) return
      this.attributes.set(name, next)
      this.ownerDocument.attributeChanged(this, name)
    }
    removeAttribute(name) {
      if (!this.attributes.has(name)) return
      this.attributes.delete(name)
      this.ownerDocument.attributeChanged(this, name)
    }
    append(...children) {
      for (const child of children) { child.parentNode = this; this.children.push(child) }
      this.ownerDocument.childrenChanged(this, children, [])
      return this
    }
    removeChild(child) {
      const index = this.children.indexOf(child)
      if (index < 0) return child
      this.children.splice(index, 1)
      child.parentNode = null
      this.ownerDocument.childrenChanged(this, [], [child])
      return child
    }
    matches(selector) { return matches(this, selector) }
    closest(selector) {
      let node = this
      while (node?.nodeType === 1) { if (node.matches(selector)) return node; node = node.parentNode }
      return null
    }
    querySelectorAll(selector) {
      const found = []
      const walk = (element) => {
        for (const child of element.children) { if (child.matches(selector)) found.push(child); walk(child) }
      }
      walk(this)
      return found
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null }
    contains(node) {
      for (let current = node; current; current = current.parentNode) if (current === this) return true
      return false
    }
    click() {
      const event = {
        type: 'click', target: this, currentTarget: this, defaultPrevented: false, _stopped: false,
        preventDefault() { this.defaultPrevented = true },
        stopPropagation() { this._stopped = true },
      }
      this.ownerDocument.dispatchPhase('click', event, true)
      if (!event._stopped) this.onClick?.(event)
      if (!event._stopped) {
        event.currentTarget = this.ownerDocument
        this.ownerDocument.dispatchPhase('click', event, false)
      }
    }
    focus(options) {
      this.focusCalls.push(options)
      const previous = this.ownerDocument.activeElement
      if (previous && previous !== this) previous.blur()
      // Model Chromium: focusing an unfocused element scrolls it into view
      // unless preventScroll was requested; focusing the active element again
      // (the host handler after a prefocus) does not scroll.
      if (previous !== this && options?.preventScroll !== true) this.scrollCalls += 1
      this.ownerDocument.activeElement = this
    }
    blur() {
      this.blurCalls += 1
      if (this.ownerDocument.activeElement === this) this.ownerDocument.activeElement = this.ownerDocument.body
    }
  }

  class FakeDocument {
    constructor() {
      this.listeners = new Map()
      this.observer = null
      this.body = null
      this.documentElement = null
      this.activeElement = null
    }
    addEventListener(type, listener, capture) {
      const key = `${type}:${capture === true}`
      if (!this.listeners.has(key)) this.listeners.set(key, new Set())
      this.listeners.get(key).add(listener)
    }
    removeEventListener(type, listener, capture) { this.listeners.get(`${type}:${capture === true}`)?.delete(listener) }
    dispatchPhase(type, event, capture) {
      for (const listener of [...(this.listeners.get(`${type}:${capture === true}`) ?? [])]) listener(event)
    }
    dispatch(type, target, extra = {}) {
      const event = { type, target, ...extra }
      this.dispatchPhase(type, event, true)
      this.dispatchPhase(type, event, false)
      return event
    }
    attributeChanged(target, name) {
      if (target.isConnected) this.observer?.record({ type: 'attributes', target, attributeName: name })
    }
    childrenChanged(target, added, removed) {
      if (target.isConnected) {
        this.observer?.record({ type: 'childList', target, addedNodes: [...added], removedNodes: [...removed] })
      }
    }
  }

  class FakeMutationObserver {
    constructor(callback) { this.callback = callback; this.active = false; this.target = null; this.options = null; this.document = null }
    observe(target, options) {
      this.target = target
      this.options = options
      this.document = target.ownerDocument
      this.document.observer = this
      this.active = true
    }
    disconnect() { this.active = false; if (this.document?.observer === this) this.document.observer = null }
    record(record) {
      if (!this.active) return
      const filter = this.options?.attributeFilter
      if (record.type === 'attributes' && Array.isArray(filter) && !filter.includes(record.attributeName)) return
      this.callback([record], this)
    }
  }

  const document = new FakeDocument()
  const body = new FakeElement('body', {}, document)
  document.body = body
  document.documentElement = body
  document.activeElement = body
  const makeRow = (attributes, { buttonToggle = false, focusOnClick = false, parent, expandable = true } = {}) => {
    const root = new FakeElement('div', attributes, document)
    const disclosure = new FakeElement('div', {}, document)
    const header = new FakeElement('div', { 'data-disclosure-header': '' }, document)
    const rowEl = new FakeElement('div', !expandable
      ? { 'data-disclosure-row': '' }
      : buttonToggle
        ? { 'data-disclosure-row': '' }
        : { 'data-disclosure-row': '', role: 'button', tabindex: '0', 'aria-expanded': 'false' }, document)
    let toggle = rowEl
    if (buttonToggle && expandable) {
      toggle = new FakeElement('button', { type: 'button', 'aria-label': 'Question', 'aria-expanded': 'false' }, document)
      rowEl.append(toggle)
    }
    header.append(rowEl)
    disclosure.append(header)
    root.append(disclosure)
    ;(parent ?? body).append(root)
    const row = { root, toggle, clicks: 0 }
    const setExpanded = (expanded) => {
      toggle.setAttribute('aria-expanded', expanded ? 'true' : 'false')
      if (attributes['data-variant'] === 'think') {
        if (expanded) root.setAttribute('data-expanded', '')
        else root.removeAttribute('data-expanded')
      }
    }
    row.setExpanded = setExpanded
    toggle.onClick = () => {
      row.clicks += 1
      setExpanded(toggle.getAttribute('aria-expanded') !== 'true')
      if (focusOnClick) toggle.focus()
    }
    if (expandable && !buttonToggle) {
      rowEl.onKeyDown = (event) => {
        if (event.key !== 'Enter' && event.key !== ' ') return
        event.preventDefault?.()
        setExpanded(toggle.getAttribute('aria-expanded') !== 'true')
      }
    }
    row.rowEl = rowEl
    row.header = header
    row.disclosure = disclosure
    return row
  }
  const makeGroup = ({ flat = false, live = true, focusOnClick = false, parent } = {}) => {
    const root = new FakeElement('div', flat
      ? { 'data-step-process': '', 'data-group-expanded-mode': '', 'data-chat-group-key': 'flat' }
      : { 'data-step-process': '', 'data-chat-group-key': 'group' }, document)
    const headerWrap = new FakeElement('div', {}, document)
    const button = new FakeElement('button', {
      type: 'button', 'data-process-activity': 'thinking', 'aria-expanded': 'false', 'aria-controls': 'body',
    }, document)
    const shimmer = new FakeElement('span', live ? { 'data-shimmer': '' } : {}, document)
    const decoration = new FakeElement('span', { 'aria-hidden': 'true' }, document)
    if (live) shimmer.append(decoration)
    button.append(shimmer)
    headerWrap.append(button)
    root.append(headerWrap)
    ;(parent ?? body).append(root)
    const group = { root, button, shimmer, decoration, clicks: 0 }
    button.onClick = () => {
      group.clicks += 1
      button.setAttribute('aria-expanded', button.getAttribute('aria-expanded') === 'true' ? 'false' : 'true')
      if (focusOnClick) button.focus()
    }
    group.setLive = (next) => {
      if (next) {
        shimmer.setAttribute('data-shimmer', '')
        if (!shimmer.children.includes(decoration)) shimmer.append(decoration)
      } else {
        shimmer.removeAttribute('data-shimmer')
        if (shimmer.children.includes(decoration)) shimmer.removeChild(decoration)
      }
    }
    return group
  }
  return { document, makeRow, makeGroup, FakeElement, FakeMutationObserver }
}

test('native ui-chat policy follows DSH defaults and permits auto-collapse everywhere except verbose or next-input', () => {
  const { autoDisclosureNativePolicy } = loadBundle({ hasDocument: false }).plugin.__internals

  assert.deepEqual(autoDisclosureNativePolicy(undefined, false), {
    mode: 'detailed', collapseTiming: 'completion', collapseAllowed: true,
  }, 'Web defaults to detailed')
  assert.deepEqual(autoDisclosureNativePolicy(undefined, true), {
    mode: 'standard', collapseTiming: 'completion', collapseAllowed: true,
  }, 'Desktop defaults to standard')

  for (const desktop of [false, true]) {
    for (const mode of ['compact', 'standard', 'detailed']) {
      assert.deepEqual(
        autoDisclosureNativePolicy({ transcriptView: mode }, desktop),
        { mode, collapseTiming: 'completion', collapseAllowed: true },
        `${mode} keeps the plugin collapse behavior`,
      )
    }
    assert.deepEqual(
      autoDisclosureNativePolicy({ transcriptView: 'verbose', collapseTiming: 'completion' }, desktop),
      { mode: 'verbose', collapseTiming: 'completion', collapseAllowed: false },
      'verbose never lets the plugin pre-emptively close reasoned content',
    )
  }

  for (const legacy of ['normal', 'expanded']) {
    assert.deepEqual(autoDisclosureNativePolicy({ transcriptView: legacy }, true), {
      mode: 'detailed', collapseTiming: 'completion', collapseAllowed: true,
    }, `${legacy} is read as detailed like TranscriptViewPolicy`)
  }
  assert.equal(autoDisclosureNativePolicy({ transcriptView: 'future-mode' }, true).mode, 'standard')
  assert.equal(autoDisclosureNativePolicy({ transcriptView: 'future-mode' }, false).mode, 'detailed')
  assert.equal(autoDisclosureNativePolicy({ transcriptView: 'future-mode' }, true).collapseAllowed, true)
  assert.equal(autoDisclosureNativePolicy({ transcriptView: 'verbose', collapseTiming: 'next-input' }, true).collapseAllowed, false)
  for (const mode of ['compact', 'standard', 'detailed', 'verbose']) {
    assert.equal(
      autoDisclosureNativePolicy({ transcriptView: mode, collapseTiming: 'next-input' }, true).collapseAllowed,
      false,
      `next-input suppresses plugin collapse in ${mode}`,
    )
  }
  assert.deepEqual(autoDisclosureNativePolicy({ collapseTiming: 'future-timing' }, true), {
    mode: 'standard', collapseTiming: 'completion', collapseAllowed: true,
  })
  for (const malformed of [null, [], 'verbose', 42]) {
    assert.deepEqual(autoDisclosureNativePolicy(malformed, true), {
      mode: 'standard', collapseTiming: 'completion', collapseAllowed: true,
    })
  }
})

test('the native preference gate waits while loading, follows accepted snapshots and fails closed on a broken form', () => {
  const { autoDisclosureNativeGate } = loadBundle({ hasDocument: false }).plugin.__internals
  let snapshot = { status: 'loading', value: undefined }
  const listeners = new Set()
  const form = {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
  const namespaces = []
  const gate = autoDisclosureNativeGate({ get: (namespace) => { namespaces.push(namespace); return form } })
  assert.deepEqual(namespaces, ['ui-chat'])
  assert.equal(gate.collapseAllowed(), false, 'unknown policy while loading never causes premature collapse')
  let notifications = 0
  const unsubscribe = gate.subscribe(() => { notifications += 1 })
  assert.equal(notifications, 0, 'subscribing does not announce an unchanged loading state')
  const emit = (next) => {
    snapshot = next
    for (const listener of [...listeners]) listener()
  }
  emit({ status: 'ready', value: { transcriptView: 'verbose', collapseTiming: 'completion' } })
  assert.equal(notifications, 0, 'loading→ready with collapse still forbidden is not an effective change')
  assert.equal(gate.collapseAllowed(), false)
  emit({ status: 'ready', value: { transcriptView: 'detailed', collapseTiming: 'next-input' } })
  assert.equal(notifications, 0, 'switching between two suppressing policies does not rescan')
  assert.equal(gate.collapseAllowed(), false)
  emit({ status: 'ready', value: { transcriptView: 'detailed', collapseTiming: 'completion' } })
  assert.equal(notifications, 1, 'the first permissive snapshot notifies the runtime')
  assert.equal(gate.collapseAllowed(), true)
  emit({ status: 'ready', value: { transcriptView: 'compact', collapseTiming: 'completion' } })
  assert.equal(notifications, 1, 'a different permissive mode keeps the same effective permission')
  assert.equal(gate.collapseAllowed(), true)
  emit({ status: 'unavailable', value: { transcriptView: 'verbose', collapseTiming: 'completion' } })
  assert.equal(notifications, 2, 'losing permission notifies once')
  assert.equal(gate.collapseAllowed(), false, 'an unavailable form keeps its last accepted restrictive value')
  emit({ status: 'unavailable', value: undefined })
  assert.equal(notifications, 3, 'falling back to permissive defaults notifies once')
  assert.equal(gate.collapseAllowed(), true, 'an unavailable form with no accepted value falls back to platform defaults')
  unsubscribe()
  assert.equal(listeners.size, 0)
  emit({ status: 'ready', value: { transcriptView: 'verbose', collapseTiming: 'completion' } })
  assert.equal(notifications, 3, 'an unsubscribed listener is not notified')

  assert.equal(autoDisclosureNativeGate(null), null)
  assert.equal(autoDisclosureNativeGate(undefined), null)
  assert.equal(autoDisclosureNativeGate({ get: () => null }), null)
  const rejected = autoDisclosureNativeGate({ get() { throw new Error('not ready') } })
  assert.equal(rejected.collapseAllowed(), false, 'a service that cannot return the form never collapses')
  const malformed = autoDisclosureNativeGate({ get: () => ({}) })
  assert.equal(malformed.collapseAllowed(), false, 'a form without getSnapshot fails closed instead of allowing collapse')
  assert.equal(typeof malformed.subscribe(() => {}), 'function')
  assert.equal(autoDisclosureNativeGate({}).collapseAllowed(), false, 'a present service with no getter never collapses')
  const broken = autoDisclosureNativeGate({
    get: () => ({ getSnapshot() { throw new Error('broken mirror') }, subscribe: () => () => {} }),
  })
  assert.equal(broken.collapseAllowed(), false)
})

test('the native preference gate fails closed on malformed snapshots and recovers on valid updates', () => {
  const { autoDisclosureNativeGate } = loadBundle({ hasDocument: false }).plugin.__internals
  let snapshot = null
  const listeners = new Set()
  let unsubscribed = 0
  const gate = autoDisclosureNativeGate({
    get: () => ({
      getSnapshot: () => snapshot,
      subscribe(listener) {
        listeners.add(listener)
        return () => { listeners.delete(listener); unsubscribed += 1 }
      },
    }),
  })
  let notifications = 0
  const unsubscribe = gate.subscribe(() => { notifications += 1 })
  assert.equal(listeners.size, 1)
  for (const malformed of [null, undefined, {}, 'ready', { status: 'unknown', value: { transcriptView: 'detailed', collapseTiming: 'completion' } }]) {
    snapshot = malformed
    for (const listener of [...listeners]) listener()
    assert.equal(gate.collapseAllowed(), false, `malformed snapshot must not permit collapse: ${JSON.stringify(malformed)}`)
  }
  assert.equal(notifications, 0, 'staying fail-closed emits no spurious permission change')
  snapshot = { status: 'ready', value: { transcriptView: 'standard', collapseTiming: 'completion' } }
  for (const listener of [...listeners]) listener()
  assert.equal(gate.collapseAllowed(), true, 'a valid ready snapshot recovers')
  assert.equal(notifications, 1)
  snapshot = { status: 'unavailable', value: undefined }
  for (const listener of [...listeners]) listener()
  assert.equal(gate.collapseAllowed(), true, 'an unavailable form without an accepted value still uses platform defaults')
  assert.equal(notifications, 1)
  unsubscribe()
  assert.equal(listeners.size, 0)
  assert.equal(unsubscribed, 1)

  // Structural breakage cannot subscribe; read failures remain fail-closed.
  let getterCalls = 0
  const structural = autoDisclosureNativeGate({
    get: () => ({
      getSnapshot: () => ({ status: 'ready', value: { transcriptView: 'detailed', collapseTiming: 'completion' } }),
      subscribe: undefined,
    }),
  })
  assert.equal(structural.collapseAllowed(), true)
  assert.equal(typeof structural.subscribe(() => { getterCalls += 1 }), 'function')
  assert.equal(getterCalls, 0)
  const unavailable = autoDisclosureNativeGate({
    get: () => ({ getSnapshot: () => ({ get status() { throw new Error('broken snapshot') } }) }),
  })
  assert.equal(unavailable.collapseAllowed(), false)

  const hostileService = Object.defineProperty({}, 'get', { get() { throw new Error('hostile getter') } })
  const hostileForm = Object.defineProperty({}, 'getSnapshot', { get() { throw new Error('hostile getter') } })
  const hostileSubscribe = Object.defineProperty({
    getSnapshot: () => ({ status: 'ready', value: { transcriptView: 'detailed', collapseTiming: 'completion' } }),
  }, 'subscribe', { get() { throw new Error('hostile getter') } })
  for (const service of [{ get: () => hostileForm }, { get: () => hostileSubscribe }]) {
    let unsafe
    assert.doesNotThrow(() => { unsafe = autoDisclosureNativeGate(service) }, 'hostile accessors are caught, not thrown')
    assert.equal(unsafe.collapseAllowed(), false, 'hostile accessors fail closed')
    assert.equal(typeof unsafe.subscribe(() => {}), 'function')
  }
  assert.doesNotThrow(() => autoDisclosureNativeGate(hostileService))
  assert.equal(autoDisclosureNativeGate(hostileService).collapseAllowed(), false)

  // Each subscriber owns its own last-seen permission, so a shared form
  // update reaches every listener rather than only the first one.
  snapshot = { status: 'loading', value: undefined }
  const multiListeners = new Set()
  const multi = autoDisclosureNativeGate({
    get: () => ({
      getSnapshot: () => snapshot,
      subscribe(listener) {
        multiListeners.add(listener)
        return () => multiListeners.delete(listener)
      },
    }),
  })
  let firstNotifications = 0
  let secondNotifications = 0
  const firstUnsubscribe = multi.subscribe(() => { firstNotifications += 1 })
  const secondUnsubscribe = multi.subscribe(() => { secondNotifications += 1 })
  snapshot = { status: 'ready', value: { transcriptView: 'standard', collapseTiming: 'completion' } }
  for (const listener of [...multiListeners]) listener()
  assert.deepEqual([firstNotifications, secondNotifications], [1, 1], 'one permission change notifies every subscriber')
  snapshot = { status: 'ready', value: { transcriptView: 'verbose', collapseTiming: 'completion' } }
  for (const listener of [...multiListeners]) listener()
  assert.deepEqual([firstNotifications, secondNotifications], [2, 2])
  firstUnsubscribe()
  secondUnsubscribe()
  assert.equal(multiListeners.size, 0)
})

test('the auto-disclosure runtime keeps owned rows and groups open under a suppressing policy, then collapses them after refresh', async () => {
  const { createAutoDisclosureRuntime } = loadBundle({ hasDocument: false }).plugin.__internals
  const { document, makeRow, makeGroup, FakeElement, FakeMutationObserver } = makeFakeDom()
  const settle = async () => { for (let i = 0; i < 240; i++) await Promise.resolve() }
  let allowed = false
  const think = makeRow({ 'data-variant': 'think', 'data-state': 'running' })
  const group = makeGroup({ live: true })
  const inner = makeRow({ 'data-variant': 'think', 'data-state': 'running' }, { parent: group.root })
  const runtime = createAutoDisclosureRuntime({
    document, MutationObserver: FakeMutationObserver, enabled: true, now: () => 100000,
    defer: (run) => queueMicrotask(run), collapseAllowed: () => allowed,
  })

  await settle()
  assert.equal(think.toggle.getAttribute('aria-expanded'), 'true', 'running Think rows still expand')
  assert.equal(group.button.getAttribute('aria-expanded'), 'true', 'live groups still expand')
  assert.equal(inner.toggle.getAttribute('aria-expanded'), 'true', 'running Think rows inside the group still expand')
  assert.equal(think.clicks, 1)
  assert.equal(group.clicks, 1)
  assert.equal(inner.clicks, 1)

  think.root.setAttribute('data-state', 'ok')
  inner.root.setAttribute('data-state', 'ok')
  group.setLive(false)
  await settle()
  assert.equal(think.toggle.getAttribute('aria-expanded'), 'true', 'settling does not collapse under next-input/verbose')
  assert.equal(inner.toggle.getAttribute('aria-expanded'), 'true')
  assert.equal(group.button.getAttribute('aria-expanded'), 'true')
  assert.deepEqual([think.clicks, inner.clicks, group.clicks], [1, 1, 1], 'no collapse click is dispatched')
  assert.equal(runtime.trackedCount, 3, 'the plugin retains ownership while folding is deferred')
  let thinkReads = 0
  const originalGetAttribute = think.root.getAttribute
  think.root.getAttribute = function trackedRead(...args) {
    thinkReads += 1
    return originalGetAttribute.apply(this, args)
  }
  document.body.append(new FakeElement('div', {}, document))
  await settle()
  assert.equal(thinkReads, 0, 'unrelated mutations do not re-evaluate every tracked item while collapse is suppressed')

  allowed = true
  runtime.refresh()
  await settle()
  assert.equal(think.toggle.getAttribute('aria-expanded'), 'false')
  assert.equal(inner.toggle.getAttribute('aria-expanded'), 'false')
  assert.equal(group.button.getAttribute('aria-expanded'), 'false')
  assert.deepEqual([think.clicks, inner.clicks, group.clicks], [2, 2, 2], 'allowing collapse again closes only owned items')
  assert.equal(runtime.trackedCount, 0)

  allowed = false
  const manual = makeRow({ 'data-variant': 'think', 'data-state': 'running' })
  await settle()
  assert.equal(manual.toggle.getAttribute('aria-expanded'), 'true')
  assert.equal(manual.clicks, 1)
  manual.toggle.click()
  await settle()
  assert.equal(manual.clicks, 2, 'one plugin expand plus the reader manual close')
  manual.root.setAttribute('data-state', 'ok')
  allowed = true
  runtime.refresh()
  await settle()
  assert.equal(manual.toggle.getAttribute('aria-expanded'), 'false')
  assert.equal(manual.clicks, 2, 'manual takeover stays final when collapse becomes allowed again')

  allowed = false
  const hostReset = makeRow({ 'data-variant': 'think', 'data-state': 'running' })
  await settle()
  assert.equal(hostReset.toggle.getAttribute('aria-expanded'), 'true')
  assert.equal(runtime.trackedCount, 1)
  hostReset.root.setAttribute('data-state', 'ok')
  hostReset.setExpanded(false) // the host folds/resets the row on its own schedule
  await settle()
  assert.equal(hostReset.clicks, 1, 'a host reset is not a plugin collapse click')
  assert.equal(hostReset.toggle.getAttribute('aria-expanded'), 'false')
  assert.equal(runtime.trackedCount, 0, 'a row the host reset releases its ownership even while plugin collapse is suppressed')
  runtime.dispose()
})

test('the runtime defers collapses while the native turn is running and folds owned items after it ends', async () => {
  const { createAutoDisclosureRuntime } = loadBundle({ hasDocument: false }).plugin.__internals
  const { document, makeRow, makeGroup, FakeElement, FakeMutationObserver } = makeFakeDom()
  const settle = async () => { for (let i = 0; i < 240; i++) await Promise.resolve() }
  const runningStatus = new FakeElement('div', { 'data-chat-running': 'true', 'data-holding': '' }, document)
  document.body.append(runningStatus)
  const think = makeRow({ 'data-variant': 'think', 'data-state': 'running' })
  const group = makeGroup({ live: true })
  const runtime = createAutoDisclosureRuntime({
    document, MutationObserver: FakeMutationObserver, enabled: true, now: () => 130000,
    defer: (run) => queueMicrotask(run),
  })

  await settle()
  assert.equal(think.toggle.getAttribute('aria-expanded'), 'true', 'running Think rows still expand')
  assert.equal(group.button.getAttribute('aria-expanded'), 'true', 'live groups still expand')
  think.root.setAttribute('data-state', 'ok')
  group.setLive(false)
  await settle()
  assert.deepEqual([think.clicks, group.clicks], [1, 1], 'a finished item is not collapsed mid-turn')
  assert.equal(think.toggle.getAttribute('aria-expanded'), 'true', 'fold room is not requested while output is still arriving')
  assert.equal(group.button.getAttribute('aria-expanded'), 'true')
  assert.equal(runtime.trackedCount, 2, 'ownership is retained for the turn-end fold')

  const next = makeRow({ 'data-variant': 'think', 'data-state': 'running' })
  await settle()
  assert.equal(next.toggle.getAttribute('aria-expanded'), 'true', 'new running rows continue to expand during the turn')
  assert.equal(next.clicks, 1)
  next.root.setAttribute('data-state', 'ok')
  await settle()
  assert.equal(next.clicks, 1, 'the next item waits for the same turn end')
  assert.equal(runtime.trackedCount, 3)

  // The host keeps data-chat-running while holding the settled slot, then
  // unmounts the status through a childList removal when the Turn closes.
  document.body.removeChild(runningStatus)
  await settle()
  assert.deepEqual([think.clicks, group.clicks, next.clicks], [2, 2, 2], 'turn end collapses only plugin-owned items')
  assert.equal(think.toggle.getAttribute('aria-expanded'), 'false')
  assert.equal(group.button.getAttribute('aria-expanded'), 'false')
  assert.equal(next.toggle.getAttribute('aria-expanded'), 'false')
  assert.equal(runtime.trackedCount, 0)
  runtime.dispose()

  // An attribute change is also a valid turn-end signal on hosts that clear
  // the marker in place; the observer must retain data-chat-running in its
  // attributeFilter for this path to reach the runtime.
  const second = makeFakeDom()
  const status = new FakeElement('div', { 'data-chat-running': 'true' }, second.document)
  second.document.body.append(status)
  const row = second.makeRow({ 'data-variant': 'think', 'data-state': 'running' })
  const secondRuntime = createAutoDisclosureRuntime({
    document: second.document, MutationObserver: second.FakeMutationObserver, enabled: true, now: () => 140000,
    defer: (run) => queueMicrotask(run),
  })
  await settle()
  row.root.setAttribute('data-state', 'ok')
  await settle()
  assert.equal(row.clicks, 1, 'attribute-marked turns defer collapse too')
  status.removeAttribute('data-chat-running')
  await settle()
  assert.equal(row.clicks, 2, 'clearing the native attribute triggers the turn-end fold')
  assert.equal(row.toggle.getAttribute('aria-expanded'), 'false')
  secondRuntime.dispose()
})

test('startAutoDisclosure follows accepted ui-chat preferences live and unsubscribes on dispose', async () => {
  const { startAutoDisclosure } = loadBundle({ hasDocument: false }).plugin.__internals
  const { document, makeRow, FakeMutationObserver } = makeFakeDom()
  const settle = async () => { for (let i = 0; i < 240; i++) await Promise.resolve() }
  let snapshot = { status: 'loading', value: undefined }
  const listeners = new Set()
  const configForms = {
    get: (namespace) => {
      assert.equal(namespace, 'ui-chat')
      return {
        getSnapshot: () => snapshot,
        subscribe: (listener) => {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
      }
    },
  }
  const emit = (next) => {
    snapshot = next
    for (const listener of [...listeners]) listener()
  }
  const dispose = startAutoDisclosure({
    document, MutationObserver: FakeMutationObserver, enabled: true, now: () => 110000,
    defer: (run) => queueMicrotask(run), configForms,
  })
  const first = makeRow({ 'data-variant': 'think', 'data-state': 'running' })
  await settle()
  assert.equal(first.toggle.getAttribute('aria-expanded'), 'true', 'expansion works before native preferences arrive')
  first.root.setAttribute('data-state', 'ok')
  await settle()
  assert.equal(first.toggle.getAttribute('aria-expanded'), 'true', 'loading suppresses collapse until policy is known')
  assert.equal(first.clicks, 1)

  emit({ status: 'ready', value: { transcriptView: 'compact', collapseTiming: 'completion' } })
  await settle()
  assert.equal(first.toggle.getAttribute('aria-expanded'), 'false', 'a ready completion policy allows the deferred collapse')
  assert.equal(first.clicks, 2)

  const second = makeRow({ 'data-variant': 'think', 'data-state': 'running' })
  await settle()
  assert.equal(second.toggle.getAttribute('aria-expanded'), 'true')
  emit({ status: 'ready', value: { transcriptView: 'standard', collapseTiming: 'next-input' } })
  second.root.setAttribute('data-state', 'ok')
  await settle()
  assert.equal(second.toggle.getAttribute('aria-expanded'), 'true', 'switching to next-input keeps the owned row open')
  assert.equal(second.clicks, 1)
  emit({ status: 'ready', value: { transcriptView: 'verbose', collapseTiming: 'completion' } })
  await settle()
  assert.equal(second.toggle.getAttribute('aria-expanded'), 'true', 'verbose also keeps it open')
  assert.equal(second.clicks, 1)
  emit({ status: 'ready', value: { transcriptView: 'detailed', collapseTiming: 'completion' } })
  await settle()
  assert.equal(second.toggle.getAttribute('aria-expanded'), 'false', 'a later permissive policy refreshes and collapses it')
  assert.equal(second.clicks, 2)
  assert.equal(listeners.size, 1)
  dispose()
  assert.equal(listeners.size, 0, 'dispose drops the native ConfigForm subscription')
  assert.doesNotThrow(() => dispose())
})

test('startAutoDisclosure fails closed when an optional configForms value is present but malformed', async () => {
  const { startAutoDisclosure } = loadBundle({ hasDocument: false }).plugin.__internals
  const settle = async () => { for (let i = 0; i < 240; i++) await Promise.resolve() }
  for (const configForms of [false, '', 0, {}, { get() { throw new Error('not available') } }]) {
    const { document, makeRow, FakeMutationObserver } = makeFakeDom()
    const row = makeRow({ 'data-variant': 'think', 'data-state': 'running' })
    const dispose = startAutoDisclosure({
      document, MutationObserver: FakeMutationObserver, enabled: true, now: () => 120000,
      defer: (run) => queueMicrotask(run), configForms,
    })
    await settle()
    assert.equal(row.toggle.getAttribute('aria-expanded'), 'true', 'expansion still works with a malformed service')
    row.root.setAttribute('data-state', 'ok')
    await settle()
    assert.equal(row.clicks, 1, `a malformed configForms value ${JSON.stringify(configForms)} must not permit auto-collapse`)
    assert.equal(row.toggle.getAttribute('aria-expanded'), 'true')
    dispose()
  }
})

test('apply obtains configForms and hands it to the auto-disclosure observer for its lifetime', () => {
  const { plugin } = loadBundle({ hasDocument: false })
  const listeners = new Set()
  const configForms = {
    get: (namespace) => {
      assert.equal(namespace, 'ui-chat')
      return {
        getSnapshot: () => ({ status: 'ready', value: { transcriptView: 'verbose', collapseTiming: 'completion' } }),
        subscribe: (listener) => {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
      }
    },
  }
  const { ctx, effects, requested } = applyContext(makeLocale('zh'), { configForms })
  plugin.apply(ctx)
  assert.ok(requested.includes('configForms'))
  assert.equal(listeners.size, 1)
  const effect = effects.find((item) => item.label === 'session-purge: auto-disclosure')
  assert.equal(typeof effect?.dispose, 'function')
  effect.dispose()
  assert.equal(listeners.size, 0)
})

test('the auto-disclosure runtime expands running Think rows, collapses only its own and restores focus', async () => {
  const { createAutoDisclosureRuntime } = loadBundle({ hasDocument: false }).plugin.__internals
  const { document, makeRow, FakeElement, FakeMutationObserver } = makeFakeDom()
  const settle = async () => { for (let i = 0; i < 240; i++) await Promise.resolve() }
  const clock = 100000

  const input = new FakeElement('textarea', {}, document)
  document.body.append(input)
  document.activeElement = input
  // Think rows already on screen before the plugin starts (page load / session
  // switch). `readerOpened` and `history` are the reader's own choices.
  const think = makeRow({ 'data-variant': 'think', 'data-state': 'running' }, { focusOnClick: true })
  const manual = makeRow({ 'data-variant': 'think', 'data-state': 'running' })
  const readerOpened = makeRow({ 'data-variant': 'think', 'data-state': 'running' })
  readerOpened.setExpanded(true)
  const history = makeRow({ 'data-variant': 'think', 'data-state': 'ok' })
  history.setExpanded(true)

  const runtime = createAutoDisclosureRuntime({
    document, MutationObserver: FakeMutationObserver, enabled: true, now: () => clock, defer: (run) => queueMicrotask(run),
  })

  await settle()
  assert.equal(think.toggle.getAttribute('aria-expanded'), 'true', 'a running Think row is expanded at startup')
  assert.equal(think.clicks, 1)
  assert.equal(think.root.getAttribute('data-expanded'), '', 'the Think root mirrors the expanded state')
  assert.equal(manual.toggle.getAttribute('aria-expanded'), 'true')
  assert.equal(manual.clicks, 1)
  assert.equal(readerOpened.toggle.getAttribute('aria-expanded'), 'true')
  assert.equal(readerOpened.clicks, 0, 'a running Think row the reader already opened is left alone')
  assert.equal(history.toggle.getAttribute('aria-expanded'), 'true')
  assert.equal(history.clicks, 0, 'a finished historical row is never clicked')
  assert.equal(document.activeElement, input, 'a click that focuses the row does not steal the composer focus')

  // The reader collapses the running manual Think row by hand: no auto collapse later.
  manual.toggle.click()
  await settle()
  assert.equal(manual.toggle.getAttribute('aria-expanded'), 'false')
  assert.equal(manual.clicks, 2, 'one plugin expand click + one reader click')

  // Everything settles; only untouched Think rows this plugin opened collapse.
  think.root.setAttribute('data-state', 'ok')
  manual.root.setAttribute('data-state', 'ok')
  readerOpened.root.setAttribute('data-state', 'ok')
  history.root.setAttribute('data-state', 'ok')
  await settle()
  assert.equal(think.toggle.getAttribute('aria-expanded'), 'false')
  assert.equal(think.root.getAttribute('data-expanded'), null)
  assert.equal(think.clicks, 2, 'one expand + one collapse click for the untouched Think row')
  assert.equal(manual.toggle.getAttribute('aria-expanded'), 'false')
  assert.equal(manual.clicks, 2, 'the manually touched Think row is not clicked again by the plugin')
  assert.equal(readerOpened.toggle.getAttribute('aria-expanded'), 'true', 'a reader-opened Think row stays open after settling')
  assert.equal(readerOpened.clicks, 0, 'the plugin never collapses a Think row it did not open')
  assert.equal(history.toggle.getAttribute('aria-expanded'), 'true')
  assert.equal(history.clicks, 0)
  assert.equal(document.activeElement, input)

  // Later state noise on settled rows never produces another click.
  think.root.setAttribute('data-state', 'error')
  think.root.setAttribute('data-state', 'ok')
  await settle()
  assert.equal(think.clicks, 2)

  // A row mounted while the observer is live is picked up from the added node.
  const held = makeRow({ 'data-variant': 'think', 'data-state': 'running' })
  await settle()
  assert.equal(held.toggle.getAttribute('aria-expanded'), 'true', 'a newly mounted running row is expanded')
  assert.equal(held.clicks, 1)

  // A header accessory outside the Think row's own control is not a takeover:
  // the click does not toggle the host row, so automatic ownership survives.
  const withAccessory = makeRow({ 'data-variant': 'think', 'data-state': 'running' })
  await settle()
  assert.equal(withAccessory.clicks, 1)
  const headerAccessory = new FakeElement('button', {}, document)
  let accessoryClicks = 0
  headerAccessory.onClick = () => { accessoryClicks += 1 }
  withAccessory.header.append(headerAccessory)
  headerAccessory.click()
  await settle()
  assert.equal(accessoryClicks, 1)
  assert.equal(withAccessory.toggle.getAttribute('aria-expanded'), 'true')
  withAccessory.root.setAttribute('data-state', 'ok')
  await settle()
  assert.equal(withAccessory.toggle.getAttribute('aria-expanded'), 'false', 'an accessory click does not stop the owned collapse')
  assert.equal(withAccessory.clicks, 2)

  // A nested action inside the control that stops propagation never reaches the
  // document takeover listener: the untouched plugin ownership still collapses.
  const withNestedAction = makeRow({ 'data-variant': 'think', 'data-state': 'running' })
  await settle()
  assert.equal(withNestedAction.clicks, 1)
  const nestedAction = new FakeElement('button', {}, document)
  let nestedClicks = 0
  nestedAction.onClick = (event) => { event.stopPropagation(); nestedClicks += 1 }
  withNestedAction.toggle.append(nestedAction)
  nestedAction.click()
  await settle()
  assert.equal(nestedClicks, 1)
  assert.equal(withNestedAction.toggle.getAttribute('aria-expanded'), 'true')
  withNestedAction.root.setAttribute('data-state', 'ok')
  await settle()
  assert.equal(withNestedAction.toggle.getAttribute('aria-expanded'), 'false', 'a stopped nested action does not take the Think row over')
  assert.equal(withNestedAction.clicks, 2)

  // Clicking inside the open content (outside the header) is not a takeover either.
  const contentClicked = makeRow({ 'data-variant': 'think', 'data-state': 'running' })
  await settle()
  assert.equal(contentClicked.clicks, 1)
  const contentButton = new FakeElement('button', {}, document)
  contentClicked.root.append(contentButton)
  contentButton.click()
  await settle()
  assert.equal(contentClicked.toggle.getAttribute('aria-expanded'), 'true')
  contentClicked.root.setAttribute('data-state', 'ok')
  await settle()
  assert.equal(contentClicked.toggle.getAttribute('aria-expanded'), 'false', 'content clicks do not claim the Think header')
  assert.equal(contentClicked.clicks, 2)

  // Real keyboard activation of the Think row control is a takeover: Enter and
  // Space close the running row, and settling later must not click it again.
  for (const key of ['Enter', ' ']) {
    const keyboard = makeRow({ 'data-variant': 'think', 'data-state': 'running' })
    await settle()
    assert.equal(keyboard.toggle.getAttribute('aria-expanded'), 'true')
    const event = {
      type: 'keydown', key, target: keyboard.toggle, currentTarget: keyboard.toggle, defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true }, stopPropagation() {},
    }
    keyboard.toggle.onKeyDown?.(event)
    document.dispatchPhase('keydown', event, false)
    await settle()
    assert.equal(event.defaultPrevented, true, `host handles ${key === ' ' ? 'Space' : key}`)
    assert.equal(keyboard.toggle.getAttribute('aria-expanded'), 'false', 'the reader closed the Think row by keyboard')
    keyboard.root.setAttribute('data-state', 'ok')
    await settle()
    assert.equal(keyboard.toggle.getAttribute('aria-expanded'), 'false', 'the keyboard-touched Think row stays closed')
    assert.equal(keyboard.clicks, 1, 'no automatic collapse or reopen click after keyboard takeover')
  }

  // Turning the switch off stops observation; turning it on rescans running rows.
  // A row that finished while the switch was off is history after re-enabling.
  runtime.setEnabled(false)
  held.root.setAttribute('data-state', 'ok')
  await settle()
  assert.equal(held.toggle.getAttribute('aria-expanded'), 'true', 'nothing collapses while the switch is off')
  assert.equal(held.clicks, 1)
  const late = makeRow({ 'data-variant': 'think', 'data-state': 'running' })
  await settle()
  assert.equal(late.toggle.getAttribute('aria-expanded'), 'false', 'nothing happens while the switch is off')
  assert.equal(late.clicks, 0)
  runtime.setEnabled(true)
  await settle()
  assert.equal(held.toggle.getAttribute('aria-expanded'), 'true', 'a row that settled while off stays expanded after re-enabling')
  assert.equal(held.clicks, 1)
  assert.equal(late.toggle.getAttribute('aria-expanded'), 'true', 're-enabling applies to the rows running now')
  assert.equal(late.clicks, 1)

  // Disposal stops the observer and drops the row's pending collapse.
  runtime.dispose()
  late.root.setAttribute('data-state', 'ok')
  await settle()
  assert.equal(late.toggle.getAttribute('aria-expanded'), 'true')
  assert.equal(late.clicks, 1)
  assert.equal(document.observer, null)
})

test('the auto-disclosure runtime caps retries per row without timer-driven retries', async () => {
  const { createAutoDisclosureRuntime } = loadBundle({ hasDocument: false }).plugin.__internals
  const { document, makeRow, FakeMutationObserver } = makeFakeDom()
  const settle = async () => { for (let i = 0; i < 240; i++) await Promise.resolve() }
  let clock = 50000
  const stubborn = makeRow({ 'data-variant': 'think', 'data-state': 'running' })
  // A host handler that ignores the synthetic click: aria-expanded stays false.
  stubborn.toggle.onClick = () => { stubborn.clicks += 1 }
  const runtime = createAutoDisclosureRuntime({
    document, MutationObserver: FakeMutationObserver, enabled: true, now: () => clock, defer: (run) => queueMicrotask(run),
  })
  const blip = async (state) => { stubborn.root.setAttribute('data-state', state); await settle() }

  await settle()
  assert.equal(stubborn.clicks, 1, 'the first scan tries once')

  // Any state mutation triggers a re-evaluation; within 1 s the same action is
  // throttled, after 1 s it is retried, and after three clicks it stops forever.
  clock += 500
  await blip('preparing')
  assert.equal(stubborn.clicks, 1, 'no retry within one second')
  clock += 600
  await blip('running')
  assert.equal(stubborn.clicks, 2, 'retried after the interval')
  clock += 1000
  await blip('preparing')
  assert.equal(stubborn.clicks, 3, 'third and last attempt')
  clock += 5000
  await blip('running')
  await blip('preparing')
  assert.equal(stubborn.clicks, 3, 'the per-element cap is final')
  runtime.dispose()
})

test('auto-disclosure counts only dispatched clicks and gives collapse its own retry budget', async () => {
  const { createAutoDisclosureRuntime } = loadBundle({ hasDocument: false }).plugin.__internals
  const { document, makeRow, FakeMutationObserver } = makeFakeDom()
  const settle = async () => { for (let i = 0; i < 240; i++) await Promise.resolve() }
  let clock = 70000
  const flaky = makeRow({ 'data-variant': 'think', 'data-state': 'running' })
  let attempts = 0
  // The host ignores the first two expand clicks and honors the third.
  flaky.toggle.onClick = () => {
    attempts += 1
    flaky.clicks += 1
    if (attempts >= 3) flaky.setExpanded(flaky.toggle.getAttribute('aria-expanded') !== 'true')
  }
  const runtime = createAutoDisclosureRuntime({
    document, MutationObserver: FakeMutationObserver, enabled: true, now: () => clock, defer: (run) => queueMicrotask(run),
  })
  await settle()
  assert.equal(flaky.clicks, 1, 'first expand attempt is ignored by the host')
  assert.equal(flaky.toggle.getAttribute('aria-expanded'), 'false')
  clock += 500
  flaky.root.setAttribute('data-state', 'preparing')
  await settle()
  assert.equal(flaky.clicks, 1, 'no retry inside one second')
  clock += 600
  flaky.root.setAttribute('data-state', 'running')
  await settle()
  assert.equal(flaky.clicks, 2, 'second attempt after the interval is still ignored')
  clock += 1000
  flaky.root.setAttribute('data-state', 'preparing')
  await settle()
  assert.equal(flaky.clicks, 3, 'third attempt is honored')
  assert.equal(flaky.toggle.getAttribute('aria-expanded'), 'true')

  // The successful expansion reset the budget: collapse is attempted instead
  // of being starved by the three clicks the expansion already consumed.
  flaky.root.setAttribute('data-state', 'ok')
  await settle()
  assert.equal(flaky.toggle.getAttribute('aria-expanded'), 'false', 'the owned row still collapses after retried expansion')
  assert.equal(flaky.clicks, 4, 'one collapse click after the three expand attempts')

  // A disabled control receives no click; that non-attempt neither burns the
  // budget nor throttles the next mutation.
  const disabled = makeRow({ 'data-variant': 'think', 'data-state': 'running' })
  disabled.toggle.disabled = true
  await settle()
  assert.equal(disabled.clicks, 0, 'a disabled control is not clicked')
  assert.equal(disabled.toggle.getAttribute('aria-expanded'), 'false')
  assert.equal(runtime.trackedCount, 0, 'the untracked row is released after the undeliverable click')
  disabled.toggle.disabled = false
  disabled.root.setAttribute('data-state', 'preparing')
  await settle()
  assert.equal(disabled.clicks, 1, 'the next mutation can click immediately without a burned attempt')
  assert.equal(disabled.toggle.getAttribute('aria-expanded'), 'true')
  disabled.root.setAttribute('data-state', 'ok')
  await settle()
  assert.equal(disabled.toggle.getAttribute('aria-expanded'), 'false')
  assert.equal(disabled.clicks, 2)
  runtime.dispose()
})

test('the auto-disclosure runtime expands live step groups, collapses them when the shimmer goes, and respects manual clicks', async () => {
  const { plugin } = loadBundle({ hasDocument: false })
  const { createAutoDisclosureRuntime, autoDisclosureGroupState } = plugin.__internals
  const { document, makeRow, makeGroup, FakeElement, FakeMutationObserver } = makeFakeDom()
  const settle = async () => { for (let i = 0; i < 240; i++) await Promise.resolve() }
  const clock = 200000

  // Pure header mapping: an active TextShimmer (`data-shimmer`) means live, its
  // absence means settled, and a missing control is not a contract match.
  assert.equal(autoDisclosureGroupState(undefined), null)
  assert.equal(autoDisclosureGroupState({}), null)
  const shimmerProbe = new FakeElement('button', { 'aria-expanded': 'false' }, document)
  assert.equal(autoDisclosureGroupState(shimmerProbe), 'ok', 'no shimmer → settled')
  shimmerProbe.append(new FakeElement('span', { 'data-shimmer': '' }, document))
  assert.equal(autoDisclosureGroupState(shimmerProbe), 'running', 'shimmer inside the header → live')

  const input = new FakeElement('textarea', {}, document)
  document.body.append(input)
  document.activeElement = input
  // Already on screen before the plugin starts (standard work-details mode).
  const live = makeGroup({ live: true, focusOnClick: true })
  const inner = makeRow({ 'data-variant': 'think', 'data-state': 'running' }, { parent: live.root })
  const flat = makeGroup({ flat: true, live: true })
  const history = makeGroup({ live: false })
  history.button.click() // a historical, reader-opened group before the plugin started
  const manual = makeGroup({ live: true })
  const closingByRemoval = makeGroup({ live: true })
  const later = makeGroup({ live: false })

  const runtime = createAutoDisclosureRuntime({
    document, MutationObserver: FakeMutationObserver, enabled: true, now: () => clock, defer: (run) => queueMicrotask(run),
  })

  await settle()
  assert.equal(live.button.getAttribute('aria-expanded'), 'true', 'a live step group is expanded at startup')
  assert.equal(live.clicks, 1)
  assert.equal(inner.toggle.getAttribute('aria-expanded'), 'true', 'the running row inside the group is evaluated too')
  assert.equal(document.activeElement, input, 'the header click focus() is undone; the composer keeps focus')
  assert.deepEqual(live.button.focusCalls[0], { preventScroll: true }, 'the header is pre-focused without scrolling')
  assert.deepEqual(input.focusCalls.at(-1), { preventScroll: true }, 'the restored reader focus does not scroll either')
  assert.equal(flat.button.getAttribute('aria-expanded'), 'false', 'a flat group (data-group-expanded-mode) is skipped')
  assert.equal(flat.clicks, 0)
  assert.equal(history.button.getAttribute('aria-expanded'), 'true', 'a historical reader-opened group is never touched')
  assert.equal(history.clicks, 1, 'only the manual click before the plugin started')
  assert.equal(manual.button.getAttribute('aria-expanded'), 'true')
  assert.equal(closingByRemoval.button.getAttribute('aria-expanded'), 'true')
  assert.equal(later.button.getAttribute('aria-expanded'), 'false', 'a settled group with no shimmer is not opened')
  assert.equal(later.clicks, 0)

  // shimmer appears → the group opens.
  later.setLive(true)
  await settle()
  assert.equal(later.button.getAttribute('aria-expanded'), 'true', 'shimmer appearing opens the group')
  assert.equal(later.clicks, 1)

  // shimmer disappears → the untouched group collapses again.
  later.setLive(false)
  await settle()
  assert.equal(later.button.getAttribute('aria-expanded'), 'false', 'losing the shimmer collapses the group')
  assert.equal(later.clicks, 2)

  // A reader click on the group header takes the group over for good.
  manual.button.click()
  await settle()
  assert.equal(manual.button.getAttribute('aria-expanded'), 'false')
  assert.equal(manual.clicks, 2, 'one plugin expand click + one reader click')
  manual.setLive(false)
  await settle()
  assert.equal(manual.button.getAttribute('aria-expanded'), 'false', 'a manually touched group stays as the reader left it')
  assert.equal(manual.clicks, 2, 'the plugin does not click a touched group again')

  // The inner Think row settles and collapses by the existing row rules.
  inner.root.setAttribute('data-state', 'ok')
  await settle()
  assert.equal(inner.toggle.getAttribute('aria-expanded'), 'false')
  live.setLive(false)
  await settle()
  assert.equal(live.button.getAttribute('aria-expanded'), 'false', 'the untouched live group collapses when it closes')
  assert.equal(live.clicks, 2)
  assert.equal(document.activeElement, input)

  // Removing the whole shimmer span is a pure childList removal (no attribute
  // change): the removed-node path must still enqueue this group.
  closingByRemoval.button.removeChild(closingByRemoval.shimmer)
  await settle()
  assert.equal(closingByRemoval.button.getAttribute('aria-expanded'), 'false', 'a removed shimmer span triggers the collapse')
  assert.equal(closingByRemoval.clicks, 2)

  // A live group mounted later brings its rows along (added-node subtree scan).
  const fresh = makeGroup({ live: true })
  const freshInner = makeRow({ 'data-variant': 'think', 'data-state': 'running' }, { parent: fresh.root })
  await settle()
  assert.equal(fresh.button.getAttribute('aria-expanded'), 'true', 'a newly mounted live group is expanded')
  assert.equal(freshInner.toggle.getAttribute('aria-expanded'), 'true', 'its running row is expanded in the same pass')

  // A flat group's later activity changes never make it a target either.
  flat.setLive(false)
  await settle()
  assert.equal(flat.clicks, 0, 'flat groups stay excluded whatever their shimmer does')
  assert.equal(history.clicks, 1, 'historical groups stay untouched')

  runtime.dispose()
})

test('auto-disclosure opens a live step group and its running Think rows in one pass, without timers or touching tools', async () => {
  const { createAutoDisclosureRuntime } = loadBundle({ hasDocument: false }).plugin.__internals
  const { document, makeRow, makeGroup, FakeMutationObserver } = makeFakeDom()
  const settle = async () => { for (let i = 0; i < 240; i++) await Promise.resolve() }
  const runtime = createAutoDisclosureRuntime({
    document, MutationObserver: FakeMutationObserver, enabled: true, now: () => 700000,
    defer: (run) => queueMicrotask(run),
  })
  await settle()

  // The group and its rows arrive together. No settle barrier or timer delays
  // the inner rows: the same coalesced pass expands the group and each running
  // Think row, while every tool-card shape stays untouched.
  const group = makeGroup({ live: true })
  const first = makeRow({ 'data-variant': 'think', 'data-state': 'running' }, { parent: group.root })
  const second = makeRow({ 'data-variant': 'think', 'data-state': 'running' }, { parent: group.root })
  const tools = [
    makeRow({ 'data-inspect-scope': '', 'data-tool': 'write', 'data-state': 'running' }, { parent: group.root }),
    makeRow({ 'data-inspect-scope': '', 'data-sample': 'bash', 'data-variant': 'bash', 'data-state': 'running' }, { parent: group.root }),
    makeRow({ 'data-program-call': 'read', 'data-state': 'running' }, { parent: group.root }),
  ]
  await settle()

  assert.equal(group.button.getAttribute('aria-expanded'), 'true')
  assert.equal(first.toggle.getAttribute('aria-expanded'), 'true')
  assert.equal(second.toggle.getAttribute('aria-expanded'), 'true')
  assert.deepEqual([group.clicks, first.clicks, second.clicks], [1, 1, 1])
  for (const tool of tools) {
    assert.equal(tool.clicks, 0, 'a running tool inside the group is never clicked')
    assert.equal(tool.toggle.getAttribute('aria-expanded'), 'false')
  }
  assert.equal(runtime.trackedCount, 3, 'only the group and its two Think rows are owned')

  // Once the turn settles, the header and both owned rows close; tools still are not touched.
  group.setLive(false)
  first.root.setAttribute('data-state', 'ok')
  second.root.setAttribute('data-state', 'ok')
  for (const tool of tools) tool.root.setAttribute('data-state', 'ok')
  await settle()
  assert.equal(group.button.getAttribute('aria-expanded'), 'false')
  assert.equal(first.toggle.getAttribute('aria-expanded'), 'false')
  assert.equal(second.toggle.getAttribute('aria-expanded'), 'false')
  assert.deepEqual([group.clicks, first.clicks, second.clicks], [2, 2, 2])
  for (const tool of tools) assert.equal(tool.clicks, 0, 'settling tools still never clicks them')
  assert.equal(runtime.trackedCount, 0)

  // A group containing only tools still opens and closes its own header; its
  // children never become candidates or owned entries.
  const toolOnly = makeGroup({ live: true })
  const child = makeRow({ 'data-tool': 'write', 'data-state': 'running' }, { parent: toolOnly.root })
  await settle()
  assert.equal(toolOnly.button.getAttribute('aria-expanded'), 'true')
  assert.equal(toolOnly.clicks, 1)
  assert.equal(child.clicks, 0)
  assert.equal(runtime.trackedCount, 1)
  toolOnly.setLive(false)
  child.root.setAttribute('data-state', 'ok')
  await settle()
  assert.equal(toolOnly.button.getAttribute('aria-expanded'), 'false')
  assert.deepEqual([toolOnly.clicks, child.clicks], [2, 0])
  assert.equal(runtime.trackedCount, 0)
  runtime.dispose()
})

test('auto-disclosure pre-focuses only step-group headers and still clicks when focus is missing or throws', async () => {
  const { createAutoDisclosureRuntime } = loadBundle({ hasDocument: false }).plugin.__internals
  const { document, makeRow, makeGroup, FakeElement, FakeMutationObserver } = makeFakeDom()
  const settle = async () => { for (let i = 0; i < 240; i++) await Promise.resolve() }
  const clock = 300000
  const input = new FakeElement('textarea', {}, document)
  document.body.append(input)
  document.activeElement = input

  // An ordinary DisclosureRow toggle never focuses itself in the host. The
  // plugin must not pre-focus it: that needless blur→focus pair is what ends
  // an in-progress IME composition.
  const normal = makeRow({ 'data-variant': 'think', 'data-state': 'running' })
  const order = []
  const click = normal.toggle.click.bind(normal.toggle)
  normal.toggle.click = () => { order.push('click'); click() }
  // A future host handler that does focus is still compensated afterwards,
  // without any pre-focus on the plugin's side.
  const hostFocuses = makeRow({ 'data-variant': 'think', 'data-state': 'running' }, { focusOnClick: true })
  // Missing/throwing focus() on an ordinary row is irrelevant: it is never called.
  const withoutFocus = makeRow({ 'data-variant': 'think', 'data-state': 'running' })
  withoutFocus.toggle.focus = undefined
  const throwingFocus = makeRow({ 'data-variant': 'think', 'data-state': 'running' })
  throwingFocus.toggle.focus = () => { throw new Error('focus should not be called on a plain disclosure') }

  // Only the step-group header is pre-focused (its host handler calls
  // focus() before toggling). Missing/throwing focus() must not abort its click.
  const header = makeGroup({ live: true, focusOnClick: false })
  const headerFocus = []
  const rawFocus = header.button.focus.bind(header.button)
  header.button.focus = (options) => {
    headerFocus.push(options?.preventScroll === true ? 'preventScroll' : 'plain')
    rawFocus(options)
  }
  const headerWithoutFocus = makeGroup({ live: true })
  headerWithoutFocus.button.focus = undefined
  const headerThrowing = makeGroup({ live: true })
  headerThrowing.button.focus = () => { throw new Error('focus options unsupported') }

  const runtime = createAutoDisclosureRuntime({
    document, MutationObserver: FakeMutationObserver, enabled: true, now: () => clock, defer: (run) => queueMicrotask(run),
  })
  await settle()

  assert.deepEqual(order, ['click'], 'the ordinary row is clicked with no pre-focus call before it')
  assert.deepEqual(normal.toggle.focusCalls, [], 'an ordinary DisclosureRow control is never focused by the plugin')
  assert.equal(normal.clicks, 1)
  assert.equal(normal.toggle.getAttribute('aria-expanded'), 'true')
  assert.equal(hostFocuses.clicks, 1)
  assert.equal(hostFocuses.toggle.getAttribute('aria-expanded'), 'true')
  assert.deepEqual(hostFocuses.toggle.focusCalls, [undefined], 'only the host handler focused that row')
  assert.deepEqual(withoutFocus.toggle.focusCalls, [], 'focus is not called on a plain disclosure')
  assert.equal(withoutFocus.clicks, 1, 'a control without focus() is still clicked')
  assert.equal(withoutFocus.toggle.getAttribute('aria-expanded'), 'true')
  assert.equal(throwingFocus.clicks, 1, 'a throwing focus() does not abort a plain disclosure click')
  assert.equal(throwingFocus.toggle.getAttribute('aria-expanded'), 'true')

  assert.deepEqual(headerFocus, ['preventScroll'], 'the group header is pre-focused with preventScroll before its click')
  assert.equal(header.button.scrollCalls, 0, 'the preventScroll prefocus makes the host focus() a no-op with no scroll')
  assert.equal(header.clicks, 1)
  assert.equal(header.button.getAttribute('aria-expanded'), 'true')
  assert.equal(headerWithoutFocus.clicks, 1, 'a group header without focus() is still clicked')
  assert.equal(headerWithoutFocus.button.getAttribute('aria-expanded'), 'true')
  assert.equal(headerThrowing.clicks, 1, 'a throwing focus() does not abort a group header click')
  assert.equal(headerThrowing.button.getAttribute('aria-expanded'), 'true')
  assert.deepEqual(
    input.focusCalls,
    [{ preventScroll: true }, { preventScroll: true }],
    'the host-focusing row click and the group header prefocus both restore the composer with preventScroll',
  )
  assert.equal(document.activeElement, input)

  // With no meaningful focus beforehand, the group header the host focused is blurred.
  document.activeElement = document.body
  const fromBody = makeGroup({ live: true, focusOnClick: true })
  await settle()
  assert.equal(fromBody.clicks, 1)
  assert.equal(fromBody.button.getAttribute('aria-expanded'), 'true')
  assert.deepEqual(fromBody.button.focusCalls[0], { preventScroll: true })
  assert.equal(fromBody.button.scrollCalls, 0)
  assert.equal(document.activeElement, document.body, 'with no prior focus the clicked control is blurred')
  runtime.dispose()
})

test('auto-disclosure never clicks or tracks tool-call cards (data-tool, data-sample, data-program-call) in a mixed DOM', async () => {
  const { createAutoDisclosureRuntime, findAutoDisclosureControl } = loadBundle({ hasDocument: false }).plugin.__internals
  const { document, makeRow, makeGroup, FakeElement, FakeMutationObserver } = makeFakeDom()
  const settle = async () => { for (let i = 0; i < 240; i++) await Promise.resolve() }
  const clock = 350000
  const input = new FakeElement('textarea', {}, document)
  document.body.append(input)
  document.activeElement = input

  // Root attributes mirror installed DSH 0.3.0-rc.4 tool views. Every shape is
  // present as a genuinely clickable, running, collapsed DisclosureRow with a
  // complete aria-expanded contract, so the negative result cannot pass just
  // because the fixture lacks tools. skill/present/cordis_define/cua lack
  // data-variant; the bash sample lacks data-tool; generic ToolRow carries both
  // data-inspect-scope and data-tool; ProgramCallRow carries data-program-call.
  const shapes = [
    ['skill', { 'data-inspect-scope': '', 'data-tool': 'skill', 'data-state': 'running' }],
    ['present', { 'data-tool': 'present', 'data-inspect-scope': '', 'data-state': 'running' }],
    ['cordis_define', { 'data-inspect-scope': '', 'data-tool': 'cordis_define', 'data-state': 'running' }],
    ['cua', { 'data-tool': 'cua', 'data-state': 'running' }],
    ['bash sample', { 'data-inspect-scope': '', 'data-sample': 'bash', 'data-variant': 'bash', 'data-state': 'running' }],
    ['generic ToolRow', { 'data-inspect-scope': '', 'data-variant': 'write', 'data-tool': 'write', 'data-state': 'running' }],
    ['ProgramCallRow', { 'data-program-call': 'read', 'data-state': 'running' }],
    ['question leading button', { 'data-inspect-scope': '', 'data-variant': 'others', 'data-tool': 'ask_user_question', 'data-state': 'running' }, { buttonToggle: true }],
  ]
  const rows = shapes.map(([name, attributes, options]) => ({ name, row: makeRow(attributes, options) }))
  // Same data-tool/data-state shape, but CordisCallHeader is never expandable:
  // no DisclosureRow toggle exists, so the card must be left alone.
  const nonCollapsible = makeRow({ 'data-tool': 'cordis_stop', 'data-state': 'running' }, { expandable: false })
  // A tool opened by the host while running and a tool opened by the reader's
  // own click are both outside the plugin's ownership; neither may be collapsed
  // when it settles, and a historical tool stays as the reader left it.
  const hostOpenedTool = makeRow({ 'data-inspect-scope': '', 'data-tool': 'pwsh', 'data-state': 'running' })
  const readerToggledTool = makeRow({ 'data-inspect-scope': '', 'data-variant': 'read', 'data-tool': 'read', 'data-state': 'running' })
  const historicalTool = makeRow({ 'data-tool': 'present', 'data-state': 'ok' })
  historicalTool.setExpanded(true)
  // Non-tool process rows (slash-command status, agent-team command) remain out
  // of scope even though they also have running states and DisclosureRows.
  const commandStatus = makeRow({ 'data-variant': 'others', 'data-state': 'running' })
  const teamCommand = makeRow({ 'data-team-command': '', 'data-state': 'running' })

  // Mixed DOM: a running plugin-owned Think, a reader-opened running Think and
  // a live step group with a running tool inside are evaluated in the same
  // runtime pass as every tool shape above.
  const pluginThink = makeRow({ 'data-variant': 'think', 'data-state': 'running' })
  const readerThink = makeRow({ 'data-variant': 'think', 'data-state': 'running' })
  readerThink.setExpanded(true)
  const group = makeGroup({ live: true })
  const innerTool = makeRow({ 'data-tool': 'write', 'data-state': 'running' }, { parent: group.root })

  // Synthetic overlap nodes combine a Think/group shape with a tool marker.
  // They match the bare candidate selector, but any tool marker must veto the
  // whole auto-disclosure path: no click, no ownership entry and no manual claim.
  const overlaps = [
    ['Think + data-tool', makeRow({ 'data-variant': 'think', 'data-state': 'running', 'data-tool': 'write' })],
    ['Think + data-sample', makeRow({ 'data-variant': 'think', 'data-state': 'running', 'data-sample': 'bash' })],
    ['Think + data-program-call', makeRow({ 'data-variant': 'think', 'data-state': 'running', 'data-program-call': 'read' })],
  ]
  for (const [name, row] of overlaps) {
    assert.equal(findAutoDisclosureControl(row.root), null, `${name} overlap has no automatic disclosure control`)
  }
  const overlapGroup = makeGroup({ live: true })
  overlapGroup.root.setAttribute('data-tool', 'write')
  assert.equal(findAutoDisclosureControl(overlapGroup.root), null, 'a tool-marked step group is rejected too')

  const runtime = createAutoDisclosureRuntime({
    document, MutationObserver: FakeMutationObserver, enabled: true, now: () => clock, defer: (run) => queueMicrotask(run),
  })
  await settle()

  // Positive scope in the same DOM: the owned Think opens and the live step
  // group expands, but nothing else is clicked.
  assert.equal(pluginThink.toggle.getAttribute('aria-expanded'), 'true', 'the running plugin-owned Think row still expands')
  assert.equal(pluginThink.clicks, 1)
  assert.equal(group.button.getAttribute('aria-expanded'), 'true', 'the live step-group header still expands')
  assert.equal(group.clicks, 1)

  // Overlap nodes were in the startup DOM and match the bare selector, yet the
  // tool markers keep every one of them untouched and out of the ownership map.
  for (const [name, row] of overlaps) {
    assert.equal(row.clicks, 0, `${name} overlap is never auto-clicked`)
    assert.equal(row.toggle.getAttribute('aria-expanded'), 'false', `${name} overlap stays collapsed`)
    assert.deepEqual(row.toggle.focusCalls, [], `${name} overlap is never pre-focused`)
  }
  assert.equal(overlapGroup.clicks, 0, 'a tool-marked overlap step group is never auto-clicked')
  assert.equal(overlapGroup.button.getAttribute('aria-expanded'), 'false')

  // Decisive negative regression: every tool variant has 0 clicks, keeps its
  // collapsed aria-expanded=false and is absent from the ownership map.
  for (const { name, row } of rows) {
    assert.equal(row.clicks, 0, `${name} is never clicked while running`)
    assert.equal(row.toggle.getAttribute('aria-expanded'), 'false', `${name} stays collapsed`)
    assert.deepEqual(row.toggle.focusCalls, [], `${name} is never pre-focused`)
  }
  assert.equal(nonCollapsible.clicks, 0, 'a non-expandable tool card is never clicked')
  assert.equal(nonCollapsible.toggle.getAttribute('aria-expanded'), null)
  assert.equal(hostOpenedTool.clicks, 0)
  assert.equal(hostOpenedTool.toggle.getAttribute('aria-expanded'), 'false')
  assert.equal(readerToggledTool.clicks, 0)
  assert.equal(readerToggledTool.toggle.getAttribute('aria-expanded'), 'false')
  assert.equal(historicalTool.clicks, 0)
  assert.equal(historicalTool.toggle.getAttribute('aria-expanded'), 'true', 'a historical reader-opened tool stays open')
  assert.equal(commandStatus.clicks, 0, 'a slash-command status row is not a candidate')
  assert.equal(commandStatus.toggle.getAttribute('aria-expanded'), 'false')
  assert.equal(teamCommand.clicks, 0, 'an agent-team command row is not a candidate')
  assert.equal(teamCommand.toggle.getAttribute('aria-expanded'), 'false')
  assert.equal(innerTool.clicks, 0, 'a tool row inside the expanded group is never clicked')
  assert.equal(innerTool.toggle.getAttribute('aria-expanded'), 'false')
  assert.equal(readerThink.toggle.getAttribute('aria-expanded'), 'true')
  assert.equal(readerThink.clicks, 0)
  assert.equal(runtime.trackedCount, 2, 'only the owned Think row and the live step group are tracked; no tool card is')
  assert.equal(document.activeElement, input, 'neither Think nor group work steals the composer focus')

  // The host itself opens a running tool (no synthetic click from the plugin).
  hostOpenedTool.setExpanded(true)
  // The reader clicks a different running tool's own control.
  readerToggledTool.toggle.click()
  await settle()
  assert.equal(hostOpenedTool.toggle.getAttribute('aria-expanded'), 'true')
  assert.equal(hostOpenedTool.clicks, 0, 'host-opened tool state is not clicked by the plugin')
  assert.equal(readerToggledTool.toggle.getAttribute('aria-expanded'), 'true')
  assert.equal(readerToggledTool.clicks, 1, 'only the reader click reaches that tool')
  assert.equal(runtime.trackedCount, 2, 'tool mutations neither add nor remove plugin-owned entries')

  // A manual click on a tool-marked Think overlap still belongs to the host: it
  // toggles that synthetic row but cannot enter readerOwned or disturb the real
  // Think/group ownership.
  overlaps[0][1].toggle.click()
  await settle()
  assert.equal(overlaps[0][1].clicks, 1, 'the synthetic overlap only sees the reader click')
  assert.equal(overlaps[0][1].toggle.getAttribute('aria-expanded'), 'true')
  assert.equal(runtime.trackedCount, 2, 'a manual overlap click leaves real Think and group ownership untouched')

  // Everything settles. Only the untouched Think row the plugin opened closes;
  // every tool keeps its open or closed state exactly as the host/reader left it.
  for (const { row } of rows) row.root.setAttribute('data-state', 'ok')
  for (const [, row] of overlaps) row.root.setAttribute('data-state', 'ok')
  pluginThink.root.setAttribute('data-state', 'ok')
  readerThink.root.setAttribute('data-state', 'ok')
  hostOpenedTool.root.setAttribute('data-state', 'ok')
  readerToggledTool.root.setAttribute('data-state', 'ok')
  historicalTool.root.setAttribute('data-state', 'error')
  historicalTool.root.setAttribute('data-state', 'ok')
  await settle()
  assert.equal(pluginThink.toggle.getAttribute('aria-expanded'), 'false', 'the plugin-owned settled Think row collapses')
  assert.equal(pluginThink.clicks, 2)
  assert.equal(readerThink.toggle.getAttribute('aria-expanded'), 'true', 'a reader-opened Think row is not collapsed')
  assert.equal(readerThink.clicks, 0)
  for (const { name, row } of rows) {
    assert.equal(row.clicks, 0, `${name} is still never clicked after settling`)
    assert.equal(row.toggle.getAttribute('aria-expanded'), 'false', `${name} stays exactly as it was left`)
  }
  assert.equal(nonCollapsible.clicks, 0)
  assert.equal(nonCollapsible.toggle.getAttribute('aria-expanded'), null)
  assert.equal(hostOpenedTool.clicks, 0)
  assert.equal(hostOpenedTool.toggle.getAttribute('aria-expanded'), 'true', 'a tool the host opened while running stays open')
  assert.equal(readerToggledTool.clicks, 1, 'the plugin never adds a collapse click to a tool the reader opened')
  assert.equal(readerToggledTool.toggle.getAttribute('aria-expanded'), 'true', 'a tool the reader opened stays open after settling')
  assert.equal(historicalTool.clicks, 0)
  assert.equal(historicalTool.toggle.getAttribute('aria-expanded'), 'true')
  assert.equal(commandStatus.clicks, 0)
  assert.equal(teamCommand.clicks, 0)
  assert.equal(innerTool.clicks, 0)
  assert.equal(innerTool.toggle.getAttribute('aria-expanded'), 'false')
  assert.equal(overlaps[0][1].clicks, 1)
  assert.equal(overlaps[0][1].toggle.getAttribute('aria-expanded'), 'true', 'the manually opened overlap is not auto-collapsed')
  for (const [name, row] of overlaps.slice(1)) {
    assert.equal(row.clicks, 0, `${name} overlap is still never clicked after settling`)
    assert.equal(row.toggle.getAttribute('aria-expanded'), 'false')
  }
  assert.equal(overlapGroup.clicks, 0, 'the tool-marked overlap group is still ignored after real tools settle')
  assert.equal(overlapGroup.button.getAttribute('aria-expanded'), 'false')
  assert.equal(runtime.trackedCount, 1, 'after the owned Think settles only the still-live step group remains tracked')

  // When the group closes, only the header is clicked shut; the tool inside is
  // not tracked or clicked, and no tool state changes are required for that.
  group.setLive(false)
  await settle()
  assert.equal(group.button.getAttribute('aria-expanded'), 'false')
  assert.equal(group.clicks, 2)
  assert.equal(innerTool.clicks, 0)
  assert.equal(innerTool.toggle.getAttribute('aria-expanded'), 'false')
  assert.equal(overlaps[0][1].clicks, 1)
  assert.equal(overlaps[1][1].clicks, 0)
  assert.equal(overlaps[2][1].clicks, 0)
  assert.equal(overlapGroup.clicks, 0)
  assert.equal(runtime.trackedCount, 0)
  runtime.dispose()
})

test('auto-disclosure defers clicks and focus changes during IME composition, then rescans in one task after compositionend', async () => {
  const { createAutoDisclosureRuntime } = loadBundle({ hasDocument: false }).plugin.__internals
  const { document, makeRow, makeGroup, FakeElement, FakeMutationObserver } = makeFakeDom()
  const settle = async () => { for (let i = 0; i < 240; i++) await Promise.resolve() }
  const clock = 400000
  const input = new FakeElement('textarea', {}, document)
  document.body.append(input)
  document.activeElement = input
  // `deferTask` models the browser's next macrotask. Microtasks alone are not
  // enough: real event dispatch can run them before the composer's own
  // compositionend handlers, so this runtime must keep automatic work blocked
  // until the explicit task is released.
  const postEventTasks = []
  const runPostEventTask = async () => {
    const run = postEventTasks.shift()
    assert.equal(typeof run, 'function', 'one post-composition task must be queued')
    run()
    await settle()
  }
  const runtime = createAutoDisclosureRuntime({
    document, MutationObserver: FakeMutationObserver, enabled: true, now: () => clock,
    defer: (run) => queueMicrotask(run),
    deferTask: (run) => { postEventTasks.push(run) },
  })
  await settle()

  // Rows becoming active while composing are queued without any click or
  // focus move. Even after compositionend and all microtasks have drained,
  // the pending work stays blocked until the one-shot macrotask runs.
  document.dispatch('compositionstart', input)
  const running = makeRow({ 'data-variant': 'think', 'data-state': 'running' })
  const freshGroup = makeGroup({ live: true, focusOnClick: true })
  await settle()
  assert.deepEqual([running.clicks, freshGroup.clicks], [0, 0], 'no click while composing')
  assert.deepEqual(freshGroup.button.focusCalls, [], 'the group header is not pre-focused while composing')
  assert.equal(input.blurCalls, 0)
  assert.equal(document.activeElement, input)

  document.dispatch('compositionend', input)
  await settle()
  assert.deepEqual([running.clicks, freshGroup.clicks], [0, 0], 'microtasks after compositionend must not click early')
  assert.equal(running.toggle.getAttribute('aria-expanded'), 'false')
  assert.equal(postEventTasks.length, 1)
  assert.deepEqual(freshGroup.button.focusCalls, [])
  await runPostEventTask()
  assert.equal(running.toggle.getAttribute('aria-expanded'), 'true')
  assert.equal(freshGroup.button.getAttribute('aria-expanded'), 'true')
  assert.deepEqual([running.clicks, freshGroup.clicks], [1, 1])
  assert.equal(document.activeElement, input, 'focus returns to the composer after the deferred group click')

  // Already-owned items also wait to collapse; a long composition keeps them open.
  document.dispatch('compositionstart', input)
  running.root.setAttribute('data-state', 'ok')
  freshGroup.setLive(false)
  await settle()
  assert.deepEqual([running.clicks, freshGroup.clicks], [1, 1], 'no collapse while composing')
  assert.equal(running.toggle.getAttribute('aria-expanded'), 'true')
  assert.equal(freshGroup.button.getAttribute('aria-expanded'), 'true')
  assert.equal(document.activeElement, input)
  document.dispatch('compositionend', input)
  await settle()
  assert.deepEqual([running.clicks, freshGroup.clicks], [1, 1], 'collapse also waits for the post-event task')
  await runPostEventTask()
  assert.deepEqual([running.clicks, freshGroup.clicks], [2, 2])
  assert.equal(running.toggle.getAttribute('aria-expanded'), 'false')
  assert.equal(freshGroup.button.getAttribute('aria-expanded'), 'false')
  assert.equal(document.activeElement, input)

  // A new composition before the previous end task runs makes that task stale:
  // it must not clear the new composition's block or click the queued rows.
  document.dispatch('compositionstart', input)
  const beforeRestart = makeRow({ 'data-variant': 'think', 'data-state': 'running' })
  await settle()
  document.dispatch('compositionend', input)
  await settle()
  assert.equal(postEventTasks.length, 1)
  const staleTask = postEventTasks.shift()
  document.dispatch('compositionstart', input)
  const afterRestart = makeRow({ 'data-variant': 'think', 'data-state': 'running' })
  await settle()
  staleTask()
  await settle()
  assert.deepEqual([beforeRestart.clicks, afterRestart.clicks], [0, 0], 'a stale task cannot release the new composition')
  document.dispatch('compositionend', input)
  await settle()
  assert.deepEqual([beforeRestart.clicks, afterRestart.clicks], [0, 0])
  assert.equal(postEventTasks.length, 1)
  await runPostEventTask()
  assert.deepEqual([beforeRestart.clicks, afterRestart.clicks], [1, 1])
  assert.equal(document.activeElement, input)

  // Disabling during a composition clears pending ownership, while passive
  // listeners keep the real IME state. Re-enabling before compositionend must
  // still wait for both compositionend and its task.
  document.dispatch('compositionstart', input)
  const resumed = makeRow({ 'data-variant': 'think', 'data-state': 'running' })
  await settle()
  assert.equal(resumed.clicks, 0)
  runtime.setEnabled(false)
  runtime.setEnabled(true)
  await settle()
  assert.equal(resumed.clicks, 0, 're-enabling mid-composition does not click early')
  assert.equal(resumed.toggle.getAttribute('aria-expanded'), 'false')
  assert.equal(postEventTasks.length, 0)
  document.dispatch('compositionend', input)
  await settle()
  assert.equal(resumed.clicks, 0)
  await runPostEventTask()
  assert.equal(resumed.clicks, 1)
  assert.equal(resumed.toggle.getAttribute('aria-expanded'), 'true')
  assert.equal(document.activeElement, input)
  runtime.dispose()

  // Exercise the default post-composition task against a real macrotask.
  const realtime = makeFakeDom()
  const realtimeInput = new FakeElement('textarea', {}, realtime.document)
  realtime.document.body.append(realtimeInput)
  realtime.document.activeElement = realtimeInput
  const realtimeRuntime = createAutoDisclosureRuntime({
    document: realtime.document, MutationObserver: realtime.FakeMutationObserver, enabled: true,
  })
  await settle()
  realtime.document.dispatch('compositionstart', realtimeInput)
  const realtimeRow = realtime.makeRow({ 'data-variant': 'think', 'data-state': 'running' })
  await settle()
  assert.equal(realtimeRow.clicks, 0)
  realtime.document.dispatch('compositionend', realtimeInput)
  await settle()
  assert.equal(realtimeRow.clicks, 0, 'the default scheduler also waits beyond microtasks')
  await new Promise((resolve) => { setTimeout(resolve, 5) })
  await settle()
  assert.equal(realtimeRow.clicks, 1)
  assert.equal(realtimeRow.toggle.getAttribute('aria-expanded'), 'true')
  assert.equal(realtime.document.activeElement, realtimeInput)
  realtimeRuntime.dispose()
})

test('auto-disclosure respects manual choices made while the switch is off', async () => {
  const { createAutoDisclosureRuntime } = loadBundle({ hasDocument: false }).plugin.__internals
  const { document, makeRow, FakeMutationObserver } = makeFakeDom()
  const settle = async () => { for (let i = 0; i < 240; i++) await Promise.resolve() }
  const clock = 415000
  const runtime = createAutoDisclosureRuntime({
    document, MutationObserver: FakeMutationObserver, enabled: true, now: () => clock, defer: (run) => queueMicrotask(run),
  })
  await settle()

  // Plugin-opened row: the reader collapses it while the switch is off. It
  // must not be reopened on re-enable nor collapsed later as plugin-owned.
  const closedWhileOff = makeRow({ 'data-variant': 'think', 'data-state': 'running' })
  await settle()
  assert.equal(closedWhileOff.toggle.getAttribute('aria-expanded'), 'true')
  assert.equal(closedWhileOff.clicks, 1)
  runtime.setEnabled(false)
  closedWhileOff.toggle.click()
  await settle()
  assert.equal(closedWhileOff.toggle.getAttribute('aria-expanded'), 'false')
  assert.equal(closedWhileOff.clicks, 2, 'one plugin expand + one reader click while off')
  runtime.setEnabled(true)
  await settle()
  assert.equal(closedWhileOff.toggle.getAttribute('aria-expanded'), 'false', 're-enabling does not reopen a row the reader closed while off')
  assert.equal(closedWhileOff.clicks, 2)
  closedWhileOff.root.setAttribute('data-state', 'ok')
  await settle()
  assert.equal(closedWhileOff.toggle.getAttribute('aria-expanded'), 'false')
  assert.equal(closedWhileOff.clicks, 2)

  // Reader closes then reopens a plugin-opened row while off: on re-enable it
  // is open by the reader's choice and must not be auto-collapsed at settle.
  const reopenedWhileOff = makeRow({ 'data-variant': 'think', 'data-state': 'running' })
  await settle()
  assert.equal(reopenedWhileOff.toggle.getAttribute('aria-expanded'), 'true')
  runtime.setEnabled(false)
  reopenedWhileOff.toggle.click()
  reopenedWhileOff.toggle.click()
  await settle()
  assert.equal(reopenedWhileOff.toggle.getAttribute('aria-expanded'), 'true')
  assert.equal(reopenedWhileOff.clicks, 3)
  runtime.setEnabled(true)
  await settle()
  reopenedWhileOff.root.setAttribute('data-state', 'ok')
  await settle()
  assert.equal(reopenedWhileOff.toggle.getAttribute('aria-expanded'), 'true', 'a reader-reopened row stays open after it settles')
  assert.equal(reopenedWhileOff.clicks, 3, 'no automatic collapse click on a manually reopened row')

  // A row first seen while off: the reader opens then deliberately closes it.
  // Re-enabling must not auto-expand it again.
  runtime.setEnabled(false)
  const freshWhileOff = makeRow({ 'data-variant': 'think', 'data-state': 'running' })
  freshWhileOff.toggle.click()
  freshWhileOff.toggle.click()
  await settle()
  assert.equal(freshWhileOff.toggle.getAttribute('aria-expanded'), 'false')
  assert.equal(freshWhileOff.clicks, 2)
  runtime.setEnabled(true)
  await settle()
  assert.equal(freshWhileOff.toggle.getAttribute('aria-expanded'), 'false', 'a row the reader left closed while off is not auto-expanded on re-enable')
  assert.equal(freshWhileOff.clicks, 2)
  runtime.dispose()
})

test('auto-disclosure keeps an expanded row or group open while keyboard focus is inside its content', async () => {
  const { createAutoDisclosureRuntime } = loadBundle({ hasDocument: false }).plugin.__internals
  const { document, makeRow, makeGroup, FakeElement, FakeMutationObserver } = makeFakeDom()
  const settle = async () => { for (let i = 0; i < 240; i++) await Promise.resolve() }
  const clock = 425000
  const input = new FakeElement('textarea', {}, document)
  document.body.append(input)
  document.activeElement = input
  const runtime = createAutoDisclosureRuntime({
    document, MutationObserver: FakeMutationObserver, enabled: true, now: () => clock, defer: (run) => queueMicrotask(run),
  })
  await settle()
  const row = makeRow({ 'data-variant': 'think', 'data-state': 'running' })
  const group = makeGroup({ live: true, focusOnClick: true })
  await settle()
  assert.equal(row.toggle.getAttribute('aria-expanded'), 'true')
  assert.equal(group.button.getAttribute('aria-expanded'), 'true')

  // The reader tabbed into a control inside the open body without clicking
  // or pressing a key on the disclosure header: no touched flag yet.
  const rowBodyButton = new FakeElement('button', {}, document)
  row.root.children[0].append(rowBodyButton)
  rowBodyButton.focus()
  assert.equal(document.activeElement, rowBodyButton)
  row.root.setAttribute('data-state', 'ok')
  await settle()
  assert.equal(row.toggle.getAttribute('aria-expanded'), 'true', 'the row is not collapsed out from under keyboard focus')
  assert.equal(row.clicks, 1, 'the plugin issues no collapse click while focus is in the body')
  assert.equal(document.activeElement, rowBodyButton, 'the focused body control stays focused')
  assert.equal(runtime.trackedCount, 1, 'the finished row is released from tracked; only the live group remains')

  const groupBodyButton = new FakeElement('button', {}, document)
  group.root.append(groupBodyButton)
  groupBodyButton.focus()
  assert.equal(document.activeElement, groupBodyButton)
  group.setLive(false)
  await settle()
  assert.equal(group.button.getAttribute('aria-expanded'), 'true', 'the group is not collapsed out from under keyboard focus')
  assert.equal(group.clicks, 1)
  assert.equal(document.activeElement, groupBodyButton)
  assert.equal(runtime.trackedCount, 0)

  // A later manual header click still belongs to the reader (and closes it).
  row.toggle.click()
  await settle()
  assert.equal(row.toggle.getAttribute('aria-expanded'), 'false')
  assert.equal(row.clicks, 2)
  runtime.dispose()
})

test('auto-disclosure releases tracked rows on removal-only mutations, including whole detached wrappers', async () => {
  const { createAutoDisclosureRuntime } = loadBundle({ hasDocument: false }).plugin.__internals
  const { document, makeRow, FakeElement, FakeMutationObserver } = makeFakeDom()
  const settle = async () => { for (let i = 0; i < 240; i++) await Promise.resolve() }
  const clock = 450000
  const runtime = createAutoDisclosureRuntime({
    document, MutationObserver: FakeMutationObserver, enabled: true, now: () => clock, defer: (run) => queueMicrotask(run),
  })
  await settle()
  assert.equal(runtime.trackedCount, 0)

  // Finished history never gets a strong tracked entry in the first place.
  const history = makeRow({ 'data-variant': 'think', 'data-state': 'ok' })
  history.setExpanded(true)
  await settle()
  assert.equal(history.clicks, 0)
  assert.equal(runtime.trackedCount, 0, 'settled historical rows never enter the tracked Map')

  // Rows mounted inside a wrapper: the removal batch adds no candidate node,
  // so only the removedNodes path can release the strong tracked entries.
  const wrapper = new FakeElement('div', {}, document)
  const think = makeRow({ 'data-variant': 'think', 'data-state': 'running' }, { parent: wrapper })
  const secondThink = makeRow({ 'data-variant': 'think', 'data-state': 'running' }, { parent: wrapper })
  document.body.append(wrapper)
  await settle()
  assert.equal(runtime.trackedCount, 2)
  assert.equal(think.toggle.getAttribute('aria-expanded'), 'true')
  assert.equal(secondThink.toggle.getAttribute('aria-expanded'), 'true')
  document.body.removeChild(wrapper)
  await settle()
  assert.equal(runtime.trackedCount, 0, 'removing the wrapper drops both tracked descendants immediately')

  // A tracked candidate removed as the root of the removal batch is dropped too.
  const direct = makeRow({ 'data-variant': 'think', 'data-state': 'running' })
  await settle()
  assert.equal(runtime.trackedCount, 1)
  document.body.removeChild(direct.root)
  await settle()
  assert.equal(runtime.trackedCount, 0)

  // A running row is tracked only while it needs ownership; the successful
  // automatic collapse releases it as well.
  const ephemeral = makeRow({ 'data-variant': 'think', 'data-state': 'running' })
  await settle()
  assert.equal(runtime.trackedCount, 1)
  ephemeral.root.setAttribute('data-state', 'ok')
  await settle()
  assert.equal(ephemeral.toggle.getAttribute('aria-expanded'), 'false')
  assert.equal(ephemeral.clicks, 2)
  assert.equal(runtime.trackedCount, 0, 'a settled and collapsed row is released from tracked')

  const last = makeRow({ 'data-variant': 'think', 'data-state': 'running' })
  await settle()
  assert.equal(runtime.trackedCount, 1)
  runtime.dispose()
  assert.equal(runtime.trackedCount, 0, 'dispose still clears everything')
})

test('late host commits keep ownership, collapse retries are throttled and capped, and a reset releases tracked state', async () => {
  const { createAutoDisclosureRuntime } = loadBundle({ hasDocument: false }).plugin.__internals
  const { document, makeRow, FakeMutationObserver } = makeFakeDom()
  const settle = async () => { for (let i = 0; i < 240; i++) await Promise.resolve() }
  let clock = 800000
  const row = makeRow({ 'data-variant': 'think', 'data-state': 'running' })
  // React may commit the aria attribute later than the click handler returns.
  // This handler only records the dispatched click; the test commits the state.
  row.toggle.onClick = () => { row.clicks += 1 }
  const runtime = createAutoDisclosureRuntime({
    document, MutationObserver: FakeMutationObserver, enabled: true, now: () => clock,
    defer: (run) => queueMicrotask(run),
  })
  await settle()
  assert.deepEqual([row.clicks, row.toggle.getAttribute('aria-expanded')], [1, 'false'])
  assert.equal(runtime.trackedCount, 1, 'the pending expansion keeps ownership until the host commits')

  row.toggle.setAttribute('aria-expanded', 'true')
  await settle()
  assert.equal(runtime.trackedCount, 1, 'the late expansion commit confirms ownership')
  row.root.setAttribute('data-state', 'ok')
  await settle()
  assert.deepEqual([row.clicks, row.toggle.getAttribute('aria-expanded')], [2, 'true'])
  assert.equal(runtime.trackedCount, 1, 'the uncommitted collapse remains owned')

  // Inside the one-second same-action window, host mutations do not retry.
  clock += 500
  row.root.setAttribute('data-expanded', '')
  await settle()
  assert.equal(row.clicks, 2)
  // After the window, each new settling mutation permits another bounded attempt.
  clock += 600
  row.root.setAttribute('data-state', 'error')
  await settle()
  assert.equal(row.clicks, 3)
  clock += 1000
  row.root.setAttribute('data-state', 'stopped')
  await settle()
  assert.equal(row.clicks, 4)
  assert.equal(runtime.trackedCount, 0, 'the final unconfirmed collapse attempt releases ownership')
  clock += 500
  row.root.setAttribute('data-state', 'ok')
  await settle()
  assert.equal(row.clicks, 4, 'no fourth collapse attempt within the cooldown')
  clock += 5000
  row.root.setAttribute('data-state', 'error')
  await settle()
  assert.equal(row.clicks, 4, 'three collapse attempts exhaust the retry budget')

  row.toggle.setAttribute('aria-expanded', 'false')
  await settle()
  assert.deepEqual([row.clicks, runtime.trackedCount], [4, 0], 'the late collapse commit releases ownership')
  runtime.dispose()
})

test('an ignored expansion is bounded across mutations, forgotten weakly, and never becomes owned by a late commit', async () => {
  const { createAutoDisclosureRuntime } = loadBundle({ hasDocument: false }).plugin.__internals
  const { document, makeRow, FakeMutationObserver } = makeFakeDom()
  const settle = async () => { for (let i = 0; i < 240; i++) await Promise.resolve() }
  let clock = 900000
  const row = makeRow({ 'data-variant': 'think', 'data-state': 'running' })
  row.toggle.onClick = () => { row.clicks += 1 }
  const runtime = createAutoDisclosureRuntime({
    document, MutationObserver: FakeMutationObserver, enabled: true, now: () => clock,
    defer: (run) => queueMicrotask(run),
  })
  await settle()
  assert.deepEqual([row.clicks, runtime.trackedCount], [1, 1])
  clock += 1000
  row.root.setAttribute('data-state', 'preparing')
  await settle()
  assert.deepEqual([row.clicks, runtime.trackedCount], [2, 1])
  clock += 1000
  row.root.setAttribute('data-state', 'running')
  await settle()
  assert.deepEqual([row.clicks, runtime.trackedCount], [3, 0], 'the third ignored attempt is terminal')
  clock += 10000
  row.root.setAttribute('data-state', 'preparing')
  row.root.setAttribute('data-state', 'running')
  await settle()
  assert.equal(row.clicks, 3, 'later mutations do not start a fresh retry cycle')

  // A host commit arriving after the budget is gone cannot manufacture ownership.
  row.toggle.setAttribute('aria-expanded', 'true')
  row.root.setAttribute('data-state', 'ok')
  await settle()
  assert.deepEqual([row.clicks, runtime.trackedCount], [3, 0])
  assert.equal(row.toggle.getAttribute('aria-expanded'), 'true')
  runtime.dispose()
})

test('losing the candidate, Think or group contract releases tracked ownership immediately', async () => {
  const { createAutoDisclosureRuntime } = loadBundle({ hasDocument: false }).plugin.__internals
  const { document, makeRow, makeGroup, FakeMutationObserver } = makeFakeDom()
  const settle = async () => { for (let i = 0; i < 240; i++) await Promise.resolve() }
  let clock = 950000
  const runtime = createAutoDisclosureRuntime({
    document, MutationObserver: FakeMutationObserver, enabled: true, now: () => clock,
    defer: (run) => queueMicrotask(run),
  })
  await settle()

  const markedTool = makeRow({ 'data-variant': 'think', 'data-state': 'running' })
  const losesState = makeRow({ 'data-variant': 'think', 'data-state': 'running' })
  const losesControl = makeRow({ 'data-variant': 'think', 'data-state': 'running' })
  const flatGroup = makeGroup({ live: true })
  await settle()
  assert.equal(runtime.trackedCount, 4)
  assert.deepEqual([markedTool, losesState, losesControl, flatGroup].map((item) => item.clicks), [1, 1, 1, 1])

  // A later tool marker, a missing state or an unreadable control each veto
  // the row; a live group that becomes flat is no longer a candidate.
  markedTool.root.setAttribute('data-tool', 'write')
  losesState.root.removeAttribute('data-state')
  losesControl.toggle.setAttribute('aria-expanded', 'mixed')
  flatGroup.root.setAttribute('data-group-expanded-mode', '')
  await settle()
  assert.equal(runtime.trackedCount, 0)
  for (const row of [markedTool, losesState, losesControl]) row.root.setAttribute('data-state', 'ok')
  flatGroup.setLive(false)
  await settle()
  assert.deepEqual(
    [markedTool, losesState, losesControl, flatGroup].map((item) => item.clicks),
    [1, 1, 1, 1],
    'released rows are never clicked again as owned items',
  )
  runtime.dispose()
})

test('focus is restored when a group header handler throws after taking focus', async () => {
  const { createAutoDisclosureRuntime } = loadBundle({ hasDocument: false }).plugin.__internals
  const { document, makeGroup, FakeElement, FakeMutationObserver } = makeFakeDom()
  const settle = async () => { for (let i = 0; i < 240; i++) await Promise.resolve() }
  const input = new FakeElement('textarea', {}, document)
  document.body.append(input)
  document.activeElement = input
  const group = makeGroup({ live: true, focusOnClick: false })
  let hostCalls = 0
  group.button.onClick = () => {
    hostCalls += 1
    group.button.focus()
    throw new Error('host handler failed after moving focus')
  }
  const runtime = createAutoDisclosureRuntime({
    document, MutationObserver: FakeMutationObserver, enabled: true, now: () => 990000,
    defer: (run) => queueMicrotask(run),
  })
  await settle()
  assert.equal(hostCalls, 1)
  assert.equal(document.activeElement, input, 'the composer receives focus back despite the host exception')
  assert.equal(runtime.trackedCount, 0, 'a failed click is never recorded as ownership')
  runtime.dispose()
})

test('the native preference gate shares one subscription and re-reads snapshots changed while nobody listened', () => {
  const { autoDisclosureNativeGate } = loadBundle({ hasDocument: false }).plugin.__internals
  let snapshot = { status: 'loading', value: undefined }
  let nativeSubscriptions = 0
  let nativeUnsubscriptions = 0
  const nativeListeners = new Set()
  const gate = autoDisclosureNativeGate({
    get: (namespace) => {
      assert.equal(namespace, 'ui-chat')
      return {
        getSnapshot: () => snapshot,
        subscribe(listener) {
          nativeSubscriptions += 1
          nativeListeners.add(listener)
          return () => {
            nativeUnsubscriptions += 1
            nativeListeners.delete(listener)
          }
        },
      }
    },
  })
  const emit = (next) => {
    snapshot = next
    for (const listener of [...nativeListeners]) listener()
  }
  let first = 0
  let second = 0
  const offFirst = gate.subscribe(() => { first += 1 })
  const offSecond = gate.subscribe(() => { second += 1 })
  assert.equal(nativeSubscriptions, 1, 'both listeners share one native ConfigForm subscription')
  assert.equal(gate.collapseAllowed(), false)

  emit({ status: 'ready', value: { transcriptView: 'detailed', collapseTiming: 'completion' } })
  emit({ status: 'ready', value: { transcriptView: 'compact', collapseTiming: 'completion' } })
  assert.deepEqual([first, second], [1, 1], 'only a change in effective permission notifies')
  emit({ status: 'ready', value: { transcriptView: 'verbose', collapseTiming: 'completion' } })
  assert.deepEqual([first, second], [2, 2])
  offFirst()
  offFirst()
  assert.equal(nativeUnsubscriptions, 0, 'one remaining listener keeps the native subscription')
  emit({ status: 'ready', value: { transcriptView: 'detailed', collapseTiming: 'completion' } })
  assert.deepEqual([first, second], [2, 3], 'a removed listener is not called again')
  offSecond()
  assert.equal(nativeUnsubscriptions, 1)
  assert.equal(nativeListeners.size, 0)

  // Gap 1 (allowed -> denied): ConfigForm emits nothing without listeners.
  snapshot = { status: 'ready', value: { transcriptView: 'verbose', collapseTiming: 'completion' } }
  let third = 0
  const offThird = gate.subscribe(() => { third += 1 })
  assert.equal(nativeSubscriptions, 2, 'a later listener reconnects the native subscription')
  assert.equal(gate.collapseAllowed(), false, 're-subscribing re-reads the now restrictive snapshot')
  assert.equal(third, 1, 'the new subscriber is notified of the effective change it missed')
  emit({ status: 'ready', value: { transcriptView: 'detailed', collapseTiming: 'completion' } })
  assert.equal(gate.collapseAllowed(), true)
  assert.equal(third, 2)
  offThird()
  assert.equal(nativeUnsubscriptions, 2)
  assert.equal(nativeListeners.size, 0)

  // Gap 2 (allowed -> denied to next-input), then Gap 3 (denied -> allowed).
  snapshot = { status: 'ready', value: { transcriptView: 'detailed', collapseTiming: 'next-input' } }
  let fourth = 0
  const offFourth = gate.subscribe(() => { fourth += 1 })
  assert.equal(nativeSubscriptions, 3)
  assert.equal(gate.collapseAllowed(), false)
  assert.equal(fourth, 1)
  offFourth()
  assert.equal(nativeUnsubscriptions, 3)
  assert.equal(nativeListeners.size, 0)

  snapshot = { status: 'ready', value: { transcriptView: 'detailed', collapseTiming: 'completion' } }
  let fifth = 0
  const offFifth = gate.subscribe(() => { fifth += 1 })
  assert.equal(nativeSubscriptions, 4)
  assert.equal(gate.collapseAllowed(), true)
  assert.equal(fifth, 1)
  offFifth()
  assert.equal(nativeUnsubscriptions, 4)
  assert.equal(nativeListeners.size, 0)
})

test('the runtime is inert without a document or observer and exposes a safe cleanup', () => {
  const { createAutoDisclosureRuntime, startAutoDisclosure } = loadBundle({ hasDocument: false }).plugin.__internals
  for (const env of [
    { enabled: true, document: null, MutationObserver: null },
    { enabled: true, ...makeFakeDom(), MutationObserver: null },
  ]) {
    let runtime
    assert.doesNotThrow(() => { runtime = createAutoDisclosureRuntime(env) })
    assert.equal(runtime.trackedCount, 0)
    assert.doesNotThrow(() => runtime.setEnabled(true))
    assert.doesNotThrow(() => runtime.refresh())
    assert.doesNotThrow(() => runtime.dispose())
    assert.doesNotThrow(() => runtime.dispose())
  }
  const dispose = startAutoDisclosure({ configForms: null, document: null })
  assert.doesNotThrow(() => dispose())
  assert.doesNotThrow(() => dispose())
})

/** Balanced object literal starting at the first `{` after `marker`. */
function blockRange(text, marker) {
  const start = text.indexOf(marker)
  assert.notEqual(start, -1, `missing ${marker}`)
  let depth = 0
  let index = text.indexOf('{', start)
  const begin = index
  for (; index < text.length; index++) {
    if (text[index] === '{') depth += 1
    else if (text[index] === '}') {
      depth -= 1
      if (depth === 0) return [begin, index]
    }
  }
  throw new Error(`unterminated ${marker}`)
}

/** Chinese string literals outside `ranges`; comments are skipped like JS. */
function cjkLiteralsOutside(text, ranges) {
  const out = []
  const inside = (pos) => ranges.some(([a, b]) => pos >= a && pos <= b)
  const record = (value, start) => {
    if (/[\u4e00-\u9fff]/.test(value) && !inside(start)) out.push(value)
  }
  let i = 0
  while (i < text.length) {
    const c = text[i]
    if (c === '/' && text[i + 1] === '/') {
      const nl = text.indexOf('\n', i)
      if (nl < 0) break
      i = nl
      continue
    }
    if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2)
      if (end < 0) break
      i = end + 2
      continue
    }
    if (c === "'" || c === '"') {
      const quote = c
      const start = i
      let j = i + 1
      let value = ''
      while (j < text.length) {
        const d = text[j]
        if (d === '\\') { value += text[j + 1] ?? ''; j += 2; continue }
        if (d === quote) break
        value += d
        j += 1
      }
      record(value, start)
      i = j + 1
      continue
    }
    if (c === '`') {
      const start = i
      let j = i + 1
      let value = ''
      while (j < text.length) {
        const d = text[j]
        if (d === '\\') { value += text[j + 1] ?? ''; j += 2; continue }
        if (d === '`') break
        if (d === '$' && text[j + 1] === '{') {
          record(value, start)
          value = ''
          let depth = 1
          j += 2
          while (j < text.length && depth > 0) {
            const e = text[j]
            if (e === '{') depth += 1
            else if (e === '}') depth -= 1
            else if (e === "'" || e === '"') {
              const q = e
              j += 1
              while (j < text.length && text[j] !== q) { if (text[j] === '\\') j += 1; j += 1 }
            }
            j += 1
          }
          continue
        }
        value += d
        j += 1
      }
      record(value, start)
      i = j + 1
      continue
    }
    i += 1
  }
  return [...new Set(out)]
}

test('every static Chinese string outside the dictionaries has an English entry', () => {
  const { plugin } = loadBundle()
  const ranges = [blockRange(source, 'const EN = {'), blockRange(source, 'const DYN = {')]
  const missing = cjkLiteralsOutside(source, ranges).filter((text) => !(text in plugin.__internals.EN))
  assert.deepEqual(missing, [], 'add these Chinese strings to the EN dictionary')
})
