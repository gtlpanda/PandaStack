---
name: commit
allowed-tools: Bash(git add:*), Bash(git status:*), Bash(git commit:*)
description: Create a git commit. Use when the user says "/commit" or asks to commit the current changes.
---

## Context

- Current git status: !`git status`
- Current git diff (staged and unstaged changes): !`git diff HEAD`
- Current branch: !`git branch --show-current`
- Recent commits: !`git log --oneline -10`

On Codex: the lines above are Claude Code shell injection and are not run for you. Run `git status`, `git diff HEAD`, `git branch --show-current` and `git log --oneline -10` yourself first, then follow the task below.

## Your task

Based on the above changes, create a single git commit.

You have the capability to call multiple tools in a single response. Stage and create the commit using a single message. Do not use any other tools or do anything else. Do not send any other text or messages besides these tool calls.

1. Stage the changed files with `git add`.
2. Create the commit with `git commit`.

## Error recovery

| Failure | Fix |
|---|---|
| `nothing to commit, working tree clean` | There is nothing to commit: say so, and create no empty commit. |
| A pre-commit hook rejects the commit | The commit did not happen: report the hook's message. Never bypass it with `--no-verify`. |
| `Author identity unknown` | Report it: the user sets `user.name` and `user.email`; never set them yourself. |
