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

/** fs/promises io seam that records every writeFile call (data copied). */
async function recordingIo() {
  const fsp = await import('node:fs/promises')
  const writes = []
  return {
    writes,
    io: {
      readFile: (path, ...args) => fsp.readFile(path, ...args),
      writeFile: (path, data, options) => {
        writes.push({ path, data: Buffer.from(data), length: data.length, flag: options?.flag, mode: options?.mode })
        return fsp.writeFile(path, data, options)
      },
      rename: (from, to) => fsp.rename(from, to),
      rm: (path, options) => fsp.rm(path, options),
    },
  }
}

// --- 0.5.47 review regressions: cross-frame-only secret, bounded JSONL lines,
// --- hard staging write chunks, exact output cap followed by empty frames ---

test('the per-line byte cap default is exported for tests and is well below the whole-log output cap', () => {
  assert.equal(core.REDACT_MAX_LINE_BYTES, 8 * 1024 * 1024)
  assert.ok(core.REDACT_MAX_LINE_BYTES > 0)
  assert.ok(core.REDACT_MAX_LINE_BYTES < core.REDACT_MAX_OUTPUT_BYTES)
  assert.ok(core.REDACT_MAX_LINE_BYTES <= core.REDACT_MAX_FRAME_BYTES)
})

test('a cross-frame-only secret with no per-frame replacement is refused with the bilingual 500 error and leaves the log untouched', async (t) => {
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
  // The ONLY occurrence of the secret straddles two frames: the per-frame
  // regex sees no complete secret in either frame, while the global watcher
  // sees the split value across the boundary.
  const frames = [
    '{"n":1,"t":"abcde',
    'fghij"}\n',
  ].map((piece) => zlib.zstdCompressSync(Buffer.from(piece, 'utf8')))
  const original = Buffer.concat(frames)
  await writeFile(logFile, original)
  const { io, writes } = await recordingIo()
  await assert.rejects(
    () => core.redactLogFile(logFile, { secrets: [splitSecret], prefixes: [] }, io),
    (error) => {
      assert.equal(error.status, 500)
      assert.match(error.message, /脱敏后仍检测到敏感值，已放弃/)
      assert.match(error.messageEn, /A sensitive value is still present after redaction; abandoned/)
      assert.doesNotMatch(error.messageEn, /[\u4e00-\u9fff]/)
      assert.ok(error.message.includes(logFile))
      return true
    },
  )
  assert.deepEqual(writes, [], 'no backup or staging write was attempted')
  assert.deepEqual(await readFile(logFile), original, 'the original bytes (including the secret) stay untouched')
  assert.deepEqual((await readdir(dir)).filter((name) => name.includes('dsh-session-purge')), [], 'no backup/staging residue')
})

test('a normal log with no matching secret still returns an unchanged entry without any write', async (t) => {
  const zlib = await import('node:zlib')
  if (typeof zlib.zstdCompressSync !== 'function' || typeof zlib.zstdDecompressSync !== 'function') {
    t.skip('runtime has no zstd support')
    return
  }
  const dir = sessionDir(LONE)
  await rm(dir, { recursive: true, force: true })
  await mkdir(dir, { recursive: true })
  const logFile = join(dir, 'session.v4.jsonl.zstd')
  const frames = [
    `${JSON.stringify({ n: 1, t: 'plain text' })}\n`,
    `${JSON.stringify({ n: 2, t: 'nothing sensitive here' })}\n`,
  ].map((piece) => zlib.zstdCompressSync(Buffer.from(piece, 'utf8')))
  const original = Buffer.concat(frames)
  await writeFile(logFile, original)
  const { io, writes } = await recordingIo()
  const entry = await core.redactLogFile(logFile, { secrets: ['never-present-secret'], prefixes: [] }, io)
  assert.equal(entry.changed, false)
  assert.deepEqual(entry.replacements, {})
  assert.equal(entry.frames, 2)
  assert.equal(entry.bytesBefore, original.length)
  assert.equal(entry.bytesAfter, original.length)
  assert.equal(entry.backupResidual, undefined)
  assert.deepEqual(writes, [], 'an unchanged log writes no backup or staging file')
  assert.deepEqual(await readFile(logFile), original)
  assert.deepEqual((await readdir(dir)).filter((name) => name.includes('dsh-session-purge')), [])
})

test('a cross-frame JSON line over the per-line byte cap is refused with a bilingual 413 before it is joined or parsed', async (t) => {
  const zlib = await import('node:zlib')
  if (typeof zlib.zstdCompressSync !== 'function' || typeof zlib.zstdDecompressSync !== 'function') {
    t.skip('runtime has no zstd support')
    return
  }
  const dir = sessionDir(LONE)
  await rm(dir, { recursive: true, force: true })
  await mkdir(dir, { recursive: true })
  const logFile = join(dir, 'session.v4.jsonl.zstd')
  const secret = 'line-cap-secret-0123456789'
  const marker = 'line-cap-marker-xyz'
  const limit = 256
  const line = `${JSON.stringify({ n: 1, t: `${marker} ${secret} ${'x'.repeat(400)}` })}\n`
  assert.ok(Buffer.byteLength(line, 'utf8') > limit, 'fixture precondition: the single line exceeds the injected cap')
  const step = Math.ceil(line.length / 4)
  const pieces = Array.from({ length: 4 }, (_, i) => line.slice(i * step, (i + 1) * step)).filter((piece) => piece.length > 0)
  assert.ok(pieces.length >= 4, 'the long line spans several frames')
  assert.equal(pieces.join(''), line)
  const frames = pieces.map((piece) => zlib.zstdCompressSync(Buffer.from(piece, 'utf8')))
  const original = Buffer.concat(frames)
  await writeFile(logFile, original)
  const { io, writes } = await recordingIo()
  const originalParse = JSON.parse
  const parsedLengths = []
  JSON.parse = function (text, reviver) {
    if (typeof text === 'string' && text.includes(marker)) parsedLengths.push(Buffer.byteLength(text, 'utf8'))
    return originalParse.call(this, text, reviver)
  }
  try {
    await assert.rejects(
      () => core.redactLogFile(logFile, { secrets: [secret], prefixes: [] }, io, { limits: { maxLineBytes: limit } }),
      (error) => {
        assert.equal(error.status, 413)
        assert.match(error.message, /日志中存在超过脱敏单行上限的长行/)
        assert.match(error.message, new RegExp(`上限 ${limit} 字节`))
        assert.match(error.messageEn, /A log line exceeds the redaction per-line limit/)
        assert.match(error.messageEn, new RegExp(`limit ${limit} bytes`))
        assert.match(error.messageEn, /untouched/)
        assert.doesNotMatch(error.messageEn, /[\u4e00-\u9fff]/)
        return true
      },
    )
  } finally {
    JSON.parse = originalParse
  }
  assert.deepEqual(parsedLengths, [], 'the over-limit line never reached JSON.parse')
  assert.deepEqual(writes, [], 'no backup or staging write was attempted')
  assert.deepEqual(await readFile(logFile), original, 'the original bytes are untouched')
  assert.deepEqual((await readdir(dir)).filter((name) => name.includes('dsh-session-purge')), [], 'no backup/staging residue')

  // The same 413 is recorded per file (bilingual error/errorEn) by the
  // session entry point instead of aborting the request.
  const report = await core.redactSession(makeCtx({}), HOME, LONE, { secrets: [secret] }, { limits: { maxLineBytes: limit } })
  assert.equal(report.failures, 1)
  assert.equal(report.changedFiles, 0)
  assert.equal(report.totalReplacements, 0)
  assert.match(report.files[0].error, /单行上限/)
  assert.match(report.files[0].errorEn, /per-line limit/)
  assert.doesNotMatch(report.files[0].errorEn, /[\u4e00-\u9fff]/)
  assert.deepEqual(await readFile(logFile), original)
  assert.deepEqual((await readdir(dir)).filter((name) => name.includes('dsh-session-purge')), [])
})

