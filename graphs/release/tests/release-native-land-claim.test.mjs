// release-native-land-claim.test.mjs - /release-pr's person-approved `land` takes the one merge claim of its head
// (merge-record.mjs) before its merger is dispatched, as auto-merge and policy-merge do: one held already means no merger
// runs (S2a hunt r4 F7). Runs the real CLI on a temp repo with cp-08's fake codex (read, never changed) and a gh that
// fails every call. Run by scripts/test-workflow.mjs.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { test } from '../../../scripts/workflow-harness.mjs'

const ROOT = realpathSync(fileURLToPath(new URL('../../../', import.meta.url)))
const CLI = join(ROOT, 'graphs', 'release', 'skills', 'release-pr', 'release-native.mjs')
const FAKE_CODEX = join(ROOT, 'acceptance', 'codex-parity', 'cp-02f-fake-codex.cjs')
const ROLES = ['release-checker', 'scribe', 'merger', 'deploy-watcher', 'advisor']
const HEAD = 'a'.repeat(40)
const J = JSON.stringify
const wire = value => ({ json: J(value) })
const SNAP = wire({
  pr: { number: 7, state: 'OPEN', headRefOid: HEAD, headRefName: 'topic', baseRefName: 'main', mergeStateStatus: 'CLEAN', reviewDecision: 'APPROVED', isDraft: false, mergeCommit: '' },
  default_branch: 'main', merge_methods: ['squash'], checks: [{ name: 'ci', bucket: 'pass' }],
  deploy: { source: 'config', merge_method: 'squash', targets: [{ name: 'web', workflow: 'deploy.yml', status_command: '', health: 'https://app.example.invalid/health' }], missing_credentials: [] },
})
const MERGED = wire({ outcome: 'MERGED', merge_sha: 'c'.repeat(40), by_this_attempt: true, detail: 'merged' })
const WATCH_OK = wire({ targets: [{ name: 'web', evidence: 'MATCHED', health: 'OK', detail: 'run matched the merge commit' }] })
const ENV = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', LANG: 'C', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' }
const { assembleRoleInstructions } = await import(pathToFileURL(join(ROOT, 'core', 'skills', 'native-runtime', 'role-files.mjs')).href)
const roles = ROLES.map(role => ({ role, prefix: assembleRoleInstructions({ installationRoot: ROOT, name: role }).instructions + '\n\n' }))

async function flow(work) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'land-claim-')))
  try {
    const repo = join(dir, 'repo'), bin = join(dir, 'bin'), fake = join(dir, 'fake'), home = join(dir, 'home')
    for (const d of [repo, bin, fake, home]) mkdirSync(d)
    symlinkSync(process.execPath, join(bin, 'node'))
    writeFileSync(join(bin, 'gh'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
    cpSync(FAKE_CODEX, join(bin, 'codex')); chmodSync(join(bin, 'codex'), 0o755)
    const git = (...args) => { const r = spawnSync('git', ['-C', repo, ...args], { env: ENV, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout }
    git('init', '-q', '-b', 'main'); writeFileSync(join(repo, 'README.md'), '# app\n'); git('add', 'README.md'); git('commit', '-q', '-m', 'init')
    const script = replies => writeFileSync(join(fake, 'script.json'), J({ roles, replies }))
    let runs = 0
    const cli = (verb, extra = {}) => {
      const file = join(dir, `args-${++runs}.json`)
      writeFileSync(file, J({ repo, pr: 7, installationRoot: ROOT, codexBin: join(bin, 'codex'), env: { HOME: home, PATH: `${bin}:/usr/bin:/bin`, FAKE_CODEX_DIR: fake }, timeoutMs: 120000, ...extra }))
      const r = spawnSync(process.execPath, [CLI, verb, '--args-file', file], { encoding: 'utf8', env: { ...ENV, PATH: `${bin}:${process.env.PATH}`, HOME: home } })
      return { code: r.status, out: r.stdout ? JSON.parse(r.stdout) : null, err: r.stderr }
    }
    const spawned = () => existsSync(join(fake, 'calls.jsonl')) ? readFileSync(join(fake, 'calls.jsonl'), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l).role) : []
    const claimFile = join(realpathSync(join(repo, '.git')), 'pandastack', 'merge-claims', '7', `${HEAD}.json`)
    const attemptFile = join(repo, '.git', 'harness-release', '7', 'merge-attempt.json')
    script({ 'release-checker': SNAP })
    assert.equal(cli('ready').out?.status, 'ready-to-merge')
    const approve = { repo, pr: 7, head: HEAD, base: 'main' }
    const file = join(dir, 'approve.json'); writeFileSync(file, J(approve))
    assert.equal(spawnSync(process.execPath, [CLI, 'approve', '--args-file', file], { encoding: 'utf8', env: { ...ENV, PATH: `${bin}:${process.env.PATH}`, HOME: home } }).status, 0)
    script({ 'release-checker': SNAP, merger: MERGED, 'deploy-watcher': WATCH_OK })
    await work({ cli, spawned, claimFile, attemptFile })
  } finally { rmSync(dir, { recursive: true, force: true }) }
}

await test('land takes the merge claim of its head before its merger runs, naming land', () => flow(({ cli, spawned, claimFile, attemptFile }) => {
  const r = cli('land')
  assert.deepEqual([r.code, r.out?.status], [0, 'merged'], r.err)
  assert.equal(spawned().filter(role => role === 'merger').length, 1)
  const claim = JSON.parse(readFileSync(claimFile, 'utf8'))
  assert.deepEqual([claim.pr, claim.head, claim.base, claim.by], [7, HEAD, 'main', 'land'])
  assert.equal(JSON.parse(readFileSync(attemptFile, 'utf8')).head, HEAD)
}))

await test('a merge claim of the head another path holds: land dispatches no merger and records no attempt', () => flow(({ cli, spawned, claimFile, attemptFile }) => {
  mkdirSync(join(claimFile, '..'), { recursive: true })
  writeFileSync(claimFile, J({ url: 'https://github.com/o/r/pull/7', pr: 7, head: HEAD, base: 'main', at: new Date().toISOString(), method: 'merge', by: 'auto-merge' }))
  const r = cli('land')
  assert.deepEqual([r.code, r.out?.status], [0, 'escalate'], r.err)
  assert.deepEqual(spawned().filter(role => role === 'merger'), [], 'no merger was spawned')
  assert.equal(existsSync(attemptFile), false, 'the claim is taken first: no attempt of its own')
  assert.equal(JSON.parse(readFileSync(claimFile, 'utf8')).by, 'auto-merge', 'the other path\'s claim is untouched')
}))
