// pnpm 10 and 11 write in their store at every install. private-node-modules.test.mjs must be green on a machine that has
// one of those versions: a limited run writes in a view of the store.
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { test, REPO } from '../../../scripts/workflow-harness.mjs'
import { NO_ISOLATION } from './isolation.mjs'

// Stands in for pnpm, so the test does not depend on the version that is installed. It has the commands that
// private-node-modules.test.mjs uses. Its store lies next to its bin folder, as in pnpm's own home folder. With
// `writesInStore`, an install links the project into <store>/projects, as pnpm 10 does; nothing here fails on purpose.
const standIn = (version, writesInStore) => `#!/usr/bin/env node
const fs = require('node:fs'), { join } = require('node:path')
const { spawnSync } = require('node:child_process'), { createHash } = require('node:crypto')
const [command, ...rest] = process.argv.slice(2)
const manifest = () => JSON.parse(fs.readFileSync('package.json', 'utf8'))
const useStore = () => {
  if (!${writesInStore}) return
  const projects = join(__dirname, '..', 'store', 'projects'), project = process.cwd()
  fs.mkdirSync(projects, { recursive: true })
  const link = join(projects, createHash('sha256').update(project).digest('hex'))
  fs.rmSync(link, { force: true })
  fs.symlinkSync(project, link)
}
const commands = {
  '--version': () => console.log('${version}'),
  pack: () => { const { name, version } = manifest(); fs.writeFileSync(join(rest[rest.indexOf('--pack-destination') + 1], name + '-' + version + '.tgz'), 'packed') },
  install: () => {
    useStore()
    for (const name of Object.keys(manifest().dependencies ?? {})) {
      const folder = join('node_modules', name)
      fs.rmSync(folder, { recursive: true, force: true })
      fs.mkdirSync(folder, { recursive: true })
      fs.writeFileSync(join(folder, 'package.json'), JSON.stringify({ name, version: '1.0.0' }))
    }
    fs.writeFileSync('pnpm-lock.yaml', "lockfileVersion: '9.0'\\n")
  },
  remove: () => {
    useStore()
    const changed = manifest()
    for (const name of rest) { delete changed.dependencies[name]; fs.rmSync(join('node_modules', name), { recursive: true, force: true }) }
    fs.writeFileSync('package.json', JSON.stringify(changed))
  },
  run: () => { process.exitCode = spawnSync('sh', ['-c', manifest().scripts[rest[0]]], { stdio: 'inherit' }).status ?? 1 },
}
if (!Object.hasOwn(commands, command)) throw new Error('the stand-in for pnpm has no command ' + command)
commands[command]()
`

// Runs the real test file with this pnpm first in PATH.
function runWith(version, writesInStore) {
  const root = mkdtempSync(join(tmpdir(), 'pnpm-version-'))
  try {
    const bin = join(root, 'pnpm-home/bin'), pnpm = join(bin, 'pnpm')
    mkdirSync(bin, { recursive: true })
    writeFileSync(pnpm, standIn(version, writesInStore))
    chmodSync(pnpm, 0o755)
    const result = spawnSync(process.execPath, [join(REPO, 'graphs/hunt/tests/private-node-modules.test.mjs')],
      { encoding: 'utf8', env: { ...process.env, PATH: bin + delimiter + process.env.PATH } })
    const output = result.stdout + result.stderr
    return { status: result.status, output, failed: output.split('\n').filter(line => line.startsWith('  FAIL ')) }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

await test('private-node-modules.test.mjs is green with pnpm 12, and with pnpm 10, which must write in its store', { skip: NO_ISOLATION }, () => {
  // First without the write: whatever fails below then fails because of the store.
  const pnpm12 = runWith('12.9.1', false)
  assert.equal(pnpm12.status, 0, `the stand-in for pnpm 12 does not work here\n${pnpm12.output}`)

  const pnpm10 = runWith('10.27.0', true)
  assert.deepEqual([pnpm10.status, pnpm10.failed], [0, []],
    `private-node-modules.test.mjs fails on a machine with pnpm 10\n${pnpm10.output}`)
})
