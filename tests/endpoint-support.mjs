// G5.2b support for the wrapper tests that run a graph end to end on a named Codex endpoint
// (spec/contracts/g5-codex-endpoints.md, "A run of several steps"). Not a test file itself.
//
// A copy of this checkout whose agent-config.json defines endpoints `local` and `other`. The wrapper, the host
// and the config are all the copy's, so an endpoint reaches the leaves the way an installed tree sends it.
import assert from 'node:assert/strict'
import { cpSync, existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const ROOT = realpathSync(resolve(import.meta.dirname, '..'))
export const LOCAL_URL = 'http://127.0.0.1:11434/v1'
const OTHER_URL = 'https://models.example.com/v1'
// Each role's model names its endpoint, so a leaf's argv shows which endpoint chose it.
const endpointConfig = (baseUrl, name) => ({ baseUrl, orchestrator: { model: `${name}-orchestrator` },
  advisor: { model: `${name}-advisor`, effort: 'high' }, subagents: { model: `${name}-subagent`, effort: 'medium' },
  probe: { model: `${name}-probe` }, agentOverrides: { checker: { model: `${name}-checker` } } })

/** Rewrites `tree`'s agent-config.json as this checkout's, plus `local` at `localUrl` and `other`. */
export function writeEndpoints(tree, localUrl = LOCAL_URL) {
  const config = JSON.parse(readFileSync(join(ROOT, 'agent-config.json'), 'utf8'))
  config.codex.endpoints = { local: endpointConfig(localUrl, 'local'), other: endpointConfig(OTHER_URL, 'other') }
  writeFileSync(join(tree, 'agent-config.json'), JSON.stringify(config, null, 2) + '\n')
}

/** Copies this checkout's code, without its tests, to `<dir>/tree` and defines both endpoints there. Returns the tree. */
export function endpointTree(dir) {
  const tree = join(dir, 'tree')
  for (const rel of ['core', 'scripts', 'kit', 'spec', 'graphs', 'agent-config.json']) {
    const from = join(ROOT, rel)
    if (!existsSync(from)) continue
    cpSync(from, join(tree, rel), { recursive: true, filter: source => !/(^|\/)(tests|test-native)(\/|$)/.test(source.slice(ROOT.length)) })
  }
  writeEndpoints(tree)
  return tree
}

/** The `-c model_provider=…` values in a leaf's argv: none on the account's own provider. */
export const providerOverrides = argv => argv.filter(arg => arg.startsWith('model_provider='))

/** Asserts one fake-codex call ran on endpoint `name`: its provider, the role's model there, and no user config. */
export function assertEndpointCall(call, name) {
  assert.deepEqual(providerOverrides(call.argv), [`model_provider="pandastack-${name}"`], `${call.role} provider`)
  const role = ['advisor', 'checker'].includes(call.role) ? call.role : 'subagent'
  assert.equal(call.model, `${name}-${role}`, `${call.role} model`)
  assert.ok(call.argv.includes('--ignore-user-config'), `${call.role} ignores the user config`)
}
