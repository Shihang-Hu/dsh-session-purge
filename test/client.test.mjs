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

/** Context stub for `apply`: slot capture, locale lookup, and Cordis effect plumbing. */
function applyContext(locale) {
  const injected = []
  const registered = []
  const effects = []
  const ctx = {
    get: (name) => name === 'locale' ? locale : undefined,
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
  return { ctx, injected, registered, effects }
}

test('the bundle registers the plugin contract under the expected id', () => {
  const { entry, plugin } = loadBundle()

  assert.equal(entry.id, 'dsh-session-purge')
  assert.equal(typeof entry.factory, 'function')
  assert.equal(typeof plugin.apply, 'function')
  assert.deepEqual(plugin.inject, ['slots', 'locale'])
  assert.equal(typeof plugin.__internals, 'object')
})

test('apply registers the settings panel and the redact overlay', () => {
  const { plugin } = loadBundle()
  const { ctx, injected, registered } = applyContext(makeLocale('zh'))

  plugin.apply(ctx)

  assert.deepEqual(injected, ['shell.overlay', 'settings.section'])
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
  assert.equal(effects.length, 1)
  assert.equal(effects[0].label, 'session-purge: locale')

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

/** [start, end] offsets of one `const NAME = { ... }` object literal. */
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