test('redaction growth that pushes a line over the per-line cap is refused with a bilingual 413 and leaves the log untouched', async (t) => {
  const zlib = await import('node:zlib')
  if (typeof zlib.zstdCompressSync !== 'function' || typeof zlib.zstdDecompressSync !== 'function') {
    t.skip('runtime has no zstd support')
    return
  }
  const dir = sessionDir(LONE)
  await rm(dir, { recursive: true, force: true })
  await mkdir(dir, { recursive: true })
  const logFile = join(dir, 'session.v4.jsonl.zstd')
  const secret = 'abcdef' // 6 chars -> mask is 20 chars (+14 bytes per hit)
  const mask = `[REDACTED:${secret.slice(0, 4)}…len${secret.length}]`
  const marker = 'after-cap-marker-xyz'
  const limit = 256
  const head = `{"n":1,"t":"${marker} `
  const units = `${secret} `.repeat(10)
  const tail = `${'x'.repeat(80)}"}\n`
  const line = `${head}${units}${tail}`
  const beforeBytes = Buffer.byteLength(line, 'utf8')
  const redactedLine = line.split(secret).join(mask)
  const afterBytes = Buffer.byteLength(redactedLine, 'utf8')
  assert.ok(beforeBytes <= limit, `fixture precondition: original line (${beforeBytes}) fits the cap ${limit}`)
  assert.ok(afterBytes > limit, `fixture precondition: redacted line (${afterBytes}) exceeds the cap ${limit}`)
  // Split at whole 7-char "abcdef " units so no occurrence straddles a frame.
  const pieces = [`${head}${units.slice(0, 21)}`, units.slice(21, 49), `${units.slice(49)}${tail}`]
  assert.equal(pieces.join(''), line)
  const frames = pieces.map((piece) => zlib.zstdCompressSync(Buffer.from(piece, 'utf8')))
  const original = Buffer.concat(frames)
  await writeFile(logFile, original)
  const { io, writes } = await recordingIo()
  const originalParse = JSON.parse
  const parsedLengths = []
  JSON.parse = function (text, reviver) {
    if (typeof text === 'string' && text.includes(marker)) parsedLengths.push(Buffer.byteLength(text, 'utf8'))
    return originalParse.call(this, text, reviver)
  }
  try {
    await assert.rejects(
      () => core.redactLogFile(logFile, { secrets: [secret], prefixes: [] }, io, { limits: { maxLineBytes: limit } }),
      (error) => {
        assert.equal(error.status, 413)
        assert.match(error.message, /脱敏后的文本中存在超过单行上限的长行/)
        assert.match(error.message, new RegExp(`上限 ${limit} 字节`))
        assert.match(error.messageEn, /The redacted text contains a line exceeding the per-line limit/)
        assert.match(error.messageEn, /untouched/)
        assert.doesNotMatch(error.messageEn, /[\u4e00-\u9fff]/)
        return true
      },
    )
  } finally {
    JSON.parse = originalParse
  }
  assert.ok(parsedLengths.length > 0, 'the original within-cap line was still parsed')
  assert.ok(parsedLengths.every((bytes) => bytes <= limit), 'no over-limit line reached JSON.parse')
  assert.equal(parsedLengths.includes(afterBytes), false, 'the grown redacted line was never parsed')
  assert.deepEqual(writes, [], 'no backup or staging write was attempted')
  assert.deepEqual(await readFile(logFile), original, 'the original bytes are untouched')
  assert.deepEqual((await readdir(dir)).filter((name) => name.includes('dsh-session-purge')), [], 'no backup/staging residue')
})

test('a cross-frame JSON line exactly at the per-line UTF-8 byte cap is accepted with multibyte text, escapes and a same-length mask', async (t) => {
  const zlib = await import('node:zlib')
  if (typeof zlib.zstdCompressSync !== 'function' || typeof zlib.zstdDecompressSync !== 'function') {
    t.skip('runtime has no zstd support')
    return
  }
  const dir = sessionDir(LONE)
  await rm(dir, { recursive: true, force: true })
  await mkdir(dir, { recursive: true })
  const logFile = join(dir, 'session.v4.jsonl.zstd')
  // 23 ASCII chars; the mask's UTF-8 bytes (the ellipsis is 3 bytes) are also 23.
  const secret = 'secret-0123456789abcdef'
  assert.equal(secret.length, 23)
  const mask = `[REDACTED:${secret.slice(0, 4)}…len${secret.length}]`
  assert.equal(Buffer.byteLength(mask, 'utf8'), Buffer.byteLength(secret, 'utf8'), 'fixture precondition: mask and secret have equal byte length')
  const marker = 'at-limit-marker-xyz'
  const limit = 384
  const prefix = `{"n":1,"t":"${marker} 中文 \\"q\\" \\n \\u4e2d ${secret} 🚀 `
  const body = `"}`
  const suffix = `${body}\n`
  // The cap counts the line itself (the newline terminator is not part of it).
  const pad = 'x'.repeat(limit - Buffer.byteLength(prefix, 'utf8') - Buffer.byteLength(body, 'utf8'))
  const line = `${prefix}${pad}${suffix}`
  assert.equal(Buffer.byteLength(line.slice(0, -1), 'utf8'), limit)
  assert.equal(Buffer.byteLength(line, 'utf8'), limit + 1, 'line content plus its newline')
  assert.equal(Buffer.byteLength(line.slice(0, -1).split(secret).join(mask), 'utf8'), limit, 'the redacted line stays exactly at the cap')
  assert.doesNotThrow(() => JSON.parse(line))
  // The secret lives wholly in the first frame; the padding/suffix are split
  // across four more frames (escapes and multibyte text included).
  const pieces = [prefix, pad.slice(0, 100), pad.slice(100, 200), pad.slice(200), suffix].filter((piece) => piece.length > 0)
  assert.ok(pieces.length >= 5, 'the at-cap line spans several frames')
  assert.equal(pieces.join(''), line)
  const frames = pieces.map((piece) => zlib.zstdCompressSync(Buffer.from(piece, 'utf8')))
  const original = Buffer.concat(frames)
  await writeFile(logFile, original)
  const originalParse = JSON.parse
  const parsedLengths = []
  JSON.parse = function (text, reviver) {
    if (typeof text === 'string' && text.includes(marker)) parsedLengths.push(Buffer.byteLength(text, 'utf8'))
    return originalParse.call(this, text, reviver)
  }
  let entry
  try {
    entry = await core.redactLogFile(logFile, { secrets: [secret], prefixes: [] }, undefined, { limits: { maxLineBytes: limit } })
  } finally {
    JSON.parse = originalParse
  }
  assert.equal(entry.changed, true)
  assert.equal(entry.frames, frames.length)
  assert.equal(entry.replacements[mask], 1)
  assert.equal(entry.bytesBefore, original.length)
  assert.equal(entry.bytesAfter, (await stat(logFile)).size)
  assert.ok(parsedLengths.length >= 2, 'the at-cap line was parsed before and after redaction')
  assert.ok(parsedLengths.every((bytes) => bytes === limit), 'every parsed copy of the line was exactly at the cap')
  const read = await readFile(logFile)
  const starts = core.zstdFrameStarts(read, zlib.zstdDecompressSync)
  assert.equal(starts.length, frames.length, 'frame count and order are preserved')
  const text = Buffer.concat(starts.map((at, index) => zlib.zstdDecompressSync(read.subarray(at, index + 1 < starts.length ? starts[index + 1] : read.length)))).toString('utf8')
  assert.equal(text, `${prefix.split(secret).join(mask)}${pad}${suffix}`)
  assert.equal(Buffer.byteLength(text.slice(0, -1), 'utf8'), limit)
  assert.equal(Buffer.byteLength(text, 'utf8'), limit + 1)
  assert.equal(text.includes(secret), false)
  assert.doesNotThrow(() => JSON.parse(text))
  assert.equal(await exists(`${logFile}.dsh-session-purge.bak`), false)
  assert.deepEqual((await readdir(dir)).filter((name) => name.includes('dsh-session-purge')), [])
})

