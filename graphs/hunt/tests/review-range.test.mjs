import assert from 'node:assert/strict'
import cp from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import nodeTest from 'node:test'
import { test as workflowTest } from '../../../scripts/workflow-harness.mjs'
import { emptyLedger, writeLedger } from '../../../core/skills/findings/findings.mjs'
import { reviewStatus } from '../skills/bughunt/review-status.mjs'
import { publishNativeRefusal } from '../skills/bughunt/native-status.mjs'
import { gateDecision } from '../skills/bughunt/gate.mjs'

const test = import.meta.main ? nodeTest : workflowTest
await test('a supplied PR base requires a proven range even for a passing exact-head ledger', () => {
  const repo = mkdtempSync(join(realpathSync(tmpdir()), 'review-range-'))
  const original = cp.spawnSync, saved = process.env
  try {
    process.env = { PATH: saved.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' }
    const git = (...args) => cp.execFileSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args], { encoding: 'utf8' }).trim()
    git('init', '-q', '-b', 'main')
    const commit = (name, parent) => {
      writeFileSync(join(repo, 'change.js'), name)
      git('add', 'change.js')
      return git('commit-tree', git('write-tree'), '-m', name, ...(parent ? ['-p', parent] : []))
    }
    const base = commit('base'), first = commit('first', base), head = commit('second', first)
    git('update-ref', 'refs/remotes/origin/main', base)
    git('update-ref', 'refs/heads/topic', head)
    const gh = join(repo, 'fake gh')
    writeFileSync(gh, `#!/bin/sh\necho '{"number":7,"headRefOid":"${head}","baseRefName":"main"}'\n`, { mode: 0o700 })
    const gate = command => gateDecision(command, repo, { env: { PANDASTACK_GATE_GH: gh } })
    const record = mergeBase => writeLedger(join(repo, '.git/bughunt/pr-7/ledger.json'), {
      ...emptyLedger('pr-7'), target: { head, mergeBase, pr: 7 }, status: 'done', runs: [{ status: 'done', head }],
    })
    record(first)
    assert.equal(reviewStatus(repo, head).disposition, 'pass')
    assert.equal(reviewStatus(repo, head, { base }).hunted, false)
    let fault, seen, missingTree = false
    cp.spawnSync = (bin, args, options) => {
      if (bin === 'git' && args.includes('merge-base') && !args.includes('--is-ancestor')) {
        seen = options.env?.GIT_NO_LAZY_FETCH
        if (fault) return fault
      }
      if (missingTree && bin === 'git' && args.includes('diff')) return { status: 128, stderr: 'missing tree' }
      return original(bin, args, options)
    }
    syncBuiltinESMExports()
    for (fault of [{ status: 128 }, { status: 1 }, { status: null, signal: 'SIGTERM' },
      { status: 0, stdout: '' }, { status: 0, stdout: base + '\n' + first }]) {
      const result = reviewStatus(repo, head, { base })
      assert.equal(result.hunted, false)
      assert.equal(result.docsOnly, false)
      assert.match(result.reason, /merge base/i)
      assert.equal(seen, '1')
    }
    for (const command of ['gh pr merge 7', 'gh pr create --head topic --base main']) {
      assert.match(gate(command), /multiple merge bases/i)
      assert.doesNotMatch(gate(command), /fetch/i)
    }
    fault = { status: 128 }
    assert.match(gate('gh pr merge 7'), /fetch/i)
    assert.match(gate('gh pr create --head topic --base main'), /fetch/i)
    record(base)
    assert.equal(reviewStatus(repo, head, { base }).hunted, false)
    fault = null
    process.env.GIT_TRACE = '1'
    assert.equal(reviewStatus(repo, head, { base }).disposition, 'pass')
    assert.equal(gate('gh pr merge 7'), null)
    delete process.env.GIT_TRACE
    assert.equal(reviewStatus(repo, head, { base: commit('unrelated') }).hunted, false)
    missingTree = true
    const unavailable = reviewStatus(repo, head, { base })
    assert.deepEqual([unavailable.hunted, unavailable.docsOnly], [false, false])
    assert.match(unavailable.reason, /tree/i)
    assert.match(gate('gh pr merge 7'), /tree/i)
    const common = join(repo, '.git'), dir = 'bughunt/pr-7/native/fixture'
    publishNativeRefusal({ common, runDir: join(common, dir), intake: { target: { kind: 'branch', label: 'topic', base, head } },
      leaf: { id: '001-hunter', role: 'hunter', label: 'fixture' },
      protocol: { path: dir + '/001-hunter.jsonl', bytes: 1, sha256: 'a'.repeat(64), event: 'turn.failed', line: 1 } })
    assert.equal(reviewStatus(repo, head, { base }).kind, 'provider_refusal')
  } finally {
    cp.spawnSync = original
    syncBuiltinESMExports()
    process.env = saved
    rmSync(repo, { recursive: true, force: true })
  }
})
