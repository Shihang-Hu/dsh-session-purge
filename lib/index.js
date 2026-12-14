/**
 * dsh-session-purge — host half.
 *
 * Permanently purges one session end to end. The Harness ships no session
 * delete, so this plugin performs the missing operation against the same
 * owners the Harness itself uses:
 *
 *   - live sessions       ctx.get('sessions')  (dsh-session SessionStore)
 *   - projection cache    ctx.get('storageDomain') → domain 'session_projcache'
 *   - workspace registry  ctx.get('storageDomain') → domain 'workspace'
 *   - persisted logs      $DSH_HOME/sessions/<projectKey>/<encodedId>/
 *   - tool output         %TEMP%/dsh-{subprocess,spill,acl-skill,shell,
 *                         workspace-changes}-* directories whose content
 *                         mentions the session id (there is no
 *                         spill service call: those directories are keyed by
 *                         ephemeral run ids, so content is the only attribution)
 *   - subagents           child sessions whose header.parentSession === id
 *
 * Pipeline per session (descendants first):
 *   1. refuse while an agent still owns the session (ctx.get('agents')): live
 *      work is the only hard refusal. A session that is merely resident in the
 *      live store — opened at some point, window since navigated away — is NOT
 *      refused any more;
 *   2. flush the resident session so the log is complete on disk;
 *   3. remove the log directory (sweep, drop the cache row, sweep twice more:
 *      the dispose path may be mid-flight and re-create a directory);
 *   4. verify the log is gone — only then strip the workspace accounting,
 *      verify the accounting is clean too, evict the resident object when no
 *      agent owns it, and sweep the tool-output temp directories whose content
 *      mentions the session id.
 *
 * Besides purging, the plugin can REDACT a session in place: secret values
 * (and/or value prefixes) are masked inside the zstd log with the exact
 * frame layout preserved — see the "in-place redaction" section below.
 *
 * Every filesystem operation is Node `fs` (no shell), every candidate path is
 * proven to live inside the sessions root, and symbolic links are refused
 * rather than followed.
 *
 * Fetch surface (registered on `ctx.connection.fetch`, so DSH authenticates the
 * caller and admits only an owner Peer; no custom trust layer):
 *   GET  /api/session-purge/list             → every known session with metadata;
 *                                               also finishes deferred purges first
 *   POST /api/session-purge/delete           → { sessionId } → permanent purge
 *   POST /api/session-purge/delete-workspace → { workspaceId } → whole workspace
 *   POST /api/session-purge/redact           → { sessionId, secrets?, prefixes? } → in-place masking
 *
 * @module dsh-session-purge
 */
import { readdir, rm, stat, lstat, readFile, writeFile, rename, mkdir, chmod } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'

export const name = 'dsh-session-purge'

/** All services are optional: the plugin must load in terminal-only profiles. */
export const inject = []

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
/**
 * 桥接自建的会话 id（qq-bridge）：`qqb-p-<QQ号>-<hex32>`。
 * 不是 UUID，但落在同一套 `<home>/sessions/<projectKey>/<id>/` 布局里，
 * 所以删除路径必须认它。模式仍然只含数字/十六进制，不会引入路径穿越。
 */
const BRIDGE_SESSION_ID = 'qqb-[a-z0-9]+-\\d+-[0-9a-f]{32}'
const SESSION_ID_RE = new RegExp(`^(session-)?${UUID}$|^${BRIDGE_SESSION_ID}$`, 'i')
const BARE_UUID_RE = new RegExp(`^${UUID}$`, 'i')

/** Depth guard for the subagent cascade (the tree is shallow in practice). */
const MAX_CASCADE_DEPTH = 8

class PurgeError extends Error {
  constructor(message, status = 500, messageEn = undefined) {
    super(message)
    this.status = status
    // The host ships both languages; the client picks `reasonEn` when its
    // interface language is English. `reason` stays the Chinese source of truth.
    this.messageEn = typeof messageEn === 'string' && messageEn !== '' ? messageEn : message
  }
}
// Bilingual fragments for errors that aggregate several cleanup problems. The
// Chinese side keeps the existing `reason` wording; the English side feeds
// `reasonEn` so deep details are translated too, not just the outer sentence.
const issue = (zh, en) => ({ zh, en })
const issueText = (issues, lang) => issues.map((entry) => entry[lang]).join(lang === 'en' ? '; ' : '；')

// --- paths -------------------------------------------------------------------

/** Resolve the Harness home exactly like application boot does. */
function dshHome(ctx) {
  const homePath = ctx.get('dshHomePath')
  if (typeof homePath === 'function') {
    try {
      const value = homePath()
      if (typeof value === 'string' && value.length > 0) return value
    } catch { /* fall through to the environment */ }
  }
  const configured = process.env.DSH_HOME
  if (typeof configured === 'string' && configured.trim().length > 0) return configured.trim()
  return join(homedir(), '.dsh')
}

/** Both id spellings a UUID-backed store may use: `<uuid>` and `session-<uuid>`. */
function idVariants(sessionId) {
  // Validation is case-insensitive but the session stores and the accounting
  // keys are not, so every variant is derived from the lowercased id. The exact
  // spelling passed in stays last for the on-disk directory index, whose keys
  // are whatever the filesystem shows.
  const raw = String(sessionId)
  const normalized = raw.toLowerCase()
  const variants = new Set([normalized])
  if (normalized.startsWith('session-')) {
    const bare = normalized.slice('session-'.length)
    if (BARE_UUID_RE.test(bare)) variants.add(bare)
  } else if (BARE_UUID_RE.test(normalized)) {
    variants.add(`session-${normalized}`)
  }
  variants.add(raw)
  return [...variants]
}

/** Whether `candidate` resolves inside `root` (defence in depth). */
function isInside(root, candidate) {
  const base = resolve(root)
  const full = resolve(candidate)
  return full === base || full.startsWith(base + sep)
}

/** Every on-disk directory owned by one session id, across project buckets. */
async function locateSessionDirs(home, sessionId) {
  const root = join(home, 'sessions')
  let projects
  try {
    projects = await readdir(root, { withFileTypes: true })
  } catch (error) {
    if (error?.code === 'ENOENT') return []
    throw error
  }
  const found = []
  for (const project of projects) {
    if (!project.isDirectory()) continue
    for (const variant of idVariants(sessionId)) {
      const candidate = join(root, project.name, variant)
      if (!isInside(root, candidate)) continue
      let info
      try {
        info = await lstat(candidate)
      } catch { continue }
      if (info.isSymbolicLink()) throw new PurgeError(`refusing to delete through symbolic link "${candidate}"`)
      if (info.isDirectory() && !found.includes(candidate)) found.push(candidate)
    }
  }
  return found
}

/**
 * `readdir(…, { withFileTypes: true })` or `undefined` when the path is gone.
 * The returned dirents already carry the type, which is why no caller of this
 * helper needs a second `lstat` just to tell a directory from a link.
 */
async function readdirDirents(path) {
  try {
    return await readdir(path, { withFileTypes: true })
  } catch {
    return undefined
  }
}

/** A fixed pool of `limit` workers pulling the next index off a shared cursor. */
async function mapLimit(items, limit, worker) {
  const results = new Array(items.length)
  let cursor = 0
  const run = async () => {
    while (cursor < items.length) {
      const index = cursor++
      results[index] = await worker(items[index], index)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run))
  return results
}

/** Subdirectories walked concurrently while measuring; the work is I/O-bound. */
const WALK_CONCURRENCY = 8

/**
 * Recursive size; symbolic links are measured as links, never followed, and
 * subdirectories are walked through a bounded worker pool — a serial walk costs
 * one awaited `lstat` per entry, which is pure latency on a large session tree.
 */
async function directorySize(root) {
  let info
  try {
    info = await lstat(root)
  } catch { return 0 }
  if (info.isSymbolicLink()) return info.size
  if (!info.isDirectory()) return info.size
  const entries = await readdirDirents(root)
  if (entries === undefined) return 0
  const sizes = await mapLimit(entries, WALK_CONCURRENCY, (entry) => directorySize(join(root, entry.name)))
  let total = 0
  for (const size of sizes) total += size
  return total
}

// --- live store --------------------------------------------------------------

const sleep = (ms) => new Promise((done) => setTimeout(done, ms))

/**
 * Breather between the log-directory `rm` retries: the dispose path can be
 * mid-flight and re-create a directory right after the previous sweep.
 */
const RM_RETRY_SETTLE_MS = 30

/** Whether the agents registry still owns a live agent for this session. */
function agentActive(ctx, sessionId) {
  const agents = ctx.get('agents')
  if (!agents || typeof agents.get !== 'function') return false
  let agent
  for (const variant of idVariants(sessionId)) {
    try {
      agent = agents.get(variant)
    } catch { agent = undefined }
    if (agent !== undefined && agent !== null) break
  }
  if (agent === undefined || agent === null) return false
  const status = typeof agent.status === 'string' ? agent.status : undefined
  // `status` is not part of the declared `Agent` interface (which carries only
  // `id`), but the shipped `dsh-agent-loop` Agent exposes it as a getter
  // ('idle' | 'running') and `dsh-agent` itself reads it the same way. An
  // unknown status is treated as running on purpose: refusing a delete is
  // recoverable, deleting a live session is not.
  if (status === undefined) return true
  return status !== 'idle'
}

/**
 * Durability barrier before deletion: `ctx.sessions.flush(session)` is the
 * documented checkpoint ("Flush durable state") — every persistence listener
 * settles before this call resolves, so the on-disk log is complete when the
 * sweep removes it.
 */
async function quiesceLive(ctx, sessionId) {
  const sessions = ctx.get('sessions')
  if (!sessions) return { flushed: false }
  let flushed = false
  for (const variant of idVariants(sessionId)) {
    let session
    try {
      session = typeof sessions.get === 'function' ? sessions.get(variant) : undefined
    } catch { session = undefined }
    if (session === undefined || session === null) continue
    if (typeof sessions.flush === 'function') {
      try {
        await sessions.flush(session)
        flushed = true
      } catch { /* deletion proceeds; the sweep below removes the files */ }
    }
  }
  return { flushed }
}

/**
 * Drop a purged session's resident object from the live store, so the list
 * stops showing a ghost row (exists=false, no title) until the next host
 * restart. Conservative: the eviction fires only when the agents registry
 * holds NO agent object for the session — an idle agent still owns its
 * session and the ghost stays until restart. Returns whether anything was
 * evicted.
 */
function evictResident(ctx, sessionId) {
  const sessions = ctx.get('sessions')
  const store = sessions && sessions.store
  if (!store || typeof store.delete !== 'function') return false
  const agents = ctx.get('agents')
  if (agents && typeof agents.get === 'function') {
    for (const variant of idVariants(sessionId)) {
      let agent
      try { agent = agents.get(variant) } catch { agent = undefined }
      if (agent !== undefined && agent !== null) return false
    }
  }
  let evicted = false
  for (const variant of idVariants(sessionId)) {
    try {
      if (store.has(variant)) {
        store.delete(variant)
        evicted = true
      }
    } catch { /* best-effort */ }
  }
  return evicted
}

// --- persistence metadata ----------------------------------------------------

/**
 * The host's own view of one session: whether persistence knows it and where
 * its artifact lives. The reported location lets deletion fail closed on a
 * layout change instead of deleting nothing and reporting success.
 */
async function sessionSnapshot(ctx, sessionId) {
  const persistence = ctx.get('sessionPersistence')
  if (!persistence || typeof persistence.stat !== 'function') return { known: false }
  for (const variant of idVariants(sessionId)) {
    try {
      const snapshot = await persistence.stat(variant)
      if (!snapshot) continue
      const path = snapshot.location?.path
      return { known: true, location: typeof path === 'string' ? path : undefined }
    } catch (error) {
      // A format refusal still names the raw artifact it refused.
      const path = error?.location?.path
      if (typeof path === 'string') return { known: true, location: path }
    }
  }
  return { known: false }
}

// --- storage domains ---------------------------------------------------------

/**
 * Live in-memory authority, split in two because the delete pipeline needs the
 * halves at different moments: projection rows are cheap to drop and a
 * mid-flight dispose may repopulate one (so they are stripped before AND after
 * the log is verified gone), while the workspace accounting is touched only
 * after that verify — a half-deleted session must not fall out of its group.
 */

