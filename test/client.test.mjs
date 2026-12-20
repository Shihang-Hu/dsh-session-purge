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

test('auto disclosure expands running rows, collapses only its own rows when settled, and never loops', () => {
  const { autoDisclosureAction } = loadBundle().plugin.__internals
  const at = (patch) => autoDisclosureAction({
    state: 'running', expanded: false, autoExpanded: false, userTouched: false,
    attempts: 0, lastAction: null, lastAttemptAt: -Infinity, now: 5000,
    ...patch,
  })

  // Running, collapsed, untouched → expand. Idempotent while still open.
  assert.equal(at({}), 'expand')
  assert.equal(at({ state: 'preparing' }), 'expand')
  assert.equal(at({ expanded: true }), null, 'an already open running row is left alone')

  // Settled states collapse only rows this plugin expanded and nobody touched.
  for (const state of ['ok', 'error', 'stopped']) {
    assert.equal(
      at({ state, expanded: true, autoExpanded: true, lastAction: 'expand', lastAttemptAt: 1000, now: 1200 }),
      'collapse',
      `${state} after a plugin expand collapses`,
    )
  }
  assert.equal(at({ state: 'ok', expanded: true }), null, 'a settled row this plugin never expanded is history')
  assert.equal(at({ state: 'ok', expanded: false, autoExpanded: true }), null)
  assert.equal(at({ state: 'ok', expanded: true, autoExpanded: true, userTouched: true }), null, 'a manual row keeps the reader choice')
  assert.equal(at({ state: 'running', expanded: false, userTouched: true }), null, 'a manual collapse is not reopened either')
  assert.equal(at({ state: 'running', expanded: true, autoExpanded: true }), null)

  // Unknown/missing state and malformed expanded never act.
  assert.equal(at({ state: 'mystery' }), null)
  assert.equal(at({ state: undefined }), null)
  assert.equal(at({ expanded: null }), null)
  assert.equal(autoDisclosureAction(), null)

  // Retries: the same action within 1 s is skipped; the opposite action is
  // allowed immediately (a short Think row settling right after the expand click).
  assert.equal(at({ lastAction: 'expand', lastAttemptAt: 4800 }), null, 'expand is not retried within 1 s')
  assert.equal(at({ lastAction: 'expand', lastAttemptAt: 3999 }), 'expand', 'one second later a retry is allowed')
  assert.equal(
    at({ state: 'ok', expanded: true, autoExpanded: true, lastAction: 'expand', lastAttemptAt: 4800 }),
    'collapse',
    'collapse right after expand is not a retry',
  )
  assert.equal(
    at({ state: 'ok', expanded: true, autoExpanded: true, lastAction: 'collapse', lastAttemptAt: 4800 }),
    null,
    'collapse retries are spaced too',
  )
  // Every click counts: at three attempts the row is never clicked again.
  assert.equal(at({ attempts: 2 }), 'expand')
  assert.equal(at({ attempts: 3 }), null)
  assert.equal(at({ state: 'ok', expanded: true, autoExpanded: true, attempts: 3 }), null)
  assert.equal(
    at({ state: 'ok', expanded: true, autoExpanded: true, attempts: 2, lastAction: 'collapse', lastAttemptAt: 1000, now: 5000 }),
    'collapse',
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
      this.listeners = new Map()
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
    addEventListener(type, listener) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set())
      this.listeners.get(type).add(listener)
    }
    removeEventListener(type, listener) { this.listeners.get(type)?.delete(listener) }
    dispatchEvent(type, extra = {}) {
      const event = { type, target: this, ...extra }
      for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event)
      return event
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
    defer: (run) => queueMicrotask(run), collapseAllowed: () => allowed, ...instantSettleEnv(),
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
    defer: (run) => queueMicrotask(run), ...instantSettleEnv(),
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
    defer: (run) => queueMicrotask(run), ...instantSettleEnv(),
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
    defer: (run) => queueMicrotask(run), configForms, ...instantSettleEnv(),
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
      defer: (run) => queueMicrotask(run), configForms, ...instantSettleEnv(),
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

/**
 * Environment for tests about ownership/lifecycle rather than settle timing.
 * The scheduler pauses after every automatic click for the flow's settle
 * signal; a synchronous timer stands in for a host whose layout has already
 * settled. Barrier timing itself is covered by the clock-driven tests below.
 */
function instantSettleEnv() {
  return {
    setTimeout: (run) => { run(); return 0 },
    clearTimeout: () => {},
  }
}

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
    document, MutationObserver: FakeMutationObserver, enabled: true, now: () => clock, defer: (run) => queueMicrotask(run), ...instantSettleEnv(),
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

test('the auto-disclosure runtime caps retries per row and never clicks on a timer', async () => {
  const { createAutoDisclosureRuntime } = loadBundle({ hasDocument: false }).plugin.__internals
  const { document, makeRow, FakeMutationObserver } = makeFakeDom()
  const settle = async () => { for (let i = 0; i < 240; i++) await Promise.resolve() }
  let clock = 50000
  const stubborn = makeRow({ 'data-variant': 'think', 'data-state': 'running' })
  // A host handler that ignores the synthetic click: aria-expanded stays false.
  stubborn.toggle.onClick = () => { stubborn.clicks += 1 }
  const runtime = createAutoDisclosureRuntime({
    document, MutationObserver: FakeMutationObserver, enabled: true, now: () => clock, defer: (run) => queueMicrotask(run), ...instantSettleEnv(),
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
    document, MutationObserver: FakeMutationObserver, enabled: true, now: () => clock, defer: (run) => queueMicrotask(run), ...instantSettleEnv(),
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
    document, MutationObserver: FakeMutationObserver, enabled: true, now: () => clock, defer: (run) => queueMicrotask(run), ...instantSettleEnv(),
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

test('step-group headers still open first, then queue inner running Think rows one by one after the cooldown, and never click tools', async () => {
  const { createAutoDisclosureRuntime } = loadBundle({ hasDocument: false }).plugin.__internals
  const settle = async () => { for (let i = 0; i < 240; i++) await Promise.resolve() }

  // Controlled timers expose every 120 ms cooling window between the group
  // header click and the running Think rows it makes reachable.
  {
    const { document, makeRow, makeGroup, FakeMutationObserver } = makeFakeDom()
    const timers = new Map()
    let nextTimer = 1
    const runtime = createAutoDisclosureRuntime({
      document, MutationObserver: FakeMutationObserver, enabled: true, now: () => 700000,
      defer: (run) => queueMicrotask(run),
      setTimeout: (run, ms) => { const id = nextTimer++; timers.set(id, { run, ms }); return id },
      clearTimeout: (id) => { timers.delete(id) },
    })
    await settle()
    assert.equal(timers.size, 0)

    const group = makeGroup({ live: true })
    const first = makeRow({ 'data-variant': 'think', 'data-state': 'running' }, { parent: group.root })
    const second = makeRow({ 'data-variant': 'think', 'data-state': 'running' }, { parent: group.root })
    const tool = makeRow({ 'data-inspect-scope': '', 'data-tool': 'write', 'data-state': 'running' }, { parent: group.root })
    await settle()

    assert.equal(group.button.getAttribute('aria-expanded'), 'true', 'the live group header expands first')
    assert.equal(group.clicks, 1)
    assert.equal(first.clicks, 0, 'the first inner Think row waits for the header click cooling window')
    assert.equal(second.clicks, 0, 'the second inner Think row waits too')
    assert.equal(first.toggle.getAttribute('aria-expanded'), 'false')
    assert.equal(tool.clicks, 0, 'a running tool inside the group is never clicked')
    assert.equal(tool.toggle.getAttribute('aria-expanded'), 'false')
    assert.equal(runtime.trackedCount, 1, 'only the owned group is tracked before any inner row opens')
    assert.equal(timers.size, 1)
    const [[groupBarrierId, groupBarrier]] = [...timers.entries()]
    assert.equal(groupBarrier.ms, 120, 'the header click starts a 120 ms cooldown')

    groupBarrier.run()
    await settle()
    assert.equal(first.toggle.getAttribute('aria-expanded'), 'true', 'the first inner Think row expands after the header cooling window')
    assert.equal(first.clicks, 1)
    assert.equal(second.clicks, 0, 'the second Think row is not clicked in the same pass')
    assert.equal(second.toggle.getAttribute('aria-expanded'), 'false')
    assert.equal(tool.clicks, 0)
    assert.equal(runtime.trackedCount, 2, 'the group and its first opened Think row are owned')
    assert.equal(timers.size, 1, 'opening the first inner row starts its own cooling window')
    const [[firstBarrierId, firstBarrier]] = [...timers.entries()]
    assert.notEqual(firstBarrierId, groupBarrierId)
    assert.equal(firstBarrier.ms, 120)

    firstBarrier.run()
    await settle()
    assert.equal(second.toggle.getAttribute('aria-expanded'), 'true', 'the second inner Think row expands after the first click settled')
    assert.equal(second.clicks, 1)
    assert.equal(first.clicks, 1)
    assert.equal(tool.clicks, 0)
    assert.equal(tool.toggle.getAttribute('aria-expanded'), 'false')
    assert.equal(runtime.trackedCount, 3)
    assert.equal(timers.size, 1)
    const [[secondBarrierId, secondBarrier]] = [...timers.entries()]
    assert.notEqual(secondBarrierId, firstBarrierId)
    assert.equal(secondBarrier.ms, 120)
    secondBarrier.run()
    await settle()
    assert.equal(timers.size, 0)

    runtime.dispose()
    assert.equal(runtime.trackedCount, 0)
  }

  // A group whose only children are tool rows still expands its own header and
  // collapses it when the shimmer goes; the tools are never opened or tracked.
  {
    const { document, makeRow, makeGroup, FakeMutationObserver } = makeFakeDom()
    const group = makeGroup({ live: true })
    const tools = [
      makeRow({ 'data-inspect-scope': '', 'data-tool': 'write', 'data-state': 'running' }, { parent: group.root }),
      makeRow({ 'data-inspect-scope': '', 'data-sample': 'bash', 'data-variant': 'bash', 'data-state': 'running' }, { parent: group.root }),
      makeRow({ 'data-program-call': 'read', 'data-state': 'running' }, { parent: group.root }),
    ]
    const runtime = createAutoDisclosureRuntime({
      document, MutationObserver: FakeMutationObserver, enabled: true, now: () => 710000, defer: (run) => queueMicrotask(run), ...instantSettleEnv(),
    })
    await settle()
    assert.equal(group.button.getAttribute('aria-expanded'), 'true', 'a group containing only tools still opens its header')
    assert.equal(group.clicks, 1)
    for (const tool of tools) {
      assert.equal(tool.clicks, 0, 'no tool inside a tool-only group is auto-clicked')
      assert.equal(tool.toggle.getAttribute('aria-expanded'), 'false')
    }
    assert.equal(runtime.trackedCount, 1, 'only the live group header is owned, never the tool rows')
    group.setLive(false)
    await settle()
    assert.equal(group.button.getAttribute('aria-expanded'), 'false', 'the group header closes when its shimmer goes')
    assert.equal(group.clicks, 2)
    for (const tool of tools) {
      assert.equal(tool.clicks, 0, 'closing the group never clicks the tool rows')
      assert.equal(tool.toggle.getAttribute('aria-expanded'), 'false')
    }
    assert.equal(runtime.trackedCount, 0)
    runtime.dispose()
  }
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
    document, MutationObserver: FakeMutationObserver, enabled: true, now: () => clock, defer: (run) => queueMicrotask(run), ...instantSettleEnv(),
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
    document, MutationObserver: FakeMutationObserver, enabled: true, now: () => clock, defer: (run) => queueMicrotask(run), ...instantSettleEnv(),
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

test('auto-disclosure defers automatic clicks during IME composition and rescans after compositionend', async () => {
  const { createAutoDisclosureRuntime } = loadBundle({ hasDocument: false }).plugin.__internals
  const { document, makeRow, makeGroup, FakeElement, FakeMutationObserver } = makeFakeDom()
  const settle = async () => { for (let i = 0; i < 240; i++) await Promise.resolve() }
  const clock = 400000
  const input = new FakeElement('textarea', {}, document)
  document.body.append(input)
  document.activeElement = input

  // compositionend is observed in the capture phase; the rescan must wait for
  // a task so the composer's own event handlers finish before focus moves.
  const postEventTasks = []
  const runPostEventTasks = async () => {
    while (postEventTasks.length > 0) {
      postEventTasks.shift()()
      await settle()
    }
  }
  const runtime = createAutoDisclosureRuntime({
    document, MutationObserver: FakeMutationObserver, enabled: true, now: () => clock, defer: (run) => queueMicrotask(run), ...instantSettleEnv(),
    deferTask: (run) => { postEventTasks.push(run) },
  })
  await settle()

  // Rows that become active while the reader is composing wait without a
  // click, focus move, attempt count or blur; compositionend triggers a rescan.
  document.dispatch('compositionstart', input)
  const running = makeRow({ 'data-variant': 'think', 'data-state': 'running' })
  const freshGroup = makeGroup({ live: true, focusOnClick: true })
  await settle()
  assert.equal(running.toggle.getAttribute('aria-expanded'), 'false', 'no expand click while composing')
  assert.equal(running.clicks, 0)
  assert.equal(freshGroup.button.getAttribute('aria-expanded'), 'false', 'no group header click while composing')
  assert.equal(freshGroup.clicks, 0)
  assert.deepEqual(freshGroup.button.focusCalls, [], 'the header is not even pre-focused while composing')
  assert.equal(document.activeElement, input)
  assert.equal(input.blurCalls, 0, 'the composer is never blurred while composing')

  document.dispatch('compositionend', input)
  await settle()
  assert.equal(running.clicks, 0, 'the rescan waits until the compositionend event dispatch has finished')
  assert.equal(postEventTasks.length, 1)
  await runPostEventTasks()
  assert.equal(running.toggle.getAttribute('aria-expanded'), 'true', 'the deferred Think row expands after compositionend')
  assert.equal(running.clicks, 1)
  assert.equal(freshGroup.button.getAttribute('aria-expanded'), 'true', 'the deferred group expands after compositionend')
  assert.equal(freshGroup.clicks, 1)
  assert.equal(document.activeElement, input, 'focus is restored after the deferred group click')

  // Rows already opened by the plugin also wait to collapse until the
  // composition commits; both rows keep their state during a long composition.
  document.dispatch('compositionstart', input)
  running.root.setAttribute('data-state', 'ok')
  freshGroup.setLive(false)
  await settle()
  assert.equal(running.toggle.getAttribute('aria-expanded'), 'true', 'an expanded row does not collapse mid-composition')
  assert.equal(running.clicks, 1)
  assert.equal(freshGroup.button.getAttribute('aria-expanded'), 'true', 'an expanded group does not collapse mid-composition')
  assert.equal(freshGroup.clicks, 1)
  assert.equal(document.activeElement, input)

  document.dispatch('compositionend', input)
  await settle()
  assert.equal(running.clicks, 1, 'collapse also waits for the post-event rescan')
  await runPostEventTasks()
  assert.equal(running.toggle.getAttribute('aria-expanded'), 'false')
  assert.equal(running.clicks, 2)
  assert.equal(freshGroup.button.getAttribute('aria-expanded'), 'false')
  assert.equal(freshGroup.clicks, 2)
  assert.equal(document.activeElement, input)

  // Turning the switch off during a composition clears queued auto work, but
  // the passive composition listener keeps tracking the real IME state.
  // Turning it on again before compositionend must still defer until commit.
  document.dispatch('compositionstart', input)
  const resumed = makeRow({ 'data-variant': 'think', 'data-state': 'running' })
  await settle()
  assert.equal(resumed.clicks, 0)
  runtime.setEnabled(false)
  assert.equal(resumed.toggle.getAttribute('aria-expanded'), 'false')
  runtime.setEnabled(true)
  await settle()
  assert.equal(resumed.clicks, 0, 're-enabling while the composition is still active does not click early')
  assert.equal(resumed.toggle.getAttribute('aria-expanded'), 'false')
  document.dispatch('compositionend', input)
  await settle()
  assert.equal(resumed.clicks, 0, 'the deferred row still waits for the post-event task')
  await runPostEventTasks()
  assert.equal(resumed.toggle.getAttribute('aria-expanded'), 'true', 'the real compositionend releases the deferred row')
  assert.equal(resumed.clicks, 1)
  runtime.dispose()
})

test('auto-disclosure respects manual choices made while the switch is off', async () => {
  const { createAutoDisclosureRuntime } = loadBundle({ hasDocument: false }).plugin.__internals
  const { document, makeRow, FakeMutationObserver } = makeFakeDom()
  const settle = async () => { for (let i = 0; i < 240; i++) await Promise.resolve() }
  const clock = 415000
  const runtime = createAutoDisclosureRuntime({
    document, MutationObserver: FakeMutationObserver, enabled: true, now: () => clock, defer: (run) => queueMicrotask(run), ...instantSettleEnv(),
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
    document, MutationObserver: FakeMutationObserver, enabled: true, now: () => clock, defer: (run) => queueMicrotask(run), ...instantSettleEnv(),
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
    document, MutationObserver: FakeMutationObserver, enabled: true, now: () => clock, defer: (run) => queueMicrotask(run), ...instantSettleEnv(),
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

test('auto-disclosure waits for a newly mounted conversation view to settle its restored scroll', async () => {
  const { createAutoDisclosureRuntime } = loadBundle({ hasDocument: false }).plugin.__internals
  const { document, makeRow, FakeElement, FakeMutationObserver } = makeFakeDom()
  const settle = async () => { for (let i = 0; i < 240; i++) await Promise.resolve() }
  const clock = 500000
  const timers = new Map()
  const delays = []
  let nextTimer = 1
  const runtime = createAutoDisclosureRuntime({
    document, MutationObserver: FakeMutationObserver, enabled: true, now: () => clock, defer: (run) => queueMicrotask(run),
    setTimeout: (run, ms) => { const id = nextTimer++; timers.set(id, { run, ms }); delays.push(ms); return id },
    clearTimeout: (id) => { timers.delete(id) },
  })
  await settle()

  // A session switch mounts a new Conversation view: scroller → view → the
  // ChatView column (`data-chat-flow`). A running row arrives in that same
  // commit; the host is still restoring the view's saved reading position.
  const scroller = new FakeElement('div', { 'data-conversation-scroll': '' }, document)
  const view = new FakeElement('div', {}, document)
  const column = new FakeElement('div', { 'data-chat-flow': '' }, document)
  const running = makeRow({ 'data-variant': 'think', 'data-state': 'running' }, { parent: column })
  view.append(column)
  scroller.append(view)
  document.body.append(scroller)
  await settle()
  assert.equal(running.clicks, 0, 'no click while the freshly mounted view is still restoring its scroll')
  assert.equal(running.toggle.getAttribute('aria-expanded'), 'false')
  assert.deepEqual(delays, [120], 'a short fallback covers a view that never scrolls')
  assert.equal(timers.size, 1)
  assert.equal(scroller.listeners.get('scrollend')?.size, 1, 'the view port scrollend is observed')

  // A scrollend from some other target does not release the hold.
  for (const listener of [...(scroller.listeners.get('scrollend') ?? [])]) {
    listener({ type: 'scrollend', target: new FakeElement('div', {}, document) })
  }
  await settle()
  assert.equal(running.clicks, 0, 'an unrelated scrollend leaves the hold in place')
  assert.equal(timers.size, 1)

  const [[mountTimerId, mountTimer]] = [...timers.entries()]
  const fallback = mountTimer.run
  scroller.dispatchEvent('scrollend')
  await settle()
  assert.equal(running.clicks, 1, 'the row expands once the restored scroll has settled')
  assert.equal(running.toggle.getAttribute('aria-expanded'), 'true')
  assert.equal(timers.has(mountTimerId), false, 'the mount fallback timer is cleared when scrollend arrives first')
  assert.equal(timers.size, 1, 'the expand click immediately arms its own post-click barrier')
  assert.equal([...timers.values()][0].ms, 120)
  assert.equal(scroller.listeners.get('scrollend')?.size, 1, 'the click barrier observes the same flow scrollport')
  fallback()
  await settle()
  assert.equal(running.clicks, 1, 'a stale mount fallback callback cannot click again')
  assert.equal(timers.size, 1, 'the stale callback leaves the post-click barrier intact')

  // A row streaming in after the expand click is not lost, but waits for that
  // click's barrier instead of expanding immediately on top of the host commit.
  const later = makeRow({ 'data-variant': 'think', 'data-state': 'running' }, { parent: column })
  await settle()
  assert.equal(later.clicks, 0, 'the new row waits for the expand click cooling window')
  assert.equal(later.toggle.getAttribute('aria-expanded'), 'false')
  assert.equal(timers.size, 1, 'the new row reuses the running click barrier')
  scroller.dispatchEvent('scrollend')
  await settle()
  assert.equal(later.clicks, 1, 'the later row expands once the click barrier releases')
  assert.equal(timers.size, 1, 'the later expand starts its own post-click barrier')
  const laterTimerId = [...timers.keys()][0]
  scroller.dispatchEvent('scrollend')
  await settle()
  assert.equal(timers.size, 0, 'releasing the later click barrier clears its timer')
  assert.equal(scroller.listeners.get('scrollend')?.size, 0)
  assert.equal(timers.has(laterTimerId), false)

  // A step-group body repeats data-chat-flow on its inner content container;
  // that subtree is not a new view and must never start a mount hold. Only the
  // nested row's own post-click cooling timer may be added.
  const delaysBeforeNested = delays.length
  const body = new FakeElement('div', { 'data-chat-flow': '', 'data-step-process-content': '' }, document)
  running.root.append(body)
  const nested = makeRow({ 'data-variant': 'think', 'data-state': 'running' }, { parent: body })
  await settle()
  assert.equal(nested.clicks, 1, 'rows inside freshly rendered group content expand without a mount hold')
  assert.equal(delays.length, delaysBeforeNested + 1, 'group content adds one click timer, never a second mount timer')
  assert.equal(timers.size, 1)
  scroller.dispatchEvent('scrollend')
  await settle()
  assert.equal(timers.size, 0)
  assert.equal(scroller.listeners.get('scrollend')?.size, 0)

  // A view that did not scroll has no scrollend; its fallback releases the
  // pending rows after the short settle delay instead of dropping them.
  const quietScroller = new FakeElement('div', { 'data-conversation-scroll': '' }, document)
  const quietColumn = new FakeElement('div', { 'data-chat-flow': '' }, document)
  const quietRow = makeRow({ 'data-variant': 'think', 'data-state': 'running' }, { parent: quietColumn })
  quietScroller.append(quietColumn)
  document.body.append(quietScroller)
  await settle()
  assert.equal(quietRow.clicks, 0, 'the quiet view is held like any other mount')
  assert.equal(delays.length, delaysBeforeNested + 2)
  assert.equal(timers.size, 1)
  const quietMountTimerId = [...timers.keys()][0]
  ;[...timers.values()][0].run()
  await settle()
  assert.equal(quietRow.clicks, 1, 'the fallback timer releases the quiet view')
  assert.equal(quietRow.toggle.getAttribute('aria-expanded'), 'true')
  assert.equal(timers.has(quietMountTimerId), false)
  assert.equal(timers.size, 1, 'the quiet view click starts its own fallback cooling window')
  assert.equal([...timers.values()][0].ms, 120)
  assert.equal(quietScroller.listeners.get('scrollend')?.size, 1)
  ;[...timers.values()][0].run()
  await settle()
  assert.equal(timers.size, 0)
  assert.equal(quietScroller.listeners.get('scrollend')?.size, 0)
  runtime.dispose()
})

test('auto-disclosure holds an already mounted view at startup and cancels held work on stop or dispose', async () => {
  const { createAutoDisclosureRuntime } = loadBundle({ hasDocument: false }).plugin.__internals
  const { document, makeRow, FakeElement, FakeMutationObserver } = makeFakeDom()
  const settle = async () => { for (let i = 0; i < 240; i++) await Promise.resolve() }
  const clock = 510000
  const timers = new Map()
  let nextTimer = 1
  const env = {
    document, MutationObserver: FakeMutationObserver, enabled: true, now: () => clock, defer: (run) => queueMicrotask(run),
    setTimeout: (run, ms) => { const id = nextTimer++; timers.set(id, { run, ms }); return id },
    clearTimeout: (id) => { timers.delete(id) },
  }

  // Page load: the view and its running row already exist before the plugin
  // starts. Its startup scan is held like a freshly mounted view.
  const scroller = new FakeElement('div', { 'data-conversation-scroll': '' }, document)
  const column = new FakeElement('div', { 'data-chat-flow': '' }, document)
  const running = makeRow({ 'data-variant': 'think', 'data-state': 'running' }, { parent: column })
  scroller.append(column)
  document.body.append(scroller)
  const runtime = createAutoDisclosureRuntime(env)
  await settle()
  assert.equal(running.clicks, 0, 'the startup scan waits for the existing view to settle')
  assert.equal(timers.size, 1)
  assert.equal([...timers.values()][0].ms, 120)

  // Turning the switch off cancels the hold and its pending startup clicks.
  runtime.setEnabled(false)
  assert.equal(timers.size, 0, 'stopping clears the settle fallback timer')
  assert.equal(scroller.listeners.get('scrollend')?.size, 0, 'stopping removes the settle listener')
  scroller.dispatchEvent('scrollend')
  await settle()
  assert.equal(running.clicks, 0, 'no held row is clicked while the switch is off')

  // Re-enabling rescans the running view and waits for its settle again.
  runtime.setEnabled(true)
  await settle()
  assert.equal(running.clicks, 0)
  assert.equal(timers.size, 1)
  scroller.dispatchEvent('scrollend')
  await settle()
  assert.equal(running.clicks, 1)
  assert.equal(running.toggle.getAttribute('aria-expanded'), 'true')
  assert.equal(timers.size, 1, 'the startup expand starts its own post-click settle barrier')
  assert.equal(scroller.listeners.get('scrollend')?.size, 1)
  scroller.dispatchEvent('scrollend')
  await settle()
  assert.equal(timers.size, 0)
  assert.equal(scroller.listeners.get('scrollend')?.size, 0)

  // Disposal also cancels a held mount: neither a late scrollend nor the
  // saved fallback callback may click after the runtime is gone.
  const nextScroller = new FakeElement('div', { 'data-conversation-scroll': '' }, document)
  const nextColumn = new FakeElement('div', { 'data-chat-flow': '' }, document)
  const nextRow = makeRow({ 'data-variant': 'think', 'data-state': 'running' }, { parent: nextColumn })
  nextScroller.append(nextColumn)
  document.body.append(nextScroller)
  await settle()
  assert.equal(nextRow.clicks, 0)
  assert.equal(timers.size, 1)
  const lateFallback = [...timers.values()][0].run
  runtime.dispose()
  assert.equal(timers.size, 0)
  assert.equal(nextScroller.listeners.get('scrollend')?.size, 0)
  nextScroller.dispatchEvent('scrollend')
  lateFallback()
  await settle()
  assert.equal(nextRow.clicks, 0, 'a disposed runtime never clicks a held row')
})

test('auto-disclosure holds rows arriving during a mount wait and retargets when another view mounts', async () => {
  const { createAutoDisclosureRuntime } = loadBundle({ hasDocument: false }).plugin.__internals
  const { document, makeRow, FakeElement, FakeMutationObserver } = makeFakeDom()
  const settle = async () => { for (let i = 0; i < 240; i++) await Promise.resolve() }
  const timers = new Map()
  let nextTimer = 1
  const runtime = createAutoDisclosureRuntime({
    document, MutationObserver: FakeMutationObserver, enabled: true, now: () => 520000,
    defer: (run) => queueMicrotask(run),
    setTimeout: (run, ms) => { const id = nextTimer++; timers.set(id, { run, ms }); return id },
    clearTimeout: (id) => { timers.delete(id) },
  })
  await settle()

  const firstScroller = new FakeElement('div', { 'data-conversation-scroll': '' }, document)
  const firstColumn = new FakeElement('div', { 'data-chat-flow': '' }, document)
  const first = makeRow({ 'data-variant': 'think', 'data-state': 'running' }, { parent: firstColumn })
  firstScroller.append(firstColumn)
  document.body.append(firstScroller)
  await settle()
  assert.equal(first.clicks, 0)
  assert.equal(timers.size, 1)
  const staleFallback = [...timers.values()][0].run

  // Streaming appends rows after the view-mounted batch but before the host
  // has finished restoring that view: they wait in the same held pass.
  const streaming = makeRow({ 'data-variant': 'think', 'data-state': 'running' }, { parent: firstColumn })
  await settle()
  assert.equal(streaming.clicks, 0, 'a row appended during the hold is not expanded early')
  assert.equal(timers.size, 1, 'ordinary rows reuse the mounted view hold instead of adding timers')

  // Switching again replaces the hold: the previous view unmounts, its
  // listener and timer are released, and its saved fallback becomes inert.
  const secondScroller = new FakeElement('div', { 'data-conversation-scroll': '' }, document)
  const secondColumn = new FakeElement('div', { 'data-chat-flow': '' }, document)
  const second = makeRow({ 'data-variant': 'think', 'data-state': 'running' }, { parent: secondColumn })
  document.body.removeChild(firstScroller)
  secondScroller.append(secondColumn)
  document.body.append(secondScroller)
  await settle()
  assert.equal(firstScroller.listeners.get('scrollend')?.size, 0, 'the replaced view stops listening')
  assert.equal(timers.size, 1, 'only the latest view keeps a fallback timer')
  assert.equal(second.clicks, 0)
  staleFallback()
  await settle()
  assert.equal(second.clicks, 0, 'the replaced view fallback cannot release the new hold')
  assert.equal(timers.size, 1)

  secondScroller.dispatchEvent('scrollend')
  await settle()
  assert.equal(first.clicks, 0, 'unmounted rows are skipped')
  assert.equal(streaming.clicks, 0, 'unmounted rows are skipped')
  assert.equal(second.clicks, 1, 'the latest view expands once its own scroll settles')
  assert.equal(second.toggle.getAttribute('aria-expanded'), 'true')
  assert.equal(timers.size, 1, 'the expand click starts its own cooling barrier')
  assert.equal(secondScroller.listeners.get('scrollend')?.size, 1)
  secondScroller.dispatchEvent('scrollend')
  await settle()
  assert.equal(timers.size, 0)
  assert.equal(secondScroller.listeners.get('scrollend')?.size, 0)

  const later = makeRow({ 'data-variant': 'think', 'data-state': 'running' }, { parent: secondColumn })
  await settle()
  assert.equal(later.clicks, 1)
  assert.equal(timers.size, 1, 'a settled view starts no mount hold; only the later click cooling timer remains')
  assert.equal([...timers.values()][0].ms, 120)
  assert.equal(later.toggle.getAttribute('aria-expanded'), 'true')
  secondScroller.dispatchEvent('scrollend')
  await settle()
  assert.equal(timers.size, 0)
  assert.equal(secondScroller.listeners.get('scrollend')?.size, 0)
  runtime.dispose()
})

test('auto-disclosure falls back to the timeout when a flow has no conversation scrollport', async () => {
  const { createAutoDisclosureRuntime } = loadBundle({ hasDocument: false }).plugin.__internals
  const { document, makeRow, FakeElement, FakeMutationObserver } = makeFakeDom()
  const settle = async () => { for (let i = 0; i < 240; i++) await Promise.resolve() }
  const timers = new Map()
  let nextTimer = 1
  const runtime = createAutoDisclosureRuntime({
    document, MutationObserver: FakeMutationObserver, enabled: true, now: () => 530000,
    defer: (run) => queueMicrotask(run),
    setTimeout: (run, ms) => { const id = nextTimer++; timers.set(id, { run, ms }); return id },
    clearTimeout: (id) => { timers.delete(id) },
  })
  await settle()

  const wrapper = new FakeElement('div', {}, document)
  const column = new FakeElement('div', { 'data-chat-flow': '' }, document)
  const running = makeRow({ 'data-variant': 'think', 'data-state': 'running' }, { parent: column })
  wrapper.append(column)
  document.body.append(wrapper)
  await settle()
  assert.equal(running.clicks, 0)
  assert.equal(timers.size, 1)
  assert.equal(wrapper.listeners.get('scrollend')?.size ?? 0, 0, 'a non-scrollport parent is never listened to')
  const [[mountTimerId, mountTimer]] = [...timers.entries()]
  mountTimer.run()
  await settle()
  assert.equal(running.clicks, 1, 'the timeout alone releases a view without an owning scrollport')
  assert.equal(running.toggle.getAttribute('aria-expanded'), 'true')
  assert.equal(timers.has(mountTimerId), false, 'the mount fallback is consumed')
  assert.equal(timers.size, 1, 'the click starts its own one-shot fallback without a scrollport')
  assert.equal([...timers.values()][0].ms, 120)
  ;[...timers.values()][0].run()
  await settle()
  assert.equal(timers.size, 0)
  runtime.dispose()
})

test('auto-disclosure holds the first rows that open an already mounted loading view', async () => {
  const { createAutoDisclosureRuntime } = loadBundle({ hasDocument: false }).plugin.__internals
  const { document, makeRow, FakeElement, FakeMutationObserver } = makeFakeDom()
  const settle = async () => { for (let i = 0; i < 240; i++) await Promise.resolve() }
  const timers = new Map()
  let nextTimer = 1
  const runtime = createAutoDisclosureRuntime({
    document, MutationObserver: FakeMutationObserver, enabled: true, now: () => 540000,
    defer: (run) => queueMicrotask(run),
    setTimeout: (run, ms) => { const id = nextTimer++; timers.set(id, { run, ms }); return id },
    clearTimeout: (id) => { timers.delete(id) },
  })
  await settle()

  // A cold session renders a ChatView column with its loading hint and no
  // rows. The initial mount hold expires before history has opened the view.
  const scroller = new FakeElement('div', { 'data-conversation-scroll': '' }, document)
  const column = new FakeElement('div', { 'data-chat-flow': '' }, document)
  const loading = new FakeElement('div', {}, document)
  column.append(loading)
  scroller.append(column)
  document.body.append(scroller)
  await settle()
  assert.equal(timers.size, 1)
  ;[...timers.values()][0].run()
  await settle()
  assert.equal(timers.size, 0, 'the empty loading view ends its initial mount hold')

  // Opening replaces the hint with real rows inside the SAME column. This
  // commit runs the host restore, so the first rows trigger a fresh hold.
  column.removeChild(loading)
  const running = makeRow({ 'data-variant': 'think', 'data-state': 'running' }, { parent: column })
  await settle()
  assert.equal(running.clicks, 0, 'the first open rows wait instead of clicking in the restore window')
  assert.equal(running.toggle.getAttribute('aria-expanded'), 'false')
  assert.equal(timers.size, 1, 'the first open rows get a fresh settle fallback')
  scroller.dispatchEvent('scrollend')
  await settle()
  assert.equal(running.clicks, 1)
  assert.equal(running.toggle.getAttribute('aria-expanded'), 'true')
  assert.equal(timers.size, 1, 'the first opened row starts its own post-click barrier')
  assert.equal(scroller.listeners.get('scrollend')?.size, 1)
  scroller.dispatchEvent('scrollend')
  await settle()
  assert.equal(timers.size, 0)
  assert.equal(scroller.listeners.get('scrollend')?.size, 0)

  // Once content has been seen, later rows in this now-settled view are
  // immediate and must not start another mount hold: the click happens in the
  // ordinary microtask pass, and only its own post-click timer is added.
  const later = makeRow({ 'data-variant': 'think', 'data-state': 'running' }, { parent: column })
  await settle()
  assert.equal(later.clicks, 1)
  assert.equal(later.toggle.getAttribute('aria-expanded'), 'true')
  assert.equal(timers.size, 1, 'no mount hold was armed for a later row in a ready view')
  assert.equal([...timers.values()][0].ms, 120)
  scroller.dispatchEvent('scrollend')
  await settle()
  assert.equal(timers.size, 0)
  runtime.dispose()
})

test('auto-disclosure restarts the fallback wait when the first rows arrive inside an empty view\'s initial hold', async () => {
  const { createAutoDisclosureRuntime } = loadBundle({ hasDocument: false }).plugin.__internals
  const { document, makeRow, FakeElement, FakeMutationObserver } = makeFakeDom()
  const settle = async () => { for (let i = 0; i < 240; i++) await Promise.resolve() }
  const timers = new Map()
  let nextTimer = 1
  const runtime = createAutoDisclosureRuntime({
    document, MutationObserver: FakeMutationObserver, enabled: true, now: () => 550000,
    defer: (run) => queueMicrotask(run),
    setTimeout: (run, ms) => { const id = nextTimer++; timers.set(id, { run, ms }); return id },
    clearTimeout: (id) => { timers.delete(id) },
  })
  await settle()

  // The empty loading column starts its mount fallback immediately.
  const scroller = new FakeElement('div', { 'data-conversation-scroll': '' }, document)
  const column = new FakeElement('div', { 'data-chat-flow': '' }, document)
  const loading = new FakeElement('div', {}, document)
  column.append(loading)
  scroller.append(column)
  document.body.append(scroller)
  await settle()
  assert.equal(timers.size, 1)
  const [[emptyTimerId, emptyTimer]] = [...timers.entries()]
  assert.equal(emptyTimer.ms, 120)
  // Non-row loading updates neither count as first rows nor reset the wait.
  column.append(new FakeElement('span', {}, document))
  await settle()
  assert.equal(timers.size, 1)
  assert.equal(timers.has(emptyTimerId), true)

  // History opens inside the same column before that timer expires. Its
  // restore window starts now, so the remaining fraction of the empty view's
  // original wait is not enough.
  column.removeChild(loading)
  const running = makeRow({ 'data-variant': 'think', 'data-state': 'running' }, { parent: column })
  await settle()
  assert.equal(running.clicks, 0, 'the first rows wait for a fresh fallback')
  // Let the original timer become due. It belongs to the empty view and must
  // be stale after the first rows arrived.
  emptyTimer.run()
  await settle()
  assert.equal(running.clicks, 0, 'the original empty-view timer cannot release the refreshed hold')
  assert.equal(running.toggle.getAttribute('aria-expanded'), 'false')
  assert.equal(timers.size, 1, 'only the refreshed fallback remains scheduled')
  assert.equal(timers.has(emptyTimerId), false, 'starting the new hold cancels the old timer')
  const [[refreshedTimerId, refreshed]] = [...timers.entries()]
  assert.notEqual(refreshed, emptyTimer)
  assert.equal(refreshed.ms, 120)
  assert.equal(scroller.listeners.get('scrollend')?.size, 1, 'the refreshed hold has one scroller listener')

  // Ordinary streaming rows reuse the refreshed wait; they do not push its
  // deadline out on every append. The old callback stays inert if called.
  const streaming = makeRow({ 'data-variant': 'think', 'data-state': 'running' }, { parent: column })
  await settle()
  assert.equal(streaming.clicks, 0)
  assert.equal(timers.size, 1)
  assert.equal([...timers.values()][0], refreshed, 'a streaming append keeps the refreshed timer')
  emptyTimer.run()
  await settle()
  assert.equal(running.clicks, 0)
  assert.equal(streaming.clicks, 0)

  refreshed.run()
  await settle()
  assert.equal(running.clicks, 1, 'the refreshed hold releases the first running row')
  assert.equal(streaming.clicks, 0, 'the second running row waits behind the first expand cooling window')
  assert.equal(running.toggle.getAttribute('aria-expanded'), 'true')
  assert.equal(streaming.toggle.getAttribute('aria-expanded'), 'false')
  assert.equal(timers.size, 1, 'all waiters share one per-flow barrier, never one timer per row')
  const [[runningClickId, runningClick]] = [...timers.entries()]
  assert.notEqual(runningClickId, refreshedTimerId)
  assert.equal(timers.has(refreshedTimerId), false, 'the refreshed mount timer was consumed')
  assert.equal(runningClick.ms, 120)
  assert.equal(scroller.listeners.get('scrollend')?.size, 1)
  runningClick.run()
  await settle()
  assert.equal(streaming.clicks, 1, 'the next running row expands only after the first click barrier releases')
  assert.equal(streaming.toggle.getAttribute('aria-expanded'), 'true')
  assert.equal(timers.size, 1, 'the second expand starts its own cooling barrier')
  const [[streamingClickId, streamingClick]] = [...timers.entries()]
  assert.notEqual(streamingClickId, runningClickId)
  assert.equal(streamingClick.ms, 120)
  streamingClick.run()
  await settle()
  assert.equal(timers.size, 0)
  assert.equal(scroller.listeners.get('scrollend')?.size, 0)
  runtime.dispose()
})

test('auto-disclosure waits for the scrollport to settle after collapsing a row before expanding the next running row', async () => {
  const { createAutoDisclosureRuntime } = loadBundle({ hasDocument: false }).plugin.__internals
  const { document, makeRow, FakeElement, FakeMutationObserver } = makeFakeDom()
  const settle = async () => { for (let i = 0; i < 240; i++) await Promise.resolve() }
  const timers = new Map()
  let nextTimer = 1
  const runtime = createAutoDisclosureRuntime({
    document, MutationObserver: FakeMutationObserver, enabled: true, now: () => 600000,
    defer: (run) => queueMicrotask(run),
    setTimeout: (run, ms) => { const id = nextTimer++; timers.set(id, { run, ms }); return id },
    clearTimeout: (id) => { timers.delete(id) },
  })
  await settle()

  const scroller = new FakeElement('div', { 'data-conversation-scroll': '' }, document)
  const view = new FakeElement('div', {}, document)
  const column = new FakeElement('div', { 'data-chat-flow': '' }, document)
  view.append(column)
  scroller.append(view)
  document.body.append(scroller)

  // The view's initial settle hold ends; the running Think row is opened by us.
  const think = makeRow({ 'data-variant': 'think', 'data-state': 'running' }, { parent: column })
  await settle()
  assert.equal(think.clicks, 0, 'the first rows still wait for the initial view hold')
  assert.equal(timers.size, 1)
  const [[mountTimerId, mountTimer]] = [...timers.entries()]
  mountTimer.run()
  await settle()
  assert.equal(think.clicks, 1)
  assert.equal(think.toggle.getAttribute('aria-expanded'), 'true')
  assert.equal(timers.size, 1, 'the initial expand immediately starts its post-click barrier')
  assert.equal(timers.has(mountTimerId), false, 'the mount timer is consumed')
  assert.equal(scroller.listeners.get('scrollend')?.size, 1)
  const firstBarrierId = [...timers.keys()][0]
  assert.notEqual(firstBarrierId, mountTimerId)

  // The real host commits a React disclosure update asynchronously after
  // click() returns. A settled row does not collapse while its expand click is
  // still cooling; releasing that barrier clicks collapse once, keeping
  // aria-expanded=true until the deferred commit below lands.
  let releaseCommit = null
  const commitGate = new Promise((resolve) => { releaseCommit = resolve })
  think.toggle.onClick = () => {
    think.clicks += 1
    commitGate.then(() => think.setExpanded(false))
  }
  think.root.setAttribute('data-state', 'ok')
  await settle()
  assert.equal(think.clicks, 1, 'a row settling during its expand cooling window is not collapsed early')
  assert.equal(think.toggle.getAttribute('aria-expanded'), 'true')
  scroller.dispatchEvent('scrollend')
  await settle()
  assert.equal(think.clicks, 2, 'the plugin clicks its settled Think row once to collapse it')
  assert.equal(think.toggle.getAttribute('aria-expanded'), 'true', 'the host has not committed the close yet')
  assert.equal(timers.size, 1, 'the collapse click starts its settle barrier immediately')
  assert.equal([...timers.values()][0].ms, 120)
  assert.equal(scroller.listeners.get('scrollend')?.size, 1)
  const [[collapseBarrierId, collapseBarrier]] = [...timers.entries()]
  assert.notEqual(collapseBarrierId, firstBarrierId)
  releaseCommit()
  await settle()
  assert.equal(think.toggle.getAttribute('aria-expanded'), 'false', 'the asynchronous aria-expanded=false commit lands')
  assert.equal(timers.size, 1, 'the deferred commit joins the already active barrier')
  assert.equal(timers.has(collapseBarrierId), true)
  assert.equal([...timers.values()][0], collapseBarrier, 'the commit neither restarts nor adds a timer')

  // The next live steps arrive while the host is still settling that close.
  // They stay collapsed instead of racing another click; appending them does
  // not replace the original fallback timer.
  const next = makeRow({ 'data-variant': 'think', 'data-state': 'running' }, { parent: column })
  const later = makeRow({ 'data-variant': 'think', 'data-state': 'running' }, { parent: column })
  await settle()
  assert.equal(next.clicks, 0, 'the following running Think row is held until the close settles')
  assert.equal(later.clicks, 0)
  assert.equal(next.toggle.getAttribute('aria-expanded'), 'false')
  assert.equal(timers.size, 1, 'streaming rows reuse the post-collapse hold')
  assert.equal([...timers.values()][0], collapseBarrier)

  // Only this flow's real scrollend releases the collapse barrier. The next
  // running row then expands, but the batch stops there: the row behind it
  // must wait for that expand click's own cooling barrier too. The cleared
  // collapse fallback is inert if invoked late.
  const stale = collapseBarrier.run
  const wrongTarget = new FakeElement('div', {}, document)
  for (const listener of [...(scroller.listeners.get('scrollend') ?? [])]) {
    listener({ type: 'scrollend', target: wrongTarget })
  }
  await settle()
  assert.equal(next.clicks, 0, 'an unrelated scrollend cannot release the post-collapse hold')
  scroller.dispatchEvent('scrollend')
  await settle()
  assert.equal(next.clicks, 1)
  assert.equal(later.clicks, 0, 'the next running row waits behind the expand cooling it shares the batch with')
  assert.equal(next.toggle.getAttribute('aria-expanded'), 'true')
  assert.equal(later.toggle.getAttribute('aria-expanded'), 'false')
  assert.equal(timers.size, 1, 'the next expand starts its own per-flow barrier')
  assert.equal(scroller.listeners.get('scrollend')?.size, 1)
  assert.equal(timers.has(collapseBarrierId), false, 'scrollend clears the collapse fallback timer')
  const [[nextBarrierId, nextBarrier]] = [...timers.entries()]
  assert.notEqual(nextBarrierId, collapseBarrierId)
  stale()
  await settle()
  assert.equal(next.clicks, 1)
  assert.equal(later.clicks, 0, 'a stale collapse callback cannot release the newer expand barrier')
  assert.equal(timers.has(nextBarrierId), true)
  scroller.dispatchEvent('scrollend')
  await settle()
  assert.equal(next.clicks, 1)
  assert.equal(later.clicks, 1, 'the later row expands after the next row has settled')
  assert.equal(later.toggle.getAttribute('aria-expanded'), 'true')
  assert.equal(timers.size, 1, 'the later expand also starts its own cooling barrier')
  const laterBarrierId = [...timers.keys()][0]
  assert.notEqual(laterBarrierId, nextBarrierId)
  assert.equal(timers.has(nextBarrierId), false)
  scroller.dispatchEvent('scrollend')
  await settle()
  assert.equal(timers.size, 0)
  assert.equal(scroller.listeners.get('scrollend')?.size, 0)

  // A second collapse that commits synchronously can happen during a flush
  // that already queued another running row. That row must be re-queued, not
  // clicked alongside the close, and must expand after the next scrollend.
  next.root.setAttribute('data-state', 'ok')
  const third = makeRow({ 'data-variant': 'think', 'data-state': 'running' }, { parent: column })
  await settle()
  assert.equal(next.clicks, 2, 'the synchronous closing click still runs')
  assert.equal(next.toggle.getAttribute('aria-expanded'), 'false')
  assert.equal(third.clicks, 0, 'a running row already queued behind the synchronous close waits for the hold')
  assert.equal(third.toggle.getAttribute('aria-expanded'), 'false')
  assert.equal(timers.size, 1)
  scroller.dispatchEvent('scrollend')
  await settle()
  assert.equal(third.clicks, 1, 'the re-queued row expands once after its scroller settles')
  assert.equal(third.toggle.getAttribute('aria-expanded'), 'true')
  assert.equal(timers.size, 1, 'the re-queued expand starts its own cooling barrier')
  assert.equal(scroller.listeners.get('scrollend')?.size, 1)
  scroller.dispatchEvent('scrollend')
  await settle()
  assert.equal(timers.size, 0)
  assert.equal(scroller.listeners.get('scrollend')?.size, 0)
  runtime.dispose()
})

test('auto-disclosure serializes expand clicks: same-batch and newly arriving running rows wait for the scroller to settle', async () => {
  const { createAutoDisclosureRuntime } = loadBundle({ hasDocument: false }).plugin.__internals
  const { document, makeRow, FakeElement, FakeMutationObserver } = makeFakeDom()
  const settle = async () => { for (let i = 0; i < 240; i++) await Promise.resolve() }
  const timers = new Map()
  const delays = []
  let nextTimer = 1
  const runtime = createAutoDisclosureRuntime({
    document, MutationObserver: FakeMutationObserver, enabled: true, now: () => 610000,
    defer: (run) => queueMicrotask(run),
    setTimeout: (run, ms) => { const id = nextTimer++; timers.set(id, { run, ms }); delays.push(ms); return id },
    clearTimeout: (id) => { timers.delete(id) },
  })
  await settle()

  const scroller = new FakeElement('div', { 'data-conversation-scroll': '' }, document)
  const view = new FakeElement('div', {}, document)
  const column = new FakeElement('div', { 'data-chat-flow': '' }, document)
  view.append(column)
  scroller.append(view)
  // Two running rows arrive in the same mount batch, both collapsed.
  const first = makeRow({ 'data-variant': 'think', 'data-state': 'running' }, { parent: column })
  const second = makeRow({ 'data-variant': 'think', 'data-state': 'running' }, { parent: column })
  document.body.append(scroller)
  await settle()
  assert.equal(first.clicks, 0)
  assert.equal(second.clicks, 0)
  assert.equal(timers.size, 1)
  assert.deepEqual(delays, [120], 'one mount barrier for both rows')
  const [[mountTimerId, mountTimer]] = [...timers.entries()]

  // The mount hold ends. The first row expands, and that expand click alone
  // must stop the batch: the old runtime clicked the second row immediately.
  scroller.dispatchEvent('scrollend')
  await settle()
  assert.equal(first.clicks, 1)
  assert.equal(first.toggle.getAttribute('aria-expanded'), 'true')
  assert.equal(second.clicks, 0, 'the second running row is not clicked in the same pass as the first expand')
  assert.equal(second.toggle.getAttribute('aria-expanded'), 'false')
  assert.equal(timers.size, 1, 'the first expand immediately arms the flow post-click barrier')
  assert.equal(timers.has(mountTimerId), false)
  assert.deepEqual(delays, [120, 120])
  const [[expandTimerId, expandTimer]] = [...timers.entries()]
  assert.notEqual(expandTimerId, mountTimerId)
  assert.equal(expandTimer.ms, 120)
  assert.equal(scroller.listeners.get('scrollend')?.size, 1, 'the one barrier listens to the owning scrollport')

  // A third running row arrives while the first expand is still cooling. It
  // must wait too, and it neither resets the started timer nor adds another.
  const third = makeRow({ 'data-variant': 'think', 'data-state': 'running' }, { parent: column })
  await settle()
  assert.equal(second.clicks, 0)
  assert.equal(third.clicks, 0, 'a newly arriving running row waits for the active expand barrier')
  assert.equal(timers.size, 1)
  assert.equal(timers.has(expandTimerId), true, 'the started fallback deadline is not reset')
  assert.equal([...timers.values()][0], expandTimer)
  assert.deepEqual(delays, [120, 120])

  // A scrollend from any other target cannot release the flow's barrier.
  const wrongTarget = new FakeElement('div', {}, document)
  for (const listener of [...(scroller.listeners.get('scrollend') ?? [])]) {
    listener({ type: 'scrollend', target: wrongTarget })
  }
  await settle()
  assert.equal(second.clicks, 0)
  assert.equal(third.clicks, 0)
  assert.equal(timers.has(expandTimerId), true)

  // Let the one-shot 120 ms fallback expire instead of a scrollend. It releases
  // exactly one further click: the second row expands and arms its own barrier,
  // while the third row keeps waiting for that new barrier.
  expandTimer.run()
  await settle()
  assert.equal(first.clicks, 1)
  assert.equal(second.clicks, 1, 'the fallback releases the waiting second row')
  assert.equal(second.toggle.getAttribute('aria-expanded'), 'true')
  assert.equal(third.clicks, 0, 'the fallback does not release two clicks at once')
  assert.equal(third.toggle.getAttribute('aria-expanded'), 'false')
  assert.equal(timers.size, 1)
  assert.equal(timers.has(expandTimerId), false)
  const [[secondBarrierId, secondBarrier]] = [...timers.entries()]
  assert.notEqual(secondBarrierId, expandTimerId)
  assert.equal(secondBarrier.ms, 120)
  assert.deepEqual(delays, [120, 120, 120])

  // Only the owning scroller's scrollend releases the second expand barrier.
  // Stale callbacks from the mount and first-expand barriers stay inert.
  scroller.dispatchEvent('scrollend')
  await settle()
  assert.equal(second.clicks, 1)
  assert.equal(third.clicks, 1, 'the third row expands after the second row click has settled')
  assert.equal(third.toggle.getAttribute('aria-expanded'), 'true')
  assert.equal(timers.size, 1, 'the third expand also arms its own cooling barrier')
  const thirdBarrierId = [...timers.keys()][0]
  assert.notEqual(thirdBarrierId, secondBarrierId)
  assert.deepEqual(delays, [120, 120, 120, 120])
  mountTimer.run()
  expandTimer.run()
  secondBarrier.run()
  await settle()
  assert.equal(second.clicks, 1)
  assert.equal(third.clicks, 1, 'stale mount and expand fallbacks cannot release the current barrier')
  assert.equal(timers.has(thirdBarrierId), true)
  for (const listener of [...(scroller.listeners.get('scrollend') ?? [])]) {
    listener({ type: 'scrollend', target: wrongTarget })
  }
  await settle()
  assert.equal(timers.has(thirdBarrierId), true, 'an unrelated scrollend leaves the third barrier in place')
  scroller.dispatchEvent('scrollend')
  await settle()
  assert.equal(timers.size, 0)
  assert.equal(scroller.listeners.get('scrollend')?.size, 0)
  runtime.dispose()
})

test('auto-disclosure gives a late asynchronous collapse commit its own cooling window without restarting an active barrier', async () => {
  const { createAutoDisclosureRuntime } = loadBundle({ hasDocument: false }).plugin.__internals
  const { document, makeRow, FakeElement, FakeMutationObserver } = makeFakeDom()
  const settle = async () => { for (let i = 0; i < 240; i++) await Promise.resolve() }
  const timers = new Map()
  const delays = []
  let nextTimer = 1
  const runtime = createAutoDisclosureRuntime({
    document, MutationObserver: FakeMutationObserver, enabled: true, now: () => 620000,
    defer: (run) => queueMicrotask(run),
    setTimeout: (run, ms) => { const id = nextTimer++; timers.set(id, { run, ms }); delays.push(ms); return id },
    clearTimeout: (id) => { timers.delete(id) },
  })
  await settle()

  const scroller = new FakeElement('div', { 'data-conversation-scroll': '' }, document)
  const column = new FakeElement('div', { 'data-chat-flow': '' }, document)
  const closing = makeRow({ 'data-variant': 'think', 'data-state': 'running' }, { parent: column })
  scroller.append(column)
  document.body.append(scroller)
  await settle()
  assert.equal(timers.size, 1)
  scroller.dispatchEvent('scrollend')
  await settle()
  assert.equal(closing.clicks, 1)
  assert.equal(timers.size, 1, 'the expand click barrier covers the row until it has settled')
  assert.equal(delays.length, 2)
  scroller.dispatchEvent('scrollend')
  await settle()
  assert.equal(timers.size, 0)
  assert.equal(delays.length, 2)

  // The host will commit the collapse late, after the click's own barrier has
  // already released (its fallback is NOT allowed to wait for aria forever).
  let releaseCommit = null
  const commitGate = new Promise((resolve) => { releaseCommit = resolve })
  closing.toggle.onClick = () => {
    closing.clicks += 1
    commitGate.then(() => closing.setExpanded(false))
  }
  closing.root.setAttribute('data-state', 'ok')
  await settle()
  assert.equal(closing.clicks, 2, 'the settled owned row is clicked closed')
  assert.equal(closing.toggle.getAttribute('aria-expanded'), 'true', 'the host has not committed the close yet')
  assert.equal(timers.size, 1, 'the collapse click sets one barrier immediately')
  assert.equal(delays.length, 3)
  // Let the click barrier release while the host has still not committed.
  const collapseClickTimer = [...timers.values()][0]
  collapseClickTimer.run()
  await settle()
  assert.equal(timers.size, 0, 'the click fallback does not wait forever for a slow host commit')
  assert.equal(closing.clicks, 2, 'an uncommitted close is not retried inside the one-second throttle')
  assert.equal(closing.toggle.getAttribute('aria-expanded'), 'true')

  // Now the asynchronous aria-expanded=false commit lands after the click
  // barrier released. It starts a fresh cooling window from the commit itself,
  // so the queued running row cannot be clicked on top of the host handoff.
  releaseCommit()
  await settle()
  assert.equal(closing.toggle.getAttribute('aria-expanded'), 'false')
  assert.equal(timers.size, 1, 'the late commit starts a fresh settle barrier')
  assert.equal(delays.length, 4)
  const [[commitBarrierId, commitBarrier]] = [...timers.entries()]
  assert.equal(commitBarrier.ms, 120)
  const next = makeRow({ 'data-variant': 'think', 'data-state': 'running' }, { parent: column })
  await settle()
  assert.equal(next.clicks, 0, 'the next running row waits for the late commit to cool down')
  assert.equal(timers.size, 1, 'the new row reuses the commit barrier without resetting its deadline')
  assert.equal(delays.length, 4)
  assert.equal(timers.has(commitBarrierId), true)
  assert.equal(scroller.listeners.get('scrollend')?.size, 1)
  scroller.dispatchEvent('scrollend')
  await settle()
  assert.equal(timers.has(commitBarrierId), false)
  assert.equal(next.clicks, 1, 'after the late commit settles the queued row expands once')
  assert.equal(next.toggle.getAttribute('aria-expanded'), 'true')
  assert.equal(timers.size, 1, 'that expand starts its own cooling barrier')
  assert.equal(delays.length, 5)
  scroller.dispatchEvent('scrollend')
  await settle()
  assert.equal(timers.size, 0)
  assert.equal(scroller.listeners.get('scrollend')?.size, 0)
  runtime.dispose()
})

test('auto-disclosure keeps closing ownership through a cooldown requeue so a late commit still cools the next Think or step group', async () => {
  const { createAutoDisclosureRuntime } = loadBundle({ hasDocument: false }).plugin.__internals
  const { document, makeRow, makeGroup, FakeElement, FakeMutationObserver } = makeFakeDom()
  const settle = async () => { for (let i = 0; i < 240; i++) await Promise.resolve() }
  const timers = new Map()
  let nextTimer = 1
  let clock = 640000
  const runtime = createAutoDisclosureRuntime({
    document, MutationObserver: FakeMutationObserver, enabled: true, now: () => clock,
    defer: (run) => queueMicrotask(run),
    setTimeout: (run, ms) => { const id = nextTimer++; timers.set(id, { run, ms }); return id },
    clearTimeout: (id) => { timers.delete(id) },
  })
  await settle()

  const scroller = new FakeElement('div', { 'data-conversation-scroll': '' }, document)
  const view = new FakeElement('div', {}, document)
  const column = new FakeElement('div', { 'data-chat-flow': '' }, document)
  view.append(column)
  scroller.append(view)
  const closing = makeRow({ 'data-variant': 'think', 'data-state': 'running' }, { parent: column })
  document.body.append(scroller)
  await settle()
  assert.equal(timers.size, 1, 'the freshly mounted flow starts with its mount hold')
  assert.equal(closing.clicks, 0)
  assert.equal([...timers.values()][0].ms, 120)
  scroller.dispatchEvent('scrollend')
  await settle()
  assert.equal(closing.clicks, 1, 'the running Think row expands once the mount hold releases')
  assert.equal(closing.toggle.getAttribute('aria-expanded'), 'true')
  assert.equal(timers.size, 1, 'the expand click starts its own cooling barrier')
  scroller.dispatchEvent('scrollend')
  await settle()
  assert.equal(timers.size, 0)
  assert.equal(runtime.trackedCount, 1, 'the confirmed open Think row is owned')

  // The host commits the collapse late, after the click's own cooling window
  // has released (the asynchronous React commit from the original probe).
  let releaseCommit = null
  const commitGate = new Promise((resolve) => { releaseCommit = resolve })
  closing.toggle.onClick = () => {
    closing.clicks += 1
    commitGate.then(() => closing.setExpanded(false))
  }
  closing.root.setAttribute('data-state', 'ok')
  await settle()
  assert.equal(closing.clicks, 2, 'the settled owned Think row is clicked closed once')
  assert.equal(closing.toggle.getAttribute('aria-expanded'), 'true', 'the host has not committed the close yet')
  assert.equal(timers.size, 1, 'the collapse click arms a 120 ms cooling barrier')
  assert.equal([...timers.values()][0].ms, 120)
  const [[collapseBarrierId, collapseBarrier]] = [...timers.entries()]

  // A normal childList commit inside the still-open body requeues the row
  // while that click cooling barrier is active. It must neither click again nor
  // land on top of the host commit.
  const innerSpan = new FakeElement('span', {}, document)
  closing.root.append(innerSpan)
  await settle()
  assert.equal(closing.clicks, 2)
  assert.equal(timers.size, 1, 'the inner mutation reuses the active click barrier')
  assert.equal(timers.has(collapseBarrierId), true)

  // The barrier releases and the throttled re-evaluation returns action=null.
  // This is the probe that used to drop the `closing` entry (tracked 0, timers 0).
  clock += 120
  collapseBarrier.run()
  await settle()
  assert.equal(closing.clicks, 2, 'the collapse is still throttled; no second click yet')
  assert.equal(closing.toggle.getAttribute('aria-expanded'), 'true')
  assert.equal(timers.size, 0, 'the collapse click fallback has released')
  assert.equal(runtime.trackedCount, 1, 'the closing entry and its retry budget survive the throttled requeue')

  // The late aria-expanded=false commit now lands. noteOwnedCollapse can still
  // see `closing` and must start a fresh 120 ms cooling barrier from the commit.
  releaseCommit()
  await settle()
  assert.equal(closing.toggle.getAttribute('aria-expanded'), 'false', 'the delayed host commit lands')
  assert.equal(timers.size, 1, 'the late commit starts a fresh cooling barrier')
  assert.equal([...timers.values()][0].ms, 120)
  const [[commitBarrierId, commitBarrier]] = [...timers.entries()]
  assert.notEqual(commitBarrierId, collapseBarrierId)
  assert.equal(closing.clicks, 2, 'landing the commit never adds another click')
  assert.equal(runtime.trackedCount, 1, 'the confirmed collapse is cleaned up only on its next evaluation')

  // The next running Think and a live step group arrive while the late-commit
  // cooling window is still active. Neither may be clicked before it releases.
  const nextThink = makeRow({ 'data-variant': 'think', 'data-state': 'running' }, { parent: column })
  const nextGroup = makeGroup({ live: true, parent: column })
  await settle()
  assert.equal(nextThink.clicks, 0, 'the next running Think row waits for the late commit to cool down')
  assert.equal(nextThink.toggle.getAttribute('aria-expanded'), 'false')
  assert.equal(nextGroup.clicks, 0, 'the next live step-group header also waits for the late commit to cool down')
  assert.equal(nextGroup.button.getAttribute('aria-expanded'), 'false')
  assert.equal(timers.size, 1, 'both candidates reuse the commit barrier without resetting its deadline')
  assert.equal(timers.has(commitBarrierId), true)

  commitBarrier.run()
  await settle()
  assert.equal(closing.clicks, 2, 'the confirmed row is not clicked again')
  assert.equal(nextThink.toggle.getAttribute('aria-expanded'), 'true', 'the next Think row expands only after the commit cooling releases')
  assert.equal(nextThink.clicks, 1)
  assert.equal(nextGroup.clicks, 0, 'the group header still waits behind the new Think click cooling window')
  assert.equal(nextGroup.button.getAttribute('aria-expanded'), 'false')
  assert.equal(runtime.trackedCount, 1, 'the confirmed first row is released; only the newly owned Think row is tracked')
  assert.equal(timers.size, 1, 'the next Think expand starts its own 120 ms cooling barrier')
  const [[nextThinkBarrierId, nextThinkBarrier]] = [...timers.entries()]
  assert.notEqual(nextThinkBarrierId, commitBarrierId)
  assert.equal(nextThinkBarrier.ms, 120)

  nextThinkBarrier.run()
  await settle()
  assert.equal(nextGroup.button.getAttribute('aria-expanded'), 'true', 'the live group header opens after the Think cooling releases')
  assert.equal(nextGroup.clicks, 1)
  assert.equal(runtime.trackedCount, 2, 'only the live Think row and the opened group header remain owned')
  assert.equal(timers.size, 1, 'the group header click starts its own cooling barrier')
  const [[groupBarrierId, groupBarrier]] = [...timers.entries()]
  assert.notEqual(groupBarrierId, nextThinkBarrierId)
  assert.equal(groupBarrier.ms, 120)
  groupBarrier.run()
  await settle()
  assert.equal(timers.size, 0)
  assert.equal(closing.clicks, 2)
  assert.equal(nextThink.clicks, 1)
  assert.equal(nextGroup.clicks, 1)
  runtime.dispose()
  assert.equal(runtime.trackedCount, 0)

  // Preserved closing ownership is still bounded: a host that ignores every
  // collapse click gets at most the remaining retry budget, then the finished
  // closing entry is released instead of pinning the row forever.
  {
    const { document, makeRow, FakeMutationObserver } = makeFakeDom()
    const timers = new Map()
    let nextTimer = 1
    let clock = 650000
    const runtime = createAutoDisclosureRuntime({
      document, MutationObserver: FakeMutationObserver, enabled: true, now: () => clock,
      defer: (run) => queueMicrotask(run),
      setTimeout: (run, ms) => { const id = nextTimer++; timers.set(id, { run, ms }); return id },
      clearTimeout: (id) => { timers.delete(id) },
    })
    await settle()
    const stubborn = makeRow({ 'data-variant': 'think', 'data-state': 'running' })
    await settle()
    assert.equal(stubborn.clicks, 1, 'the running Think row expands once')
    assert.equal(timers.size, 1)
    ;[...timers.values()][0].run()
    await settle()
    assert.equal(timers.size, 0)
    assert.equal(runtime.trackedCount, 1)

    // The host ignores every collapse click: aria-expanded stays true.
    stubborn.toggle.onClick = () => { stubborn.clicks += 1 }
    stubborn.root.setAttribute('data-state', 'ok')
    await settle()
    assert.equal(stubborn.clicks, 2, 'first collapse attempt')
    assert.equal(stubborn.toggle.getAttribute('aria-expanded'), 'true')
    assert.equal(runtime.trackedCount, 1)
    assert.equal(timers.size, 1)
    ;[...timers.values()][0].run()
    await settle()
    assert.equal(timers.size, 0)

    // A mutation after the one-second throttle retries the collapse; the
    // closing entry keeps its budget across the requeue.
    clock += 1000
    stubborn.root.setAttribute('data-state', 'error')
    await settle()
    assert.equal(stubborn.clicks, 3, 'second collapse attempt after the throttle')
    assert.equal(runtime.trackedCount, 1)
    assert.equal(timers.size, 1)
    ;[...timers.values()][0].run()
    await settle()
    assert.equal(timers.size, 0)

    clock += 1000
    stubborn.root.setAttribute('data-state', 'ok')
    await settle()
    assert.equal(stubborn.clicks, 4, 'third and final collapse attempt')
    assert.equal(runtime.trackedCount, 1)
    assert.equal(timers.size, 1)
    ;[...timers.values()][0].run()
    await settle()
    assert.equal(timers.size, 0)

    // With the budget exhausted, the next evaluation is final cleanup: no
    // click, no strong tracked entry, no timer.
    clock += 1000
    stubborn.root.setAttribute('data-state', 'error')
    await settle()
    assert.equal(stubborn.clicks, 4, 'the exhausted closing entry is never clicked again')
    assert.equal(runtime.trackedCount, 0, 'the exhausted closing entry is released from tracked')
    assert.equal(timers.size, 0)
    runtime.dispose()
  }
})

test('auto-disclosure keeps the final collapse attempt closing through its throttle window so its late commit still cools following candidates', async () => {
  const { createAutoDisclosureRuntime } = loadBundle({ hasDocument: false }).plugin.__internals
  const { document, makeRow, makeGroup, FakeElement, FakeMutationObserver } = makeFakeDom()
  const settle = async () => { for (let i = 0; i < 240; i++) await Promise.resolve() }
  const timers = new Map()
  let nextTimer = 1
  let clock = 660000
  const runtime = createAutoDisclosureRuntime({
    document, MutationObserver: FakeMutationObserver, enabled: true, now: () => clock,
    defer: (run) => queueMicrotask(run),
    setTimeout: (run, ms) => { const id = nextTimer++; timers.set(id, { run, ms }); return id },
    clearTimeout: (id) => { timers.delete(id) },
  })
  await settle()

  const think = makeRow({ 'data-variant': 'think', 'data-state': 'running' })
  await settle()
  assert.equal(think.clicks, 1, 'the running Think row expands once')
  assert.equal(timers.size, 1)
  assert.equal([...timers.values()][0].ms, 120)
  ;[...timers.values()][0].run()
  await settle()
  assert.equal(timers.size, 0)
  assert.equal(runtime.trackedCount, 1)

  // The host ignores the first two collapse clicks; the third is the last try.
  think.toggle.onClick = () => { think.clicks += 1 }
  think.root.setAttribute('data-state', 'ok')
  await settle()
  assert.equal(think.clicks, 2, 'first collapse click')
  assert.equal(timers.size, 1)
  ;[...timers.values()][0].run()
  await settle()
  assert.equal(timers.size, 0)
  assert.equal(runtime.trackedCount, 1, 'first ignored try keeps ownership')

  clock += 1000
  think.root.setAttribute('data-state', 'error')
  await settle()
  assert.equal(think.clicks, 3, 'second collapse click after the throttle')
  assert.equal(timers.size, 1)
  ;[...timers.values()][0].run()
  await settle()
  assert.equal(timers.size, 0)
  assert.equal(runtime.trackedCount, 1, 'second ignored try keeps ownership')

  clock += 1000
  think.root.setAttribute('data-state', 'ok')
  await settle()
  assert.equal(think.clicks, 4, 'third and final collapse click')
  assert.equal(think.toggle.getAttribute('aria-expanded'), 'true', 'the host still has not committed')
  assert.equal(runtime.trackedCount, 1)
  assert.equal(timers.size, 1)
  const [[finalClickBarrierId, finalClickBarrier]] = [...timers.entries()]
  assert.equal(finalClickBarrier.ms, 120)

  // A childList mutation inside the still-open body requeues the row while the
  // final attempt's click cooling barrier is active.
  const innerSpan = new FakeElement('span', {}, document)
  think.root.append(innerSpan)
  await settle()
  assert.equal(think.clicks, 4)
  assert.equal(timers.size, 1)
  assert.equal(timers.has(finalClickBarrierId), true)

  // Release the 120 ms click barrier while still inside the 1 s same-action
  // window. The throttled re-evaluation returns action=null; the final attempt
  // must keep its closing entry for the host's late confirmation. (Before the
  // fix this dropped tracked to 0 here.)
  clock += 120
  finalClickBarrier.run()
  await settle()
  assert.equal(think.clicks, 4, 'the exhausted action does not click a fourth time')
  assert.equal(think.toggle.getAttribute('aria-expanded'), 'true')
  assert.equal(timers.size, 0)
  assert.equal(runtime.trackedCount, 1, 'the final attempt stays closing inside its throttle window')

  // The host now lands the delayed aria-expanded=false commit for the final
  // attempt. It must still find `closing` and get a fresh 120 ms cooling barrier.
  think.setExpanded(false)
  await settle()
  assert.equal(think.toggle.getAttribute('aria-expanded'), 'false', 'the delayed commit lands')
  assert.equal(timers.size, 1, 'the final attempt late commit starts a new cooling barrier')
  assert.equal([...timers.values()][0].ms, 120)
  const [[finalCommitBarrierId, finalCommitBarrier]] = [...timers.entries()]
  assert.notEqual(finalCommitBarrierId, finalClickBarrierId)
  assert.equal(think.clicks, 4, 'landing the commit never adds another click')
  assert.equal(runtime.trackedCount, 1)

  // The next running Think and live step group arrive while that final commit
  // is cooling. They must wait, then open one at a time after their own cooldowns.
  const nextThink = makeRow({ 'data-variant': 'think', 'data-state': 'running' })
  const nextGroup = makeGroup({ live: true })
  await settle()
  assert.equal(nextThink.clicks, 0, 'the next running Think row waits for the final late commit')
  assert.equal(nextThink.toggle.getAttribute('aria-expanded'), 'false')
  assert.equal(nextGroup.clicks, 0, 'the next live step group also waits for the final late commit')
  assert.equal(nextGroup.button.getAttribute('aria-expanded'), 'false')
  assert.equal(timers.size, 1, 'both candidates reuse the final commit barrier')
  assert.equal(timers.has(finalCommitBarrierId), true)

  finalCommitBarrier.run()
  await settle()
  assert.equal(think.clicks, 4, 'the confirmed final attempt is not clicked again')
  assert.equal(nextThink.toggle.getAttribute('aria-expanded'), 'true', 'the next Think expands only after the final commit cooling releases')
  assert.equal(nextThink.clicks, 1)
  assert.equal(nextGroup.clicks, 0, 'the group header waits behind the next Think click cooling')
  assert.equal(nextGroup.button.getAttribute('aria-expanded'), 'false')
  assert.equal(runtime.trackedCount, 1, 'the confirmed row is released; only the opened Think row is tracked')
  assert.equal(timers.size, 1)
  const [[nextThinkBarrierId, nextThinkBarrier]] = [...timers.entries()]
  assert.notEqual(nextThinkBarrierId, finalCommitBarrierId)
  assert.equal(nextThinkBarrier.ms, 120)

  nextThinkBarrier.run()
  await settle()
  assert.equal(nextGroup.button.getAttribute('aria-expanded'), 'true', 'the live group header opens after the Think cooldown')
  assert.equal(nextGroup.clicks, 1)
  assert.equal(runtime.trackedCount, 2, 'only the opened Think row and the owned group header remain tracked')
  assert.equal(timers.size, 1)
  const [[nextGroupBarrierId, nextGroupBarrier]] = [...timers.entries()]
  assert.notEqual(nextGroupBarrierId, nextThinkBarrierId)
  assert.equal(nextGroupBarrier.ms, 120)
  nextGroupBarrier.run()
  await settle()
  assert.equal(timers.size, 0)
  assert.equal(think.clicks, 4)
  assert.equal(nextThink.clicks, 1)
  assert.equal(nextGroup.clicks, 1)
  runtime.dispose()
  assert.equal(runtime.trackedCount, 0)
})

test('auto-disclosure keeps the global click gate closed until every overlapping flow click barrier has released', async () => {
  const { createAutoDisclosureRuntime } = loadBundle({ hasDocument: false }).plugin.__internals

  const runScenario = async (firstToRelease) => {
    const { document, makeRow, FakeElement, FakeMutationObserver } = makeFakeDom()
    const settle = async () => { for (let i = 0; i < 240; i++) await Promise.resolve() }
    const timers = new Map()
    let nextTimer = 1
    const runtime = createAutoDisclosureRuntime({
      document, MutationObserver: FakeMutationObserver, enabled: true, now: () => 630000,
      defer: (run) => queueMicrotask(run),
      setTimeout: (run, ms) => { const id = nextTimer++; timers.set(id, { run, ms }); return id },
      clearTimeout: (id) => { timers.delete(id) },
    })
    try {
      await settle()
      const makeFlow = (key) => {
        const scroller = new FakeElement('div', { 'data-conversation-scroll': '' }, document)
        const view = new FakeElement('div', {}, document)
        const column = new FakeElement('div', { 'data-chat-flow': key }, document)
        view.append(column)
        scroller.append(view)
        return { scroller, column }
      }

      // Flow A: a plugin-opened row settles and is clicked closed, but the
      // host's aria-expanded=false commit is delayed past the click barrier.
      const flowA = makeFlow('flow-a')
      const late = makeRow({ 'data-variant': 'think', 'data-state': 'running' }, { parent: flowA.column })
      document.body.append(flowA.scroller)
      await settle()
      assert.equal(timers.size, 1, `${firstToRelease}: flow A mount barrier`)
      flowA.scroller.dispatchEvent('scrollend')
      await settle()
      assert.equal(late.clicks, 1, `${firstToRelease}: flow A row expands after its mount settles`)
      assert.equal(timers.size, 1, 'the expand click arms flow A post-click barrier')
      flowA.scroller.dispatchEvent('scrollend')
      await settle()
      assert.equal(timers.size, 0)

      let releaseCommit = null
      const commitGate = new Promise((resolve) => { releaseCommit = resolve })
      late.toggle.onClick = () => {
        late.clicks += 1
        commitGate.then(() => late.setExpanded(false))
      }
      late.root.setAttribute('data-state', 'ok')
      await settle()
      assert.equal(late.clicks, 2, `${firstToRelease}: flow A row clicked closed once`)
      assert.equal(late.toggle.getAttribute('aria-expanded'), 'true', 'flow A close not committed yet')
      assert.equal(timers.size, 1, 'flow A collapse click barrier is active')
      ;[...timers.values()][0].run()
      await settle()
      assert.equal(timers.size, 0, 'flow A click barrier released before its late commit')
      assert.equal(late.clicks, 2)

      // Flow B: the ordinary next click. Its post-click cooling starts while
      // flow A's collapse is still open and uncommitted.
      const flowB = makeFlow('flow-b')
      const bRow = makeRow({ 'data-variant': 'think', 'data-state': 'running' }, { parent: flowB.column })
      document.body.append(flowB.scroller)
      await settle()
      assert.equal(timers.size, 1, 'flow B mount barrier')
      flowB.scroller.dispatchEvent('scrollend')
      await settle()
      assert.equal(bRow.clicks, 1, 'flow B row expands after its mount settles')
      assert.equal(timers.size, 1, 'flow B expand click barrier is active')
      const bTimerId = [...timers.keys()][0]

      // Flow C mounts and its own mount barrier is released while flow B's
      // click barrier is still cooling. Its running row must stay queued.
      const flowC = makeFlow('flow-c')
      const cRow = makeRow({ 'data-variant': 'think', 'data-state': 'running' }, { parent: flowC.column })
      document.body.append(flowC.scroller)
      await settle()
      assert.equal(timers.size, 2, 'flow C mount barrier coexists with flow B click barrier')
      flowC.scroller.dispatchEvent('scrollend')
      await settle()
      assert.equal(timers.size, 1)
      assert.equal(timers.has(bTimerId), true)
      assert.equal(cRow.clicks, 0, 'flow C row waits while flow B click barrier is cooling')

      // The delayed flow A aria-expanded=false commit lands now. It adds a
      // second click barrier while flow B's click barrier is still active.
      releaseCommit()
      await settle()
      assert.equal(late.toggle.getAttribute('aria-expanded'), 'false')
      assert.equal(timers.size, 2, 'flow A late-commit barrier and flow B click barrier coexist')
      assert.equal(timers.has(bTimerId), true, 'the late commit does not reset flow B barrier')
      const aTimerId = [...timers.keys()].find((id) => id !== bTimerId)
      assert.notEqual(aTimerId, undefined)
      assert.equal(cRow.clicks, 0, 'the waiting row stays queued while two flow click barriers are active')
      assert.equal(flowA.scroller.listeners.get('scrollend')?.size, 1)
      assert.equal(flowB.scroller.listeners.get('scrollend')?.size, 1)
      assert.equal(flowC.scroller.listeners.get('scrollend')?.size, 0)

      const savedFallbacks = new Map([...timers.entries()].map(([id, timer]) => [id, timer.run]))
      const releaseA = () => flowA.scroller.dispatchEvent('scrollend')
      const releaseB = () => flowB.scroller.dispatchEvent('scrollend')
      const first = firstToRelease === 'a'
        ? { release: releaseA, id: aTimerId, name: 'flow A late-commit' }
        : { release: releaseB, id: bTimerId, name: 'flow B click' }
      const second = firstToRelease === 'a'
        ? { release: releaseB, id: bTimerId, name: 'flow B click' }
        : { release: releaseA, id: aTimerId, name: 'flow A late-commit' }

      // Releasing either barrier first must not open the global gate while
      // the other flow's click barrier is still active. Its saved fallback
      // callback is already inert and cannot release the remaining barrier.
      first.release()
      await settle()
      assert.equal(cRow.clicks, 0, `${firstToRelease}: ${first.name} releasing first cannot open the gate while the other click barrier is active`)
      assert.equal(cRow.toggle.getAttribute('aria-expanded'), 'false')
      assert.equal(timers.has(first.id), false)
      assert.equal(timers.has(second.id), true, 'the other flow keeps its own cooling timer')
      savedFallbacks.get(first.id)()
      await settle()
      assert.equal(cRow.clicks, 0, 'the released barrier saved fallback is inert')
      assert.equal(timers.has(second.id), true)

      // Only after the second click barrier releases may flow C expand, and
      // the waiting rows are neither lost nor clicked twice. Its own expand
      // then arms a fresh post-click barrier, so the scheduler is not deadlocked.
      second.release()
      await settle()
      assert.equal(cRow.clicks, 1, `${firstToRelease}: flow C expands only after both click barriers have released`)
      assert.equal(cRow.toggle.getAttribute('aria-expanded'), 'true')
      assert.equal(bRow.clicks, 1, 'flow B was not clicked again')
      assert.equal(late.clicks, 2, 'the late-closed row is not clicked again')
      assert.equal(timers.size, 1, 'the flow C expand starts its own post-click barrier')
      assert.equal([...timers.values()][0].ms, 120)
      assert.equal(flowA.scroller.listeners.get('scrollend')?.size, 0)
      assert.equal(flowB.scroller.listeners.get('scrollend')?.size, 0)
      assert.equal(flowC.scroller.listeners.get('scrollend')?.size, 1)
      flowC.scroller.dispatchEvent('scrollend')
      await settle()
      assert.equal(timers.size, 0)
      assert.equal(flowC.scroller.listeners.get('scrollend')?.size, 0)
    } finally {
      runtime.dispose()
    }
  }

  // Both release orders: the late-commit barrier first and the ordinary click
  // barrier first. Either must hold flow C until the other barrier releases.
  await runScenario('a')
  await runScenario('b')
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
