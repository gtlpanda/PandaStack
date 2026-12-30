// Runs whole native audits of the toy app on the fake `codex`, with chosen leaves declined or failing, and says which leaves were sent. Not a test file.
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mkRepo, sandbox } from './audit-fixtures.mjs'
import { TOY_FILES } from './toy-app.mjs'
import { main } from '../skills/security-audit/audit-native.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const FAKE = join(HERE, '..', '..', '..', 'tests', 'fixtures', 'fake-source-only-codex.mjs')
const ANSWERS = join(HERE, 'native-declining-answers.mjs')

// `decline` and `fail` are patterns of agent IDs: one is declined in the provider's own words, the other ends as an ordinary failure. Both can be changed between runs.
export function fakeAudit(name, { decline = '', fail = '', repo = mkRepo(TOY_FILES, name) } = {}) {
  const work = mkdtempSync(join(sandbox, `${name}-`)), auth = join(work, 'auth.json'), sentFile = join(work, 'sent'), rules = join(work, 'rules.json'), bin = join(work, 'codex')
  writeFileSync(auth, 'not-a-real-login-file', { mode: 0o600 })
  const answer = next => writeFileSync(rules, JSON.stringify({ decline: '', fail: '', ...next }))
  answer({ decline, fail })
  writeFileSync(bin, `#!/bin/sh\nFAKE_CODEX_ANSWER='${ANSWERS}' FAKE_RULES='${rules}' FAKE_SENT='${sentFile}' exec ${process.execPath} ${FAKE} "$@"\n`)
  chmodSync(bin, 0o755)
  const sent = () => (existsSync(sentFile) ? readFileSync(sentFile, 'utf8').trim().split('\n').filter(Boolean) : [])
  const own = ['--codex-bin', bin, '--auth-file', auth]
  async function call(argv) {
    const lines = [], before = sent().length
    const code = await main(argv, { log: l => lines.push(l) })
    return { code, lines, sent: sent().slice(before), dir: lines.map(l => /native run (\S+):/.exec(l)?.[1]).find(Boolean) }
  }
  return {
    repo, answer,
    run: (extra = []) => call(['run', repo, '--full', ...(extra.includes('--budget') ? [] : ['--budget', '60']), '--max-parallel', '2', ...own, ...extra]),
    resume: dir => call(['resume', dir, ...own]),
  }
}