/** Projection-cache rows of one session; returns the number of rows dropped. */
async function stripProjectionRows(ctx, sessionId) {
  const storageDomain = ctx.get('storageDomain')
  let projRows = 0
  if (!storageDomain || typeof storageDomain.get !== 'function') return projRows
  const proj = storageDomain.get('session_projcache')
  if (proj && typeof proj.table === 'function') {
    try {
      const table = proj.table('sessions')
      for (const variant of idVariants(sessionId)) {
        if (table.get(variant) !== undefined) {
          await table.delete(variant)
          projRows++
        }
      }
    } catch { /* domain closed or table absent: nothing to clean */ }
  }
  return projRows
}

/**
 * Workspace membership plus archive/pin lists; returns the number of refs dropped.
 *
 * Membership is written straight through the domain: the registry offers no
 * "remove an already-gone session" call that does not also re-filter the
 * record's other members (`detachSession` prunes by candidate match), so the
 * direct write is the safer half even though the registry's entity snapshot
 * only refreshes on its next own mutation.
 *
 * The archive/pin sets are global state the registry keeps an in-memory copy
 * of. A direct `global.set` would leave that copy stale, and the next
 * pin/archive write (which serializes `this.state`) would resurrect the
 * purged ids. So those two lists go through `unarchiveSession` /
 * `unpinSession` when the service is live (both are removal-only and need no
 * session-existence check); a direct pass afterwards still sweeps entries the
 * registry snapshot did not know about, and is the whole implementation on a
 * profile without the service.
 */
async function stripWorkspaceRefs(ctx, sessionId) {
  const storageDomain = ctx.get('storageDomain')
  let wsRefs = 0
  if (!storageDomain || typeof storageDomain.get !== 'function') return wsRefs
  const ws = storageDomain.get('workspace')
  if (!ws || typeof ws.table !== 'function') return wsRefs
  const variants = idVariants(sessionId)
  try {
    const table = ws.table('workspaces')
    for (const [workspaceId, record] of table.entries()) {
      if (record && Array.isArray(record.sessionIds) && record.sessionIds.some((id) => variants.includes(id))) {
        await table.put(workspaceId, {
          ...record,
          sessionIds: record.sessionIds.filter((id) => !variants.includes(id)),
        })
        wsRefs++
      }
    }
  } catch { /* unit closed */ }

  const archived = []
  const pinned = []
  try {
    const global = ws.global
    if (global && typeof global.get === 'function') {
      const state = global.get()
      if (state) {
        for (const id of variants) {
          if (Array.isArray(state.archivedSessionIds) && state.archivedSessionIds.includes(id)) archived.push(id)
          if (Array.isArray(state.pinnedSessionIds) && state.pinnedSessionIds.includes(id)) pinned.push(id)
        }
        if (archived.length > 0) wsRefs++
        if (pinned.length > 0) wsRefs++
      }
    }
  } catch { /* no global slot */ }

  const registry = ctx.get('workspaceRegistry')
  if (registry && typeof registry.unarchiveSession === 'function') {
    for (const id of archived) {
      try { await registry.unarchiveSession(id) } catch { /* not started; the direct pass below still sweeps the domain */ }
    }
  }
  if (registry && typeof registry.unpinSession === 'function') {
    for (const id of pinned) {
      try { await registry.unpinSession(id) } catch { /* same */ }
    }
  }

  // Direct pass: only entries still there. When the registry handled an id
  // this is a no-op; when it did not know it, its snapshot is already clean,
  // so removing the domain entry here cannot be resurrected.
  if (archived.length > 0 || pinned.length > 0) {
    try {
      const global = ws.global
      if (global && typeof global.get === 'function' && typeof global.set === 'function') {
        const state = global.get()
        if (state) {
          const next = { ...state }
          let touched = false
          for (const key of ['archivedSessionIds', 'pinnedSessionIds']) {
            if (Array.isArray(state[key]) && state[key].some((id) => variants.includes(id))) {
              next[key] = state[key].filter((id) => !variants.includes(id))
              touched = true
            }
          }
          if (touched) await global.set(next)
        }
      }
    } catch { /* no global slot */ }
  }
  return wsRefs
}

/**
 * Read the workspace registry document. Returns `{ state, error }`: `state` is
 * `undefined` when the document is absent (ENOENT — a legitimate empty
 * history), and a present-but-unparseable document returns its `error` so the
 * callers can report it instead of silently treating it as absent. Every
 * file-level accounting pass goes through this pair so the parse and the
 * atomic rewrite have exactly one implementation.
 */
async function readWorkspaceRegistry(home) {
  try {
    return { state: JSON.parse(await readFile(join(home, 'storages', 'workspace.json'), 'utf8')) }
  } catch (error) {
    return { state: undefined, error: error?.code === 'ENOENT' ? undefined : error }
  }
}

/** Every session id the workspace registry document mentions. */
function registryReferences(state) {
  const referenced = [
    ...(Array.isArray(state?.global?.archivedSessionIds) ? state.global.archivedSessionIds : []),
    ...(Array.isArray(state?.global?.pinnedSessionIds) ? state.global.pinnedSessionIds : []),
  ]
  for (const record of Object.values(state?.tables?.workspaces ?? {})) {
    if (Array.isArray(record?.sessionIds)) referenced.push(...record.sessionIds)
  }
  return referenced
}

/**
 * Guard for registry rewrites. The document is never constructed here —
 * callers edit what `readWorkspaceRegistry` returned and this writes it back
 * verbatim — so a rewrite can only hurt when the document read is not a
 * workspace registry at all. The host stamps the whole-unit document with a
 * `unit: { name, version }` header and its `parse()` refuses at domain open
 * anything whose header is foreign or whose version differs, so a verbatim
 * rewrite of an unrecognized document would brick the next start.
 * Refused: a `unit` header naming another unit or carrying a non-numeric
 * version, and a document with neither a global slot nor a workspaces table.
 * Allowed: a headerless document (the legacy format — the running host has
 * already accepted whatever is on disk, since the domain opens before any
 * purge can run) and any well-formed `workspace` stamp, which is preserved
 * untouched so the host keeps accepting the file.
 */
function registryEditProblem(state) {
  if (!state || typeof state !== 'object' || Array.isArray(state)) return issue('注册表文档不是对象', 'the registry document is not an object')
  if (state.unit !== undefined) {
    const unit = state.unit
    const ok = !!unit && typeof unit === 'object' && !Array.isArray(unit) && unit.name === 'workspace' && typeof unit.version === 'number' && Number.isFinite(unit.version)
    if (!ok) return issue(`unit 版本头不是 workspace 文档：${JSON.stringify(unit)?.slice(0, 80)}`, `the unit header is not a workspace document: ${JSON.stringify(unit)?.slice(0, 80)}`)
  }
  const hasGlobal = state.global !== undefined && state.global !== null
  const hasTable = state.tables !== undefined && state.tables !== null && typeof state.tables === 'object' && !Array.isArray(state.tables) && typeof state.tables.workspaces === 'object' && state.tables.workspaces !== null
  if (!hasGlobal && !hasTable) return issue('注册表文档既无 global 槽也无 workspaces 表', 'the registry document has neither a global slot nor a workspaces table')
  return undefined
}

