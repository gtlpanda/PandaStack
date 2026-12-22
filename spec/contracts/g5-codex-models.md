# G5.1: Codex model ids come from agent-config by role (D136)

**Owner decisions (2026-12-08):**
- **1A:** a `codex` block in `agent-config.json` with the same roles as `claude`. Codex picks by
  agent type, as Claude does, and the alias table goes away.
- **2A:** named endpoints in PandaStack config (G5.2).
- **3A:** a named key variable, hidden from the model's shell commands (G5.3).

G5.1 ships in two pull requests:
- **G5.1a:** native leaves and security-audit.
- **G5.1b:** launch settings, /build-app and the hunt's Codex defaults, `autobuild init`, names a
  user types, and removing the table.

## Before

`core/skills/native-runtime/codex-models.mjs` `codexModel(alias)` is a fixed table:
- `fable` and `opus` map to `gpt-6-astra`;
- `sonnet` maps to `gpt-6.1-sol`;
- `haiku` maps to `gpt-6-luna`;
- any other `claude-*` throws;
- anything else passes through.

Every Codex model choice runs a Claude name through it:
- **native leaves:** `codex-selection.mjs:82` maps the workflow node's literal, which configure-agents
  writes from the `claude` block;
- **security-audit:** its preflight list and resolver (`native-codex.mjs:84,205`);
- **autobuild's launch settings;**
- **the /build-app and hunt Codex defaults;**
- **`autobuild init`.**

No config reaches a native leaf.

## G5.1a (this pull request)

**The block.** `agent-config.json` gets a `codex` block holding the roles native leaves use:

```json
"codex": {
  "advisor":   { "model": "gpt-6-astra", "effort": "high" },
  "subagents": { "model": "gpt-6.1-sol", "effort": "high" },
  "agentOverrides": { "checker": { "model": "gpt-6-luna" }, "runner": { "model": "gpt-6-luna" },
                      "release-checker": { "model": "gpt-6-luna" } }
}
```

- **Values.** These are today's effective values, so no default run changes. Each role's model is
  the old table applied to that role's Claude model. Each effort is the Claude role's effort, which
  native leaves already used, since they took the workflow literal's effort. G5.1b adds
  `orchestrator` and `probe` with their readers; a role key is added only with the code that reads
  it. The overrides mirror the `claude` block's per-agent overrides; `runner`'s is not read yet,
  because the native selection refuses `runner`.
- **Validation.** `validateAgentConfig` requires `codex`:
  - models follow the existing grammar;
  - efforts come from `CODEX_EFFORTS`, the runtime's list, which moves into
    `scripts/agent-config.mjs`; `launch-settings.mjs` keeps exporting it as `DOCTOR_EFFORTS`, to
    avoid an import cycle;
  - overrides follow the `claude` rules, and configure-agents refuses an override that names an
    unknown agent;
  - an unknown key is refused.
- **The role function.** `codexRole(config, agentType)` mirrors `agentRole`: `advisor` gives
  `codex.advisor`, and anything else gives `codex.subagents` overlaid with any override.

**Native leaves.**
- `codex-selection.mjs` exports `createCodexResolveLeaf(config)`. G5.2a (D138, spec/contracts/g5-codex-endpoints.md)
  adds an optional `endpointName`, and `codexRole` an optional third argument, the endpoint whose roles to read.
  - The selection's model and effort come from `codexRole(config, agentType)`.
  - The context's `requestedModel` and `requestedEffort` are still required non-empty, as the
    runtime passes them, but are no longer read: they stay Claude's pins.
  - The profile rules are unchanged.
- The exported `resolveLeaf` is `createCodexResolveLeaf` over `readAgentConfig()`, read once per
  process from the code tree (`CONFIG_URL`), never from `installationRoot`.
  - So a host waiting out a usage limit (D135) keeps the config it started with.
  - A rerun that starts after the block was edited gets the new selection, and resuming an
    invocation with it is `CONFLICT`. That is DECIDED-1's "never switches mid-run".
