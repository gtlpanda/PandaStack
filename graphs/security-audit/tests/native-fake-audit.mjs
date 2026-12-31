// Runs whole native audits of the toy app on the fake `codex`, with chosen leaves declined or failing, and says which leaves were sent. Not a test file.
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { init, meta, mkRepo, sandbox } from './audit-fixtures.mjs'
import './native-state-home.mjs'
import { TOY_FILES } from './toy-app.mjs'
import { main } from '../skills/security-audit/audit-native.mjs'
import { recordKnown } from '../skills/security-audit/declined-steps.mjs'
import { nativeRunFile } from '../skills/security-audit/native-runs.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const FAKE = join(HERE, '..', '..', '..', 'tests', 'fixtures', 'fake-source-only-codex.mjs')
const ANSWERS = join(HERE, 'native-declining-answers.mjs')

// The rules (native-declining-answers.mjs) are patterns of agent IDs: `decline` in the provider's own words, `fail` as an ordinary failure. `answer` changes them between runs.
export function fakeAudit(name, { repo = mkRepo(TOY_FILES, name), ...firstRules } = {}) {
  const work = mkdtempSync(join(sandbox, `${name}-`)), auth = join(work, 'auth.json'), sentFile = join(work, 'sent'), rules = join(work, 'rules.json'), bin = join(work, 'codex')
  writeFileSync(auth, 'not-a-real-login-file', { mode: 0o600 })
  const answer = next => writeFileSync(rules, JSON.stringify(next))
  answer(firstRules)
  writeFileSync(bin, `#!/bin/sh\nFAKE_CODEX_ANSWER='${ANSWERS}' FAKE_RULES='${rules}' FAKE_SENT='${sentFile}' exec ${process.execPath} ${FAKE} "$@"\n`)
  chmodSync(bin, 0o755)
  const sent = () => (existsSync(sentFile) ? readFileSync(sentFile, 'utf8').trim().split('\n').filter(Boolean) : [])
  const own = ['--codex-bin', bin, '--auth-file', auth]
  // `onLine(line, dir)` sees each line as it is written: a place to change something in the middle of the run.
  async function call(argv, onLine = () => {}) {
    const lines = [], before = sent().length, dirOf = () => lines.map(l => /native run (\S+):/.exec(l)?.[1]).find(Boolean)
    const code = await main(argv, { log: l => { lines.push(l); onLine(l, dirOf()) } })
    return { code, lines, sent: sent().slice(before), dir: dirOf() }
  }
  // A run whose budget pauses it once `grant` agents were sent, wherever in a stage that is.
  async function pausedAfter(grant) {
    const { runDir } = init([repo, '--full', '--budget', '60', '--max-parallel', '2'])
    mkdirSync(dirname(nativeRunFile(runDir)), { recursive: true, mode: 0o700 })
    writeFileSync(nativeRunFile(runDir), JSON.stringify({ version: 1, grant, maxBudget: 60 }))
    return { ...await call(['resume', runDir, ...own]), dir: runDir }
  }
  return {
    repo, work, answer, pausedAfter,
    run: (extra = [], onLine) => call(['run', repo, '--full', ...(extra.includes('--budget') ? [] : ['--budget', '60']), '--max-parallel', '2', ...own, ...extra], onLine),
    resume: (dir, extra = []) => call(['resume', dir, ...own, ...extra]),
  }
}

// What reading the journal of another audit leaves behind when Codex declined these steps in it.
export const seenElsewhere = (dir, steps) => recordKnown(dir, { provider: 'codex', own: [], known: steps, unreadable: [] })
export const reportOf = dir => readFileSync(join(dir, 'REPORT.md'), 'utf8')

// What holds for every declined step, whatever it was: the run ends incomplete because of it, with its report; each agent was sent once; resuming sends nothing; and a new audit at the
// same commit, where nothing would be declined any more, ends incomplete too. Returns the two runs for what is particular to the step. `compare` adds an audit that declined nothing.
export async function declinedAudit(name, decline, { compare = false } = {}) {
  const f = fakeAudit(name, { decline })
  const first = await f.run()
  const declined = first.sent.filter(l => new RegExp(decline).test(l))
  assert.ok(declined.length > 0, `nothing was declined: ${first.sent.join(' ')}`)
  assert.equal(new Set(declined).size, declined.length, `a declined agent was sent again: ${first.sent.join(' ')}`)
  const ended = run => {
    assert.equal(run.code, 5, run.lines.join('\n'))
    assert.match(run.lines.at(-1), /^AUDIT: DONE status=incomplete .* declined=[1-9]/)
    assert.equal(meta(run.dir).incomplete_reason, 'provider_declined')
    assert.match(reportOf(run.dir), /### Declined by codex: [1-9]/)
    assert.match(reportOf(run.dir), /An audit on another provider may take them/)
  }
  ended(first)
  const resumed = await f.resume(first.dir)
  assert.deepEqual([resumed.code, resumed.sent], [5, []])
  f.answer({})
  const second = await f.run()
  ended(second)
  return { first, second, ...(compare && { plain: await fakeAudit(name).run() }) }
}