/** Rewrite the registry through a same-directory staging file + rename. */
async function writeWorkspaceRegistry(home, state) {
  const problem = registryEditProblem(state)
  if (problem) return { problem }
  const registry = join(home, 'storages', 'workspace.json')
  // A unique staging name keeps two overlapping routes from truncating each
  // other's half-written document; cleanup mirrors the tombstone writer.
  const staging = `${registry}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.dsh-session-purge.tmp`
  try {
    await writeFile(staging, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
    await rename(staging, registry)
  } finally {
    await rm(staging, { force: true }).catch(() => {})
  }
  return {}
}

/**
 * File-level belt-and-braces, always run after the storage-domain pass:
 * projection-cache files are removed outright (the in-memory authority has
 * already dropped the row, so the backing file must go too), and any
 * reference still present in the registry document is scrubbed through a
 * same-directory rename so a reader never observes a torn document.
 * Failures here are not fatal — `verifyAccountingClean` decides that.
 */
async function stripStorageFiles(home, sessionId) {
  const variants = idVariants(sessionId)
  let projRows = 0
  let wsRefs = 0
  for (const variant of variants) {
    const file = join(home, 'storages', 'session_projcache', 'sessions', `${variant}.json`)
    try {
      await stat(file)
      await rm(file, { force: true })
      projRows++
    } catch { /* absent */ }
  }
  const { state } = await readWorkspaceRegistry(home)
  if (state === undefined) return { projRows, wsRefs, problems: [] }
  const drop = (ids) => {
    const next = ids.filter((id) => !variants.includes(id))
    wsRefs += ids.length - next.length
    return next
  }
  if (Array.isArray(state?.global?.archivedSessionIds)) state.global.archivedSessionIds = drop(state.global.archivedSessionIds)
  if (Array.isArray(state?.global?.pinnedSessionIds)) state.global.pinnedSessionIds = drop(state.global.pinnedSessionIds)
  const workspaces = state?.tables?.workspaces
  if (workspaces && typeof workspaces === 'object') {
    for (const record of Object.values(workspaces)) {
      if (Array.isArray(record?.sessionIds)) record.sessionIds = drop(record.sessionIds)
    }
  }
  const problems = []
  if (wsRefs > 0) {
    const { problem } = await writeWorkspaceRegistry(home, state)
    if (problem) problems.push(issue(`工作区注册表拒绝改写：${problem.zh}`, `workspace registry rewrite refused: ${problem.en}`))
  }
  return { projRows, wsRefs, problems }
}

/**
 * Post-condition check for the accounting pass: after both the storage-domain
 * and the file-level cleanup, no projection row/file and no registry
 * reference (workspace membership, archive list, pin list) may survive.
 * Any survivor is reported so the caller can surface an error — the logs are
 * already gone at this point, so a retry simply re-runs the accounting pass.
 */
async function verifyAccountingClean(ctx, home, sessionId) {
  const variants = idVariants(sessionId)
  const problems = []
  const storageDomain = ctx.get('storageDomain')
  if (storageDomain && typeof storageDomain.get === 'function') {
    try {
      const proj = storageDomain.get('session_projcache')
      const table = proj && typeof proj.table === 'function' ? proj.table('sessions') : undefined
      for (const variant of variants) {
        try {
          if (table && table.get(variant) !== undefined) problems.push(issue(`投影缓存行仍在：${variant}`, `projection cache row still present: ${variant}`))
        } catch { /* table closed: the file check below still applies */ }
      }
    } catch { /* domain closed */ }
  }
  for (const variant of variants) {
    const file = join(home, 'storages', 'session_projcache', 'sessions', `${variant}.json`)
    try {
      await stat(file)
      problems.push(issue(`投影缓存文件仍在：${file}`, `projection cache file still present: ${file}`))
    } catch { /* gone, as it should be */ }
  }
  const { state, error } = await readWorkspaceRegistry(home)
  if (error) problems.push(issue(`工作区注册表无法解析：${join(home, 'storages', 'workspace.json')}`, `workspace registry cannot be parsed: ${join(home, 'storages', 'workspace.json')}`))
  else if (state !== undefined) {
    const referenced = registryReferences(state)
    for (const variant of variants) if (referenced.includes(variant)) problems.push(issue(`工作区记账仍引用：${variant}`, `workspace accounting still references: ${variant}`))
  }
  return problems
}

/**
 * Whether any accounting layer still references the session, independent of a
 * log directory. This is what an idempotent delete reports as `existed` for a
 * row that lives only in the projection cache or the registry.
 */
async function accountingPresent(ctx, home, sessionId) {
  const variants = idVariants(sessionId)
  const mentions = (ids) => Array.isArray(ids) && ids.some((id) => variants.includes(id))
  const storageDomain = ctx.get('storageDomain')
  if (storageDomain && typeof storageDomain.get === 'function') {
    try {
      const proj = storageDomain.get('session_projcache')
      const table = proj && typeof proj.table === 'function' ? proj.table('sessions') : undefined
      for (const variant of variants) {
        if (table && typeof table.get === 'function' && table.get(variant) !== undefined) return true
      }
    } catch { /* domain closed */ }
    try {
      const ws = storageDomain.get('workspace')
      const table = ws && typeof ws.table === 'function' ? ws.table('workspaces') : undefined
      for (const [, record] of table?.entries?.() ?? []) if (mentions(record?.sessionIds)) return true
      const state = ws?.global?.get?.()
      if (mentions(state?.archivedSessionIds) || mentions(state?.pinnedSessionIds)) return true
    } catch { /* domain closed */ }
  }
  for (const variant of variants) {
    try {
      await stat(join(home, 'storages', 'session_projcache', 'sessions', `${variant}.json`))
      return true
    } catch { /* absent */ }
  }
  const { state } = await readWorkspaceRegistry(home)
  if (state !== undefined && registryReferences(state).some((id) => variants.includes(id))) return true
  return false
}

// --- session graph -----------------------------------------------------------

/**
 * Every logical session the host knows, live-preferred.
 *
 * `ctx.sessionQuery.listSessions()` is the host's unified corpus (the same
 * read the native Session list uses) and reports whether each id is live, so
 * the panel no longer reaches into `sessions.store`. Profiles without that
 * service fall back to the public store plus the persistence header list.
 *
 * The return shape is intentionally small: `{ header, live }` is all the
 * listing, the subagent graph, and the client's resident badge need.
 */
async function sessionRecords(ctx) {
  const query = ctx.get('sessionQuery')
  if (query && typeof query.listSessions === 'function') {
    try {
      return (await query.listSessions())
        .filter((record) => record?.header && typeof record.header.id === 'string')
        .map((record) => ({ header: record.header, live: record.live === true }))
    } catch { /* fall through to the public services */ }
  }

  const records = new Map()
  const sessions = ctx.get('sessions')
  if (sessions && typeof sessions.list === 'function') {
    try {
      for (const session of sessions.list()) {
        const header = session?.header
        if (header && typeof header.id === 'string') records.set(header.id, { header, live: true })
      }
    } catch { /* ignore */ }
  }
  const persistence = ctx.get('sessionPersistence')
  if (persistence && typeof persistence.list === 'function') {
    try {
      for (const item of await persistence.list()) {
        const header = item?.header ?? item
        if (header && typeof header.id === 'string' && !records.has(header.id)) {
          records.set(header.id, { header, live: false })
        }
      }
    } catch { /* ignore */ }
  }
  return [...records.values()]
}

/** parentId → childIds from the live-preferred session corpus. */
async function childMap(ctx, records) {
  const map = new Map()
  const add = (header) => {
    if (!header || typeof header.id !== 'string') return
    const parent = header.parentSession
    if (typeof parent !== 'string' || parent.length === 0) return
    const list = map.get(parent) ?? []
    if (!list.includes(header.id)) list.push(header.id)
    map.set(parent, list)
  }
  for (const record of records ?? await sessionRecords(ctx)) add(record?.header)
  return map
}

/**
 * Root first, then descendants breadth-first (deletion runs in reverse).
 * `truncated` is exact, not a guess: it is set only when a child edge was
 * actually left untraversed because the depth ceiling cut the walk. A merely
 * non-empty frontier proves nothing — its nodes may simply have no children.
 *
 * `map` lets a caller that walks several trees in one operation (a workspace
 * delete) read the session graph ONCE instead of re-listing every header per
 * member. Reusing a snapshot is safe here: deleting logs never re-parents a
 * session, and a member already covered by an earlier tree is skipped by the
 * caller's own visited set.
 */
async function cascadeOrder(ctx, rootId, map) {
  const tree = map ?? await childMap(ctx)
  const order = [rootId]
  const seen = new Set([rootId])
  let frontier = [rootId]
  for (let depth = 0; depth < MAX_CASCADE_DEPTH && frontier.length > 0; depth++) {
    const next = []
    for (const parent of frontier) {
      for (const child of tree.get(parent) ?? []) {
        if (seen.has(child)) continue
        seen.add(child)
        order.push(child)
        next.push(child)
      }
    }
    frontier = next
  }
  const truncated = frontier.some((parent) => (tree.get(parent) ?? []).some((child) => !seen.has(child)))
  return { order, truncated }
}

/**
 * Refuse a whole cascade before its first irreversible delete when any session
 * in it is still running. `purgeOne` keeps its own per-node check as the second
 * line, but by then the deeper nodes of the same tree (deleted first) would be
 * gone: the 409 must not be destructive.
 */
function assertCascadeIdle(ctx, order) {
  const running = order.filter((id) => agentActive(ctx, id))
  if (running.length === 0) return
  const shown = running.slice(0, 5).join('、')
  const shownEn = running.slice(0, 5).join(', ')
  const extra = running.length > 5 ? ` 等 ${running.length} 个` : ''
  const extraEn = running.length > 5 ? ` (+${running.length - 5} more)` : ''
  throw new PurgeError(
    `会话或子代理正在运行（有任务进行中），请先停止后再删除：${shown}${extra}`,
    409,
    `A session or subagent is still running; stop it before deleting: ${shownEn}${extraEn}`,
  )
}

/** Titles and archive flags from the projection cache + workspace registry. */
async function catalogSnapshot(ctx) {
  const titles = new Map()
  const archived = new Set()
  const groups = new Map()
  const workspaceIds = new Map()
  const storageDomain = ctx.get('storageDomain')
  if (storageDomain && typeof storageDomain.get === 'function') {
    try {
      const proj = storageDomain.get('session_projcache')
      const table = proj && typeof proj.table === 'function' ? proj.table('sessions') : undefined
      for (const [id, record] of table?.entries() ?? []) {
        const rows = record?.rows ?? record?.values?.rows
        const title = rows?.title?.val
        if (typeof title === 'string' && title.length > 0) titles.set(id, title)
      }
    } catch { /* ignore */ }
    try {
      const ws = storageDomain.get('workspace')
      const table = ws && typeof ws.table === 'function' ? ws.table('workspaces') : undefined
      for (const [workspaceId, record] of table?.entries() ?? []) {
        const name = record?.title ?? record?.name ?? workspaceId
        for (const id of record?.sessionIds ?? []) {
          groups.set(id, name)
          workspaceIds.set(id, workspaceId)
        }
      }
      const state = ws?.global?.get?.()
      for (const id of state?.archivedSessionIds ?? []) archived.add(id)
    } catch { /* ignore */ }
  }
  return { titles, archived, groups, workspaceIds }
}

/**
 * One pass over the sessions root: every on-disk directory keyed by its id
 * spelling. Symbolic links are skipped — listing never deletes, and the
 * purge/redact paths re-locate with explicit symlink refusal.
 */
async function indexSessionDirs(home) {
  const root = join(home, 'sessions')
  let projects
  try {
    projects = await readdir(root, { withFileTypes: true })
  } catch (error) {
    if (error?.code === 'ENOENT') return new Map()
    throw error
  }
  const index = new Map()
  for (const project of projects) {
    if (!project.isDirectory()) continue
    const bucket = join(root, project.name)
    let entries
    try {
      entries = await readdir(bucket, { withFileTypes: true })
    } catch { continue }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const dirs = index.get(entry.name) ?? []
      dirs.push(join(bucket, entry.name))
      index.set(entry.name, dirs)
    }
  }
  return index
}

/** All sessions known to the host, for the settings panel. */
async function listSessions(ctx, home) {
  const [records, catalog, dirIndex] = await Promise.all([sessionRecords(ctx), catalogSnapshot(ctx), indexSessionDirs(home)])
  const headers = new Map(records.map((record) => [record.header.id, record.header]))
  const liveIds = new Set(records.filter((record) => record.live).map((record) => record.header.id))
  // Titles come from the projection-cache SERVICE when it can answer for this
  // header (`checkpointRowsForHeader` validates the stored record's identity
  // and Session format version), and from the raw domain record only for rows
  // the service cannot claim (a cache-only residue carries no header). The raw
  // read is the fallback, not the primary: a cache layout change must not
  // silently blank every title in the panel.
  const projectionCache = ctx.get('sessionProjectionCache')
  if (projectionCache && typeof projectionCache.checkpointRowsForHeader === 'function') {
    for (const [id, header] of headers) {
      try {
        const rows = projectionCache.checkpointRowsForHeader(header)
        const title = rows?.title?.val
        if (typeof title === 'string' && title.length > 0) catalog.titles.set(id, title)
      } catch { /* cache not ready: keep the domain-derived title */ }
    }
  }
  const ids = new Set(headers.keys())
  for (const id of catalog.titles.keys()) ids.add(id)
  // A directory can outlive both its header and its projection row (partial
  // delete, crash): surface it so the panel can still remove the residue. An
  // id already known under the other spelling is not listed twice.
  for (const id of dirIndex.keys()) {
    if (!SESSION_ID_RE.test(id)) continue
    if (idVariants(id).some((variant) => ids.has(variant))) continue
    ids.add(id)
  }

  const entries = []
  for (const id of ids) {
    const header = headers.get(id) ?? {}
    entries.push({ id, header, dirs: idVariants(id).flatMap((variant) => dirIndex.get(variant) ?? []) })
  }

  // Sizes first come from the persistence store's own snapshots (one `list`
  // call), which reports the stored log size without walking the tree. Only
  // rows the store does not know — cache-only and disk-only residue — are
  // measured by walking their directories. The walk keeps the previous shape:
  // one flat pool bounds concurrency across rows instead of serialising rows.
  const storedSizes = new Map()
  const persistence = ctx.get('sessionPersistence')
  if (persistence && typeof persistence.list === 'function') {
    try {
      for (const snapshot of await persistence.list()) {
        const id = snapshot?.header?.id
        const size = snapshot?.sizeBytes
        if (typeof id === 'string' && typeof size === 'number' && Number.isFinite(size)) storedSizes.set(id, size)
      }
    } catch { /* fall back to walking every directory */ }
  }
  const jobs = []
  for (const [rowIndex, entry] of entries.entries()) {
    if (storedSizes.has(entry.id)) continue
    for (const dir of entry.dirs) jobs.push({ rowIndex, dir })
  }
  const jobSizes = await mapLimit(jobs, WALK_CONCURRENCY, (job) => directorySize(job.dir))
  const totals = entries.map((entry) => storedSizes.get(entry.id) ?? 0)
  for (const [index, job] of jobs.entries()) totals[job.rowIndex] += jobSizes[index]

  const rows = entries.map((entry, index) => {
    const { id, header, dirs } = entry
    return {
      id,
      title: catalog.titles.get(id) ?? null,
      cwd: typeof header.cwd === 'string' ? header.cwd : null,
      workspace: catalog.groups.get(id) ?? null,
      workspaceId: catalog.workspaceIds.get(id) ?? null,
      origin: typeof header.origin === 'string' ? header.origin : null,
      parentSession: typeof header.parentSession === 'string' ? header.parentSession : null,
      createdAt: typeof header.createdAt === 'number' ? header.createdAt : null,
      archived: catalog.archived.has(id),
      running: agentActive(ctx, id),
      open: liveIds.has(id),
      headered: headers.has(id),
      exists: dirs.length > 0,
      sizeBytes: totals[index],
    }
  })
  rows.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))
  return rows
}

// --- core purge --------------------------------------------------------------

/**
 * Fail closed when the host's own log location cannot be accounted for by the
 * directories about to be removed: a changed layout must refuse, not clean the
 * accounting and report success while the log survives. Hosts without
 * `sessionPersistence.stat()` (and sessions not yet materialized) report no
 * location and keep the previous behaviour.
 */
function assertLogLocatable(home, dirs, location) {
  if (location === undefined) return
  if (!isInside(join(home, 'sessions'), location)) {
    throw new PurgeError(`会话日志不在预期目录内，宿主布局可能已变化，已拒绝删除：${location}`, 503,
      `The session log is outside the expected directory (the host layout may have changed); deletion refused: ${location}`)
  }
  if (!dirs.some((dir) => isInside(dir, location))) {
    throw new PurgeError(`无法定位会话日志所在目录，宿主布局可能已变化，已拒绝删除：${location}`, 503,
      `Could not locate the session log directory (the host layout may have changed); deletion refused: ${location}`)
  }
}

