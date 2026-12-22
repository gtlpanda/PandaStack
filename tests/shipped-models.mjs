// What a test should expect on Codex for a typed Claude model name, from the shipped agent-config.json, so a
// model change in that file is not a test edit. The family -> role table (D137) is written out here on purpose,
// independent of core/skills/native-runtime/codex-models.mjs, so the tests still check that code's mapping.
import { readAgentConfig } from '../scripts/agent-config.mjs'

export const SHIPPED = readAgentConfig()
const ROLE_OF = Object.freeze({ opus: 'orchestrator', fable: 'advisor', sonnet: 'subagents', haiku: 'probe' })

export function shippedCodexModel(claudeName) {
  const role = ROLE_OF[claudeName]
  if (role === undefined) throw new Error(`shippedCodexModel: not a Claude family name: ${claudeName}`)
  return SHIPPED.codex[role].model
}
