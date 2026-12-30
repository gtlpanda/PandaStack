// Exercise all autobuild launch roles with a fixture-only provider entry.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test as nodeTest } from 'node:test'
import { pathToFileURL } from 'node:url'
import { CLI, FAKE, project } from '../graphs/autobuild/tool/test-fixtures/project.mjs'
import { test as workflowTest } from '../scripts/workflow-harness.mjs'

const direct = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url
const test = direct ? nodeTest : workflowTest

await test('a fixture provider handles builder, probe and review launches', () => {
  const root = project(['F-1'], { finalReview: true, maxLimitWaitHours: 0.001 })
  try {
    const script = join(root, '.harness-script.json')
    const calls = `${script}.roles`
    writeFileSync(script, JSON.stringify([{ auth: true }, { ok: true }, { build: 'F-1' }, { review: true }]))
    const state = join(root, '.harness')
    mkdirSync(state)
    const bin = join(state, 'fixture-tool.mjs')
    writeFileSync(bin, `#!/usr/bin/env node\nawait import(${JSON.stringify(pathToFileURL(FAKE).href)})\n`, { mode: 0o700 })
    const details = new URL('../core/skills/native-runtime/launch-settings.mjs', import.meta.url)
    const launch = new URL('../graphs/autobuild/tool/lib/provider-launch.mjs', import.meta.url)
    const config = new URL('../graphs/autobuild/tool/lib/config.mjs', import.meta.url)
    const loop = new URL('../graphs/autobuild/tool/lib/loop.mjs', import.meta.url)
    const fixture = `
      import { registerHooks } from 'node:module'
      registerHooks({
        load(url, context, nextLoad) {
          const loaded = nextLoad(url, context)
          if (url === ${JSON.stringify(details.href)}) {
            return { ...loaded, source: loaded.source + \`
              providers.set('fixture', {
                ...providerDetails('claude'), binKey: 'fixtureBin', launchProtocol: 'fixture-cli'
              })
            \` }
          }
          if (url === ${JSON.stringify(launch.href)}) {
            return { ...loaded, source: loaded.source + \`
              import { appendFileSync } from 'node:fs'
              launchers.set('fixture-cli', {
                session(config, options, context) {
                  appendFileSync(process.env.FIXTURE_CALLS, options.role + '\\\\n')
                  return launchers.get('claude-cli').session({
                    ...config, backend: 'claude', claudeBin: config.fixtureBin
                  }, options, context)
                },
                probe(config, logFile, track) {
                  appendFileSync(process.env.FIXTURE_CALLS, 'probe\\\\n')
                  return launchers.get('claude-cli').probe({
                    ...config, backend: 'claude', claudeBin: config.fixtureBin
                  }, logFile, track)
                }
              })
            \` }
          }
          return loaded
        }
      })
      const { loadConfig } = await import(${JSON.stringify(config.href)})
      const { runLoop } = await import(${JSON.stringify(loop.href)})
      const selected = loadConfig(process.cwd(), process.env, { backend: 'claude' })
      process.exitCode = await runLoop({ ...selected, backend: 'fixture', fixtureBin: process.env.FIXTURE_BIN })
    `
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', fixture], {
      cwd: root, encoding: 'utf8', timeout: 30000,
      env: {
        PATH: process.env.PATH,
        HOME: state,
        AUTOBUILD_CLI: CLI,
        AUTOBUILD_CLAUDE_BIN: join(root, 'unselected'),
        AUTOBUILD_CODEX_BIN: join(root, 'unselected'),
        AUTOBUILD_STATE_HOME: join(state, 'shared'),
        AUTOBUILD_BUGHUNT: '0',
        AUTOBUILD_MAX_SLEEP_MS: '300',
        FAKE_CLAUDE_SCRIPT: script,
        PANDASTACK_RUNS_DIR: join(root, '.git', 'pandastack-runs'),
        FIXTURE_BIN: bin,
        FIXTURE_CALLS: calls
      }
    })
    assert.equal(existsSync(calls) ? readFileSync(calls, 'utf8') : '', 'builder\nprobe\nbuilder\nreview\n',
      child.error?.message ?? child.stdout + child.stderr)
    assert.equal(child.status, 0, child.stdout + child.stderr)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
