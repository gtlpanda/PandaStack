# Configuring PandaStack

## Models and concurrency: `agent-config.json`

One file in this checkout sets the model for each role, for both providers. After
editing it, run:

```sh
node scripts/configure-agents.mjs sync
node scripts/configure-agents.mjs check
```

| Role | Claude Code | Codex |
|---|---|---|
| Orchestrator (owns state, commits and your approvals) | `opus`, effort high | `gpt-6.2-sol` |
| Advisor (called only at decision points) | `fable`, effort high | `gpt-6.3-astra`, effort high |
| Subagents (the focused work) | `opus`, effort high | `gpt-6.2-sol`, effort high |
| `checker`, `runner`, `release-checker` | `haiku` (`agentOverrides`) | `gpt-6-luna` (`agentOverrides`) |
| Availability probe | `claude-haiku-5-5`, fixed in launch settings, not set here | `gpt-6-luna` (`probe`) |

These are the shipped values:
- **The orchestrator:** applies when PandaStack starts the session itself
  (autobuild, `/build-app`, the hunt, or the Claude launcher below). A Claude Code
  or Codex session you start yourself keeps its app's own model, and only its
  graph's agents use this file.
- **Overrides:** remove an entry from `agentOverrides` to put that agent on the
  subagent default.
- **Effort:** the `claude` block accepts `low`, `medium`, `high`, `xhigh` or `max`;
  the `codex` block also accepts `ultra`, `minimal` and `none`. The selected model
  must support the value.
- **Concurrency:** `maxConcurrentSubagents` is required, and the shipped value is
  **16**.

**What `sync` updates.** Claude settings, graph agent frontmatter, workflow nodes
and phase labels, together. Tools and permissions stay unchanged.
- **Generated pins:** workflow scripts cannot read configuration files at
  runtime, so their pins are generated, and `validate.sh` rejects drift.
- **The kit:** the standalone `kit/agents` catalog keeps its own definitions.

**Codex.** Every Codex path takes its models from the `codex` block: native graph
leaves, security-audit, autobuild, `/build-app`, the hunt and `autobuild init`.
- **Claude names:** a Claude model name a user types maps to a fixed role of that
  block.
- **No ids in code:** no code file names a Codex model id.

**Autobuild and `/build-app`** read these defaults when they start.
- **Overrides:** model overrides in a project's `autobuild.json` still win, and
  `maxConcurrentSubagents` can be overridden there too.
- **`subagentModelForce`:** defaults to `false`, which keeps the advisor and
  checker pins. An explicit `true` forces one model.

### Other Codex endpoints (in progress)

`codex.endpoints` is optional. It names other Responses API endpoints, each with a
`baseUrl` and its own Codex roles. One could be a local Ollama server, but none
has been tried yet.
- **Choosing one:**
  - **A direct graph-host run:** `codexEndpoint`, as a library option or args-file key.
  - **`/dev` and `/blueprint` on Codex:** `--endpoint <name>` (args-file key
    `codexEndpoint`).
  - **A Codex hunt:** `native-cli.mjs --reproduce-on <name>`, for the step that writes
    the tests of confirmed findings. The rest of the hunt stays on the account.
- **Resuming:** a resumed run cannot switch it. A wrapper's first step records the
  endpoint (`new` in `/dev`, `start` in `/blueprint`). Every later step (`plan` and
  `resume`; `interview`, `design` and `backlog`) must name the same one, or it is
  refused before anything runs.
- **What is not built yet:**
  - the `/release-pr` and QA-loop wrappers, which call the graph host but don't
    pass an endpoint yet, and their skills (the rest of G5.2b);
  - autobuild, `/build-app`, the hunt's other steps and security-audit (G5.2c);
  - endpoints that need an API key (G5.3);
  - a run with a real model behind an endpoint (G5.4).
- **What an endpoint receives:** Codex sends every endpoint a metadata header with
  the repository's local path, its git remotes and its latest commit. A hunt's
  `--reproduce-on` step runs in a folder outside the checkout: there Codex 0.177.4 sent
  that folder's path and an installation id, and no remote or commit. The hunt's prompt
  names the commits itself.

The contract is `spec/contracts/g5-codex-endpoints.md`.

## Launching with these settings

For interactive sessions launched with the central settings explicitly applied:

```sh
node /path/to/PandaStack/scripts/configure-agents.mjs claude
node /path/to/PandaStack/scripts/configure-agents.mjs codex
```

**The Claude launcher** syncs the definitions and injects native settings.
- **First:** install the PandaStack agents and workflows with `./install.sh`.
- **Existing installs:** a symlinked settings file sees synced changes. The
  installer keeps existing values in a settings file you own, so use the launcher
  to apply the central settings over them.
- **Your options:** explicit trailing CLI options can override the launcher's
  defaults.

**The Codex launcher** passes the concurrency setting without changing your
personal Codex config. Plain `codex` and desktop chats already running keep their
own config.

**What concurrency limits.** It is per session or pool, not a machine-wide or
lifetime quota.
- **Claude Code:** `CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS` and
  `CLAUDE_CODE_WORKFLOW_MAX_CONCURRENT_AGENTS`. Workflow-local pools, such as
  security-audit's `--max-parallel`, may be lower.
- **Codex:** [`agents.max_concurrent_threads_per_session`](https://learn.chatgpt.com/docs/config-file/config-reference),
  which counts spawned threads and excludes the primary thread.
- **Limits:** older CLI releases may not support these controls, and none of them
  changes limits the host imposes.

## Agent teams

`settings.json` ships with `CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS` set to `"0"`
(present, off).
- **To enable:** set it to `"1"` in `settings.json` (portable), or export it in
  your shell (one machine).
- **Cost:** agent teams run each teammate as its own Claude instance, so they use
  several times the tokens of a normal session. `validate.sh` notes about 7x, a
  figure PandaStack has not measured.

## `/goal`, `/verify` and `/loop`

**`/goal`** sets a completion condition that a small model checks after every
turn, reading the conversation. It runs no commands itself, so phrase the
condition as something Claude's own output shows:

```
/goal scripts/validate.sh exits 0 and the last line of /verify output is VERIFY: PASS, or stop after 15 turns
```

It needs a trusted workspace (accept the dialog once), and hooks must not be
disabled (`disableAllHooks` must not be `true`). This repo's `settings.json` sets
`disableAllHooks` to `false`.

**`/verify`** is this repo's skill.
- **What it runs:** it detects the stack (npm, pnpm, yarn, bun, pytest, go,
  terraform) and runs lint, typecheck and tests.
- **What it prints:** a block ending in `VERIFY: PASS` or `VERIFY: FAIL`, with
  every command and exit code. That block is the evidence a `/goal` condition
  reads.
- **When it fails:**
  - it never passes when nothing ran;
  - it fails when only lint or formatting ran and no test-class step did;
  - in a repo with no detectable stack it prints `VERIFY: FAIL`, which is the
    intended answer. Add a `scripts/test.sh` or a test script so there is
    something to run.

**`/loop`** with no prompt follows `loop.md`:
1. finish unfinished work;
2. tend the current branch's PR (review comments, red CI, merge conflicts);
3. run the repair graph;
4. do small cleanup.

`/loop 10m` repeats on an interval, and a bare `/loop` paces itself.
