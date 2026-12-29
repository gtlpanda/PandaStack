// Select the CLI operations supported by each model provider.
import { readClaudeResult } from './claude-result.mjs'
import { readCodexResult } from './codex-result.mjs'

const adapters = new Map([
  ['claude', Object.freeze({ readResult: readClaudeResult })],
  ['codex', Object.freeze({ readResult: readCodexResult })]
])

// An explicit default preserves the caller's existing selection for older inputs.
export function providerAdapter(backend, defaultBackend) {
  return adapters.get(backend) ?? adapters.get(defaultBackend)
}
