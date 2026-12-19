/**
 * Unit tests for the dsh-session-purge host half.
 *
 * Everything runs against a throwaway DSH home under `<workspace>/.tmp` and a
 * fake Cordis context, so no real session, cache or registry is ever touched.
 *
 * Run: node --test test/purge.test.mjs
 */
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, readdir, readFile, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { __internals as core, apply as applyPlugin } from '../lib/index.js'

const here = dirname(fileURLToPath(import.meta.url))
const workspace = resolve(here, '..', '..')
const HOME = join(workspace, '.tmp', 'purge-test-home')

const PARENT = 'session-11111111-1111-1111-1111-111111111111'
const CHILD_A = 'session-22222222-2222-2222-2222-222222222222'
const CHILD_B = 'session-33333333-3333-3333-3333-333333333333'
const GRANDCHILD = 'session-44444444-4444-4444-4444-444444444444'
const LONE = 'session-55555555-5555-5555-5555-555555555555'
const ORPHAN = 'session-66666666-6666-6666-6666-666666666666'

const PROJECT = '--C-fake-project--'

/** Build a throwaway DSH home. */
async function buildHome({ sessions, workspaceState, projcache = true }) {
  await rm(HOME, { recursive: true, force: true })
  for (const session of sessions) {
    if (session.dirs !== false) {
      const dir = join(HOME, 'sessions', PROJECT, session.id)
      await mkdir(dir, { recursive: true })
      await writeFile(join(dir, 'session.v4.jsonl.zstd'), Buffer.from('x'.repeat(session.bytes ?? 2048)))
    }
    if (projcache && session.projcache !== false) {
      const dir = join(HOME, 'storages', 'session_projcache', 'sessions')
      await mkdir(dir, { recursive: true })
      await writeFile(join(dir, `${session.id}.json`), JSON.stringify({ version: 7, record: {} }))
    }
  }
  await mkdir(join(HOME, 'storages'), { recursive: true })
  await writeFile(join(HOME, 'storages', 'workspace.json'), `${JSON.stringify(workspaceState, null, 2)}\n`)
}

/** A fake Cordis context over a plain service map. */
function makeCtx(services = {}) {
  const emitted = []
  return {
    emitted,
    get: (name) => services[name],
    emit: (name, payload) => { emitted.push([name, payload]) },
    inject: () => {},
    effect: () => {},
  }
}

/** Fake sessions + persistence services exposing a header graph. */
function makeGraph(headers) {
  const sessions = {
    list: () => headers.filter((h) => h.live === true).map((h) => ({ header: h })),
  }
  const sessionPersistence = { list: async () => headers.map((h) => ({ header: h })) }
  return { sessions, sessionPersistence }
}

/** Fake storageDomain service with observable tables. */
function makeStorageDomain({ projRows = [], workspaces = {}, archived = [], pinned = [], workspaceIds = [] }) {
  const projTable = new Map(projRows.map((id) => [id, { rows: { title: { val: `T:${id}` } } }]))
  const wsTable = new Map(Object.entries(workspaces).map(([id, record]) => [id, { ...record }]))
  const putCalls = []
  const wsDeleteCalls = []
  const globalSets = []
  let globalState = { archivedSessionIds: [...archived], pinnedSessionIds: [...pinned], workspaceIds: [...workspaceIds] }
  return {
    putCalls,
    wsDeleteCalls,
    globalSets,
    projTable,
    wsTable,
    globalState: () => globalState,
    setGlobal: (value) => { globalState = value },
    get(name) {
      if (name === 'session_projcache') {
        return {
          table: () => ({
            get: (key) => projTable.get(key),
            delete: async (key) => { projTable.delete(key) },
            entries: () => projTable.entries(),
          }),
        }
      }
      if (name === 'workspace') {
        return {
          table: () => ({
            get: (key) => wsTable.get(key),
            delete: async (key) => { wsDeleteCalls.push(key); wsTable.delete(key) },
            entries: () => wsTable.entries(),
            put: async (key, value) => { putCalls.push([key, value]); wsTable.set(key, value) },
          }),
          global: {
            get: () => globalState,
            set: async (value) => { globalSets.push(value); globalState = value },
          },
        }
      }
      return undefined
    },
  }
}

