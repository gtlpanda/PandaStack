// endpoint-notice-git-metadata.test.mjs - the notice a hunt prints before a named endpoint gets any work also names what Codex
// itself tells every endpoint about the repository (spec/contracts/g5-codex-endpoints.md, "What an endpoint receives").
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from '../../../scripts/workflow-harness.mjs'
import { DEFAULTS, codexModel } from '../../autobuild/tool/lib/config.mjs'
import { prepareHunt } from '../skills/bughunt/land.mjs'
import { runNativeHunt } from '../skills/bughunt/native-runner.mjs'

const WORK = realpathSync(mkdtempSync(join(tmpdir(), 'endpoint-notice-')))
process.on('exit', () => rmSync(WORK, { recursive: true, force: true }))
const ENDPOINT = { name: 'other', baseUrl: 'https://models.example.com/v1' }

// A prepared hunt of a repository whose origin is a private host with a login in its address.
function preparedHunt() {
  const repo = join(WORK, 'repo')
  const git = (...argv) => {
    const r = spawnSync('git', ['-C', repo, '-c', 'core.hooksPath=/dev/null', ...argv], { encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr)
  }
  const commit = (text, message) => { writeFileSync(join(repo, 'index.mjs'), text); git('add', '.'); git('commit', '-qm', message) }
  mkdirSync(repo)
  git('init', '-q', '-b', 'main'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@localhost')
  git('remote', 'add', 'origin', 'https://user:not-a-real-token@git.internal.example/team/repo.git') // allow-secret: made up
  commit('export const add = (a, b) => a + b;\n', 'base')
  git('switch', '-qc', 'feature/test')
  commit('export const add = (a, b) => Number(a) + Number(b);\n', 'feature')
  const { stateDir, ...rest } = prepareHunt({ repo, target: 'feature/test', base: 'main', stamp: 'test' })
  assert.ok(stateDir, JSON.stringify(rest))
  const config = { ...structuredClone(DEFAULTS), root: repo, codexBin: 'never-started', backend: 'codex',
    model: codexModel(DEFAULTS.model), subagentModel: codexModel(DEFAULTS.subagentModel), probeModel: codexModel(DEFAULTS.probeModel) }
  return { repo, stateDir, tree: join(stateDir, 'tree'), config, mode: 'discover' }
}

await test('the notice of what an endpoint receives names the git remotes, the latest commit and the installation id', async () => {
  const lines = []
  // Stopped from the start: the notice comes before the first step, so no model is needed to see it.
  await runNativeHunt({ ...preparedHunt(), reproduceOn: ENDPOINT, stopped: () => true, log: line => lines.push(String(line)) })
  const from = lines.findIndex(line => line.includes(ENDPOINT.baseUrl))
  assert.notEqual(from, -1, `no notice names the endpoint's address:\n${lines.join('\n')}`)
  const firstStep = lines.findIndex((line, i) => i > from && line.includes('hunt phase:'))
  const notice = lines.slice(from, firstStep === -1 ? undefined : firstStep).join('\n')
  const unnamed = Object.entries({ 'git remote URLs': /remote/i, 'latest commit': /commit/i, 'installation id': /installation/i })
    .filter(([, words]) => !words.test(notice)).map(([what]) => what)
  assert.deepEqual(unnamed, [], `BUGHUNT-F6 the notice does not say that Codex also sends the endpoint: ${unnamed.join(', ')}. It says:\n${notice}`)
})
