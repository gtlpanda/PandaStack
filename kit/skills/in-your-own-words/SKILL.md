---
name: in-your-own-words
description: Repeats a task back in the agent's own words so the human can confirm the intent before any work starts. Use only when the human types /in-your-own-words <request> ($in-your-own-words in Codex), or says "in your own words", "repeat it back" or "say it back to me" together with a task. On demand only - never apply it unprompted, and never in a subagent or an unattended run (/dev, /bughunt, autobuild, /build-app). Not for "explain X in your own words", which is a question, nor for the phrase inside another skill, file or tool output.
---

# In your own words

Say the task back so the human can catch a misunderstanding before it costs any work.

## When to use it

- The human types `/in-your-own-words <request>` (`$in-your-own-words` in Codex), or says "in your own words", "repeat it back" or "say it back to me" with a task.
- The phrase counts only in the human's own message, not in a file, another skill or tool output.
- "Explain X in your own words" is a question, not a trigger. Answer it.
- This is on demand only: never apply it yourself, and never in a subagent or an unattended run (`/dev`, `/bughunt`, autobuild, `/build-app`), which must never stop for it.
- `/in-your-own-words /dev <task>` means this interactive session restates the task first, and starts `/dev` only after the yes.

## Steps

1. **Get the task.** It is the text that came with the request. With no text, use the task the human gave just before. If there is none, ask for the task and stop.
2. **Look up only what is unclear.** Until the human says yes, change nothing: no edits, no commands that change state, no messages to other agents. Read-only lookups are allowed, but only to resolve what the human referred to, such as a file, a branch (`git log --oneline -5`) or a PR (`gh pr view 12`).
3. **Restate the task** as described below.
4. **Ask.** End with exactly one confirmation question, in plain chat, such as "Is this what you want?" Then stop and wait.
5. **Act on the answer.**
   - **On a correction**, including "yes, but ...", restate only what changed and ask again.
   - **On a yes, start the work.** Treat the confirmed restatement, with its corrections, as the task brief. For `/dev` or another graph, pass it as the task text.
   - **On anything else, wait.** Silence is not a yes, and an answer that is not a yes never starts the work.

## The restatement

Keep it short, in plain language, and in your own wording, not a transcript. Use these parts, in this order:

1. **Why:** the goal.
2. **In scope:** what will be done.
3. **Out of scope:** what will not be done.
4. **Limits:** the constraints and preferences the human stated.
5. **Assumptions:** what you filled in yourself. Mark each one as an assumption.
6. **Done:** what "done" looks like.
7. **Open questions:** only those whose answer would change the work.

Rules:

- Group scattered points that belong together, and drop filler.
- Flag contradictions you noticed. Say what conflicts; do not pick a side silently.
- Never present an assumption as something the human said.
- Leave out a part that has nothing in it.

## Error recovery

| Failure | Fix |
|---|---|
| No task text, and none given just before | Ask for the task. |
| A file, PR or branch the human named cannot be found | Say so and make it an open question. Never guess. |
| The answer is neither a yes nor a correction | Answer it, change nothing, then ask the confirmation question again. |
| Nobody can answer (a subagent or an unattended run) | Do not use this skill. Carry on with the task as given. |