const exists = async (path) => {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

const sessionDir = (id) => join(HOME, 'sessions', PROJECT, id)
const projFile = (id) => join(HOME, 'storages', 'session_projcache', 'sessions', `${id}.json`)

after(async () => {
  await rm(HOME, { recursive: true, force: true })
})

test('idVariants covers both spellings', () => {
  assert.deepEqual(core.idVariants(PARENT), [PARENT, PARENT.slice('session-'.length)])
  assert.deepEqual(core.idVariants('11111111-1111-1111-1111-111111111111'), ['11111111-1111-1111-1111-111111111111', PARENT])
  // Validation is case-insensitive: the canonical lowercase variants come first
  // (stores and accounting are case-sensitive), while the exact spelling passed
  // in is kept last for the on-disk directory index.
  assert.deepEqual(core.idVariants(PARENT.toUpperCase()), [PARENT, PARENT.slice('session-'.length), PARENT.toUpperCase()])
  assert.equal(core.SESSION_ID_RE.test(PARENT), true)
  assert.equal(core.SESSION_ID_RE.test('not-a-session'), false)
  assert.equal(core.SESSION_ID_RE.test('session-../../etc'), false)
})

test('bridge-created session ids are accepted', () => {
  const bridge = 'qqb-p-1234567-0123456789abcdef0123456789abcdef'
  assert.equal(core.SESSION_ID_RE.test(bridge), true)
  // A bridge id has exactly one spelling: the `session-` prefix only belongs to UUIDs.
  assert.deepEqual(core.idVariants(bridge), [bridge])
  // The alternative pattern stays alphanumeric/hex, so traversal spellings still fail.
  assert.equal(core.SESSION_ID_RE.test('qqb-p-1234567-0123456789abcdef0123456789abcde'), false) // 31 hex
  assert.equal(core.SESSION_ID_RE.test('qqb-p-1234567-0123456789abcdef0123456789abcdef/..'), false)
  assert.equal(core.SESSION_ID_RE.test('qqb-p-../../etc-0123456789abcdef0123456789abcdef'), false)
})

test('cascadeOrder walks the subagent tree breadth-first', async () => {
  const graph = makeGraph([
    { id: PARENT, origin: 'human', cwd: 'C:\\w' },
    { id: CHILD_A, origin: 'subagent', parentSession: PARENT },
    { id: CHILD_B, origin: 'subagent', parentSession: PARENT },
    { id: GRANDCHILD, origin: 'subagent', parentSession: CHILD_A },
    { id: LONE, origin: 'human' },
  ])
  const { order, truncated } = await core.cascadeOrder(makeCtx(graph), PARENT)
  assert.deepEqual(order, [PARENT, CHILD_A, CHILD_B, GRANDCHILD])
  assert.equal(truncated, false)
})

test('cascadeOrder reports an exact truncation beyond the depth ceiling', async () => {
  // MAX_CASCADE_DEPTH = 8: a 12-chain visits the root plus 8 levels, and the
  // chain below the frontier (s9..s11) stays unvisited.
  const deep = []
  for (let i = 0; i < 12; i++) deep.push({ id: `s${i}`, ...(i > 0 ? { parentSession: `s${i - 1}` } : {}) })
  const truncatedWalk = await core.cascadeOrder(makeCtx(makeGraph(deep)), 's0')
  assert.equal(truncatedWalk.order.length, 9)
  assert.equal(truncatedWalk.order[truncatedWalk.order.length - 1], 's8')
  assert.equal(truncatedWalk.order.includes('s9'), false)
  assert.equal(truncatedWalk.truncated, true)

  // A non-empty frontier alone proves nothing: a chain of exactly the ceiling
  // depth has a frontier (s8) whose children simply do not exist.
  const shallow = []
  for (let i = 0; i < 9; i++) shallow.push({ id: `t${i}`, ...(i > 0 ? { parentSession: `t${i - 1}` } : {}) })
  const fullWalk = await core.cascadeOrder(makeCtx(makeGraph(shallow)), 't0')
  assert.equal(fullWalk.order.length, 9)
  assert.equal(fullWalk.truncated, false)
})

test('purgeTree surfaces a truncated cascade in the report', async () => {
  await buildHome({ sessions: [], workspaceState: { global: {}, tables: { workspaces: {} } } })
  const chain = [{ id: PARENT, origin: 'human' }]
  for (let i = 1; i < 11; i++) chain.push({ id: `c${i}`, origin: 'subagent', parentSession: i === 1 ? PARENT : `c${i - 1}` })
  const ctx = makeCtx(makeGraph(chain))
  const report = await core.purgeTree(ctx, HOME, PARENT)
  assert.equal(report.cascadeTruncated, true)
  assert.equal(report.deleted.length, 9)
  assert.equal(report.deleted.includes('c9'), false)
})

test('a running intermediate session refuses the whole cascade before any child is deleted', async () => {
  await buildHome({
    sessions: [{ id: PARENT }, { id: CHILD_A }, { id: GRANDCHILD }],
    workspaceState: { global: {}, tables: { workspaces: {} } },
  })
  const ctx = makeCtx({
    ...makeGraph([
      { id: PARENT, origin: 'human' },
      { id: CHILD_A, origin: 'subagent', parentSession: PARENT },
      { id: GRANDCHILD, origin: 'subagent', parentSession: CHILD_A },
    ]),
    agents: { get: (id) => (id === CHILD_A ? { status: 'running' } : undefined) },
  })

  await assert.rejects(
    () => core.purgeTree(ctx, HOME, PARENT),
    (error) => error.status === 409 && /正在运行/.test(error.message) && error.message.includes(CHILD_A),
  )
  // Deletion normally starts at the deepest node, so without the whole-tree
  // preflight GRANDCHILD would already be gone when the 409 surfaces.
  for (const id of [PARENT, CHILD_A, GRANDCHILD]) {
    assert.equal(await exists(sessionDir(id)), true, `${id} must survive the refused cascade`)
    assert.equal(await exists(projFile(id)), true, `${id} accounting must survive the refused cascade`)
  }
})

test('purgeTree removes logs, projection files, registry refs and notifies (file fallback)', async () => {
  await buildHome({
    sessions: [{ id: PARENT }, { id: CHILD_A }, { id: CHILD_B, dirs: false }],
    workspaceState: {
      global: { archivedSessionIds: [CHILD_B, LONE] },
      tables: { workspaces: { ws1: { sessionIds: [PARENT, CHILD_A, CHILD_B, LONE] } } },
    },
  })
  const ctx = makeCtx({
    ...makeGraph([
      { id: PARENT, origin: 'human' },
      { id: CHILD_A, origin: 'subagent', parentSession: PARENT },
      { id: CHILD_B, origin: 'subagent', parentSession: PARENT },
    ]),
    // no storageDomain → the file-level fallback is exercised
  })

  const report = await core.purgeTree(ctx, HOME, PARENT)

  assert.deepEqual(report.deleted.sort(), [PARENT, CHILD_A, CHILD_B].sort())
  assert.equal(await exists(sessionDir(PARENT)), false)
  assert.equal(await exists(sessionDir(CHILD_A)), false)
  assert.equal(await exists(projFile(PARENT)), false)
  assert.equal(await exists(projFile(CHILD_A)), false)
  assert.equal(await exists(projFile(CHILD_B)), false)
  assert.ok(report.freedBytes >= 4096, `freedBytes=${report.freedBytes}`)
  assert.equal(report.projRows, 3)

  const registry = JSON.parse(await readFile(join(HOME, 'storages', 'workspace.json'), 'utf8'))
  assert.deepEqual(registry.tables.workspaces.ws1.sessionIds, [LONE])
  assert.deepEqual(registry.global.archivedSessionIds, [LONE])

  const removed = ctx.emitted.filter(([name]) => name === 'api-session/removed').map(([, id]) => id)
  assert.deepEqual(removed.sort(), [PARENT, CHILD_A, CHILD_B].sort())
})

test('purgeTree prefers the storage-domain service when present', async () => {
  await buildHome({
    sessions: [{ id: LONE }],
    workspaceState: { global: { archivedSessionIds: [LONE] }, tables: { workspaces: { ws1: { sessionIds: [LONE] } } } },
    projcache: false,
  })
  const storageDomain = makeStorageDomain({
    projRows: [LONE],
    workspaces: { ws1: { sessionIds: [LONE, 'other'] } },
    archived: [LONE],
  })
  const ctx = makeCtx({
    ...makeGraph([{ id: LONE, origin: 'human' }]),
    storageDomain,
  })

  const report = await core.purgeTree(ctx, HOME, LONE)

  assert.equal(report.projRows, 1)
  // domain pass drops workspace row + archived entry; the always-on
  // file-level belt-and-braces re-scrubs the same refs from the registry file
  assert.equal(report.wsRefs, 4)
  assert.equal(storageDomain.projTable.size, 0)
  assert.deepEqual(storageDomain.wsTable.get('ws1').sessionIds, ['other'])
  assert.deepEqual(storageDomain.globalState().archivedSessionIds, [])
  assert.equal(storageDomain.putCalls.length, 1)
  assert.equal(await exists(sessionDir(LONE)), false)
})

test('pinnedSessionIds are cleaned in both accounting paths', async () => {
  await buildHome({
    sessions: [{ id: LONE }],
    workspaceState: {
      global: { archivedSessionIds: [], pinnedSessionIds: [LONE, PARENT] },
      tables: { workspaces: { ws1: { sessionIds: [LONE] } } },
    },
  })
  const ctx = makeCtx({ ...makeGraph([{ id: LONE, origin: 'human' }]) })
  await core.purgeTree(ctx, HOME, LONE)
  const registry = JSON.parse(await readFile(join(HOME, 'storages', 'workspace.json'), 'utf8'))
  assert.deepEqual(registry.global.pinnedSessionIds, [PARENT])
  assert.deepEqual(registry.tables.workspaces.ws1.sessionIds, [])
})

test('archive and pin refs are rolled through the workspace registry', async () => {
  await buildHome({
    sessions: [{ id: LONE }],
    workspaceState: {
      global: { archivedSessionIds: [LONE], pinnedSessionIds: [LONE] },
      tables: { workspaces: { ws1: { sessionIds: [LONE] } } },
    },
  })
  const storageDomain = makeStorageDomain({
    workspaces: { ws1: { sessionIds: [LONE] } },
    archived: [LONE],
    pinned: [LONE],
  })
  const calls = []
  const workspaceRegistry = {
    unarchiveSession: async (id) => {
      calls.push(['unarchive', id])
      const state = storageDomain.globalState()
      storageDomain.setGlobal({ ...state, archivedSessionIds: state.archivedSessionIds.filter((entry) => entry !== id) })
    },
    unpinSession: async (id) => {
      calls.push(['unpin', id])
      const state = storageDomain.globalState()
      storageDomain.setGlobal({ ...state, pinnedSessionIds: state.pinnedSessionIds.filter((entry) => entry !== id) })
    },
  }
  const ctx = makeCtx({ ...makeGraph([{ id: LONE, origin: 'human' }]), storageDomain, workspaceRegistry })

  await core.purgeTree(ctx, HOME, LONE)

  assert.deepEqual(calls, [['unarchive', LONE], ['unpin', LONE]])
  assert.deepEqual(storageDomain.globalState().archivedSessionIds, [])
  assert.deepEqual(storageDomain.globalState().pinnedSessionIds, [])
  assert.deepEqual(storageDomain.globalSets, [], 'the direct fallback must not write when the registry handled both lists')
})

test('a resident (previously opened) session is flushed and deleted, not refused', async () => {
  await buildHome({
    sessions: [{ id: LONE }],
    workspaceState: { global: { archivedSessionIds: [], pinnedSessionIds: [] }, tables: { workspaces: {} } },
  })
  const flushed = []
  const store = new Map([[LONE, { header: { id: LONE } }]])
  const ctx = makeCtx({
    ...makeGraph([{ id: LONE, origin: 'human' }]),
    sessions: {
      list: () => [],
      store,
      get: (id) => (id === LONE ? { header: { id: LONE } } : undefined),
      flush: async (session) => { flushed.push(session?.header?.id ?? LONE) },
    },
  })
  const report = await core.purgeTree(ctx, HOME, LONE)
  assert.deepEqual(report.deleted, [LONE])
  assert.deepEqual(flushed, [LONE])
  // no agent owns the resident object -> it is evicted from the live store
  assert.equal(report.live[0]?.evicted, true)
  assert.equal(store.size, 0)
  assert.equal(await exists(sessionDir(LONE)), false)
  assert.equal(await exists(projFile(LONE)), false)
})

test('accounting leftovers after cleanup are surfaced, not swallowed', async () => {
  await buildHome({
    sessions: [{ id: LONE }],
    workspaceState: { global: { archivedSessionIds: [], pinnedSessionIds: [] }, tables: { workspaces: {} } },
  })
  // make the projcache entry impossible to delete: a non-empty directory in
  // place of the file — stripStorageFiles swallows the rm error, and the
  // post-condition check must turn that into an explicit failure
  await rm(projFile(LONE), { force: true })
  await mkdir(join(projFile(LONE), 'stuck'), { recursive: true })
  await writeFile(join(projFile(LONE), 'stuck', 'keep.txt'), 'x')
  const ctx = makeCtx({ ...makeGraph([{ id: LONE, origin: 'human' }]) })
  await assert.rejects(() => core.purgeTree(ctx, HOME, LONE), (error) => {
    assert.match(error.message, /记账未清干净[\s\S]*投影缓存/)
    assert.match(error.messageEn, /accounting is not fully clean[\s\S]*projection cache file still present/)
    assert.doesNotMatch(error.messageEn, /[\u4e00-\u9fff]/, 'English copies must not leak Chinese details')
    return true
  })
  // the log itself is already gone — a retry only needs the accounting pass
  assert.equal(await exists(sessionDir(LONE)), false)
})

test('an unknown session is reported as not existing, not just deleted', async () => {
  await buildHome({
    sessions: [],
    workspaceState: { global: { archivedSessionIds: [], pinnedSessionIds: [] }, tables: { workspaces: {} } },
  })
  const ctx = makeCtx(makeGraph([]))

  const report = await core.purgeTree(ctx, HOME, LONE)

  assert.equal(report.existed, false)
  assert.deepEqual(report.deleted, [LONE])
  assert.equal(report.freedBytes, 0)
  assert.equal(report.projRows, 0)
})

test('delete refuses a host-reported log outside the located session directories', async () => {
  await buildHome({
    sessions: [{ id: LONE }],
    workspaceState: { global: { archivedSessionIds: [], pinnedSessionIds: [] }, tables: { workspaces: {} } },
  })
  const graph = makeGraph([{ id: LONE, origin: 'human' }])
  const sessionPersistence = {
    ...graph.sessionPersistence,
    stat: async () => ({ header: { id: LONE }, location: { kind: 'jsonl', path: join(HOME, 'moved', `${LONE}.zstd`) } }),
  }
  const ctx = makeCtx({ ...graph, sessionPersistence })

  await assert.rejects(
    () => core.purgeTree(ctx, HOME, LONE),
    (error) => error.status === 503 && /布局可能已变化/.test(error.message),
  )
  // fail closed BEFORE touching anything
  assert.equal(await exists(sessionDir(LONE)), true)
  assert.equal(await exists(projFile(LONE)), true)
  assert.deepEqual(ctx.emitted, [])
})

test('the layout guard accepts a host location inside the located directory', async () => {
  await buildHome({
    sessions: [{ id: LONE }],
    workspaceState: { global: { archivedSessionIds: [], pinnedSessionIds: [] }, tables: { workspaces: {} } },
  })
  const graph = makeGraph([{ id: LONE, origin: 'human' }])
  const sessionPersistence = {
    ...graph.sessionPersistence,
    stat: async () => ({
      header: { id: LONE },
      location: { kind: 'jsonl', path: join(sessionDir(LONE), 'session.v4.jsonl.zstd') },
    }),
  }
  const ctx = makeCtx({ ...graph, sessionPersistence })

  const report = await core.purgeTree(ctx, HOME, LONE)

  assert.equal(report.existed, true)
  assert.deepEqual(report.deleted, [LONE])
  assert.equal(await exists(sessionDir(LONE)), false)
})

test('redact refuses a host-reported log outside the located directory', async () => {
  await buildHome({
    sessions: [{ id: LONE }],
    workspaceState: { global: { archivedSessionIds: [], pinnedSessionIds: [] }, tables: { workspaces: {} } },
  })
  const graph = makeGraph([{ id: LONE, origin: 'human' }])
  const sessionPersistence = {
    ...graph.sessionPersistence,
    stat: async () => ({ header: { id: LONE }, location: { kind: 'jsonl', path: join(HOME, 'moved', `${LONE}.zstd`) } }),
  }
  const ctx = makeCtx({ ...graph, sessionPersistence })

  await assert.rejects(
    () => core.redactSession(ctx, HOME, LONE, { secrets: ['whatever-value'] }),
    (error) => error.status === 503 && /布局可能已变化/.test(error.message),
  )
  assert.equal(await exists(sessionDir(LONE)), true)
})

test('a cascade sweeps the temp tree exactly once for the whole tree', async () => {
  await buildHome({
    sessions: [{ id: PARENT }],
    workspaceState: { global: { archivedSessionIds: [], pinnedSessionIds: [] }, tables: { workspaces: {} } },
  })
  const tmp = join(HOME, 'tmp-cascade-tree')
  await mkdir(join(tmp, 'dsh-subprocess-P'), { recursive: true })
  await writeFile(join(tmp, 'dsh-subprocess-P', 'out.txt'), `parent ${PARENT} output`)
  await mkdir(join(tmp, 'dsh-spill-C'), { recursive: true })
  await writeFile(join(tmp, 'dsh-spill-C', 'out.txt'), `child ${CHILD_A} output`)
  await mkdir(join(tmp, 'dsh-spill-GC'), { recursive: true })
  await writeFile(join(tmp, 'dsh-spill-GC', 'out.txt'), `grandchild ${GRANDCHILD} output`)

  const previousTemp = process.env.TEMP
  const previousTmpdir = process.env.TMPDIR
  process.env.TEMP = tmp // tmpdir() reads TEMP on Windows
  process.env.TMPDIR = tmp // ...and TMPDIR elsewhere
  try {
    const ctx = makeCtx({
      ...makeGraph([
        { id: PARENT, origin: 'human' },
        { id: CHILD_A, origin: 'subagent', parentSession: PARENT },
        { id: GRANDCHILD, origin: 'subagent', parentSession: CHILD_A },
      ]),
    })
    const report = await core.purgeTree(ctx, HOME, PARENT)

    // three sessions, one sweep covering all of them: every attributed
    // directory is reported under the session whose id it mentioned
    assert.deepEqual(report.tempSweep.map((item) => item.sessionId), [PARENT, CHILD_A, GRANDCHILD])
    for (const item of report.tempSweep) {
      assert.equal(item.dirs, 1)
      assert.equal(item.files, 1)
    }
    // the deduplicated totals see three unique directories, same as the sum
    // here — they diverge only when one directory mentions several sessions
    assert.deepEqual(report.tempSweepTotal, { dirs: 3, files: 3 })
    assert.equal(await exists(join(tmp, 'dsh-subprocess-P')), false)
    assert.equal(await exists(join(tmp, 'dsh-spill-C')), false)
    assert.equal(await exists(join(tmp, 'dsh-spill-GC')), false)
  } finally {
    process.env.TEMP = previousTemp
    if (previousTemp === undefined) delete process.env.TEMP
    process.env.TMPDIR = previousTmpdir
    if (previousTmpdir === undefined) delete process.env.TMPDIR
    await rm(tmp, { recursive: true, force: true })
  }
})

test('sweepTempOutputs removes only dsh-* dirs whose content mentions the session', async () => {
  const tmp = join(HOME, 'tmp')
  await mkdir(join(tmp, 'dsh-subprocess-AAA'), { recursive: true })
  await writeFile(join(tmp, 'dsh-subprocess-AAA', 'out.txt'), `logs of ${LONE} run`)
  await mkdir(join(tmp, 'dsh-subprocess-AAA', 'nested'), { recursive: true })
  await writeFile(join(tmp, 'dsh-subprocess-AAA', 'nested', 'deep.txt'), 'more')
  await mkdir(join(tmp, 'dsh-spill-BBB'), { recursive: true })
  await writeFile(join(tmp, 'dsh-spill-BBB', 'out.txt'), 'unrelated output')
  await mkdir(join(tmp, 'dsh-unrelated-CCC'), { recursive: true })
  await writeFile(join(tmp, 'dsh-unrelated-CCC', 'out.txt'), `mentions ${LONE} but wrong prefix`)

  // The file count comes out of the matching walk itself. That is structural
  // now (0.5.6 removed the second traversal and the `countFile` probe seam
  // that existed only to prove it), so the assertion is on the counts: two
  // files in the swept directory, nothing read twice can inflate them.
  const result = await core.sweepTempOutputs(LONE, { tmpRoot: tmp })
  const found = result.sessions.get(LONE)

  assert.equal(found.dirs, 1)
  assert.equal(found.files, 2)
  assert.equal(found.scannedFiles, 2)
  assert.equal(found.budgetHit, false)
  assert.equal(result.budgetHit, false)
  assert.equal(await exists(join(tmp, 'dsh-subprocess-AAA')), false)
  assert.equal(await exists(join(tmp, 'dsh-spill-BBB')), true)
  assert.equal(await exists(join(tmp, 'dsh-unrelated-CCC')), true)
  await rm(tmp, { recursive: true, force: true })
})

test('one sweep covers every id of a cascade, attributing each directory', async () => {
  const tmp = join(HOME, 'tmp-cascade')
  await mkdir(join(tmp, 'dsh-subprocess-P'), { recursive: true })
  await writeFile(join(tmp, 'dsh-subprocess-P', 'out.txt'), `parent ${PARENT} output`)
  await mkdir(join(tmp, 'dsh-subprocess-C'), { recursive: true })
  await writeFile(join(tmp, 'dsh-subprocess-C', 'out.txt'), `child ${CHILD_A} output`)
  // One run can name the parent and the subagent it spawned: both are entitled
  // to the directory, and it is still removed once.
  await mkdir(join(tmp, 'dsh-subprocess-PC'), { recursive: true })
  await writeFile(join(tmp, 'dsh-subprocess-PC', 'out.txt'), `${PARENT} then ${CHILD_A}`)

  const result = await core.sweepTempOutputs([PARENT, CHILD_A], { tmpRoot: tmp })

  assert.equal(result.sessions.get(PARENT).dirs, 2)
  assert.equal(result.sessions.get(CHILD_A).dirs, 2)
  assert.equal(result.sessions.get(PARENT).files, 2)
  assert.equal(result.sessions.get(CHILD_A).files, 2)
  // The shared directory is attributed twice but removed once: the totals are
  // deduplicated, the per-session sums (4) deliberately exceed them.
  assert.deepEqual(result.dirsTotal, 3)
  assert.deepEqual(result.filesTotal, 3)
  assert.equal(await exists(join(tmp, 'dsh-subprocess-PC')), false)
  assert.equal(await exists(join(tmp, 'dsh-subprocess-P')), false)
  assert.equal(await exists(join(tmp, 'dsh-subprocess-C')), false)
  await rm(tmp, { recursive: true, force: true })
})

test('a temp directory that cannot be removed is reported instead of failing the purge', async () => {
  const tmp = join(HOME, 'tmp-locked')
  await mkdir(join(tmp, 'dsh-subprocess-A'), { recursive: true })
  await writeFile(join(tmp, 'dsh-subprocess-A', 'out.txt'), `session ${LONE}`)
  await mkdir(join(tmp, 'dsh-subprocess-B'), { recursive: true })
  await writeFile(join(tmp, 'dsh-subprocess-B', 'out.txt'), `session ${LONE} again`)
  // The host cannot stage a locked directory deterministically (Windows may let
  // go of the handle), so the sweep takes a test-only io seam for `rm`.
  const io = { rm: async () => { throw Object.assign(new Error('EPERM: resource busy'), { code: 'EPERM' }) } }

  const sweep = await core.sweepTempOutputs(LONE, { tmpRoot: tmp, io })
  assert.equal(sweep.tempSweepErrors, 2, 'each locked directory is counted once')
  assert.equal(sweep.dirsTotal, 0, 'a directory that survived is not counted as swept')
  assert.equal(sweep.sessions.get(LONE).dirs, 0)
  assert.equal(await exists(join(tmp, 'dsh-subprocess-A')), true)

  // The cascade report carries the count for the client summary; the purge
  // itself still resolves (no throw).
  const report = { tempSweep: [] }
  await core.sweepTreeTempOutputs([LONE], report, { tmpRoot: tmp, io })
  assert.equal(report.tempSweepErrors, 2)
  assert.equal(report.tempSweepTotal, undefined)
  await rm(tmp, { recursive: true, force: true })
})

test('a completed purge reports a locked temp directory instead of throwing', async () => {
  await buildHome({
    sessions: [{ id: LONE }],
    workspaceState: { global: {}, tables: { workspaces: {} } },
  })
  const tmp = join(HOME, 'tmp-purge-locked')
  await mkdir(join(tmp, 'dsh-spill-X'), { recursive: true })
  await writeFile(join(tmp, 'dsh-spill-X', 'out.txt'), `session ${LONE}`)
  const ctx = makeCtx(makeGraph([{ id: LONE, origin: 'human' }]))

  // The sweep option seam reaches the real purgeTree path: before 0.5.29 the
  // rm rejection here turned a completed purge into a 500 (and lost the route
  // result); now the report resolves with the residue counted.
  const report = await core.purgeTree(ctx, HOME, LONE, {
    tmpRoot: tmp,
    io: { rm: async () => { throw new Error('EPERM: resource busy') } },
  })

  assert.deepEqual(report.deleted, [LONE])
  assert.equal(report.tempSweepErrors, 1)
  assert.equal(await exists(sessionDir(LONE)), false)
  assert.equal(await exists(join(tmp, 'dsh-spill-X')), true, 'the locked directory is left for manual cleanup')
  await rm(tmp, { recursive: true, force: true })
})


test('a sweep budget stop is carried into the deduplicated tempSweepTotal', async () => {
  const tmp = join(HOME, 'tmp-budget')
  const dir = join(tmp, 'dsh-spill-budget')
  await mkdir(dir, { recursive: true })
  try {
    for (let i = 0; i < 17; i++) await writeFile(join(dir, `out-${i}.txt`), 'placeholder')
    const fsp = await import('node:fs/promises')
    // 16 files of 32MB-1 stay just below the 512MB byte budget; the 17th
    // crosses it before being read. Every file claims to mention the session.
    const io = {
      stat: async () => ({ size: 32 * 1024 * 1024 - 1, mtimeMs: 0 }),
      readFile: async () => `session ${LONE}`,
      rm: (path, options) => fsp.rm(path, options),
    }
    const report = { tempSweep: [] }
    await core.sweepTreeTempOutputs([LONE], report, { tmpRoot: tmp, io })
    assert.equal(report.tempSweepTotal.budgetHit, true, 'the budget stop must survive the deduplicated total')
    assert.equal(report.tempSweepTotal.dirs, 1)
    assert.equal(report.tempSweepTotal.files, 17)
    assert.equal(report.tempSweep[0].budgetHit, true)
    assert.equal(await exists(dir), false)
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
})

test('redactSession masks secrets and prefixes with the frame layout preserved', async (t) => {
  const zlib = await import('node:zlib')
  if (typeof zlib.zstdCompressSync !== 'function' || typeof zlib.zstdDecompressSync !== 'function') {
    t.skip('runtime has no zstd support')
    return
  }
  const secret = 's3cret-value-EXAMPLE'
  const lines = [
    JSON.stringify({ n: 1, t: 'safe abcd1234 bare tail' }),
    JSON.stringify({ n: 2, t: `key ${secret} end` }),
    JSON.stringify({ n: 3, t: 'pref abcd1234XyZ9 end' }),
  ]
  const dir = sessionDir(LONE)
  await mkdir(dir, { recursive: true })
  const logFile = join(dir, 'session.v4.jsonl.zstd')
  await writeFile(logFile, Buffer.concat(lines.map((line) => zlib.zstdCompressSync(Buffer.from(`${line}\n`, 'utf8')))))
  await writeFile(join(dir, 'other.zstd'), Buffer.concat([zlib.zstdCompressSync(Buffer.from('{"n":9,"t":"nothing"}\n'))]))

  const ctx = makeCtx({ ...makeGraph([{ id: LONE, origin: 'human' }]) })
  const report = await core.redactSession(ctx, HOME, LONE, { secrets: [secret], prefixes: ['abcd1234'] })

  assert.equal(report.changedFiles, 1)
  assert.equal(report.totalReplacements, 2) // one secret span + one prefix span
  const changed = report.files.find((f) => f.changed)
  assert.equal(changed.frames, 3)

  const read = await readFile(logFile)
  const starts = core.zstdFrameStarts(read, zlib.zstdDecompressSync)
  const text = Buffer.concat(starts.map((at, i) => zlib.zstdDecompressSync(read.subarray(at, i + 1 < starts.length ? starts[i + 1] : read.length)))).toString('utf8')
  assert.equal(starts.length, 3)
  assert.equal(text.includes(secret), false)
  assert.equal(text.includes('abcd1234XyZ9'), false)
  assert.equal(text.includes('abcd1234[REDACTED]'), true)
  assert.equal(text.includes('[REDACTED:s3cr…len20]'), true)
  assert.equal(text.includes('"safe abcd1234 bare tail"'), true) // bare prefix untouched
  for (const line of text.split('\n')) if (line.trim()) assert.doesNotThrow(() => JSON.parse(line))
  assert.equal(await exists(`${logFile}.dsh-session-purge.bak`), false) // backup must not survive
  const untouched = report.files.find((f) => !f.changed)
  assert.equal(untouched.changed, false)
  await rm(dir, { recursive: true, force: true })
})

test('redactSession refuses running sessions and bad input; residents are allowed', async () => {
  await buildHome({
    sessions: [{ id: LONE }],
    workspaceState: { global: { archivedSessionIds: [], pinnedSessionIds: [] }, tables: { workspaces: {} } },
  })
  const headers = [{ id: LONE, origin: 'human' }]
  const running = makeCtx({ ...makeGraph(headers), agents: { get: () => ({ status: 'running' }) } })
  await assert.rejects(() => core.redactSession(running, HOME, LONE, { secrets: ['whatever-value'] }), /正在运行/)
  // a resident (previously opened) session is no longer refused — only live
  // work can append during the rewrite, and `agents` covers exactly that
  const idle = makeCtx({ ...makeGraph(headers) })
  await assert.rejects(() => core.redactSession(idle, HOME, LONE, { secrets: ['short'] }), /长度/)
  await assert.rejects(() => core.redactSession(idle, HOME, LONE, {}), /至少提供一项/)
  await assert.rejects(() => core.redactSession(idle, HOME, LONE, { prefixes: ['ab'] }), /前缀/)
  // a session with no log is a 404, independent of the zstd runtime
  await assert.rejects(() => core.redactSession(idle, HOME, CHILD_B, { secrets: ['whatever-value'] }), /未找到/)
  assert.equal(await exists(core.redactLockPath(HOME, CHILD_B)), false, 'a failed redaction releases its lock')
})

test('a redaction whose backup cannot be removed keeps the redacted log', async (t) => {
  const zlib = await import('node:zlib')
  if (typeof zlib.zstdCompressSync !== 'function' || typeof zlib.zstdDecompressSync !== 'function') {
    t.skip('runtime has no zstd support')
    return
  }
  const secret = 's3cret-value-EXAMPLE'
  const dir = sessionDir(LONE)
  await rm(dir, { recursive: true, force: true })
  await mkdir(dir, { recursive: true })
  const logFile = join(dir, 'session.v4.jsonl.zstd')
  await writeFile(logFile, zlib.zstdCompressSync(Buffer.from(`${JSON.stringify({ n: 1, t: `key ${secret} end` })}\n`, 'utf8')))
  const backup = `${logFile}.dsh-session-purge.bak`

  // This host removes an open file, so the failure cannot be staged with a
  // handle: fail the cleanup through the file-level seam instead. Every other
  // operation goes to the real filesystem.
  const fsp = await import('node:fs/promises')
  const saw = []
  const io = {
    readFile: (path) => fsp.readFile(path),
    writeFile: (path, data) => { saw.push(['write', path]); return fsp.writeFile(path, data) },
    rename: (from, to) => { saw.push(['rename', from, to]); return fsp.rename(from, to) },
    rm: async (path, options) => {
      saw.push(['rm', path])
      throw Object.assign(new Error(`EPERM: staged cleanup failure: ${path}`), { code: 'EPERM' })
    },
  }

  try {
    const entry = await core.redactLogFile(logFile, { secrets: [secret], prefixes: [] }, io)
    assert.equal(entry.changed, true)
    assert.equal(entry.backupResidual, backup)
    assert.match(entry.backupError, /staged cleanup failure/)
    assert.equal(saw.length, 4)
    assert.deepEqual(saw[0], ['write', backup])
    assert.match(saw[1][1], /\.dsh-session-purge\.tmp$/,'the write must target a staging file, not the live log')
    assert.deepEqual(saw[2], ['rename', saw[1][1], logFile])
    assert.deepEqual(saw[3], ['rm', backup])

    const read = await readFile(logFile)
    const starts = core.zstdFrameStarts(read, zlib.zstdDecompressSync)
    const text = Buffer.concat(starts.map((at, i) => zlib.zstdDecompressSync(read.subarray(at, i + 1 < starts.length ? starts[i + 1] : read.length)))).toString('utf8')
    assert.equal(text.includes(secret), false, 'the redaction must survive a failed backup cleanup')
    assert.equal(text.includes('[REDACTED:s3cr…len20]'), true)
    assert.equal(await exists(backup), true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a failed staged write leaves the original untouched and removes the backup', async (t) => {
  const zlib = await import('node:zlib')
  if (typeof zlib.zstdCompressSync !== 'function' || typeof zlib.zstdDecompressSync !== 'function') {
    t.skip('runtime has no zstd support')
    return
  }
  const secret = 's3cret-value-EXAMPLE'
  const dir = sessionDir(LONE)
  await rm(dir, { recursive: true, force: true })
  await mkdir(dir, { recursive: true })
  const logFile = join(dir, 'session.v4.jsonl.zstd')
  const original = zlib.zstdCompressSync(Buffer.from(`${JSON.stringify({ n: 1, t: `key ${secret} end` })}\n`, 'utf8'))
  await writeFile(logFile, original)
  const backup = `${logFile}.dsh-session-purge.bak`

  const fsp = await import('node:fs/promises')
  let writeCount = 0
  const io = {
    readFile: (path) => fsp.readFile(path),
    writeFile: async (path, data) => {
      writeCount++
      if (writeCount === 2) throw Object.assign(new Error('ENOSPC: staged write failure'), { code: 'ENOSPC' })
      return fsp.writeFile(path, data)
    },
    rename: (from, to) => fsp.rename(from, to),
    rm: (path, options) => fsp.rm(path, options),
  }

  try {
    await assert.rejects(
      () => core.redactLogFile(logFile, { secrets: [secret], prefixes: [] }, io),
      /原文件未改动[\s\S]*ENOSPC/,
    )
    assert.deepEqual(await readFile(logFile), original, 'a failed staging write must leave the original log in place')
    assert.equal(await exists(backup), false, 'the untouched original makes the plaintext backup redundant')
    assert.deepEqual((await readdir(dir)).filter((name) => name.includes('dsh-session-purge')), [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('redactSession reads each log file at most once', async (t) => {
  const zlib = await import('node:zlib')
  if (typeof zlib.zstdCompressSync !== 'function' || typeof zlib.zstdDecompressSync !== 'function') {
    t.skip('runtime has no zstd support')
    return
  }
  const secret = 's3cret-value-EXAMPLE'
  const dir = sessionDir(LONE)
  await rm(dir, { recursive: true, force: true })
  await mkdir(dir, { recursive: true })
  const lines = [
    JSON.stringify({ n: 1, t: `key ${secret} end` }),
    JSON.stringify({ n: 2, t: 'nothing here' }),
    JSON.stringify({ n: 3, t: 'still nothing' }),
    JSON.stringify({ n: 4, t: `prefix abcd1234XyZ9 tail` }),
  ]
  const logFile = join(dir, 'session.v4.jsonl.zstd')
  await writeFile(logFile, Buffer.concat(lines.map((line) => zlib.zstdCompressSync(Buffer.from(`${line}\n`, 'utf8')))))

  const entry = await core.redactLogFile(logFile, { secrets: [secret], prefixes: ['abcd1234'] })
  assert.equal(entry.frames, 4)
  // both spans live in different frames; a whole-file pre-scan would have seen
  // them together, so a count of two proves the per-frame rewrite only ran once
  assert.equal(entry.replacements['[REDACTED:s3cr…len20]'], 1)
  assert.equal(entry.replacements['abcd1234[REDACTED]'], 1)
  assert.equal(entry.changed, true)
  await rm(dir, { recursive: true, force: true })
})



test('concurrent redactions of one session reject the second request and release the lock', async (t) => {
  const zlib = await import('node:zlib')
  if (typeof zlib.zstdCompressSync !== 'function' || typeof zlib.zstdDecompressSync !== 'function') {
    t.skip('runtime has no zstd support')
    return
  }
  await buildHome({
    sessions: [{ id: LONE }],
    workspaceState: { global: { archivedSessionIds: [], pinnedSessionIds: [] }, tables: { workspaces: {} } },
  })
  const secret = 's3cret-value-EXAMPLE'
  const logFile = join(sessionDir(LONE), 'session.v4.jsonl.zstd')
  const lines = Array.from({ length: 80 }, (_, i) => JSON.stringify({ n: i, t: `key ${secret} end` }))
  await writeFile(logFile, Buffer.concat(lines.map((line) => zlib.zstdCompressSync(Buffer.from(`${line}\n`, 'utf8')))))
  const ctx = makeCtx(makeGraph([{ id: LONE, origin: 'human' }]))
  const first = core.redactSession(ctx, HOME, LONE, { secrets: [secret] })
  const second = core.redactSession(ctx, HOME, LONE, { secrets: [secret] })
  const [one, two] = await Promise.allSettled([first, second])
  assert.equal(one.status, 'fulfilled', one.reason?.stack)
  assert.equal(two.status, 'rejected')
  assert.equal(two.reason?.status, 409)
  assert.match(two.reason?.message, /已有脱敏操作在进行/)
  assert.match(two.reason?.messageEn, /already in progress/)
  assert.equal(await exists(core.redactLockPath(HOME, LONE)), false, 'the winner must release the lock')
  const retry = await core.redactSession(ctx, HOME, LONE, { secrets: [secret] })
  assert.equal(retry.failures, 0)
  assert.equal(await exists(core.redactLockPath(HOME, LONE)), false)
})

test('an active redaction lock blocks another window while stale locks are reclaimed', async (t) => {
  const zlib = await import('node:zlib')
  if (typeof zlib.zstdCompressSync !== 'function' || typeof zlib.zstdDecompressSync !== 'function') {
    t.skip('runtime has no zstd support')
    return
  }
  await buildHome({
    sessions: [{ id: LONE }],
    workspaceState: { global: { archivedSessionIds: [], pinnedSessionIds: [] }, tables: { workspaces: {} } },
  })
  const secret = 's3cret-value-EXAMPLE'
  const logFile = join(sessionDir(LONE), 'session.v4.jsonl.zstd')
  await writeFile(logFile, zlib.zstdCompressSync(Buffer.from(`${JSON.stringify({ n: 1, t: `key ${secret} end` })}\n`, 'utf8')))
  const ctx = makeCtx(makeGraph([{ id: LONE, origin: 'human' }]))
  const lockFile = core.redactLockPath(HOME, LONE)
  await mkdir(dirname(lockFile), { recursive: true })
  await writeFile(lockFile, JSON.stringify({ pid: process.pid, acquiredAt: Date.now(), token: 'other-window' }))
  await assert.rejects(() => core.redactSession(ctx, HOME, LONE, { secrets: [secret] }), (error) => {
    assert.equal(error.status, 409)
    assert.match(error.messageEn, /already in progress/)
    return true
  })
  assert.equal(await exists(lockFile), true, 'the active lock belongs to the other request')
  // A live owner is NEVER reclaimed by age (however old the lock is): a long
  // redaction must not be raced by a second writer.
  await writeFile(lockFile, JSON.stringify({ pid: process.pid, acquiredAt: Date.now() - 60 * 60 * 1000, token: 'aged' }))
  await assert.rejects(() => core.redactSession(ctx, HOME, LONE, { secrets: [secret] }), (error) => {
    assert.equal(error.status, 409)
    assert.match(error.messageEn, /already in progress/)
    return true
  })
  assert.equal(await exists(lockFile), true, 'a live pid lock stays in place no matter how old it is')
  // A lock whose owning pid no longer exists is stale immediately.
  await writeFile(lockFile, JSON.stringify({ pid: 2147483647, acquiredAt: Date.now(), token: 'dead' }))
  const deadOwner = await core.redactSession(ctx, HOME, LONE, { secrets: [secret] })
  assert.equal(deadOwner.failures, 0)
  assert.equal(await exists(lockFile), false)
})

test('redaction replaces every rule in one pass and counts colliding masks', async (t) => {
  const zlib = await import('node:zlib')
  if (typeof zlib.zstdCompressSync !== 'function' || typeof zlib.zstdDecompressSync !== 'function') {
    t.skip('runtime has no zstd support')
    return
  }
  const secretA = 'abcd-SECRET-ONE'
  const secretB = 'abcd-SECRET-TWO'
  const shortSecret = 'zzzz-longer-secret'
  const longSecret = `${shortSecret}-value`
  const dir = sessionDir(LONE)
  await rm(dir, { recursive: true, force: true })
  await mkdir(dir, { recursive: true })
  const lines = [
    JSON.stringify({ n: 1, t: `a ${secretA} b ${secretB} c` }),
    JSON.stringify({ n: 2, t: `d ${longSecret} e` }),
    JSON.stringify({ n: 3, t: 'f REDA123456XYZ g' }),
  ]
  const logFile = join(dir, 'session.v4.jsonl.zstd')
  await writeFile(logFile, Buffer.concat(lines.map((line) => zlib.zstdCompressSync(Buffer.from(`${line}\n`, 'utf8')))))
  try {
    // The shorter secret is listed before the longer one, and the prefix REDA
    // used to match inside the mask `[REDACTED:...]` after the first pass.
    const entry = await core.redactLogFile(logFile, {
      secrets: [shortSecret, secretA, longSecret, secretB],
      prefixes: ['REDA'],
    })
    assert.equal(entry.changed, true)
    assert.equal(entry.replacements['[REDACTED:abcd…len15]'], 2, 'both colliding mask hits are counted')
    assert.equal(entry.replacements[`[REDACTED:zzzz…len${longSecret.length}]`], 1, 'the longer secret wins over its shorter prefix spelling')
    assert.deepEqual(Object.keys(entry.replacements).sort(), ['[REDACTED:abcd…len15]', `[REDACTED:zzzz…len${longSecret.length}]`, 'REDA[REDACTED]'].sort())
    const read = await readFile(logFile)
    const starts = core.zstdFrameStarts(read, zlib.zstdDecompressSync)
    const text = Buffer.concat(starts.map((at, i) => zlib.zstdDecompressSync(read.subarray(at, i + 1 < starts.length ? starts[i + 1] : read.length)))).toString('utf8')
    assert.equal(starts.length, 3)
    for (const secret of [shortSecret, longSecret, secretA, secretB]) assert.equal(text.includes(secret), false)
    assert.equal(text.includes('REDA123456XYZ'), false)
    assert.equal(text.split('[REDACTED:abcd…len15]').length - 1, 2)
    assert.equal(text.includes('REDA[REDACTED]'), true)
    assert.equal(text.includes('[REDA[REDACTED]'), false, 'a prefix rule must not rewrite an inserted mask')
    for (const line of text.split('\n')) if (line.trim()) assert.doesNotThrow(() => JSON.parse(line))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a failed atomic rename keeps the original log and removes both temporary files', async (t) => {
  const zlib = await import('node:zlib')
  if (typeof zlib.zstdCompressSync !== 'function' || typeof zlib.zstdDecompressSync !== 'function') {
    t.skip('runtime has no zstd support')
    return
  }
  const secret = 's3cret-value-EXAMPLE'
  const dir = sessionDir(LONE)
  await rm(dir, { recursive: true, force: true })
  await mkdir(dir, { recursive: true })
  const logFile = join(dir, 'session.v4.jsonl.zstd')
  const original = zlib.zstdCompressSync(Buffer.from(`${JSON.stringify({ n: 1, t: `key ${secret} end` })}\n`, 'utf8'))
  await writeFile(logFile, original)
  const fsp = await import('node:fs/promises')
  const io = {
    readFile: (path) => fsp.readFile(path),
    writeFile: (path, data) => fsp.writeFile(path, data),
    rename: async () => { throw Object.assign(new Error('EACCES: rename denied'), { code: 'EACCES' }) },
    rm: (path, options) => fsp.rm(path, options),
  }
  try {
    await assert.rejects(
      () => core.redactLogFile(logFile, { secrets: [secret], prefixes: [] }, io),
      /原文件未改动[\s\S]*EACCES/,
    )
    assert.deepEqual(await readFile(logFile), original, 'the live log is untouched until rename succeeds')
    assert.deepEqual((await readdir(dir)).filter((name) => name.includes('dsh-session-purge')), [], 'no staging file or plaintext backup survives')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('one failing log file does not abort the others, and corrupt files are noted', async (t) => {
  const zlib = await import('node:zlib')
  if (typeof zlib.zstdCompressSync !== 'function' || typeof zlib.zstdDecompressSync !== 'function') {
    t.skip('runtime has no zstd support')
    return
  }
  const dir = sessionDir(LONE)
  await rm(dir, { recursive: true, force: true })
  await mkdir(dir, { recursive: true })

  // A secret whose mask has no newline but whose match spans one: replacing
  // 'abcd\nefgh' merges two lines, the structure guard refuses — a
  // deterministic per-file failure that must not sink the other files.
  const breaking = 'abcd\nefgh'
  const good = 'good-secret-123'
  const healthy = join(dir, 'healthy.zstd')
  await writeFile(healthy, zlib.zstdCompressSync(Buffer.from(`${JSON.stringify({ n: 1, t: `token ${good} end` })}\n`, 'utf8')))
  const breaker = join(dir, 'breaker.zstd')
  await writeFile(breaker, zlib.zstdCompressSync(Buffer.from(`key ${breaking} tail\n`, 'utf8')))
  const corrupt = join(dir, 'corrupt.zstd')
  await writeFile(corrupt, Buffer.from('this is not zstd'))

  const ctx = makeCtx({ ...makeGraph([{ id: LONE, origin: 'human' }]) })
  const report = await core.redactSession(ctx, HOME, LONE, { secrets: [good, breaking] })

  assert.equal(report.failures, 1)
  assert.equal(report.changedFiles, 1)
  assert.equal(report.totalReplacements, 1)
  const failed = report.files.find((f) => f.error !== undefined)
  assert.equal(failed.file, breaker)
  assert.match(failed.error, /破坏日志结构/)
  assert.match(failed.errorEn, /Replacement would break the log structure/)
  const done = report.files.find((f) => f.changed)
  assert.equal(done.file, healthy)
  const noted = report.files.find((f) => f.note !== undefined)
  assert.equal(noted.file, corrupt)
  assert.match(noted.note, /未检测到 zstd 帧/)
  assert.match(noted.noteEn, /No zstd frame detected/)
  assert.equal(noted.changed, false)
  // the healthy file really was redacted despite the failure elsewhere
  const read = await readFile(healthy)
  assert.equal(read.includes(Buffer.from(good)), false)
  await rm(dir, { recursive: true, force: true })
})

test('a running session is refused and nothing is touched', async () => {
  await buildHome({
    sessions: [{ id: LONE }],
    workspaceState: { global: { archivedSessionIds: [] }, tables: { workspaces: { ws1: { sessionIds: [LONE] } } } },
  })
  const ctx = makeCtx({
    ...makeGraph([{ id: LONE, origin: 'human' }]),
    agents: { get: (id) => (id === LONE ? { status: 'running' } : undefined) },
  })

  await assert.rejects(() => core.purgeTree(ctx, HOME, LONE), /正在运行/)
  assert.equal(await exists(sessionDir(LONE)), true)
  assert.equal(await exists(projFile(LONE)), true)
})

test('an invalid session id is rejected before any filesystem work', async () => {
  await buildHome({
    sessions: [],
    workspaceState: { global: { archivedSessionIds: [] }, tables: { workspaces: {} } },
  })
  const ctx = makeCtx({})
  await assert.rejects(() => core.purgeTree(ctx, HOME, 'session-../../evil'), /不合法/)
  await assert.rejects(() => core.purgeTree(ctx, HOME, 'x'), /不合法/)
})

test('a symbolic link in place of a session directory is refused', async (t) => {
  await buildHome({
    sessions: [{ id: LONE, dirs: false }],
    workspaceState: { global: { archivedSessionIds: [] }, tables: { workspaces: {} } },
  })
  const target = join(HOME, 'sessions', PROJECT, 'real-target')
  await mkdir(target, { recursive: true })
  try {
    await symlink(target, sessionDir(LONE), 'junction')
  } catch (error) {
    t.skip(`cannot create a link on this host: ${error.code ?? error.message}`)
    return
  }
  const ctx = makeCtx({ ...makeGraph([{ id: LONE, origin: 'human' }]) })
  await assert.rejects(() => core.purgeTree(ctx, HOME, LONE), /symbolic link|符号链接/)
})

test('listSessions reports size, existence and archive flags', async () => {
  await buildHome({
    // ORPHAN has a directory but no header and no projection row: disk-only residue.
    sessions: [{ id: PARENT, bytes: 4096 }, { id: CHILD_A, dirs: false }, { id: ORPHAN, projcache: false }],
    workspaceState: { global: { archivedSessionIds: [CHILD_A] }, tables: { workspaces: { ws1: { sessionIds: [PARENT, CHILD_A] } } } },
  })
  const storageDomain = makeStorageDomain({
    projRows: [PARENT, CHILD_A],
    workspaces: { ws1: { sessionIds: [PARENT, CHILD_A], title: '测试工作区' } },
    archived: [CHILD_A],
  })
  const ctx = makeCtx({
    ...makeGraph([
      { id: PARENT, origin: 'human', cwd: 'C:\\w', createdAt: 2 },
      { id: CHILD_A, origin: 'subagent', parentSession: PARENT, createdAt: 1 },
    ]),
    storageDomain,
  })

  const rows = await core.listSessions(ctx, HOME)
  const bySessionId = new Map(rows.map((row) => [row.id, row]))
  assert.equal(bySessionId.get(PARENT).exists, true)
  assert.ok(bySessionId.get(PARENT).sizeBytes >= 4096)
  assert.equal(bySessionId.get(PARENT).title, `T:${PARENT}`)
  assert.equal(bySessionId.get(PARENT).workspace, '测试工作区')
  assert.equal(bySessionId.get(PARENT).workspaceId, 'ws1')
  assert.equal(bySessionId.get(PARENT).archived, false)
  assert.equal(bySessionId.get(CHILD_A).exists, false)
  assert.equal(bySessionId.get(CHILD_A).archived, true)
  assert.equal(bySessionId.get(CHILD_A).parentSession, PARENT)
  // Disk-only residue is listed (no header, no projection row) and badged by
  // the client as "仅磁盘日志"; it stays deletable through the same route.
  const orphan = bySessionId.get(ORPHAN)
  assert.notEqual(orphan, undefined)
  assert.equal(orphan.exists, true)
  assert.equal(orphan.headered, false)
  assert.equal(orphan.title, null)
  assert.ok(orphan.sizeBytes >= 2048)
})

test('listSessions prefers the sessionQuery corpus and its live flag', async () => {
  await buildHome({
    sessions: [{ id: PARENT }, { id: CHILD_A }],
    workspaceState: { global: {}, tables: { workspaces: {} } },
    projcache: false,
  })
  const ctx = makeCtx({
    sessionQuery: {
      listSessions: async () => [
        { header: { id: PARENT, cwd: 'C:\\w', createdAt: 2 }, live: true },
        { header: { id: CHILD_A, parentSession: PARENT, createdAt: 1 }, live: false },
      ],
    },
  })
  const rows = await core.listSessions(ctx, HOME)
  const bySessionId = new Map(rows.map((row) => [row.id, row]))
  assert.equal(bySessionId.get(PARENT).open, true)
  assert.equal(bySessionId.get(PARENT).headered, true)
  assert.equal(bySessionId.get(PARENT).exists, true)
  assert.equal(bySessionId.get(CHILD_A).open, false)
  assert.equal(bySessionId.get(CHILD_A).headered, true)
  assert.equal(bySessionId.get(CHILD_A).parentSession, PARENT)
})

test('a completed purge is replayed on the next start to clear the shutdown cache row', async () => {
  await buildHome({
    sessions: [{ id: LONE }],
    workspaceState: { global: { archivedSessionIds: [LONE] }, tables: { workspaces: { ws1: { sessionIds: [LONE] } } } },
  })
  const graph = makeGraph([{ id: LONE, origin: 'human' }])
  const report = await core.purgeTree(makeCtx(graph), HOME, LONE)
  assert.deepEqual(report.deleted, [LONE])
  const first = await core.readTombstones(HOME)
  assert.deepEqual(first.entries.map((entry) => entry.id), [LONE])

  // The host's shutdown checkpoint runs after the purge and recreates exactly
  // the row the user used to delete by hand after restarting.
  await mkdir(dirname(projFile(LONE)), { recursive: true })
  await writeFile(projFile(LONE), JSON.stringify({ version: 7, record: {} }))
  const registryPath = join(HOME, 'storages', 'workspace.json')
  const registry = JSON.parse(await readFile(registryPath, 'utf8'))
  registry.tables.workspaces.ws1 = { ...registry.tables.workspaces.ws1, sessionIds: [LONE] }
  registry.global.archivedSessionIds = [LONE]
  await writeFile(registryPath, `${JSON.stringify(registry, null, 2)}\n`)

  const reopened = makeCtx(makeGraph([{ id: LONE, origin: 'human', live: false }]))
  const housekeeping = await core.reapTombstones(reopened, HOME, Date.now() + 1000)

  assert.equal(housekeeping.cleaned, 1)
  assert.equal(housekeeping.removed, 1)
  assert.equal(housekeeping.remaining, 0)
  assert.equal(await exists(projFile(LONE)), false)
  const after = JSON.parse(await readFile(registryPath, 'utf8'))
  assert.deepEqual(after.tables.workspaces.ws1.sessionIds, [])
  assert.deepEqual(after.global.archivedSessionIds, [])
  assert.equal(await exists(core.tombstonesPath(HOME)), false)
})

test('a tombstone written by the current process is not reaped', async () => {
  await buildHome({
    sessions: [{ id: LONE, dirs: false }],
    workspaceState: { global: {}, tables: { workspaces: {} } },
  })
  await core.rememberTombstones(HOME, [LONE])
  const ctx = makeCtx(makeGraph([{ id: LONE, origin: 'human', live: false }]))

  const sameProcess = await core.reapTombstones(ctx, HOME, Date.now() - 1000)
  assert.equal(sameProcess.checked, 0)
  assert.equal(await exists(projFile(LONE)), true)
  assert.equal((await core.readTombstones(HOME)).entries.length, 1)

  const nextProcess = await core.reapTombstones(ctx, HOME, Date.now() + 1000)
  assert.equal(nextProcess.cleaned, 1)
  assert.equal(await exists(projFile(LONE)), false)
  assert.equal(await exists(core.tombstonesPath(HOME)), false)
})

test('reaping clears both the storage-domain row and its backing file', async () => {
  await buildHome({
    sessions: [{ id: LONE, dirs: false }],
    workspaceState: { global: {}, tables: { workspaces: {} } },
  })
  await core.writeTombstones(HOME, [{ id: LONE, deletedAt: 1 }])
  const storageDomain = makeStorageDomain({
    projRows: [LONE],
    workspaces: { ws1: { sessionIds: [LONE] } },
  })
  const ctx = makeCtx({
    sessionQuery: { listSessions: async () => [] },
    storageDomain,
  })

  const housekeeping = await core.reapTombstones(ctx, HOME, Date.now() + 1000)

  assert.equal(housekeeping.cleaned, 1)
  assert.equal(housekeeping.removed, 1)
  assert.equal(storageDomain.projTable.has(LONE), false)
  assert.deepEqual(storageDomain.wsTable.get('ws1').sessionIds, [])
  assert.equal(await exists(projFile(LONE)), false)
  assert.equal(await exists(core.tombstonesPath(HOME)), false)
})

test('a tombstone with no residue is forgotten without reporting a removal', async () => {
  await buildHome({
    sessions: [],
    workspaceState: { global: {}, tables: { workspaces: {} } },
  })
  await core.writeTombstones(HOME, [{ id: LONE, deletedAt: 1 }])
  const ctx = makeCtx(makeGraph([]))

  const housekeeping = await core.reapTombstones(ctx, HOME, Date.now() + 1000)

  assert.equal(housekeeping.cleaned, 1)
  assert.equal(housekeeping.removed, 0)
  assert.equal(housekeeping.remaining, 0)
  assert.equal(await exists(core.tombstonesPath(HOME)), false)
})

test('a tombstone survives while its agent is still running', async () => {
  await buildHome({
    sessions: [{ id: LONE, dirs: false }],
    workspaceState: { global: {}, tables: { workspaces: {} } },
  })
  await core.rememberTombstones(HOME, [LONE])
  const ctx = makeCtx({
    sessions: { get: () => ({}) },
    agents: { get: () => ({ status: 'running' }) },
  })

  const housekeeping = await core.reapTombstones(ctx, HOME, Date.now() + 1000)
  assert.equal(housekeeping.cleaned, 0)
  assert.equal(housekeeping.remaining, 1)
  assert.equal(await exists(projFile(LONE)), true)
  assert.equal((await core.readTombstones(HOME)).entries.length, 1)
})

test('the list route reaps prior tombstones before returning', async () => {
  await buildHome({
    sessions: [{ id: LONE, dirs: false }],
    workspaceState: { global: {}, tables: { workspaces: {} } },
  })
  // deletedAt in the past is what a previous process would have written.
  await core.writeTombstones(HOME, [{ id: LONE, deletedAt: 1 }])
  const routes = []
  const connection = { fetch: { register: (route) => { routes.push(route); return () => {} } } }
  const scope = { connection, effect: (fn) => { fn() } }
  const ctx = {
    get: (name) => {
      if (name === 'dshHomePath') return () => HOME
      if (name === 'sessions') return { get: () => undefined }
      return undefined
    },
    inject: (names, callback) => callback(scope),
  }

  applyPlugin(ctx)
  const list = routes.find((route) => route.path === '/api/session-purge/list')
  const response = await list.fetch(new Request('http://127.0.0.1/api/session-purge/list'))
  const payload = await response.json()

  assert.equal(response.status, 200)
  assert.equal(payload.housekeeping.cleaned, 1)
  assert.equal(payload.housekeeping.removed, 1)
  assert.deepEqual(payload.sessions, [])
  assert.equal(await exists(projFile(LONE)), false)
})

test('apply registers the four authenticated connection Fetch routes', async () => {
  await buildHome({ sessions: [], workspaceState: { global: {}, tables: { workspaces: {} } } })
  const routes = []
  const connection = {
    fetch: {
      register: (route) => {
        routes.push(route)
        return () => {}
      },
    },
  }
  const scope = { connection, effect: (fn) => { fn() } }
  const ctx = {
    get: (name) => (name === 'dshHomePath' ? () => HOME : undefined),
    inject: (names, callback) => {
      assert.deepEqual(names, ['connection'])
      callback(scope)
    },
  }

  applyPlugin(ctx)

  assert.deepEqual(routes.map((route) => route.path).sort(), [
    '/api/session-purge/delete',
    '/api/session-purge/delete-workspace',
    '/api/session-purge/list',
    '/api/session-purge/redact',
  ])
  const list = routes.find((route) => route.path === '/api/session-purge/list')
  assert.deepEqual(list.methods, ['GET'])
  const response = await list.fetch(new Request('http://127.0.0.1/api/session-purge/list'))
  assert.equal(response.status, 200)
  const payload = await response.json()
  assert.equal(payload.ok, true)
  assert.deepEqual(payload.sessions, [])

  const remove = routes.find((route) => route.path === '/api/session-purge/delete')
  const refused = await remove.fetch(new Request('http://127.0.0.1/api/session-purge/delete', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  }))
  assert.equal(refused.status, 400)
  assert.equal((await refused.json()).reason, 'sessionId 必填')
})

test('purgeWorkspace deletes every member session and the workspace record', async () => {
  await buildHome({
    sessions: [{ id: PARENT }, { id: CHILD_A }, { id: LONE, dirs: false }],
    // ws1 lists LONE too: a member with no on-disk log (仅缓存记账) is still
    // a member and its accounting must go with the workspace
    // the file mirrors the domain state in the real harness, so its order
    // list and its table are seeded consistently (ws2 in both)
    workspaceState: { global: { workspaceIds: ['ws1', 'ws2'] }, tables: { workspaces: { ws1: { title: '测试工作区', sessionIds: [PARENT, CHILD_A, LONE] }, ws2: { title: '别的工作区', sessionIds: [] } } } },
  })
  const storageDomain = makeStorageDomain({
    projRows: [PARENT, CHILD_A, LONE],
    workspaces: { ws1: { title: '测试工作区', sessionIds: [PARENT, CHILD_A, LONE] }, ws2: { title: '别的工作区', sessionIds: [] } },
    workspaceIds: ['ws1', 'ws2'],
  })
  const graph = makeGraph([{ id: PARENT, origin: 'human' }, { id: CHILD_A, origin: 'subagent', parentSession: PARENT }])
  let graphReads = 0
  const ctx = makeCtx({
    ...graph,
    // One session-graph read for the whole workspace (0.5.7): every member
    // tree used to re-list every header, i.e. N members → N full listings.
    sessionPersistence: { list: async () => { graphReads++; return graph.sessionPersistence.list() } },
    storageDomain,
  })

  const report = await core.purgeWorkspace(ctx, HOME, 'ws1')

  assert.equal(graphReads, 1, 'the session graph must be read once per workspace delete')

  assert.deepEqual(report.deleted.sort(), [PARENT, CHILD_A, LONE].sort())
  assert.deepEqual(report.failures, [])
  assert.equal(report.workspaceTitle, '测试工作区')
  assert.equal(report.workspaceRecordDeleted, true)
  assert.equal(storageDomain.wsTable.has('ws1'), false, 'the workspace record must be gone from the domain')
  assert.equal(storageDomain.wsTable.has('ws2'), true, 'other workspaces must survive')
  assert.deepEqual(storageDomain.wsDeleteCalls, ['ws1'])
  // the order list must lose the deleted id in BOTH layers — a leftover entry
  // fails the harness registry's startup validation (2026-10-15 incident)
  assert.deepEqual(storageDomain.globalState().workspaceIds, ['ws2'])
  assert.ok(
    storageDomain.globalSets.some((state) => state.pendingMutation?.operation === 'delete' && state.pendingMutation.workspaceId === 'ws1'),
    'the fallback must persist the harness pending-mutation marker before deleting the record',
  )
  assert.equal(storageDomain.globalState().pendingMutation, undefined, 'the marker must be cleared once the record is gone')
  assert.equal(storageDomain.projTable.size, 0)
  assert.equal(await exists(sessionDir(PARENT)), false)
  assert.equal(await exists(sessionDir(CHILD_A)), false)
  assert.equal(await exists(projFile(PARENT)), false)
  assert.equal(await exists(projFile(LONE)), false)
  const registry = JSON.parse(await readFile(join(HOME, 'storages', 'workspace.json'), 'utf8'))
  assert.equal(registry.tables.workspaces.ws1, undefined, 'the record must be scrubbed from the file too')
  assert.deepEqual(registry.global.workspaceIds, ['ws2'])
  // the harness's own startup invariant holds after the delete: every id in
  // the order list resolves to a table record, in both layers
  for (const id of registry.global.workspaceIds) {
    assert.notEqual(registry.tables.workspaces[id], undefined)
    assert.notEqual(storageDomain.wsTable.get(id), undefined)
  }
})

test('purgeWorkspace prefers the transactional workspace registry', async () => {
  await buildHome({
    sessions: [],
    workspaceState: {
      global: { archivedSessionIds: [], pinnedSessionIds: [], workspaceIds: ['ws1', 'ws2'] },
      tables: { workspaces: { ws1: { title: '事务工作区', sessionIds: [] }, ws2: { title: '保留', sessionIds: [] } } },
    },
  })
  const storageDomain = makeStorageDomain({
    workspaces: { ws1: { title: '事务工作区', sessionIds: [] }, ws2: { title: '保留', sessionIds: [] } },
    workspaceIds: ['ws1', 'ws2'],
  })
  const registryCalls = []
  const workspaceRegistry = {
    delete: async (id) => {
      registryCalls.push(id)
      if (!storageDomain.wsTable.has(id)) return false
      storageDomain.wsTable.delete(id)
      const state = storageDomain.globalState()
      storageDomain.setGlobal({ ...state, workspaceIds: state.workspaceIds.filter((workspaceId) => workspaceId !== id) })
      return true
    },
  }
  const ctx = makeCtx({ ...makeGraph([]), storageDomain, workspaceRegistry })

  const report = await core.purgeWorkspace(ctx, HOME, 'ws1')

  assert.deepEqual(registryCalls, ['ws1'], 'the registry delete must be the live-domain path')
  assert.deepEqual(storageDomain.wsDeleteCalls, [], 'the two-write fallback must not run when the registry handled it')
  assert.deepEqual(storageDomain.globalSets, [], 'the fallback must not write the order list itself')
  assert.equal(report.workspaceRecordDeleted, true)
  const registry = JSON.parse(await readFile(join(HOME, 'storages', 'workspace.json'), 'utf8'))
  assert.equal(registry.tables.workspaces.ws1, undefined)
  assert.deepEqual(registry.global.workspaceIds, ['ws2'])
})

test('a failing workspace registry delete does not fall back to direct writes', async () => {
  await buildHome({
    sessions: [],
    workspaceState: { global: { workspaceIds: ['ws1'] }, tables: { workspaces: { ws1: { title: '保留', sessionIds: [] } } } },
  })
  const storageDomain = makeStorageDomain({
    workspaces: { ws1: { title: '保留', sessionIds: [] } },
    workspaceIds: ['ws1'],
  })
  const workspaceRegistry = { delete: async () => { throw new Error('registry busy') } }
  const ctx = makeCtx({ ...makeGraph([]), storageDomain, workspaceRegistry })

  await assert.rejects(() => core.purgeWorkspace(ctx, HOME, 'ws1'), /registry busy/)

  assert.deepEqual(storageDomain.wsDeleteCalls, [], 'the fallback must not race a failed registry delete')
  assert.deepEqual(storageDomain.globalSets, [], 'the fallback must not touch the order list')
  const registry = JSON.parse(await readFile(join(HOME, 'storages', 'workspace.json'), 'utf8'))
  assert.notEqual(registry.tables.workspaces.ws1, undefined)
  assert.deepEqual(registry.global.workspaceIds, ['ws1'])
})

test('purgeWorkspace refuses up front while a member session is running', async () => {
  await buildHome({
    sessions: [{ id: PARENT }, { id: CHILD_A }],
    workspaceState: { global: {}, tables: { workspaces: { ws1: { sessionIds: [PARENT, CHILD_A] } } } },
  })
  const ctx = makeCtx({
    ...makeGraph([{ id: PARENT, origin: 'human' }, { id: CHILD_A, origin: 'subagent', parentSession: PARENT }]),
    agents: { get: (id) => (id === CHILD_A ? { status: 'running' } : undefined) },
  })

  await assert.rejects(
    () => core.purgeWorkspace(ctx, HOME, 'ws1'),
    (error) => error.status === 409 && /正在运行/.test(error.message) && error.message.includes(CHILD_A),
  )
  // nothing touched
  assert.equal(await exists(sessionDir(PARENT)), true)
  assert.equal(await exists(sessionDir(CHILD_A)), true)
  assert.equal(await exists(projFile(CHILD_A)), true)
  const registry = JSON.parse(await readFile(join(HOME, 'storages', 'workspace.json'), 'utf8'))
  assert.deepEqual(registry.tables.workspaces.ws1.sessionIds, [PARENT, CHILD_A])
})

test('purgeWorkspace preflights running descendants, not just the member list', async () => {
  await buildHome({
    sessions: [{ id: PARENT }, { id: CHILD_A }],
    workspaceState: { global: {}, tables: { workspaces: { ws1: { sessionIds: [PARENT] } } } },
  })
  const ctx = makeCtx({
    ...makeGraph([
      { id: PARENT, origin: 'human' },
      { id: CHILD_A, origin: 'subagent', parentSession: PARENT },
    ]),
    agents: { get: (id) => (id === CHILD_A ? { status: 'running' } : undefined) },
  })

  await assert.rejects(
    () => core.purgeWorkspace(ctx, HOME, 'ws1'),
    (error) => error.status === 409 && /正在运行/.test(error.message) && error.message.includes(CHILD_A),
  )
  // Nothing of the member tree may be touched before the 409.
  assert.equal(await exists(sessionDir(PARENT)), true)
  assert.equal(await exists(sessionDir(CHILD_A)), true)
  assert.equal(await exists(projFile(PARENT)), true)
})

test('purgeWorkspace keeps the workspace when a member purge fails', async () => {
  await buildHome({
    sessions: [{ id: PARENT }, { id: LONE }],
    workspaceState: { global: { workspaceIds: ['ws1'] }, tables: { workspaces: { ws1: { sessionIds: [PARENT, LONE] } } } },
  })
  // make LONE's projcache entry impossible to delete — its purge fails at the
  // accounting post-condition while PARENT purges cleanly
  await rm(projFile(LONE), { force: true })
  await mkdir(join(projFile(LONE), 'stuck'), { recursive: true })
  await writeFile(join(projFile(LONE), 'stuck', 'keep.txt'), 'x')
  const ctx = makeCtx({
    ...makeGraph([{ id: PARENT, origin: 'human' }, { id: LONE, origin: 'human' }]),
  })

  const report = await core.purgeWorkspace(ctx, HOME, 'ws1')

  assert.equal(report.failures.length, 1)
  assert.equal(report.failures[0].sessionId, LONE)
  assert.match(report.failures[0].error, /记账未清干净/)
  assert.deepEqual(report.deleted, [PARENT])
  assert.equal(report.workspaceRecordDeleted, false, 'a partial failure must keep the workspace for retry')
  const registry = JSON.parse(await readFile(join(HOME, 'storages', 'workspace.json'), 'utf8'))
  // The per-session flow scrubs a member's refs BEFORE its accounting
  // post-condition fails, so the failed id is no longer listed in the kept
  // record — what "kept" guarantees is the workspace itself surviving (and
  // the failure report names the id for a per-row retry).
  assert.notEqual(registry.tables.workspaces.ws1, undefined)
  assert.equal(registry.tables.workspaces.ws1.sessionIds.includes(PARENT), false)
  // no record deletion was attempted, so the order list is untouched too
  assert.deepEqual(registry.global.workspaceIds, ['ws1'])
  // The member deleted before the failure still gets its restart-time cleanup
  // record: the workspace branch writes tombstones from a finally block.
  const tombstones = await core.readTombstones(HOME)
  assert.deepEqual(tombstones.entries.map((entry) => entry.id), [PARENT])
})

test('purgeWorkspace deletes an empty workspace through the file fallback', async () => {
  await buildHome({
    sessions: [],
    workspaceState: { global: { archivedSessionIds: [], pinnedSessionIds: [], workspaceIds: ['ws1'] }, tables: { workspaces: { ws1: { title: '空工作区', sessionIds: [] } } } },
  })
  const ctx = makeCtx({ ...makeGraph([]) })

  const report = await core.purgeWorkspace(ctx, HOME, 'ws1')

  assert.deepEqual(report.deleted, [])
  assert.deepEqual(report.failures, [])
  assert.equal(report.workspaceRecordDeleted, true)
  const registry = JSON.parse(await readFile(join(HOME, 'storages', 'workspace.json'), 'utf8'))
  assert.equal(registry.tables.workspaces.ws1, undefined)
  assert.deepEqual(registry.global.workspaceIds, [], 'the order list must not keep a dangling id')
})

test('a failed fallback record delete rolls the order entry back', async () => {
  await buildHome({
    sessions: [],
    workspaceState: { global: { archivedSessionIds: [], pinnedSessionIds: [], workspaceIds: ['ws1'] }, tables: { workspaces: { ws1: { title: '保留', sessionIds: [] } } } },
  })
  const storageDomain = makeStorageDomain({
    workspaces: { ws1: { title: '保留', sessionIds: [] } },
    workspaceIds: ['ws1'],
  })
  storageDomain.wsTable.delete = () => { throw new Error('disk full') }
  const ctx = makeCtx({ ...makeGraph([]), storageDomain })

  await assert.rejects(() => core.purgeWorkspace(ctx, HOME, 'ws1'), (error) => {
    assert.match(error.message, /工作区记录（域）删除失败：disk full/)
    assert.match(error.messageEn, /workspace record \(domain\) delete failed: disk full/)
    return true
  })

  assert.deepEqual(storageDomain.globalState().workspaceIds, ['ws1'], 'the filtered order must be rolled back with the record')
  assert.equal(storageDomain.globalState().pendingMutation, undefined, 'the rollback clears the pending marker as well')
  assert.equal(storageDomain.wsTable.has('ws1'), true)
  const registry = JSON.parse(await readFile(join(HOME, 'storages', 'workspace.json'), 'utf8'))
  assert.notEqual(registry.tables.workspaces.ws1, undefined, 'the file must not diverge from the domain')
  assert.deepEqual(registry.global.workspaceIds, ['ws1'])
})

test('an unreadable workspace registry is reported, not treated as absent', async () => {
  await buildHome({
    sessions: [],
    workspaceState: { global: { workspaceIds: ['ws1'] }, tables: { workspaces: { ws1: { title: '损坏', sessionIds: [] } } } },
  })
  await writeFile(join(HOME, 'storages', 'workspace.json'), '{not json')
  const ctx = makeCtx({ ...makeGraph([]) })

  await assert.rejects(() => core.purgeWorkspace(ctx, HOME, 'ws1'), (error) => {
    assert.match(error.message, /工作区注册表无法解析/)
    assert.match(error.messageEn, /workspace registry cannot be parsed/)
    return true
  })
})

test('a foreign unit header blocks the file-level rewrite and the survivor is reported', async () => {
  await buildHome({
    sessions: [{ id: LONE }],
    workspaceState: {
      unit: { name: 'someone-else', version: 1 },
      global: { workspaceIds: [], archivedSessionIds: [LONE] },
      tables: { workspaces: {} },
    },
  })
  const ctx = makeCtx({ ...makeGraph([{ id: LONE, origin: 'human' }]) })

  await assert.rejects(() => core.purgeTree(ctx, HOME, LONE), (error) => {
    assert.match(error.message, /工作区注册表拒绝改写.*someone-else/s)
    assert.match(error.messageEn, /workspace registry rewrite refused.*the unit header is not a workspace document.*someone-else/s)
    assert.doesNotMatch(error.messageEn, /[\u4e00-\u9fff]/)
    return true
  })

  const registry = JSON.parse(await readFile(join(HOME, 'storages', 'workspace.json'), 'utf8'))
  assert.deepEqual(registry.unit, { name: 'someone-else', version: 1 }, 'the foreign document must be left untouched')
  assert.deepEqual(registry.global.archivedSessionIds, [LONE])
})

test('the rc.5 unit header survives file-level registry rewrites', async () => {
  await buildHome({
    sessions: [{ id: LONE }],
    workspaceState: {
      unit: { name: 'workspace', version: 2 },
      global: { initialized: true, workspaceIds: ['ws1'], archivedSessionIds: [LONE] },
      tables: { workspaces: { ws1: { sessionIds: [LONE] } } },
    },
  })
  const ctx = makeCtx({ ...makeGraph([{ id: LONE, origin: 'human' }]) })

  await core.purgeTree(ctx, HOME, LONE)

  const registry = JSON.parse(await readFile(join(HOME, 'storages', 'workspace.json'), 'utf8'))
  assert.deepEqual(registry.unit, { name: 'workspace', version: 2 }, 'the stamp must round-trip untouched')
  assert.deepEqual(registry.global.archivedSessionIds, [])
  assert.deepEqual(registry.tables.workspaces.ws1.sessionIds, [])
})

test('purgeWorkspace reports an unknown workspace without claiming to delete it', async () => {
  await buildHome({
    sessions: [],
    workspaceState: {
      global: { workspaceIds: ['ws1'], archivedSessionIds: [], pinnedSessionIds: [] },
      tables: { workspaces: { ws1: { title: '保留', sessionIds: [] } } },
    },
  })
  const ctx = makeCtx({ ...makeGraph([]) })

  const report = await core.purgeWorkspace(ctx, HOME, 'missing-workspace')

  assert.deepEqual(report.deleted, [])
  assert.deepEqual(report.failures, [])
  assert.equal(report.workspaceRecordDeleted, false)
  const registry = JSON.parse(await readFile(join(HOME, 'storages', 'workspace.json'), 'utf8'))
  assert.deepEqual(registry.global.workspaceIds, ['ws1'])
  assert.notEqual(registry.tables.workspaces.ws1, undefined)
})

test('purgeWorkspace rejects a malformed workspace id', async () => {
  const ctx = makeCtx({ ...makeGraph([]) })
  await assert.rejects(() => core.purgeWorkspace(ctx, HOME, ''), /workspaceId 不合法/)
  await assert.rejects(() => core.purgeWorkspace(ctx, HOME, 'bad\nid'), /workspaceId 不合法/)
})

// --- added after the initial 48 -------------------------------------------------

test('delete refuses a host log location inside the sessions root but outside the located directory', async () => {
  await buildHome({
    sessions: [{ id: LONE }],
    workspaceState: { global: { archivedSessionIds: [], pinnedSessionIds: [] }, tables: { workspaces: {} } },
  })
  const graph = makeGraph([{ id: LONE, origin: 'human' }])
  const sessionPersistence = {
    ...graph.sessionPersistence,
    // Inside `<home>/sessions`, but in a different project bucket: the second
    // fail-closed guard must refuse instead of cleaning the accounting while
    // the real log stays put (the existing case only covers a root-outside path).
    stat: async () => ({
      header: { id: LONE },
      location: { kind: 'jsonl', path: join(HOME, 'sessions', '--other-project--', LONE, 'session.v4.jsonl.zstd') },
    }),
  }
  const ctx = makeCtx({ ...graph, sessionPersistence })

  await assert.rejects(
    () => core.purgeTree(ctx, HOME, LONE),
    (error) => error.status === 503 && /无法定位会话日志所在目录/.test(error.message),
  )
  assert.equal(await exists(sessionDir(LONE)), true)
  assert.equal(await exists(projFile(LONE)), true)
  assert.deepEqual(ctx.emitted, [])
})

test('a staging write that reads back different bytes is refused before the live log is touched', async (t) => {
  const zlib = await import('node:zlib')
  if (typeof zlib.zstdCompressSync !== 'function' || typeof zlib.zstdDecompressSync !== 'function') {
    t.skip('runtime has no zstd support')
    return
  }
  await buildHome({
    sessions: [],
    workspaceState: { global: { archivedSessionIds: [], pinnedSessionIds: [] }, tables: { workspaces: {} } },
  })
  const secret = 's3cret-value-EXAMPLE'
  const dir = sessionDir(LONE)
  await mkdir(dir, { recursive: true })
  const logFile = join(dir, 'session.v4.jsonl.zstd')
  const original = zlib.zstdCompressSync(Buffer.from(`${JSON.stringify({ n: 1, t: `key ${secret} end` })}\n`, 'utf8'))
  await writeFile(logFile, original)
  const backup = `${logFile}.dsh-session-purge.bak`

  const fsp = await import('node:fs/promises')
  let writeCount = 0
  const io = {
    readFile: (path) => fsp.readFile(path),
    // The second write is the staging file: succeed at the syscall but drop the
    // replacement, so the pre-rename READ-BACK check (not the write) must fail.
    writeFile: async (path, data) => {
      writeCount++
      return fsp.writeFile(path, writeCount === 2 ? original : data)
    },
    rename: (from, to) => fsp.rename(from, to),
    rm: (path, options) => fsp.rm(path, options),
  }

  try {
    await assert.rejects(
      () => core.redactLogFile(logFile, { secrets: [secret], prefixes: [] }, io),
      (error) => /写回校验失败/.test(error.message),
    )
    assert.equal(writeCount, 2)
    assert.deepEqual(await readFile(logFile), original, 'the live log was never replaced')
    assert.equal(await exists(backup), false, 'the untouched original makes the plaintext backup redundant')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})


test('a post-rename read-back mismatch restores the original from the backup', async (t) => {
  const zlib = await import('node:zlib')
  if (typeof zlib.zstdCompressSync !== 'function' || typeof zlib.zstdDecompressSync !== 'function') {
    t.skip('runtime has no zstd support')
    return
  }
  const secret = 's3cret-value-EXAMPLE'
  const dir = sessionDir(LONE)
  await rm(dir, { recursive: true, force: true })
  await mkdir(dir, { recursive: true })
  const logFile = join(dir, 'session.v4.jsonl.zstd')
  const original = zlib.zstdCompressSync(Buffer.from(`${JSON.stringify({ n: 1, t: `key ${secret} end` })}\n`, 'utf8'))
  await writeFile(logFile, original)
  const backup = `${logFile}.dsh-session-purge.bak`
  const fsp = await import('node:fs/promises')
  let fileReads = 0
  const io = {
    readFile: (path) => {
      // 1: the initial read, 2: the verification of the renamed live log.
      if (path === logFile && ++fileReads === 2) return Promise.resolve(Buffer.from('corrupted after rename'))
      return fsp.readFile(path)
    },
    writeFile: fsp.writeFile,
    rename: fsp.rename,
    rm: fsp.rm,
  }
  try {
    await assert.rejects(
      () => core.redactLogFile(logFile, { secrets: [secret], prefixes: [] }, io),
      (error) => /写回校验失败/.test(error.message) && /已回滚原文件/.test(error.message),
    )
    assert.equal(fileReads, 2)
    assert.deepEqual(await readFile(logFile), original, 'the backup rollback must restore the original log')
    assert.equal(await exists(backup), false, 'the rollback consumes the backup')
    assert.deepEqual((await readdir(dir)).filter((name) => name.includes('dsh-session-purge')), [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a corrupt tombstone is reported and kept for a retry', async () => {
  await buildHome({ sessions: [], workspaceState: { global: {}, tables: { workspaces: {} } } })
  const tombstoneFile = core.tombstonesPath(HOME)
  await mkdir(dirname(tombstoneFile), { recursive: true })
  await writeFile(tombstoneFile, '{not json')

  const direct = await core.reapTombstones(makeCtx(makeGraph([])), HOME, Date.now() + 1000)
  assert.equal(direct.retry, true)
  assert.ok(direct.problems.length > 0)
  // readTombstones() returns `entries: []` alongside the parse error, so
  // `remaining` counts resolvable entries (0 here); `retry` is what keeps the
  // file alive instead of silently dropping the only record of the residue.
  assert.equal(direct.remaining, 0)
  assert.equal(await exists(tombstoneFile), true, 'a tombstone that cannot be parsed must not be discarded')
  assert.deepEqual((await core.readTombstones(HOME)).entries, [])

  // The list route must surface the same retry state instead of reporting clean.
  const routes = []
  const connection = { fetch: { register: (route) => { routes.push(route); return () => {} } } }
  const scope = { connection, effect: (fn) => { fn() } }
  applyPlugin({
    get: (name) => (name === 'dshHomePath' ? () => HOME : undefined),
    inject: (names, callback) => callback(scope),
  })
  const list = routes.find((route) => route.path === '/api/session-purge/list')
  const response = await list.fetch(new Request('http://127.0.0.1/api/session-purge/list'))
  const payload = await response.json()
  assert.equal(response.status, 200)
  assert.equal(payload.housekeeping.retry, true)
  assert.ok(payload.housekeeping.problems.length > 0)
  assert.equal(payload.housekeeping.remaining, 0)
  assert.equal(await exists(tombstoneFile), true)

  // Remembering new ids must not overwrite a list that cannot be read: it may
  // still hold the only record of pending residue.
  const remembered = await core.rememberTombstones(HOME, [LONE])
  assert.equal(remembered.recorded, 0)
  assert.match(remembered.error, /删除记录无法读取/)
  assert.equal(await readFile(tombstoneFile, 'utf8'), '{not json')
})

test('tombstone ids are normalised to their canonical lowercase spelling', async () => {
  await buildHome({ sessions: [], workspaceState: { global: {}, tables: { workspaces: {} } } })
  await mkdir(dirname(core.tombstonesPath(HOME)), { recursive: true })
  // A legacy/foreign writer may have used the upper-case spelling the route
  // validation accepts; the reaper looks ids up in case-sensitive stores.
  await writeFile(core.tombstonesPath(HOME), JSON.stringify({ version: 1, sessions: [{ id: LONE.toUpperCase(), deletedAt: 1 }] }))
  assert.deepEqual((await core.readTombstones(HOME)).entries.map((entry) => entry.id), [LONE])

  assert.equal((await core.rememberTombstones(HOME, [CHILD_A.toUpperCase()])).recorded, 1)
  const after = await core.readTombstones(HOME)
  assert.deepEqual(after.entries.map((entry) => entry.id).sort(), [LONE, CHILD_A].sort())
})

test('deferred cleanup survives an instance with no session services and completes on retry', async () => {
  await buildHome({
    sessions: [{ id: LONE, dirs: false }],
    workspaceState: { global: { archivedSessionIds: [], pinnedSessionIds: [] }, tables: { workspaces: {} } },
  })
  await core.writeTombstones(HOME, [{ id: LONE, deletedAt: 1 }])

  const notReady = await core.reapTombstones(makeCtx({}), HOME, Date.now() + 1000)
  assert.equal(notReady.retry, true)
  assert.ok(notReady.remaining > 0)
  assert.ok(notReady.problems.some((problem) => /会话服务尚未就绪/.test(problem)))
  assert.equal(await exists(core.tombstonesPath(HOME)), true)
  assert.equal(await exists(projFile(LONE)), true)

  const ready = await core.reapTombstones(
    makeCtx(makeGraph([{ id: LONE, origin: 'human', live: false }])),
    HOME,
    Date.now() + 1000,
  )
  assert.equal(ready.cleaned, 1)
  assert.equal(ready.removed, 1)
  assert.equal(ready.remaining, 0)
  assert.equal(await exists(projFile(LONE)), false, 'the cache-only residue must be reaped on retry')
  assert.equal(await exists(core.tombstonesPath(HOME)), false)
})

test('the routes reject malformed bodies with 400 and a reason', async () => {
  await buildHome({ sessions: [], workspaceState: { global: {}, tables: { workspaces: {} } } })
  const routes = []
  const connection = { fetch: { register: (route) => { routes.push(route); return () => {} } } }
  const scope = { connection, effect: (fn) => { fn() } }
  applyPlugin({
    get: (name) => (name === 'dshHomePath' ? () => HOME : undefined),
    inject: (names, callback) => callback(scope),
  })
  const post = (path, body) => routes
    .find((route) => route.path === path)
    .fetch(new Request(`http://127.0.0.1${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
    }))
  const expect400 = async (path, body, reason, reasonEn) => {
    const response = await post(path, body)
    const payload = await response.json()
    assert.equal(response.status, 400, `${path} <- ${String(body)}`)
    assert.equal(payload.ok, false)
    assert.match(payload.reason, reason)
    assert.match(payload.reasonEn, reasonEn, 'the host must ship an English copy for the client')
  }

  await expect400('/api/session-purge/delete', '{oops', /请求体不是合法 JSON/, /^Request body is not valid JSON$/)
  await expect400('/api/session-purge/delete', '{}', /sessionId 必填/, /^sessionId is required$/)
  await expect400('/api/session-purge/delete', JSON.stringify({ sessionId: 'session-../../evil' }), /会话 id 不合法/, /^Invalid session id: /)
  await expect400('/api/session-purge/delete-workspace', JSON.stringify({}), /workspaceId 必填/, /^workspaceId is required$/)
  await expect400('/api/session-purge/delete-workspace', JSON.stringify({ workspaceId: 'ws\n1' }), /workspaceId 不合法/, /^Invalid workspaceId: /)
  await expect400('/api/session-purge/delete-workspace', JSON.stringify({ workspaceId: 'x'.repeat(201) }), /workspaceId 不合法/, /^Invalid workspaceId: /)
  await expect400('/api/session-purge/redact', undefined, /请求体不是合法 JSON/, /^Request body is not valid JSON$/)
  await expect400('/api/session-purge/redact', '{}', /sessionId 必填/, /^sessionId is required$/)
  await expect400('/api/session-purge/redact', JSON.stringify({ sessionId: LONE }), /至少提供一项/, /^Provide at least one secret or prefix$/)
})

test('the delete route normalises an upper-case session id and deletes the canonical session', async () => {
  await buildHome({
    sessions: [{ id: LONE }],
    workspaceState: { global: {}, tables: { workspaces: {} } },
  })
  const routes = []
  const connection = { fetch: { register: (route) => { routes.push(route); return () => {} } } }
  const scope = { connection, effect: (fn) => { fn() } }
  applyPlugin({
    get: (name) => (name === 'dshHomePath' ? () => HOME : undefined),
    inject: (names, callback) => callback(scope),
  })
  const route = routes.find((item) => item.path === '/api/session-purge/delete')
  const response = await route.fetch(new Request('http://127.0.0.1/api/session-purge/delete', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId: LONE.toUpperCase() }),
  }))
  const payload = await response.json()

  assert.equal(response.status, 200, JSON.stringify(payload))
  assert.deepEqual(payload.deleted, [LONE], 'the canonical id is what actually gets deleted')
  assert.equal(await exists(sessionDir(LONE)), false)
  assert.equal(await exists(projFile(LONE)), false)
})

test('purgeTree removes the same session id from every project bucket', async () => {
  await buildHome({
    sessions: [{ id: LONE, bytes: 2048 }],
    workspaceState: { global: { archivedSessionIds: [], pinnedSessionIds: [] }, tables: { workspaces: {} } },
  })
  const second = join(HOME, 'sessions', '--second-project--', LONE)
  await mkdir(second, { recursive: true })
  await writeFile(join(second, 'session.v4.jsonl.zstd'), Buffer.from('y'.repeat(1024)))
  const ctx = makeCtx(makeGraph([{ id: LONE, origin: 'human' }]))

  const report = await core.purgeTree(ctx, HOME, LONE)

  assert.deepEqual(report.deleted, [LONE])
  assert.equal(report.existed, true)
  assert.ok(report.freedBytes >= 2048 + 1024, `freedBytes=${report.freedBytes}`)
  assert.equal(await exists(sessionDir(LONE)), false)
  assert.equal(await exists(second), false)
  assert.equal(await exists(projFile(LONE)), false)
})

test('listSessions falls back to the live session store without sessionQuery', async () => {
  await buildHome({
    sessions: [{ id: LONE }],
    workspaceState: { global: {}, tables: { workspaces: {} } },
  })
  // No sessionQuery / sessionPersistence: the legacy `sessions.list()` path is
  // the only enumeration source, and its rows must still be marked live.
  const legacySessions = {
    list: () => [{ header: { id: LONE, origin: 'human', createdAt: 7 } }],
  }

  const rows = await core.listSessions(makeCtx({ sessions: legacySessions }), HOME)

  assert.equal(rows.length, 1)
  assert.equal(rows[0].id, LONE)
  assert.equal(rows[0].open, true)
  assert.equal(rows[0].headered, true)
  assert.equal(rows[0].exists, true)
})

test('the list route reaps deferred residue only once per plugin instance', async () => {
  await buildHome({ sessions: [], workspaceState: { global: {}, tables: { workspaces: {} } } })
  const routes = []
  const connection = { fetch: { register: (route) => { routes.push(route); return () => {} } } }
  const scope = { connection, effect: (fn) => { fn() } }
  applyPlugin({
    get: (name) => (name === 'dshHomePath' ? () => HOME : undefined),
    inject: (names, callback) => callback(scope),
  })
  const list = routes.find((route) => route.path === '/api/session-purge/list')

  const first = await list.fetch(new Request('http://127.0.0.1/api/session-purge/list'))
  const firstPayload = await first.json()
  assert.equal(first.status, 200)
  assert.notEqual(firstPayload.housekeeping, null)
  assert.equal(firstPayload.housekeeping.retry, false)

  const second = await list.fetch(new Request('http://127.0.0.1/api/session-purge/list'))
  const secondPayload = await second.json()
  assert.equal(second.status, 200)
  assert.equal(secondPayload.housekeeping, null, 'housekeeping runs at most once per plugin instance')
  assert.deepEqual(secondPayload.sessions, [])
})

test('titles prefer the projection-cache service over the raw domain record', async () => {
  await buildHome({
    sessions: [{ id: LONE }, { id: ORPHAN }],
    workspaceState: { global: {}, tables: { workspaces: {} } },
  })
  const storageDomain = makeStorageDomain({ projRows: [LONE, ORPHAN] })
  const projectionCache = {
    // The service answers for the session it has a header-backed record for;
    // a cache-only row has no header and must keep the raw-record fallback.
    checkpointRowsForHeader: (header) => (header?.id === LONE ? { title: { val: 'SERVICE-TITLE' } } : undefined),
  }
  const ctx = makeCtx({ ...makeGraph([{ id: LONE }]), storageDomain, sessionProjectionCache: projectionCache })

  const rows = await core.listSessions(ctx, HOME)
  const byId = new Map(rows.map((row) => [row.id, row]))
  assert.equal(byId.get(LONE).title, 'SERVICE-TITLE')
  assert.equal(byId.get(ORPHAN).title, `T:${ORPHAN}`)
})

test('listSessions uses persistence-reported sizes and walks only unknown rows', async () => {
  await buildHome({
    sessions: [{ id: LONE, bytes: 2048 }, { id: ORPHAN, bytes: 1024 }],
    workspaceState: { global: {}, tables: { workspaces: {} } },
  })
  const graph = makeGraph([{ id: LONE }])
  // The host reports the stored log size for the session it knows; the
  // disk-only row has no snapshot and is measured on disk.
  graph.sessionPersistence = { list: async () => [{ header: { id: LONE }, sizeBytes: 4096 }] }
  const ctx = makeCtx({ ...graph })

  const rows = await core.listSessions(ctx, HOME)
  const byId = new Map(rows.map((row) => [row.id, row]))
  assert.equal(byId.get(LONE).sizeBytes, 4096)
  assert.equal(byId.get(ORPHAN).sizeBytes, 1024)
})

test('an agent object without a status property is treated as running', async () => {
  await buildHome({
    sessions: [{ id: LONE }],
    workspaceState: { global: {}, tables: { workspaces: {} } },
  })
  // The declared Agent interface carries only `id`; an unknown status must
  // refuse the delete instead of assuming the session is idle.
  const ctx = makeCtx({ ...makeGraph([{ id: LONE }]), agents: { get: () => ({}) } })

  await assert.rejects(
    () => core.purgeTree(ctx, HOME, LONE),
    (error) => error?.status === 409,
  )
  assert.equal(await exists(sessionDir(LONE)), true)
})

test('repeated sweeps reuse cached file text for unchanged files', async () => {
  const tmp = join(HOME, 'tmp-cache')
  await mkdir(join(tmp, 'dsh-spill-UNMATCHED'), { recursive: true })
  const file = join(tmp, 'dsh-spill-UNMATCHED', 'out.txt')
  await writeFile(file, 'unrelated output that no session id mentions')
  // The second-resolution cache guard skips files written moments ago, so age
  // the fixture past it before asserting the cache hit.
  const past = new Date(Date.now() - 5000)
  await utimes(file, past, past)

  let reads = 0
  const io = {
    rm: async () => {},
    readFile: async (path) => {
      reads++
      return readFile(path, 'latin1')
    },
  }
  await core.sweepTempOutputs(LONE, { tmpRoot: tmp, io })
  assert.equal(reads, 1)
  await core.sweepTempOutputs(LONE, { tmpRoot: tmp, io })
  assert.equal(reads, 1, 'the unchanged file is served from the sweep cache')

  await rm(tmp, { recursive: true, force: true })
})

test('a legacy tombstone file moves to the state directory on first read', async () => {
  await buildHome({ sessions: [], workspaceState: { global: {}, tables: { workspaces: {} } } })
  const legacy = join(HOME, 'storages', 'dsh-session-purge', 'tombstones.json')
  await mkdir(dirname(legacy), { recursive: true })
  await writeFile(legacy, JSON.stringify({ version: 1, sessions: [{ id: LONE, deletedAt: 5 }] }))

  const { entries, file } = await core.readTombstones(HOME)

  assert.equal(entries.length, 1)
  assert.equal(entries[0].id, LONE)
  assert.equal(file, join(HOME, 'state', 'dsh-session-purge', 'tombstones.json'))
  assert.equal(await exists(file), true)
  assert.equal(await exists(legacy), false, 'the migrated legacy copy is retired')
})

// --- host redaction hardening: deterministic lock reclaim + bounded async logs ---

const LOCK_ONLY_A = 'session-77777777-7777-7777-7777-777777777777'
const LOCK_ONLY_B = 'session-88888888-8888-8888-8888-888888888888'
const LOCK_ONLY_C = 'session-99999999-9999-9999-9999-999999999999'
const LOCK_ONLY_D = 'session-aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
const LOCK_ONLY_E = 'session-bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'

async function clearRedactLockFiles(sessionId) {
  await rm(core.redactLockPath(HOME, sessionId), { force: true })
  await rm(core.redactReclaimDir(HOME, sessionId), { recursive: true, force: true })
}

const guardResidue = async (sessionId) => {
  try {
    return (await readdir(core.redactReclaimDir(HOME, sessionId))).filter((name) => name.endsWith('.guard'))
  } catch (error) {
    if (error?.code === 'ENOENT') return []
    throw error
  }
}

test('a live redaction lock is never reclaimed by age, while a dead-pid lock is reclaimed with no guard residue', async () => {
  const id = LOCK_ONLY_A
  await clearRedactLockFiles(id)
  const lockFile = core.redactLockPath(HOME, id)
  await mkdir(dirname(lockFile), { recursive: true })
  const oldLive = JSON.stringify({ pid: process.pid, acquiredAt: Date.now() - 48 * 60 * 60 * 1000, token: 'live-old-token' })
  await writeFile(lockFile, oldLive)
  await assert.rejects(() => core.acquireRedactLock(HOME, id), (error) => {
    assert.equal(error.status, 409)
    assert.match(error.messageEn, /already in progress/)
    return true
  })
  assert.equal(await readFile(lockFile, 'utf8'), oldLive, 'a live owner is never stolen because of age')
  assert.equal(await exists(core.redactReclaimDir(HOME, id)), false, 'no guard is created when the owner is alive')

  // Dead owner: stale immediately, even when acquiredAt/mtime are brand new.
  await writeFile(lockFile, JSON.stringify({ pid: 2147483647, acquiredAt: Date.now(), token: 'dead-fresh-token' }))
  const release = await core.acquireRedactLock(HOME, id)
  const mine = JSON.parse(await readFile(lockFile, 'utf8'))
  assert.equal(mine.pid, process.pid)
  assert.notEqual(mine.token, 'dead-fresh-token')
  assert.equal(await exists(core.redactReclaimDir(HOME, id)), false, 'the winner removed its guard and the empty guard dir')
  await release()
  assert.equal(await exists(lockFile), false)
  assert.equal(await exists(core.redactReclaimDir(HOME, id)), false)
})

test('a reclaimer that observed a stale lock never deletes the fresh lock another request installed', async () => {
  const id = LOCK_ONLY_B
  await clearRedactLockFiles(id)
  const lockFile = core.redactLockPath(HOME, id)
  await mkdir(dirname(lockFile), { recursive: true })
  await writeFile(lockFile, JSON.stringify({ pid: 2147483647, acquiredAt: Date.now(), token: 'observed-stale' }))

  const fsp = await import('node:fs/promises')
  let releaseBlocked
  const blocked = new Promise((resolve) => { releaseBlocked = resolve })
  let announceBlocked
  const reached = new Promise((resolve) => { announceBlocked = resolve })
  let gated = false
  const lateIo = {
    readFile: async (path, ...args) => {
      const raw = await fsp.readFile(path, ...args)
      if (path === lockFile && !gated) {
        gated = true
        announceBlocked()
        await blocked
      }
      return raw
    },
  }

  // The late caller reads the stale lock and pauses BEFORE deciding/acting.
  const late = core.acquireRedactLock(HOME, id, { io: lateIo })
  await reached
  // A competing request now wins the reclaim and installs a fresh lock.
  const releaseWinner = await core.acquireRedactLock(HOME, id)
  const freshText = await readFile(lockFile, 'utf8')
  assert.equal(JSON.parse(freshText).pid, process.pid)
  assert.notEqual(JSON.parse(freshText).token, 'observed-stale')

  // Resume the late caller: it must re-check under its guard, never rm blindly.
  releaseBlocked()
  await assert.rejects(late, (error) => {
    assert.equal(error.status, 409)
    assert.match(error.messageEn, /already in progress|being reclaimed/)
    return true
  })
  assert.equal(await readFile(lockFile, 'utf8'), freshText, 'the fresh lock is still the winner\'s exact lock')
  assert.deepEqual(await guardResidue(id), [], 'the late caller left no guard behind')
  await releaseWinner()
  assert.equal(await exists(lockFile), false)
})

test('concurrent stale-lock reclaimers yield exactly one winner and leave no guard residue', async () => {
  const id = LOCK_ONLY_C
  await clearRedactLockFiles(id)
  const lockFile = core.redactLockPath(HOME, id)
  await mkdir(dirname(lockFile), { recursive: true })
  await writeFile(lockFile, JSON.stringify({ pid: 2147483647, acquiredAt: Date.now(), token: 'stale-race-token' }))

  const fsp = await import('node:fs/promises')
  let arrived = 0
  let releaseBoth
  const bothRead = new Promise((resolve) => { releaseBoth = resolve })
  const makeIo = () => {
    let gated = false
    return {
      readFile: async (path, ...args) => {
        const raw = await fsp.readFile(path, ...args)
        if (path === lockFile && !gated) {
          gated = true
          arrived++
          if (arrived === 2) releaseBoth()
          await bothRead
        }
        return raw
      },
    }
  }

  const [a, b] = await Promise.allSettled([
    core.acquireRedactLock(HOME, id, { io: makeIo() }),
    core.acquireRedactLock(HOME, id, { io: makeIo() }),
  ])
  const fulfilled = [a, b].filter((result) => result.status === 'fulfilled')
  const rejected = [a, b].filter((result) => result.status === 'rejected')
  assert.equal(fulfilled.length, 1, 'exactly one reclaimer may win')
  assert.equal(rejected.length, 1)
  assert.equal(rejected[0].reason?.status, 409)
  assert.match(rejected[0].reason?.messageEn, /being reclaimed by another request|already in progress/)
  const held = JSON.parse(await readFile(lockFile, 'utf8'))
  assert.equal(held.pid, process.pid)
  assert.notEqual(held.token, 'stale-race-token')
  assert.deepEqual(await guardResidue(id), [], 'the winner cleaned every guard for the stale token')
  await fulfilled[0].value()
  assert.equal(await exists(lockFile), false)
  assert.deepEqual(await guardResidue(id), [])
})

test('dead reclaim guards are superseded; live guards block retryably; corrupt guards fail clearly', async () => {
  const id = LOCK_ONLY_D
  await clearRedactLockFiles(id)
  const lockFile = core.redactLockPath(HOME, id)
  const guardDir = core.redactReclaimDir(HOME, id)
  const seed = async (token) => {
    await mkdir(dirname(lockFile), { recursive: true })
    await writeFile(lockFile, JSON.stringify({ pid: 2147483647, acquiredAt: Date.now(), token }))
  }
  const keyFor = async () => core.redactReclaimKey(await readFile(lockFile, 'utf8'))

  // Crash residue: epoch 1's owner pid is dead, so epoch 2 may take over.
  await seed('stale-with-dead-guard')
  let key = await keyFor()
  await mkdir(guardDir, { recursive: true })
  await writeFile(join(guardDir, `${key}.1.guard`), JSON.stringify({ pid: 2147483647, epoch: 1, guardToken: 'crashed' }))
  let release = await core.acquireRedactLock(HOME, id)
  assert.equal(JSON.parse(await readFile(lockFile, 'utf8')).pid, process.pid)
  assert.deepEqual(await guardResidue(id), [])
  await release()
  await clearRedactLockFiles(id)

  // Live guard owner: retryable 409, stale lock and live guard untouched.
  await seed('stale-with-live-guard')
  key = await keyFor()
  await mkdir(guardDir, { recursive: true })
  const liveGuard = join(guardDir, `${key}.1.guard`)
  await writeFile(liveGuard, JSON.stringify({ pid: process.pid, epoch: 1, guardToken: 'holder' }))
  const heldByStale = await readFile(lockFile, 'utf8')
  await assert.rejects(() => core.acquireRedactLock(HOME, id), (error) => {
    assert.equal(error.status, 409)
    assert.match(error.message, /另一个请求回收/)
    assert.match(error.messageEn, /being reclaimed by another request/)
    return true
  })
  assert.equal(await readFile(lockFile, 'utf8'), heldByStale, 'a live guard prevents removing the stale lock')
  assert.equal(await exists(liveGuard), true, 'a live guard is never deleted by a contender')
  await rm(liveGuard, { force: true })
  await clearRedactLockFiles(id)

  // Corrupt guard record: clear 503 bilingual error; retry works after cleanup.
  await seed('stale-with-corrupt-guard')
  key = await keyFor()
  await mkdir(guardDir, { recursive: true })
  const corruptGuard = join(guardDir, `${key}.1.guard`)
  await writeFile(corruptGuard, '{not json')
  const heldByCorrupt = await readFile(lockFile, 'utf8')
  await assert.rejects(() => core.acquireRedactLock(HOME, id), (error) => {
    assert.equal(error.status, 503)
    assert.match(error.message, /保护记录损坏/)
    assert.match(error.messageEn, /guard record is corrupt/)
    assert.match(error.messageEn, /retry later/)
    return true
  })
  assert.equal(await readFile(lockFile, 'utf8'), heldByCorrupt, 'the stale lock is kept for a safe retry')
  await rm(corruptGuard, { force: true })
  release = await core.acquireRedactLock(HOME, id)
  await release()
  assert.equal(await exists(lockFile), false)
  await clearRedactLockFiles(id)
})

test('damaged redact locks are left alone while fresh and reclaimed through a raw-hash guard once old', async () => {
  const id = LOCK_ONLY_E
  await clearRedactLockFiles(id)
  const lockFile = core.redactLockPath(HOME, id)
  await mkdir(dirname(lockFile), { recursive: true })
  await writeFile(lockFile, '{not json')
  await assert.rejects(() => core.acquireRedactLock(HOME, id), (error) => {
    assert.equal(error.status, 409)
    assert.match(error.messageEn, /already in progress/)
    return true
  })
  assert.equal(await readFile(lockFile, 'utf8'), '{not json', 'a freshly created unparseable lock is left to its writer')
  assert.deepEqual(await guardResidue(id), [])

  // Age the damaged lock past the fresh window: it is reclaimable (guarded).
  const old = new Date(Date.now() - 60 * 1000)
  await utimes(lockFile, old, old)
  let release = await core.acquireRedactLock(HOME, id)
  assert.equal(JSON.parse(await readFile(lockFile, 'utf8')).pid, process.pid)
  assert.deepEqual(await guardResidue(id), [])
  await release()
  assert.equal(await exists(lockFile), false)

  // A lock with no usable pid is treated the same way (fresh: busy; aged: reclaimable).
  await writeFile(lockFile, JSON.stringify({ acquiredAt: Date.now(), token: 'pid-less' }))
  await assert.rejects(() => core.acquireRedactLock(HOME, id), (error) => error.status === 409)
  await utimes(lockFile, old, old)
  release = await core.acquireRedactLock(HOME, id)
  await release()
  await clearRedactLockFiles(id)
})

test('lock release remains token-checked and never removes a newer owner', async () => {
  const id = 'session-cccccccc-cccc-cccc-cccc-cccccccccccc'
  await clearRedactLockFiles(id)
  const lockFile = core.redactLockPath(HOME, id)
  const release = await core.acquireRedactLock(HOME, id)
  const newer = JSON.stringify({ pid: process.pid, acquiredAt: Date.now(), token: 'newer-owner' })
  await writeFile(lockFile, newer)
  await release()
  assert.equal(await readFile(lockFile, 'utf8'), newer, 'the old release closure must not delete a newer token')
  await clearRedactLockFiles(id)
})

test('redaction rejects an oversized log from stat alone with a bilingual error and leaves it untouched', async (t) => {
  const zlib = await import('node:zlib')
  if (typeof zlib.zstdCompressSync !== 'function' || typeof zlib.zstdDecompressSync !== 'function') {
    t.skip('runtime has no zstd support')
    return
  }
  const secret = 's3cret-value-EXAMPLE'
  const dir = sessionDir(LONE)
  await rm(dir, { recursive: true, force: true })
  await mkdir(dir, { recursive: true })
  const logFile = join(dir, 'session.v4.jsonl.zstd')
  const original = Buffer.concat([
    zlib.zstdCompressSync(Buffer.from(`${JSON.stringify({ n: 1, t: `key ${secret} end` })}\n`)),
    zlib.zstdCompressSync(Buffer.from(`${JSON.stringify({ n: 2, t: 'tail' })}\n`)),
  ])
  await writeFile(logFile, original)

  const fsp = await import('node:fs/promises')
  let reads = 0
  const io = {
    readFile: (path, ...args) => { reads++; return fsp.readFile(path, ...args) },
    writeFile: fsp.writeFile,
    rename: fsp.rename,
    rm: fsp.rm,
  }
  const limit = original.length - 1
  await assert.rejects(
    () => core.redactLogFile(logFile, { secrets: [secret], prefixes: [] }, io, { limits: { maxLogBytes: limit } }),
    (error) => {
      assert.equal(error.status, 413)
      assert.match(error.message, /超过脱敏大小上限/)
      assert.match(error.message, new RegExp(String(limit)))
      assert.match(error.messageEn, /exceeds the redaction size limit/)
      assert.match(error.messageEn, /untouched/)
      assert.doesNotMatch(error.messageEn, /[\u4e00-\u9fff]/)
      return true
    },
  )
  assert.equal(reads, 0, 'an over-limit original is rejected before any readFile')
  assert.deepEqual(await readFile(logFile), original, 'the original bytes are untouched')
  assert.deepEqual((await readdir(dir)).filter((name) => name.includes('dsh-session-purge')), [])
})

test('decompressed output limits reject a zstd bomb per frame or in total with bilingual errors and no writes', async (t) => {
  const zlib = await import('node:zlib')
  if (typeof zlib.zstdCompressSync !== 'function' || typeof zlib.zstdDecompressSync !== 'function') {
    t.skip('runtime has no zstd support')
    return
  }
  const secret = 's3cret-value-EXAMPLE'
  const dir = sessionDir(LONE)
  await rm(dir, { recursive: true, force: true })
  await mkdir(dir, { recursive: true })
  const logFile = join(dir, 'session.v4.jsonl.zstd')
  const bigLine = `${JSON.stringify({ n: 1, t: `${'x'.repeat(400)} ${secret} end` })}\n`
  const original = Buffer.concat([
    zlib.zstdCompressSync(Buffer.from(bigLine)),
    zlib.zstdCompressSync(Buffer.from(bigLine)),
    zlib.zstdCompressSync(Buffer.from(bigLine)),
  ])
  await writeFile(logFile, original)
  const fsp = await import('node:fs/promises')
  const writes = []
  const io = {
    readFile: (path, ...args) => fsp.readFile(path, ...args),
    writeFile: (path, data, options) => { writes.push(path); return fsp.writeFile(path, data, options) },
    rename: (from, to) => fsp.rename(from, to),
    rm: (path, options) => fsp.rm(path, options),
  }
  const untouched = async () => {
    assert.deepEqual(await readFile(logFile), original, 'the original log stays byte-identical')
    assert.deepEqual(writes, [], 'no backup or staging file was written')
    assert.deepEqual((await readdir(dir)).filter((name) => name.includes('dsh-session-purge')), [])
  }

  // Per-frame cap: the very first frame exceeds it.
  await assert.rejects(
    () => core.redactLogFile(logFile, { secrets: [secret], prefixes: [] }, io, { limits: { maxFrameBytes: 100 } }),
    (error) => {
      assert.equal(error.status, 413)
      assert.match(error.message, /单个 zstd 帧解压输出超过脱敏上限/)
      assert.match(error.messageEn, /per-frame output limit/)
      assert.doesNotMatch(error.messageEn, /[\u4e00-\u9fff]/)
      return true
    },
  )
  await untouched()

  // Total cap: every frame is under the per-frame cap, but their sum is not.
  await assert.rejects(
    () => core.redactLogFile(logFile, { secrets: [secret], prefixes: [] }, io, { limits: { maxFrameBytes: 10000, maxOutputBytes: 600 } }),
    (error) => {
      assert.equal(error.status, 413)
      assert.match(error.message, /日志解压输出超过脱敏上限/)
      assert.match(error.messageEn, /decompressed log exceeds the redaction output limit/)
      return true
    },
  )
  await untouched()
})

test('redaction refuses text growth beyond the output cap and a resulting log beyond the per-log cap', async (t) => {
  const zlib = await import('node:zlib')
  if (typeof zlib.zstdCompressSync !== 'function' || typeof zlib.zstdDecompressSync !== 'function') {
    t.skip('runtime has no zstd support')
    return
  }
  const dir = sessionDir(LONE)
  await rm(dir, { recursive: true, force: true })
  await mkdir(dir, { recursive: true })
  const logFile = join(dir, 'session.v4.jsonl.zstd')
  const line = `${'abcd1234x '.repeat(30)}\n` // 330 bytes before -> 570 bytes after redaction
  const frames = [zlib.zstdCompressSync(Buffer.from(line)), zlib.zstdCompressSync(Buffer.from(line))]
  const original = Buffer.concat(frames)
  await writeFile(logFile, original)
  const fsp = await import('node:fs/promises')

  // Before-total = 660 <= 800, after-total = 1140 > 800: the rewritten TEXT
  // limit must reject even though the original decompression fit.
  await assert.rejects(
    () => core.redactLogFile(logFile, { secrets: [], prefixes: ['abcd1234'] }, undefined, { limits: { maxOutputBytes: 800, maxFrameBytes: 1000 } }),
    (error) => {
      assert.equal(error.status, 413)
      assert.match(error.message, /脱敏后的解压文本超过输出上限/)
      assert.match(error.messageEn, /redacted text exceeds the redaction output limit/)
      return true
    },
  )
  assert.deepEqual(await readFile(logFile), original)
  assert.deepEqual((await readdir(dir)).filter((name) => name.includes('dsh-session-purge')), [])

  // Resulting compressed log limit: measure the honest redacted size with a
  // probe copy first, then set the per-log cap one byte below it (still above
  // the original).
  const probe = join(dir, 'probe.zstd')
  await writeFile(probe, original)
  const probeEntry = await core.redactLogFile(probe, { secrets: [], prefixes: ['abcd1234'] })
  assert.equal(probeEntry.changed, true)
  const expectedAfter = probeEntry.bytesAfter
  await rm(probe, { force: true })
  assert.ok(expectedAfter > original.length + 1, `fixture precondition: redacted (${expectedAfter}) should exceed original (${original.length})`)
  const writes = []
  const io = {
    readFile: (path, ...args) => fsp.readFile(path, ...args),
    writeFile: (path, data, options) => { writes.push(path); return fsp.writeFile(path, data, options) },
    rename: (from, to) => fsp.rename(from, to),
    rm: (path, options) => fsp.rm(path, options),
  }
  const limit = expectedAfter - 1
  await assert.rejects(
    // writeChunkBytes: 1 flushes the first frame to staging, so the second
    // frame's cap failure exercises cleanup of BOTH backup and staging.
    () => core.redactLogFile(logFile, { secrets: [], prefixes: ['abcd1234'] }, io, { limits: { maxLogBytes: limit, writeChunkBytes: 1 } }),
    (error) => {
      assert.equal(error.status, 413)
      assert.match(error.message, /脱敏后的日志超过单日志大小上限/)
      assert.match(error.messageEn, /per-log size limit/)
      assert.match(error.messageEn, /untouched/)
      return true
    },
  )
  assert.deepEqual(await readFile(logFile), original, 'a too-large rewritten log never replaces the original')
  assert.ok(writes.some((path) => path.endsWith('.bak')), 'the rollback backup was written before staging')
  assert.ok(writes.some((path) => path.endsWith('.tmp')), 'staging was attempted')
  assert.deepEqual((await readdir(dir)).filter((name) => name.includes('dsh-session-purge')), [], 'backup and staging were cleaned up')
})

test('redaction rejects a log with more zstd frames than the per-log frame limit', async (t) => {
  const zlib = await import('node:zlib')
  if (typeof zlib.zstdCompressSync !== 'function' || typeof zlib.zstdDecompressSync !== 'function') {
    t.skip('runtime has no zstd support')
    return
  }
  const secret = 's3cret-value-EXAMPLE'
  const dir = sessionDir(LONE)
  await rm(dir, { recursive: true, force: true })
  await mkdir(dir, { recursive: true })
  const logFile = join(dir, 'session.v4.jsonl.zstd')
  const original = Buffer.concat(Array.from({ length: 4 }, (_, i) =>
    zlib.zstdCompressSync(Buffer.from(`${JSON.stringify({ n: i, t: `frame ${secret} end` })}\n`, 'utf8'))))
  await writeFile(logFile, original)
  assert.equal(core.REDACT_MAX_FRAMES > 0, true)
  await assert.rejects(
    () => core.redactLogFile(logFile, { secrets: [secret], prefixes: [] }, undefined, { limits: { maxFrames: 2 } }),
    (error) => {
      assert.equal(error.status, 413)
      assert.match(error.message, /zstd 帧数超过脱敏上限/)
      assert.match(error.messageEn, /too many zstd frames for redaction/)
      assert.match(error.messageEn, /untouched/)
      assert.doesNotMatch(error.messageEn, /[\u4e00-\u9fff]/)
      return true
    },
  )
  assert.deepEqual(await readFile(logFile), original)
  assert.deepEqual((await readdir(dir)).filter((name) => name.includes('dsh-session-purge')), [])
})

test('redaction uses only injected async zstd, appends bounded staging chunks and yields to the event loop', async (t) => {
  const zlib = await import('node:zlib')
  if (typeof zlib.zstdCompressSync !== 'function' || typeof zlib.zstdDecompressSync !== 'function') {
    t.skip('runtime has no zstd support')
    return
  }
  const secret = 's3cret-value-EXAMPLE'
  const dir = sessionDir(LONE)
  await rm(dir, { recursive: true, force: true })
  await mkdir(dir, { recursive: true })
  const lines = [
    JSON.stringify({ n: 1, t: `中文 multibyte ${secret} 🚀` }),
    JSON.stringify({ n: 2, t: `prefix abcd1234XyZ9 tail 你好` }),
    JSON.stringify({ n: 3, t: `another ${secret} 世界` }),
    JSON.stringify({ n: 4, t: 'plain 数据' }),
  ]
  const frames = lines.map((line) => zlib.zstdCompressSync(Buffer.from(`${line}\n`, 'utf8')))
  const original = Buffer.concat(frames)
  const logFile = join(dir, 'session.v4.jsonl.zstd')
  await writeFile(logFile, original)

  const calls = { decompress: 0, compress: 0 }
  const zstd = {
    decompress: async (buffer, options) => {
      calls.decompress++
      await new Promise((resolve) => setTimeout(resolve, 1))
      return new Promise((resolve, reject) => zlib.zstdDecompress(buffer, options ?? {}, (error, out) => (error ? reject(error) : resolve(out))))
    },
    compress: async (buffer) => {
      calls.compress++
      await new Promise((resolve) => setTimeout(resolve, 1))
      return new Promise((resolve, reject) => zlib.zstdCompress(buffer, (error, out) => (error ? reject(error) : resolve(out))))
    },
  }
  const fsp = await import('node:fs/promises')
  const writes = []
  const io = {
    readFile: (path, ...args) => fsp.readFile(path, ...args),
    writeFile: async (path, data, options) => {
      writes.push({ path, length: data.length, flag: options?.flag })
      return fsp.writeFile(path, data, options)
    },
    rename: (from, to) => fsp.rename(from, to),
    rm: (path, options) => fsp.rm(path, options),
  }

  let ticks = 0
  const timer = setInterval(() => { ticks++ }, 1)
  let entry
  try {
    entry = await core.redactLogFile(logFile, { secrets: [secret], prefixes: ['abcd1234'] }, io, {
      limits: { writeChunkBytes: 64 },
      zstd,
    })
  } finally {
    clearInterval(timer)
  }
  assert.equal(entry.changed, true)
  assert.equal(entry.frames, frames.length)
  assert.equal(calls.compress, frames.length, 'every frame was recompressed once through the injected ASYNC compressor')
  assert.ok(calls.decompress >= frames.length * 3, 'frame detection, scan, rewrite and read-back all used the injected ASYNC decompressor')
  assert.ok(ticks > 0, 'timers kept firing while frames were processed asynchronously')

  const backupWrites = writes.filter((item) => item.path.endsWith('.bak'))
  assert.equal(backupWrites.length, 1)
  assert.equal(backupWrites[0].length, original.length)
  assert.equal(writes[0].path, backupWrites[0].path, 'the backup is written before staging')
  const stagingWrites = writes.filter((item) => item.path.includes('.dsh-session-purge.tmp'))
  assert.ok(stagingWrites.length > 1, 'multiple frames are appended as chunks rather than one whole-log buffer')
  assert.equal(stagingWrites[0].flag, 'wx')
  assert.ok(stagingWrites.slice(1).every((item) => item.flag === 'a'), 'later chunks are appended')
  assert.ok(stagingWrites.every((item) => item.length < entry.bytesAfter), 'no staging chunk holds the whole rewritten log')
  assert.equal(stagingWrites.reduce((sum, item) => sum + item.length, 0), entry.bytesAfter)

  const read = await readFile(logFile)
  assert.equal(entry.bytesBefore, original.length)
  assert.equal(entry.bytesAfter, read.length)
  const starts = core.zstdFrameStarts(read, zlib.zstdDecompressSync)
  assert.equal(starts.length, frames.length)
  const text = Buffer.concat(starts.map((at, index) => zlib.zstdDecompressSync(read.subarray(at, index + 1 < starts.length ? starts[index + 1] : read.length)))).toString('utf8')
  assert.equal(text.includes(secret), false)
  assert.equal(text.includes('abcd1234XyZ9'), false)
  assert.equal(text.includes('[REDACTED:s3cr…len20]'), true)
  assert.equal(text.includes('abcd1234[REDACTED]'), true)
  assert.equal(text.includes('中文 multibyte'), true)
  assert.equal(text.includes('🚀'), true)
  for (const line of text.split('\n')) if (line.trim()) assert.doesNotThrow(() => JSON.parse(line))
  assert.equal(await exists(`${logFile}.dsh-session-purge.bak`), false)
})

test('multi-frame logs with multibyte text and a JSON line split across frames round-trip byte-faithfully', async (t) => {
  const zlib = await import('node:zlib')
  if (typeof zlib.zstdCompressSync !== 'function' || typeof zlib.zstdDecompressSync !== 'function') {
    t.skip('runtime has no zstd support')
    return
  }
  const secret = 's3cret-value-EXAMPLE'
  const dir = sessionDir(LONE)
  await rm(dir, { recursive: true, force: true })
  await mkdir(dir, { recursive: true })
  const line1 = JSON.stringify({ n: 1, t: `中文密钥 ${secret} 结束 🚀` })
  const line2 = JSON.stringify({ n: 2, t: '前缀 abcd1234XyZ9 后面 🌟' })
  const line3 = JSON.stringify({ n: 3, t: `safe 你好世界 ${secret} ok` })
  const cut = line2.indexOf('abcd1234')
  const pieces = [
    `${line1}\n`,
    line2.slice(0, cut), // line 2 is split across frames at a valid UTF-8 code-unit boundary
    `${line2.slice(cut)}\n`,
    `${line3}\n`,
  ]
  const frames = pieces.map((piece) => zlib.zstdCompressSync(Buffer.from(piece, 'utf8')))
  const original = Buffer.concat(frames)
  const logFile = join(dir, 'session.v4.jsonl.zstd')
  await writeFile(logFile, original)

  const entry = await core.redactLogFile(logFile, { secrets: [secret], prefixes: ['abcd1234'] })
  assert.equal(entry.changed, true)
  assert.equal(entry.frames, frames.length)
  assert.equal(entry.bytesBefore, original.length)
  assert.equal(entry.bytesAfter, (await stat(logFile)).size)
  assert.equal(entry.replacements['[REDACTED:s3cr…len20]'], 2)
  assert.equal(entry.replacements['abcd1234[REDACTED]'], 1)

  const read = await readFile(logFile)
  const starts = core.zstdFrameStarts(read, zlib.zstdDecompressSync)
  assert.equal(starts.length, frames.length, 'frame count and order are preserved')
  const text = Buffer.concat(starts.map((at, index) => zlib.zstdDecompressSync(read.subarray(at, index + 1 < starts.length ? starts[index + 1] : read.length)))).toString('utf8')
  const mask = '[REDACTED:s3cr…len20]'
  assert.equal(
    text,
    `${line1.split(secret).join(mask)}\n${line2.replace('abcd1234XyZ9', 'abcd1234[REDACTED]')}\n${line3.split(secret).join(mask)}\n`,
  )
  assert.equal(text.split('\n').length, `${line1}\n${line2}\n${line3}\n`.split('\n').length)
  for (const line of text.split('\n')) if (line.trim()) assert.doesNotThrow(() => JSON.parse(line))
  assert.equal(text.includes(secret), false)
  assert.equal(await exists(`${logFile}.dsh-session-purge.bak`), false)
  assert.deepEqual((await readdir(dir)).filter((name) => name.includes('dsh-session-purge')), [])
})

test('a post-rename read-back mismatch on a multibyte multi-frame log restores the exact original', async (t) => {
  const zlib = await import('node:zlib')
  if (typeof zlib.zstdCompressSync !== 'function' || typeof zlib.zstdDecompressSync !== 'function') {
    t.skip('runtime has no zstd support')
    return
  }
  const secret = 's3cret-value-EXAMPLE'
  const dir = sessionDir(LONE)
  await rm(dir, { recursive: true, force: true })
  await mkdir(dir, { recursive: true })
  const logFile = join(dir, 'session.v4.jsonl.zstd')
  const original = Buffer.concat([
    zlib.zstdCompressSync(Buffer.from(`${JSON.stringify({ n: 1, t: `中文 ${secret} 🚀` })}\n`, 'utf8')),
    zlib.zstdCompressSync(Buffer.from(`${JSON.stringify({ n: 2, t: '系统 abcd1234XyZ9 tail' })}\n`, 'utf8')),
    zlib.zstdCompressSync(Buffer.from(`${JSON.stringify({ n: 3, t: '多字节 你好 🌟' })}\n`, 'utf8')),
  ])
  await writeFile(logFile, original)
  const backup = `${logFile}.dsh-session-purge.bak`
  const fsp = await import('node:fs/promises')
  let liveReads = 0
  const io = {
    readFile: async (path, ...args) => {
      if (path === logFile && ++liveReads === 2) return Buffer.from('corrupted after rename')
      return fsp.readFile(path, ...args)
    },
    writeFile: fsp.writeFile,
    rename: fsp.rename,
    rm: fsp.rm,
  }
  await assert.rejects(
    () => core.redactLogFile(logFile, { secrets: [secret], prefixes: ['abcd1234'] }, io),
    (error) => {
      assert.match(error.message, /写回校验失败/)
      assert.match(error.message, /已回滚原文件/)
      assert.match(error.messageEn, /Write-back verification failed/)
      assert.match(error.messageEn, /original file restored/)
      return true
    },
  )
  assert.equal(liveReads, 2)
  assert.deepEqual(await readFile(logFile), original, 'the backup must restore the exact original bytes')
  assert.equal(await exists(backup), false)
  assert.deepEqual((await readdir(dir)).filter((name) => name.includes('dsh-session-purge')), [])
})

test('a secret split across two frames is still detected globally when another frame is rewritten', async (t) => {
  const zlib = await import('node:zlib')
  if (typeof zlib.zstdCompressSync !== 'function' || typeof zlib.zstdDecompressSync !== 'function') {
    t.skip('runtime has no zstd support')
    return
  }
  const dir = sessionDir(LONE)
  await rm(dir, { recursive: true, force: true })
  await mkdir(dir, { recursive: true })
  const logFile = join(dir, 'session.v4.jsonl.zstd')
  const splitSecret = 'abcdefghij'
  const otherSecret = 'other-secret-123'
  const frames = [
    `${JSON.stringify({ n: 1, t: `rewrite ${otherSecret} end` })}\n`,
    '{"n":2,"t":"abcde', // no newline: the same JSON line continues in the next frame
    'fghij"}\n',
  ].map((piece) => zlib.zstdCompressSync(Buffer.from(piece, 'utf8')))
  const original = Buffer.concat(frames)
  await writeFile(logFile, original)
  await assert.rejects(
    () => core.redactLogFile(logFile, { secrets: [splitSecret, otherSecret], prefixes: [] }),
    (error) => {
      assert.match(error.message, /脱敏后仍检测到敏感值/)
      assert.match(error.messageEn, /A sensitive value is still present after redaction/)
      return true
    },
  )
  assert.deepEqual(await readFile(logFile), original, 'the aborted redaction must leave the original bytes untouched')
  assert.deepEqual((await readdir(dir)).filter((name) => name.includes('dsh-session-purge')), [])
})

test('a per-file size-limit failure is bilingual and isolated while healthy logs of the session are still redacted', async (t) => {
  const zlib = await import('node:zlib')
  if (typeof zlib.zstdCompressSync !== 'function' || typeof zlib.zstdDecompressSync !== 'function') {
    t.skip('runtime has no zstd support')
    return
  }
  await buildHome({
    sessions: [{ id: LONE }],
    workspaceState: { global: { archivedSessionIds: [], pinnedSessionIds: [] }, tables: { workspaces: {} } },
  })
  const secret = 'good-secret-123'
  const dir = sessionDir(LONE)
  // buildHome seeds a placeholder session.v4.jsonl.zstd; only the two
  // fixtures below should participate in this report.
  await rm(join(dir, 'session.v4.jsonl.zstd'), { force: true })
  const healthyFile = join(dir, 'healthy.zstd')
  const oversizedFile = join(dir, 'oversized.zstd')
  const healthy = zlib.zstdCompressSync(Buffer.from(`${JSON.stringify({ n: 1, t: `token ${secret} end` })}\n`, 'utf8'))
  const oversized = Buffer.concat(Array.from({ length: 40 }, (_, i) =>
    zlib.zstdCompressSync(Buffer.from(`${JSON.stringify({ n: i, t: `token ${secret} end ${i}` })}\n`, 'utf8'))))
  await writeFile(healthyFile, healthy)
  await writeFile(oversizedFile, oversized)
  const limit = healthy.length + 16
  assert.ok(oversized.length > limit, `fixture precondition: oversized (${oversized.length}) > limit (${limit}) >= healthy (${healthy.length})`)

  const ctx = makeCtx({ ...makeGraph([{ id: LONE, origin: 'human' }]) })
  const report = await core.redactSession(ctx, HOME, LONE, { secrets: [secret] }, { limits: { maxLogBytes: limit } })
  assert.equal(report.failures, 1)
  assert.equal(report.changedFiles, 1)
  assert.equal(report.totalReplacements, 1)
  const failed = report.files.find((item) => item.file === oversizedFile)
  assert.ok(failed)
  assert.equal(failed.changed, false)
  assert.match(failed.error, /超过脱敏大小上限/)
  assert.match(failed.errorEn, /exceeds the redaction size limit/)
  assert.match(failed.errorEn, /untouched/)
  assert.doesNotMatch(failed.errorEn, /[\u4e00-\u9fff]/)
  assert.deepEqual(await readFile(oversizedFile), oversized, 'the oversized log is untouched')
  const done = report.files.find((item) => item.file === healthyFile)
  assert.equal(done.changed, true)
  assert.equal(done.frames, 1)
  const read = await readFile(healthyFile)
  assert.equal(read.includes(Buffer.from(secret)), false)
  const starts = core.zstdFrameStarts(read, zlib.zstdDecompressSync)
  assert.equal(starts.length, 1)
  assert.equal(zlib.zstdDecompressSync(read.subarray(starts[0])).toString('utf8').includes('[REDACTED:good…len15]'), true)
  assert.deepEqual((await readdir(dir)).filter((name) => name.includes('dsh-session-purge')), [], 'no backup or staging left for either file')
  await rm(dir, { recursive: true, force: true })
})
