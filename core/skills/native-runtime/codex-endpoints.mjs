// Named Codex endpoints (G5.2, D138, spec/contracts/g5-codex-endpoints.md): agent-config's `codex.endpoints`, one
// of which a run may name before it starts. A leaf on an endpoint carries the selection provider
// `codex@<name>:<digest>`, where the digest is of the exact overrides Codex is given (endpointProviderArgs). The
// runtime keeps that provider in every checkpoint binding and receipt, so a resume under another endpoint, or after
// the endpoint's base URL changed, conflicts at the reserve instead of dispatching somewhere else. Without an
// endpoint the provider stays plain `codex`, so earlier bindings are unchanged.
import { createHash } from 'node:crypto'
import { ENDPOINT_NAME } from '../../../scripts/agent-config.mjs'
import { endpointProviderArgs } from './codex-exec.mjs'

const UNKNOWN = 'ENDPOINT_UNKNOWN'
/** An endpoint leaf's selection provider, `codex@<name>:<12 hex>`; group 1 is the name, under ENDPOINT_NAME's rule. */
export const ENDPOINT_PROVIDER = new RegExp(`^codex@(${ENDPOINT_NAME.source.slice(1, -1)}):[0-9a-f]{12}$`)
const refuse = code => { throw Object.assign(new Error(`Codex endpoint: ${code}.`), { code }) }

/** The endpoint `name` of a validated agent config: a frozen `{name, baseUrl, provider}`, or a throw of ENDPOINT_UNKNOWN. */
export function codexEndpoint(config, name) {
  const endpoints = config.codex.endpoints ?? {}
  if (typeof name !== 'string' || !ENDPOINT_NAME.test(name) || !Object.hasOwn(endpoints, name)) refuse(UNKNOWN)
  const { baseUrl } = endpoints[name]
  const digest = createHash('sha256').update(JSON.stringify(endpointProviderArgs({ name, baseUrl }))).digest('hex').slice(0, 12)
  return Object.freeze({ name, baseUrl, provider: `codex@${name}:${digest}` })
}

/** The endpoint a selection's `codex@…` provider names, or a throw when that config has no such endpoint now. */
export function codexEndpointForProvider(config, provider) {
  const match = typeof provider === 'string' ? ENDPOINT_PROVIDER.exec(provider) : null
  if (match === null) refuse(UNKNOWN)
  const endpoint = codexEndpoint(config, match[1])
  if (endpoint.provider !== provider) refuse('ENDPOINT_CHANGED')
  return endpoint
}
