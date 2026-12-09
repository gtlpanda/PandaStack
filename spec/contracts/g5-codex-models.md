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
- `codex-selection.mjs` exports `createCodexResolveLeaf(config)`.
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

## G5.1b (next pull request)

- **New roles:** `orchestrator` (`gpt-6-astra`, effort `medium`) and `probe` (`gpt-6-luna`, model
  only), with their readers.
- **Launch settings:** the Codex defaults for the model, the subagent model and the probe model,
  and the default `codex.reasoningEffort`, come from the block, with source `central`.
- **The Codex defaults** in `codex-session.mjs` and `native-cli.mjs` do the same.
- **`autobuild init --backend codex`** stops writing model ids, so a new project inherits the block.
- **Names a user types** map to fixed Codex roles, independent of the `claude` block: `opus` to
  orchestrator, `fable` to advisor, `sonnet` to subagents, `haiku` to probe; bare or `claude-`
  prefixed. Any other `claude-*` name is still refused. With the shipped block this reproduces the
  old table.
- **`codex-models.mjs`** loses its table, and a guard keeps the `gpt-6` ids in `agent-config.json`
  only, among code files.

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

1. **Pins** (pass at `main` and after): for every agent node in the six workflows, `resolveLeaf`
   gives the provider `codex`, the old table applied to the node's model literal, the literal's
   effort, and the role's profile. So does security-audit's `workflowCodexModels`.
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
