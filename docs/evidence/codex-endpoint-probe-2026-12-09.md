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
