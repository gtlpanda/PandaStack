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
  every wrapper shares; **G5.2b-2b** is `/release-pr`; the last part is the QA loop.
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
- **Two helpers every wrapper shares (G5.2b-2a):**
  - `runEndpointStep(dir, name, first)` is the first-or-later rule, for a wrapper that decides at run time which
    step it is: it resolves on a first step and checks on a later one, and returns the name for the host and,
    on a first step only, the endpoint to record;
  - `runEndpointCall(fn, refuse)` runs one of these calls and turns its refusal into the wrapper's own, with the
    exit above. Only the module's own codes count: any other throw, or an inherited name such as `toString`, is
    `IO_ERROR` (exit 3).
- **A third, for a wrapper that tells its first step by the files it finds (G5.2b-2b):** `hasRunEndpoint(dir)`
  says whether a record is there. Anything at the record's path counts, a symbolic link or a directory included,
  so a damaged record makes the step a later one, which refuses it (`ENDPOINT_RECORD_INVALID`); it is never read
  as none. A missing state directory holds none; any other failure to look is `IO_ERROR`.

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
- **`/release-pr` (`release-native.mjs`):** args-file key `codexEndpoint`, optional on `docs`, `ready`, `land`
  and `verify` (a well-formed name or exit 1 `INVALID_ARGS`). `approve` sends nothing, and refuses the key. The
  state directory is `harness-release/<pr>`: a run is one pull request's release.
  - **The first stage** is the one that finds no `ledger.json`, no record (`hasRunEndpoint`) and no run
    directory under `native-runs`. The stage decides that, and resolves or checks the name, before it creates
    anything, even the state directory. So an endpoint refusal keeps a saved approval (`docs` and `ready` delete
    it only after the check) and never reaches the merge marker.
  - **The record is written right before the host,** once the provider and `native-runs` exist, so every leaf
    starts with the record in place. A stage refused before that point (`land`'s `NO_APPROVAL`, `verify`'s
    `NOT_MERGED`, a provider the factory refuses) records nothing, and the next stage is still the first. A host
    that fails after it leaves a record and no ledger, so the next stage is a later one.
  - **None is not written; the host's run directory fixes it.** The host makes a stage's run directory under
    `native-runs` before it runs any leaf (`graph-host.mjs`, `runAdmitted`). So once a stage on none may have
    sent anything, the next stage is a later one on none, even with no ledger: its host failed, timed out, paused
    on a usage limit past its wait, or the process was killed. A host refused at admission makes no run
    directory and sent nothing, so the next stage is still the first. Anything at `native-runs` that is not a
    directory counts as a run. A killed stage is tested; a failure, timeout or usage limit follows from the same
    order in the host's code (`makeRunDir` before any attempt), not exercised. Writing none would be the only way
    a stage could delete a record another stage wrote.
  - **A release a Claude session started** has a `ledger.json` in the same directory (SKILL.md, Setup step 2) and
    no `native-runs`, so the ledger alone makes it a later stage on none on Codex. A Codex release started before
    G5.2b has both.
  - **Changing a pull request's endpoint** is a person's action, never the session's (SKILL.md says stop):
    remove `ledger.json`, `approval.json` and `codex-endpoint.json` from the state directory and move
    `native-runs` aside (renaming it keeps the earlier runs as evidence); the next stage is then the first again.
    The approval goes too, so the new endpoint's merge needs a fresh readiness reading and approval. Never remove
    `merge-attempt.json` or `merge.json`: the merge stays at most once, and `verify` still finds it.
  - Each stage is a fresh invocation, so there is no held invocation to rerun. The host gets `codexEndpoint` only
    for an endpoint run.

