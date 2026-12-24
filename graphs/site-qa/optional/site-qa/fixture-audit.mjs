import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, sep } from 'node:path'
import { isDeepStrictEqual as same } from 'node:util'
import { ledgerProblems, readLedger, UNREPRODUCED_CAP, writeLedger } from '../../../../core/skills/findings/findings.mjs'
import { noSymlinks, writePrivate } from '../../../../core/skills/verify/retention.mjs'
import { git } from '../../../build/skills/build-app/driver/proc.mjs'
import { markerFor, sandboxEnv, testFileProblems } from '../../../hunt/skills/bughunt/evidence.mjs'
import { isCommitId } from '../../../security-audit/skills/security-audit/audit-run.mjs'
import { renderFixtureTest } from './fixture-browser.mjs'
import { withFixtureSamples } from './fixture-discovery.mjs'
import { headLine } from './fixture-finding.mjs'
import { loadFixture } from './fixture-loader.mjs'

const key = 'site-qa-fixture', testFile = 'tests/bughunt-f1.test.mjs'
const absolute = path => typeof path === 'string' && isAbsolute(path) && !path.includes('\0')
const skeptic = () => ({ verdict: 'confirmed', introduced_by_change: 'yes' })
const handoff = ok => { if (!ok) throw Error('Contradictory fixture handoff') }
const staged = ok => { if (!ok) throw Error('Fixture staged files rejected') }
function query(repo, ...args) {
  const result = git(repo, args, { env: sandboxEnv() })
  if (!result.ok) throw Error('Fixture Git failed')
  return result.stdout
}
const current = (repo, { head, mergeBase }) =>
  same(query(repo, 'rev-parse', 'HEAD', 'HEAD^').trimEnd().split('\n'), [head, mergeBase])
const paired = (samples, path, status) => Array.isArray(samples) && samples.length === 2 && [...samples].every(s =>
  s?.ready === true && s.path === path && s.homeStatus === 200 && s.helpStatus === status)
function confirmedFinding(ledger, target) {
  try {
    if (ledgerProblems(ledger).length || ledger.key !== key || !same(ledger.target, target) || ledger.findings.length !== 1) return false
    const [f] = ledger.findings
    return f.finding_id === 'F1' && f.head === target.head && f.stale === false && f.verification_status === 'confirmed' &&
      f.confidence === UNREPRODUCED_CAP && f.file_path === 'help.mjs' && same(f.line_range, [1, 1]) &&
      same(f.evidence, [{ file: 'help.mjs', line: 1, quote: headLine }]) &&
      f.reproduction_artifact === null && Array.isArray(f.test_results) && f.test_results.length === 0
  } catch { return false }
}
function snapshot(path) {
  try {
    const stat = lstatSync(noSymlinks(path), { bigint: true })
    if (stat.isFile() && stat.nlink === 1n) return { dev: stat.dev, ino: stat.ino, bytes: readFileSync(path) }
  } catch { /* Missing or unreadable staged files fail the same check. */ }
  throw Error('Fixture staged files rejected')
}
function tempParent(repo) {
  const parent = realpathSync(tmpdir()), checkout = realpathSync(new URL('../../../../', import.meta.url))
  const common = query(checkout, 'rev-parse', '--path-format=absolute', '--git-common-dir').replace(/\n$/, '')
  if (!absolute(common)) throw Error('Fixture Git failed')
  const hunt = join(common, 'bughunt')
  const excluded = [checkout, realpathSync(repo), lstatSync(hunt, { throwIfNoEntry: false }) ? realpathSync(hunt) : hunt]
  const inside = dir => parent === dir || parent.startsWith(dir.endsWith(sep) ? dir : dir + sep)
  if (excluded.some(inside)) throw Error('Fixture temp parent excluded')
  return parent
}

export async function auditFixture(options, { withFixtureSamples: sample = withFixtureSamples, stage, recheck } = {}) {
  const { mode, executablePath, nodeModules } = options ?? {}, regression = mode === 'regression'
  if ((!regression && mode !== 'healthy') || !absolute(executablePath) || (nodeModules !== undefined && !absolute(nodeModules)) ||
      typeof sample !== 'function' || (regression && (typeof stage !== 'function' || typeof recheck !== 'function'))) {
    throw TypeError('Invalid fixture audit options')
  }
  return sample({ mode, executablePath, nodeModules, skeptic }, async measured => {
    const { repo, head, mergeBase, fixtureId, assertion, headSamples, baseSamples, ledger } = measured ?? {}
    const target = { head, mergeBase }
    handoff(absolute(repo) && isCommitId(head) && isCommitId(mergeBase) && head.length === mergeBase.length && head !== mergeBase &&
      fixtureId === key && same(assertion, { method: 'GET', path: '/help', expectedStatus: 200 }) &&
      paired(headSamples, assertion.path, regression ? 404 : 200) && paired(baseSamples, assertion.path, 200) && current(repo, target))
    if (regression && ledger == null) throw Error('Missing regression fixture ledger')
    handoff(regression ? confirmedFinding(ledger, target) : ledger === null)
    const output = { target: { ...target }, fixtureId, assertion: { ...assertion }, result: null }
    if (!regression) return output
    const parent = tempParent(repo)
    staged(!testFileProblems(testFile).length && query(repo, 'ls-tree', '--full-tree', '--name-only', head, '--', testFile) === '')
    const root = mkdtempSync(join(parent, 'site-qa-audit-'))
    try {
      chmodSync(root, 0o700)
      const stateDir = join(root, 'staging'), publishedDir = join(root, 'published'), reproDir = join(stateDir, 'repro', 'F1')
      const path = join(reproDir, 'files', testFile), spec = join(reproDir, 'repro.json')
      const intake = join(stateDir, 'intake.json'), ledgerPath = join(stateDir, 'ledger.json')
      for (const dir of [dirname(path), publishedDir]) mkdirSync(dir, { recursive: true, mode: 0o700 })
      const inputs = [[intake, JSON.stringify({ repo, key, target })], [spec, JSON.stringify({ test_file: testFile })],
        [path, renderFixtureTest(executablePath, loadFixture)]]
      const originals = inputs.map(([file, content]) => {
        const bytes = Buffer.from(content, 'utf8')
        writePrivate(file, bytes)
        const original = snapshot(file)
        staged(original.bytes.equals(bytes))
        return [file, original]
      })
      const confirmed = structuredClone(ledger)
      confirmed.findings[0].reproduction_artifact = { written: true, test_file: testFile, path,
        how_it_fails: `GET /help returns 404 and triggers ${markerFor('F1')}.`, verdict: null, reason: '' }
      writeLedger(ledgerPath, confirmed)
      const baseline = readLedger(ledgerPath, key)
      staged(same(baseline, confirmed))
      originals.push([ledgerPath, snapshot(ledgerPath)])
      let active = true, result
      try {
        result = await stage({ expected: { ...target, stateDir, testFile }, publishedDir, confirmed: structuredClone(baseline),
          recheck: (dir, opts) => {
            staged(active && dir === stateDir && current(repo, target) && originals.every(([file, original]) => same(snapshot(file), original)))
            return recheck(stateDir, opts)
          } })
      } finally { active = false }
      return { ...output, result: structuredClone(result) }
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
}