/** Purge one session (no cascade); the caller orders the cascade. */
async function purgeOne(ctx, home, sessionId, report) {
  // The only hard refusal: live work. A session that is merely resident in
  // the live store (opened some time, window since navigated away) is safe
  // to delete through the flush barrier below.
  if (agentActive(ctx, sessionId)) {
    throw new PurgeError(`会话正在运行（有任务进行中），请先停止后再删除：${sessionId}`, 409,
      `The session is running a task; stop it before deleting: ${sessionId}`)
  }
  const live = await quiesceLive(ctx, sessionId)

  // One locating pass; deletion is retried over the SAME known paths — the
  // dispose path may recreate a directory mid-flight, so `rm` reruns three
  // times (recreation at a different bucket is impossible: buckets derive
  // from the session's fixed cwd). A final locate verifies nothing survived.
  const dirs = await locateSessionDirs(home, sessionId)
  const snapshot = await sessionSnapshot(ctx, sessionId)
  assertLogLocatable(home, dirs, snapshot.location)
  const existed = dirs.length > 0 || snapshot.known || await accountingPresent(ctx, home, sessionId)
  const sizes = await mapLimit(dirs, WALK_CONCURRENCY, directorySize)
  let freedBytes = 0
  for (const size of sizes) freedBytes += size
  for (const dir of dirs) await rm(dir, { recursive: true, force: true })
  const projBefore = await stripProjectionRows(ctx, sessionId)
  for (const dir of dirs) await rm(dir, { recursive: true, force: true })
  await sleep(RM_RETRY_SETTLE_MS)
  for (const dir of dirs) await rm(dir, { recursive: true, force: true })

  const remaining = await locateSessionDirs(home, sessionId)
  if (remaining.length > 0) {
    throw new PurgeError(`无法完全删除会话文件，已保留账目以便重试：${remaining.join(', ')}`, 500,
      `Could not fully delete the session files; accounting was kept so the delete can be retried: ${remaining.join(', ')}`)
  }

  const projAfter = await stripProjectionRows(ctx, sessionId)
  const wsDomainRefs = await stripWorkspaceRefs(ctx, sessionId)
  const files = await stripStorageFiles(home, sessionId)
  const projRows = projBefore + projAfter + files.projRows
  const wsRefs = wsDomainRefs + files.wsRefs

  const problems = [...files.problems, ...(await verifyAccountingClean(ctx, home, sessionId))]
  if (problems.length > 0) {
    throw new PurgeError(
      `会话日志已删除，但记账未清干净（可直接重试删除）：${issueText(problems, 'zh')}`,
      500,
      `Session logs were deleted, but accounting is not fully clean (retry the delete): ${issueText(problems, 'en')}`,
    )
  }

  // The temp-output sweep is NOT per session: `purgeTree` runs one sweep for
  // the whole cascade once every log is gone (see `sweepTreeTempOutputs`).

  const evicted = evictResident(ctx, sessionId)

  try {
    ctx.emit('api-session/removed', sessionId)
  } catch { /* notification is best-effort */ }

  report.deleted.push(sessionId)
  report.freedBytes += freedBytes
  report.projRows += projRows
  report.wsRefs += wsRefs
  report.live.push({ sessionId, ...live, evicted, existed })
  return report
}

// --- deferred residue ---------------------------------------------------------

/**
 * A successful purge can still be followed by one last host write at shutdown:
 * the resident session's projection checkpoint recreates a cache row with no
 * log. The next start then shows that row as "仅缓存记账", and the user has to
 * delete it a second time.
 *
 * The purge records the ids it completed. The first panel read of the NEXT
 * plugin instance re-runs the cleanup for those ids before listing, so the
 * second delete is automatic. `deletedAt < startedAt` is the process fence: a
 * tombstone written by the current instance is never reaped by that same
 * instance, because the host may still hold the session and write its final
 * checkpoint after the first list request.
 *
 * The file lives outside the registered storage domains on purpose: it is
 * plugin-owned maintenance state, not session content, and must survive the
 * exact shutdown race it exists to repair.
 */
const TOMBSTONE_MAX = 2000

/**
 * The deferred-delete list lives under `state/`, the category the host's own
 * home-path convention assigns to logs, indexes and ids that DSH can lose
 * without losing user work — plugin maintenance state, not session content.
 * It stays outside the registered storage domains on purpose: it must survive
 * the shutdown race it exists to repair.
 */
function tombstonesPath(home) {
  return join(home, 'state', 'dsh-session-purge', 'tombstones.json')
}

/** 0.5.29 and earlier kept the same file under `storages/`. */
function legacyTombstonesPath(home) {
  return join(home, 'storages', 'dsh-session-purge', 'tombstones.json')
}

/**
 * Copy a pre-0.5.30 tombstone file to its new home once, then retire the legacy
 * copy. Best-effort: a failed migration leaves the legacy file for the next
 * start, and a failed legacy read simply reports no legacy history.
 */
async function migrateLegacyTombstones(home) {
  const target = tombstonesPath(home)
  const legacy = legacyTombstonesPath(home)
  try {
    await stat(target)
    return false
  } catch (error) {
    if (error?.code !== 'ENOENT') return false
  }
  let text
  try {
    text = await readFile(legacy, 'utf8')
  } catch {
    return false
  }
  try {
    const parsed = JSON.parse(text)
    if (!Array.isArray(parsed?.sessions)) return false
    await mkdir(dirname(target), { recursive: true })
    const staging = `${target}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`
    try {
      await writeFile(staging, text, 'utf8')
      await rename(staging, target)
    } finally {
      await rm(staging, { force: true }).catch(() => {})
    }
    await rm(legacy, { force: true }).catch(() => {})
    return true
  } catch {
    return false
  }
}

/**
 * Read the deferred-delete list. A missing file is an empty history; a present
 * but unreadable/unparseable file is an error the caller must report instead
 * of silently clearing (clearing would lose the only record of the residue).
 * Entries without a valid id are dropped, and duplicate ids keep the first.
 */
async function readTombstones(home) {
  await migrateLegacyTombstones(home)
  const file = tombstonesPath(home)
  let text
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    return { file, entries: [], error: error?.code === 'ENOENT' ? undefined : error }
  }
  try {
    const parsed = JSON.parse(text)
    const raw = Array.isArray(parsed?.sessions) ? parsed.sessions : []
    const entries = []
    const seen = new Set()
    for (const item of raw) {
      const rawId = typeof item === 'string' ? item : item?.id
      if (typeof rawId !== 'string') continue
      // Stored ids are canonical lowercase; normalise legacy/foreign spellings
      // so the reaper looks them up in the same case-sensitive stores.
      const id = rawId.toLowerCase()
      if (!SESSION_ID_RE.test(id) || seen.has(id)) continue
      seen.add(id)
      const deletedAt = typeof item === 'object' ? Number(item?.deletedAt) : 0
      entries.push({ id, deletedAt: Number.isFinite(deletedAt) ? deletedAt : 0 })
    }
    return { file, entries }
  } catch (error) {
    return { file, entries: [], error }
  }
}

