# G5.2: named Codex endpoints (D138)

**Owner decision 2A (2026-12-08):** "Endpoints defined in agent-config (base URL, optional key variable,
role models), chosen per run before it starts and passed to Codex as `-c model_provider=… -c
model_providers.<id>.…`, keeping --ignore-user-config. The endpoint joins the checkpoint binding, so a
resume can't switch it. Tested offline against a fake local server."

G5.2 ships in these pull requests:
- **G5.2a:** the config, core (argv, selection, provider) and the graph host.
- **G5.2b:** the graph wrappers (`dev-native`, `blueprint-native`, `release-native`, the QA loop) and their
  skills take the run's endpoint and pass it to the host, under "A run of several steps" below. It ships in
  parts: **G5.2b-1** is the shared run record and `/dev`; the later parts are `/blueprint`, `/release-pr` and
  the QA loop.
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

## A run of several steps (G5.2b)

**Owner decision 1A (2026-12-10): record and refuse.** A graph wrapper runs the host several times per run, each
time as a fresh invocation, so the checkpoint binding (one run directory) never sees one step switch the
endpoint another chose. For example, `/dev` runs `new`, then `plan` or `resume`.

**The record.** `core/skills/native-runtime/run-endpoint.mjs` is the one implementation every wrapper calls:
- **The first step** resolves the name its args give (`resolveRunEndpoint`, before it creates anything). Once
  its own refusals are past, it makes that the run's record (`writeRunEndpoint`):
  - the file `codex-endpoint.json` in the wrapper's state directory, holding exactly
    `{"provider": "codex@<name>:<digest>"}` (0600, written to a temporary file, then renamed);
  - none removes any earlier run's record.
- **Every later step** must name the recorded endpoint (`checkRunEndpoint`) before it creates anything. Its
  refusals are all exit 2:
  - **`ENDPOINT_MISMATCH`:** the step leaves the name out while the run has one, names one while the run has
    none, or names another;
  - **`ENDPOINT_UNKNOWN`:** the config no longer defines the recorded endpoint;
  - **`ENDPOINT_CHANGED`:** the endpoint's base URL moved since the first step, so the same name would send
    elsewhere. A model edit keeps the digest; the checkpoint binding catches that one;
  - **`ENDPOINT_RECORD_INVALID`:** the record is a symbolic link, a directory, oversized, or does not parse to
    exactly the object above. JSON's whitespace, a byte-order mark and a repeated key (the last wins) still parse.
    A damaged record never reads as none;
  - **`AGENT_CONFIG_INVALID`:** a missing, unreadable or invalid config.
- **No record is none.** That is also how every run started before G5.2b reads. A record is written only when
  a run names an endpoint, so a run without one writes, sends and reports exactly what it did before.
- **To change endpoint,** start a new run.

**Each wrapper:**
- **`/dev` (`dev-native.mjs`):** args-file key `codexEndpoint` (optional, a well-formed name or exit 1
  `INVALID_ARGS`).
  - `new` with no `invocationId` is the first step. It records after saving `task.txt`.
  - `plan`, `resume`, and any rerun of a held invocation (`invocationId` set, `new` included) are later steps.
    A rerun's checkpoints are bound to the run's endpoint, so it is checked against the record and never
    rewrites it.
  - The state directory is `harness-dev`. The host's args carry `codexEndpoint` only for an endpoint run.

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

G5.2b-1 edits this contract, `spec/offering-capabilities.json` (the `/dev` entry pin, since its SKILL.md changed),
and adds `acceptance/codex-parity/g5-codex-endpoint-runs.test.mjs`.

## Not in scope

- **Keys (G5.3):** any endpoint that needs a credential.
- **Entry points (the rest of G5.2b, and G5.2c):** every entry point other than the graph host and `/dev`.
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

`acceptance/codex-parity/g5-codex-endpoint-runs.test.mjs` (G5.2b): the run record's rules.
- **Names:** the args-file name rule, with lookalikes and non-strings.
- **First and later steps:** each outcome of the first step, and the record's exact bytes and mode.
- **Each refusal of a later step:** a dropped, added, other or unrecorded name, a removed endpoint, a moved URL,
  a broken config. A model edit is not a refusal.
- **Damaged records:** 18 malformed contents, invalid UTF-8, oversized, a directory and a symbolic link.
- **File failures:** a missing directory, and a failed rename that leaves no temporary file; then the exit
  table.

`tests/dev-native.test.mjs` drives `/dev` end to end in a copied tree whose config defines two endpoints:
- **Each leaf's argv:** the endpoint's provider overrides and role models.
- **Later-step refusals,** each with zero spawns and no run directory:
  - `ENDPOINT_MISMATCH` for a dropped, other or unrecorded name, checked before the invocation lookup;
  - `ENDPOINT_CHANGED`, `ENDPOINT_UNKNOWN` and `AGENT_CONFIG_INVALID`;
  - `ENDPOINT_RECORD_INVALID`.
- **Reruns of the held `new`:** a different name is refused with the task, the plan and the record unchanged;
  the same name replays with no spawn.
- **A new task on none:** it clears the record, and the host gets no endpoint key.
- **The production root:** naming an endpoint there is `ENDPOINT_UNKNOWN`, with nothing created.

`tests/dev-codex-runner.test.mjs` keeps the Claude path byte-identical and checks that the steps table lists
`codexEndpoint`.