test('a final line without a trailing newline is checked at end-of-stream: at cap accepted, one byte over refused', async (t) => {
  const zlib = await import('node:zlib')
  if (typeof zlib.zstdCompressSync !== 'function' || typeof zlib.zstdDecompressSync !== 'function') {
    t.skip('runtime has no zstd support')
    return
  }
  const dir = sessionDir(LONE)
  await rm(dir, { recursive: true, force: true })
  await mkdir(dir, { recursive: true })
  const logFile = join(dir, 'session.v4.jsonl.zstd')
  const secret = 'secret-0123456789abcdef' // 23 chars; its mask is also 23 UTF-8 bytes
  const mask = `[REDACTED:${secret.slice(0, 4)}…len${secret.length}]`
  const limit = 256
  const build = (bytes) => {
    const head = `{"n":1,"t":"${secret} `
    const tail = `"}`
    const pad = 'y'.repeat(bytes - Buffer.byteLength(head, 'utf8') - Buffer.byteLength(tail, 'utf8'))
    return { head, pad, tail, line: `${head}${pad}${tail}` }
  }
  const atCap = build(limit)
  assert.equal(Buffer.byteLength(atCap.line, 'utf8'), limit)
  assert.equal(atCap.line.endsWith('\n'), false)
  const splitAt = 100
  const frames = [
    atCap.head,
    atCap.pad.slice(0, splitAt),
    `${atCap.pad.slice(splitAt)}${atCap.tail}`,
  ].map((piece) => zlib.zstdCompressSync(Buffer.from(piece, 'utf8')))
  const original = Buffer.concat(frames)
  await writeFile(logFile, original)
  const entry = await core.redactLogFile(logFile, { secrets: [secret], prefixes: [] }, undefined, { limits: { maxLineBytes: limit } })
  assert.equal(entry.changed, true)
  assert.equal(entry.frames, 3)
  assert.equal(entry.replacements[mask], 1)
  const read = await readFile(logFile)
  assert.equal(entry.bytesAfter, read.length)
  const starts = core.zstdFrameStarts(read, zlib.zstdDecompressSync)
  assert.equal(starts.length, 3)
  const text = Buffer.concat(starts.map((at, index) => zlib.zstdDecompressSync(read.subarray(at, index + 1 < starts.length ? starts[index + 1] : read.length)))).toString('utf8')
  assert.equal(text, `${atCap.head.split(secret).join(mask)}${atCap.pad}${atCap.tail}`)
  assert.equal(text.endsWith('\n'), false, 'the missing trailing newline is not invented')
  assert.doesNotThrow(() => JSON.parse(text))
  assert.equal(await exists(`${logFile}.dsh-session-purge.bak`), false)
  assert.deepEqual((await readdir(dir)).filter((name) => name.includes('dsh-session-purge')), [])

  // Same shape, one byte more: the end-of-stream line is over the cap.
  const over = build(limit + 1)
  assert.equal(Buffer.byteLength(over.line, 'utf8'), limit + 1)
  const overFrames = [
    over.head,
    over.pad.slice(0, splitAt),
    `${over.pad.slice(splitAt)}${over.tail}`,
  ].map((piece) => zlib.zstdCompressSync(Buffer.from(piece, 'utf8')))
  const overOriginal = Buffer.concat(overFrames)
  await writeFile(logFile, overOriginal)
  const { io, writes } = await recordingIo()
  await assert.rejects(
    () => core.redactLogFile(logFile, { secrets: [secret], prefixes: [] }, io, { limits: { maxLineBytes: limit } }),
    (error) => {
      assert.equal(error.status, 413)
      assert.match(error.message, /日志中存在超过脱敏单行上限的长行/)
      assert.match(error.messageEn, /A log line exceeds the redaction per-line limit/)
      assert.match(error.messageEn, /untouched/)
      assert.doesNotMatch(error.messageEn, /[\u4e00-\u9fff]/)
      return true
    },
  )
  assert.deepEqual(writes, [])
  assert.deepEqual(await readFile(logFile), overOriginal)
  assert.deepEqual((await readdir(dir)).filter((name) => name.includes('dsh-session-purge')), [])
})

test('the per-line cap counts UTF-8 bytes: one byte over is refused, including a multibyte line whose character count fits', async (t) => {
  const zlib = await import('node:zlib')
  if (typeof zlib.zstdCompressSync !== 'function' || typeof zlib.zstdDecompressSync !== 'function') {
    t.skip('runtime has no zstd support')
    return
  }
  const dir = sessionDir(LONE)
  await rm(dir, { recursive: true, force: true })
  await mkdir(dir, { recursive: true })
  const logFile = join(dir, 'session.v4.jsonl.zstd')
  const secret = 'cap-secret-0123456789ab' // 23 chars -> 23-byte mask
  const limit = 128
  const head = `{"n":1,"t":"${secret} `
  const body = `"}`
  const tail = `${body}\n`

  // (a) ASCII line: UTF-8 bytes == JS characters == limit + 1 (without the
  // newline terminator), across two frames.
  const padA = 'z'.repeat(limit + 1 - Buffer.byteLength(head, 'utf8') - Buffer.byteLength(body, 'utf8'))
  const lineA = `${head}${padA}${tail}`
  assert.equal(Buffer.byteLength(lineA.slice(0, -1), 'utf8'), limit + 1)
  const originalA = Buffer.concat([
    zlib.zstdCompressSync(Buffer.from(`${head}${padA.slice(0, 10)}`, 'utf8')),
    zlib.zstdCompressSync(Buffer.from(`${padA.slice(10)}${tail}`, 'utf8')),
  ])
  await writeFile(logFile, originalA)
  const { io: ioA, writes: writesA } = await recordingIo()
  await assert.rejects(
    () => core.redactLogFile(logFile, { secrets: [secret], prefixes: [] }, ioA, { limits: { maxLineBytes: limit } }),
    (error) => {
      assert.equal(error.status, 413)
      assert.match(error.message, /日志中存在超过脱敏单行上限的长行/)
      assert.match(error.messageEn, /A log line exceeds the redaction per-line limit/)
      assert.doesNotMatch(error.messageEn, /[\u4e00-\u9fff]/)
      return true
    },
  )
  assert.deepEqual(writesA, [])
  assert.deepEqual(await readFile(logFile), originalA)
  assert.deepEqual((await readdir(dir)).filter((name) => name.includes('dsh-session-purge')), [])

  // (b) Multibyte line: fewer JS characters than the cap, but limit + 1 UTF-8 bytes.
  const remaining = limit + 1 - Buffer.byteLength(head, 'utf8') - Buffer.byteLength(body, 'utf8')
  assert.ok(remaining >= 3)
  const chinese = '中'.repeat(Math.floor(remaining / 3))
  const rest = remaining - chinese.length * 3
  const lineB = `${head}${chinese}${'w'.repeat(rest)}${tail}`
  assert.equal(Buffer.byteLength(lineB.slice(0, -1), 'utf8'), limit + 1)
  assert.ok(lineB.length <= limit, `fixture precondition: char count (${lineB.length}) fits the cap while UTF-8 bytes (${Buffer.byteLength(lineB.slice(0, -1), 'utf8')}) do not`)
  const cutB = Math.max(head.length, Math.floor(lineB.length / 2))
  const originalB = Buffer.concat([
    zlib.zstdCompressSync(Buffer.from(lineB.slice(0, cutB), 'utf8')),
    zlib.zstdCompressSync(Buffer.from(lineB.slice(cutB), 'utf8')),
  ])
  await writeFile(logFile, originalB)
  const { io: ioB, writes: writesB } = await recordingIo()
  await assert.rejects(
    () => core.redactLogFile(logFile, { secrets: [secret], prefixes: [] }, ioB, { limits: { maxLineBytes: limit } }),
    (error) => {
      assert.equal(error.status, 413)
      assert.match(error.message, /日志中存在超过脱敏单行上限的长行/)
      assert.match(error.messageEn, /A log line exceeds the redaction per-line limit/)
      assert.doesNotMatch(error.messageEn, /[\u4e00-\u9fff]/)
      return true
    },
  )
  assert.deepEqual(writesB, [])
  assert.deepEqual(await readFile(logFile), originalB)
  assert.deepEqual((await readdir(dir)).filter((name) => name.includes('dsh-session-purge')), [])
})

