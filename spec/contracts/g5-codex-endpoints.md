# G5.2: named Codex endpoints (D138)

**Owner decision 2A (2026-12-08):** "Endpoints defined in agent-config (base URL, optional key variable,
role models), chosen per run before it starts and passed to Codex as `-c model_provider=… -c
model_providers.<id>.…`, keeping --ignore-user-config. The endpoint joins the checkpoint binding, so a
resume can't switch it. Tested offline against a fake local server."

G5.2 ships in these pull requests:
- **G5.2a:** the config, core (argv, selection, provider) and the graph host.
- **G5.2b:** the graph wrappers (`dev-native`, `blueprint-native`, `release-native`, the QA loop) and their
  skills take the run's endpoint and pass it to the host, under "A run of several steps" below. It ships in
  parts: **G5.2b-1** is the shared run record and `/dev`; **G5.2b-2a** is `/blueprint` and the two helpers
  every wrapper shares; the later parts are `/release-pr` and the QA loop.
- **G5.2c:** autobuild, /build-app, the hunt and security-audit. Its first part is the hunt's reproducer, under
  "The hunt's reproducer" below.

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
- **Two helpers every wrapper shares (G5.2b-2a):**
  - `runEndpointStep(dir, name, first)` is the first-or-later rule, for a wrapper that decides at run time which
    step it is: it resolves on a first step and checks on a later one, and returns the name for the host and,
    on a first step only, the endpoint to record;
  - `runEndpointCall(fn, refuse)` runs one of these calls and turns its refusal into the wrapper's own, with the
    exit above. Only the module's own codes count: any other throw, or an inherited name such as `toString`, is
    `IO_ERROR` (exit 3).

**Each wrapper:**
- **`/dev` (`dev-native.mjs`):** args-file key `codexEndpoint` (optional, a well-formed name or exit 1
  `INVALID_ARGS`).
  - `new` with no `invocationId` is the first step. It records after saving `task.txt`.
  - `plan`, `resume`, and any rerun of a held invocation (`invocationId` set, `new` included) are later steps.
    A rerun's checkpoints are bound to the run's endpoint, so it is checked against the record and never
    rewrites it.
  - The state directory is `harness-dev`. The host's args carry `codexEndpoint` only for an endpoint run.
