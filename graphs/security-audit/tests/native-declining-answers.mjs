// The toy audit's scripted answers (native-e2e-answers.mjs), except that the agent IDs a rules file names are declined, or fail for another reason. Not a test file.
import { appendFileSync, readFileSync } from 'node:fs'
import toyAnswer from './native-e2e-answers.mjs'

const ID = [/agent ID (\S+?)\)/, /Your agent ID is (\S+?);/, /agent ID (\S+?)[ .]/]
const MESSAGES = { decline: 'This content was flagged for possible cybersecurity risk.', fail: 'the stream ended early' }
export default function answerFor(prompt) {
  const label = ID.map(re => re.exec(prompt)?.[1]).find(Boolean)
  appendFileSync(process.env.FAKE_SENT, `${label}\n`)
  const rules = JSON.parse(readFileSync(process.env.FAKE_RULES, 'utf8'))
  const how = Object.keys(MESSAGES).find(k => rules[k] && new RegExp(rules[k]).test(label))
  if (!how) return toyAnswer(prompt)
  for (const row of [{ type: 'thread.started', thread_id: 'fake' }, { type: 'error', message: MESSAGES[how] }, { type: 'turn.failed', error: { message: MESSAGES[how] } }]) console.log(JSON.stringify(row))
  process.exit(1)
}