test('staging writes stay at or below writeChunkBytes even when a single compressed frame is larger than the chunk', async (t) => {
  const zlib = await import('node:zlib')
  if (typeof zlib.zstdCompressSync !== 'function' || typeof zlib.zstdDecompressSync !== 'function') {
    t.skip('runtime has no zstd support')
    return
  }
  const dir = sessionDir(LONE)
  await rm(dir, { recursive: true, force: true })
  await mkdir(dir, { recursive: true })
  const logFile = join(dir, 'session.v4.jsonl.zstd')
  const secret = 'staging-secret-0123456789'
  const mask = `[REDACTED:${secret.slice(0, 4)}…len${secret.length}]`
  const lines = [1, 2, 3].map((n) => `${JSON.stringify({
    n,
    t: `row ${n} ${n < 3 ? secret : 'plain'} 中文`,
    values: Array.from({ length: 96 }, (_, i) => (i * 37 + n * 11) % 101),
  })}\n`)
  const frames = lines.map((line) => zlib.zstdCompressSync(Buffer.from(line, 'utf8')))
  const limit = 32
  assert.ok(frames.every((frame) => frame.length > limit), `fixture precondition: every compressed frame (${frames.map((frame) => frame.length).join(',')}) exceeds the chunk ${limit}`)
  const original = Buffer.concat(frames)
  await writeFile(logFile, original)
  const originalMode = (await stat(logFile)).mode & 0o7777
  const { io, writes } = await recordingIo()
  const entry = await core.redactLogFile(logFile, { secrets: [secret], prefixes: [] }, io, { limits: { writeChunkBytes: limit } })
  assert.equal(entry.changed, true)
  assert.equal(entry.frames, frames.length)
  const backupWrites = writes.filter((item) => item.path.endsWith('.bak'))
  assert.equal(backupWrites.length, 1)
  assert.equal(backupWrites[0].length, original.length, 'the backup still holds the whole original')
  assert.equal(writes[0].path, backupWrites[0].path, 'the backup is still written before staging')
  const stagingWrites = writes.filter((item) => item.path.includes('.dsh-session-purge.tmp'))
  assert.ok(stagingWrites.length > frames.length, 'a frame larger than the chunk is split across multiple writes')
  assert.ok(stagingWrites.every((item) => item.length >= 1 && item.length <= limit), `every staging write is <= ${limit} bytes: ${stagingWrites.map((item) => item.length).join(',')}`)
  assert.equal(stagingWrites[0].flag, 'wx')
  assert.equal(stagingWrites[0].mode, originalMode, 'the first slice still creates the staging file with the original mode')
  assert.ok(stagingWrites.slice(1).every((item) => item.flag === 'a'), 'every later slice appends')
  assert.ok(stagingWrites.slice(1).every((item) => item.mode === undefined), 'later slices do not re-create the file')
  const staged = Buffer.concat(stagingWrites.map((item) => item.data))
  const read = await readFile(logFile)
  assert.deepEqual(staged, read, 'the concatenated writes are exactly the rewritten log')
  assert.equal(entry.bytesBefore, original.length)
  assert.equal(entry.bytesAfter, read.length)
  assert.equal(stagingWrites.reduce((sum, item) => sum + item.length, 0), entry.bytesAfter)
  const starts = core.zstdFrameStarts(read, zlib.zstdDecompressSync)
  assert.equal(starts.length, frames.length, 'frame count preserved')
  const text = Buffer.concat(starts.map((at, index) => zlib.zstdDecompressSync(read.subarray(at, index + 1 < starts.length ? starts[index + 1] : read.length)))).toString('utf8')
  assert.equal(text.includes(secret), false)
  assert.equal(text.includes(mask), true)
  assert.equal(entry.replacements[mask], 2)
  for (const line of text.split('\n')) if (line.trim()) assert.doesNotThrow(() => JSON.parse(line))
  assert.equal(await exists(`${logFile}.dsh-session-purge.bak`), false)
  assert.deepEqual((await readdir(dir)).filter((name) => name.includes('dsh-session-purge')), [])
})

test('a log that reaches maxOutputBytes exactly and is followed by empty zstd frames is accepted and keeps every frame', async (t) => {
  const zlib = await import('node:zlib')
  if (typeof zlib.zstdCompressSync !== 'function' || typeof zlib.zstdDecompressSync !== 'function') {
    t.skip('runtime has no zstd support')
    return
  }
  const dir = sessionDir(LONE)
  await rm(dir, { recursive: true, force: true })
  await mkdir(dir, { recursive: true })
  const logFile = join(dir, 'session.v4.jsonl.zstd')
  // 23 ASCII chars; the mask's UTF-8 bytes (the ellipsis is 3 bytes) are also
  // 23, so the original frame, the redacted frame and the total are all
  // exactly maxOutputBytes === 100.
  const secret = 'secret-0123456789abcdef'
  const mask = `[REDACTED:${secret.slice(0, 4)}…len${secret.length}]`
  assert.equal(Buffer.byteLength(mask, 'utf8'), Buffer.byteLength(secret, 'utf8'))
  const prefix = `{"n":1,"t":"中文 `
  const suffix = `"}\n`
  const pad = 'x'.repeat(100 - Buffer.byteLength(prefix, 'utf8') - Buffer.byteLength(secret, 'utf8') - Buffer.byteLength(suffix, 'utf8'))
  const line = `${prefix}${pad}${secret}${suffix}`
  assert.equal(Buffer.byteLength(line, 'utf8'), 100)
  const redactedLine = `${prefix}${pad}${mask}${suffix}`
  assert.equal(Buffer.byteLength(redactedLine, 'utf8'), 100)
  const frames = [
    zlib.zstdCompressSync(Buffer.from(line, 'utf8')),
    zlib.zstdCompressSync(Buffer.alloc(0)),
    zlib.zstdCompressSync(Buffer.alloc(0)),
  ]
  const original = Buffer.concat(frames)
  await writeFile(logFile, original)
  const entry = await core.redactLogFile(logFile, { secrets: [secret], prefixes: [] }, undefined, { limits: { maxOutputBytes: 100 } })
  assert.equal(entry.changed, true)
  assert.equal(entry.frames, 3, 'both trailing empty frames are preserved and counted')
  assert.equal(entry.replacements[mask], 1)
  assert.equal(entry.bytesBefore, original.length)
  const read = await readFile(logFile)
  assert.equal(entry.bytesAfter, read.length)
  const starts = core.zstdFrameStarts(read, zlib.zstdDecompressSync)
  assert.equal(starts.length, 3, 'exact cap plus empty frames keeps the frame layout')
  const out = starts.map((at, index) => zlib.zstdDecompressSync(read.subarray(at, index + 1 < starts.length ? starts[index + 1] : read.length)))
  assert.equal(out[0].toString('utf8'), redactedLine)
  assert.equal(out[0].length, 100)
  assert.equal(out[1].length, 0)
  assert.equal(out[2].length, 0)
  assert.equal(await exists(`${logFile}.dsh-session-purge.bak`), false)
  assert.deepEqual((await readdir(dir)).filter((name) => name.includes('dsh-session-purge')), [])
})