**Known limit: an edit between a step's check and its host.** The host never reads the record; it resolves the
name it is given against the config it reads.
- **`/blueprint` and `/release-pr`** check, start the host and build the provider in one process, and all three
  use one config read (`cachedAgentConfig`, which `codexConfig` and the provider's default also are). An edit
  after the check is not seen by that step; the next step reads it and refuses `ENDPOINT_CHANGED`.
- **`/dev`** runs the host as a child process, which reads the config again. A base-URL edit that lands between
  `/dev`'s check and that read sends that one step to the new URL. The record keeps the old digest, so the next
  step refuses with `ENDPOINT_CHANGED`. A removed endpoint is refused there (`ENDPOINT_UNKNOWN`).
- Only someone editing their own config during a step can hit the `/dev` window. Closing it means the host
  checking an expected digest, a change to the frozen CP-02e host input.
- The `/dev` window is derived, not exercised as a timed edit. Its parts are tested: the host CLI runs an
  endpoint on the config it reads (G5.2a), the host never imports the record module, and a moved URL is
  `ENDPOINT_CHANGED` at the next step. The one-read claim is tested in `tests/blueprint-native.test.mjs`, on the
  modules both in-process wrappers import (`run-endpoint.mjs`, `graph-host.mjs`, `codex-provider.mjs`).

**Known limit: two stages at once on one pull request.** `release-native.mjs` takes no lock on its state
directory, as before G5.2b, so the record has the same limit as `ledger.json`: two first stages run together may
each record their own endpoint, and the last write stands. SKILL.md runs one stage at a time. This is derived from
the code (a temporary file, then a rename), not exercised.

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

**For `/release-pr`, more than data.** The endpoint also receives what `gh` returns about the pull request (its
checks, reviews and state), as model turns. And its model decides what the release-checker, merger and
deploy-watcher leaves run: they have network access and `gh`'s stored login (`HOME`), and the merger is the leaf
that merges. The CLI's guards bound what it dispatches, not what a leaf's model runs: it starts the merger only
with a saved approval, and at most once per pull request, but any of these leaves could run `gh` commands of its
own. So name an endpoint for `/release-pr` only if you trust its model to act with your GitHub login.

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

G5.2b-2b edits:
- this contract;
- `spec/offering-capabilities.json`: the `/release-pr` entry pin, since its SKILL.md changed (the old pin was
  checked to be main's hash first);
- `spec/contracts/codex-parity-cp-08.md`: a note that the stage verbs take `codexEndpoint`;
- `spec/contracts/g4-limit-pause.md`: a reference to `release-native.mjs:185-188`, which the new lines moved,
  now names the function (`newInvocationId`);
- `acceptance/codex-parity/g5-codex-endpoint-runs.test.mjs`: `hasRunEndpoint`.

## Not in scope

- **Keys (G5.3):** any endpoint that needs a credential.
- **Entry points (the QA loop, and G5.2c):** every entry point other than the graph host, `/dev`, `/blueprint`
  and `/release-pr`.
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
- **`hasRunEndpoint` (G5.2b-2b):** a missing directory, a file in its place and an empty one hold none; a record,
  a dangling link and a directory at its path count; a directory it cannot search is `IO_ERROR`.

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

`tests/release-native.test.mjs` drives `/release-pr` in the same copied tree:
- **The runner section:** `codexEndpoint` is optional on exactly `docs`, `ready`, `land` and `verify`, the prose
  states the rules, and the Claude path is byte-identical to the file before G5.2b-2b.
- **The key:** accepted on the four stage verbs, refused on `approve`, and 13 malformed names refused.
- **A release on `local`,** `docs` to `verify`:
  - a fresh pull request refuses an unknown name with no state directory;
  - `land` and `verify` refused before their host record nothing, so `docs` is still the first stage;
  - every leaf runs on the endpoint, and the release-checker, merger and deploy-watcher also keep their network
    access (the scribe has none);
  - every leaf starts with the record already in place;
  - a broken config refuses the first stage too (`AGENT_CONFIG_INVALID`), with nothing created;
  - each later-stage refusal (`ENDPOINT_MISMATCH` for a dropped or other name, `ENDPOINT_CHANGED`,
    `ENDPOINT_UNKNOWN`, `AGENT_CONFIG_INVALID`, `ENDPOINT_RECORD_INVALID`) leaves no leaf, no run directory and
    every state file unchanged: a saved approval kept, and no merge marker after a refused `land`.
- **Each part of the first-stage rule:**
  - a ledger with no record and no run directory (a Claude-started release) is a release on none, and so is one
    a Codex stage on none left: naming an endpoint is `ENDPOINT_MISMATCH`, and none never writes a record;
  - a record without a ledger, left by a host that failed after it, binds the next stage;
  - a real stage on none, killed while its first leaf runs, leaves a run directory and no ledger, and that fixes
    the release on none; a stage on none refused at admission leaves `native-runs` empty and does not count;
    a file at `native-runs` counts as a run.
- **The recipe for changing endpoint:** after a release on `local` merged, removing the three files is not
  enough while `native-runs` is in place (`ENDPOINT_MISMATCH`); once it is moved aside, `verify` on `other` is
  the first stage, records `other` and runs there, and the merge files are untouched.
- **A dangling symbolic link** at the record's path on a fresh pull request is `ENDPOINT_RECORD_INVALID`, with
  or without a name, and nothing is written through it.
- **The production root:** naming an endpoint is `ENDPOINT_UNKNOWN`, with nothing created.
