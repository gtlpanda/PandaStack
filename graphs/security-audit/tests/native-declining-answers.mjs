// The toy audit's scripted answers (native-e2e-answers.mjs), except for what a rules file says, as patterns of agent IDs: `decline`, `fail` for another reason, `failFirst` (only the first
// time), `replies` (a pattern to the fields its answer has instead), `interrupt` (Ctrl-C while it runs), `crash` (the audit cannot save the verifiers' history after it, until HISTORY_BLOCK is removed); and `onlyHunted: true`, every unit a hunter
// finds a lead in and no other. Not a test file.
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import toyAnswer from './native-e2e-answers.mjs'

const ID = [/agent ID (\S+?)\)/, /Your agent ID is (\S+?);/, /agent ID (\S+?)[ .]/]
export const HISTORY_BLOCK = 'agent-history.json.tmp'   // a directory where the helper writes its temporary file
const MESSAGES = { decline: 'This content was flagged for possible cybersecurity risk.', fail: 'the stream ended early' }
export default function answerFor(prompt) {
  const label = ID.map(re => re.exec(prompt)?.[1]).find(Boolean)
  appendFileSync(process.env.FAKE_SENT, `${label}\n`)
  const rules = JSON.parse(readFileSync(process.env.FAKE_RULES, 'utf8'))
  const matches = pattern => pattern && new RegExp(pattern).test(label)
  const times = readFileSync(process.env.FAKE_SENT, 'utf8').split('\n').filter(l => l === label).length
  const how = times === 1 && matches(rules.failFirst) ? 'fail' : Object.keys(MESSAGES).find(k => matches(rules[k]))
  if (matches(rules.interrupt)) process.kill(process.ppid, 'SIGINT')
  if (matches(rules.crash)) mkdirSync(join(process.env.HOME, '..', '..', HISTORY_BLOCK), { recursive: true })
  if (!how) {
    const answer = { ...toyAnswer(prompt), ...Object.entries(rules.replies ?? {}).find(([pattern]) => matches(pattern))?.[1] }
    return rules.onlyHunted && label === 'synth-recon' ? { ...answer, units: answer.units.filter(u => !/config/.test(u.canonical_refs.surface)) } : answer
  }
  for (const row of [{ type: 'thread.started', thread_id: 'fake' }, { type: 'error', message: MESSAGES[how] }, { type: 'turn.failed', error: { message: MESSAGES[how] } }]) console.log(JSON.stringify(row))
  process.exit(1)
}