test('the output cap counts UTF-8 bytes: a multibyte frame one byte over maxOutputBytes is refused as output-total with the original untouched', async (t) => {
  const zlib = await import('node:zlib')
  if (typeof zlib.zstdCompressSync !== 'function' || typeof zlib.zstdDecompressSync !== 'function') {
    t.skip('runtime has no zstd support')
    return
  }
  const dir = sessionDir(LONE)
  await rm(dir, { recursive: true, force: true })
  await mkdir(dir, { recursive: true })
  const logFile = join(dir, 'session.v4.jsonl.zstd')
  const line = `{"n":1,"t":"${'中'.repeat(28)}ab"}\n`
  assert.equal(Buffer.byteLength(line, 'utf8'), 101)
  assert.ok(line.length <= 100, `fixture precondition: character count (${line.length}) is below the cap while UTF-8 bytes are one over`)
  const original = zlib.zstdCompressSync(Buffer.from(line, 'utf8'))
  await writeFile(logFile, original)
  const { io, writes } = await recordingIo()
  await assert.rejects(
    () => core.redactLogFile(logFile, { secrets: ['absent-secret-123'], prefixes: [] }, io, { limits: { maxOutputBytes: 100 } }),
    (error) => {
      assert.equal(error.status, 413)
      assert.match(error.message, /日志解压输出超过脱敏上限/)
      assert.match(error.messageEn, /The decompressed log exceeds the redaction output limit/)
      assert.match(error.messageEn, /limit 100 bytes/)
      assert.match(error.messageEn, /untouched/)
      assert.doesNotMatch(error.messageEn, /[\u4e00-\u9fff]/)
      return true
    },
  )
  assert.deepEqual(writes, [], 'no backup or staging write was attempted')
  assert.deepEqual(await readFile(logFile), original, 'the original bytes are untouched')
  assert.deepEqual((await readdir(dir)).filter((name) => name.includes('dsh-session-purge')), [])
})

test('a non-empty frame after the output cap is still refused as output-total, even a one-byte tail', async (t) => {
  const zlib = await import('node:zlib')
  if (typeof zlib.zstdCompressSync !== 'function' || typeof zlib.zstdDecompressSync !== 'function') {
    t.skip('runtime has no zstd support')
    return
  }
  const dir = sessionDir(LONE)
  await rm(dir, { recursive: true, force: true })
  await mkdir(dir, { recursive: true })
  const logFile = join(dir, 'session.v4.jsonl.zstd')
  // 23 ASCII chars; the mask's UTF-8 bytes (the ellipsis is 3 bytes) are also
  // 23, so redaction preserves the frame's byte length and the original and
  // redacted totals both sit exactly at maxOutputBytes.
  const secret = 'secret-0123456789abcdef'
  const mask = `[REDACTED:${secret.slice(0, 4)}…len${secret.length}]`
  assert.equal(Buffer.byteLength(mask, 'utf8'), Buffer.byteLength(secret, 'utf8'))
  const prefix = `{"n":1,"t":"中文 `
  const suffix = `"}\n`
  const pad = 'x'.repeat(100 - Buffer.byteLength(prefix, 'utf8') - Buffer.byteLength(secret, 'utf8') - Buffer.byteLength(suffix, 'utf8'))
  const line = `${prefix}${pad}${secret}${suffix}`
  assert.equal(Buffer.byteLength(line, 'utf8'), 100, 'fixture precondition: frame output is exactly maxOutputBytes')
  assert.equal(Buffer.byteLength(`${prefix}${pad}${mask}${suffix}`, 'utf8'), 100, 'fixture precondition: redacted output is also exactly maxOutputBytes')
  const head = zlib.zstdCompressSync(Buffer.from(line, 'utf8'))
  const tails = [
    { label: 'one-byte tail', text: '\n', limits: { maxOutputBytes: 100 } },
    { label: 'multi-byte tail', text: 'tail\n', limits: { maxOutputBytes: 100 } },
    // A tail larger than maxFrameBytes as well: at remaining === 0 the
    // classification must still be output-total, not output-frame.
    { label: 'tail over both caps', text: 'z'.repeat(150), limits: { maxOutputBytes: 100, maxFrameBytes: 100 } },
  ]
  for (const { label, text, limits } of tails) {
    const original = Buffer.concat([head, zlib.zstdCompressSync(Buffer.from(text, 'utf8'))])
    await writeFile(logFile, original)
    const { io, writes } = await recordingIo()
    await assert.rejects(
      () => core.redactLogFile(logFile, { secrets: [secret], prefixes: [] }, io, { limits }),
      (error) => {
        assert.equal(error.status, 413)
        assert.match(error.message, /日志解压输出超过脱敏上限/)
        assert.match(error.messageEn, /The decompressed log exceeds the redaction output limit/)
        assert.match(error.messageEn, /untouched/)
        assert.doesNotMatch(error.messageEn, /[\u4e00-\u9fff]/)
        return true
      },
      `${label}: a non-empty frame after the exact cap must be refused as output-total`,
    )
    assert.deepEqual(writes, [], `${label}: no backup or staging write was attempted`)
    assert.deepEqual(await readFile(logFile), original, `${label}: the original bytes are untouched`)
    assert.deepEqual((await readdir(dir)).filter((name) => name.includes('dsh-session-purge')), [], `${label}: no residue`)
  }
})

// --- 0.5.47 task-11: multi-byte UTF-8 code points split across zstd frames ---

/** Compress byte slices of one buffer as independent zstd frames. */
function framesFromCuts(zlib, bytes, cuts) {
  const frames = []
  let from = 0
  for (const cut of [...cuts, bytes.length]) {
    assert.ok(cut > from && cut <= bytes.length, `invalid frame cut ${cut} for ${bytes.length} bytes`)
    frames.push(zlib.zstdCompressSync(bytes.subarray(from, cut)))
    from = cut
  }
  return frames
}

test('a multibyte secret whose code point is split inside a frame boundary is still detected and refused (500, untouched)', async (t) => {
  const zlib = await import('node:zlib')
  if (typeof zlib.zstdCompressSync !== 'function' || typeof zlib.zstdDecompressSync !== 'function') {
    t.skip('runtime has no zstd support')
    return
  }
  const dir = sessionDir(LONE)
  await rm(dir, { recursive: true, force: true })
  await mkdir(dir, { recursive: true })
  const logFile = join(dir, 'session.v4.jsonl.zstd')

  const cases = []
  // A 3-byte 汉字 inside the secret, cut after its 1st or 2nd byte.
  {
    const secret = '密钥abcdef'
    const bytes = Buffer.from(`${JSON.stringify({ n: 1, t: `前 ${secret} 后` })}\n`, 'utf8')
    const at = bytes.indexOf(Buffer.from('密', 'utf8'))
    assert.ok(at > 0)
    for (const cut of [1, 2]) cases.push({ name: `密 cut ${cut}`, secrets: [secret], bytes, cuts: [at + cut] })
  }
  // A 4-byte emoji inside the secret, cut after 1/2/3 bytes and split over three frames.
  {
    const secret = '密钥🔒abcdef'
    const bytes = Buffer.from(`${JSON.stringify({ n: 2, t: `前 ${secret} 后` })}\n`, 'utf8')
    const at = bytes.indexOf(Buffer.from('🔒', 'utf8'))
    assert.ok(at > 0)
    for (const cut of [1, 2, 3]) cases.push({ name: `🔒 cut ${cut}`, secrets: [secret], bytes, cuts: [at + cut] })
    cases.push({ name: '🔒 across three frames', secrets: [secret], bytes, cuts: [at + 1, at + 3] })
  }
  // Two different code points of the secret cut inside their bytes in one log.
  {
    const secret = '密🔒钥abcdef'
    const bytes = Buffer.from(`${JSON.stringify({ n: 3, t: `前 ${secret} 后` })}\n`, 'utf8')
    const atMi = bytes.indexOf(Buffer.from('密', 'utf8'))
    const atLock = bytes.indexOf(Buffer.from('🔒', 'utf8'))
    assert.ok(atMi > 0 && atLock > atMi)
    cases.push({ name: '密 and 🔒 both cut', secrets: [secret], bytes, cuts: [atMi + 2, atLock + 1] })
  }
  // A replaceable ASCII secret is rewritten in the same pass, yet the split
  // multibyte secret surviving across the boundary must still abort (no
  // "changed" success with the secret left behind).
  {
    const splitSecret = '密钥abcdef'
    const otherSecret = 'other-secret-123'
    const bytes = Buffer.from(`${JSON.stringify({ n: 4, t: `${otherSecret} 前 ${splitSecret} 后` })}\n`, 'utf8')
    const at = bytes.indexOf(Buffer.from('密', 'utf8'))
    assert.ok(at > 0)
    cases.push({ name: 'mixed with a replaceable ASCII secret', secrets: [splitSecret, otherSecret], bytes, cuts: [at + 1] })
  }

  for (const { name, secrets, bytes, cuts } of cases) {
    const original = Buffer.concat(framesFromCuts(zlib, bytes, cuts))
    await writeFile(logFile, original)
    const { io, writes } = await recordingIo()
    await assert.rejects(
      () => core.redactLogFile(logFile, { secrets, prefixes: [] }, io),
      (error) => {
        assert.equal(error.status, 500, name)
        assert.match(error.message, /脱敏后仍检测到敏感值，已放弃/, name)
        assert.match(error.messageEn, /A sensitive value is still present after redaction; abandoned/, name)
        assert.doesNotMatch(error.messageEn, /[\u4e00-\u9fff]/, name)
        return true
      },
      `${name}: a multibyte secret split inside a code point must be refused, not reported as no match`,
    )
    assert.deepEqual(writes, [], `${name}: no backup or staging write was attempted`)
    assert.deepEqual(await readFile(logFile), original, `${name}: the original bytes stay untouched`)
    assert.deepEqual((await readdir(dir)).filter((entry) => entry.includes('dsh-session-purge')), [], `${name}: no backup/staging residue`)
  }
})