- The factory is the seam tests inject a config through.

**Security-audit.**
- `workflowCodexModels` takes the agent types from the pinned workflow's `NODES` table, not the
  model literals, and returns their `codexRole` models.
- Its `resolveLeaf` takes model and effort from `codexRole(config, context.agentType)`, still only
  for audit roles whose model passed the preflight.
- `createNativeCodexHost` takes the config at creation and reads it once.

**Frozen tests amended (cp-02c).**
- Its contract said a leaf's model is `codexModel(requestedModel)`. Its acceptance cases that vary
  `requestedModel` for one `reviewer`, and refuse an unmapped `claude-*` name, now check that the
  selection follows the agent type whatever the request.
- The refusal of unknown Claude names moves to G5.1b's `codexModel`.
- cp-02c gets an "Amended by D136" note.

## G5.1b (D137)

**The block** gains `orchestrator` and `probe`, each with a **model only** (`gpt-6-astra` and
`gpt-6-luna`).
- Their efforts are not the block's: autobuild's session effort is the existing launch setting
  `codex.reasoningEffort` (per project; default `medium`), and the probe's is fixed (`high`).
- Validation requires both roles and refuses an `effort` key on them.

**Launch settings.** On Codex, the default model, subagent model and probe model are the block's
`orchestrator`, `subagents` and `probe` models, recorded with source `central`, as Claude's defaults
already are. Claude's probe default stays `claude-haiku-5-5`.

**Names a user types.** `codexModel(model, config)` maps a name of a Claude family, bare or
`claude-` prefixed, to a fixed role of the `codex` block:
- `opus` to orchestrator, `fable` to advisor, `sonnet` to subagents, `haiku` to probe;
- the mapping never reads the `claude` block;
- any other `claude-*` name throws `No Codex equivalent`, as before;
- anything else passes through.

The accepted names are exactly the old table's:
- `opus`, `sonnet` and `haiku` in any case, bare or `claude-` prefixed, alone or followed by `-`;
- `fable` only as exactly `fable`, so `Fable` and `fable-5` pass through and `claude-fable-5-1` is
  refused.

