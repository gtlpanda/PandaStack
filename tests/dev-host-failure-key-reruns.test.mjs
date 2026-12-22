// Exercise the installed verifier, its isolated environment and the actual step logs.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test, summary } from '../scripts/workflow-harness.mjs'
import { runVerification } from '../graphs/dev/skills/dev/host-verify.mjs'

const root = resolve(import.meta.dirname, '..')
const work = realpathSync(mkdtempSync(join(tmpdir(), 'reruns-')))
const runs = mkdtempSync(join(root, '.dev-reruns-'))
const saved = process.env.PATH
const has = name => spawnSync('/bin/sh', ['-c', 'command -v "$1"', 'sh', name]).status === 0
const write = (repo, path, bytes) => {
  mkdirSync(dirname(join(repo, path)), { recursive: true })
  writeFileSync(join(repo, path), bytes, { mode: 0o700 })
}

// Limit compilation to one worker and reuse the standard library across private HOMEs.
const bin = join(work, 'bin')
write(work, 'bin/go', '#!/bin/sh\nexport PATH="${PATH#*:}" GOMAXPROCS=1 GOCACHE="$(dirname "$0")/cache"\nexec go "$@"\n')
const rerun = async (name, tools, steps, setup) => {
  const missing = tools.filter(tool => !has(tool))
  await test(name + ' keeps a repeated failure distinct from a changed one',
    { skip: missing.length && 'missing ' + missing.join(', ') }, async () => {
      const results = []
      for (const id of ['Cart', 'Cart', 'Tax']) {
        const repo = mkdtempSync(join(work, 'repo-')), runDir = mkdtempSync(join(runs, 'run-'))
        setup(repo, id)
        try {
          if (tools.includes('go')) process.env.PATH = bin + ':' + saved
          const result = await runVerification({ root, repo, runDir, callId: 'check', deadlineMs: Date.now() + 180000 })
          assert.equal(result.verdict, 'FAIL')
          results.push(result.failures)
        } finally { process.env.PATH = saved }
      }
      for (const step of steps) {
        const [first, repeat, changed] = results.map(rows => rows.find(f => f.step === step)?.error_key)
        assert.ok(first && repeat && changed, 'missing failure for ' + step)
        assert.equal(first, repeat, step + ' changed on rerun')
        assert.notEqual(first, changed, step + ' ignored a different failure')
      }
    })
}

try {
  await test('no stack produces no repairable failure', async () => {
    const repo = mkdtempSync(join(work, 'empty-'))
    await assert.rejects(runVerification({ root, repo, runDir: runs, callId: 'empty',
      deadlineMs: Date.now() + 30000 }), /Invalid host verification/)
  })
  for (const [runner, lock] of [['spec'], ['tap'], ['npm'], ['pnpm', 'pnpm-lock.yaml'], ['bun', 'bun.lock']]) {
    const direct = !lock && runner !== 'npm'
    await rerun(runner, direct ? [] : [runner], [direct ? 'scripts/test.sh' : runner + ' run test'], (repo, id) => {
      write(repo, 'sum.test.cjs', "require('node:test')('" + id + "', () => require('node:assert/strict').equal(3, 4))")
      if (direct) write(repo, 'scripts/test.sh', '#!/bin/sh\nexec node --test --test-reporter=' + runner + '\n')
      else {
        write(repo, 'package.json', JSON.stringify({ name: 'fixture', scripts: { test: 'node --test' } }))
        if (lock) write(repo, lock, '')
      }
    })
  }
  await rerun('Go', ['go', 'gofmt'], ['go test ./...', 'gofmt -l . (fails if any file is listed)'], (repo, id) => {
    write(repo, 'go.mod', 'module example.org/shop\ngo 1.20\n')
    write(repo, id + '_test.go', 'package shop\nimport "testing"\nfunc Test' + id + '(t *testing.T){t.Fatal("wrong total")}\n')
  })
  await rerun('go vet', ['go'], ['go vet ./...'], (repo, id) => {
    write(repo, 'go.mod', 'module example.org/shop\ngo 1.20\n')
    write(repo, id + '.go', 'package shop\nimport "fmt"\nfunc Price(){fmt.Printf("%s", 2)}\n')
  })
  await rerun('Terraform', ['terraform'], ['terraform fmt -check -recursive', 'terraform validate'], (repo, id) => {
    mkdirSync(join(repo, '.terraform'))
    write(repo, id + '.tf', 'variable "' + id + '" {type=string}\noutput "price" {value=var.unknown}\n')
  })
} finally {
  rmSync(work, { recursive: true, force: true })
  rmSync(runs, { recursive: true, force: true })
}
if (summary().fail) process.exitCode = 1
