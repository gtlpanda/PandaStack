// A Claude model name a user types (--model, AUTOBUILD_MODEL, a project's autobuild.json) on Codex: shared by
// autobuild, /build-app and the hunt through launch settings (G5.1b, D137). The family names a fixed Codex role
// of agent-config.json's codex block, never the claude block, so editing Claude's models never changes Codex:
// opus -> orchestrator, fable -> advisor, sonnet -> subagents, haiku -> probe. Role equivalents, not claims of
// identical capability. The names accepted are exactly the old table's: opus, sonnet and haiku in any case, bare
// or claude- prefixed, alone or followed by '-'; fable only as exactly `fable`. Any other claude-* name is refused;
// anything else (an explicit model id) passes through. The config is read only when a family matches.
import { cachedAgentConfig } from '../../../scripts/agent-config.mjs'

const FAMILY = /^(?:claude-)?(opus|sonnet|haiku)(?:-|$)/i
const FAMILY_ROLES = Object.freeze({ opus: 'orchestrator', fable: 'advisor', sonnet: 'subagents', haiku: 'probe' })

export function codexModel(model, config) {
  if (config !== undefined && (config === null || typeof config !== 'object' || typeof config.codex !== 'object' || config.codex === null)) {
    throw new TypeError('codexModel: the second argument must be an agent config (call it with one argument, not as a map callback)')
  }
  const family = model === 'fable' ? 'fable' : FAMILY.exec(model)?.[1]?.toLowerCase()
  if (family !== undefined) return (config ?? cachedAgentConfig()).codex[FAMILY_ROLES[family]].model
  if (/^claude-/i.test(model)) throw new Error(`No Codex equivalent for ${model}; set an explicit model id`)
  return model
}
