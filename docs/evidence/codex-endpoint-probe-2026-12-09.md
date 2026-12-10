# Codex endpoint probe (G5.2a, D138), 2026-12-09

**Question.** When a native Codex leaf runs on a named endpoint, does the real `codex` binary:
- honour the `-c model_provider=…` overrides with `--ignore-user-config` on;
- call the endpoint;
- carry the endpoint role's model and effort;
- send any credential to it?

**Method.** `node scripts/codex-endpoint-probe.mjs` runs one leaf through the real path:
- `createCodexResolveLeaf(config, 'probe')` chooses the selection for a `reviewer` leaf;
- `createCodexProvider({agentConfig: config})` runs it with the real `codex`.

`config` is the shipped `agent-config.json` plus one endpoint, `probe`, at a loopback fake Responses server.

The child's environment:
- `PATH`;
- `HOME`, so the saved ChatGPT login is in reach;
- a dummy `OPENAI_API_KEY`.

The fake server records header names, and only the scheme and length of any Authorization header, never its value.

**Result.** Codex 0.173.0 (`codex login status`: logged in using ChatGPT):
- **The leaf returned** the fake server's answer, and its receipt names the endpoint provider
  `codex@probe:<digest>`.
- **Requests:** Codex made three requests to the endpoint: `GET /v1/models` twice, then `POST /v1/responses`.
- **The POST carried the endpoint's model and effort:** `probe-subagent`, the endpoint's `subagents` role,
  which a `reviewer` takes, with effort `medium`. It also carried the leaf's `json_schema` output format.
- **No credential was sent:** no request carried an Authorization header. Neither the saved login nor
  `OPENAI_API_KEY` reached the custom endpoint (`requires_openai_auth=false`).

**Positive control** (a scratch variant of the probe that builds the same overrides by hand, with
`requires_openai_auth` set three ways; same child environment, whose own `codex login status` reports
"Logged in using ChatGPT"):

| `requires_openai_auth` | Authorization on the 3 requests |
|---|---|
| `false` (what PandaStack sends) | absent, absent, absent |
| `true` | present, scheme Bearer, 1891 characters, on all three |
| omitted | absent, absent, absent |

So the probe detects a credential when Codex sends one, and the explicit `false` keeps it off.

**Turn metadata.** A run of that variant inside a scratch git repository (remote `https://example.invalid/…`,
one commit) decoded Codex's `x-codex-turn-metadata` request header. Keys:
- `installation_id`, `session_id`, `thread_id`, `turn_id`, `window_id`, `context_window_id`;
- `agent_name`, `request_kind`, `turn_trigger`, `sandbox`, `sandbox_mode`, `analytics_enabled`, `model`,
  `reasoning_effort`;
- `workspaces`, keyed by the working directory's absolute path, holding `associated_remote_urls` (the git
  remotes), `latest_git_commit_hash` and `has_changes`.

An endpoint therefore learns where the repository lives, where it is hosted and its commit. The contract
declares this.

**Not shown here:**
- a real model behind an endpoint;
- tool use by open-weight models;
- any endpoint that needs a key (G5.3).

Raw output (the digest depends on the fake server's port):

```json
{
 "codexVersion": "codex-cli 0.173.0",
 "selection": {
  "provider": "codex@probe:612ba29e2eeb",
  "model": "probe-subagent",
  "effort": "medium"
 },
 "outcome": "returned",
 "code": null,
 "wire": {
  "json": "{\"verdict\":\"PASS\"}"
 },
 "receipt": {
  "provider": "codex@probe:612ba29e2eeb",
  "model": "probe-subagent",
  "effort": "medium",
  "invocationId": "nr-eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"
 },
 "requests": [
  {
   "method": "GET",
   "path": "/v1/models?client_version=0.173.0",
   "headerNames": [
    "accept",
    "accept-encoding",
    "host",
    "originator",
    "user-agent"
   ],
   "authorization": "absent",
   "model": null,
   "effort": null,
   "outputSchema": null
  },
  {
   "method": "GET",
   "path": "/v1/models?client_version=0.173.0",
   "headerNames": [
    "accept",
    "accept-encoding",
    "host",
    "originator",
    "user-agent"
   ],
   "authorization": "absent",
   "model": null,
   "effort": null,
   "outputSchema": null
  },
  {
   "method": "POST",
   "path": "/v1/responses",
   "headerNames": [
    "accept",
    "accept-encoding",
    "content-length",
    "content-type",
    "host",
    "originator",
    "session-id",
    "thread-id",
    "user-agent",
    "x-client-request-id",
    "x-codex-beta-features",
    "x-codex-turn-metadata",
    "x-codex-window-id"
   ],
   "authorization": "absent",
   "model": "probe-subagent",
   "effort": "medium",
   "outputSchema": "json_schema"
  }
 ]
}
```