/** Atomic write of the deferred-delete list; an empty list removes the file. */
async function writeTombstones(home, entries) {
  const file = tombstonesPath(home)
  if (entries.length === 0) {
    await rm(file, { force: true })
    return
  }
  await mkdir(dirname(file), { recursive: true })
  const staging = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`
  try {
    await writeFile(staging, `${JSON.stringify({ version: 1, sessions: entries }, null, 2)}\n`, 'utf8')
    await rename(staging, file)
  } finally {
    await rm(staging, { force: true }).catch(() => {})
  }
}

/**
 * Remember ids a completed purge removed. Best-effort by design: the deletion
 * itself already succeeded, and a failed tombstone must not turn it into a
 * failed route. The cap bounds the file when a profile deletes hundreds of
 * sessions between restarts.
 */
async function rememberTombstones(home, sessionIds) {
  const unique = [...new Set((Array.isArray(sessionIds) ? sessionIds : [])
    .filter((id) => typeof id === 'string' && SESSION_ID_RE.test(id))
    .map((id) => id.toLowerCase()))]
  if (unique.length === 0) return { recorded: 0 }
  try {
    const { entries, error } = await readTombstones(home)
    if (error) {
      // Read-modify-write on a list that could not be read would silently drop
      // the ids it still holds; keep the file untouched and report instead.
      return { recorded: 0, error: `删除记录无法读取，已保留原文件：${String(error?.message ?? error).slice(0, 160)}` }
    }
    const byId = new Map(entries.map((entry) => [entry.id, entry]))
    const deletedAt = Date.now()
    for (const id of unique) byId.set(id, { id, deletedAt })
    await writeTombstones(home, [...byId.values()].slice(-TOMBSTONE_MAX))
    return { recorded: unique.length }
  } catch (error) {
    return { recorded: 0, error: String(error?.message ?? error).slice(0, 200) }
  }
}

/** The live-store object for this session, if any, across both id spellings. */
function residentSession(ctx, sessionId) {
  const sessions = ctx.get('sessions')
  if (!sessions || typeof sessions.get !== 'function') return undefined
  for (const variant of idVariants(sessionId)) {
    try {
      const session = sessions.get(variant)
      if (session !== undefined && session !== null) return session
    } catch { /* store not ready */ }
  }
  return undefined
}

/**
 * Finish the purges recorded by a previous plugin instance. Only ids older
 * than `startedAt` are candidates, so a fresh delete in this process is left
 * for the next restart — exactly the point at which its shutdown checkpoint
 * may have recreated the cache row.
 *
 * The candidate is cleared when no log dir, accounting row/file, or live-store
 * object mentions it. Otherwise the normal `purgeOne` pipeline runs again and
 * the tombstone is kept if the object survived (an idle agent still owns it)
 * or the cleanup failed. `retry` means the caller should NOT mark housekeeping
 * complete: a later list request may succeed once services are ready.
 */
async function reapTombstones(ctx, home, startedAt) {
  const result = { checked: 0, cleaned: 0, removed: 0, remaining: 0, problems: [], retry: false }
  const { entries, error } = await readTombstones(home)
  if (error) {
    result.remaining = entries.length
    result.problems.push(`删除记录无法读取：${String(error?.message ?? error).slice(0, 160)}`)
    result.retry = true
    return result
  }
  const eligible = entries.filter((entry) => entry.deletedAt < startedAt)
  if (eligible.length === 0) return result
  // Do not clear a tombstone before the live-store reader exists: the cache
  // row may still be loaded from disk later in startup.
  if (!ctx.get('sessions') && !ctx.get('sessionQuery')) {
    result.remaining = eligible.length
    result.problems.push('会话服务尚未就绪，稍后重试')
    result.retry = true
    return result
  }

  const kept = entries.filter((entry) => entry.deletedAt >= startedAt)
  // `remaining` describes eligible tombstones this pass could not finish; a
  // fresh deletion in this process is deliberately deferred, not a failure.
  let unresolved = 0
  for (const entry of eligible) {
    result.checked++
    const { id } = entry
    if (agentActive(ctx, id)) {
      kept.push(entry)
      unresolved++
      result.problems.push(`${id}：仍在运行`)
      continue
    }
    let dirs
    try {
      dirs = await locateSessionDirs(home, id)
    } catch (error) {
      kept.push(entry)
      unresolved++
      result.problems.push(`${id}：${String(error?.message ?? error).slice(0, 120)}`)
      continue
    }
    let accounting
    try {
      accounting = await accountingPresent(ctx, home, id)
    } catch {
      accounting = true
    }
    if (dirs.length === 0 && !accounting && residentSession(ctx, id) === undefined) {
      result.cleaned++
      continue
    }
    const report = { sessionId: id, deleted: [], freedBytes: 0, projRows: 0, wsRefs: 0, live: [], tempSweep: [] }
    try {
      await purgeOne(ctx, home, id, report)
    } catch (error) {
      kept.push(entry)
      unresolved++
      result.problems.push(`${id}：${String(error?.message ?? error).slice(0, 160)}`)
      continue
    }
    if (residentSession(ctx, id) !== undefined) {
      kept.push(entry)
      unresolved++
      result.problems.push(`${id}：宿主仍驻留`)
      continue
    }
    result.cleaned++
    result.removed++
  }
  result.remaining = unresolved
  try {
    await writeTombstones(home, kept)
  } catch (error) {
    result.problems.push(`删除记录无法写回：${String(error?.message ?? error).slice(0, 160)}`)
    result.retry = true
  }
  if (result.problems.length > 8) result.problems.length = 8
  return result
}

// --- temp output sweep ---------------------------------------------------------

/**
 * Tool-output temp directories (`dsh-subprocess-*` — including the
 * `dsh-subprocess-launch-*` runner dirs — `dsh-spill-*`, `dsh-acl-skill-*`,
 * `dsh-workspace-changes-*`, and POSIX-only `dsh-shell-*`) keep the full
 * stdout of commands and long tool results. The `dsh-acl-skill-*` creator is
 * the Windows ACL skill sandbox (`mkdtempSync(join(tmpdir(), "dsh-acl-skill-"))`).
 * They are keyed by ephemeral run ids, not by the session uuid, so the only
 * reliable attribution is content: a run that echoed the session id (paths,
 * logs, headers) belongs to that session. Every file in a matching directory
 * is covered because one directory is one run. Files that never mention the
 * id survive — documented limitation.
 *
 * One sweep covers a whole cascade: the caller passes every id of the tree and
 * the temp tree is scanned exactly once, regardless of how many subagents the
 * parent owns.
 */
const TEMP_PREFIXES = ['dsh-subprocess-', 'dsh-spill-', 'dsh-acl-skill-', 'dsh-shell-', 'dsh-workspace-changes-']
const SWEEP_MAX_FILES = 4000
const SWEEP_MAX_TOTAL_BYTES = 512 * 1024 * 1024
const SWEEP_MAX_FILE_BYTES = 32 * 1024 * 1024
const SWEEP_MAX_DEPTH = 10

/** Read `file` as latin1 so byte-level matching needs no decoding. */
async function readTextBestEffort(file) {
  try {
    return await readFile(file, 'latin1')
  } catch {
    return null
  }
}

/**
 * Content-attributed sweep of the tool-output temp directories for one session
 * tree. Bounded by file count and total bytes so a huge temp tree can never
 * stall a delete; `budgetHit` reports when the bound was reached.
 *
 * Each candidate directory is traversed exactly once: the walk both matches the
 * ids and tallies what it read, so there is no separate file-count pass to
 * re-walk the tree the matcher just walked, and the dirent types come from
 * `readdir` instead of a second `lstat` per entry. A directory is attributed to
 * every id of the tree whose variant it mentions — one run can name a parent
 * and its subagent — so returning per-session results stays possible without a
 * second scan.
 *
 * `io.rm` exists so a test can stage the one failure the host cannot force
 * deterministically (Windows keeps a file open): a directory that cannot be
 * removed is counted in `tempSweepErrors` and the sweep continues. Refusing the
 * whole delete there would report a failure for a purge whose log and
 * accounting are already gone.
 */
const SWEEP_IO = { rm }

/**
 * Repeated deletes re-sweep the same temp tree: the archived batch calls the
 * single-session route once per id, and each call would otherwise re-read every
 * candidate file. Cache the decoded text by path + size + mtime for a short
 * window, bounded in bytes. Files touched within `SWEEP_CACHE_FRESH_MS` are
 * neither cached nor served from cache, so a rewrite that lands in the same
 * filesystem timestamp tick is still read fresh.
 */
const SWEEP_CACHE_FRESH_MS = 2000
const SWEEP_CACHE_TTL_MS = 60000
const SWEEP_CACHE_MAX_BYTES = 32 * 1024 * 1024
const sweepCache = { entries: new Map(), bytes: 0 }
function sweepCacheGet(file, info, now) {
  const hit = sweepCache.entries.get(file)
  if (hit === undefined) return undefined
  if (hit.size !== info.size || hit.mtimeMs !== info.mtimeMs || now - hit.at > SWEEP_CACHE_TTL_MS) {
    sweepCache.bytes -= hit.bytes
    sweepCache.entries.delete(file)
    return undefined
  }
  hit.at = now
  return hit.text
}
function sweepCacheSet(file, info, text, now) {
  const bytes = text.length
  if (bytes > SWEEP_CACHE_MAX_BYTES) return
  const previous = sweepCache.entries.get(file)
  if (previous !== undefined) sweepCache.bytes -= previous.bytes
  sweepCache.entries.set(file, { size: info.size, mtimeMs: info.mtimeMs, bytes, at: now, text })
  sweepCache.bytes += bytes
  while (sweepCache.bytes > SWEEP_CACHE_MAX_BYTES) {
    const oldest = sweepCache.entries.keys().next().value
    if (oldest === undefined) break
    const evicted = sweepCache.entries.get(oldest)
    sweepCache.entries.delete(oldest)
    sweepCache.bytes -= evicted.bytes
  }
}
async function sweepTempOutputs(sessionIds, { tmpRoot, io = SWEEP_IO } = {}) {
  const ids = Array.isArray(sessionIds) ? sessionIds : [sessionIds]
  const variantsOf = new Map(ids.map((id) => [id, idVariants(id)]))
  const allVariants = [...new Set([...variantsOf.values()].flat())]
  const root = resolve(tmpRoot ?? tmpdir())
  const empty = () => ({ dirs: 0, files: 0, scannedFiles: 0, budgetHit: false })
  // `dirsTotal`/`filesTotal` count every removed directory exactly once, while
  // the per-session entries attribute shared directories to EACH session that
  // mentioned them — summing those can exceed the totals, by design.
  const result = { scannedFiles: 0, budgetHit: false, dirsTotal: 0, filesTotal: 0, tempSweepErrors: 0, sessions: new Map(ids.map((id) => [id, empty()])) }
  const entries = await readdirDirents(root)
  if (entries === undefined) return result
  const candidates = []
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue
    if (!TEMP_PREFIXES.some((prefix) => entry.name.startsWith(prefix))) continue
    const dir = join(root, entry.name)
    if (isInside(root, dir)) candidates.push(dir)
  }

  // One budget for the whole sweep, shared by every candidate directory.
  const scan = { files: 0, bytes: 0, overBudget: false }
  const statFile = io.stat ?? stat
  const readText = io.readFile ?? readTextBestEffort

  /**
   * Walk one candidate, reading every file once. Returns the ids it mentions
   * and the number of files it holds (`files` counts everything the walk saw,
   * `read` only what was small enough to read under the per-file ceiling).
   */
  const scanDir = async (folder, depth) => {
    if (depth > SWEEP_MAX_DEPTH) return undefined
    const list = await readdirDirents(folder)
    if (list === undefined) return undefined
    const mentions = new Set()
    let files = 0
    let read = 0
    for (const entry of list) {
      if (scan.overBudget) return { mentions, files, read }
      if (entry.isSymbolicLink()) continue
      const p = join(folder, entry.name)
      if (entry.isDirectory()) {
        const nested = await scanDir(p, depth + 1)
        if (nested === undefined) continue
        files += nested.files
        read += nested.read
        for (const id of nested.mentions) mentions.add(id)
        continue
      }
      const info = await statFile(p).catch(() => undefined)
      if (info === undefined) continue
      files++
      if (info.size > SWEEP_MAX_FILE_BYTES) continue
      scan.files++
      scan.bytes += info.size
      if (scan.files > SWEEP_MAX_FILES || scan.bytes > SWEEP_MAX_TOTAL_BYTES) {
        scan.overBudget = true
        result.budgetHit = true
        return { mentions, files, read }
      }
      read++
      const now = Date.now()
      const mtimeMs = typeof info.mtimeMs === 'number' ? info.mtimeMs : 0
      const cacheable = now - mtimeMs >= SWEEP_CACHE_FRESH_MS
      const cached = cacheable ? sweepCacheGet(p, info, now) : undefined
      let text
      if (cached !== undefined) {
        text = cached
      } else {
        try {
          text = await readText(p)
        } catch {
          text = null
        }
        if (text !== null && cacheable) sweepCacheSet(p, info, text, now)
      }
      if (text === null) continue
      for (const variant of allVariants) {
        if (!text.includes(variant)) continue
        for (const [id, variants] of variantsOf) if (variants.includes(variant)) mentions.add(id)
      }
    }
    return { mentions, files, read }
  }

  for (const dir of candidates) {
    if (scan.overBudget) break
    const found = await scanDir(dir, 0)
    if (found === undefined || found.mentions.size === 0) continue
    try {
      await io.rm(dir, { recursive: true, force: true })
    } catch {
      // Locked/denied temp residue is not a failed purge: the session log and
      // accounting are already gone. Count it and let the report say so.
      result.tempSweepErrors++
      continue
    }
    result.dirsTotal++
    result.filesTotal += found.files
    for (const id of found.mentions) {
      const entry = result.sessions.get(id)
      entry.dirs++
      entry.files += found.files
      entry.scannedFiles += found.read
      entry.budgetHit = result.budgetHit
    }
  }
  for (const entry of result.sessions.values()) entry.scannedFiles = entry.scannedFiles || 0
  result.scannedFiles = scan.files
  return result
}

/**
 * One temp sweep for a whole cascade, folded into the delete report. Entries
 * keep the shape the client and the README describe: one row per session that
 * had output swept, omitted when nothing was found for it.
 */
async function sweepTreeTempOutputs(order, report, options) {
  if (order.length === 0) return report
  const sweep = await sweepTempOutputs(order, options)
  for (const sessionId of order) {
    const found = sweep.sessions.get(sessionId)
    if (!found) continue
    if (found.dirs === 0 && !found.budgetHit) continue
    report.tempSweep.push({ sessionId, ...found })
  }
  // The deduplicated truth for the UI note: per-session entries above may
  // double-count a directory that mentioned both a parent and its subagent.
  if (sweep.dirsTotal > 0 || sweep.budgetHit) {
    // A budget stop must survive even when the directories swept before it
    // were already attributed to sessions. Without the explicit flag the
    // client sees only a positive count and cannot tell the sweep was cut
    // short (the `dirs === 0` fallback below does not apply).
    report.tempSweepTotal = {
      dirs: sweep.dirsTotal,
      files: sweep.filesTotal,
      ...(sweep.budgetHit ? { budgetHit: true } : {}),
    }
  }
  if (sweep.tempSweepErrors > 0) report.tempSweepErrors = sweep.tempSweepErrors
  return report
}

/**
 * Purge one session tree into a shared report WITHOUT the temp sweep — the
 * sweep is the caller's job, so a workspace delete can purge many trees and
 * still scan the temp tree exactly once. `graph` forwards a session-graph
 * snapshot so a multi-tree caller lists headers once (see `cascadeOrder`).
 * Returns the visited order and whether the depth ceiling truncated it.
 */
async function purgeTreeInto(ctx, home, rootId, report, graph) {
  if (typeof rootId !== 'string' || !SESSION_ID_RE.test(rootId)) {
    throw new PurgeError(`会话 id 不合法：${String(rootId).slice(0, 80)}`, 400,
      `Invalid session id: ${String(rootId).slice(0, 80)}`)
  }
  const { order, truncated } = await cascadeOrder(ctx, rootId, graph)
  // Preflight the whole tree: purgeOne re-checks each node, but the deepest
  // nodes are deleted first, so a running parent/intermediate would otherwise
  // surface only after its idle descendants are already gone.
  assertCascadeIdle(ctx, order)
  for (const id of [...order].reverse()) {
    await purgeOne(ctx, home, id, report)
  }
  return { order, truncated }
}

/**
 * Purge one session together with every descendant, deepest last. The temp
 * sweep runs once for the whole tree (see `sweepTempOutputs`), then its
 * per-session results are handed to the report in delete order. Descendants
 * beyond MAX_CASCADE_DEPTH are left on disk and reported (`cascadeTruncated`)
 * instead of being silently dropped.
 */
async function purgeTree(ctx, home, rootId, sweepOptions) {
  const report = { sessionId: rootId, deleted: [], freedBytes: 0, projRows: 0, wsRefs: 0, live: [], tempSweep: [] }
  try {
    const graph = await childMap(ctx)
    const { order, truncated } = await purgeTreeInto(ctx, home, rootId, report, graph)
    await sweepTreeTempOutputs(order, report, sweepOptions)
    report.descendants = order.slice(1)
    report.cascadeTruncated = truncated
    // The root is the last session purged, so its entry is also the last one.
    report.existed = report.live.find((entry) => entry.sessionId === rootId)?.existed === true
    return report
  } finally {
    // Record even a partial cascade: its children are already gone, and a
    // retry of the parent must not leave those children's cache rows behind
    // when the next start reaps deferred ids.
    if (report.deleted.length > 0) {
      const tombstones = await rememberTombstones(home, report.deleted)
      if (tombstones.error) report.tombstoneError = tombstones.error
    }
  }
}

// --- workspace purge ----------------------------------------------------------

/**
 * Resolve a workspace's member session ids and its display title. The live
 * storage domain is authoritative; the registry file is read as belt and
 * braces so ids recorded only on disk are not missed.
 */
async function workspaceMembers(ctx, home, workspaceId) {
  const ids = new Set()
  let title = null
  const storageDomain = ctx.get('storageDomain')
  if (storageDomain && typeof storageDomain.get === 'function') {
    try {
      const ws = storageDomain.get('workspace')
      const table = ws && typeof ws.table === 'function' ? ws.table('workspaces') : undefined
      const record = table && typeof table.get === 'function' ? table.get(workspaceId) : undefined
      if (record) {
        title = typeof record.title === 'string' ? record.title : (typeof record.name === 'string' ? record.name : null)
        for (const id of record.sessionIds ?? []) if (typeof id === 'string') ids.add(id)
      }
    } catch { /* unit closed */ }
  }
  const { state } = await readWorkspaceRegistry(home)
  const record = state?.tables?.workspaces?.[workspaceId]
  if (record) {
    title = title ?? (typeof record.title === 'string' ? record.title : (typeof record.name === 'string' ? record.name : null))
    for (const id of record.sessionIds ?? []) if (typeof id === 'string') ids.add(id)
  }
  return { title, ids: [...ids] }
}

/**
 * Remove the workspace record itself, then verify. THREE layers must agree,
 * because the harness registry validates at startup that EVERY id in the
 * `global.workspaceIds` order list has a table record — leaving the id in the
 * list after the record is gone makes the domain fail to load:
 *   1. the live domain's table row;
 *   2. the live domain's `global.workspaceIds` (mirrors the harness's own
 *      `deleteKnown`, which filters exactly this list; `defaultWorkspaceId`
 *      is deliberately retained, as in the harness);
 *   3. the registry file — record AND order list scrubbed in one atomic
 *      read-modify-write (belt and braces behind the domain's memory
 *      authority).
 * The live domain layer prefers `workspaceRegistry.delete()`, whose pending
 * mutation marker makes an interrupted delete recoverable at next startup and
 * whose in-memory authority is the only writer allowed to touch the domain
 * (a direct write would leave a stale registry order behind). Without that
 * service the fallback mirrors the same two-write protocol and rolls the
 * order write back when the record write fails.
 * Returns `{ problems, removed }` — `removed` counts the layers actually
 * scrubbed, for the report's `wsRefs` accounting and `workspaceRecordDeleted`.
 */
async function deleteWorkspaceRecord(ctx, home, workspaceId) {
  const problems = []
  let removed = 0
  const registry = ctx.get('workspaceRegistry')
  if (registry && typeof registry.delete === 'function') {
    try {
      if (await registry.delete(workspaceId)) removed++
    } catch (error) {
      // The registry owns its own recovery protocol; do not race a failed
      // delete with direct domain/file writes. Retrying the route is safe.
      problems.push(issue(`工作区记录（域）删除失败：${String(error?.message ?? error).slice(0, 120)}`, `workspace record (domain) delete failed: ${String(error?.message ?? error).slice(0, 120)}`))
      return { problems, removed }
    }
  } else {
    const fallback = await deleteWorkspaceInDomain(ctx, workspaceId)
    problems.push(...fallback.problems)
    removed += fallback.removed
  }
  const verify = verifyWorkspaceDomain(ctx, workspaceId)
  problems.push(...verify.problems)
  // A record the domain still holds is the one case where the file layer must
  // NOT run: scrubbing the document while the domain keeps the record only
  // moves the divergence, it does not heal it.
  if (verify.present) return { problems, removed }
  const file = await scrubWorkspaceFile(home, workspaceId)
  problems.push(...file.problems)
  removed += file.removed
  return { problems, removed }
}

/**
 * Fallback for a profile without the workspace registry service: mirror the
 * harness's recoverable protocol — persist the filtered order and the pending
 * marker in ONE global write, remove the record, then clear the marker. A
 * failed record write rolls the order write back (as `deleteKnown` does) so a
 * live record never sits behind a pending marker; should that rollback itself
 * fail, the marker stays and the next startup completes the delete.
 */
async function deleteWorkspaceInDomain(ctx, workspaceId) {
  const problems = []
  let removed = 0
  const storageDomain = ctx.get('storageDomain')
  if (!storageDomain || typeof storageDomain.get !== 'function') return { problems, removed }
  try {
    const ws = storageDomain.get('workspace')
    const table = ws && typeof ws.table === 'function' ? ws.table('workspaces') : undefined
    const global = ws && ws.global
    if (!table || typeof table.delete !== 'function') return { problems, removed }
    const canMark = Boolean(global && typeof global.get === 'function' && typeof global.set === 'function')
    const before = canMark ? global.get() : undefined
    let marked = false
    if (canMark && before && Array.isArray(before.workspaceIds) && before.workspaceIds.includes(workspaceId)) {
      await global.set({
        ...before,
        workspaceIds: before.workspaceIds.filter((id) => id !== workspaceId),
        pendingMutation: { operation: 'delete', workspaceId },
      })
      marked = true
      removed++
    }
    try {
      await table.delete(workspaceId)
      removed++
    } catch (error) {
      if (marked) {
        try {
          await global.set(before)
        } catch { /* leave the marker: the next startup completes the delete */ }
      }
      throw error
    }
    if (marked) {
      const after = global.get()
      if (after?.pendingMutation?.operation === 'delete' && after.pendingMutation.workspaceId === workspaceId) {
        await global.set({ ...after, pendingMutation: undefined })
      }
    }
  } catch (error) {
    problems.push(issue(`工作区记录（域）删除失败：${String(error?.message ?? error).slice(0, 120)}`, `workspace record (domain) delete failed: ${String(error?.message ?? error).slice(0, 120)}`))
  }
  return { problems, removed }
}

/** Domain-level post-condition: neither the record nor its order entry may survive. */
function verifyWorkspaceDomain(ctx, workspaceId) {
  const problems = []
  let present = false
  const storageDomain = ctx.get('storageDomain')
  if (!storageDomain || typeof storageDomain.get !== 'function') return { problems, present }
  try {
    const ws = storageDomain.get('workspace')
    const table = ws && typeof ws.table === 'function' ? ws.table('workspaces') : undefined
    const global = ws && ws.global
    if (table && typeof table.get === 'function') {
      try {
        if (table.get(workspaceId) !== undefined) {
          present = true
          problems.push(issue(`工作区记录仍在（域）：${workspaceId}`, `workspace record still present (domain): ${workspaceId}`))
        }
      } catch { /* table closed */ }
    }
    if (global && typeof global.get === 'function') {
      try {
        const state = global.get()
        if (state && Array.isArray(state.workspaceIds) && state.workspaceIds.includes(workspaceId)) {
          present = true
          problems.push(issue(`工作区仍在 order 列表（域）：${workspaceId}`, `workspace still in the order list (domain): ${workspaceId}`))
        }
      } catch { /* no global slot */ }
    }
  } catch (error) {
    present = true
    problems.push(issue(`工作区状态校验失败（域）：${String(error?.message ?? error).slice(0, 120)}`, `workspace state verification failed (domain): ${String(error?.message ?? error).slice(0, 120)}`))
  }
  return { problems, present }
}

/**
 * File-level belt-and-braces behind the domain delete: scrub the record and
 * its order entry in one atomic read-modify-write, then re-read to prove both
 * are gone. A document that exists but cannot be parsed is reported — treating
 * it as absent would let the verification pass over real damage.
 */
async function scrubWorkspaceFile(home, workspaceId) {
  const registry = join(home, 'storages', 'workspace.json')
  const problems = []
  let removed = 0
  const { state, error } = await readWorkspaceRegistry(home)
  if (error) {
    problems.push(issue(`工作区注册表无法解析：${registry}`, `workspace registry cannot be parsed: ${registry}`))
    return { problems, removed }
  }
  if (state !== undefined) {
    let dirty = false
    const tables = state?.tables?.workspaces
    if (tables && typeof tables === 'object' && tables[workspaceId] !== undefined) {
      delete tables[workspaceId]
      dirty = true
    }
    if (state?.global && Array.isArray(state.global.workspaceIds) && state.global.workspaceIds.includes(workspaceId)) {
      state.global.workspaceIds = state.global.workspaceIds.filter((id) => id !== workspaceId)
      dirty = true
    }
    if (dirty) {
      const { problem } = await writeWorkspaceRegistry(home, state)
      if (problem) problems.push(issue(`工作区注册表拒绝改写：${problem.zh}`, `workspace registry rewrite refused: ${problem.en}`))
      else removed++
    }
  }
  const { state: reread, error: rereadError } = await readWorkspaceRegistry(home)
  if (rereadError) {
    problems.push(issue(`工作区注册表无法解析：${registry}`, `workspace registry cannot be parsed: ${registry}`))
  } else if (reread !== undefined) {
    if (reread?.tables?.workspaces?.[workspaceId] !== undefined) problems.push(issue(`工作区记录仍在（文件）：${registry}`, `workspace record still present (file): ${registry}`))
    if (Array.isArray(reread?.global?.workspaceIds) && reread.global.workspaceIds.includes(workspaceId)) {
      problems.push(issue(`工作区仍在 order 列表（文件）：${registry}`, `workspace still in the order list (file): ${registry}`))
    }
  }
  return { problems, removed }
}

/**
 * Delete a whole workspace: every member session tree first (one temp sweep
 * for the union), then the workspace record itself.
 *
 * Safety rails:
 *   - refused up front (409, nothing touched) while ANY member session has a
 *     live agent;
 *   - the record is only removed when EVERY member was purged — a partial
 *     failure keeps the workspace visible for retry, so surviving sessions
 *     never fall out of their group;
 *   - a stuck workspace record throws AFTER the sessions are gone, mirroring
 *     the session flow's "logs deleted, accounting retryable" behaviour.
 */
async function purgeWorkspace(ctx, home, workspaceId) {
  if (typeof workspaceId !== 'string' || workspaceId.trim() === '' || workspaceId.length > 200 || /[\r\n]/.test(workspaceId)) {
    throw new PurgeError(`workspaceId 不合法：${String(workspaceId).slice(0, 80)}`, 400,
      `Invalid workspaceId: ${String(workspaceId).slice(0, 80)}`)
  }
  const { title, ids } = await workspaceMembers(ctx, home, workspaceId)
  const running = ids.filter((id) => agentActive(ctx, id))
  if (running.length > 0) {
    throw new PurgeError(`工作区内有会话正在运行，请先停止后再删除工作区：${running.join('、')}`, 409,
      `The workspace has running sessions; stop them before deleting the workspace: ${running.join(', ')}`)
  }
  const report = {
    sessionId: workspaceId,
    workspaceId,
    workspaceTitle: title,
    deleted: [],
    failures: [],
    freedBytes: 0,
    projRows: 0,
    wsRefs: 0,
    live: [],
    tempSweep: [],
  }
  const unionOrder = []
  const visited = new Set()
  let truncated = false
  // One graph snapshot for the whole workspace: every member tree would
  // otherwise re-list every session header (N members → N full listings).
  const graph = await childMap(ctx)
  // Preflight the whole member forest before the first irreversible delete: a
  // running descendant of a later member must refuse the workspace delete, not
  // surface after an earlier member tree is already gone.
  const forest = new Set()
  for (const id of ids) {
    for (const visitedId of (await cascadeOrder(ctx, id, graph)).order) forest.add(visitedId)
  }
  assertCascadeIdle(ctx, [...forest])
  try {
    for (const id of ids) {
      // A member can already be gone: it may have been purged as part of an
      // earlier member's cascade (a subagent listed alongside its parent).
      // Re-purging it would succeed as a no-op and double-count the report.
      if (visited.has(id)) continue
      try {
        const tree = await purgeTreeInto(ctx, home, id, report, graph)
        for (const visitedId of tree.order) visited.add(visitedId)
        unionOrder.push(...tree.order)
        truncated = truncated || tree.truncated
      } catch (error) {
        report.failures.push({ sessionId: id, error: String(error?.message ?? error).slice(0, 300) })
      }
    }
    await sweepTreeTempOutputs(unionOrder, report)
    if (report.failures.length > 0) {
      // Keep the workspace record so surviving sessions stay in their group.
      report.workspaceRecordDeleted = false
      report.cascadeTruncated = truncated
      return report
    }
    const { problems, removed } = await deleteWorkspaceRecord(ctx, home, workspaceId)
    report.wsRefs += removed
    if (problems.length > 0) {
      throw new PurgeError(
        `工作区内会话已删除，但工作区记录未删净（可直接重试删除）：${issueText(problems, 'zh')}`,
        500,
        `Workspace sessions were deleted, but the workspace record is not fully clean (retry the delete): ${issueText(problems, 'en')}`,
      )
    }
    report.workspaceRecordDeleted = removed > 0
    report.cascadeTruncated = truncated
    return report
  } finally {
    // Deleted members of a partial or failed workspace delete still need the
    // restart-time cleanup; surviving members stay out of the tombstone. Same
    // rule as purgeTree, so a later throw cannot lose the record.
    if (report.deleted.length > 0) {
      const tombstones = await rememberTombstones(home, report.deleted)
      if (tombstones.error) report.tombstoneError = tombstones.error
    }
  }
}

// --- in-place redaction --------------------------------------------------------

/**
 * Redacts secret values inside a session log without deleting the session —
 * the middle ground between "keep everything" and "purge". The log is a
 * concatenation of independent zstd frames (roughly one per write), so the
 * rewrite preserves the exact frame layout: every frame is decompressed on
 * its own, redacted, recompressed, and the result must round-trip apart
 * from the masked spans.
 *
 * Hard rules (each one earned the hard way):
 *   - refuse while an agent is running on the session; a session that is merely
 *     resident/client-open is allowed and only gets a client-side warning (the
 *     host is the authority, the rewrite itself does not race an appender);
 *   - never recompress as one big frame or one frame per line — both alter
 *     the layout (frame count, trailing newline) and break re-reads;
 *   - verify on disk (decompress again, compare, prove the secrets are
 *     gone) and roll back from the in-place backup if anything fails; the
 *     backup is deleted on success because it contains the secrets.
 */
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
const REDACT_MAX_SECRETS = 64
const REDACT_MAX_PREFIXES = 64

const maskOf = (secret) => `[REDACTED:${secret.slice(0, 4)}…len${secret.length}]`

/** Validate the request body; values never appear in logs or responses. */
function collectSecrets(body) {
  const raw = (value) => (Array.isArray(value) ? value : value === undefined ? [] : [value])
  const secrets = []
  for (const item of raw(body?.secrets)) {
    if (typeof item !== 'string') throw new PurgeError('secrets 数组内必须是字符串', 400, 'Every item in secrets must be a string')
    const value = item.trim()
    if (value.length < 6 || value.length > 512) throw new PurgeError('每个敏感值长度须在 6–512 之间', 400, 'Each secret must be 6–512 characters long')
    if (!secrets.includes(value)) secrets.push(value)
    if (secrets.length > REDACT_MAX_SECRETS) throw new PurgeError(`敏感值过多（>${REDACT_MAX_SECRETS}）`, 400, `Too many secrets (>${REDACT_MAX_SECRETS})`)
  }
  const prefixes = []
  for (const item of raw(body?.prefixes)) {
    if (typeof item !== 'string') throw new PurgeError('prefixes 数组内必须是字符串', 400, 'Every item in prefixes must be a string')
    const value = item.trim()
    if (!/^[A-Za-z0-9_-]{4,32}$/.test(value)) throw new PurgeError('每个前缀须为 4–32 位字母/数字/_/-（保留前缀、清除后续）', 400,
      'Each prefix must be 4–32 characters of letters/digits/_/- (the prefix is kept, what follows is cleared)')
    if (!prefixes.includes(value)) prefixes.push(value)
    if (prefixes.length > REDACT_MAX_PREFIXES) throw new PurgeError(`前缀过多（>${REDACT_MAX_PREFIXES}）`, 400, `Too many prefixes (>${REDACT_MAX_PREFIXES})`)
  }
  if (secrets.length === 0 && prefixes.length === 0) throw new PurgeError('secrets 与 prefixes 至少提供一项', 400, 'Provide at least one secret or prefix')
  return { secrets, prefixes }
}

/**
 * Frame starts of a concatenated-zstd log, in file order.
 *
 * Relies on Node's `zstdDecompressSync` stopping at the first frame end of its
 * input — verified on Node 24 (a concatenated stream decodes to the first
 * frame's payload only; a mid-frame offset throws
 * `ZSTD_error_prefix_unknown`; magic bytes inside a payload do not validate as
 * a frame, 0 false positives in 300 trials). That behaviour is not in the zlib
 * documentation; should a runtime change it, the structural checks in
 * `redactLogFile` (frame count, line invariants, secret absence after reread)
 * are the second line of defence.
 */
function zstdFrameStarts(buf, decompressSync = zstdDecompressSync) {
  const starts = []
  let off = 0
  while (off < buf.length) {
    const at = off === 0 && buf.subarray(0, 4).equals(ZSTD_MAGIC) ? 0 : buf.indexOf(ZSTD_MAGIC, off)
    if (at === -1) break
    try {
      decompressSync(buf.subarray(at))
      starts.push(at)
    } catch { /* magic bytes inside a payload: not a frame boundary */ }
    off = at + 1
  }
  return starts
}

/** Lines of a session log that fail JSON.parse — a structure invariant. */
const parseFailures = (text) => {
  let count = 0
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue
    try { JSON.parse(line) } catch { count++ }
  }
  return count
}

/**
 * Redact one log file in place; the report is masked, never the values.
 *
 * `io` exists so tests can force the one failure this host cannot stage: a
 * backup whose removal fails. The default is the real `node:fs/promises`
 * readFile/writeFile/rename/rm set, and production never passes anything else.
 */
const REDACT_IO = { readFile, writeFile, rename, rm }

async function redactLogFile(file, { secrets, prefixes }, io = REDACT_IO) {
  const original = await io.readFile(file)
  const originalMode = (await stat(file)).mode & 0o7777
  const starts = zstdFrameStarts(original)
  const segments = starts.map((at, index) => zstdDecompressSync(original.subarray(at, index + 1 < starts.length ? starts[index + 1] : original.length)))
  const before = Buffer.concat(segments).toString('utf8')
  // One alternation over every rule, applied to ORIGINAL text only. Replacing
  // rules one after another ran later rules over masks inserted by earlier
  // ones (a prefix such as `REDA` could rewrite `[REDACTED:...]`), and two
  // secrets sharing the first four characters and length overwrote each
  // other's hit count. Secrets win over prefixes at the same position, and
  // longer values are tried first, so a secret is removed whole. Counts come
  // from the same pass that performs the replacements, per frame, so they
  // can never describe a replacement that did not happen.
  const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const secretsLongestFirst = [...secrets].sort((a, b) => b.length - a.length)
  const prefixesLongestFirst = [...prefixes].sort((a, b) => b.length - a.length)
  const secretMask = new Map(secretsLongestFirst.map((secret) => [secret, maskOf(secret)]))
  const prefixMask = new Map(prefixesLongestFirst.map((prefix) => [prefix, `${prefix}[REDACTED]`]))
  const alternatives = [
    ...secretsLongestFirst.map(escapeRegExp),
    ...prefixesLongestFirst.map((prefix) => `${escapeRegExp(prefix)}[A-Za-z0-9_-]+`),
  ]
  const pattern = alternatives.length === 0 ? null : new RegExp(alternatives.join('|'), 'g')
  const apply = (text, counts) => {
    if (pattern === null) return text
    return text.replace(pattern, (match) => {
      let mask = secretMask.get(match)
      if (mask === undefined) {
        for (const prefix of prefixesLongestFirst) {
          if (match.startsWith(prefix)) { mask = prefixMask.get(prefix); break }
        }
      }
      if (mask === undefined) return match
      counts.set(mask, (counts.get(mask) ?? 0) + 1)
      return mask
    })
  }
  const counts = new Map()
  const redactedSegments = segments.map((segment) => Buffer.from(apply(segment.toString('utf8'), counts), 'utf8'))
  const after = Buffer.concat(redactedSegments).toString('utf8')
  const replacements = Object.fromEntries(counts)
  const entry = { file, changed: false, frames: starts.length, bytesBefore: original.length, bytesAfter: original.length, replacements }
  if (starts.length === 0) {
    // Not a concatenated-zstd stream (empty or corrupt): reporting "no match"
    // would hide that, so the entry carries an explicit note instead.
    entry.note = '未检测到 zstd 帧（文件可能为空或已损坏），未做改写'
    entry.noteEn = 'No zstd frame detected (the file may be empty or corrupt); left unchanged'
    return entry
  }
  if (Object.keys(replacements).length === 0) return entry
  if (after.split('\n').length !== before.split('\n').length || parseFailures(after) !== parseFailures(before)) {
    throw new PurgeError(`替换会破坏日志结构，已放弃：${file}`, 500, `Replacement would break the log structure; abandoned: ${file}`)
  }
  if (secrets.some((secret) => after.includes(secret))) {
    throw new PurgeError(`脱敏后仍检测到敏感值，已放弃：${file}`, 500, `A sensitive value is still present after redaction; abandoned: ${file}`)
  }

  // The whole file is replaced, so the written buffer's length IS the new
  // on-disk size — no stat needed.
  const written = Buffer.concat(redactedSegments.map((segment) => zstdCompressSync(segment)))
  const backup = `${file}.dsh-session-purge.bak`
  const staging = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.dsh-session-purge.tmp`
  const verify = async (path) => {
    const reread = await io.readFile(path)
    const rereadStarts = zstdFrameStarts(reread)
    const rereadText = Buffer.concat(rereadStarts.map((at, index) => zstdDecompressSync(reread.subarray(at, index + 1 < rereadStarts.length ? rereadStarts[index + 1] : reread.length)))).toString('utf8')
    if (rereadText !== after || rereadStarts.length !== starts.length) throw new PurgeError(`写回校验失败：${file}`, 500, `Write-back verification failed: ${file}`)
    if (secrets.some((secret) => rereadText.includes(secret))) throw new PurgeError(`写回后仍检测到敏感值：${file}`, 500, `A sensitive value is still present after write-back: ${file}`)
  }
  await io.writeFile(backup, original)
  let replaced = false
  try {
    // Verify the staged bytes, then atomically replace the live log. A crash
    // during the old direct overwrite could leave a truncated log; now an
    // incomplete write only ever reaches the disposable staging file and the
    // original stays intact until the rename.
    // Preserve the log's permission bits: a plain writeFile staging file
    // would otherwise be created with the default umask (potentially wider).
    await io.writeFile(staging, written, { mode: originalMode })
    try { await chmod(staging, originalMode) } catch { /* filesystem without POSIX modes */ }
    await verify(staging)
    await io.rename(staging, file)
    replaced = true
    await verify(file)
  } catch (error) {
    // A pre-rename failure never touched the log; only a failed post-rename
    // verification needs the backup renamed back. Remove the staging file
    // and, when the original stayed in place, the now-redundant plaintext
    // backup. Any cleanup failure is appended because a leftover backup
    // still contains the pre-redaction secrets.
    try { await io.rm(staging, { force: true }) } catch { /* best-effort */ }
    const detail = String(error?.message ?? error)
    const detailEn = String(error?.messageEn ?? error?.message ?? error)
    let message = error instanceof PurgeError ? error.message : `脱敏写回失败（原文件未改动）：${detail}`
    let messageEn = error instanceof PurgeError ? error.messageEn : `Redaction write-back failed (the original file is untouched): ${detailEn}`
    if (replaced) {
      try {
        await io.rename(backup, file)
        message = `${message}（已回滚原文件）`
        messageEn = `${messageEn} (original file restored)`
      } catch (rollbackError) {
        message = `${message}；回滚失败，原文件备份保留在 ${backup}：${String(rollbackError?.message ?? rollbackError)}`
        messageEn = `${messageEn}; rollback failed; the original-file backup remains at ${backup}: ${String(rollbackError?.message ?? rollbackError)}`
      }
    } else {
      try {
        await io.rm(backup, { force: true })
      } catch (cleanupError) {
        message = `${message}；备份文件未删除（仍含明文），请手动删除：${backup}：${String(cleanupError?.message ?? cleanupError)}`
        messageEn = `${messageEn}; the backup file was not removed (it still contains plaintext); delete it manually: ${backup}: ${String(cleanupError?.message ?? cleanupError)}`
      }
    }
    throw new PurgeError(message, 500, messageEn)
  }
  entry.changed = true
  entry.bytesAfter = written.length

  // Cleanup is NOT part of the write transaction. Rolling back here would
  // restore the very secrets that were just removed and verified gone, while
  // the caller still reported an error — the redaction succeeded, so a stuck
  // backup is reported instead: the original file is fully redacted and only
  // the backup still holds the unmasked values.
  try {
    await io.rm(backup, { force: true })
  } catch (error) {
    entry.backupResidual = backup
    entry.backupError = String(error?.message ?? error)
  }
  return entry
}


