#!/usr/bin/env node
// gate.mjs - the review gate: a PreToolUse hook on Bash that keeps unreviewed
// code out of pull requests and off the default branch, in every repo.
//
//   gh pr create | gh pr new   needs a finished /bughunt covering the PR head
//   gh pr merge                needs that, and its result must be pass; never --admin or --auto
//                              (merge-guards.mjs). The merge message is not read: a
//                              PandaStack-Merged-By trailer is a label, never an authority
//   pandastack approve         denied: only the owner approves a plan (merge-guards.mjs)
//   gh api .../pulls/N/merge   denied (also GraphQL merges): use gh pr merge
//   git push to the default    denied: changes reach it through a reviewed PR
//   branch
// An allowed simple `gh pr create` leaves an intent; its PostToolUse binds it to the one PR GitHub says that call
// created (opened-record.mjs). The auto-merge verb needs that binding: the record that an agent, not a person, opened it.
// A change whose whole diff is documentation needs no hunt. "Covering" is
// review-status.mjs: the hunted head, plus only docs commits and verified
// /bughunt repairs after it.
//
// Off switch: start the agent (Claude Code or Codex) with PANDASTACK_REVIEW_GATE=0.
// A person can also run the command themselves in their own terminal (in Claude
// Code, `! gh pr merge ...`), which no hook sees. Claude Code runs this hook from
// settings.json; Codex from its hooks.json, with the same input (codex-hook.mjs).
// It allows any call it cannot read (not a Bash call, bad input); once a
// command matches, anything it cannot resolve is denied with the reason.
import { readFileSync, existsSync, realpathSync, lstatSync } from 'node:fs'
import { resolve, isAbsolute } from 'node:path'
import { homedir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { Worker } from 'node:worker_threads'
import { fileURLToPath } from 'node:url'
import { simpleCommands, gitSubcommand } from '../../../build/skills/build-app/driver/hooks/guard-rules.mjs'
import { reviewStatus, commitOf } from './review-status.mjs'
import { mergeForceProblem, disablesAutoMerge, planApprovalProblem, namesPlanApproval } from './merge-guards.mjs'
import { gitEnv } from './git-env.mjs'
import { afterCreate, writeIntent } from './opened-record.mjs'

// A person sets this when they start the agent. Off means off: no check runs, so none can fail and refuse a command.
const switchedOff = env => env.PANDASTACK_REVIEW_GATE === '0'

const SAFE_GIT = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false']
const OVERRIDE = 'A person can run it themselves in their own terminal (in Claude Code, `! <command>`), or start the agent (Claude Code or Codex) with PANDASTACK_REVIEW_GATE=0.'

function git(dir, args) {
  const r = spawnSync('git', ['-C', dir, ...SAFE_GIT, ...args], { env: gitEnv(), encoding: 'utf8', timeout: 15_000 }) // no inherited GIT_*
  return r.status === 0 ? (r.stdout || '').trim() : null
}

// The flags that take a value, per command, so a value is never read as the
// positional argument. --flag=value needs no entry.
const GH_GLOBAL_VALUE = ['-R', '--repo']
const PR_CREATE_VALUE = ['-t', '--title', '-b', '--body', '-F', '--body-file', '-B', '--base', '-H', '--head', '-a', '--assignee', '-l', '--label', '-m', '--milestone', '-p', '--project', '-r', '--reviewer', '-T', '--template', '--recover']
const PR_MERGE_VALUE = ['-b', '--body', '-F', '--body-file', '-t', '--subject', '-A', '--author-email', '--match-head-commit']
const PUSH_VALUE = ['--repo', '-o', '--push-option', '--receive-pack', '--exec']

// {flags: {name: value|true}, positional: [..]}; a name keeps its dashes.
function parseFlags(args, valueFlags) {
  const flags = {}
  const positional = []
  let repoFlags = 0
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]
    if (valueFlags.includes('-R') && /^-R|^--repo(?:=|$)/.test(a)) repoFlags++
    if (a.startsWith('-R') && a.length > 2 && valueFlags.includes('-R')) { flags['-R'] = a.slice(2).replace(/^=/, ''); continue }
    if (a === '--') { positional.push(...args.slice(i + 1)); break }
    const eq = a.startsWith('--') ? a.indexOf('=') : -1
    if (eq > 0) { flags[a.slice(0, eq)] = a.slice(eq + 1); continue }
    if (valueFlags.includes(a)) { flags[a] = args[i + 1] ?? ''; i += 1; continue }
    if (a.startsWith('-') && a !== '-') { flags[a] = true; continue }
    positional.push(a)
  }
  return { flags, positional, repoFlags }
}
const flag = (flags, ...names) => { for (const n of names) if (flags[n] !== undefined) return flags[n]; return undefined }

