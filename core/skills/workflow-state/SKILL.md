---
name: workflow-state
description: Write saved JSON state (an approved plan, interview answers, a hunt's input) into a runnable copy of a workflow script, because workflow scripts cannot read files and large state is too big to retype as an argument. Use when an orchestrator (/dev, /blueprint, /bughunt) tells you to run run-script.mjs; not for direct use.
---

# workflow-state

A workflow script cannot read files, so an orchestrator that must hand a run
saved state (more than a few lines) writes it into a copy of the script and
runs the copy with the Workflow tool's `scriptPath`.

```bash
node "${SKILL_DIR:-${CLAUDE_SKILL_DIR}}/run-script.mjs" <SEAM> <state.json> <workflow.js> <out.js>
```

`SKILL_DIR` is the directory that holds this SKILL.md. Claude Code fills it in
through its `CLAUDE_SKILL_DIR` substitution, so there the helper commands in
this file run as written. Anywhere else (Codex, or this file read without that
substitution), start each command with `SKILL_DIR='<dir>';`, where `<dir>` is
the absolute path of the folder that holds this SKILL.md. A set `SKILL_DIR`
wins. With neither set, the command fails.

1. Pass the workflow by its installed path (under Claude Code: `${CLAUDE_CONFIG_DIR:-$HOME/.claude}/workflows/<name>.js`).
   It carries the line `const <SEAM> = null` exactly once (for example
   `const INJECTED_PLAN = null`). The copy differs on that line only, which now
   holds the state.
2. Run the command above and check its output. Success prints
   `run-script: wrote <absolute out.js> ...` and exits 0. Anything else
   (`run-script: FAIL <why>`, exit 1) writes nothing: report it and stop.
3. Call the Workflow tool with `scriptPath` set to the printed path. Never also
   pass the same state in the Workflow args; the workflows escalate when they
   get it twice.

## On Codex

Codex has no Workflow tool and no `scriptPath`, so the copy this helper writes
cannot be run there. The helper itself runs the same on Codex (it only reads and
writes files), but the hand-off it serves does not exist: there, a graph runs
only through the Codex entry the offering catalog gives it
(`spec/offering-capabilities.json`), not through this skill.

## Error recovery

Every failure prints `run-script: FAIL <why>`, exits 1 and writes nothing.

| `<why>` | Fix |
|---|---|
| `usage: node run-script.mjs <SEAM> <state.json> <workflow.js> <out.js>` | Pass all four arguments. |
| `seam name "<name>" must look like INJECTED_PLAN` | Use the seam the orchestrator names (`INJECTED_PLAN`, `INJECTED_INPUT`, ...). |
| `cannot read state <path>` or `state <path> is not valid JSON` | The saved state is missing or damaged: report it and stop; the orchestrator says how to rebuild it. |
| `<workflow> must contain the line "const <SEAM> = null" exactly once; found <n>` | The seam does not match this workflow, or the installed workflow is stale: check the seam name, then have the human run `./install.sh` in their PandaStack checkout. |
| `cannot write <out>` | Write the copy to a directory you own (the orchestrator's state directory). |
| `the embedded state does not round-trip` or `expected exactly 1 changed line` | The state cannot be embedded safely: report it and stop; never edit the copy by hand. |