- **`/blueprint` (`blueprint-native.mjs`):** args-file key `codexEndpoint`, optional on `start`, `interview`,
  `design` and `backlog` (a well-formed name or exit 1 `INVALID_ARGS`). `answer`, `gate`, `edit`, `show` and
  `approve` send nothing, and refuse the key.
  - `start` is the first step. It resolves the name before anything is created, and records once CP-04a's
    `initState` has taken the request. `initState` keeps files it does not own, so `start` on none removes an
    earlier run's record. `start` with `restart: true` is a new run.
  - A `start` that fails to write the record (exit 3 `IO_ERROR`) has already saved the request, so an earlier
    run's record may remain. Run `start` again before any stage: until `answer` writes `state.json`, `start`
    needs no `restart`. Recording before `initState` instead would let a refused `start` change a run's record.
  - `interview`, `design` and `backlog` are later steps. Each is checked after the stage's own input refusals
    (so a stage before `start` is still that stage's refusal, not a mismatch) and before the provider or
    `native-runs` exists. Each stage is a fresh invocation, so there is no held invocation to rerun.
  - The state directory is `harness-blueprint`. The host gets `codexEndpoint` only for an endpoint run.

**Known limit: an edit between a step's check and its host.** The host never reads the record; it resolves the
name it is given against the config it reads.
- **`/blueprint`** checks, starts the host and builds the provider in one process, and all three use one config
  read (`cachedAgentConfig`, which `codexConfig` and the provider's default also are). An edit after the check
  is not seen by that step; the next step reads it and refuses `ENDPOINT_CHANGED`.
- **`/dev`** runs the host as a child process, which reads the config again. A base-URL edit that lands between
  `/dev`'s check and that read sends that one step to the new URL. The record keeps the old digest, so the next
  step refuses with `ENDPOINT_CHANGED`. A removed endpoint is refused there (`ENDPOINT_UNKNOWN`).
- Only someone editing their own config during a step can hit the `/dev` window. Closing it means the host
  checking an expected digest, a change to the frozen CP-02e host input.
- The `/dev` window is derived, not exercised as a timed edit. Its parts are tested: the host CLI runs an
  endpoint on the config it reads (G5.2a), the host never imports the record module, and a moved URL is
  `ENDPOINT_CHANGED` at the next step. The `/blueprint` claim is tested: one process, one read.

## The hunt's reproducer (G5.2c, first part)

`native-cli.mjs --reproduce-on <name>` sends one step of a Codex hunt, the one that writes the test of a confirmed
finding, to the endpoint. Every other step stays on the account's own provider.
- **Chosen per hunt.** The flag is the only way: no setting names an endpoint. The name is resolved with
  `resolveRunEndpoint` before the hunt prepares anything; a hunt has no later step, so there is no record.
- **What is sent** is printed before the hunt's first step, with the endpoint's address. The step runs in a folder of its own
  in the hunt's state directory, which belongs to no checkout. Started there, Codex 0.177.4 sent an installation id and no git remote or commit; started in
  the repository's root it sent both. The id is new for each step, because its `CODEX_HOME` is. Codex also
  sends the system with its version and processor type, the shell, the date and the time zone.
- **A login in the address of a git remote** refuses the endpoint before anything is prepared, and names the remote, never the
  address. The user's own git settings count too (`url.<address>.insteadOf`). The user name of an SSH address is no login.
- **Its answer is data.** The name of its test is the one in `repro.json` that `evidence.mjs` accepts, which holds no control
  character and no backtick; the name in the answer is not used. A runner must know the kind of file, and what the name adds to the
  folders of the commit holds only letters, digits, `_`, `.` and `-`. The reasons of `evidence.mjs` quote it unless it is plain. The
  report quotes every sentence about tests and repairs of a hunt with such a test, whoever built it. Its other words are kept only as one quoted line of at most 200
  characters, for the log and the report. The repairer and the fix verifier get the test's names in a fenced block.
- **What it leaves costs at most its test.** Its folder can hold a link, a pipe, a file without end, or be locked: the Codex sandbox lets
  the step change the mode of its own folder. The host reads `repro.json` and the one test, neither through a link and each at most
  200,000 bytes, writes both into `repro/F<n>` itself, and removes the step's folder. It can write nowhere else, also not in `/tmp`.
- **The argv** is `codexExecArgs` with the endpoint and its `reproducer` role, and with `--ignore-user-config`, unlike the
  hunt's other steps. Without it Codex 0.177.4 sent the endpoint an Authorization header that the user's own settings
  defined for that provider id. The step has a sandbox and no network, so it needs no review gate hook.
- **What Codex would read by itself** is switched off with `-c`: `project_root_markers=[]`, because Codex 0.177.4 otherwise sent `AGENTS.md` and
  the skills of the checkout its folder lies in, committed or not, and `skills.include_instructions=false`, for skills in `/etc/codex`. The
  skills in `~/.agents/skills` were sent too while the step had the user's `HOME`.
- **The environment** is what a shell needs to find and run a tool, out of the one a test run gets (`sandboxEnv`: no login, no key),
  plus the proxy settings that hold no login, plus a `HOME`, a `CODEX_HOME` and a `TMPDIR` of its own, all empty. With the user's own environment and home, Codex 0.177.4 gave the model's shell every
  variable and sent the user's global `AGENTS.md`. The sandbox still lets that shell read any file the user can read.
- **Its tests stay its own.** `endpoint-tests/` in the hunt's state directory lists the findings whose test an endpoint
  wrote. The next hunt, on either provider, first moves those tests and their evidence records there, except one that proves a
  bug at the same head. After the hunt, and before a recheck or the next hunt, a test comes back when the ledger still names it for its finding:
  `reproduction_artifact.test_id` names that one test, so another with the same name or content never takes its place.
  Before an endpoint's step a test another model wrote moves there too, as `F<n>-own`, and it comes back by the same rule.
- **The verdict** is `evidence.mjs`'s. Only `REPRODUCED` changes the finding; with any other verdict it stays
  confirmed. The finding's `reproduction_artifact.endpoint` names the endpoint, and the recheck applies the same rule.
- **Declines hold both ways at one commit.** What Codex declined is not sent to an endpoint, and what an endpoint
  declined is not sent to any endpoint or to Codex: the tool cannot tell who is behind an address. Only a decline in
  the form Codex reports is known as one.
- **What it did not prove is not asked there again at that commit.** A refusal in plain words is not marked as a decline. So
  the hunt's saved run lists, in `unproven`, every finding whose test the endpoint was asked for and that did not end
  `REPRODUCED`, for whatever reason. A later hunt at that commit does not send those to the same endpoint; Codex or another
  endpoint may take them. When a stopped hunt no longer says which finding it was, or a later
  commit's hunt moved it, none is sent there. Whatever ended the step, a finding is listed only when something came back from
  the endpoint: an event about its work, or the end of its turn. A turn that failed with "error sending request", Codex 0.177.4's words for
  a connection that closed before any response, is no answer; an HTTP error is one. A hunt that is killed outright saves no list.
- **A failure** leaves the finding confirmed, with the reason, and the hunt goes on. Nothing is sent to Codex instead.
  Codex 0.177.4 tries an address where nothing listens again without end, so a step that has
  reported nothing but `error` events for five minutes, or for a quarter of its time if that is less, is stopped when
  the next one arrives. Codex reports nothing when it has connected again, so silence is not taken for a failure. An endpoint that accepts and says
  nothing is stopped by the time limits: one session's, and half of the hunt's remaining time for all such steps.
- **Tests:** `graphs/hunt/tests/reproduction-endpoint.test.mjs` and `graphs/hunt/tests/endpoint-*.test.mjs`.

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

G5.2b-2a edits:
- this contract;
- `spec/offering-capabilities.json`: the `/blueprint` entry pin, since its SKILL.md changed;
- `spec/contracts/codex-parity-cp-04c.md`: the `codexEndpoint` key on `start` and the three stages, its key
  rule, the host call, and the pinned imports;
- `acceptance/codex-parity/cp-04c-blueprint-native.test.mjs`: `blueprint-native.mjs`'s pinned imports gain the
  run record's five names;
- `acceptance/codex-parity/g5-codex-endpoint-runs.test.mjs`: the two shared helpers.

## Not in scope

- **Keys (G5.3):** any endpoint that needs a credential.
- **Entry points (the rest of G5.2b, and G5.2c):** every entry point other than the graph host, `/dev`,
  `/blueprint` and the hunt's reproducer.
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
- **The shared helpers (G5.2b-2a):** `runEndpointStep`'s first and later steps, and `runEndpointCall` on each
  code, on other throws and on an inherited name.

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

`tests/blueprint-native.test.mjs` drives `/blueprint` end to end in the same copied tree
(`tests/endpoint-support.mjs`):
- **`start`:** an unknown name is refused with no state directory; `local` writes the exact 0600 record.
- **Every leaf of `interview`, `design` and `backlog`:** the endpoint's provider override and role models.
- **Later-step refusals,** each with no leaf, no run directory and the record unchanged: a dropped, other or
  unrecorded name (`ENDPOINT_MISMATCH`), `ENDPOINT_CHANGED`, `ENDPOINT_UNKNOWN`, `AGENT_CONFIG_INVALID` and
  `ENDPOINT_RECORD_INVALID`.
- **`answer`** refuses the key.
- **`restart`:** an unknown name changes neither the request nor the record; on none, the record is removed and
  the leaves run on the account's own provider.
- **The production root:** `ENDPOINT_UNKNOWN`, with nothing created.
- **One config read:** in one process, the check's read and the host's are the same object, so an edit after
  the check is not seen.

`tests/blueprint-codex-runner.test.mjs` checks that the steps table lists `codexEndpoint` on exactly `start`
and the three stages, and that the runner section states the endpoint rules.
