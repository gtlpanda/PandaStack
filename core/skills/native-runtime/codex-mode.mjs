// The one reader of the machine setting for Codex's sandbox: ~/.config/pandastack/codex.json,
// {"builderSandbox": "on" | "off"}. "off" is for builder sessions only; review, hunt, audit and release steps stay
// sandboxed whatever it says. It is a machine file because a pull request can edit any repository file: a repository
// may only force the sandbox on. Hosts call this and pass the answer down; the argument builder never reads it.
import { readFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { record } from './boundary.mjs'

export const MODE_FILE = '.config/pandastack/codex.json'
const VALUES = ['on', 'off']
const invalid = message => Object.assign(new Error(message), { code: 'INVALID_CODEX_MODE' })

function machineValue(home) {
  if (typeof home !== 'string' || !isAbsolute(home)) return null
  const file = join(home, MODE_FILE)
  let text
  try { text = readFileSync(file, 'utf8') }
  catch (error) {
    if (error.code === 'ENOENT') return null
    throw invalid(`Cannot read ${file} (${error.code}).`)
  }
  let value
  try { value = JSON.parse(text) } catch { throw invalid(`${file} is not valid JSON.`) }
  if (!record(value) || Object.keys(value).join() !== 'builderSandbox' || !VALUES.includes(value.builderSandbox)) {
    throw invalid(`${file} must be exactly {"builderSandbox": "on"} or {"builderSandbox": "off"}.`)
  }
  return value.builderSandbox
}

/** Whether Codex builder sessions run sandboxed: `{builderSandbox: 'on' | 'off', source}`. */
export function readBuilderSandbox({ env, repoValue } = {}) {
  if (!record(env)) throw invalid('readBuilderSandbox needs the environment.')
  if (repoValue !== undefined && repoValue !== 'on') throw invalid('A repository can only set the Codex builder sandbox to "on".')
  const machine = machineValue(env.HOME)
  if (repoValue === 'on') return { builderSandbox: 'on', source: 'repository' }
  return machine === null ? { builderSandbox: 'on', source: 'default' } : { builderSandbox: machine, source: 'machine' }
}
