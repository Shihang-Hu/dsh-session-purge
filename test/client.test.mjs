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
 * `fetch` is injected per call; the real one is used when none is given.
 */
function loadBundle({ baseURI = 'http://127.0.0.1:54216/', hasDocument = true, fetchImpl } = {}) {
  let entry = null
  const window = { __ModuleLoader__: { load: (value) => { entry = value } } }
  const document = hasDocument ? { baseURI } : undefined
  const run = new Function(
    'window', 'document', 'URL', 'setTimeout', 'clearTimeout', 'AbortController', 'fetch',
    source,
  )
  run(window, document, URL, setTimeout, clearTimeout, AbortController, fetchImpl ?? fetch)
  assert.notEqual(entry, null, 'the bundle must register itself with the module loader')
  const plugin = entry.factory((id) => {
    if (id === 'react') return React
    if (id === 'react-dom') return {}
    throw new Error(`unexpected platform module: ${id}`)
  })
  return { entry, plugin }
}

test('the bundle registers the plugin contract under the expected id', () => {
  const { entry, plugin } = loadBundle()

  assert.equal(entry.id, 'dsh-session-purge')
  assert.equal(typeof entry.factory, 'function')
  assert.equal(typeof plugin.apply, 'function')
  assert.deepEqual(plugin.inject, ['slots'])
  assert.equal(typeof plugin.__internals, 'object')
})

test('apply registers the settings panel and the redact overlay', () => {
  const { plugin } = loadBundle()
  const injected = []
  const registered = []
  const ctx = {
    slots: {
      inject: (name, register) => {
        injected.push(name)
        register()
      },
      register: (meta, component) => registered.push({ meta, component }),
    },
  }

  plugin.apply(ctx)

  assert.deepEqual(injected, ['shell.overlay', 'settings.section'])
  assert.deepEqual(registered.map((item) => item.meta), [
    { name: 'shell.overlay', id: 'session-purge-redact', order: 121 },
    { name: 'settings.section', id: 'session-purge', order: 45, label: '会话清理' },
  ])
  for (const item of registered) assert.equal(typeof item.component, 'function')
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

test('a workspace summary distinguishes a missing record from partial failures', () => {
  const { deleteWorkspaceSummary } = loadBundle().plugin.__internals

  assert.equal(
    deleteWorkspaceSummary({ workspaceId: 'ws-1', workspaceRecordDeleted: false, deleted: [] }),
    '工作区「ws-1」不存在或已被删除，未做任何改动',
  )

  const partial = deleteWorkspaceSummary({
    workspaceId: 'ws-1',
    workspaceTitle: '工作区 A',
    workspaceRecordDeleted: true,
    deleted: ['a'],
    failures: [{ sessionId: 'b' }, { sessionId: '' }],
    freedBytes: 1024,
  })
  assert.match(partial, /^已删除工作区「工作区 A」：1 个会话（释放 1\.0 KB）/)
  assert.match(partial, /1 个会话删除失败：b（可单独重试删除）$/)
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
