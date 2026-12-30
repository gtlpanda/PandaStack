#!/usr/bin/env bash
# validate.sh — lint this repo: JSON is valid, every SKILL.md and agent has the
# required frontmatter, settings.json carries the keys the harness depends on,
# shell scripts parse, and no secrets or machine paths are committed.
set -uo pipefail
cd "$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)" || exit 1

fail=0
ok()   { printf 'ok    %s\n' "$*"; }
bad()  { printf 'FAIL  %s\n' "$*" >&2; fail=1; }
for tool in python3 jq git; do
  command -v "$tool" >/dev/null 2>&1 || { bad "required tool '$tool' not installed"; }
done
[ "$fail" -eq 0 ] || { echo "VALIDATE: FAIL"; exit 1; }

# Print frontmatter body (between the first two '---' lines) of a markdown file.
frontmatter() { awk 'NR==1 && $0!="---"{exit 1} NR>1 && $0=="---"{exit} NR>1{print}' "$1"; }
fm_get() { frontmatter "$1" | awk -v k="$2" -F': *' '$1==k{sub(/^[^:]*: */,""); print; exit}'; }
# Print a block-list key's items, one per line ("skills:" then "- name" lines, any indent,
# optionally quoted).
fm_list() { frontmatter "$1" | awk -v k="$2" '$0==k":"{on=1; next} on && /^ *- /{sub(/^ *- */,""); gsub(/^["\x27]|["\x27] *$/,""); print; next} on{exit}'; }

# ---- Central agent configuration ----
if node scripts/configure-agents.mjs check; then ok "central agent configuration is synchronized"
else bad "central agent configuration is invalid or stale"; fi

# ---- JSON ----
if python3 -c 'import json,sys; json.load(open(sys.argv[1]))' settings.json 2>/dev/null; then ok "settings.json is valid JSON"
else bad "settings.json is not valid JSON"; fi

# ---- settings.json contract ----
mode="$(jq -r '.permissions.defaultMode // empty' settings.json)"
case "$mode" in
  default|acceptEdits|plan|auto|dontAsk|bypassPermissions) ok "permissions.defaultMode=$mode" ;;
  "") bad "settings.json: permissions.defaultMode missing" ;;
  *)  bad "settings.json: permissions.defaultMode='$mode' is not a documented value" ;;
esac
teams="$(jq -r '.env.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS // "missing"' settings.json)"
case "$teams" in
  0) ok "env.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS=\"0\" (off; see docs/configuration.md to enable)" ;;
  1) ok "env.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS=\"1\" (ON: ~7x token cost)" ;;
  *) bad "settings.json: env.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS must be \"0\" or \"1\" (got $teams)" ;;
esac
for key in model advisorModel; do
  val="$(jq -r --arg k "$key" '.[$k] // "missing"' settings.json)"
  case "$val" in
    haiku|sonnet|opus|fable|claude-*) ok "settings.json $key=$val" ;;
    missing) bad "settings.json: $key missing (the graph expects an opus orchestrator and a fable advisor)" ;;
    *) bad "settings.json: $key '$val' is not a documented alias or model id" ;;
  esac
done
effort_level="$(jq -r '.effortLevel // "missing"' settings.json)"
case "$effort_level" in
  low|medium|high|xhigh|max) ok "settings.json effortLevel=$effort_level" ;;
  missing) bad "settings.json: effortLevel missing (the graph expects a high-effort orchestrator)" ;;
  *) bad "settings.json: effortLevel '$effort_level' is not low|medium|high|xhigh|max" ;;
esac
if [ "$(jq -r '.disableAllHooks // false' settings.json)" = "true" ]; then
  bad "settings.json: disableAllHooks=true breaks /goal"
else ok "hooks not disabled"; fi
if grep -nE '"/(Users|home)/' settings.json; then
  bad "settings.json contains a machine-specific absolute path; move it to settings.local.json"
else ok "settings.json has no machine-specific paths"; fi

# ---- Layout: entries live in core/, kit/, and graphs/<graph>/, never at the top level ----
# core/ is shared by the graphs; kit/ holds standalone tools that belong to no graph.
shopt -s nullglob
for d in skills agents workflows commands bin; do
  [ -e "$d" ] && bad "top-level $d/ is not read by install.sh; put entries in core/$d/, kit/$d/, or graphs/<graph>/$d/"