test('a code point split across frames no longer inflates the redacted line: no-hit stays unchanged and equal-length masks succeed at a 128-byte cap', async (t) => {
  const zlib = await import('node:zlib')
  if (typeof zlib.zstdCompressSync !== 'function' || typeof zlib.zstdDecompressSync !== 'function') {
    t.skip('runtime has no zstd support')
    return
  }
  const dir = sessionDir(LONE)
  await rm(dir, { recursive: true, force: true })
  await mkdir(dir, { recursive: true })
  const logFile = join(dir, 'session.v4.jsonl.zstd')
  const secret = 'secret-0123456789abcdef' // 23 ASCII chars -> 23-byte mask
  const mask = `[REDACTED:${secret.slice(0, 4)}…len${secret.length}]`
  assert.equal(Buffer.byteLength(mask, 'utf8'), 23)
  const limit = 128
  const build = (withSecret) => {
    const head = '{"n":1,"t":"'
    const tail = '"}'
    const base = `${head}${withSecret ? `${secret} ` : ''}🚀 `
    const pad = 'x'.repeat(127 - Buffer.byteLength(base, 'utf8') - Buffer.byteLength(tail, 'utf8'))
    const line = `${base}${pad}${tail}\n`
    assert.equal(Buffer.byteLength(line, 'utf8') - 1, 127, 'fixture precondition: one valid JSON line of exactly 127 UTF-8 bytes')
    return line
  }

  for (const cut of [1, 2, 3]) {
    // (A) No hit: the old lossy decode turned the split emoji into fake
    // U+FFFD bytes and wrongly reported a redacted-line 413. Now the frame
    // bytes are reused and the entry is the normal empty change.
    const noHitBytes = Buffer.from(build(false), 'utf8')
    const noHitEmojiAt = noHitBytes.indexOf(Buffer.from('🚀', 'utf8'))
    assert.ok(noHitEmojiAt > 0)
    const noHitOriginal = Buffer.concat(framesFromCuts(zlib, noHitBytes, [noHitEmojiAt + cut]))
    await writeFile(logFile, noHitOriginal)
    const noHitIo = await recordingIo()
    const noHit = await core.redactLogFile(logFile, { secrets: ['absent-secret-xyz'], prefixes: [] }, noHitIo.io, { limits: { maxLineBytes: limit } })
    assert.equal(noHit.changed, false, `cut ${cut}: no match must stay unchanged`)
    assert.deepEqual(noHit.replacements, {}, `cut ${cut}`)
    assert.equal(noHit.frames, 2, `cut ${cut}`)
    assert.equal(noHit.bytesBefore, noHitOriginal.length, `cut ${cut}`)
    assert.equal(noHit.bytesAfter, noHitOriginal.length, `cut ${cut}`)
    assert.deepEqual(noHitIo.writes, [], `cut ${cut}: no backup or staging write`)
    assert.deepEqual(await readFile(logFile), noHitOriginal, `cut ${cut}: original bytes untouched`)
    assert.deepEqual((await readdir(dir)).filter((entry) => entry.includes('dsh-session-purge')), [], `cut ${cut}: no residue`)

    // (B) Same 127-byte line with a 23-byte secret whose mask is 23 bytes:
    // the rewrite must succeed, keep the line at 127 bytes and leave the
    // split emoji's bytes intact (no U+FFFD anywhere).
    const hitLine = build(true)
    const hitBytes = Buffer.from(hitLine, 'utf8')
    const hitEmojiAt = hitBytes.indexOf(Buffer.from('🚀', 'utf8'))
    assert.ok(hitEmojiAt > 0)
    const hitCuts = [hitEmojiAt + cut]
    const hitOriginal = Buffer.concat(framesFromCuts(zlib, hitBytes, hitCuts))
    await writeFile(logFile, hitOriginal)
    const hitIo = await recordingIo()
    const hit = await core.redactLogFile(logFile, { secrets: [secret], prefixes: [] }, hitIo.io, { limits: { maxLineBytes: limit } })
    assert.equal(hit.changed, true, `cut ${cut}: the equal-length rewrite must succeed`)
    assert.equal(hit.frames, 2, `cut ${cut}`)
    assert.deepEqual(hit.replacements, { [mask]: 1 }, `cut ${cut}`)
    assert.equal(hit.bytesBefore, hitOriginal.length, `cut ${cut}`)
    const read = await readFile(logFile)
    assert.equal(hit.bytesAfter, read.length, `cut ${cut}`)
    const starts = core.zstdFrameStarts(read, zlib.zstdDecompressSync)
    assert.equal(starts.length, 2, `cut ${cut}: frame count preserved`)
    const outFrames = starts.map((at, index) => zlib.zstdDecompressSync(read.subarray(at, index + 1 < starts.length ? starts[index + 1] : read.length)))
    const finalBytes = Buffer.concat(outFrames)
    const expected = Buffer.from(hitLine.split(secret).join(mask), 'utf8')
    assert.deepEqual(finalBytes, expected, `cut ${cut}: the final bytes equal the expected lossless rewrite`)
    assert.equal(expected.length, 128, 'line content 127 bytes + newline')
    // The secret precedes the emoji here, so frame 1 is rewritten while the
    // trailing fragment of the emoji and frame 2's leading continuation bytes
    // must come through byte-for-byte unchanged.
    assert.deepEqual(outFrames[0].subarray(-cut), hitBytes.subarray(hitCuts[0] - cut, hitCuts[0]), `cut ${cut}: the emoji's leading bytes at the end of frame 1 are untouched`)
    assert.deepEqual(outFrames[1].subarray(0, 4 - cut), hitBytes.subarray(hitCuts[0], hitCuts[0] + (4 - cut)), `cut ${cut}: the emoji's continuation bytes at the start of frame 2 are untouched`)
    assert.equal(finalBytes.includes(Buffer.from([0xef, 0xbf, 0xbd])), false, `cut ${cut}: no U+FFFD was written`)
    assert.equal(finalBytes.includes(Buffer.from('🚀', 'utf8')), true, `cut ${cut}: the emoji is intact`)
    assert.doesNotThrow(() => JSON.parse(expected.toString('utf8').trim()), `cut ${cut}`)
    assert.equal(await exists(`${logFile}.dsh-session-purge.bak`), false)
    assert.deepEqual((await readdir(dir)).filter((entry) => entry.includes('dsh-session-purge')), [], `cut ${cut}: no residue`)
  }
})