// --- redaction concurrency lock ------------------------------------------------

/**
 * Same-session redaction mutex. `activeRedactions` serializes requests inside
 * this host process; an exclusive lock file under the plugin state directory
 * extends the same rule across reloads/processes. The lock is keyed by
 * lowercase session id (the routes already normalize) and lives apart from
 * session content. A lock whose owner pid is gone, or that is older than
 * REDACT_LOCK_STALE_MS, is reclaimed; a concurrent request gets a 409 instead
 * of racing the fixed `.bak` name and the rollback window. The lock is
 * released in finally after success or failure.
 */
const activeRedactions = new Set()
const REDACT_LOCK_STALE_MS = 30 * 60 * 1000
const REDACT_LOCK_FRESH_MS = 5000

function redactLockPath(home, sessionId) {
  return join(home, 'state', 'dsh-session-purge', 'redact-locks', `${String(sessionId).toLowerCase()}.lock`)
}

function redactBusyError(sessionId) {
  return new PurgeError(
    `该会话已有脱敏操作在进行，请等待其完成后再试：${sessionId}`,
    409,
    `A redaction of this session is already in progress; wait for it to finish and retry: ${sessionId}`,
  )
}

function processRunning(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return true } catch (error) { return error?.code === 'EPERM' }
}

async function readLockInfo(file) {
  try {
    const [text, info] = await Promise.all([readFile(file, 'utf8'), stat(file)])
    let data = null
    try { data = JSON.parse(text) } catch { /* another writer may still be filling it */ }
    return { data, mtimeMs: info.mtimeMs }
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    throw error
  }
}

