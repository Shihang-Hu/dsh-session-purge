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

/** Context stub for `apply`: slot capture, service lookup, and Cordis effect plumbing. */
function applyContext(locale) {
  const injected = []
  const registered = []
  const effects = []
  const requested = []
  const ctx = {
    get: (name) => {
      requested.push(name)
      if (name === 'locale') return locale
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
  assert.deepEqual(plugin.inject, ['slots', 'locale'], 'the client needs only UI slots and locale')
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
    en.tr('运行中的思考行和活跃步骤分组会自动展开；收起由原生界面决定。手动操作优先，工具调用不参与。'),
    'Running reasoning rows and active step groups expand automatically. Collapsing is left to the native interface. Manual actions win; tool calls are not included.',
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

test('auto disclosure eligibility is limited to active collapsed retries inside the throttle and budget', () => {
  const { autoDisclosureShouldExpand } = loadBundle().plugin.__internals
  const at = (patch) => autoDisclosureShouldExpand({
    state: 'running', expanded: false,
    attempts: 0, lastAttemptAt: -Infinity, now: 5000,
    ...patch,
  })

  // Active + collapsed qualifies; an already open or settled row is left alone.
  assert.equal(at({}), true)
  assert.equal(at({ state: 'preparing' }), true)
  assert.equal(at({ expanded: true }), false, 'an already open running row is left alone')
  for (const state of ['ok', 'error', 'stopped']) {
    assert.equal(at({ state }), false, `${state} never expands`)
    assert.equal(at({ state, expanded: true }), false, `${state} is never acted on`)
  }

  // Unknown state, malformed expanded and unusable attempt counts never act.
  assert.equal(at({ state: 'mystery' }), false)
  assert.equal(at({ state: undefined }), false)
  assert.equal(at({ expanded: null }), false)
  assert.equal(at({ now: NaN }), false)
  assert.equal(autoDisclosureShouldExpand(), false)
  for (const attempts of [3, 4, -1, NaN, 'many']) assert.equal(at({ attempts }), false)
  assert.equal(at({ attempts: 2 }), true, 'the third attempt is still allowed')

  assert.equal(at({ lastAttemptAt: 4800 }), false, 'a click is not retried within 1 s')
  assert.equal(at({ lastAttemptAt: 4000 }), true, 'the one-second boundary is inclusive')
  assert.equal(at({ lastAttemptAt: 3999 }), true, 'later retries are allowed')
  assert.equal(autoDisclosureShouldExpand({ state: 'running', expanded: false, attempts: 0, lastAttemptAt: 4200, now: 5000, minIntervalMs: 500 }), true)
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
    expandDelayMs: 0,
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
  assert.equal(row.toggle.getAttribute('aria-expanded'), 'true', 'turning the preference off stops automatic action without touching the open row')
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
    replaceChildren(...next) {
      const removed = this.children.slice()
      for (const child of removed) child.parentNode = null
      this.children = []
      for (const child of next) {
        child.parentNode = this
        this.children.push(child)
      }
      this.ownerDocument.childrenChanged(this, next, removed)
      return this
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
    // HTML buttons reflect `disabled` through the attribute, so setting the
    // property notifies the same MutationObserver. Other elements only get an
    // expando, as in a browser.
    get disabled() { return this.tagName === 'BUTTON' ? this.hasAttribute('disabled') : this._disabledProp === true }
    set disabled(value) {
      if (this.tagName !== 'BUTTON') { this._disabledProp = value === true; return }
      if (value === true) this.setAttribute('disabled', '')
      else this.removeAttribute('disabled')
    }
    click() {
      const event = {
        type: 'click', target: this, currentTarget: this, defaultPrevented: false, _stopped: false,
        preventDefault() { this.defaultPrevented = true },
        stopPropagation() { this._stopped = true },
      }
      this.ownerDocument.dispatchPhase('click', event, true)
      const failures = []
      if (!event._stopped) {
        // Browser event dispatch reports listener exceptions and keeps
        // dispatching; they do not propagate out of HTMLElement.click().
        try { this.onClick?.(event) } catch (error) { failures.push(error) }
      }
      if (!event._stopped) {
        event.currentTarget = this.ownerDocument
        this.ownerDocument.dispatchPhase('click', event, false)
      }
      for (const error of failures) this.ownerDocument.reportedErrors.push(error)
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
      this.reportedErrors = []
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
    constructor(callback) {
      this.callback = callback
      this.active = false
      this.target = null
      this.options = null
      this.document = null
      this.queue = []
      this.deliveryScheduled = false
    }
    observe(target, options) {
      this.target = target
      this.options = options
      this.document = target.ownerDocument
      this.document.observer = this
      this.active = true
    }
    disconnect() {
      this.active = false
      this.queue.length = 0
      if (this.document?.observer === this) this.document.observer = null
    }
    record(record) {
      if (!this.active) return
      const filter = this.options?.attributeFilter
      if (record.type === 'attributes' && Array.isArray(filter) && !filter.includes(record.attributeName)) return
      this.queue.push(record)
      if (this.deliveryScheduled) return
      this.deliveryScheduled = true
      // Real MutationObserver callbacks are batched microtasks and run after
      // the whole synchronous DOM operation has finished.
      queueMicrotask(() => {
        this.deliveryScheduled = false
        if (!this.active || this.queue.length === 0) return
        this.callback(this.queue.splice(0), this)
      })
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

/** Drain the runtime's microtask-only scheduling. */
async function flushMicrotasks() {
  for (let i = 0; i < 240; i++) await Promise.resolve()
}

/** A running expansion runtime over the minimal fake DOM with a controllable clock. */
function makeRuntime(options = {}) {
  const dom = makeFakeDom()
  const { createAutoDisclosureRuntime } = loadBundle({ hasDocument: false }).plugin.__internals
  const clock = { now: 10000 }
  const timers = []
  let timerId = 0
  const runtime = createAutoDisclosureRuntime({
    document: dom.document,
    MutationObserver: dom.FakeMutationObserver,
    now: () => clock.now,
    defer: (run) => queueMicrotask(run),
    expandDelayMs: 0,
    scheduleTimer: (run, ms) => {
      const timer = { id: ++timerId, due: clock.now + ms, cancelled: false, run }
      timers.push(timer)
      return timer
    },
    cancelTimer: (timer) => { if (timer) timer.cancelled = true },
    ...options,
  })
  return { ...dom, runtime, clock, timers }
}

/** Advance the fake clock and fire due expansion timers once. */
async function elapse(fixture, ms) {
  fixture.clock.now += ms
  for (let index = 0; index < fixture.timers.length; index++) {
    const timer = fixture.timers[index]
    if (timer.cancelled || timer.due > fixture.clock.now) continue
    timer.cancelled = true
    timer.run()
  }
  await flushMicrotasks()
}

test('apply starts the expansion runtime without consulting optional native settings', () => {
  const { plugin } = loadBundle({ hasDocument: false })
  const fixture = applyContext(makeLocale('zh'))
  plugin.apply(fixture.ctx)
  assert.deepEqual(fixture.requested, ['locale'], 'the client no longer reads configForms or ui-chat settings')
  assert.equal(fixture.effects.length, 2)
  assert.equal(fixture.effects[1].label, 'session-purge: auto-disclosure')
  assert.equal(typeof fixture.effects[1].dispose, 'function')
  assert.doesNotThrow(() => fixture.effects[1].dispose())
  assert.doesNotThrow(() => fixture.effects[1].dispose())
  assert.equal(plugin.__internals.autoDisclosureNativePolicy, undefined)
  assert.equal(plugin.__internals.autoDisclosureNativeGate, undefined)
})

test('runtime expands active collapsed Think rows once and never closes them', async () => {
  const { makeRow, runtime } = makeRuntime({ enabled: true })
  await flushMicrotasks()

  const running = makeRow({ 'data-variant': 'think', 'data-state': 'running' })
  const preparing = makeRow({ 'data-variant': 'think', 'data-state': 'preparing' })
  const alreadyOpen = makeRow({ 'data-variant': 'think', 'data-state': 'running' })
  alreadyOpen.setExpanded(true)
  await flushMicrotasks()
  assert.equal(running.clicks, 1)
  assert.equal(preparing.clicks, 1)
  assert.equal(running.toggle.getAttribute('aria-expanded'), 'true')
  assert.equal(preparing.toggle.getAttribute('aria-expanded'), 'true')
  assert.equal(alreadyOpen.clicks, 0, 'natively open rows are left alone')
  assert.equal(runtime.trackedCount, 0, 'confirmed expansions have nothing left to track')

  for (const state of ['ok', 'error', 'stopped', 'mystery']) {
    const settled = makeRow({ 'data-variant': 'think', 'data-state': state })
    await flushMicrotasks()
    assert.equal(settled.clicks, 0, `${state} never expands`)
    assert.equal(settled.toggle.getAttribute('aria-expanded'), 'false')
  }

  // Native state transitions and host-initiated folds never become a plugin collapse.
  running.root.setAttribute('data-state', 'ok')
  await flushMicrotasks()
  assert.equal(running.clicks, 1)
  assert.equal(running.toggle.getAttribute('aria-expanded'), 'true', 'a settled row stays open until the host closes it')
  running.setExpanded(false)
  await flushMicrotasks()
  assert.equal(running.clicks, 1, 'the plugin does not reopen a settled row or close anything itself')
  assert.equal(running.toggle.getAttribute('aria-expanded'), 'false')
  runtime.dispose()
})

test('the default settle window delays first expansion of active Think rows and live step groups', async () => {
  const fixture = makeRuntime({ enabled: true, expandDelayMs: undefined })
  const { makeRow, makeGroup, runtime, clock, timers } = fixture
  await flushMicrotasks()
  const row = makeRow({ 'data-variant': 'think', 'data-state': 'running' })
  const group = makeGroup({ live: true })
  await flushMicrotasks()
  assert.equal(timers.length, 2, 'each eligible control waits for its own timer')
  assert.deepEqual(timers.map((timer) => timer.due), [clock.now + 800, clock.now + 800])
  assert.equal(row.clicks, 0)
  assert.equal(group.clicks, 0)
  assert.equal(runtime.trackedCount, 2, 'scheduled requests are still tracked before dispatch')

  await elapse(fixture, 799)
  assert.equal(row.clicks, 0, 'microtasks alone do not bypass the settle window')
  assert.equal(group.clicks, 0)
  assert.equal(runtime.trackedCount, 2)
  await elapse(fixture, 1)
  assert.equal(row.clicks, 1)
  assert.equal(group.clicks, 1)
  assert.equal(row.toggle.getAttribute('aria-expanded'), 'true')
  assert.equal(group.button.getAttribute('aria-expanded'), 'true')
  assert.equal(runtime.trackedCount, 0, 'both delayed dispatches confirm and release')
  runtime.dispose()
})

test('eligible mutations during the settle window keep the original one-shot deadline', async () => {
  const fixture = makeRuntime({ enabled: true, expandDelayMs: 800 })
  const { makeRow, runtime, clock, timers } = fixture
  await flushMicrotasks()
  const row = makeRow({ 'data-variant': 'think', 'data-state': 'running' })
  await flushMicrotasks()
  assert.equal(timers.length, 1)
  assert.equal(timers[0].due, clock.now + 800)

  await elapse(fixture, 300)
  row.root.setAttribute('data-state', 'preparing')
  await flushMicrotasks()
  assert.equal(timers.length, 1, 'the existing request keeps its single timer')
  assert.equal(row.clicks, 0)
  await elapse(fixture, 499)
  assert.equal(row.clicks, 0)
  await elapse(fixture, 1)
  assert.equal(row.clicks, 1, 'repeated observations do not push the deadline out')
  assert.equal(row.toggle.getAttribute('aria-expanded'), 'true')
  assert.equal(runtime.trackedCount, 0)
  runtime.dispose()
})

test('removing and reattaching the same row in one task cancels the old timer and starts a full window', async () => {
  const fixture = makeRuntime({ enabled: true, expandDelayMs: 800 })
  const { document, makeRow, runtime, clock, timers } = fixture
  await flushMicrotasks()
  const row = makeRow({ 'data-variant': 'think', 'data-state': 'running' })
  await flushMicrotasks()
  assert.equal(timers.length, 1)
  const original = timers[0]
  await elapse(fixture, 300)
  // A real MutationObserver delivers both records in one later microtask, when
  // the node is already connected again. Removal must still cancel its timer.
  document.body.removeChild(row.root)
  document.body.append(row.root)
  await flushMicrotasks()
  assert.equal(original.cancelled, true, 'the removal record releases the original scheduled request')
  assert.equal(row.clicks, 0)
  assert.equal(runtime.trackedCount, 1, 'the addition record establishes one fresh request')
  assert.equal(timers.length, 2)
  assert.equal(timers[1].due, clock.now + 800, 'the full window starts at the observed reattachment')
  await elapse(fixture, 799)
  assert.equal(row.clicks, 0, 'the old due time does not revive after reattachment')
  assert.equal(runtime.trackedCount, 1)
  await elapse(fixture, 1)
  assert.equal(row.clicks, 1)
  assert.equal(row.toggle.getAttribute('aria-expanded'), 'true')
  assert.equal(runtime.trackedCount, 0)
  runtime.dispose()
})

test('reattaching a temporarily invalid row still cancels its old timer and restarts the full window', async () => {
  const fixture = makeRuntime({ enabled: true, expandDelayMs: 800 })
  const { document, makeRow, runtime, clock, timers } = fixture
  await flushMicrotasks()
  const row = makeRow({ 'data-variant': 'think', 'data-state': 'running' })
  await flushMicrotasks()
  const old = timers[0]
  assert.equal(old.due, clock.now + 800)
  await elapse(fixture, 300)

  // Shape is not a candidate when the batched observer callback runs: the
  // detached attribute removal is not observed, and the row is reattached
  // without data-state. Removal must still release the tracked row by identity.
  document.body.removeChild(row.root)
  row.root.removeAttribute('data-state')
  document.body.append(row.root)
  await flushMicrotasks()
  assert.equal(old.cancelled, true, 'removal record releases tracked rows even when their shape no longer matches')
  assert.equal(runtime.trackedCount, 0)
  assert.equal(timers.length, 1)
  assert.equal(row.clicks, 0)

  clock.now += 100
  row.root.setAttribute('data-state', 'running')
  await flushMicrotasks()
  assert.equal(timers.length, 2)
  const fresh = timers[1]
  assert.equal(fresh.due, clock.now + 800, 'eligibility regained after reattachment starts a complete fresh window')
  await elapse(fixture, 399)
  await elapse(fixture, 1)
  assert.equal(row.clicks, 0, 'the old deadline no longer dispatches')
  old.run()
  await flushMicrotasks()
  assert.equal(row.clicks, 0, 'an already-queued old callback is rejected by entry identity')
  await elapse(fixture, 399)
  assert.equal(row.clicks, 0)
  await elapse(fixture, 1)
  assert.equal(row.clicks, 1)
  assert.equal(row.toggle.getAttribute('aria-expanded'), 'true')
  assert.equal(runtime.trackedCount, 0)
  runtime.dispose()
})

test('a cancelled settle callback that was already queued cannot touch the fresh request', async () => {
  const fixture = makeRuntime({ enabled: true, expandDelayMs: 800 })
  const { document, makeRow, runtime, clock, timers } = fixture
  await flushMicrotasks()
  const row = makeRow({ 'data-variant': 'think', 'data-state': 'running' })
  await flushMicrotasks()
  const stale = timers[0]
  await elapse(fixture, 300)

  document.body.removeChild(row.root)
  document.body.append(row.root)
  await flushMicrotasks()
  assert.equal(stale.cancelled, true)
  assert.equal(timers.length, 2)
  const fresh = timers[1]
  assert.equal(fresh.due, clock.now + 800)

  // clearTimeout cannot retract a callback already queued in the task queue.
  stale.run()
  await flushMicrotasks()
  assert.equal(row.clicks, 0)
  assert.equal(fresh.cancelled, false, 'the stale callback did not cancel the new timer')
  assert.equal(runtime.trackedCount, 1)
  await elapse(fixture, 799)
  assert.equal(row.clicks, 0)
  await elapse(fixture, 1)
  assert.equal(row.clicks, 1)
  assert.equal(row.toggle.getAttribute('aria-expanded'), 'true')
  runtime.dispose()
})

test('one childList record listing the same row as removed and added keeps its fresh request', async () => {
  const fixture = makeRuntime({ enabled: true, expandDelayMs: 800 })
  const { document, makeRow, FakeElement, runtime, clock, timers } = fixture
  await flushMicrotasks()
  const container = new FakeElement('div', {}, document)
  document.body.append(container)
  await flushMicrotasks()
  const row = makeRow({ 'data-variant': 'think', 'data-state': 'running' }, { parent: container })
  await flushMicrotasks()
  const old = timers[0]
  assert.equal(old.due, clock.now + 800)
  await elapse(fixture, 300)

  // DOM replace-all with an existing child yields one record with the node in
  // both lists. Removals must be processed first so the addition survives.
  container.replaceChildren(row.root)
  await flushMicrotasks()
  assert.equal(old.cancelled, true)
  assert.equal(runtime.trackedCount, 1)
  assert.equal(timers.length, 2)
  assert.equal(timers[1].due, clock.now + 800)
  old.run()
  await flushMicrotasks()
  assert.equal(row.clicks, 0)
  await elapse(fixture, 799)
  assert.equal(row.clicks, 0)
  await elapse(fixture, 1)
  assert.equal(row.clicks, 1)
  assert.equal(row.toggle.getAttribute('aria-expanded'), 'true')
  assert.equal(runtime.trackedCount, 0)
  runtime.dispose()
})

test('production setTimeout honors the settle window and dispose cancels its pending timer', async () => {
  const fixture = makeRuntime({
    enabled: true,
    expandDelayMs: 20,
    now: undefined,
    scheduleTimer: undefined,
    cancelTimer: undefined,
  })
  const { makeRow, runtime } = fixture
  await flushMicrotasks()
  const row = makeRow({ 'data-variant': 'think', 'data-state': 'running' })
  await flushMicrotasks()
  assert.equal(row.clicks, 0)
  assert.equal(runtime.trackedCount, 1)
  await new Promise((resolve) => setTimeout(resolve, 60))
  await flushMicrotasks()
  assert.equal(row.clicks, 1, 'the default scheduler dispatches only after the real delay')
  assert.equal(row.toggle.getAttribute('aria-expanded'), 'true')
  assert.equal(runtime.trackedCount, 0)

  const pending = makeRow({ 'data-variant': 'think', 'data-state': 'running' })
  await flushMicrotasks()
  assert.equal(runtime.trackedCount, 1)
  runtime.dispose()
  await new Promise((resolve) => setTimeout(resolve, 60))
  await flushMicrotasks()
  assert.equal(pending.clicks, 0, 'dispose clears the pending production timeout')
  assert.equal(pending.toggle.getAttribute('aria-expanded'), 'false')
  assert.equal(runtime.trackedCount, 0)
})

test('unconfirmed delayed dispatches keep the throttle and three-attempt cap', async () => {
  const fixture = makeRuntime({ enabled: true, expandDelayMs: 800 })
  const { makeRow, runtime, clock } = fixture
  await flushMicrotasks()
  const row = makeRow({ 'data-variant': 'think', 'data-state': 'running' })
  row.toggle.onClick = () => { row.clicks += 1 }
  await flushMicrotasks()
  assert.equal(row.clicks, 0, 'a silent host does not make the pending request dispatch early')
  await elapse(fixture, 800)
  assert.equal(row.clicks, 1)
  assert.equal(runtime.trackedCount, 1)
  for (const expected of [2, 3]) {
    clock.now += 999
    row.root.setAttribute('data-state', 'preparing')
    await flushMicrotasks()
    assert.equal(row.clicks, expected - 1, 'the settle dispatch counts as the first attempt')
    clock.now += 1
    row.root.setAttribute('data-state', 'running')
    await flushMicrotasks()
    assert.equal(row.clicks, expected, 'later attempts use the normal one-second throttle')
  }
  assert.equal(runtime.trackedCount, 0, 'the third unconfirmed attempt is still terminal')
  runtime.dispose()
})

test('a fresh active fold waits again, and manual activation cancels its scheduled expansion', async () => {
  const fixture = makeRuntime({ enabled: true, expandDelayMs: 800 })
  const { makeRow, runtime, clock, timers } = fixture
  await flushMicrotasks()
  const row = makeRow({ 'data-variant': 'think', 'data-state': 'running' })
  await flushMicrotasks()
  assert.equal(timers.length, 1)
  await elapse(fixture, 800)
  assert.equal(row.clicks, 1)
  assert.equal(runtime.trackedCount, 0)

  row.setExpanded(false)
  await flushMicrotasks()
  assert.equal(row.clicks, 1, 'host folding an active row is not answered synchronously')
  assert.equal(runtime.trackedCount, 1)
  assert.equal(timers.length, 2)
  assert.equal(timers[1].due, clock.now + 800, 'a fresh request gets a full settle window')
  const scheduled = timers[1]
  row.toggle.click()
  assert.equal(row.clicks, 2, 'the reader opens the row and is not answered by a timer')
  assert.equal(row.toggle.getAttribute('aria-expanded'), 'true')
  assert.equal(scheduled.cancelled, true)
  assert.equal(runtime.trackedCount, 0)
  await elapse(fixture, 800)
  assert.equal(row.clicks, 2, 'the cancelled expansion never fires later')
  assert.equal(row.toggle.getAttribute('aria-expanded'), 'true')
  runtime.dispose()
})

test('host commitment, removal, tool markers and switching off cancel scheduled expansions', async () => {
  const fixture = makeRuntime({ enabled: true, expandDelayMs: 800 })
  const { document, makeRow, runtime } = fixture
  await flushMicrotasks()
  const committed = makeRow({ 'data-variant': 'think', 'data-state': 'running' })
  const removed = makeRow({ 'data-variant': 'think', 'data-state': 'running' })
  const tagged = makeRow({ 'data-variant': 'think', 'data-state': 'running' })
  const off = makeRow({ 'data-variant': 'think', 'data-state': 'running' })
  await flushMicrotasks()
  assert.equal(fixture.timers.length, 4)
  assert.equal(runtime.trackedCount, 4)
  committed.setExpanded(true)
  document.body.removeChild(removed.root)
  tagged.root.setAttribute('data-tool', '')
  await flushMicrotasks()
  assert.equal(runtime.trackedCount, 1, 'only the still-eligible row remains scheduled')
  runtime.setEnabled(false)
  assert.equal(runtime.trackedCount, 0)
  assert.equal(fixture.timers.every((timer) => timer.cancelled), true, 'every released timer is cleared')
  await elapse(fixture, 800)
  for (const row of [committed, removed, tagged, off]) assert.equal(row.clicks, 0)
  assert.equal(committed.toggle.getAttribute('aria-expanded'), 'true')
  runtime.dispose()
})

test('an expansion due during IME waits for compositionend and its one post-end macrotask', async () => {
  const tasks = []
  const fixture = makeRuntime({
    enabled: true,
    expandDelayMs: 800,
    deferTask: (run) => tasks.push(run),
  })
  const { document, makeRow, runtime } = fixture
  await flushMicrotasks()
  const row = makeRow({ 'data-variant': 'think', 'data-state': 'running' })
  await flushMicrotasks()
  document.dispatch('compositionstart', document.body)
  await elapse(fixture, 800)
  assert.equal(row.clicks, 0, 'a due timer must not click during composition')
  assert.equal(runtime.trackedCount, 1)
  assert.equal(tasks.length, 0)
  document.dispatch('compositionend', document.body)
  await flushMicrotasks()
  assert.equal(tasks.length, 1)
  assert.equal(row.clicks, 0, 'compositionend still defers through its macrotask')
  tasks.shift()()
  await flushMicrotasks()
  assert.equal(row.clicks, 1)
  assert.equal(row.toggle.getAttribute('aria-expanded'), 'true')
  assert.equal(runtime.trackedCount, 0)
  runtime.dispose()
})

test('retries of an unconfirmed expansion are throttled to one second and stop after three dispatches', async () => {
  const { makeRow, runtime, clock } = makeRuntime({ enabled: true })
  await flushMicrotasks()
  const row = makeRow({ 'data-variant': 'think', 'data-state': 'running' })
  // Host accepts the click without committing aria-expanded yet.
  row.toggle.onClick = () => { row.clicks += 1 }
  await flushMicrotasks()
  assert.equal(row.clicks, 1)
  assert.equal(row.toggle.getAttribute('aria-expanded'), 'false')
  assert.equal(runtime.trackedCount, 1)

  clock.now = 10999
  row.root.setAttribute('data-state', 'preparing')
  await flushMicrotasks()
  assert.equal(row.clicks, 1, 'a mutation inside the throttle window does not dispatch')
  assert.equal(runtime.trackedCount, 1)

  clock.now = 11000
  row.root.setAttribute('data-state', 'running')
  await flushMicrotasks()
  assert.equal(row.clicks, 2, 'exactly one second later the retry is allowed')

  clock.now = 11999
  row.root.setAttribute('data-state', 'preparing')
  await flushMicrotasks()
  assert.equal(row.clicks, 2)

  clock.now = 12000
  row.root.setAttribute('data-state', 'running')
  await flushMicrotasks()
  assert.equal(row.clicks, 3, 'the third dispatched click consumes the budget')
  assert.equal(runtime.trackedCount, 0, 'three unconfirmed dispatches are terminal')

  clock.now = 30000
  row.root.setAttribute('data-state', 'preparing')
  await flushMicrotasks()
  row.root.setAttribute('data-state', 'running')
  await flushMicrotasks()
  assert.equal(row.clicks, 3, 'later DOM changes cannot restart an exhausted row')
  assert.equal(runtime.trackedCount, 0)
  runtime.setEnabled(false)
  runtime.setEnabled(true)
  await flushMicrotasks()
  clock.now += 5000
  row.root.setAttribute('data-state', 'preparing')
  await flushMicrotasks()
  assert.equal(row.clicks, 3, 'the weak exhausted memory survives switching off and on until disposal')
  runtime.dispose()
})

test('a disabled control does not consume the retry budget and a late host commit starts fresh work after a later fold', async () => {
  const fixture = makeRuntime({ enabled: true, expandDelayMs: 800 })
  const { makeRow, runtime, clock, timers } = fixture
  await flushMicrotasks()

  const disabled = makeRow({ 'data-variant': 'think', 'data-state': 'running' }, { buttonToggle: true })
  disabled.toggle.disabled = true
  await flushMicrotasks()
  assert.equal(timers.length, 1)
  assert.equal(timers[0].due, clock.now + 800)
  assert.equal(disabled.clicks, 0)
  await elapse(fixture, 800)
  assert.equal(disabled.clicks, 0)
  assert.equal(runtime.trackedCount, 0, 'a disabled control at expiry consumes no budget and leaves no tracked entry')
  disabled.toggle.disabled = false
  await flushMicrotasks()
  assert.equal(timers.length, 2)
  assert.equal(timers[1].due, clock.now + 800, 'removing disabled alone starts a complete fresh settle window')
  assert.equal(disabled.clicks, 0)
  await elapse(fixture, 799)
  assert.equal(disabled.clicks, 0)
  await elapse(fixture, 1)
  assert.equal(disabled.clicks, 1)
  assert.equal(disabled.toggle.getAttribute('aria-expanded'), 'true')

  const late = makeRow({ 'data-variant': 'think', 'data-state': 'running' })
  late.toggle.onClick = () => { late.clicks += 1 }
  await flushMicrotasks()
  assert.equal(timers.length, 3)
  assert.equal(timers[2].due, clock.now + 800)
  assert.equal(late.clicks, 0)
  await elapse(fixture, 800)
  assert.equal(late.clicks, 1)
  clock.now += 1000
  late.root.setAttribute('data-state', 'preparing')
  await flushMicrotasks()
  assert.equal(late.clicks, 2)
  assert.equal(runtime.trackedCount, 1, 'still awaiting the host commit')
  late.setExpanded(true)
  await flushMicrotasks()
  assert.equal(late.clicks, 2)
  assert.equal(runtime.trackedCount, 0, 'the late aria=true commits the expansion')

  late.setExpanded(false)
  await flushMicrotasks()
  assert.equal(late.clicks, 2, 'folding an active row after confirmation waits like any fresh request')
  assert.equal(runtime.trackedCount, 1, 'the new request is unconfirmed until the host commits it')
  assert.equal(timers.length, 4)
  assert.equal(timers[3].due, clock.now + 800, 'the fresh request gets a full settle window and fresh budget')
  await elapse(fixture, 800)
  assert.equal(late.clicks, 3)
  late.setExpanded(true)
  await flushMicrotasks()
  assert.equal(runtime.trackedCount, 0)
  runtime.dispose()
})

test('a late aria=true confirmation after the third dispatch clears exhaustion and allows a fresh expansion request', async () => {
  const { makeRow, runtime, clock } = makeRuntime({ enabled: true })
  await flushMicrotasks()
  const row = makeRow({ 'data-variant': 'think', 'data-state': 'running' })
  row.toggle.onClick = () => { row.clicks += 1 }
  await flushMicrotasks()
  assert.equal(row.clicks, 1)
  assert.equal(runtime.trackedCount, 1)
  for (const expected of [2, 3]) {
    clock.now += 1000
    row.root.setAttribute('data-state', expected === 2 ? 'preparing' : 'running')
    await flushMicrotasks()
    assert.equal(row.clicks, expected)
  }
  assert.equal(runtime.trackedCount, 0, 'the third unconfirmed dispatch is terminal while waiting')

  // The host commits the third click late; that confirmation must clear the terminal mark.
  row.setExpanded(true)
  await flushMicrotasks()
  assert.equal(row.clicks, 3)
  assert.equal(runtime.trackedCount, 0)

  // The row is still active and the host folds it: this is a fresh request with a fresh budget.
  row.setExpanded(false)
  await flushMicrotasks()
  assert.equal(row.clicks, 4)
  assert.equal(runtime.trackedCount, 1, 'the fourth click is the first attempt of a new request')
  row.setExpanded(true)
  await flushMicrotasks()
  assert.equal(runtime.trackedCount, 0)
  runtime.dispose()
})

test('a live step group and its running Think rows expand in one pass; settling never collapses them', async () => {
  let scheduled = 0
  const { makeRow, makeGroup, runtime } = makeRuntime({
    enabled: false,
    defer: (run) => { scheduled += 1; queueMicrotask(run) },
  })
  await flushMicrotasks()
  const live = makeGroup({ live: true })
  const running = makeRow({ 'data-variant': 'think', 'data-state': 'running' })
  const alreadyOpenGroup = makeGroup({ live: true })
  alreadyOpenGroup.button.setAttribute('aria-expanded', 'true')
  const flat = makeGroup({ live: true, flat: true })
  runtime.setEnabled(true)
  assert.equal(scheduled, 1, 'both kinds share one coalesced pass')
  await flushMicrotasks()
  assert.equal(live.clicks, 1)
  assert.equal(live.button.getAttribute('aria-expanded'), 'true')
  assert.equal(running.clicks, 1)
  assert.equal(running.toggle.getAttribute('aria-expanded'), 'true')
  assert.equal(alreadyOpenGroup.clicks, 0)
  assert.equal(flat.clicks, 0, 'flat step groups are outside the contract')

  live.setLive(false)
  running.root.setAttribute('data-state', 'ok')
  await flushMicrotasks()
  assert.equal(live.clicks, 1)
  assert.equal(running.clicks, 1)
  assert.equal(live.button.getAttribute('aria-expanded'), 'true', 'the plugin leaves a settled group as the host rendered it')
  assert.equal(running.toggle.getAttribute('aria-expanded'), 'true', 'the plugin leaves a settled Think row open')
  live.button.setAttribute('aria-expanded', 'false')
  running.setExpanded(false)
  await flushMicrotasks()
  assert.equal(live.clicks, 1)
  assert.equal(running.clicks, 1)
  runtime.dispose()
})

test('manual clicks and keyboard activation win permanently, including choices made while the switch is off', async () => {
  const { document, makeRow, runtime } = makeRuntime({ enabled: false })
  await flushMicrotasks()
  const manual = makeRow({ 'data-variant': 'think', 'data-state': 'running' })
  manual.toggle.click()
  assert.equal(manual.clicks, 1, 'the reader opens the row while the switch is off')
  manual.setExpanded(false)
  runtime.setEnabled(true)
  await flushMicrotasks()
  assert.equal(manual.clicks, 1, 're-enabling honours the earlier manual choice')
  manual.root.setAttribute('data-state', 'preparing')
  await flushMicrotasks()
  assert.equal(manual.clicks, 1)

  const byKeyboard = makeRow({ 'data-variant': 'think', 'data-state': 'running' })
  document.dispatch('keydown', byKeyboard.toggle, { key: 'Enter' })
  await flushMicrotasks()
  assert.equal(byKeyboard.clicks, 0)
  assert.equal(byKeyboard.toggle.getAttribute('aria-expanded'), 'false')

  const unrelated = makeRow({ 'data-variant': 'think', 'data-state': 'running' })
  document.dispatch('click', document.body)
  await flushMicrotasks()
  assert.equal(unrelated.clicks, 1, 'clicks outside a candidate control are not a manual takeover')

  const normal = makeRow({ 'data-variant': 'think', 'data-state': 'running' })
  await flushMicrotasks()
  normal.toggle.click()
  await flushMicrotasks()
  assert.equal(normal.clicks, 2, 'one synthetic click plus the reader manual click')
  assert.equal(normal.toggle.getAttribute('aria-expanded'), 'false')
  normal.root.setAttribute('data-state', 'preparing')
  await flushMicrotasks()
  assert.equal(normal.clicks, 2, 'the manual click wins permanently over automatic expansion')
  assert.equal(normal.toggle.getAttribute('aria-expanded'), 'false')
  runtime.dispose()
})

test('switching the runtime off clears pending retries, and re-enabling scans only active collapsed candidates', async () => {
  const { document, makeRow, runtime } = makeRuntime({ enabled: true })
  await flushMicrotasks()
  const partial = makeRow({ 'data-variant': 'think', 'data-state': 'running' })
  partial.toggle.onClick = () => { partial.clicks += 1 }
  await flushMicrotasks()
  assert.equal(partial.clicks, 1)
  assert.equal(runtime.trackedCount, 1)
  runtime.setEnabled(false)
  assert.equal(runtime.trackedCount, 0, 'switching off releases the retry state immediately')
  partial.root.setAttribute('data-state', 'preparing')
  await flushMicrotasks()
  assert.equal(partial.clicks, 1)

  const mountedWhileOff = makeRow({ 'data-variant': 'think', 'data-state': 'running' })
  await flushMicrotasks()
  assert.equal(mountedWhileOff.clicks, 0)
  runtime.setEnabled(true)
  await flushMicrotasks()
  assert.equal(partial.clicks, 2, 'the active collapsed row gets a fresh budget after re-enabling')
  assert.equal(mountedWhileOff.clicks, 1)
  assert.equal(document.activeElement, document.body)
  runtime.dispose()
})

test('tool-call markers exclude mixed overlaps at collection and release a tracked row added later', async () => {
  const { makeRow, makeGroup, runtime, clock } = makeRuntime({ enabled: true })
  await flushMicrotasks()
  const toolThink = makeRow({ 'data-variant': 'think', 'data-state': 'running', 'data-tool': '' })
  const sampleThink = makeRow({ 'data-variant': 'think', 'data-state': 'running', 'data-sample': '' })
  const programThink = makeRow({ 'data-variant': 'think', 'data-state': 'running', 'data-program-call': '' })
  const toolGroup = makeGroup({ live: true })
  toolGroup.root.setAttribute('data-program-call', '')
  await flushMicrotasks()
  for (const item of [toolThink, sampleThink, programThink, toolGroup]) {
    assert.equal(item.clicks, 0)
    assert.equal(item.toggle?.getAttribute('aria-expanded') ?? item.button.getAttribute('aria-expanded'), 'false')
  }
  assert.equal(runtime.trackedCount, 0)

  const victim = makeRow({ 'data-variant': 'think', 'data-state': 'running' })
  victim.toggle.onClick = () => { victim.clicks += 1 }
  await flushMicrotasks()
  assert.equal(victim.clicks, 1)
  assert.equal(runtime.trackedCount, 1)
  victim.root.setAttribute('data-tool', '')
  await flushMicrotasks()
  assert.equal(runtime.trackedCount, 0, 'a tool marker added to a tracked row releases it at once')
  clock.now += 5000
  victim.root.setAttribute('data-state', 'preparing')
  await flushMicrotasks()
  assert.equal(victim.clicks, 1, 'an overlap carrying a tool marker is never clicked again')
  runtime.dispose()
})

test('losing a candidate or control contract releases tracked rows immediately', async () => {
  const { makeRow, makeGroup, runtime } = makeRuntime({ enabled: true })
  await flushMicrotasks()
  const think = makeRow({ 'data-variant': 'think', 'data-state': 'running' })
  think.toggle.onClick = () => { think.clicks += 1 }
  const group = makeGroup({ live: true })
  group.button.onClick = () => { group.clicks += 1 }
  const malformed = makeRow({ 'data-variant': 'think', 'data-state': 'running' })
  malformed.toggle.setAttribute('aria-expanded', 'maybe')
  await flushMicrotasks()
  assert.equal(think.clicks, 1)
  assert.equal(group.clicks, 1)
  assert.equal(malformed.clicks, 0)
  assert.equal(runtime.trackedCount, 2)

  think.root.removeAttribute('data-variant')
  group.root.setAttribute('data-group-expanded-mode', '')
  await flushMicrotasks()
  assert.equal(runtime.trackedCount, 0)
  think.root.setAttribute('data-state', 'ok')
  think.root.setAttribute('data-variant', 'think')
  group.setLive(false)
  group.root.removeAttribute('data-group-expanded-mode')
  await flushMicrotasks()
  assert.equal(think.clicks, 1)
  assert.equal(group.clicks, 1)
  assert.equal(think.toggle.getAttribute('aria-expanded'), 'false')
  assert.equal(group.button.getAttribute('aria-expanded'), 'false')
  assert.equal(malformed.toggle.getAttribute('aria-expanded'), 'maybe')
  runtime.dispose()
})

test('removing the step-process marker releases its tracked group immediately', async () => {
  const { makeGroup, runtime } = makeRuntime({ enabled: true })
  await flushMicrotasks()
  const group = makeGroup({ live: true })
  group.button.onClick = () => { group.clicks += 1 }
  await flushMicrotasks()
  assert.equal(group.clicks, 1)
  assert.equal(runtime.trackedCount, 1)

  group.root.removeAttribute('data-step-process')
  await flushMicrotasks()
  assert.equal(runtime.trackedCount, 0, 'losing the group marker is observed, not left pending')
  assert.equal(group.clicks, 1)
  runtime.dispose()
})

test('removing a row or a whole detached wrapper releases its tracked state', async () => {
  const { document, makeRow, FakeElement, runtime } = makeRuntime({ enabled: false })
  const wrapper = new FakeElement('div', {}, document)
  document.body.append(wrapper)
  const wrapped = makeRow({ 'data-variant': 'think', 'data-state': 'running' }, { parent: wrapper })
  wrapped.toggle.onClick = () => { wrapped.clicks += 1 }
  const direct = makeRow({ 'data-variant': 'think', 'data-state': 'running' })
  direct.toggle.onClick = () => { direct.clicks += 1 }
  runtime.setEnabled(true)
  await flushMicrotasks()
  assert.equal(wrapped.clicks, 1)
  assert.equal(direct.clicks, 1)
  assert.equal(runtime.trackedCount, 2)
  document.body.removeChild(direct.root)
  await flushMicrotasks()
  assert.equal(runtime.trackedCount, 1, 'the direct removal releases only its own row')
  document.body.removeChild(wrapper)
  await flushMicrotasks()
  assert.equal(runtime.trackedCount, 0, 'the removed wrapper releases its tracked descendant without a flush')
  wrapped.root.setAttribute('data-state', 'preparing')
  direct.root.setAttribute('data-state', 'preparing')
  await flushMicrotasks()
  assert.equal(wrapped.clicks, 1)
  assert.equal(direct.clicks, 1)
  runtime.dispose()
})

test('Think rows are not pre-focused; automatic clicks restore reading focus after host focus moves or throws', async () => {
  const { document, makeRow, FakeElement, runtime, clock } = makeRuntime({ enabled: false })
  const reader = new FakeElement('button', {}, document)
  document.body.append(reader)
  reader.focus()
  runtime.setEnabled(true)
  await flushMicrotasks()

  const plain = makeRow({ 'data-variant': 'think', 'data-state': 'running' })
  await flushMicrotasks()
  assert.equal(plain.clicks, 1)
  assert.deepEqual(plain.toggle.focusCalls, [], 'a plain Think control is never pre-focused')
  assert.equal(document.activeElement, reader)

  const moving = makeRow({ 'data-variant': 'think', 'data-state': 'running' }, { focusOnClick: true })
  await flushMicrotasks()
  assert.equal(moving.clicks, 1)
  assert.equal(moving.toggle.focusCalls.length, 1, 'only the host handler focused it')
  assert.equal(moving.toggle.scrollCalls, 1)
  assert.equal(document.activeElement, reader, 'the previous reading focus is restored')

  const throwing = makeRow({ 'data-variant': 'think', 'data-state': 'running' })
  throwing.toggle.onClick = () => {
    throwing.clicks += 1
    throwing.toggle.focus()
    throw new Error('host handler failed after taking focus')
  }
  await flushMicrotasks()
  assert.equal(throwing.clicks, 1)
  assert.equal(throwing.toggle.getAttribute('aria-expanded'), 'false')
  assert.equal(document.activeElement, reader, 'restoration still runs in finally after the host throws')
  assert.equal(document.reportedErrors.length, 1, 'the browser reports the failing host handler')
  assert.equal(runtime.trackedCount, 1, 'click() returned normally, so the unconfirmed dispatch still consumes budget')
  clock.now += 999
  throwing.root.setAttribute('data-state', 'preparing')
  await flushMicrotasks()
  assert.equal(throwing.clicks, 1, 'the reported exception still throttles the next dispatch for one second')
  clock.now += 1
  throwing.root.setAttribute('data-state', 'running')
  await flushMicrotasks()
  assert.equal(throwing.clicks, 2, 'a later observed mutation retries after the throttle')
  assert.equal(document.reportedErrors.length, 2)
  assert.equal(runtime.trackedCount, 1, 'the second unconfirmed dispatch keeps its remaining budget')
  runtime.dispose()
})

test('a synchronous throw from click() itself rolls back the dispatch and starts a fresh settle window', async () => {
  const fixture = makeRuntime({ enabled: false, expandDelayMs: 800 })
  const { document, makeRow, FakeElement, runtime, clock, timers } = fixture
  await flushMicrotasks()
  const reader = new FakeElement('button', {}, document)
  document.body.append(reader)
  reader.focus()
  runtime.setEnabled(true)
  await flushMicrotasks()

  const row = makeRow({ 'data-variant': 'think', 'data-state': 'running' })
  await flushMicrotasks()
  assert.equal(timers.length, 1)
  row.toggle.click = () => {
    row.toggle.focus()
    throw new Error('click invocation itself is unavailable')
  }
  await elapse(fixture, 800)
  assert.equal(runtime.trackedCount, 0, 'an invocation that never dispatched leaves no retry state')
  assert.equal(document.reportedErrors.length, 0, 'the throw is caught by the automatic click wrapper')
  assert.equal(document.activeElement, reader, 'focus restoration still runs for a throwing click()')

  delete row.toggle.click
  row.root.setAttribute('data-state', 'preparing')
  await flushMicrotasks()
  assert.equal(timers.length, 2)
  assert.equal(timers[1].due, clock.now + 800, 'the replacement request gets a full settle window')
  await elapse(fixture, 799)
  assert.equal(row.clicks, 0)
  await elapse(fixture, 1)
  assert.equal(row.clicks, 1)
  assert.equal(row.toggle.getAttribute('aria-expanded'), 'true')
  runtime.dispose()
})

test('step-group headers are pre-focused without scrolling and focus is restored even if the host handler throws', async () => {
  const { document, makeGroup, FakeElement, runtime } = makeRuntime({ enabled: false })
  const reader = new FakeElement('button', {}, document)
  document.body.append(reader)
  reader.focus()
  runtime.setEnabled(true)
  await flushMicrotasks()

  const group = makeGroup({ live: true, focusOnClick: true })
  await flushMicrotasks()
  assert.equal(group.clicks, 1)
  assert.equal(group.button.getAttribute('aria-expanded'), 'true')
  assert.equal(group.button.scrollCalls, 0, 'pre-focus makes the host unconditional focus() a no-scroll no-op')
  assert.equal(group.button.focusCalls.length, 2)
  assert.deepEqual(group.button.focusCalls[0], { preventScroll: true }, 'only the pre-focus asks for preventScroll')
  assert.equal(document.activeElement, reader)

  reader.focus()
  const broken = makeGroup({ live: true })
  broken.button.onClick = () => {
    broken.clicks += 1
    broken.button.focus()
    throw new Error('group handler failed after taking focus')
  }
  await flushMicrotasks()
  assert.equal(broken.clicks, 1)
  assert.equal(broken.button.scrollCalls, 0, 'even a throwing handler never scrolls the pre-focused header')
  assert.equal(document.activeElement, reader, 'focus restoration runs in finally')
  assert.equal(document.reportedErrors.length, 1, 'the browser reports the failing group handler')
  assert.equal(runtime.trackedCount, 1, 'the group dispatch still counts because click() returned normally')
  runtime.dispose()
})

test('IME composition defers automatic clicks until one macrotask after compositionend; stale tasks are ignored', async () => {
  const tasks = []
  const { document, makeRow, makeGroup, FakeElement, runtime } = makeRuntime({
    enabled: true,
    deferTask: (run) => tasks.push(run),
  })
  await flushMicrotasks()
  const reader = new FakeElement('button', {}, document)
  document.body.append(reader)
  reader.focus()
  document.dispatch('compositionstart', document.body)
  const row = makeRow({ 'data-variant': 'think', 'data-state': 'running' })
  const group = makeGroup({ live: true, focusOnClick: true })
  reader.focus()
  await flushMicrotasks()
  assert.equal(row.clicks, 0)
  assert.equal(group.clicks, 0)
  assert.equal(tasks.length, 0)
  document.dispatch('compositionend', document.body)
  await flushMicrotasks()
  assert.equal(tasks.length, 1)
  assert.equal(row.clicks, 0, 'microtasks alone must not run the pending click after compositionend')
  assert.equal(group.clicks, 0)
  assert.equal(document.activeElement, reader)
  tasks.shift()()
  await flushMicrotasks()
  assert.equal(row.clicks, 1)
  assert.equal(group.clicks, 1)
  assert.equal(document.activeElement, reader)

  runtime.dispose()
  const second = makeRuntime({ enabled: true, deferTask: (run) => tasks.push(run) })
  await flushMicrotasks()
  const stale = second.makeRow({ 'data-variant': 'think', 'data-state': 'running' })
  second.document.dispatch('compositionstart', second.document.body)
  await flushMicrotasks()
  second.document.dispatch('compositionend', second.document.body)
  assert.equal(tasks.length, 1)
  const oldTask = tasks.shift()
  second.document.dispatch('compositionstart', second.document.body)
  oldTask()
  await flushMicrotasks()
  assert.equal(stale.clicks, 0, 'a new composition invalidates the earlier completion task')
  second.document.dispatch('compositionend', second.document.body)
  assert.equal(tasks.length, 1)
  tasks.shift()()
  await flushMicrotasks()
  assert.equal(stale.clicks, 1)
  second.runtime.dispose()
})

test('the default IME completion uses a real browser macrotask, not a promise microtask', async () => {
  const { document, makeRow, runtime } = makeRuntime({ enabled: true })
  await flushMicrotasks()
  document.dispatch('compositionstart', document.body)
  const row = makeRow({ 'data-variant': 'think', 'data-state': 'running' })
  await flushMicrotasks()
  assert.equal(row.clicks, 0)
  document.dispatch('compositionend', document.body)
  await flushMicrotasks()
  assert.equal(row.clicks, 0, 'compositionend itself has not executed the click')
  await new Promise((resolve) => setTimeout(resolve, 5))
  await flushMicrotasks()
  assert.equal(row.clicks, 1)
  assert.equal(row.toggle.getAttribute('aria-expanded'), 'true')
  runtime.dispose()
})

test('the runtime is inert without a document or observer and disposes safely', () => {
  const { createAutoDisclosureRuntime, startAutoDisclosure } = loadBundle({ hasDocument: false }).plugin.__internals
  for (const env of [
    { enabled: true, document: null, MutationObserver: null },
    { enabled: true, ...makeFakeDom(), MutationObserver: null },
  ]) {
    let runtime
    assert.doesNotThrow(() => { runtime = createAutoDisclosureRuntime(env) })
    assert.equal(runtime.trackedCount, 0)
    assert.doesNotThrow(() => runtime.setEnabled(true))
    assert.doesNotThrow(() => runtime.dispose())
    assert.doesNotThrow(() => runtime.dispose())
  }
  const dispose = startAutoDisclosure({ document: null })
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