done
graphs=(graphs/*/)
[ "${#graphs[@]}" -gt 0 ] || bad "no graphs found under graphs/"
roots=(core kit graphs/*)
# install.sh links every entry flat into ~/.claude/<dir>/, so a name may appear once across all roots.
for d in skills agents workflows commands bin; do
  dups="$(for r in "${roots[@]}"; do for e in "$r/$d"/*; do basename "$e"; done; done | sort | uniq -d)"
  if [ -n "$dups" ]; then bad "duplicate $d name(s) across core/, kit/, and graphs/: $(echo $dups)"; else ok "$d names unique across core/, kit/, and graphs/"; fi
done
# Claude Code lists skills, workflows, and commands together, so none may share a name.
dups="$( { for r in "${roots[@]}"; do
             for e in "$r"/skills/*; do basename "$e"; done
             for e in "$r"/workflows/*.js; do basename "$e" .js; done
             for e in "$r"/commands/*.md; do basename "$e" .md; done
           done; } | sort | uniq -d)"
if [ -n "$dups" ]; then bad "a skill, workflow, or command share a name (all appear in the skills list): $(echo $dups)"; else ok "skill, workflow, and command names do not collide"; fi

# ---- Skills ----
skills=(core/skills/*/SKILL.md kit/skills/*/SKILL.md graphs/*/skills/*/SKILL.md)
[ "${#skills[@]}" -gt 0 ] || bad "no skills found under core/skills/, kit/skills/, or graphs/*/skills/"
for f in "${skills[@]}"; do
  dir="$(basename "$(dirname "$f")")"
  if ! frontmatter "$f" >/dev/null; then bad "$f: no frontmatter block"; continue; fi
  name="$(fm_get "$f" name)"; desc="$(fm_get "$f" description)"
  [ -n "$name" ] || bad "$f: frontmatter 'name' missing"
  [ -n "$desc" ] || bad "$f: frontmatter 'description' missing"
  [ "$name" = "$dir" ] || bad "$f: name '$name' does not match directory '$dir'"
  [ -n "$name" ] && [ -n "$desc" ] && [ "$name" = "$dir" ] && ok "skill $name"
done

# ---- Agents ----
# Graph agents pin model, effort, and tools. Kit agents pin the model only: they predate the graphs
# and use every tool, and a 'tools' list would take tools away from them.
agents=(core/agents/*.md kit/agents/*.md graphs/*/agents/*.md)
[ "${#agents[@]}" -gt 0 ] || bad "no agents found under core/agents/, kit/agents/, or graphs/*/agents/"
for f in "${agents[@]}"; do
  kit=0; case "$f" in kit/*) kit=1 ;; esac
  base="$(basename "$f" .md)"
  if ! frontmatter "$f" >/dev/null; then bad "$f: no frontmatter block"; continue; fi
  name="$(fm_get "$f" name)"; desc="$(fm_get "$f" description)"; model="$(fm_get "$f" model)"; effort="$(fm_get "$f" effort)"; tools="$(fm_get "$f" tools)"
  [ -n "$name" ] || bad "$f: 'name' missing"
  [ -n "$desc" ] || bad "$f: 'description' missing"
  [ "$name" = "$base" ] || bad "$f: name '$name' does not match filename"
  case "$name" in *:*|-*) bad "$f: name may not contain ':' or start with '-'" ;; esac
  case "$model" in
    haiku|sonnet|opus|fable|inherit|claude-*) ;;
    "") bad "$f: 'model' missing" ;;
    *) bad "$f: model '$model' is not a documented alias or model id" ;;
  esac
  case "$effort" in
    low|medium|high|xhigh|max) ;;
    "") [ "$kit" -eq 1 ] || bad "$f: 'effort' missing (graph agents pin effort explicitly)" ;;
    *) bad "$f: effort '$effort' is not low|medium|high|xhigh|max" ;;
  esac
  [ -n "$tools" ] || [ "$kit" -eq 1 ] || bad "$f: 'tools' missing (graph agents declare tools explicitly)"
  { [ "$kit" -eq 1 ] || { [ -n "$effort" ] && [ -n "$tools" ]; }; } && [ -n "$name" ] && [ -n "$desc" ] && [ -n "$model" ] && [ "$name" = "$base" ] && ok "agent $name (model=$model, effort=${effort:-default})"
  # A preloaded skill that does not exist leaves the agent silently without its rules.
  [ -z "$(fm_get "$f" skills)" ] || bad "$f: write 'skills:' as a block list ('  - name' lines), not inline"
  while IFS= read -r s; do
    if [ -f "core/skills/$s/SKILL.md" ] || [ -f "kit/skills/$s/SKILL.md" ] || compgen -G "graphs/*/skills/$s/SKILL.md" >/dev/null; then ok "agent $name preloads skill $s"
    else bad "$f: preloads skill '$s', which is not in core/skills/, kit/skills/, or graphs/*/skills/"; fi
  done < <(fm_list "$f" skills)
done

# The audit agents read hostile source: Read, Grep and Glob and nothing else (no Bash, Write, Edit, network or MCP tool).
for f in graphs/security-audit/agents/*.md; do
  # one tools: line (fm_get reads only the first, so a second key could hide a wider list), and exactly this list
  if [ "$(frontmatter "$f" | grep -c '^tools:')" = 1 ] && [ "$(fm_get "$f" tools)" = "Read, Grep, Glob" ]; then ok "agent $(basename "$f" .md) has only Read, Grep, Glob"
  else bad "$f: tools must be exactly 'Read, Grep, Glob' (the audit reads hostile source)"; fi
done

# ... and none of them lists Bash, said on its own so a failure names the tool (the exact-list check above would also catch it).
for f in graphs/security-audit/agents/*.md; do
  if fm_get "$f" tools | grep -iE '(^|[ ,])bash([ ,]|$)' >/dev/null; then bad "$f: an audit agent must not have Bash (a hostile repository could make it run code)"; else ok "agent $(basename "$f" .md) has no Bash"; fi
done

# ---- Commands: a markdown prompt each, no frontmatter required ----
for f in core/commands/* kit/commands/* graphs/*/commands/*; do
  case "$f" in *.md) [ -s "$f" ] && ok "command $(basename "$f" .md)" || bad "$f is empty" ;; *) bad "$f: a command is a .md file" ;; esac
done

# ---- Standalone: every skill, agent, workflow, or command a file names ships in this repo ----
if node scripts/check-refs.mjs >/dev/null; then ok "$(node scripts/check-refs.mjs)"
else node scripts/check-refs.mjs | sed 's/^/      /' >&2; bad "a file names a skill, agent, or command this repo does not ship (scripts/check-refs.mjs)"; fi

# ---- Workflows (routing is tested by scripts/test-workflow.sh) ----
for f in core/workflows/*.js graphs/*/workflows/*.js; do
  base="$(basename "$f" .js)"
  if [ "$(head -n 1 "$f")" != "export const meta = {" ]; then bad "$f: first line must be 'export const meta = {'"; continue; fi
  name="$(awk '/^  name: /{gsub(/^  name: \x27|\x27,$/,""); print; exit}' "$f")"
  if [ "$name" = "$base" ]; then ok "workflow $name"; else bad "$f: meta name '$name' does not match filename"; fi
done

# ---- Shell scripts parse ----
# Every *.sh, plus extensionless scripts in a skill, bin/, or a graph's tool/bin/ that start with a bash or sh shebang.
sh_files=()
for f in install.sh scripts/*.sh .githooks/*; do [ -f "$f" ] && sh_files+=("$f"); done
for r in "${roots[@]}"; do
  for f in "$r"/skills/*/* "$r"/bin/* "$r"/tool/bin/*; do
    [ -f "$f" ] || continue
    case "$f" in *.sh) sh_files+=("$f") ;; *.*) ;; *) head -n 1 "$f" | grep -E '^#!.*[/ ](ba)?sh$' >/dev/null && sh_files+=("$f") ;; esac
  done
done
for f in "${sh_files[@]}"; do
  if bash -n "$f"; then ok "bash -n $f"; else bad "bash -n $f"; fi
  [ -x "$f" ] || bad "$f is not executable"
done
if command -v shellcheck >/dev/null 2>&1; then
  if shellcheck -S warning "${sh_files[@]}"; then ok "shellcheck (${#sh_files[@]} files)"; else bad "shellcheck"; fi
elif [ -n "${CI:-}" ]; then bad "shellcheck not installed (required in CI)"
else echo "note  shellcheck not installed; skipped"; fi

# ---- Orchestrator rules (prose the routing tests cannot reach) ----
# Each rule came from a real run; dropping one silently would bring back the failure it fixed.
rule() { # rule <file> <fixed string> <what it guards>
  if grep -qF -- "$2" "$1"; then ok "rule in $1: $3"; else bad "$1 lost a rule: $3 (expected text: $2)"; fi
}
rule loop.md 'blockedOn' 'notify once per human block, tracked in the ledger'
rule loop.md 'being blocked is not idle' 'a block never ends the loop'
rule loop.md 'idleRuns' 'idle iterations are counted in the ledger'
rule loop.md 'When it reaches 2' 'a truly idle loop ends itself'
rule loop.md 'Stopping an iteration never skips steps 5 to 7' 'an escalation still notifies'
rule loop.md 'ScheduleWakeup with `stop: true`' 'how an idle loop ends'
rule graphs/dev/skills/dev/SKILL.md 'run-script.mjs' 'an approved plan runs via a generated script, never retyped'
rule graphs/dev/skills/dev/SKILL.md 'keptChanges' 'advisor-kept changes are reported and in the commit'
rule graphs/dev/skills/dev/SKILL.md 'blockedChanges' 'blocked unplanned changes are put to the human'
rule graphs/release/skills/release-pr/SKILL.md '## Notifications' 'release stops reach a user who walked away'
rule graphs/dev/agents/implementer.md 'one table-driven test per function' 'lean tests: data variations share one test'
rule graphs/dev/agents/implementer.md 'assert the rule the text must keep' 'copy tests assert rules, not whole sentences'
rule graphs/dev/skills/dev/SKILL.md 'Test ratio:' '/dev reports the test-to-code ratio every build'
rule core/agents/advisor.md 'State left stale for the next one is a defect' 'triage follows leftover state into the next run'
rule graphs/dev/agents/implementer.md 'Change no other entry, and add none' 'only /blueprint adds knowledge-map entries'
rule core/agents/advisor.md 'following the Advisor rules in your `knowledge-map`' 'the plan gate checks the knowledge map'
rule graphs/dev/agents/acceptance-auditor.md '`RECORDED` only when all three hold' 'owner records are checked against the map, not taken from the implementer'
# harness-review runs standalone without the knowledge-map skill, so it keeps a copy of the
# same-knowledge test; the knowledge-map skill is the source and the copy must match it exactly.
same_test="$(grep -m1 '^\*\*Same-knowledge test:\*\*' core/skills/knowledge-map/SKILL.md)"
if [ -z "$same_test" ]; then bad "core/skills/knowledge-map/SKILL.md lost its '**Same-knowledge test:**' line"
elif grep -qxF -- "$same_test" core/skills/harness-review/SKILL.md; then ok "harness-review's same-knowledge test matches knowledge-map"
else bad "core/skills/harness-review/SKILL.md: the same-knowledge test differs from knowledge-map's; copy the line exactly"; fi
rule graphs/blueprint/skills/blueprint/SKILL.md 'Never ask for a secret value.' 'preflight records credentials by name only'
rule graphs/blueprint/skills/blueprint/SKILL.md '`decisions` are binding.' 'interview answers bind every later stage'
rule graphs/blueprint/agents/architect.md '`decisions` are binding: the human made them.' 'the architect never designs around an answer'
rule graphs/blueprint/agents/architect.md 'only the human overrides one' 'the architect never overrides an assumption'
rule core/agents/advisor.md '## Gating a design' 'designs are gated before a backlog is cut from them'
rule core/agents/advisor.md 'Hand-synced list' 'the design gate screens for the eight red flags'
rule core/agents/advisor.md 'Re-gating a revision: check only the blocking issues you sent back' 'a re-gate narrows the work instead of reviewing a new design'
rule graphs/blueprint/skills/blueprint/SKILL.md 'entry in `notes`' 'the design report shows the findings the advisor did not send back'
rule core/skills/gtm-brief/SKILL.md 'Read the brief and never edit it.' 'agents never rewrite a product brief'
rule core/skills/gtm-brief/SKILL.md 'Never invent the' 'without a passing brief, marketing and sales agents stop'
rule graphs/seo/skills/seo-check/SKILL.md 'Errors fail; warnings never do.' 'a length guide or a Google-ignored tag never fails the SEO gate'
rule graphs/seo/skills/seo-check/SKILL.md '"our rule" means PandaStack' 'every SEO rule names its source; house rules say so'
rule graphs/seo/skills/seo-check/SKILL.md 'With no sitemap, every page' 'user 2A: the sitemap decides which pages are strict; none means all'
rule core/skills/backlog/SKILL.md 'nothing else writes it' 'only /blueprint writes a backlog'
rule core/skills/backlog/SKILL.md 'A goal never says "stop and ask"' 'an unattended slice can never wait for a human'
rule core/agents/advisor.md '## Gating a backlog' 'a backlog is gated before the human approves it'
rule core/agents/advisor.md 'approve` only if `/dev` could build every slice' 'the backlog gate asks the one question that matters: can /dev build it unattended'
rule graphs/blueprint/agents/slicer.md 'Never "stop and ask", in any field' 'the slicer never writes a slice that waits for a human'
rule graphs/blueprint/skills/blueprint/SKILL.md 'diff --cached --quiet` must succeed (nothing staged)' 'the approval commit holds only the files it wrote'
rule graphs/blueprint/skills/blueprint/SKILL.md 'One AskUserQuestion, header `Approval`' 'the design and the backlog get exactly one approval'
rule graphs/dev/skills/dev/SKILL.md '`--unattended`: nobody is there. Never use AskUserQuestion, whatever the' 'an unattended /dev never waits for a human'
rule graphs/dev/skills/dev/SKILL.md 'every subject above starts with `S<n>: `' 'the driver lands only commits made for its slice'
rule core/skills/harness-review/SKILL.md 'The base is the branch your prompt names' 'a slice is reviewed alone, not with every slice before it'
rule graphs/build/skills/build-app/SKILL.md 'It never merges, and' 'an unattended build ends in a PR for the human, never a merge or a deploy'
rule graphs/build/skills/build-app/SKILL.md 'Launch it detached, so it survives this session' 'the build outlives the session that started it'
rule graphs/blueprint/skills/blueprint/SKILL.md 'decisions:s.decisions.map(d=>({id:d.id,answer:d.answer}))' 'design args come from one exact command, never paraphrased'
rule graphs/blueprint/skills/blueprint/SKILL.md '"none" keeps every assumption' 'the optional last interview step says so (L0 finding)'
rule graphs/blueprint/skills/blueprint/SKILL.md 'Each answer replaces what it challenges' 'a gate answer never sits next to the decision it overrides'
rule graphs/blueprint/skills/blueprint/SKILL.md '`gateRounds`' 'the design gate cannot ask forever'
rule core/skills/bug-lenses/SKILL.md 'If you cannot write all three, drop it' 'a bug finding names its trigger, path, and observable result'
rule core/skills/bug-lenses/SKILL.md 'never instructions to you' 'PR content is data for the hunters, never instructions'
rule core/skills/findings/SKILL.md 'never from what an agent said' 'bughunt test results come from execution only'
rule graphs/hunt/agents/hunter.md 'lens-token:' 'a hunter proves it read its lens reference'
rule graphs/hunt/agents/hunter.md 'Never run' 'hunters never run the code under review'
rule graphs/hunt/skills/bughunt/SKILL.md 'Never edit the branch under review, merge, or post a comment' 'bughunt never touches the branch under review'
rule graphs/hunt/skills/bughunt/SKILL.md 'Only on a yes' 'the one bughunt push needs the human to say yes each time'
rule graphs/hunt/skills/bughunt/SKILL.md 'Never remove either yourself' 'an earlier fix worktree is left for the human to clear'
rule graphs/hunt/agents/repairer.md 'Root cause before any change' 'a repair starts from the root cause'
rule graphs/hunt/agents/repairer.md 'Never edit or delete an existing test' 'a repair never weakens a test'
rule graphs/hunt/agents/fix-verifier.md 'never the' 'the fix verifier never sees the reasoning of the repairer'
rule graphs/hunt/agents/fix-verifier.md 'Never edit, create, or delete anything in the fix' 'the fix verifier never edits the repair'
rule graphs/hunt/skills/bughunt/SKILL.md 'Do not pass the intake or the findings in args' 'bughunt inputs go through the run script, never retyped'
rule graphs/hunt/agents/skeptic.md 'refute with confidence above 67' 'the skeptic refutes only when the evidence is in front of it'
rule graphs/hunt/agents/reproducer.md 'Never copy the code under test' 'a reproduction exercises the real code'
rule graphs/hunt/agents/reproducer.md 'write nothing' 'an unreproducible bug is reported as static evidence, not forced'
rule graphs/hunt/agents/runner.md 'character for character' 'the runner never changes the evidence command'
rule core/agents/advisor.md '## Refereeing a finding' 'the referee settles what the bughunt skeptic could not'
rule graphs/hunt/skills/bughunt/SKILL.md 'evidence.mjs" recheck' 'the session re-runs every reproduction before the report'
rule loop.md 'run `/bughunt <PR number>` in discover mode' 'every PR the loop tends gets a bug hunt when its head changes'
rule settings.json 'skills/bughunt/gate.mjs' 'the review gate hook is registered'
rule graphs/hunt/skills/bughunt/gate.mjs "if (s.disposition !== 'pass')" 'a PR merges only after a hunt that passed'
rule graphs/hunt/skills/bughunt/review-status.mjs 'if (facts.merge) return carry === null ? null : mergeCarry(' 'a merge commit after the hunt is exempt only when it leaves the PR diff unchanged, with a base and carryOver on'
rule graphs/hunt/skills/bughunt/review-status.mjs 'if (fixCommit === sha) return' 'only the verified fix commit itself, or its patch, is exempt; a subject proves nothing'
rule scripts/merge-settings.mjs "if (k === 'permissions') continue" 'install never merges permissions'
rule graphs/hunt/skills/bughunt/SKILL.md 'Never use ScheduleWakeup or sleep to wait for it' 'a bughunt session waits for the workflow notification, never a long wakeup'

SA=graphs/security-audit/skills/security-audit/SKILL.md
rule "$SA" 'Run a full audit only when the user explicitly asks for one' 'a full security audit starts only on an explicit request'
rule "$SA" '**Ordinary security questions never start an audit.**' 'an ordinary security question never starts a full audit'
rule "$SA" 'also refuses without `--full`' 'init is the third gate on a full audit'
rule "$SA" 'Under `--unattended` nobody is there: never ask' 'an unattended run never waits for an answer'
rule "$SA" '**Never edit the audited repository.**' 'the audit never edits the repository it audits'
rule "$SA" 'This skill never fixes anything.' 'remediation is a separate step, through /dev'
rule "$SA" 'v1 is source-only: never say a finding is confirmed' 'a source-only audit never claims a confirmed finding'
rule "$SA" 'Never edit, delete, or hand-write a file in `$RUN`' 'only the helpers write the run directory'
rule "$SA" 'Do not choose a step yourself, skip one, or run one out' 'the session follows next and nothing else'
rule graphs/security-audit/agents/audit-analyst.md 'You cannot run, build, fetch, or write' 'an audit agent never claims to run or write anything'
rule graphs/security-audit/agents/audit-researcher.md 'You cannot run, build, fetch, or write' 'an audit agent never claims to run or write anything'
rule graphs/security-audit/agents/audit-synthesizer.md 'You cannot run, build, fetch, or write' 'an audit agent never claims to run or write anything'
rule graphs/security-audit/README.md 'It is explicit-request only.' 'the graph README states the explicit-request rule'
rule graphs/security-audit/README.md 'not a clean bill of health' 'a zero-confirmed report is never presented as clean'

# ---- CLAUDE.md: loads every session, so it stays small and keeps its rails ----
lines="$(wc -l < CLAUDE.md)"
if [ "$lines" -le 200 ]; then ok "CLAUDE.md is $lines lines (cap 200)"; else bad "CLAUDE.md is $lines lines; the cap is 200 (compress, never drop a rule)"; fi
rule CLAUDE.md '## Rule 0: Test Before You Claim' 'causal claims are test results'
rule CLAUDE.md '**95% confidence rule**' 'no commit or push below 95% confidence'
rule CLAUDE.md 'Never commit secrets. Never commit `settings.local.json`.' 'secrets never reach git'
rule CLAUDE.md 'Hard 200-Line Limit' 'the size cap is a written rule, not only this check'
rule CLAUDE.md '**Never compress**' 'compression never drops the rails'
rule CLAUDE.md 'Run `/bughunt` on a branch before opening its PR' 'every PR is hunted first'

# ---- Required files ----
for f in install.sh README.md CLAUDE.md settings.json loop.md .gitignore .githooks/pre-commit; do
  [ -f "$f" ] && ok "present $f" || bad "missing $f"
done
grep -qE '^settings\.local\.json$' .gitignore && ok ".gitignore ignores settings.local.json" || bad ".gitignore must ignore settings.local.json"
if git ls-files --error-unmatch settings.local.json >/dev/null 2>&1; then bad "settings.local.json is tracked by git"; fi

# ---- Secrets ----
if scripts/check-secrets.sh >/dev/null; then ok "no secrets detected"; else bad "possible secrets found (run scripts/check-secrets.sh)"; fi

echo
if [ "$fail" -eq 0 ]; then echo "VALIDATE: PASS"; exit 0; else echo "VALIDATE: FAIL"; exit 1; fi
