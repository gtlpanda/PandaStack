# G5.2: named Codex endpoints (D138)

**Owner decision 2A (2026-12-08):** "Endpoints defined in agent-config (base URL, optional key variable,
role models), chosen per run before it starts and passed to Codex as `-c model_provider=… -c
model_providers.<id>.…`, keeping --ignore-user-config. The endpoint joins the checkpoint binding, so a
resume can't switch it. Tested offline against a fake local server."

G5.2 ships in three pull requests:
- **G5.2a (this one):** the config, core (argv, selection, provider) and the graph host.
- **G5.2b:** the graph wrappers (`dev-native`, `blueprint-native`, `release-native`, the QA loop) and their
  skills take the run's endpoint and pass it to the host.
- **G5.2c:** autobuild, /build-app, the hunt and security-audit.

The key variable is G5.3 (3A). The live pilot is G5.4, which needs the owner's separate approval.

## Before

Every Codex leaf runs on the account's own provider (the saved `codex login`). `codexExecArgs` names a model
and never a provider. A selection's provider is always `codex`.

## The config

`agent-config.json`'s `codex` block gains an optional `endpoints` object. Each key is an endpoint name
matching `^[a-z][a-z0-9-]{0,31}$`. Each value has exactly these keys:
- **`baseUrl`:** the Responses API base, to which Codex appends `/responses`. It must satisfy all of these:
  - https to any host, or plain http only to `127.0.0.1`, `localhost` or `[::1]`, so prompts never cross a
    network in clear;
  - exactly the WHATWG URL serialization of itself (`new URL(v).href === v`), so the text checked is the text
    Codex gets. An origin with no path is the one exception (hunt F1): it is written without the `/` URL adds,
    since Codex appends `/responses` itself. A real Codex 0.173 then called `<origin>/models` and
    `<origin>/responses`;
  - no user or password (they would land in argv and logs), no `?` or `#`, and no trailing slash;
  - printable ASCII with no `"` or `\`. URL allows `"` in a host, so this rule, and not URL alone, means no value
    needs escaping as a TOML string.
- **`orchestrator`, `advisor`, `subagents`, `probe`, `agentOverrides`:** the endpoint's own roles, under the
  codex block's rules. That includes refusing a Claude name.

There is no key field. The exact-key rule refuses `keyEnv` until G5.3. The shipped config defines no
endpoint, so nothing changes until someone adds one.

## A run chooses it

A run names its endpoint as an explicit input, never through the environment or a config default. A chosen
endpoint that a nested launch silently dropped would put the run back on the account's provider. This pull
request adds the input to the graph host only, as library option and args-file key `codexEndpoint`
(cp-02e amended):
- **Absent:** the account's provider, exactly as before.
- **Present:** it must be a well-formed name, or the result is exit 1 `INVALID_HOST_INPUT`.
- **A name the config does not define:** exit 2 `ENDPOINT_UNKNOWN`, before the run directory exists. A missing,
  unreadable or invalid config gives exit 2 `AGENT_CONFIG_INVALID`; it is checked after the role step (cp-02e step 7).

The host resolves the endpoint once at admission. It reads the same once-per-process config
(`cachedAgentConfig`) that the provider reads, so a host waiting out a usage limit keeps its endpoint.

## Selection and binding

`createCodexResolveLeaf(config, endpointName)` resolves the endpoint at creation. An unknown name, or a map
index passed as one, throws `ENDPOINT_UNKNOWN` before any leaf. Each leaf then takes:
- the endpoint's model and effort, by codex-block rules (`codexRole(config, agentType, endpointName)`);
- the selection provider `codex@<name>:<digest>`.

The digest is the first 12 hex characters of the SHA-256 of the JSON of `endpointProviderArgs({name,
baseUrl})`, the exact overrides Codex is given.

The runtime keeps the selection in every checkpoint binding and receipt, so:
- **A rerun under another endpoint, under none, or after the endpoint's base URL changed** stops at its first
  reserve with `CONFLICT`. Nothing is sent and no row changes.
- **A rerun on the same endpoint** resumes, with no change to the runtime itself.
- **A model edit** conflicts through `selection.model`, as before.

Without an endpoint the provider stays plain `codex`, so earlier bindings are byte-identical and still
resume.

## Argv

`codexExecArgs` takes an optional `endpoint: {name, baseUrl}` (exactly those keys, under the rules above)
and appends `endpointProviderArgs` right after the reasoning effort:

