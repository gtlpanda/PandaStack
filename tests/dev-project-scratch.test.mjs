import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test, summary } from '../scripts/workflow-harness.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const setup = new URL('./dev-native-support.mjs', import.meta.url).href
const workerCode = `
  const { PROJECTS, WORK } = await import(process.argv[1])
  process.on('disconnect', () => process.exit(0))
  process.send({ projects: PROJECTS, work: WORK })
`
const holderCode = `
  process.on('disconnect', () => process.exit(0))
  process.send({})
`

async function start(code, cwd = root, args = []) {
  const child = spawn(process.execPath, ['--input-type=module', '--eval', code, ...args], {
    cwd, stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  })
  const exited = once(child, 'exit')
  const [paths] = await Promise.race([
    once(child, 'message'),
    exited.then(([code, signal]) => assert.fail(`fixture exited before ready: ${code ?? signal}`)),
  ])
  return {
    ...paths,
    async interrupt(signal) {
      assert.equal(child.kill(signal), true)
      return exited
    },
    async leave() {
      if (child.connected) child.disconnect()
      await exited
    },
    async close() {
      await this.leave()
      for (const path of Object.values(paths)) rmSync(path, { recursive: true, force: true })
    },
  }
}
const startFixture = () => start(workerCode, root, [setup])

for (const signal of ['SIGINT', 'SIGTERM']) {
  await test(`dev project fixture cleans up on ${signal}`, async () => {
    const fixture = await startFixture()
    try {
      assert.equal(existsSync(fixture.projects), true)
      const [status] = await fixture.interrupt(signal)
      assert.equal(existsSync(fixture.projects), false, 'the interrupted folder must be removed')
      assert.equal(status, signal === 'SIGINT' ? 130 : 143)
    } finally { await fixture.close() }
  })
}

await test('later dev fixtures reclaim dead projects once all holders leave', async () => {
  const abandoned = await startFixture()
  let unmarked, holder, live, later
  try {
    unmarked = mkdtempSync(join(root, '.dev-native-projects-'))
    holder = await start(holderCode, abandoned.projects)
    await abandoned.interrupt('SIGKILL')
    live = await startFixture()
    assert.equal(existsSync(abandoned.projects), true, 'a holder still has this folder as its cwd')
    await holder.close()
    later = await startFixture()
    assert.equal(existsSync(abandoned.projects), false, 'the marked folder has lost its owner and holder')
    assert.equal(existsSync(live.projects), true, 'another fixture owner is still live')
    assert.equal(existsSync(unmarked), true, 'a matching name alone is not ownership')
  } finally {
    for (const fixture of [later, live, holder, abandoned]) await fixture?.close()
    if (unmarked) rmSync(unmarked, { recursive: true, force: true })
  }
})

await test('a dead process number from another PID namespace, or an unknown one, does not make a folder reclaimable', async () => {
  for (const place of ['linux:another-boot:pid:[1]', null, undefined]) {
    const other = await startFixture()
    let later
    try {
      await other.interrupt('SIGKILL')
      const file = join(other.projects, '.pandastack-dev-projects.json')
      writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), place }))
      later = await startFixture()
      assert.equal(existsSync(other.projects), true, `its owner may be alive elsewhere (${place})`)
    } finally { for (const fixture of [later, other]) await fixture?.close() }
  }
})

const helper = new URL('./dev-project-scratch.mjs', import.meta.url).href
// Runs `before`, then makes one folder; reports its path, exits normally.
const makeOne = async before => {
  return start(`${before}
    const { makeDevProjectScratch } = await import(process.argv[1])
    let dir = null
    try { dir = makeDevProjectScratch(process.argv[2]) } catch { dir = globalThis.failedIn }
    process.on('disconnect', () => process.exit(0))
    process.send({ dir })`, root, [helper, root])
}

await test('a process that is PID 1 removes its folder on a normal exit', async () => {
  const worker = await makeOne("Object.defineProperty(process, 'pid', { value: 1 })")
  try {
    assert.equal(existsSync(worker.dir), true)
    await worker.leave()
    assert.equal(existsSync(worker.dir), false)
  } finally { await worker.close() }
})

await test('a folder whose marker cannot be written is removed at once', async () => {
  const worker = await makeOne(`
    const fs = (await import('node:fs')).default, { dirname } = await import('node:path')
    fs.writeFileSync = file => { globalThis.failedIn = dirname(file); throw Object.assign(new Error('full'), { code: 'ENOSPC' }) }
    ;(await import('node:module')).syncBuiltinESMExports()`)
  try {
    assert.match(worker.dir, /\.dev-native-projects-/, 'the write was tried')
    assert.equal(existsSync(worker.dir), false)
  } finally { await worker.close() }
})

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = summary().fail ? 1 : 0