async function acquireRedactLock(home, sessionId) {
  const file = redactLockPath(home, sessionId)
  await mkdir(dirname(file), { recursive: true })
  const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await writeFile(file, JSON.stringify({ pid: process.pid, acquiredAt: Date.now(), token }), { flag: 'wx' })
      return async () => {
        try {
          const current = JSON.parse(await readFile(file, 'utf8'))
          if (current?.token === token) await rm(file, { force: true })
        } catch { /* already gone or owned by a newer lock */ }
      }
    } catch (error) {
      if (error?.code !== 'EEXIST') {
        throw new PurgeError(
          `无法创建脱敏锁：${String(error?.message ?? error).slice(0, 160)}`,
          500,
          `Could not create the redaction lock: ${String(error?.message ?? error).slice(0, 160)}`,
        )
      }
      let held
      try { held = await readLockInfo(file) } catch { held = undefined }
      if (held === null) continue
      if (held === undefined) throw redactBusyError(sessionId)
      const data = held.data
      const now = Date.now()
      const acquiredAt = data && Number.isFinite(data.acquiredAt) ? data.acquiredAt : held.mtimeMs
      const pidAlive = data ? processRunning(Number(data.pid)) : false
      // A freshly created lock file can still be mid-write; do not steal it.
      const freshIncomplete = !data && now - held.mtimeMs < REDACT_LOCK_FRESH_MS
      const stale = !freshIncomplete && (now - acquiredAt > REDACT_LOCK_STALE_MS || (data !== null && !pidAlive))
      if (!stale) throw redactBusyError(sessionId)
      try { await rm(file, { force: true }) } catch { throw redactBusyError(sessionId) }
    }
  }
  throw redactBusyError(sessionId)
}