```
-c model_provider="pandastack-<name>"
-c model_providers.pandastack-<name>.name="pandastack-<name>"
-c model_providers.pandastack-<name>.base_url="<baseUrl>"
-c model_providers.pandastack-<name>.wire_api="responses"
-c model_providers.pandastack-<name>.requires_openai_auth=false
```

- **The prefix** keeps the id off Codex's built-in providers.
- **`--ignore-user-config`** stays where it was.
- **Values are JSON-quoted;** the URL rules make each one a valid TOML string.
- **Without `endpoint`, the argv is unchanged.**

## The provider

`createCodexProvider` accepts the optional factory key `agentConfig` (cp-02b amended); its default is the
code tree's config, read once.
- **A `codex@…` selection** runs only when that config defines the endpoint now, with the same digest
  (`codexEndpointForProvider`, which throws `ENDPOINT_UNKNOWN` or, for a moved URL, `ENDPOINT_CHANGED`). The
  provider turns either into `INVALID_RUNTIME_INPUT`, rejected before any file or process.
- **No mismatch in practice:** the resolver and the provider read one cached config in one process, so a
  selection the resolver made always runs. A library caller that names an endpoint must therefore not pass
  `agentConfig`. A provider built on another config would reject after the reserve, which the runtime holds as
  `DISPATCH_UNCERTAIN` (cp-02e step 7).
- **Source-only audit launchers** build their own argv on the account's provider. An endpoint leaf there
  fails `PROFILE_UNSUPPORTED`, and the security-audit resolver never makes one.

## What an endpoint receives

Pointing a run at an endpoint sends that endpoint more than the prompt. On Codex 0.173.0 (evidence below):
- **The prompts and model turns,** including every file a leaf reads.
- **`GET /v1/models` twice** before each `POST /v1/responses`.
- **Codex's own `x-codex-turn-metadata` header on each request.** It carries:
  - Codex's installation id and its session, thread and turn ids;
  - the sandbox mode;
  - for the working directory, its absolute local path (which on most machines contains the user name), its git
    remote URLs, the latest commit hash and whether it has uncommitted changes.

PandaStack cannot remove that header: it is Codex's. So name a hosted endpoint only for repositories you are
willing to describe to it. No credential is sent: the provider overrides set `requires_openai_auth=false`, and
nothing else in them carries a key.

## Evidence

`scripts/codex-endpoint-probe.mjs` runs one leaf through the real resolver, provider and `codex` binary
against a loopback fake Responses server. On Codex 0.173.0, logged in with ChatGPT (the child's own environment
reports the login) and with a dummy `OPENAI_API_KEY` set (docs/evidence/codex-endpoint-probe-2026-12-09.md):
- the leaf returned;
- the receipt named the endpoint;
- the request carried the endpoint role's model and effort;
- no request carried an Authorization header.

**Positive control.** The same run with `requires_openai_auth=true` sent a Bearer credential on all three requests,
so the probe does detect one. With the setting omitted, none was sent; the overrides still set it to `false`
explicitly.

## Frozen files edited

These match autobuild.json's `frozen` list:
- **Code:** `scripts/agent-config.mjs` (endpoint validation, `codexRole`'s endpoint argument);
  `scripts/configure-agents.mjs` (an endpoint's override names must be real agents).
- **Contracts:** `spec/contracts/codex-parity-cp-02b.md`, `codex-parity-cp-02c.md`, `codex-parity-cp-02e.md`,
  `g5-codex-models.md`, and this contract.
- **Tests:** `acceptance/codex-parity/g5-codex-endpoints.test.mjs` (new).

## Not in scope

- **Keys (G5.3):** any endpoint that needs a credential.
- **Entry points (G5.2b, G5.2c):** every entry point other than the graph host.
- **`wire_api` other than `responses`.**
- **Query parameters and extra headers.**
- **How well open-weight models use Codex's tools.** Untested until the G5.4 pilot.

## Acceptance

`acceptance/codex-parity/g5-codex-endpoints.test.mjs`:
- **config rules,** with 32 refused URL strings, 3 non-strings and seven accepted forms, two of them origins;
- **argv,** both pinned and unchanged;
- **the provider id and its lookups;**
- **selection;**
- **the provider against a stub `codex`;**
- **resume refusals on the file store;**
- **the graph host:** library refusals, and the CLI end to end in a copied tree whose config defines an
  endpoint, including a broken and a missing config.
