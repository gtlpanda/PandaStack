import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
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
    async close() {
      if (child.connected) child.disconnect()
      await exited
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
  const unmarked = mkdtempSync(join(root, '.dev-native-projects-'))
  let holder, live, later
  try {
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
    rmSync(unmarked, { recursive: true, force: true })
  }
})

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = summary().fail ? 1 : 0