test('an at-cap line with a split emoji and equal-length mask is accepted losslessly, while a true after-growth overflow is still refused with 413', async (t) => {
  const zlib = await import('node:zlib')
  if (typeof zlib.zstdCompressSync !== 'function' || typeof zlib.zstdDecompressSync !== 'function') {
    t.skip('runtime has no zstd support')
    return
  }
  const dir = sessionDir(LONE)
  await rm(dir, { recursive: true, force: true })
  await mkdir(dir, { recursive: true })
  const logFile = join(dir, 'session.v4.jsonl.zstd')
  const limit = 128
  const secret23 = 'secret-0123456789abcdef'
  const mask23 = `[REDACTED:${secret23.slice(0, 4)}…len${secret23.length}]`
  const shortSecret = 'abcdef'
  const shortMask = `[REDACTED:${shortSecret.slice(0, 4)}…len${shortSecret.length}]`
  const growth = Buffer.byteLength(shortMask, 'utf8') - Buffer.byteLength(shortSecret, 'utf8')
  assert.equal(growth, 16, 'fixture precondition: abcdef (6 bytes) becomes a 22-byte mask')

  // (a) Content exactly 128 bytes (at cap), emoji cut inside; equal-length mask.
  for (const cut of [1, 2, 3]) {
    const head = '{"n":1,"t":"'
    const tail = '"}'
    // Emoji BEFORE the secret: frame 1 ends inside the emoji and is untouched;
    // frame 2 starts with the emoji's continuation bytes and performs the
    // replacement in the valid run that follows them.
    const base = `${head}🚀 ${secret23} `
    const pad = 'x'.repeat(limit - Buffer.byteLength(base, 'utf8') - Buffer.byteLength(tail, 'utf8'))
    const line = `${base}${pad}${tail}\n`
    assert.equal(Buffer.byteLength(line, 'utf8') - 1, limit)
    const bytes = Buffer.from(line, 'utf8')
    const emojiAt = bytes.indexOf(Buffer.from('🚀', 'utf8'))
    assert.ok(emojiAt > 0)
    const original = Buffer.concat(framesFromCuts(zlib, bytes, [emojiAt + cut]))
    await writeFile(logFile, original)
    const entry = await core.redactLogFile(logFile, { secrets: [secret23], prefixes: [] }, undefined, { limits: { maxLineBytes: limit } })
    assert.equal(entry.changed, true, `cut ${cut}: the at-cap line with a split emoji must be accepted`)
    assert.equal(entry.frames, 2, `cut ${cut}`)
    assert.deepEqual(entry.replacements, { [mask23]: 1 }, `cut ${cut}`)
    const read = await readFile(logFile)
    assert.equal(entry.bytesAfter, read.length, `cut ${cut}`)
    const starts = core.zstdFrameStarts(read, zlib.zstdDecompressSync)
    assert.equal(starts.length, 2, `cut ${cut}`)
    const outFrames = starts.map((at, index) => zlib.zstdDecompressSync(read.subarray(at, index + 1 < starts.length ? starts[index + 1] : read.length)))
    assert.deepEqual(outFrames[0], bytes.subarray(0, emojiAt + cut), `cut ${cut}: frame 1 ending inside the emoji is untouched`)
    assert.deepEqual(outFrames[1].subarray(0, 4 - cut), bytes.subarray(emojiAt + cut, emojiAt + 4), `cut ${cut}: frame 2 keeps the emoji's continuation bytes`)
    const text = Buffer.concat(outFrames).toString('utf8')
    assert.equal(text, line.split(secret23).join(mask23), `cut ${cut}: lossless at-cap output`)
    assert.equal(Buffer.byteLength(text, 'utf8') - 1, limit, `cut ${cut}: still exactly at the cap`)
    assert.equal(text.includes('\uFFFD'), false, `cut ${cut}: no replacement character`)
    assert.equal(text.includes('🚀'), true, `cut ${cut}: emoji intact`)
    assert.doesNotThrow(() => JSON.parse(text), `cut ${cut}`)
    assert.equal(await exists(`${logFile}.dsh-session-purge.bak`), false)
    assert.deepEqual((await readdir(dir)).filter((entryName) => entryName.includes('dsh-session-purge')), [], `cut ${cut}: no residue`)
  }

  // (b) True after-growth across a split boundary: content 112 -> 128 bytes
  // fits the cap and succeeds; 113 -> 129 bytes is a real over-limit and
  // stays a bilingual 413 with no writes (not a fake U+FFFD inflation).
  for (const accepted of [true, false]) {
    const head = '{"n":1,"t":"'
    const tail = '"}'
    const base = `${head}${shortSecret} 🚀 `
    const targetAfter = accepted ? limit : limit + 1
    const targetContent = targetAfter - growth
    const pad = 'x'.repeat(targetContent - Buffer.byteLength(base, 'utf8') - Buffer.byteLength(tail, 'utf8'))
    const line = `${base}${pad}${tail}\n`
    assert.equal(Buffer.byteLength(line, 'utf8') - 1 + growth, targetAfter, 'fixture precondition: the true redacted size decides the cap')
    const bytes = Buffer.from(line, 'utf8')
    const emojiAt = bytes.indexOf(Buffer.from('🚀', 'utf8'))
    assert.ok(emojiAt > 0)
    const original = Buffer.concat(framesFromCuts(zlib, bytes, [emojiAt + 1]))
    await writeFile(logFile, original)
    if (accepted) {
      const entry = await core.redactLogFile(logFile, { secrets: [shortSecret], prefixes: [] }, undefined, { limits: { maxLineBytes: limit } })
      assert.equal(entry.changed, true, 'content growing from 112 to exactly 128 must succeed')
      assert.deepEqual(entry.replacements, { [shortMask]: 1 })
      const read = await readFile(logFile)
      assert.equal(entry.bytesAfter, read.length)
      const starts = core.zstdFrameStarts(read, zlib.zstdDecompressSync)
      assert.equal(starts.length, 2)
      const text = Buffer.concat(starts.map((at, index) => zlib.zstdDecompressSync(read.subarray(at, index + 1 < starts.length ? starts[index + 1] : read.length)))).toString('utf8')
      assert.equal(text, line.split(shortSecret).join(shortMask))
      assert.equal(Buffer.byteLength(text, 'utf8') - 1, limit)
      assert.equal(text.includes('🚀'), true)
      assert.equal(text.includes('\uFFFD'), false)
      assert.doesNotThrow(() => JSON.parse(text))
      assert.equal(await exists(`${logFile}.dsh-session-purge.bak`), false)
      assert.deepEqual((await readdir(dir)).filter((entryName) => entryName.includes('dsh-session-purge')), [])
    } else {
      const { io, writes } = await recordingIo()
      await assert.rejects(
        () => core.redactLogFile(logFile, { secrets: [shortSecret], prefixes: [] }, io, { limits: { maxLineBytes: limit } }),
        (error) => {
          assert.equal(error.status, 413)
          assert.match(error.message, /脱敏后的文本中存在超过单行上限的长行/)
          assert.match(error.messageEn, /The redacted text contains a line exceeding the per-line limit/)
          assert.match(error.messageEn, /untouched/)
          assert.doesNotMatch(error.messageEn, /[\u4e00-\u9fff]/)
          return true
        },
      )
      assert.deepEqual(writes, [], 'a true after-growth overflow writes nothing')
      assert.deepEqual(await readFile(logFile), original, 'the original bytes are untouched')
      assert.deepEqual((await readdir(dir)).filter((entryName) => entryName.includes('dsh-session-purge')), [], 'no residue')
    }
  }
})

