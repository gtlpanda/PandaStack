// Shared failed-envelope builder (spec/contracts/codex-parity-cp-05b.md). It builds
// the one NR-02 `failed` completion that runtime.mjs completionFor accepts for a
// leaf whose selection is known: the reconcile CLI's operator failure (CP-05b) and
// the host's oversize-prompt failure (CP-02g) both use it, so neither copies it.
import { fields, fail, nonempty } from './boundary.mjs'

const CODE = /^[A-Z][A-Z0-9_]{0,63}$/

// A plain object (`fields` rules) with exactly these own keys, else INVALID_RUNTIME_INPUT.
function exactly(value, keys) {
  const input = fields(value)
  const given = Object.keys(input)
  if (given.length !== keys.length || keys.some(key => !Object.hasOwn(input, key))) fail('INVALID_RUNTIME_INPUT')
  return input
}

export function failedCompletion(options) {
  const { selection, code, invocationId } = exactly(options, ['selection', 'code', 'invocationId'])
  const { provider, model, effort } = exactly(selection, ['provider', 'model', 'effort'])
  if (typeof code !== 'string' || !CODE.test(code)) fail('INVALID_RUNTIME_INPUT')
  if (![provider, model, effort, invocationId].every(nonempty)) fail('INVALID_RUNTIME_INPUT')
  return { outcome: 'failed', code, usage: null, receipt: { provider, model, effort, invocationId } }
}
