// release-native-fixture.mjs - the shared fixture of the release CLI's merge-policy tests (release-native-policy and
// release-native-policy-merge). A real temp repo whose origin is github.com/o/r, and a fake gh on PATH that logs
// every call, with whether the merge marker existed at that moment.
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, realpathSync, chmodSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { gitEnv } from '../../hunt/skills/bughunt/git-env.mjs'

const CLI = fileURLToPath(new URL('../skills/release-pr/release-native.mjs', import.meta.url))
const ENV = { ...gitEnv(), GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' }
export const J = JSON.stringify
export const PR_URL = 'https://github.com/o/r/pull/7'
export const MERGE_SHA = 'c'.repeat(40)
export const MERGED_AT = '2026-12-25T22:00:00Z'
// What policy-merge reads by the PR's url: the last look before the merge, and the read-back after it.
export const LOOK = `pr view ${PR_URL} --json url`
export const READBACK = `pr view ${PR_URL} --json state`
// The last read before a merge (last-look.mjs): the PR and its base's tip in one GraphQL answer.
export const LAST = 'api --hostname github.com graphql -f query=query LastLook'
// It reads every PR fact a merge rule reads (last-look.mjs, S2a hunt r8 F1).
export const lastLook = ({ url = PR_URL, state = 'OPEN', head, base = 'dev', oid, isDraft = false, isCrossRepository = false, isMergeQueueEnabled = false, mergeStateStatus = 'CLEAN' }) =>
  JSON.stringify({ data: { repository: { pullRequest: { url, state, headRefOid: head, baseRefName: base, baseRef: { target: { oid } }, isDraft, isCrossRepository, isMergeQueueEnabled, mergeStateStatus } } } })
// The ready reading an approval is bound to: sha256 of the ready ledger's JSON.
export const readySha = ledger => createHash('sha256').update(J(ledger)).digest('hex')

// PR 7 (branch pr into dev; main, the default branch, is production) changes only docs/guide.md, so it is eligible
// when gh answers as `replies` says. The last `ready` stage reported this head and base, and one deploy target.
// After `pr merge`, gh reports the PR MERGED at the head as MERGE_SHA. method: the deploy configuration's merge_method.
export function fixture(work, { method = 'squash' } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'release-native-policy-')))
  const repo = join(root, 'repo'), bin = join(root, 'bin'), log = join(root, 'gh.log')
  mkdirSync(repo); mkdirSync(bin)
  const git = (...args) => { const r = spawnSync('git', args, { cwd: repo, env: ENV, encoding: 'utf8' }); assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`); return r.stdout.trim() }
  const commit = files => {
    for (const [p, text] of Object.entries(files)) { mkdirSync(dirname(join(repo, p)), { recursive: true }); writeFileSync(join(repo, p), text) }
    git('add', '-A'); git('commit', '-q', '-m', 'change'); return git('rev-parse', 'HEAD')
  }
  try {
    git('init', '-q', '-b', 'main')
    git('remote', 'add', 'origin', 'https://github.com/o/r.git')
    const base = commit({ 'CLAUDE.md': `# P\n\n## Deploy Configuration\nmerge_method: ${method}\n` })
    git('update-ref', 'refs/remotes/origin/dev', base)
    git('update-ref', 'refs/remotes/origin/main', base)
    git('switch', '-qc', 'pr')
    const head = commit({ 'docs/guide.md': 'g\n' })
    const stateDir = join(repo, '.git', 'harness-release', '7')
    const marker = join(stateDir, 'merge-attempt.json')
    mkdirSync(stateDir, { recursive: true })
    const targets = [{ name: 'web', evidence: 'deploy.yml', health: 'https://example.test/health' }]
    writeFileSync(join(stateDir, 'ledger.json'), J({ stage: 'ready', status: 'ready-to-merge', pr: 7, head, base: 'dev', targets }))
    const view = more => J({ number: 7, state: 'OPEN', isDraft: false, mergeStateStatus: 'CLEAN', headRefOid: head, baseRefName: 'dev', baseRefOid: base, url: PR_URL, isCrossRepository: false, ...more })
    const replies = {
      'pr view 7 --json number': view(),
      'pr view 7 --json headRefOid': J({ headRefOid: head }),
      [LOOK]: view(),
      [READBACK]: J({ state: 'MERGED', url: PR_URL, mergeCommit: { oid: MERGE_SHA }, mergedAt: MERGED_AT, headRefOid: head, baseRefName: 'dev' }),
      // The read-back by number, as before the url binding (so a test can show the old path).
      'pr view 7 --json state': J({ state: 'MERGED', mergeCommit: { oid: MERGE_SHA }, mergedAt: MERGED_AT, headRefOid: head, baseRefName: 'dev' }),
      'pr merge': '',
      'repo view': J({ defaultBranchRef: { name: 'main' } }),
      'api --hostname github.com repos/o/r/branches/dev --jq .commit.sha': `${base}\n`, // liveBaseTip: origin/dev and origin/main are base
      'api --hostname github.com repos/o/r/branches/main --jq .commit.sha': `${base}\n`,
      // A row where gh answers for another repository: its facts are read there (S2a hunt r2 F2), and the repo rule refuses it.
      'api --hostname github.com repos/o/fork/branches/dev --jq .commit.sha': `${base}\n`,
      [LAST]: lastLook({ head, oid: base }),
      'api --hostname github.com graphql': J({ data: { repository: { pullRequest: { isMergeQueueEnabled: false } } } }),
      api: J({ contexts: ['test'], checks: [] }),
      'pr checks': J([{ name: 'test', bucket: 'pass' }]),
    }
    // cli(verb, args, answers, env): runs the CLI with a fake gh that knows `answers` on top of the replies, with env
    // added to its environment. An answer is printed with exit 0; null fails; { out, err, status } is printed to stdout
    // and stderr and exits status.
    let cliCalls = 0
    const cli = (verb, args, answers = {}, env = {}) => {
      writeFileSync(join(bin, 'gh'), `#!/usr/bin/env node\nconst fs = require('node:fs')\nconst given = ${J({ ...replies, ...answers })}\n` +
        `const argv = process.argv.slice(2), line = argv.join(' ')\n` +
        `fs.appendFileSync(${J(log)}, JSON.stringify({ argv, marker: fs.existsSync(${J(marker)}) }) + '\\n')\n` +
        // FAKE_GH_FLIP {on, nth, answers}: once the nth call starting with `on` was answered, every later call is answered
        // from `answers` first (GitHub changing between two reads), counted per cli call.
        `const flip = process.env.FAKE_GH_FLIP ? JSON.parse(process.env.FAKE_GH_FLIP) : null, flipFile = ${J(`${log}.flip.${cliCalls + 1}`)}\n` +
        `const seen = fs.existsSync(flipFile) ? Number(fs.readFileSync(flipFile, 'utf8')) : 0\n` +
        `const all = flip !== null && seen >= flip.nth ? { ...given, ...flip.answers } : given\n` +
        `if (flip !== null && line.startsWith(flip.on)) fs.writeFileSync(flipFile, String(seen + 1))\n` +
        // FAKE_GH_WRITE {on, file, text, nth?}: a gh call starting with `on` (only the nth such call, when nth is given)
        // writes text to file first (something else changing state while gh runs).
        `const hook = process.env.FAKE_GH_WRITE ? JSON.parse(process.env.FAKE_GH_WRITE) : null, hookFile = ${J(`${log}.hook.${cliCalls + 1}`)}\n` +
        `if (hook && line.startsWith(hook.on)) { const n = (fs.existsSync(hookFile) ? Number(fs.readFileSync(hookFile, 'utf8')) : 0) + 1; fs.writeFileSync(hookFile, String(n)); if (hook.nth === undefined || n === hook.nth) fs.writeFileSync(hook.file, hook.text) }\n` +
        `const key = Object.keys(all).filter(k => line.startsWith(k)).sort((a, b) => b.length - a.length)[0]\nif (key === undefined || all[key] === null) { process.stderr.write('no answer for ' + line); process.exit(1) }\n` +
        // { seq: [...] }: the n-th call with this key gets the n-th answer (the last one after that), counted per cli call.
        `let a = typeof all[key] === 'string' ? { out: all[key] } : all[key]\n` +
        `if (Array.isArray(a.seq)) { const f = ${J(`${log}.${++cliCalls}`)} + '.' + Buffer.from(key).toString('hex'); const n = fs.existsSync(f) ? Number(fs.readFileSync(f, 'utf8')) : 0; fs.writeFileSync(f, String(n + 1)); a = a.seq[Math.min(n, a.seq.length - 1)]; a = typeof a === 'string' ? { out: a } : a }\n` +
        `process.stdout.write(a.out || ''); process.stderr.write(a.err || ''); process.exitCode = a.status || 0\n`)
      chmodSync(join(bin, 'gh'), 0o755)
      const file = join(root, 'args.json')
      writeFileSync(file, J({ repo, pr: 7, ...args }))
      const r = spawnSync(process.execPath, [CLI, verb, '--args-file', file], { encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, GH_REPO: '', ...env } })
      return { exit: r.status, stdout: r.stdout, error: r.stderr ? JSON.parse(r.stderr).error : null }
    }
    const read = name => (existsSync(join(stateDir, name)) ? JSON.parse(readFileSync(join(stateDir, name), 'utf8')) : null)
    const approval = () => read('approval.json')
    // Every gh call so far: { argv, marker }. merges() is the `gh pr merge` calls only.
    const calls = () => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : [])
    const merges = () => calls().filter(c => c.argv[0] === 'pr' && c.argv[1] === 'merge')
    const records = () => {
      const file = join(repo, '.git', 'pandastack', 'policy-merges.jsonl')
      return existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : []
    }
    // Another checkout, with another origin: what an inherited GIT_DIR (a hook's) would point at.
    const other = join(root, 'other')
    mkdirSync(other); spawnSync('git', ['init', '-q', other], { env: ENV }); spawnSync('git', ['-C', other, 'remote', 'add', 'origin', 'https://github.com/x/y.git'], { env: ENV })
    work({ root, other, repo, git, head, base, cli, approval, read, calls, merges, records, stateDir, marker, targets, view, last: more => lastLook({ head, oid: base, ...more }) })
  } finally { rmSync(root, { recursive: true, force: true }) }
}