// owner/repo of a GitHub remote URL or a -R value, lowercased; null if unknown.
export function repoSlug(s) {
  const m = /(?:github\.com[/:])?([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(String(s || '').trim())
  return m ? `${m[1]}/${m[2]}`.toLowerCase() : null
}

function defaultBranches(dir, remote = 'origin') {
  const head = git(dir, ['symbolic-ref', '--short', `refs/remotes/${remote}/HEAD`])
  if (head && head.startsWith(`${remote}/`)) return [head.slice(remote.length + 1)]
  return ['main', 'master']
}

function deny(why, what) {
  return `review gate: ${why}${what ? ` ${what}` : ''} ${OVERRIDE}`
}

// The gate reads a command before the shell expands it, so a $VAR or $(...)
// is unknown to it. A denial caused by one says how to get past it honestly.
const LITERAL = 'The gate reads the command before the shell expands it: write the literal value, not a $VARIABLE or $(...).'
const unexpanded = v => /[$`]|SUBST/.test(String(v))

// The repo gh will act on (-R, else GH_REPO) must be the one checked out
// here: the /bughunt ledgers live in this clone.
function repository(value, defaultHost = null) {
  if (typeof value !== 'string') return null
  const raw = value.replace(/^git@([A-Za-z0-9.-]+):/, 'ssh://git@$1/')
  const url = /^(https|ssh):\/\/(?:git@)?([A-Za-z0-9.-]+(?::\d+)?)\/([\w.-]+\/[\w.-]+)\/?$/i.exec(raw)
  const selector = /^(?:([A-Za-z0-9.-]+(?::\d+)?)\/)?([\w.-]+\/[\w.-]+)$/.exec(raw)
  const host = url?.[2] ?? selector?.[1] ?? defaultHost
  const slug = url?.[3] ?? selector?.[2]
  if (!host || !slug || !/^[A-Za-z0-9.-]+(?::\d+)?$/.test(host)) return null
  const ssh = url?.[1].toLowerCase() === 'ssh'
  try {
    let authority = new URL((ssh ? 'ssh://' : 'https://') + host).host.toLowerCase()
    if (ssh && /^ssh\.github\.com(?::22|:443)?$/.test(authority)) authority = 'github.com'
    return (ssh ? authority.replace(/:22$/, '') : authority) + '/' + slug.toLowerCase().replace(/\.git$/, '')
  } catch { return null }
}
function originIdentity(dir) {
  const origin = git(dir, ['remote', 'get-url', 'origin'])
  if (!/^https:\/\//i.test(origin)) return repository(origin)
  try {
    const parsed = new URL(origin)
    if (parsed.search || parsed.hash) return null
    return repository(parsed.origin + parsed.pathname)
  } catch { return null }
}
function selectsDestination(flags, ghRepo, ghHost, target) {
  return flag(flags, '-R', '--repo') !== undefined || ghRepo || ghHost || target?.includes('://')
}
// The one parser of a PR url: { authority, owner, name, number, url } for exactly https://<host>[:<port>]/<owner>/<name>/
// pull/<n>[/], or null (credentials, a query, another path, a '.' or '..' owner or name, a leading zero, a port of 0
// or past 65535). Owner and name take what the gate always took ([\w.-]+: a .github repository too). authority is lower case with the default port dropped: the host every gh call about this PR names
// (--hostname), and the authority the checkout's origin is compared on. number, when given, must be the url's.
const PR_LOCATION = /^https:\/\/([A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*)(?::([1-9]\d{0,4}))?\/([\w.-]+)\/([\w.-]+)\/pull\/([1-9]\d{0,8})\/?$/
export function prLocation(url, number) {
  const m = typeof url === 'string' ? PR_LOCATION.exec(url) : null
  if (m === null || (m[2] !== undefined && Number(m[2]) > 65535) || (number && String(number) !== m[5])) return null
  if ([m[3], m[4]].some(s => s === '.' || s === '..')) return null
  const port = m[2] === undefined || m[2] === '443' ? '' : `:${m[2]}`
  return { authority: m[1].toLowerCase() + port, owner: m[3], name: m[4], number: Number(m[5]), url }
}
function prIdentity(value, number) {
  const loc = prLocation(value, number)
  return loc && repository(`https://${loc.authority}/${loc.owner}/${loc.name}`)
}
// The commit base points at on GitHub now, read from the branch, or null when it cannot be read: gh(args) returns
// { ok, stdout }, and slug is 'owner/repo' (or gh's '{owner}/{repo}'). Never gh pr view's baseRefOid: that is the base
// as of the PR's last push, and stays there while the branch moves on (am-carry r3 F5). The gate, merge-facts and the
// auto-merge verb read the base this one way. host, when given, is the GitHub host the PR lives on: without it gh asks
// its default host (GH_HOST, else github.com), not the PR's (S2a hunt r1 F9).
export function liveBaseTip(gh, slug, base, host = null) {
  const r = gh(['api', ...(host === null ? [] : ['--hostname', host]), `repos/${slug}/branches/${encodeURIComponent(base)}`, '--jq', '.commit.sha'])
  const out = r.ok && typeof r.stdout === 'string' ? r.stdout : ''
  return /^[0-9a-f]{40}\n?$/.test(out) ? out.slice(0, 40) : null
}

export function checkoutPrMatches(dir, url, number) {
  const here = originIdentity(dir)
  return Boolean(here && prIdentity(url, number) === here)
}
function wrongRepo(dir, flags, ghRepo, ghHost, target) {
  const explicit = flag(flags, '-R', '--repo')
  const r = explicit ?? ghRepo
  if (!selectsDestination(flags, ghRepo, ghHost, target)) return null
  const named = explicit !== undefined ? '-R' : ghRepo ? (/^[\w.-]+\/[\w.-]+$/.test(r) ? 'GH_REPO=' + r : 'GH_REPO') : ghHost ? 'GH_HOST' : 'PR URL'
  if (unexpanded(r)) return deny('cannot tell which repo gh will act on.', LITERAL)
  const here = originIdentity(dir)
  const host = ghHost || 'github.com'
  if (here && explicit !== '' && (!r || repository(r, host) === here)
    && (!ghHost || repository(here.slice(here.indexOf('/') + 1), host) === here)
    && (!target?.includes('://') || prIdentity(target) === here)) return null
  return deny(named + " names a repo other than this checkout's origin.", 'Use the default destination in the intended checkout or select its canonical host and repository.')
}

// Every commit that could become the PR head for a branch: the local tip and
// origin's, when both exist and differ. Each must be covered.
function branchTips(dir, branch) {
  return [...new Set([commitOf(dir, `refs/heads/${branch}`), commitOf(dir, `refs/remotes/origin/${branch}`)].filter(Boolean))]
}

// Opt-in affects draft creation only, never review evidence or release authority.
export function isPrFirstDelivery(dir) {
  const root = git(dir, ['rev-parse', '--show-toplevel'])
  if (!root) return false
  try {
    const file = resolve(root, 'autobuild.json'), stat = lstatSync(file)
    if (!stat.isFile() || stat.size > 1024 * 1024) return false
    return JSON.parse(readFileSync(file, 'utf8'))?.deliveryMode === 'pr-first'
  } catch { return false }
}

function prFirstDraft(dir, flags) {
  const draft = [flags['--draft'], flags['-d']].filter(v => v !== undefined)
  return draft.length > 0 && draft.every(v => v === true || v === 'true') && isPrFirstDelivery(dir)
}

// opened: when given, each PR this command may open is pushed to it ({ dir, branch, heads }), for the hook to record.
function prCreate(dir, args, ghRepo, ghHost, opened = null) {
  const { flags, repoFlags } = parseFlags(args, [...GH_GLOBAL_VALUE, ...PR_CREATE_VALUE])
  if (flags['--dry-run'] !== undefined || flags['-w'] !== undefined || flags['--web'] !== undefined) return null
  if (repoFlags > 1) return deny('conflicting repository flags cannot be checked.')
  const other = wrongRepo(dir, flags, ghRepo, ghHost)
  if (other) return other
  let branch = flag(flags, '-H', '--head')
  if (typeof branch === 'string' && branch.includes(':')) {
    const owner = branch.slice(0, branch.indexOf(':')).toLowerCase()
    const here = repoSlug(git(dir, ['remote', 'get-url', 'origin']))
    if (!here || here.split('/')[0] !== owner) return deny(`\`--head ${branch}\` is a branch of another fork; this clone has no /bughunt record of it.`, 'Hunt it in a clone of that fork.')
    branch = branch.slice(branch.indexOf(':') + 1)
  }
  if (branch === undefined || branch === true) branch = git(dir, ['rev-parse', '--abbrev-ref', 'HEAD'])
  if (!branch || branch === 'HEAD') return deny('cannot tell which branch this PR is for.', 'Check out the branch, or pass --head.')
  if (unexpanded(branch)) return deny(`cannot tell which branch \`--head ${branch}\` is.`, LITERAL)
  const tips = branchTips(dir, branch)
  if (!tips.length) return deny(`branch ${branch} is not in this clone.`, 'Fetch or check it out first.')
  let base = flag(flags, '-B', '--base')
  if (typeof base === 'string' && unexpanded(base)) return deny(`cannot tell which branch \`--base ${base}\` is.`, LITERAL)
  base = typeof base === 'string' ? (commitOf(dir, `refs/remotes/origin/${base}`) ? `origin/${base}` : base) : `origin/${defaultBranches(dir)[0]}`
  if (prFirstDraft(dir, flags)) {
    // Conflicting aliases cannot select a different repo/head/base than the one checked.
    for (const names of [GH_GLOBAL_VALUE, ['-H', '--head'], ['-B', '--base']]) {
      const values = names.filter(n => flags[n] !== undefined).map(n => flags[n])
      if (new Set(values).size > 1) return deny('conflicting repository/head/base flags cannot be checked.', 'Use one literal value for each scope.')
    }
    if (!commitOf(dir, base)) return deny(`the base ${base} is not in this clone, so the gate cannot tell what this draft PR contains.`, 'Fetch the base branch first.')
    opened?.push({ dir, branch, heads: tips })
    return null // Review, full regressions and hunt remain pending at the PR/merge stage.
  }
  const statuses = tips.map(tip => {
    try { return { tip, s: reviewStatus(dir, tip, { base }) } }
    catch { return { tip, s: null } }
  })
  const blocked = statuses.find(x => x.s?.kind === 'provider_refusal') ?? statuses.find(x => x.s?.blocked)
  if (blocked) return 'review gate: ' + blocked.s.reason
  if (statuses.some(({ s }) => !s)) return 'review gate: cannot read review evidence for all branch tips.'
  const ok = statuses.filter(x => x.s.docsOnly || x.s.hunted).map(x => x.tip)
  for (const { tip, s } of statuses) {
    if (s.docsOnly || s.hunted) continue
    if (s.baseMissing) return deny(`${s.reason}, so the gate cannot tell what this PR contains.`, 'Fetch the base branch, then retry.')
    const local = tip === commitOf(dir, `refs/heads/${branch}`)
    // origin is behind a covered local tip: only a push is missing.
    if (!local && ok.some(c => git(dir, ['merge-base', '--is-ancestor', tip, c]) !== null)) {
      return deny(`origin/${branch} is behind the hunted commit ${ok[0].slice(0, 12)}.`, `Push ${branch}, then open the PR.`)
    }
    const where = tips.length > 1 ? ` (${local ? 'the local branch' : `origin/${branch}`})` : ''
    return deny(`no finished /bughunt covers ${branch} at ${tip.slice(0, 12)}${where}, so this PR would open unreviewed.`, `Run \`/bughunt ${branch}\`, fix what it finds, push, then open the PR.`)
  }
  opened?.push({ dir, branch, heads: tips })
  return null
}

function prMerge(dir, args, ghBin, ghRepo, ghHost) {
  const { flags, positional, repoFlags } = parseFlags(args, [...GH_GLOBAL_VALUE, ...PR_MERGE_VALUE])
  const forced = mergeForceProblem(flags)
  if (forced) return deny(...forced)
  if (disablesAutoMerge(flags)) return null
  if (repoFlags > 1) return deny('conflicting repository flags cannot be checked.')
  const other = wrongRepo(dir, flags, ghRepo, ghHost, positional[0])
  if (other) return other
  const target = positional[0]
  if (target !== undefined && unexpanded(target)) return deny(`cannot tell which PR \`${target}\` is.`, LITERAL)
  const repo = flag(flags, '-R', '--repo')
  const viewArgs = ['pr', 'view', ...(target ? [target] : []), ...(repo ? ['--repo', repo] : []), '--json', 'number,headRefOid,headRefName,baseRefName,url']
  const env = { ...process.env }
  if (ghHost) env.GH_HOST = ghHost; else delete env.GH_HOST
  if (ghRepo) env.GH_REPO = ghRepo; else delete env.GH_REPO
  const gh = args => { const run = spawnSync(ghBin, args, { cwd: dir, env, encoding: 'utf8', timeout: 10_000 }); return { ok: run.status === 0, status: run.status, stdout: run.stdout || '' } }
  const r = gh(viewArgs)
  let pr = null
  if (r.status === 0) { try { pr = JSON.parse(r.stdout) } catch { pr = null } }
  const pinned = flag(flags, '--match-head-commit')
  if (typeof pinned === 'string' && unexpanded(pinned)) return deny(`cannot tell which commit \`--match-head-commit ${pinned}\` is.`, LITERAL)
  // gh must answer: the PR's base decides what range the hunt had to cover.
  if (!Number.isSafeInteger(pr?.number) || pr.number <= 0 || !pr.headRefOid || !pr.baseRefName) return deny('could not read the PR (gh pr view failed).', 'Check gh auth and the PR number, then retry.')
  if (selectsDestination(flags, ghRepo, ghHost, target) && !checkoutPrMatches(dir, pr.url, pr.number)) {
    return deny('The returned PR does not identify this checkout.', 'Check the selected repository and its origin.')
  }
  const head = typeof pinned === 'string' && pinned ? pinned : pr.headRefOid
  const label = pr ? `PR #${pr.number}` : `the PR at ${String(head).slice(0, 12)}`
  if (!commitOf(dir, head)) {
    return deny(`${label}'s head ${String(head).slice(0, 12)} is not in this clone.`, `Fetch it (\`git fetch origin pull/${pr ? pr.number : '<n>'}/head\`), then retry.`)
  }
  // A hunt carries across a merge of the base only when origin/<base> is the branch's tip on GitHub now: a stale ref
  // could hold a policy the remote base has since changed. A tip that cannot be read means no carry (am-carry r3 F5).
  // Read only when a merge after the hunt needs it. baseSha: the base commit the review read, whose policy decides;
  // origin/<base> is not read again, since a fetch meanwhile would move it.
  let current = null
  const carry = baseSha => {
    const loc = prLocation(pr.url, pr.number)
    const tip = loc ? liveBaseTip(gh, `${loc.owner}/${loc.name}`, pr.baseRefName, loc.authority) : null
    current = tip !== null && baseSha === tip
    return current
  }
  const s = reviewStatus(dir, head, { base: `origin/${pr.baseRefName}`, pr: pr.number, prUrl: pr.url, carry })
  if (s.blocked) return `review gate: ${s.reason}`
  if (s.docsOnly) return null
  if (s.baseMissing) return deny(`${s.reason}, so the gate cannot tell what ${label} contains.`, `Fetch it (\`git fetch origin ${pr.baseRefName}\`), then retry.`)
  const hunt = pr ? `/bughunt ${pr.number}` : '/bughunt'
  const fetch = current !== false ? '' : ` A hunt carries across a merge of the base only against the current base: \`git fetch origin ${pr.baseRefName}\`, then retry.`
  if (!s.hunted) return deny(`no finished /bughunt covers ${label} at ${String(head).slice(0, 12)}.`, `Run \`${hunt}\`, fix what it finds, then merge.${fetch}`)
  if (s.disposition !== 'pass') {
    return deny(`the /bughunt of ${label} (at ${s.head.slice(0, 12)}) is ${s.disposition}${s.because.length ? `: ${s.because.join(', ')}` : ''}.`, `Fix those (\`${hunt} --fix\` repairs reproduced bugs), re-run the hunt, then merge; a manual_review result needs a person.`)
  }
  return null
}

// gh api calls that open or merge a PR, or write a branch, behind the gate's back.
const API_VALUE = ['-X', '--method', '-f', '--raw-field', '-F', '--field', '-H', '--header', '--input', '-q', '--jq', '-t', '--template', '--hostname', '-p', '--preview', '--cache']
const API_WRITE_PATH = /(^|\/)repos\/[^/]+\/[^/]+\/(pulls\/?$|pulls\/[0-9]+\/merge|merges|git\/refs|contents\/|branches\/[^/]+\/rename)/
const GRAPHQL_WRITES = /\b(mergePullRequest|enablePullRequestAutoMerge|createPullRequest|updateRef|updateRefs|createRef|createCommitOnBranch|mergeBranch)\b/
function ghApi(args) {
  const { flags, positional } = parseFlags(args, API_VALUE)
  // The endpoint as gh resolves it: no scheme or host, no leading /, no query.
  const path = String(positional[0] || '').replace(/^https?:\/\/[^/]+/, '').replace(/^\/+/, '').replace(/\?.*$/, '')
  const sendsFields = args.some(a => ['-f', '--raw-field', '-F', '--field', '--input'].includes(a) || /^--(raw-)?field=|^--input=/.test(a))
  const method = String(flag(flags, '-X', '--method') || (sendsFields ? 'POST' : 'GET')).toUpperCase()
  const no = deny('opening or merging a PR, or writing a branch, through `gh api` skips the review check.', 'Use `gh pr create` / `gh pr merge`, which the gate checks against /bughunt.')
  if (/(^|\/)pulls\/[0-9]+\/merge\b/.test(path)) return no
  if (GRAPHQL_WRITES.test(args.join(' '))) return no
  if (/(^|\/)graphql$/.test(path)) {
    if (flag(flags, '--input') !== undefined || args.some(a => /^query=@/.test(a))) return deny('a GraphQL query read from a file cannot be checked.', 'Pass the query inline, or use `gh pr` commands.')
    return null
  }
  if (method !== 'GET' && method !== 'HEAD' && API_WRITE_PATH.test(path)) return no
  return null
}

// Normalizes a push refspec's destination to a branch name; '*' for a pattern
// or a "matching" push (':' alone), which can reach any branch.
function pushDestination(spec, current) {
  const s = spec.replace(/^\+/, '')
  if (s === ':' ) return '*'
  let dst = s.includes(':') ? s.slice(s.indexOf(':') + 1) : s
  if (dst === '' && s.includes(':')) return null   // `:x` deletes x; handled as dst x below
  if (dst === 'HEAD' || dst === '@') dst = current
  dst = String(dst || '').replace(/^refs\/heads\//, '').replace(/^heads\//, '')
  return /[*?[]/.test(dst) ? '*' : dst
}

function gitPush(dir, sub) {
  const { flags, positional } = parseFlags(sub.slice(1), PUSH_VALUE)
  if (flag(flags, '--all', '--mirror', '--branches') !== undefined) return deny('`git push --all`/`--mirror` would update the default branch directly.', 'Push your branch and open a reviewed PR.')
  if (flag(flags, '--dry-run', '-n') !== undefined) return null
  if (flag(flags, '--tags') !== undefined && positional.length <= 1) return null   // tags only
  const remote = positional[0] || 'origin'
  if (unexpanded(remote) || positional.slice(1).some(unexpanded)) return deny('cannot tell where this push goes.', LITERAL)
  const defaults = defaultBranches(dir, remote)
  const current = git(dir, ['rev-parse', '--abbrev-ref', 'HEAD'])
  // A fact the gate cannot read denies: git refusing the repository (it runs without the user's config, so a
  // safe.directory entry is not read) leaves both the current branch and the default branch unknown.
  if (current === null) return deny('cannot read this repository, so it cannot tell where this push goes.', 'Push from a checkout git reads without your config, or push in your own terminal.')
  const specs = positional.slice(1)
  const dsts = specs.length ? specs.map(spec => pushDestination(spec, current)) : [current]
  if (dsts.includes('*')) return deny('a pattern or "matching" push can update the default branch directly.', 'Push one branch by name.')
  const hit = dsts.find(d => d && defaults.includes(d))
  if (hit) return deny(`this pushes straight to ${remote}/${hit}, the default branch, with no review.`, 'Push a branch, run /bughunt on it, and open a PR.')
  return null
}

// Applies `cd <dir>` so a later command is judged in the repo it runs in.
// A target the gate cannot know ($VAR, $(...), -) makes the directory unknown.
function cdTo(dir, args) {
  const t = args.find(a => !a.startsWith('-') || a === '-')
  if (t === undefined || t === '~') return homedir()
  if (t === '-' || unexpanded(t)) return null
  let p
  if (t.startsWith('~/')) p = resolve(homedir(), t.slice(2))
  else if (isAbsolute(t)) p = t
  else if (dir !== null) p = resolve(dir, t)
  else return null
  return existsSync(p) ? p : null
}

// The index in args of the n-th positional word (0-based), skipping flags
// and the values of valueFlags; -1 if there is none.
function positionalIndex(args, valueFlags, n) {
  let seen = 0
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]
    if (valueFlags.includes(a)) { i += 1; continue }
    if (a.startsWith('-') && a !== '-') continue
    if (seen === n) return i
    seen += 1
  }
  return -1
}

const GATED_TEXT = /\b(gh|hub)\b[\s\S]*\b(pr|api|pull-request|merge|alias)\b|\bpush\b/

// The deny reason for a Bash command line run in cwd, or null to allow.
export function gateDecision(command, cwd, { env = process.env, opened = null } = {}) {
  if (switchedOff(env)) return null
  const text = String(command || '')
  const ghBin = env.PANDASTACK_GATE_GH || 'gh'
  let dir = cwd && existsSync(cwd) ? cwd : null
  const exported = {}   // export VAR=value earlier in this command line
  for (const c of simpleCommands(text)) {
    const { word, args } = c
    if (c.tooDeep || c.stdinScript) {
      if (GATED_TEXT.test(text) || namesPlanApproval(text)) return deny(c.tooDeep ? 'a command nested too deeply to check.' : 'a script fed to a shell on its input cannot be checked.', 'Run the commands directly.')
      continue
    }
    if (word === 'cd' || word === 'pushd') { dir = cdTo(dir, args); continue }
    if (word === 'export' || word === 'declare' || word === 'typeset') {
      for (const a of args) { const eq = a.indexOf('='); if (eq > 0) exported[a.slice(0, eq)] = a.slice(eq + 1) }
      continue
    }
    const approval = planApprovalProblem(word, args)
    if (approval) return deny(...approval)
    const ghHost = c.env.GH_HOST ?? exported.GH_HOST ?? env.GH_HOST
    const ghRepo = c.env.GH_REPO ?? exported.GH_REPO ?? env.GH_REPO
    const unknownDir = deny('cannot tell which repo this command runs in (a `cd` or `-C` the gate cannot resolve).', `Run it from the repo's directory. ${LITERAL}`)
    let reason = null
    if (word === 'gh') {
      const g = positionalIndex(args, GH_GLOBAL_VALUE, 0)
      const v = positionalIndex(args, GH_GLOBAL_VALUE, 1)
      const group = g >= 0 ? args[g] : null
      const verb = v >= 0 ? args[v] : null
      // gh takes -R anywhere: every argument but the group and verb words.
      const own = args.filter((_, i) => i !== g && i !== v)
      if (group === 'pr' && (verb === 'create' || verb === 'new')) reason = dir ? prCreate(dir, own, ghRepo, ghHost, opened) : unknownDir
      else if (group === 'pr' && verb === 'merge') reason = dir ? prMerge(dir, own, ghBin, ghRepo, ghHost) : unknownDir
      else if (group === 'api') reason = ghApi(args.filter((_, i) => i !== g))
      else if (group === 'alias' && (verb === 'set' || verb === 'import')) {
        if (verb === 'import' || /\b(pr\s+(create|new|merge)|api)\b/.test(args.join(' '))) reason = deny('a gh alias for opening or merging PRs would skip the review check.', 'Use `gh pr create` / `gh pr merge` directly.')
      }
    } else if (word === 'hub') {
      const sub = args.find(a => !a.startsWith('-'))
      if (['pull-request', 'merge', 'api'].includes(sub)) reason = deny('`hub` opens or merges PRs without the review check.', 'Use `gh pr create` / `gh pr merge`.')
    } else if (word === 'git') {
      const { opts, sub } = gitSubcommand(args)
      if (sub[0] === 'push') {
        let d = dir
        for (let i = 0; i < opts.length; i += 1) if (opts[i] === '-C' && opts[i + 1] !== undefined) { d = cdTo(d, [opts[i + 1]]); i += 1 }
        reason = d ? gitPush(d, sub) : unknownDir
      }
    }
    if (reason) return reason
  }
  return null
}

const SELF = fileURLToPath(import.meta.url)
// The host skips a hook that runs past its 30 s and lets the command run, so a check that takes longer is refused first.
const LIMIT_MS = 25_000
// Text that can name a gated program once quotes and escapes are gone. Any other command is judged here at once.
const mayBeGated = command => /gh|hub|git/.test(command.replace(/["'\\\n]/g, ''))
const denied = reason => JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } })

// The hook's answer to one input, '' to allow.
function answer(raw) {
  let input
  try { input = JSON.parse(raw) } catch { return '' }
  if (!input || input.tool_name !== 'Bash' || !input.tool_input || typeof input.tool_input.command !== 'string') return ''
  let reason
  const opened = []
  try { reason = gateDecision(input.tool_input.command, input.cwd || process.cwd(), { opened }) } catch (e) { reason = deny(`could not check this command: ${e.message}.`) }
  if (reason) return denied(reason)
  writeIntent(input, opened, originIdentity) // the allow path only
  return ''
}

// The same answer from a process of its own, which can be stopped: a blocked read, here or in git, cannot be timed out from
// inside. A check that cannot start, does not finish or ends any other way than with an answer is a refusal, and never an
// exception: the host runs the command when the hook crashes.
export function decideWithin(raw, { limitMs = LIMIT_MS, script = SELF } = {}) {
  let r
  try { r = spawnSync(process.execPath, [script, '--check', String(process.pid)], { input: raw, encoding: 'utf8', timeout: limitMs, killSignal: 'SIGKILL', detached: true }) }
  catch (error) { r = { status: null, error } } // Node itself may forbid child processes
  if (r.pid) { try { process.kill(-r.pid, 'SIGKILL') } catch { /* it left nothing running */ } }
  if (r.status === 0 && !r.error) return r.stdout
  if (r.error?.code === 'ETIMEDOUT') return denied(deny(`the check of this command did not finish in ${limitMs / 1000} s.`, 'A person should look at the repository: a file in .git may be blocked.'))
  if (r.error && !r.pid) return denied(deny(`could not start the check of this command (${r.error.code ?? r.error.message}).`, 'Nothing is known to be wrong with the command; this machine or its Node settings did not allow a new process.'))
  return denied(deny(`could not check this command: the check ended without an answer (${r.error?.code ?? r.signal ?? `exit ${r.status}`}).`))
}

// The check runs in a process group of its own, which a host that cancels the hook does not reach. So the check watches for
// the hook's end and then stops its whole group, from a thread, because its own code may be stuck in a read or in git.
// Where no thread can be started, the check still answers; only a cancelled one is then not stopped.
function endWithHook(hook) {
  let thread
  try { thread = new Worker(`
    const hook = require('node:worker_threads').workerData, pause = new Int32Array(new SharedArrayBuffer(4))
    while (process.ppid === hook) Atomics.wait(pause, 0, 0, 200)
    process.kill(-process.pid, 'SIGKILL')
  `, { eval: true, execArgv: [], workerData: hook }) } catch { return }
  thread.on('error', () => { /* it could not start */ })
  thread.unref()
}

function main() {
  const raw = readFileSync(0, 'utf8')
  if (switchedOff(process.env)) return
  let input = null
  try { input = JSON.parse(raw) } catch { /* answer() allows what is not a command */ }
  // After the call: bind or retire its intent. Prints nothing, so it can never deny. Every other event is gated.
  if (input?.hook_event_name === 'PostToolUse' || input?.hook_event_name === 'PostToolUseFailure') {
    if (input.tool_name === 'Bash') afterCreate(input, process.env.PANDASTACK_GATE_GH || 'gh')
    return
  }
  const command = typeof input?.tool_input?.command === 'string' ? input.tool_input.command : '' // answer() allows what is not text
  const checking = process.argv[2] === '--check'
  if (checking) endWithHook(Number(process.argv[3]))
  process.stdout.write(checking || !mayBeGated(command) ? answer(raw) : decideWithin(raw))
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) main()
