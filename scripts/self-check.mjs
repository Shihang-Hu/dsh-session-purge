#!/usr/bin/env node
/**
 * Package and repository self-check for dsh-session-purge.
 *
 * An installed copy is a `files`-whitelisted subset of this repository (lib +
 * cordis patch + changelog + locale + icon), loaded by the plugin manager by
 * its `exports` map. A mistake there — a missing locale entry, an export that
 * points at a file the tarball does not carry — is invisible to the unit tests
 * but breaks the installed plugin, so it is asserted here before the tests run.
 * Version/documentation sync is checked as well: the changelog top entry and
 * the test counts quoted in both READMEs must match the repository.
 *
 * Run from a clone: `node scripts/self-check.mjs` (or `npm run self-check`).
 */
import { readdir, readFile, stat } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const failures = []
let checks = 0

/** Record one assertion; a false condition is reported and fails the run. */
function expect(condition, message) {
  checks += 1
  if (!condition) failures.push(message)
}

/** Path exists relative to the repository root. */
async function exists(path) {
  try {
    await stat(join(root, path))
    return true
  } catch {
    return false
  }
}

const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))

// --- package identity and runtime contract ------------------------------------
expect(pkg.name === 'dsh-session-purge', 'package name must be dsh-session-purge')
expect(/^\d+\.\d+\.\d+$/.test(String(pkg.version)), `version must be plain semver, got ${pkg.version}`)
expect(typeof pkg.engines?.node === 'string' && pkg.engines.node !== '', 'engines.node must declare the supported Node runtime')
expect(pkg.dsh?.client?.platform === 'web', 'dsh.client.platform must be "web"')
expect(Array.isArray(pkg.dsh?.client?.inject), 'dsh.client.inject must be an array')
expect(
  typeof pkg.dsh?.bundle?.patch === 'string' && await exists(pkg.dsh.bundle.patch),
  `dsh.bundle.patch target is missing: ${pkg.dsh?.bundle?.patch}`,
)

// --- shipped surface: `files` and `exports` -----------------------------------
const shippedEntries = ['lib/', 'cordis.patch.yml', 'CHANGELOG.md', 'docs/', 'locale/', 'icon.svg']
for (const entry of shippedEntries) {
  expect(pkg.files?.includes(entry), `package.files must include ${entry}; an installed copy would lose it`)
}
for (const entry of pkg.files ?? []) {
  expect(await exists(entry), `package.files lists a path that does not exist: ${entry}`)
}

const requiredExports = ['.', './client', './cordis.patch.yml', './package.json', './locale/*.json', './icon']
for (const key of requiredExports) {
  expect(typeof pkg.exports?.[key] === 'string', `package.exports must expose ${key}`)
}
for (const [key, target] of Object.entries(pkg.exports ?? {})) {
  if (key === './locale/*.json') continue
  expect(await exists(target), `exports "${key}" points at a missing file: ${target}`)
}
expect(pkg.exports?.['./locale/*.json'] === './locale/*.json', 'exports "./locale/*.json" must map to the locale directory')

// --- plugin manager metadata: locale and icon ---------------------------------
const localeDir = join(root, 'locale')
const localeFiles = (await readdir(localeDir)).filter((name) => name.endsWith('.json')).sort()
const localeMeta = {}
expect(localeFiles.join(',') === 'en.json,zh.json', `locale/ must ship en.json and zh.json, found: ${localeFiles.join(',') || 'none'}`)
for (const name of localeFiles) {
  try {
    const meta = JSON.parse(await readFile(join(localeDir, name), 'utf8'))?.meta
    localeMeta[name] = meta
    expect(typeof meta?.title === 'string' && meta.title.trim() !== '', `locale/${name} must define a non-empty meta.title`)
    expect(typeof meta?.description === 'string' && meta.description.trim() !== '', `locale/${name} must define a non-empty meta.description`)
  } catch (error) {
    expect(false, `locale/${name} is not valid JSON: ${error.message}`)
  }
}
expect(
  localeMeta['en.json']?.description === pkg.description,
  'package.json description must match locale/en.json so plugin listings cannot drift',
)

