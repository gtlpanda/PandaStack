// Read provider results using the wire format selected by managed launch settings.
import { readClaudeResult } from './claude-result.mjs'
import { readCodexResult } from './codex-result.mjs'
import { providerDetails } from './launch-settings.mjs'

const readers = {
  'stream-json': readClaudeResult,
  'exec-jsonl': readCodexResult
}

export function readProviderResult(backend, file, defaultBackend) {
  const provider = providerDetails(backend, defaultBackend)
  return readers[provider.resultFormat](file)
}