On 23 inputs, including those edge forms, the old function at `main` and the new one agree. The
config is read only when a family matches, from `cachedAgentConfig()` (the code tree's file, read
once per process, also behind native selection's `codexConfig`) unless one is passed. A second
argument that is not an agent config, such as a `map` index, is a TypeError: call it with one
argument.

**Validation also refuses a Claude name as a `codex` model** (`sonnet`, `claude-…`, `fable`), so
typed-name mapping can never read a Claude name back out of the block. A provider-prefixed id such
as `anthropic/claude-sonnet-4.6` is a model id and is accepted.

**Repositories with no `autobuild.json`.** /build-app and the hunt share one
`codexProjectlessConfig(root, env, central)` from autobuild's config.
- It is built from autobuild's getter-free defaults and `central` alone: the block's three models
  and `central`'s concurrency.
- It matches the old inline objects field for field with the shipped config.
- Neither reads `AUTOBUILD_MODEL` there, as before.

**`autobuild init --backend codex`** writes `backend` and no model ids, so a new project takes the
block. An existing project's ids still win, as project settings do.

**Guard.** No `.mjs`, `.js` or `.cjs` file under `core/`, `graphs/` or `scripts/` names
`gpt-6-astra`, `gpt-6.1-sol` or `gpt-6-luna`; `agent-config.json` holds them.
- It skips `test`, `tests`, `test-native`, `fixtures` and `node_modules` folders, and `*.test.mjs`
  files.
- It matches only these three ids. Another hard-coded id, or one in `.json`, `.md` or `kit/`, gets
  past it.

**Acceptance** (`acceptance/codex-parity/g5-codex-defaults.test.mjs`):
- pins (they passed before and after G5.1; since D140 they name the shipped ids): the Codex launch
  defaults, every typed name and /build-app's projectless config give their role's shipped model;
- the sources are `central`;
- a block that differs in every model is followed by the defaults, the typed names (which ignore a
  swapped `claude` block) and the projectless config;
- validation;
- `init` writes no ids;
- the guard.

**Known limits.**
- The native hunt's leaves other than the referee run on `config.subagentModel`, so editing an
  override does not change them. (Until D140 the referee ran on `config.model`, the orchestrator,
  and the doctor recorded Codex's `advisorModel` as the orchestrator; D140 split the two models, so
  the referee now runs `codexRole(config, 'advisor')` and the doctor records `codex.advisor`.)
- The hunt's projectless path is not exercised by a test; it calls the same helper as /build-app's,
  which is.

**Declared (D137).**
- The doctor and preflight label Codex's default models `central` instead of `default`; the values
  are the same. Run records were and stay `runtime`: autobuild passes them the resolved config.
- `init --backend codex` no longer writes model ids into `autobuild.json`.
- A typed Claude name follows the `codex` block's role, never the `claude` block.
- Tests amended:
  - cp-09b (frozen): it called `codexModel` as a `map` callback, which now passes the index as the
    config;
  - run-doctor: the source label;
  - p1-06 (frozen), run-followup and G5.1a's test: their inline blocks gain the new roles.
- Docs: the autobuild SKILL.md (repinned), the autobuild tool README, the autobuild graph README
  and the README now point at the block.
- **Frozen files edited** (on `autobuild.json`'s frozen list): `agent-config.json`,
  `scripts/agent-config.mjs`, cp-09b, p1-06, `tests/run-doctor.test.mjs`,
  `tests/run-followup.test.mjs`, G5.1a's test, this test, this contract and
  `spec/offering-capabilities.json`. All are edited on purpose.

## Declared changes (D136, G5.1a)

- **Native-leaf effort** now comes from the `codex` role, not the workflow literal. Every shipped
  value is the same; a hand-edited literal no longer changes Codex.
- **The `requestedModel` of a native leaf is not read.** A Codex leaf whose literal is an unknown
  `claude-*` name used to be refused, and now runs on its role's model.
- **Editing the `claude` block no longer changes native Codex leaves.** Editing the `codex` block
  changes them, and security-audit, from the next process on.
- **A config without `codex` is refused** by `validateAgentConfig`. The shipped file has one; a
  hand-made config needs the block.

## Acceptance (`acceptance/codex-parity/g5-codex-models.test.mjs`)

1. **Pins** (passed at `main` and after G5.1a): for every agent node in the six workflows,
   `resolveLeaf` gives the provider `codex`, the shipped model of the node's agent type, the
   literal's effort, and the role's profile. So does security-audit's `workflowCodexModels`. Until
   D140 the expected model was the old table applied to the node's model literal, which agreed
   with the role's model; D140 changed the shipped models and keyed the pins by agent type.
2. **Validation:** a missing `codex` block, a bad model, an effort outside `CODEX_EFFORTS` (and one
   inside it that `EFFORTS` lacks, such as `ultra`, accepted), an `advisor` override, an unknown key,
   and an override naming an unknown agent in configure-agents.
3. **It is read:** with a test config whose `codex` block differs in every field:
   - `createCodexResolveLeaf` follows it for advisor, a subagent and an override (model and effort);
   - security-audit's preflight list and resolver follow it for an audit role (all audit roles are
     subagents);
   - the Claude pins written by configure-agents do not change.
4. **Read once:** in a fresh process, two `resolveLeaf` calls read `agent-config.json` once.

**Frozen files edited:** `autobuild.json`'s frozen list covers agent-config.json,
`scripts/agent-config.mjs`, `scripts/configure-agents.mjs`, the cp-02c test and contract, p1-06 and
run-followup. All are edited here on purpose.

**Known limit:** security-audit still runs its preflight at effort `high`, while its leaves run at
the codex role's effort. These are equal with the shipped block, as they were before for the Claude
literal.
