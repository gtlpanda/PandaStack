import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { test } from '../../../scripts/workflow-harness.mjs'

// Keep the process-wide mocks and the probe cache out of other workflow tests.
await test('the namespace probe and every wrapper share one physical launcher', () => {
  const source = `
    import assert from 'node:assert/strict'
    import fs from 'node:fs'
    import cp from 'node:child_process'
    import { syncBuiltinESMExports } from 'node:module'
    const { isolation, wrapIsolation } = await import(${JSON.stringify(new URL('../skills/bughunt/evidence.mjs', import.meta.url).href)})
    Object.defineProperty(process, 'platform', { value: 'linux' })
    process.getuid = process.getgid = () => 1000
    process.env.PATH = ':relative:/tools'
    const probes = [], resolved = []
    fs.readlinkSync = () => 'namespace'
    fs.realpathSync = path => {
      resolved.push(path)
      if (process.argv[2] === 'missing') throw Error('missing')
      return '/physical/unshare'
    }
    fs.accessSync = () => {}
    fs.statSync = () => ({ isFile: () => true })
    cp.spawnSync = path => { probes.push(path); return { status: process.argv[2] === 'denied' ? 1 : 0 } }
    syncBuiltinESMExports()
    const ok = process.argv[2] === 'ok'
    assert.equal(isolation().pidns, ok)
    process.env.PATH = '/other'
    for (const arg of ['first', 'second']) {
      const wrap = () => wrapIsolation([arg], 1000)
      if (ok) assert.equal(wrap()[0], '/physical/unshare')
      else assert.throws(wrap, { code: 'ISOLATION_UNAVAILABLE' })
    }
    assert.deepEqual(resolved, ['/tools/unshare'])
    assert.deepEqual(probes, process.argv[2] === 'missing' ? [] : ['/physical/unshare'])
  `
  for (const mode of ['ok', 'missing', 'denied']) {
    const result = spawnSync(process.execPath, ['--input-type=module', '--eval', source, '--', process.execPath, mode], { encoding: 'utf8', timeout: 5000 })
    assert.equal(result.status, 0, result.stderr)
  }
})
