// A sandboxed run starts its tools by bare name (unshare, sh, ip, setpriv, timeout) from a working
// directory that holds code under test. A relative or empty PATH entry would let that directory
// supply one of them, so sandboxEnv() keeps only absolute entries.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { sandboxEnv } from '../skills/bughunt/evidence.mjs'

const SYSTEM = ['/usr/bin', '/bin'].join(delimiter)

test('sandboxEnv keeps absolute PATH entries in order and drops the rest', () => {
  const mixed = ['rel', '/usr/bin', '', '.', './x', '/bin', '../up'].join(delimiter)
  assert.equal(sandboxEnv({ PATH: mixed }).PATH, SYSTEM)
  assert.equal(sandboxEnv({ PATH: '/opt/tools' }).PATH, '/opt/tools')
})

test('sandboxEnv never leaves PATH empty, which would mean the working directory', () => {
  for (const PATH of ['', '.', ['.', 'bin', ''].join(delimiter)]) assert.equal(sandboxEnv({ PATH }).PATH, SYSTEM)
  assert.equal('PATH' in sandboxEnv({}), false)
})

test('a tool planted in the working directory is not found through a relative PATH entry', { skip: process.platform === 'win32' && 'POSIX lookup' }, () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sandbox-path-')))
  try {
    const tool = 'planted-launcher'
    for (const dir of [root, join(root, 'bin')]) {
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, tool), '#!/bin/sh\necho planted\n')
      chmodSync(join(dir, tool), 0o755)
    }
    const inherited = ['.', 'bin', '', '/usr/bin', '/bin'].join(delimiter)
    // Positive control: the same layout does run the planted tool when PATH is passed through as is.
    const control = spawnSync(tool, [], { cwd: root, env: { PATH: inherited }, encoding: 'utf8' })
    assert.equal(control.stdout, 'planted\n', 'the layout must be able to run the planted tool')
    const run = spawnSync(tool, [], { cwd: root, env: sandboxEnv({ PATH: inherited }), encoding: 'utf8' })
    assert.equal(run.error?.code, 'ENOENT')
    assert.notEqual(run.stdout, 'planted\n')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