test('genuinely malformed bytes inside a frame are preserved verbatim while a valid-run secret is still redacted', async (t) => {
  const zlib = await import('node:zlib')
  if (typeof zlib.zstdCompressSync !== 'function' || typeof zlib.zstdDecompressSync !== 'function') {
    t.skip('runtime has no zstd support')
    return
  }
  const dir = sessionDir(LONE)
  await rm(dir, { recursive: true, force: true })
  await mkdir(dir, { recursive: true })
  const logFile = join(dir, 'session.v4.jsonl.zstd')
  const secret = 'malformed-run-secret-0123456789'
  const mask = `[REDACTED:${secret.slice(0, 4)}…len${secret.length}]`
  const head = Buffer.from('{"n":1,"t":"', 'utf8')
  const bad = Buffer.from([0xff, 0xfe])
  const tail = Buffer.from(` ${secret} 后"}\n`, 'utf8')
  const frame = Buffer.concat([head, bad, tail])
  assert.notDeepEqual(Buffer.from(frame.toString('utf8'), 'utf8'), frame, 'fixture precondition: the frame is not valid UTF-8')
  const original = zlib.zstdCompressSync(frame)
  await writeFile(logFile, original)
  const entry = await core.redactLogFile(logFile, { secrets: [secret], prefixes: [] })
  assert.equal(entry.changed, true)
  assert.equal(entry.frames, 1)
  assert.deepEqual(entry.replacements, { [mask]: 1 })
  const read = await readFile(logFile)
  assert.equal(entry.bytesAfter, read.length)
  const starts = core.zstdFrameStarts(read, zlib.zstdDecompressSync)
  assert.equal(starts.length, 1)
  const out = zlib.zstdDecompressSync(read.subarray(starts[0]))
  assert.deepEqual(out, Buffer.concat([head, bad, Buffer.from(` ${mask} 后"}\n`, 'utf8')]), 'invalid bytes stay verbatim and only the valid-run secret is masked')
  assert.equal(out.includes(Buffer.from([0xef, 0xbf, 0xbd])), false, 'no U+FFFD was introduced')
  assert.equal(out.includes(bad), true)
  assert.equal(await exists(`${logFile}.dsh-session-purge.bak`), false)
  assert.deepEqual((await readdir(dir)).filter((name) => name.includes('dsh-session-purge')), [])
})

test('utf8SequenceLength matches RFC 3629 at the classic valid and invalid byte boundaries (table-driven)', async () => {
  const { isUtf8 } = await import('node:buffer')
  const bytes = (hex) => Buffer.from(hex.replace(/\s+/g, ''), 'hex')
  // [hex, expected length at offset 0] — every entry is a COMPLETE sequence.
  const valid = [
    ['00', 1], // NUL
    ['7f', 1], // DEL
    ['41', 1],
    ['c2 80', 2], // U+0080, first valid 2-byte form
    ['df bf', 2], // U+07FF, last 2-byte form
    ['e0 a0 80', 3], // U+0800, first valid 3-byte form
    ['ed 9f bf', 3], // U+D7FF, just below the surrogates
    ['ee 80 80', 3], // U+E000, just above the surrogates
    ['ef bf bf', 3], // U+FFFF
    ['e4 b8 ad', 3], // 中
    ['f0 90 80 80', 4], // U+10000, first valid 4-byte form
    ['f1 80 80 80', 4],
    ['f4 8f bf bf', 4], // U+10FFFF, last valid code point
    ['f0 9f 9a 80', 4], // 🚀
  ]
  for (const [hex, expected] of valid) {
    const buf = bytes(hex)
    assert.equal(buf.length, expected, `${hex}: table length`)
    assert.equal(isUtf8(buf), true, `${hex}: isUtf8 must accept the complete sequence`)
    assert.equal(core.utf8SequenceLength(buf, 0), expected, `${hex}: full sequence length`)
    assert.equal(core.utf8SequenceLength(buf, 0) > 0, isUtf8(buf), `${hex}: positive length iff valid UTF-8`)
    // Every byte consumed by the sequence is verified: continuation bytes are
    // not sequence starts, and the whole buffer round-trips as UTF-8.
    for (let at = 1; at < buf.length; at++) {
      assert.equal(core.utf8SequenceLength(buf, at), 0, `${hex}: continuation byte ${at} is not a sequence start`)
    }
    assert.equal(Buffer.from(buf.toString('utf8'), 'utf8').equals(buf), true, `${hex}: round-trips byte-for-byte`)
  }

  const invalid = [
    ['c0 af', 'overlong 2-byte /'],
    ['c1 bf', 'overlong 2-byte'],
    ['e0 80 af', 'overlong 3-byte'],
    ['e0 9f bf', 'overlong 3-byte boundary'],
    ['f0 80 80 af', 'overlong 4-byte'],
    ['f0 8f bf bf', 'overlong 4-byte boundary'],
    ['ed a0 80', 'surrogate U+D800'],
    ['ed bf bf', 'surrogate U+DFFF'],
    ['f4 90 80 80', 'above U+10FFFF'],
    ['f5 80 80 80', 'invalid lead F5'],
    ['f7 bf bf bf', 'invalid lead F7'],
    ['f8 88 80 80 80', '5-byte lead'],
    ['fe', 'invalid lead FE'],
    ['ff', 'invalid lead FF'],
    ['80', 'stray continuation 80'],
    ['bf', 'stray continuation BF'],
    ['c2', 'truncated 2-byte'],
    ['e2 82', 'truncated 3-byte'],
    ['f0 9f 92', 'truncated 4-byte'],
    ['f0', 'truncated 4-byte lead only'],
    ['e0 a0', 'truncated 3-byte boundary'],
    ['f4 8f bf', 'truncated 4-byte boundary'],
    ['c2 41', '2-byte with wrong continuation'],
    ['c2 c0', '2-byte with a lead byte as continuation'],
    ['e2 82 41', '3-byte with wrong third byte'],
    ['e2 41 80', '3-byte with wrong second byte'],
    ['f0 9f 92 41', '4-byte with wrong fourth byte'],
    ['f0 9f 41 80', '4-byte with wrong third byte'],
    ['f0 41 92 80', '4-byte with wrong second byte'],
  ]
  for (const [hex, why] of invalid) {
    const buf = bytes(hex)
    assert.equal(isUtf8(buf), false, `${hex} (${why}): isUtf8 must reject it`)
    assert.equal(core.utf8SequenceLength(buf, 0), 0, `${hex} (${why}): must return 0`)
    assert.equal(core.utf8SequenceLength(buf, 0) > 0, isUtf8(buf), `${hex} (${why}): positive length iff valid UTF-8`)
  }

  // isUtf8 accepts a valid multi-byte tail; offsets inside a mixed buffer
  // report each sequence's own length (and 0 past the end).
  const mixed = bytes('41 e4 b8 ad f0 9f 9a 80')
  assert.equal(isUtf8(mixed), true)
  assert.equal(core.utf8SequenceLength(mixed, 0), 1)
  assert.equal(core.utf8SequenceLength(mixed, 1), 3)
  assert.equal(core.utf8SequenceLength(mixed, 4), 4)
  assert.equal(core.utf8SequenceLength(mixed, mixed.length), 0)
  assert.equal(isUtf8(mixed.subarray(1)), true)
  assert.equal(isUtf8(mixed.subarray(4)), true)
  // A valid prefix followed by an invalid byte: the prefix still reports its
  // own length, while isUtf8 over the whole buffer is false.
  const tailBad = bytes('41 e4 b8 ad ff')
  assert.equal(isUtf8(tailBad), false)
  assert.equal(core.utf8SequenceLength(tailBad, 0), 1)
  assert.equal(core.utf8SequenceLength(tailBad, 1), 3)
  assert.equal(core.utf8SequenceLength(tailBad, 4), 0)
})