async function withRedactLock(home, sessionId, work) {
  const key = `${resolve(home)}\0${String(sessionId).toLowerCase()}`
  if (activeRedactions.has(key)) throw redactBusyError(sessionId)
  activeRedactions.add(key)
  let release = null
  try {
    release = await acquireRedactLock(home, sessionId)
    return await work()
  } finally {
    activeRedactions.delete(key)
    if (release) await release()
  }
}


/**
 * Redact every log file of one session; masked report only.
 *
 * Files are independent, so one failing file neither aborts the others nor
 * discards their results: the failure is recorded on the file's entry
 * (`error`) and counted in `failures`, and the session report still comes
 * back. Only request-level problems (bad id, live agent, missing log) throw.
 */
async function redactSession(ctx, home, sessionId, body) {
  if (!SESSION_ID_RE.test(sessionId)) throw new PurgeError(`会话 id 不合法：${String(sessionId).slice(0, 80)}`, 400,
    `Invalid session id: ${String(sessionId).slice(0, 80)}`)
  // Only a live agent can append during the rewrite; mere store residency is
  // harmless for an in-place rewrite of files the store does not hold.
  if (agentActive(ctx, sessionId)) throw new PurgeError(`会话正在运行，须待其空闲后再脱敏：${sessionId}`, 409,
    `The session is running; wait until it is idle before redacting: ${sessionId}`)
  const { secrets, prefixes } = collectSecrets(body)
  // Validate inputs before taking the lock: a bad request must stay a 400 and
  // must not leave a lock file behind. Everything that touches the logs runs
  // under the lock; a second redaction of this session is refused with 409.
  return withRedactLock(home, sessionId, async () => {
    const dirs = await locateSessionDirs(home, sessionId)
    const snapshot = await sessionSnapshot(ctx, sessionId)
    assertLogLocatable(home, dirs, snapshot.location)
    if (dirs.length === 0) throw new PurgeError(`未找到该会话的磁盘日志：${sessionId}`, 404,
      `No on-disk log found for this session: ${sessionId}`)
    const report = { sessionId, files: [], totalReplacements: 0, backupsResidual: 0, failures: 0 }
    for (const dir of dirs) {
      let entries
      try {
        entries = await readdir(dir, { withFileTypes: true })
      } catch { continue }
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith('.zstd')) continue
        const path = join(dir, entry.name)
        try {
          const result = await redactLogFile(path, { secrets, prefixes })
          report.files.push(result)
          if (result.backupResidual !== undefined) report.backupsResidual++
          for (const hits of Object.values(result.replacements)) report.totalReplacements += hits
        } catch (error) {
          report.failures++
          report.files.push({
            file: path, changed: false,
            error: String(error?.message ?? error).slice(0, 300),
            errorEn: String(error?.messageEn ?? error?.message ?? error).slice(0, 300),
          })
        }
      }
    }
    report.changedFiles = report.files.filter((item) => item.changed).length
    return report
  })
}

// --- fetch helpers -----------------------------------------------------------

function jsonResponse(status, payload) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  })
}

// --- plugin ------------------------------------------------------------------

export function apply(ctx) {
  /**
   * One registration shape for every route: JSON body parse (POST only) and
   * the ok/error envelope are shared; the handler returns only its payload.
   * `ctx.connection.fetch` applies DSH's Host/Origin fence and browser/API
   * authentication, and admits only an owner Peer, so this module keeps no
   * trust logic of its own.
   */
  const mount = (connection, scope, path, methods, handler) => scope.effect(() => connection.fetch.register({
    path,
    methods,
    requestBody: 'buffered',
    fetch: async (request) => {
      try {
        let body
        if (request.method === 'POST') {
          try {
            body = await request.json()
          } catch {
            throw new PurgeError('请求体不是合法 JSON', 400, 'Request body is not valid JSON')
          }
        }
        return jsonResponse(200, { ok: true, ...(await handler(body)) })
      } catch (error) {
        const reason = String(error?.message ?? error).slice(0, 300)
        const reasonEn = error instanceof PurgeError
          ? String(error.messageEn ?? error.message).slice(0, 300)
          : reason
        return jsonResponse(error instanceof PurgeError ? error.status : 500, { ok: false, reason, reasonEn })
      }
    },
  }), `dsh-session-purge: ${path} route`)

  // The routes only do the cheap shape check; normalise the spelling here so
  // the case-insensitive session-id promise holds for every lookup below.
  const requireSessionId = (body) => {
    const sessionId = typeof body?.sessionId === 'string' ? body.sessionId.trim().toLowerCase() : ''
    if (sessionId === '') throw new PurgeError('sessionId 必填', 400, 'sessionId is required')
    if (!SESSION_ID_RE.test(sessionId)) throw new PurgeError(`会话 id 不合法：${sessionId.slice(0, 80)}`, 400,
      `Invalid session id: ${sessionId.slice(0, 80)}`)
    return sessionId
  }

  const requireWorkspaceId = (body) => {
    const workspaceId = typeof body?.workspaceId === 'string' ? body.workspaceId.trim() : ''
    if (workspaceId === '') throw new PurgeError('workspaceId 必填', 400, 'workspaceId is required')
    if (workspaceId.length > 200 || /[\r\n]/.test(workspaceId)) throw new PurgeError(`workspaceId 不合法：${workspaceId.slice(0, 80)}`, 400,
      `Invalid workspaceId: ${workspaceId.slice(0, 80)}`)
    return workspaceId
  }

  // Deferred cleanup is attempted once per plugin instance. A tombstone from
  // THIS process is fenced out by `startedAt`; only rows recorded by an earlier
  // process are reaped, exactly after the shutdown checkpoint race had a
  // chance to recreate them.
  const startedAt = Date.now()
  let reaped = false
  let reaping = null
  const reapOnce = () => {
    if (reaped) return Promise.resolve(null)
    if (reaping === null) {
      reaping = reapTombstones(ctx, dshHome(ctx), startedAt)
        .then((result) => {
          if (!result.retry) reaped = true
          return result
        })
        .catch((error) => ({
          checked: 0,
          cleaned: 0,
          removed: 0,
          remaining: 0,
          problems: [String(error?.message ?? error).slice(0, 160)],
          retry: true,
        }))
        .finally(() => { reaping = null })
    }
    return reaping
  }

  const mountAll = (connection, scope) => {
    mount(connection, scope, '/api/session-purge/list', ['GET'], async () => {
      const housekeeping = await reapOnce()
      return {
        sessions: await listSessions(ctx, dshHome(ctx)),
        housekeeping,
      }
    })
    mount(connection, scope, '/api/session-purge/delete', ['POST'], async (body) =>
      purgeTree(ctx, dshHome(ctx), requireSessionId(body)))
    mount(connection, scope, '/api/session-purge/delete-workspace', ['POST'], async (body) =>
      purgeWorkspace(ctx, dshHome(ctx), requireWorkspaceId(body)))
    mount(connection, scope, '/api/session-purge/redact', ['POST'], async (body) =>
      redactSession(ctx, dshHome(ctx), requireSessionId(body), body))
  }

  // A terminal-only profile has no browser transport. Waiting for the service
  // (rather than failing the plugin) keeps the host half loadable there.
  ctx.inject(['connection'], (scope) => mountAll(scope.connection, scope))
}

/**
 * Internal helpers exposed for the unit tests only — not part of the plugin
 * API (Cordis consumes `name`, `inject` and `apply`). Keep this list to what
 * the tests actually import.
 */
export const __internals = {
  SESSION_ID_RE,
  idVariants,
  cascadeOrder,
  listSessions,
  purgeTree,
  purgeWorkspace,
  redactSession,
  redactLogFile,
  redactLockPath,
  sweepTempOutputs,
  sweepTreeTempOutputs,
  zstdFrameStarts,
  tombstonesPath,
  readTombstones,
  writeTombstones,
  rememberTombstones,
  reapTombstones,
}
