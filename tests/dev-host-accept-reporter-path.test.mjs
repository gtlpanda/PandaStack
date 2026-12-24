// runAcceptance must load its pinned reporter and keep node:test events whatever the install, repo and run paths,
// including the URL-special characters '#', '?' and '%XX'.
import assert from 'node:assert/strict'
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test, summary } from '../scripts/workflow-harness.mjs'
import { runAcceptance } from '../graphs/dev/skills/dev/host-accept.mjs'

const SOURCE = realpathSync(resolve(import.meta.dirname, '..'))
const DEV = join(SOURCE, 'graphs/dev/skills/dev')
const SPECIAL = 'C#?%23'
// A project outside the system temp roots, as in tests/dev-host-accept-run.test.mjs; .gitignore covers the prefix.
const BOX = mkdtempSync(join(SOURCE, '.dev-native-projects-'))
process.on('exit', () => rmSync(BOX, { recursive: true, force: true }))

// A repo with one passing and one failing node:test test, and an empty run dir, both under `under`.
function project(under) {
  const repo = join(under, 'repo'), runDir = join(under, 'run')
  mkdirSync(join(repo, 'scripts'), { recursive: true })
  mkdirSync(join(repo, 'tests'))
  mkdirSync(runDir)
  cpSync(join(SOURCE, 'scripts/workflow-harness.mjs'), join(repo, 'scripts/workflow-harness.mjs'))
  const file = join(repo, 'tests/node.test.mjs')
  writeFileSync(file, ["import { test } from 'node:test'", "import assert from 'node:assert/strict'",
    "test('pass', () => {})", "test('fail', () => assert.equal(1, 2))"].join('\n') + '\n')
  const expected = [['pass', 3], ['fail', 4]]
    .map(([type, line]) => ({ type, file, line, nesting: 0, skip: false, todo: false }))
  return { repo, runDir, expected }
}
async function run(accept, { repo, runDir }) {
  const [r] = await accept({ root: SOURCE, repo, runDir, files: [{ path: 'tests/node.test.mjs', harness: false }],
    deadlineMs: Date.now() + 300000 })
  return { code: r.code, events: r.events }
}

await test('an install path containing #, ? and %23 still loads the reporter and returns events', async () => {
  // The skill installed under a directory such as ~/code/C#/PandaStack: same bytes, so the pins still match.
  const tree = join(BOX, SPECIAL, 'dev')
  mkdirSync(tree, { recursive: true })
  for (const file of ['host-accept.mjs', 'host-verify.mjs', 'accept-runner.mjs', 'accept-reporter.mjs']) {
    copyFileSync(join(DEV, file), join(tree, file))
  }
  const copy = await import(pathToFileURL(join(tree, 'host-accept.mjs')).href)
  const p = project(mkdtempSync(join(BOX, 'plain-')))
  // Before the fix the reporter failed to load and the child's exit code rejected the whole batch.
  assert.deepEqual(await run(copy.runAcceptance, p), { code: 1, events: p.expected })
})

await test('repo and run paths containing #, ? and %23 keep the destination, runner and test paths', async () => {
  const p = project(join(BOX, SPECIAL + '-project'))
  assert.deepEqual(await run(runAcceptance, p), { code: 1, events: p.expected })
})
if (summary().fail) process.exitCode = 1