const icon = await readFile(join(root, 'icon.svg'), 'utf8')
expect(/<svg[\s>]/.test(icon), 'icon.svg must contain an <svg> element')
expect(icon.includes('viewBox="0 0 36 36"'), 'icon.svg must keep the 36x36 viewBox the plugin manager renders')
expect(/<\/svg>\s*$/.test(icon), 'icon.svg must be a self-contained, complete SVG document')

// --- client bundle contract ---------------------------------------------------
const client = await readFile(join(root, 'lib/client.js'), 'utf8')
expect(client.includes('window.__ModuleLoader__.load('), 'lib/client.js must register itself with the module loader')
expect(client.includes("id: 'dsh-session-purge'"), 'the client bundle id must match the package name')
expect(pkg.exports?.['./client'] === './lib/client.js', 'exports "./client" must point at lib/client.js')
// The archived batch is scoped to the panel dataset, not the searched view; a
// regression here silently shrinks a destructive batch, which the headless
// tests cannot see because the scope is chosen inside the component.
expect(/archivedTargets\(\s*listable\s*\)/.test(client), 'the archived batch must be scoped to the panel dataset (`listableRows`), not the searched view')
expect(/archivedBatchView,/.test(client) && /listableRows,/.test(client), 'archivedBatchView and listableRows must stay exported through `__internals` for the headless tests')

// --- version and documentation sync -------------------------------------------
const changelog = await readFile(join(root, 'CHANGELOG.md'), 'utf8')
const topVersion = changelog.match(/^##\s+(\d+\.\d+\.\d+)/m)?.[1] ?? null
expect(topVersion === pkg.version, `CHANGELOG.md top entry is ${topVersion}, package.json says ${pkg.version}`)

const testFiles = (await readdir(join(root, 'test'))).filter((name) => name.endsWith('.test.mjs')).sort()
expect(testFiles.length > 0, 'test/ must contain at least one *.test.mjs file')
const testScript = String(pkg.scripts?.test ?? '')
for (const name of testFiles) {
  expect(testScript.includes(`test/${name}`), `npm test does not run test/${name}`)
}
const testCount = (
  await Promise.all(testFiles.map((name) => readFile(join(root, 'test', name), 'utf8')))
).reduce((sum, text) => sum + (text.match(/^test\(/gm)?.length ?? 0), 0)
for (const readme of ['README.md', 'README.en.md']) {
  const text = await readFile(join(root, readme), 'utf8')
  // The count is quoted in bold (`**N/N**`) so a date such as 12/12 can never
  // be mistaken for it by this check.
  const declared = [...new Set([...text.matchAll(/\*\*(\d+)\/\1\*\*/g)].map((match) => Number(match[1])))]
  expect(declared.length > 0, `${readme} must state the test count in bold as **N/N**`)
  for (const value of declared) {
    expect(value === testCount, `${readme} says ${value}/${value} tests, but test/ defines ${testCount}`)
  }
}
// The top changelog entry quotes the test delta when it has one; a stale "测试
// 68→69" would survive the README check, so tie it to the actual count too.
const changelogTop = changelog.split(/^## /m)[1] ?? ''
const changelogTopTestCount = changelogTop.match(/测试 \d+→(\d+)/)
if (changelogTopTestCount) {
  expect(
    Number(changelogTopTestCount[1]) === testCount,
    `CHANGELOG.md top entry says the test suite ends at ${changelogTopTestCount[1]}, but test/ defines ${testCount}`,
  )
}

// --- result -------------------------------------------------------------------
if (failures.length > 0) {
  console.error(`self-check FAILED: ${failures.length} of ${checks} checks failed`)
  for (const failure of failures) console.error(`  - ${failure}`)
  process.exitCode = 1
} else {
  console.log(`self-check OK (${checks} checks)`)
}
