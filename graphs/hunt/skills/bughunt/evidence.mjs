#!/usr/bin/env node
// evidence.mjs - the only thing in /bughunt that runs code. It runs a
// reproduction test at the head and at the merge-base and decides, from real
// exit codes and a marker in the output, whether the finding is reproduced. No
// model's word goes into the result.
//   node evidence.mjs repro <state dir> F<n> [--timeout-ms <ms>]
//   node evidence.mjs recheck <state dir> [--timeout-ms <ms>]
//
// repro reads the reproducer's files under <state dir>/repro/F<n>/:
//   repro.json         {"test_file": "<repo-relative path of a new test file>"}
//   files/<test_file>  the test
// It never takes a command from anyone: the runner is chosen here from the
// test's language and the repo's own test setup, and called with an argument
// list, never as shell text. Each arm runs in a fresh export of its commit
// (a private index and checkout-index, so the repo itself is never touched,
// and no export attribute applies), with only an allowlist
// of the environment, a timeout, no network and its own PID namespace (see
// isolation()). It can write only in its own folders and a private temporary
// folder, or its record says that it could write anywhere (see limitFiles()).
// It writes <state dir>/evidence/F<n>.json and prints lines ending with
//   EVIDENCE: REPRODUCED|PREEXISTING|NOT_REPRODUCED|ERROR F<n>
// recheck re-runs every reproduction and committed fix the ledger relies on and
// corrects the ledger to what the runs show (findings.mjs reconcile). It ends
// with RECHECK: PASS (nothing changed) or RECHECK: CORRECTED <n>.
//
// The repair commands work on the fix worktree, always <state dir>/fix (made by
// /bughunt or the /build-app driver, never by an agent):
//   node evidence.mjs fix <state dir> F<n>          FIX: PASS|FAIL|BLOCKED|ERROR F<n>
//   node evidence.mjs adversarial <state dir> F<n>  ADVERSARIAL: PASS|FAIL|ERROR F<n>
//   node evidence.mjs commit <state dir> F<n>       COMMIT: DONE|FAIL F<n> [<commit>]
//   node evidence.mjs revert <state dir> F<n>       REVERT: DONE|FAIL F<n>
// fix proves a repair three ways: the reproduction passes with it, fails again
// without it (the worktree's last commit), and the repo's own suite passes. It
// stages the repair as a git tree in a private index; the arms run on that tree,
// and commit commits that same tree (no hooks), so what is checked is what is
// committed. Every git call in the fix worktree runs without hooks or
// fsmonitor, in the sandbox environment.
// Exit 0 when it ran, 1 on an error it could not run past, 2 on usage.
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, rmSync, lstatSync, statSync, symlinkSync, realpathSync, openSync, closeSync, readdirSync, mkdtempSync, chmodSync, readlinkSync, fstatSync, copyFileSync, readSync, writeSync } from 'node:fs'
import { join, dirname, extname, normalize, relative, basename, resolve, isAbsolute, delimiter, sep } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { invocation, reference, verifyManifest, noSymlinks, STEP_LIMIT } from '../../../../core/skills/verify/retention.mjs'
import { git as rawGit } from '../../../build/skills/build-app/driver/proc.mjs'
import { packageDirs } from '../../../../core/skills/verify/packages.mjs'
import { TEST_FILE } from '../../../build/skills/build-app/driver/checks.mjs'
import { addFilesNotLimited, quoted, readLedger, readRegularFile, writeLedger, reconcile, reconcileFix } from '../../../../core/skills/findings/findings.mjs'
import { CHECK_FILES, PRIVATE_FILES, pnpmStore, privateFilesArgs, temporaryFolder } from './private-files.mjs'
import { restoreEndpointTests } from './endpoint-tests.mjs'
import { listed, redTests } from './red-tests.mjs'
import { shellWords } from '../../../autobuild/tool/lib/shell-words.mjs'

export const VERDICTS = ['REPRODUCED', 'PREEXISTING', 'NOT_REPRODUCED', 'ERROR']
const DEFAULT_TIMEOUT_MS = 120_000
const MAX_TEST_BYTES = 200_000
const TAIL_LINES = 40
const ID = /^F[1-9][0-9]*$/
// Every git call here runs without hooks or fsmonitor. Both are config the
// user's repo may set with a relative path, and that path resolves inside the
// checkout git runs in: the PR's own code. Measured 2026-11-06: `git status` in
// a worktree of the PR ran a committed fsmonitor script; with these flags it
// did not.
const SAFE_GIT = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false']
const git = (dir, args, opts) => rawGit(dir, [...SAFE_GIT, ...args], opts)
const MAX_FIX_FILES = 8                 // source files one repair may change
const MAX_ADVERSARIAL = 5
const SUITE_TIMEOUT_MS = 15 * 60_000
const HERE = dirname(realpathSync(fileURLToPath(import.meta.url)))
const VERIFY_SH = join(HERE, '..', '..', '..', '..', 'core', 'skills', 'verify', 'verify.sh')

// Only an allowlist of the environment reaches the code under test: what a
// toolchain needs to find itself. Never a credential, a database URL, a
// webhook, or how this machine signs in to Claude.
const ENV_ALLOW = /^(PATH|HOME|LANG|LANGUAGE|LC_[A-Z_]+|TERM|TMPDIR|TMP|TEMP|USER|LOGNAME|SHELL|TZ|NODE_ENV|NODE_PATH|GOPATH|GOROOT|GOCACHE|GOMODCACHE|GOFLAGS|GOTOOLCHAIN|PYTHONPATH|PYTHONHOME|VIRTUAL_ENV|CONDA_PREFIX|JAVA_HOME|CARGO_HOME|RUSTUP_HOME)$/
const SECRET = /(TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|API_?KEY|PRIVATE_?KEY|ACCESS_?KEY|SESSION)/i
// A sandboxed run starts its tools by bare name (unshare, sh, ip, setpriv, timeout) from a
// directory that holds code under test. A relative or empty PATH entry resolves against that
// directory, so only absolute entries pass. An empty PATH also means the working directory, so
// it becomes the system default instead.
const SYSTEM_PATH = ['/usr/bin', '/bin'].join(delimiter)
const absolutePathEntries = path => path.split(delimiter).filter(entry => isAbsolute(entry)).join(delimiter) || SYSTEM_PATH
export function sandboxEnv(base = process.env) {
  const env = {}
  for (const [key, value] of Object.entries(base)) if (ENV_ALLOW.test(key) && !SECRET.test(key)) env[key] = value
  if (typeof env.PATH === 'string') env.PATH = absolutePathEntries(env.PATH)
  return Object.assign(env, { CI: 'true', NO_COLOR: '1' })
}
// A limited run gets no hard links from pnpm's store, and pnpm would use a new, empty one: it is told to keep the user's.
const limitEnv = files => files.args ? { ...files.env, ...(files.store ? { pnpm_config_store_dir: files.store } : {}) } : {}
const NO_INSTALL = { pnpm_config_verify_deps_before_run: 'false' }
// For a run of one test, which gets the repo's .pnpm. pnpm may install before it runs a script, which would write into
// those packages through the links.
const packagesEnv = files => ({ ...sandboxEnv(), ...limitEnv(files), ...NO_INSTALL })
// For a suite, whose own install stays in its export. pnpm 10 and 11 cannot install without writing in the store, so where
// the run cannot do that pnpm starts no install by itself.
const suiteEnv = files => ({ ...sandboxEnv(), ...limitEnv(files), ...(files.args && !files.storeView ? NO_INSTALL : {}) })

// What this machine can isolate, probed once. Measured on WSL2 (2026-11-06):
// - unshare -rnpf --kill-child gives a fresh PID namespace, so every process a
//   test starts, detached ones included, dies with the run;
// - inside it, `ip link set lo up` brings loopback back, so a test can start a
//   local server while the outside network stays unreachable;
// - GNU timeout -s KILL ends the whole group at the limit.
// Without the namespace, killing only the runner left a node --test child
// spinning forever, and a detached grandchild survived the run.
let probed = null
const TIMED = 'timeout -s KILL'
// The first process of a namespace inherits every process whose parent ended, and has to collect it when it ends: else
// the run sees it for ever. timeout does not, a shell that waits does. A shell starts a command in the background with
// SIGINT and SIGQUIT ignored; timeout undoes that for what it starts.
const COLLECTS = `sh -c '${TIMED} "$@" & wait $!' sh "$@"`
// `files`: the `args` of limitFiles, or null for a run that can write wherever the user can. A limited run also gets its
// own System V queues and shared memory (-i), and no hold on the user's terminal (setsid).
const namespaceArgv = (argv, seconds, files = null) => ['unshare', files ? '-cnpfi' : '-cnpf', '--keep-caps', '--kill-child', '--mount-proc', 'sh', '-c',
  (files ? PRIVATE_FILES : '') + 'ip link set lo up || exit 125; exec ' + (files ? 'setsid ' : '') + 'setpriv --inh-caps=-all --ambient-caps=-all --bounding-set=-all ' + (files ? COLLECTS : TIMED + ' "$@"'),
  'sh', ...(files ?? []), String(seconds), ...argv]
export function isolation() {
  if (probed) return probed
  let supported = false
  if (process.platform === 'linux' && process.getuid?.() > 0) {
    const check = String.raw`const fs=require('fs'),cp=require('child_process');const a=process.argv.slice(1);let ok=process.getuid()===+a[0]&&process.getgid()===+a[1];const caps=fs.readFileSync('/proc/self/status','utf8').split('\n').filter(x=>/^Cap(Inh|Prm|Eff|Bnd|Amb):/.test(x));ok&&=caps.length===5&&caps.every(x=>/:\s*0+$/.test(x));for(const [i,n] of ['pid','net','user'].entries())ok&&=fs.readlinkSync('/proc/self/ns/'+n)!==a[i+2];const r=cp.spawnSync('ip',['-j','link','show'],{encoding:'utf8'});const links=r.status===0?JSON.parse(r.stdout):[];ok&&=links.length===1&&links[0].ifname==='lo'&&links[0].flags.includes('UP');process.exit(ok?0:1)`
    const argv = namespaceArgv([process.execPath, '-e', check, String(process.getuid()), String(process.getgid()), ...['pid','net','user'].map(n=>readlinkSync('/proc/self/ns/'+n))], 5)
    supported = spawnSync(argv[0], argv.slice(1), {stdio:'ignore', timeout:8000, killSignal:'SIGKILL', env:sandboxEnv()}).status === 0
  }
  probed = {pidns:supported,network:supported,loopback:supported,timeout:supported}
  return probed
}
// The mounts that let a run write only in its `own` folders and a private temporary folder: { args }, or { problem } when
// this machine cannot make them. They are tried once with a program that looks at the result, so a run is never thought
// to be limited when it is not. `repo` is what the run reads its packages from. With `args` come `store`, pnpm's store or
// null, `storeView`: whether the run can write in its view of it, `env`, for the environment of the run, and `root`:
// 'own' when the run gets a "/" of its own, else 'machine' and in `rootProblem` why not. `roots`: what to try, in order.
export function limitFiles(own, repo, roots = ['own', 'machine']) {
  if (!isolation().pidns) return { args: null, problem: 'this machine has no user namespaces' }
  const problems = []
  for (const root of roots) {
    const files = tryFiles(own, repo, root === 'own')
    if (files.args) return { ...files, root, ...(problems.length ? { rootProblem: problems[0] } : {}) }
    problems.push(files.problem)
  }
  return { args: null, problem: problems.at(-1) }
}
function tryFiles(own, repo, ownRoot) {
  let files
  try { files = privateFilesArgs(own, repo, ownRoot) } catch (error) { return { args: null, problem: error.message } }
  if (!files) return { args: null, problem: 'no shared folder is free for the bookkeeping' }
  const store = pnpmStore() // native: a path that isFolder accepts never makes it throw
  const asked = store === null ? [] : [realpathSync.native(store)]
  const argv = namespaceArgv([process.execPath, '-e', CHECK_FILES, JSON.stringify({ repo, open: files.open, views: files.views, root: files.root, asked })], 10, files.args)
  const tried = spawnSync(argv[0], argv.slice(1), { cwd: own[0], encoding: 'utf8', timeout: 15_000, killSignal: 'SIGKILL', env: { ...sandboxEnv(), ...files.env } })
  let writable = null
  try { writable = tried.status === 0 ? JSON.parse(tried.stdout) : null } catch { /* a trial without an answer shows nothing */ }
  if (Array.isArray(writable)) return { args: files.args, env: files.env, store, storeView: store !== null && writable.includes(asked[0]) }
  const said = String(tried.stderr || '').trim().split('\n'), problem = said.pop()
  // With 125 a step of private-files.sh failed, and before its own line is what the system said about it: mount uses up to two.
  const system = tried.status === 125 && said.length ? `: ${said.slice(-2).map(line => line.trim()).join(' ')}` : ''
  return { args: null, problem: problem ? problem + system : tried.error?.message || `the trial ended with exit ${tried.status}` }
}
export function wrapIsolation(argv, timeoutMs, files = null) {
  if (!Array.isArray(argv) || !argv.length || argv.some(a=>typeof a!=='string'||a.includes('\0')) || !Number.isInteger(timeoutMs) || timeoutMs<=0) throw new Error('Invalid isolated invocation')
  if (!isolation().pidns) throw Object.assign(new Error('Required non-root execution isolation is unavailable'),{code:'ISOLATION_UNAVAILABLE'})
  return namespaceArgv(argv, Math.max(1,Math.ceil(timeoutMs/1000)), files)
}
function wrap(argv, seconds, files) { return wrapIsolation(argv, seconds*1000, files) }

export const markerFor = id => `BUGHUNT-${id}`

// Problems with the reproducer's declared test path, as plain strings. No
// component may start with "-", so the path can never be read as a flag.
export function testFileProblems(testFile) {
  if (typeof testFile !== 'string' || !testFile.trim()) return ['repro.json has no test_file']
  const p = []
  if (testFile.startsWith('/') || testFile.includes('\\') || testFile.includes('\0') || normalize(testFile) !== testFile || testFile.split('/').includes('..')) p.push(`test_file must be a plain repo-relative path, got ${quoted(testFile)}`)
  if (testFile.split('/').some(part => part.startsWith('-'))) p.push(`no part of test_file may start with "-", got ${quoted(testFile)}`)
  // The name goes into reports and into other agents' prompts, so it is one plain line there.
  if (/[\p{C}\p{Zl}\p{Zp}`]/u.test(testFile)) p.push(`test_file may hold no control character and no backtick, got ${quoted(testFile)}`)
  if (!TEST_FILE.test(testFile)) p.push(`test_file must be a test file by this repo's naming (tests/, __tests__/, *.test.*, *_test.go, test_*.py), got ${quoted(testFile)}`)
  return p
}

// A path in a reason or a commit message: as it is when it is plain, else quoted. A page can make a link of one that starts with www.
const named = path => /^(?!www\.)[\w./-]+$/i.test(path) ? path : quoted(path)

// The test that repro.json in a finding's folder names: {testFile}, or {problem} when no check would run it. The step that wrote it
// may have left a pipe there, which a plain read would wait for.
export function declaredTest(dir, read = name => readRegularFile(join(dir, name))) {
  let spec
  try { spec = JSON.parse(read('repro.json')) } catch (e) { return { problem: `no readable repro.json: ${quoted(e.message)}` } }
  const testFile = spec && spec.test_file, problems = testFileProblems(testFile)
  return problems.length ? { problem: problems.join('; ') } : { testFile }
}

// A file in the folder a named endpoint worked in, which can hold anything: a link to a file of the user, a pipe, a file without end.
function readInside(dir, name, mostBytes) {
  if (realpathSync(join(dir, name)) !== join(realpathSync(dir), name)) throw new Error('there is a link on the way to it')
  return readRegularFile(join(dir, name), mostBytes)
}

// The same for a test that a named endpoint wrote: {testFile, text}, or {problem}. Nothing vouches for the name it chose, so a runner must
// know the kind of file, and what the name adds to the folders the commit has must be plain. A folder that is there keeps its name, such as
// packages/@scope. The host writes down what this returns (keepEndpointTest), and nothing else from that folder is used.
export function acceptEndpointTest(dir, repo, head) {
  const { testFile, problem } = declaredTest(dir, name => readInside(dir, name, MAX_TEST_BYTES))
  if (problem) return { problem }
  if (!hasRunner(testFile)) return { problem: `no runner knows the kind of file ${quoted(testFile)}` }
  const parts = testFile.split('/')
  // With the slash at the end only a folder is there. Without it Git can read the last part as the id of another object (x-g<id>).
  const isFolder = count => git(repo, ['cat-file', '-e', `${head}:${parts.slice(0, count).join('/')}/`]).ok
  let there = 0
  while (there < parts.length && isFolder(there + 1)) there += 1
  if (!parts.slice(there).every(part => /^[\w.-]+$/.test(part))) return { problem: `${ADDED_NAME} may be in what test_file adds to the repository, got ${quoted(testFile)}` }
  try { return { testFile, text: readInside(dir, join('files', testFile), MAX_TEST_BYTES) } } catch (e) { return { problem: `the test ${quoted(testFile)} cannot be read: ${quoted(e.message)}` } }
}

// Whether a tool is installed, asked where no code under review can answer: from
// an empty temp directory, in Python's isolated mode (-I: no current directory
// or user site on the path), with the sandbox environment and a short limit. A
// probe run inside the export once imported a pytest.py the PR committed, with
// the full environment and no sandbox (found in review, 2026-11-06).
function toolInstalled(cmd, args) {
  return spawnSync(cmd, args, { stdio: 'ignore', cwd: tmpdir(), env: sandboxEnv(), timeout: 20_000, killSignal: 'SIGKILL' }).status === 0
}

// The package a JavaScript test belongs to: the nearest directory above it
// with a package.json ('.' for the root). A monorepo has several.
export function packageDirOf(testFile, dir) {
  let d = dirname(testFile)
  while (d !== '.' && !existsSync(join(dir, d, 'package.json'))) d = dirname(d)
  return d
}

const ADDED_NAME = 'only letters, digits, "_", "." and "-"'
const JS_FILE = /^\.(m|c)?(j|t)s$/
const hasRunner = testFile => JS_FILE.test(extname(testFile)) || extname(testFile) === '.py' || testFile.endsWith('_test.go')

// The command for one test file, chosen from its language and the exported
// tree's own setup. Returns {argv, cwd} or {error}.
export function runnerFor(testFile, dir) {
  const ext = extname(testFile)
  if (JS_FILE.test(ext)) {
    const pkgDir = packageDirOf(testFile, dir)
    const root = pkgDir === '.' ? dir : join(dir, pkgDir)
    const rel = pkgDir === '.' ? testFile : testFile.slice(pkgDir.length + 1)
    let pkg = {}
    try { pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) } catch { /* no package.json: plain node */ }
    const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) }
    const bin = name => [join(root, 'node_modules', '.bin', name), join(dir, 'node_modules', '.bin', name)].find(b => existsSync(b))
    if (deps.vitest) return bin('vitest') ? { argv: [bin('vitest'), 'run', rel], cwd: root } : { error: 'the package uses vitest but node_modules/.bin/vitest is not installed' }
    if (deps.jest) return bin('jest') ? { argv: [bin('jest'), '--runTestsByPath', rel], cwd: root } : { error: 'the package uses jest but node_modules/.bin/jest is not installed' }
    return { argv: [process.execPath, '--test', rel], cwd: root }
  }
  if (ext === '.py') {
    if (!toolInstalled('python3', ['-I', '-c', 'import pytest'])) return { error: 'pytest is not installed for python3' }
    return { argv: ['python3', '-m', 'pytest', '-q', '-p', 'no:cacheprovider', testFile], cwd: dir }
  }
  if (testFile.endsWith('_test.go')) {
    if (!toolInstalled('go', ['version'])) return { error: 'go is not installed' }
    return { argv: ['go', 'test', `./${dirname(testFile)}`], cwd: dir }
  }
  return { error: `no runner for ${ext ? named(ext) : 'files without an extension'}` }
}

// A fresh copy of the commit or tree `sha` in `dir`, every file exactly as git
// stores it: read into a private index and checked out with checkout-index.
// Not git archive, which honors the tree's own export-ignore and export-subst,
// so a .gitattributes in a repair once hid a broken test from the check while
// the commit kept it (found in review). The repo itself is never touched, so
// any number of these can run at once.
function exportTree(repo, sha, dir) {
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  const index = { GIT_INDEX_FILE: join(dir, '..', `.index-${process.pid}-${relative(join(dir, '..'), dir).replace(/[^A-Za-z0-9]/g, '_')}`) }
  try {
    const read = spawnSync('git', ['-C', repo, ...SAFE_GIT, 'read-tree', sha], { encoding: 'utf8', env: { ...process.env, ...index } })
    if (read.status !== 0) return `reading ${sha} failed: ${String(read.stderr).trim()}`
    const out = spawnSync('git', ['-C', repo, ...SAFE_GIT, 'checkout-index', '-a', '-f', `--prefix=${dir}/`], { encoding: 'utf8', env: { ...process.env, ...index }, maxBuffer: 64 * 1024 * 1024 })
    if (out.status !== 0) return `checking out ${sha} failed: ${String(out.stderr).trim()}`
    return null
  } finally {
    rmSync(index.GIT_INDEX_FILE, { force: true })
  }
}

// A private, empty directory under the system temp dir, never inside a .git
// directory. Code under test treats a path under .git as off limits: Vite's
// default server.fs.deny has "**/.git/**", so a jsdom or happy-dom vitest run
// from an export under <repo>/.git/bughunt/ cannot load its own setup or test
// files ("Cannot find module '/src/...'"); node-environment runs are not checked.
function privateTempDir(prefix, what, repo) {
  const parent = realpathSync(temporaryFolder(repo))
  for(let current=parent;;current=dirname(current)){
    if(basename(current)==='.git')throw new Error(`${what} temporary location is inside Git metadata`)
    if(current===dirname(current))break
  }
  const directory=mkdtempSync(join(parent,prefix));chmodSync(directory,0o700)
  return directory
}

function objectDirectory(repo,env) {
  const objects=git(repo,['rev-parse','--path-format=absolute','--git-path','objects'],{env,timeoutMs:30000});if(!objects.ok)throw new Error('Suite source object directory is unavailable')
  return objects.stdout.replace(/\n$/, '')
}
// Git parses this as a path list. C-quote one element so literal colons,
// quotes and backslashes cannot change its meaning; controls use octal.
const quotedPath=path=>'"'+path.replace(/["\\\x00-\x1f\x7f]/g, c=>'\\'+c.charCodeAt(0).toString(8).padStart(3,'0'))+'"'

export function createSuiteExport({repo,tree}) {
  if(typeof repo!=='string'||typeof tree!=='string'||! /^[0-9a-f]{40,64}$/.test(tree))throw new Error('Invalid suite export source')
  const directory=privateTempDir('bughunt-suite-','Suite',repo)
  const env={...sandboxEnv(),GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_NOSYSTEM:'1',GIT_AUTHOR_NAME:'bughunt export',GIT_AUTHOR_EMAIL:'export@localhost',GIT_COMMITTER_NAME:'bughunt export',GIT_COMMITTER_EMAIL:'export@localhost'}
  const call=(args,extra={})=>{
    const r=spawnSync('git',['-C',directory,...SAFE_GIT,'-c','commit.gpgsign=false','-c','core.autocrlf=false',...args],{env,encoding:'utf8',timeout:30000,maxBuffer:128*1024*1024,...extra})
    if(r.status!==0)throw new Error('Suite Git export failed');return r.stdout
  }
  let cleaned=false;const cleanup=()=>{if(!cleaned){rmSync(directory,{recursive:true,force:true});cleaned=true}}
  try{
    // Query storage format: a 40-character source identifier can also be a
    // SHA256 abbreviation. Identifier length cannot select the destination.
    const formatResult=git(repo,['rev-parse','--show-object-format'],{env,timeoutMs:30000})
    const format=formatResult.stdout.replace(/\n$/, '')
    if(!formatResult.ok||!['sha1','sha256'].includes(format))throw new Error('Suite source object format is unavailable')
    call(['init','-q','--template=',`--object-format=${format}`])
    env.GIT_ALTERNATE_OBJECT_DIRECTORIES=quotedPath(objectDirectory(repo,env))
    call(['read-tree',tree])
    const entries=call(['ls-files','--stage','-z']).split('\0').filter(Boolean).map(e=>{const m=/^(\d+) ([0-9a-f]+) 0\t([\s\S]+)$/.exec(e);if(!m||m[3].split('/').some(p=>!p||p==='.'||p==='..'||p.toLowerCase()==='.git')||!['100644','100755','120000'].includes(m[1]))throw new Error('Unsupported suite tree entry');return {mode:m[1],sha:m[2],path:m[3]}})
    // Restore literal object bytes, bypassing checkout conversions/attributes.
    // The small-object path is bounded independently of tree size. Larger
    // regular blobs go directly from Git to their owned destination fd; neither
    // their contents nor the aggregate tree occupy a subprocess stdout buffer.
    const maxBufferedBlob=1024*1024
    for(const entry of entries){
      const input=Buffer.from(entry.sha+'\n')
      const info=call(['cat-file','--batch-check'],{input})
      const match=/^([0-9a-f]+) blob (0|[1-9][0-9]*)\n$/.exec(info)
      if(!match||match[0]!==info||match[1]!==entry.sha)throw new Error('Invalid exported blob')
      const size=Number(match[2])
      if(!Number.isSafeInteger(size))throw new Error('Invalid exported blob size')
      const path=join(directory,entry.path)
      mkdirSync(dirname(path),{recursive:true})
      if(size<=maxBufferedBlob){
        const bytes=call(['cat-file','--batch'],{encoding:null,input})
        const header=Buffer.from(`${entry.sha} blob ${size}\n`)
        if(!Buffer.isBuffer(bytes)||bytes.length!==header.length+size+1||!bytes.subarray(0,header.length).equals(header)||bytes.at(-1)!==10)throw new Error('Incomplete exported blob')
        const data=bytes.subarray(header.length,header.length+size)
        if(entry.mode==='120000')symlinkSync(data,path)
        else{writeFileSync(path,data,{flag:'wx',mode:0o600});chmodSync(path,entry.mode==='100755'?0o755:0o644)}
      }else{
        // Symlink targets must fit the bounded metadata path; no unbounded
        // allocation just because an object declares itself a link target.
        if(entry.mode==='120000')throw new Error('Unsupported suite symlink size')
        const fd=openSync(path,'wx',0o600)
        try{
          call(['cat-file','blob',entry.sha],{encoding:null,stdio:['ignore',fd,'pipe']})
          if(fstatSync(fd).size!==size)throw new Error('Incomplete exported blob')
        }finally{closeSync(fd)}
        chmodSync(path,entry.mode==='100755'?0o755:0o644)
      }
    }
    const snapshotTree=call(['rev-parse',tree+'^{tree}']).trim();const commit=call(['commit-tree',snapshotTree,'-m','Private source-only suite snapshot']).trim();call(['update-ref','HEAD',commit])
    // Objects are copied into this source-only repository; no persistent alternate or source ref.
    call(['repack','-a','-d']);delete env.GIT_ALTERNATE_OBJECT_DIRECTORIES
    return {directory,cleanup}
  }catch(e){cleanup();throw e}
}

// Shared fixed parents only; invocation() still owns private allocation and
// ownership validation. Sequential reuse does not imply a hostile race guarantee.
export function prepareCaptureDirectories(stateDir) {
  if (typeof stateDir !== 'string' || !isAbsolute(stateDir) || stateDir.includes('\0')) throw new Error('Invalid capture state directory')
  const directory = path => {
    noSymlinks(path)
    if (!lstatSync(path).isDirectory()) throw new Error('Capture path must be a directory')
  }
  directory(stateDir)
  const evidence = join(stateDir, 'evidence'), root = join(evidence, 'logs')
  for (const path of [evidence, root]) {
    try { mkdirSync(path, { mode: 0o700 }) }
    catch (error) { if (error.code !== 'EEXIST') throw error }
    directory(path)
  }
  // Preserve the evidence parent's mode; only the validated logs root hardens.
  chmodSync(root, 0o700)
  return { stateDir, evidence, root }
}

function armCapture(workDir,name){
  const {stateDir,root}=prepareCaptureDirectories(dirname(dirname(workDir)))
  const dir=invocation(root),path=join(dir,name+'.out');return {stateDir,dir,path}
}
// Runs a command of the sandbox whose relay writes the output of the run. What the sandbox itself says goes to a file of its
// own: a shell in it can warn at each start, and the receipt counts only what the relay wrote. Without a receipt the run did
// not start or was cut, and the sandbox can say why.
function spawnCaptured(capture, argv, options) {
  const out = openSync(capture.path, 'wx', 0o600)
  try {
    const err = openSync(join(capture.dir, 'sandbox.err'), 'wx+', 0o600)
    try {
      const result = spawnSync(argv[0], argv.slice(1), { ...options, stdio: ['ignore', out, err], killSignal: 'SIGKILL' })
      if (!existsSync(join(capture.dir, 'capture.json'))) writeSync(out, endOf(err))
      return result
    } finally { closeSync(err) }
  } finally { closeSync(out) }
}
// The last 64 KB of an open file. The run can write in the folder of these files, so the name can lead to any file of the user
// by now: only what was opened before the run is read.
function endOf(fd) {
  const { size } = fstatSync(fd), text = Buffer.alloc(Math.min(size, 65536))
  return text.subarray(0, readSync(fd, text, 0, text.length, size - text.length))
}

function captureResult(capture,result){
  const path=join(capture.dir,'capture.json');if(!existsSync(path))return {complete:false,error:result.status===124||result.status===137||result.signal==='SIGKILL'||result.error?.code==='ETIMEDOUT'?null:'Evidence capture receipt is unavailable'}
  try{noSymlinks(path);if(lstatSync(path).size>1024)throw new Error('Capture receipt too large');const receipt=JSON.parse(readFileSync(path,'utf8'));if(receipt.schemaVersion!==1||typeof receipt.complete!=='boolean'||!Number.isInteger(receipt.exitCode)||receipt.exitCode!==result.status||receipt.bytes!==lstatSync(capture.path).size)throw new Error('Invalid capture receipt');return {complete:receipt.complete,error:receipt.complete?null:'Evidence capture did not complete'};}catch{return {complete:false,error:'Evidence capture receipt is invalid'}}
}
const CAPTURE_JS=join(dirname(VERIFY_SH),'retention.mjs')

// Installed dependencies are not in git: link the repo's own packages into the
// export. The folder that holds the links is private to the run, so a tool that
// keeps a cache in node_modules (.vite, .vitest-cache, .vite-temp) does not
// write into the user's installed dependencies. A hidden folder is there only when
// it holds packages: the scripts of .bin can start one in .pnpm by its path. Those
// folders are private too, because an install in the run changes what they list.
// Files, such as .modules.yaml and .pnpm/lock.yaml, are the package manager's own
// records or start scripts, so the run gets copies.
const PACKAGE_FOLDERS = new Set(['.bin', '.pnpm', '.store', '.bun', '.prisma'])
function linkPackages(entries, from, to) {
  mkdirSync(to)
  for (const entry of entries) {
    const source = join(from, entry.name), target = join(to, entry.name), listsPackages = PACKAGE_FOLDERS.has(entry.name) || entry.name === 'node_modules'
    if (listsPackages && entry.isDirectory()) linkPackages(readdirSync(source, { withFileTypes: true }), source, target)
    else if (entry.isFile()) copyFileSync(source, target)
    else if (listsPackages || !entry.name.startsWith('.')) symlinkSync(source, target)
  }
}
// The checkouts of this repo, the deepest first.
function checkoutsOf(repo) {
  const listed = git(repo, ['worktree', 'list', '--porcelain']).stdout.split('\n').filter(line => line.startsWith('worktree ')).map(line => line.slice(9))
  return [...new Set([repo, ...listed].filter(root => existsSync(join(root, '.git'))).map(root => realpathSync(root)))].sort((a, b) => b.length - a.length)
}
// Whether Git tracks a link at this place in one of the checkouts. The place is asked as it is written: Git knows it in its
// index, also where a link of the user now stands for one of the folders above it.
function isCommittedLink(checkouts, place) {
  const root = checkouts.find(checkout => place.startsWith(checkout + sep))
  if (!root) return false
  // Git runs at the root and is told where its folder is. In a folder further down it would look for one, and a commit
  // can hold a folder that Git takes for a repo, with settings that run commands. No commit can hold a .git.
  // icase: a file system can take Node_Modules for node_modules.
  const path = relative(root, place)
  const tracked = git(root, [`--git-dir=${join(root, '.git')}`, `--work-tree=${root}`, 'ls-files', '-z', '--recurse-submodules', '--', `:(icase,literal)${path}`])
  // Where the user put a link in place of a tracked folder, Git lists the files below it, and no link.
  return !tracked.ok || tracked.stdout.split('\0').some(file => file && file.split('/').length === path.split(sep).length)
}
// Whether the way to a path goes through a link that Git tracks in a checkout of this repo: such a link came with a
// commit, and could lead to any folder of the user. It follows the path as the kernel does. Any other link is the user's
// own, such as a node_modules that leads to the one of another checkout, or a folder that was moved to another disk. What
// lies below such a link has more than one place, and Git is asked about each of them. The path must exist.
export function throughCommittedLink(repo, path) {
  let checkouts
  // `at`: the real folder, and every place under which the way came to it. Null once a committed link was met.
  const follow = (at, names) => {
    for (const name of names) {
      if (name === '' || name === '.') continue
      if (name === '..') {
        const real = dirname(at.real)
        at = { real, places: [...new Set([real, ...at.places.map(place => dirname(place)).filter(place => realpathSync(place) === real)])] }
        continue
      }
      const real = join(at.real, name), places = at.places.map(place => join(place, name))
      if (!lstatSync(real).isSymbolicLink()) { at = { real, places }; continue }
      checkouts ??= checkoutsOf(repo)
      if (places.some(place => isCommittedLink(checkouts, place))) return null
      const target = readlinkSync(real), end = follow(isAbsolute(target) ? TOP : at, target.split(sep))
      if (!end) return null
      at = { real: end.real, places: [...new Set([...end.places, ...places])] }
    }
    return at
  }
  return follow(TOP, path.split(sep)) === null
}
const TOP = { real: sep, places: [sep] }
// What a node_modules path of the repo holds, or null when there is no folder that can be read. A commit does not choose
// it: what a tracked link leads to is not the repo's packages, and can be so large that the run never starts.
function installedEntries(repo, path) {
  try {
    if (!statSync(path).isDirectory() || throughCommittedLink(repo, path)) return null
    return readdirSync(path, { withFileTypes: true })
  }
  catch (error) {
    if (['ENOENT', 'ENOTDIR', 'ELOOP', 'EACCES'].includes(error.code)) return null
    throw error
  }
}

// For one test: the packages at the root and those of the test's package.
function linkDeps(repo, dir, pkgDir) {
  for (const d of new Set(['.', pkgDir])) {
    const from = join(repo, d, 'node_modules')
    const to = join(dir, d, 'node_modules')
    const entries = installedEntries(repo, from)
    if (entries && existsSync(join(dir, d)) && !existsSync(to)) linkPackages(entries, from, to)
  }
}

// Suites can import sibling libraries even when those libraries have no tests.
// Discover only real immediate package directories in the immutable export.
function linkSuiteDeps(repo, dir) {
  for (const pkg of ['.', ...packageDirs(dir)]) {
    const from = join(repo, pkg, 'node_modules')
    const to = join(dir, pkg, 'node_modules')
    const entries = installedEntries(repo, from)
    if (!entries) continue
    if (existsSync(to)) throw new Error(`suite dependency directory already exists: ${pkg}/node_modules`)
    // Without .pnpm and the package manager's records: a suite may run an install, which would change packages in .pnpm
    // through their links. Without them the install makes its own.
    mkdirSync(to)
    for (const { name } of entries) if (name === '.bin' || !name.startsWith('.')) symlinkSync(join(from, name), join(to, name))
  }
}

// The test's directory, walked part by part in the export: a part the commit
// made a symlink (or a file) would send the write outside the export.
function unsafeTestPath(dir, testFile) {
  let cur = dir
  for (const part of testFile.split('/')) {
    cur = join(cur, part)
    let st
    try { st = lstatSync(cur) } catch { return null }
    if (st.isSymbolicLink()) return `${named(relative(dir, cur))} is a symlink in this commit`
    if (cur !== join(dir, testFile) && !st.isDirectory()) return `${named(relative(dir, cur))} is a file in this commit, not a directory`
  }
  return null
}

// One test run in a fresh export of `source.sha` (a commit, or the staged
// tree of a repair). The export lives in its own temp directory (see
// privateTempDir), removed after the run; workDir keeps only the capture.
// `runs` gets the run, with `fields`, also when a later step of it fails.
function runArm(repo, source, arm, testFile, testText, workDir, timeoutMs, marker, runs, fields = {}) {
  const exportRoot = privateTempDir('bughunt-arm-', 'Reproduction', repo)
  try { return runArmIn(join(exportRoot, arm), repo, source, arm, testFile, testText, workDir, timeoutMs, marker, runs, fields) }
  finally { rmSync(exportRoot, { recursive: true, force: true }) }
}
function runArmIn(dir, repo, source, arm, testFile, testText, workDir, timeoutMs, marker, runs, fields) {
  const sha = source.sha
  const fail = error => startRecord(runs, { arm, sha, ...fields, error })
  const err = exportTree(repo, sha, dir)
  if (err) return fail(err)
  const unsafe = unsafeTestPath(dir, testFile)
  if (unsafe) return fail(unsafe)
  mkdirSync(dirname(join(dir, testFile)), { recursive: true })
  writeFileSync(join(dir, testFile), testText)
  linkDeps(repo, dir, packageDirOf(testFile, dir))
  const runner = runnerFor(testFile, dir)
  if (runner.error) return fail(runner.error)
  return captureRun(repo, dir, runner, workDir, arm, timeoutMs, marker, runs, { arm, sha, ...fields })
}

// What a run could write, for its record. `notLimited` gives the line for the report when a run was not limited.
// `files_root` tells which "/" a limited run had: its 'own', or the 'machine' one and why.
const filesFields = files => files.args
  ? { files: 'export-only', files_root: files.root, ...(files.rootProblem ? { files_root_problem: files.rootProblem } : {}) }
  : { files: 'not limited', files_problem: files.problem }
const notLimited = runs => runs.filter(run => run?.files === 'not limited').slice(0, 1)
  .map(run => `FILES: not limited. The code of this run could write wherever your user can (${run.files_problem}).`)

// Returns what writes down, for the report, that a run at this head is not limited. Call it before the code of the run
// starts, so nothing that fails later can lose it, and again after it, because that code could have removed the file. The
// head is read only once: that code could have changed the intake too.
function fileNote(stateDir, files) {
  if (files.args) return () => {}
  const { head } = readIntake(stateDir).target
  return () => addFilesNotLimited(join(stateDir, 'evidence'), head, files.problem)
}

// Puts a run on record before its code starts: whatever fails later, the record still says that it ran and what it could
// write. The result is added to the same object.
function startRecord(runs, fields) {
  const run = { exit: null, timedOut: false, marker: false, error: 'the run did not finish', tail: '', ...fields }
  runs.push(run)
  return run
}

// Reproduction and acceptance commands share the same isolated capture path.
function captureRun(repo, dir, runner, workDir, name, timeoutMs, marker, runs, fields = {}) {
  const seconds = Math.max(1, Math.ceil(timeoutMs / 1000))
  // Output goes to a file, not a pipe: a child that keeps the pipe open can
  // never hold the run past its own end.
  const capture=armCapture(workDir,name),outFile=capture.path
  const files = limitFiles([dir, capture.dir], repo)
  const argv=wrap([process.execPath,CAPTURE_JS,'relay','--receipt',join(capture.dir,'capture.json'),'--',...runner.argv],seconds,files.args)
  const noteFiles = fileNote(capture.stateDir, files)
  noteFiles()
  const run = startRecord(runs, { ...fields, ...filesFields(files) })
  const started = Date.now()
  let r
  try {
    r = spawnCaptured(capture, argv, { cwd: runner.cwd, env: packagesEnv(files), timeout: isolation().timeout ? (seconds + 15) * 1000 : timeoutMs })
  } finally {
    noteFiles()
  }
  const captured=captureResult(capture,r)
  const out = readFileSync(outFile, 'utf8')
  const killed = r.signal === 'SIGKILL' || r.status === 137 || r.status === 124
  const timedOut = Boolean((r.error && r.error.code === 'ETIMEDOUT') || (killed && Date.now() - started >= seconds * 1000 - 100))
  // 126 and 127 are the shell's and timeout's "could not run it": no test ran.
  const notRun = !timedOut && (r.status === 126 || r.status === 127)
  const i = isolation()
  return Object.assign(run, {
    command: runner.argv.map(a => a.replace(dir + '/', '')),
    network: i.network ? `blocked${i.loopback ? ', loopback up' : ''}` : 'not blocked', processes: i.pidns ? 'own PID namespace' : i.timeout ? 'process group' : 'runner only',
    exit: r.status, timedOut, marker: out.includes(marker),
    error: captured.error ? captured.error : r.error && !timedOut ? r.error.message : notRun ? `the runner could not start (exit ${r.status})` : null,
    tail: out.trimEnd().split('\n').slice(-TAIL_LINES).join('\n'),
    log: reference(capture.stateDir,outFile,captured.complete),
  })
}

// The verdict from the two arms. Only a test that passes at the head is
// NOT_REPRODUCED. A failure without the marker is no evidence either way
// (ERROR): a missing tool, an environment problem, or a test that breaks for
// another reason. After a marked failure at the head, the merge-base decides:
// passing, or failing without the marker (the code under test is new), means
// this change introduced it; failing with the marker means it was already there.
export function verdictOf(head, base) {
  if (head.error) return ['ERROR', `the test could not run at the head: ${head.error}`]
  if (head.timedOut) return ['ERROR', 'the test timed out at the head']
  if (head.exit === 0) return ['NOT_REPRODUCED', 'the test passes at the head']
  if (!head.marker) return ['ERROR', 'the test fails at the head without its marker: it fails for another reason, which is no evidence either way']
  if (!base) return ['ERROR', 'the merge-base arm did not run']
  if (base.error) return ['ERROR', `the test could not run at the merge-base: ${base.error}`]
  if (base.timedOut) return ['ERROR', 'the test timed out at the merge-base']
  if (base.exit === 0) return ['REPRODUCED', 'fails at the head with its marker, passes at the merge-base']
  if (!base.marker) return ['REPRODUCED', 'fails at the head with its marker; at the merge-base it fails for another reason (the code under test is new)']
  return ['PREEXISTING', 'fails with its marker at the merge-base too: this change did not introduce it']
}

// How a reproduction is run and judged, in words, for a reproducer that cannot run it: in a native hunt the host does.
// It sits beside linkDeps, runnerFor, captureRun and verdictOf because it describes them; tests/reproduction-rules.test.mjs
// checks it against them. endpoint: a named endpoint writes the test.
export function reproductionRules({ timeoutMs = DEFAULT_TIMEOUT_MS, endpoint = false } = {}) {
  return `The host runs your test after you finish, so you have no check command. How it runs:
  - Where: a fresh copy of the repository at the head with your test file added, then, if the test fails there with your
    marker, one at the merge-base.
  - Packages: node_modules in each copy has links to the packages installed at the repository's root and in the test's
    own package. Nothing is installed for a run.
  - Command, chosen from the test file's extension. .js, .mjs, .cjs, .ts, .mts and .cts run from the nearest folder with a
    package.json: vitest if that package.json lists it, else jest if it lists it, else \`node --test <file>\`. .py runs
    \`python3 -m pytest <file>\` and _test.go runs \`go test\` on the test's folder, both from the repository root.
    Nothing else runs: a .tsx or .jsx test is an ERROR, so write a component's test without JSX, in a .ts or .js file.${endpoint ? `
  - Name: the file, and any folder you add, may hold ${ADDED_NAME}. Folders that exist keep their names.` : ''}
  - Files: your test can write in its copy of the repository and in TMPDIR. The home folder is a copy that ends with the
    run, or read-only. Everything else is read-only wherever this machine can make it so. Shared folders such as /tmp
    start empty. The copy of the repository can lie at /work/suite: use relative paths.
  - Time: ${timeoutMs / 1000} seconds for each run.
  - Environment: basic variables only, such as PATH, HOME and TMPDIR. The project's own, such as a database URL, are not set.
How the result is judged:
  - REPRODUCED: it fails at the head with your marker in the output, and at the merge-base it passes or fails without it.
  - PREEXISTING: it fails with your marker at both.
  - NOT_REPRODUCED: it passes at the head.
  - ERROR, which proves nothing: it times out, cannot start, or fails at the head without your marker.`
}

export function acceptanceVerdictOf(run) {
  if (!run || typeof run !== 'object' || Array.isArray(run) || ![Object.prototype, null].includes(Object.getPrototypeOf(run))) {
    return ['ERROR', 'the acceptance test could not run at the head: no run']
  }
  if (run.error) return ['ERROR', `the acceptance test could not run at the head: ${run.error}`]
  if (run.timedOut) return ['ERROR', 'the acceptance test timed out at the head']
  if (run.exit === 0) return ['PASS', 'the acceptance test passes at the head']
  if (Number.isInteger(run.exit)) return ['FAIL', `the acceptance test fails at the head (exit ${run.exit})`]
  return ['ERROR', 'the acceptance test could not run at the head: no exit status']
}

export function acceptanceArgv(command, testFile) {
  if (typeof command !== 'string' || !command.trim()) return { error: 'the acceptance runner command must be a non-empty string' }
  let words
  try { words = shellWords(command) } catch (e) { return { error: `invalid acceptance runner command: ${e.message}` } }
  if (!words.length || !words[0] || words.some(word => /[$`<>|&;()\n\0]/.test(word)) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0])) {
    return { error: 'the acceptance runner must be a plain argument list without shell syntax' }
  }
  if (typeof testFile !== 'string' || !testFile.length || testFile.startsWith('/') || /[\\\0]/.test(testFile) ||
      normalize(testFile) !== testFile || testFile.split('/').some(part => part === '..' || part.startsWith('-'))) {
    return { error: 'the acceptance test must be a plain repo-relative path' }
  }
  return { argv: [...words, testFile] }
}

// Only merge-base configuration supplies runner words. The head supplies the
// exact committed test bytes, never a new reproduction or a working-tree file.
function recheckAcceptance(stateDir, intake, entry, { timeoutMs = DEFAULT_TIMEOUT_MS }, ran) {
  const flips = intake.acceptance?.flips
  if (!Array.isArray(flips) || !flips.some(f => f?.id === entry.id && f.test === entry.test)) {
    return ['ERROR', 'the intake at this head does not list this flip']
  }
  try {
    const readBase = file => {
      const result = git(intake.repo, ['cat-file', 'blob', `${intake.target.mergeBase}:${file}`])
      if (!result.ok) throw new Error(`could not read ${file} at the merge-base`)
      return JSON.parse(result.stdout)
    }
    const config = readBase('autobuild.json')
    const features = readBase(intake.acceptance.file)
    const feature = features?.features?.find(f => f?.id === entry.id)
    if (!feature) throw new Error(`feature ${entry.id} is missing at the merge-base`)
    const runner = config?.runners?.[feature.testKind]
    if (!runner) throw new Error(`no acceptance runner for testKind ${feature.testKind}`)
    const command = acceptanceArgv(runner.command, entry.test)
    if (command.error) return acceptanceVerdictOf({ error: command.error })
    if (isolation().pidns !== true) return ['ERROR', 'Required non-root execution isolation is unavailable']
    const exportRoot = privateTempDir('bughunt-acceptance-', 'Acceptance', intake.repo)
    try {
      const dir = join(exportRoot, 'head')
      const error = exportTree(intake.repo, intake.target.head, dir) || unsafeTestPath(dir, entry.test)
      if (error) return acceptanceVerdictOf({ error })
      if (!existsSync(join(dir, entry.test)) || !lstatSync(join(dir, entry.test)).isFile()) {
        return acceptanceVerdictOf({ error: `the acceptance test is missing or not a regular file at the head: ${entry.test}` })
      }
      linkDeps(intake.repo, dir, packageDirOf(entry.test, dir))
      const run = captureRun(intake.repo, dir, { argv: command.argv, cwd: dir }, join(stateDir, 'work', 'acceptance'), 'acceptance', timeoutMs, undefined, ran)
      // captureResult leaves a missing receipt's error empty for kill statuses.
      // Unless the deadline actually elapsed, that still proves no completion.
      if (!run.log.complete && !run.timedOut && !run.error) run.error = 'Evidence capture did not complete'
      return acceptanceVerdictOf(run)
    } finally {
      rmSync(exportRoot, { recursive: true, force: true })
    }
  } catch (e) {
    return acceptanceVerdictOf({ error: e.message })
  }
}

// The evidence file for one finding, merged by kind: a repro run never erases
// the fix runs, and the reverse. Top-level head, verdict, reason, and test_file
// describe the reproduction; `fix`, `adversarial`, and `commit` carry theirs.
export function readEvidenceRecord(stateDir, id) {
  try { return JSON.parse(readFileSync(join(stateDir, 'evidence', `${id}.json`), 'utf8')) } catch { return { finding_id: id, runs: [] } }
}
function writeEvidence(stateDir, id, kind, runs, fields) {
  const record = readEvidenceRecord(stateDir, id)
  const at = new Date().toISOString()
  if (kind === 'repro') Object.assign(record, fields, { at })
  else record[kind] = { ...fields, at }
  record.finding_id = id
  const stored = runs.map(r => ({ kind, ...r }))
  record.runs = [...(record.runs || []).filter(r => (r.kind || 'repro') !== kind), ...stored]
  mkdirSync(join(stateDir, 'evidence'), { recursive: true })
  const path = join(stateDir, 'evidence', `${id}.json`)
  writeFileSync(`${path}.tmp`, JSON.stringify(record, null, 2) + '\n')
  renameSync(`${path}.tmp`, path)
  return stored
}

function readIntake(stateDir) {
  const doc = JSON.parse(readFileSync(join(stateDir, 'intake.json'), 'utf8'))
  if (!doc || !doc.target || !doc.target.head || !doc.target.mergeBase || !doc.repo) throw new Error(`${join(stateDir, 'intake.json')} is not an intake file`)
  return doc
}

// Runs one finding's reproduction and writes its evidence file. Never throws
// past a finding: anything that goes wrong is an ERROR verdict. Returns
// {id, verdict, reason, runs, lines}.
export function repro(stateDir, id, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const lines = []
  const intake = readIntake(stateDir)
  const done = (verdict, reason, extra = {}) => {
    const runs = extra.runs || []
    lines.push(...notLimited(runs), `EVIDENCE ${id}: ${reason}`, `EVIDENCE: ${verdict} ${id}`)
    const stored = writeEvidence(stateDir, id, 'repro', runs, { head: intake.target.head, verdict, reason, test_file: extra.test_file || null })
    return { id, verdict, reason, runs: stored, lines }
  }
  const dir = join(stateDir, 'repro', id)
  const { testFile, problem } = declaredTest(dir)
  if (problem) return done('ERROR', problem)
  const source = join(dir, 'files', testFile)
  let st
  try { st = lstatSync(source) } catch { return done('ERROR', `the test is missing: ${quoted(testFile)}`, { test_file: testFile }) }
  if (!st.isFile()) return done('ERROR', `the test ${quoted(testFile)} must be a regular file, not a link or directory`, { test_file: testFile })
  if (st.size > MAX_TEST_BYTES) return done('ERROR', `the test is ${st.size} bytes; the limit is ${MAX_TEST_BYTES}`, { test_file: testFile })
  if (git(intake.repo, ['cat-file', '-e', `${intake.target.head}:${testFile}`]).ok) return done('ERROR', `${quoted(testFile)} already exists at the head: a reproduction is a new file`, { test_file: testFile })
  // The reproducer may write only its own directory; a changed analysis tree
  // means it wrote where the code under review lives.
  if (intake.tree && existsSync(intake.tree)) {
    const dirty = git(intake.tree, ['status', '--porcelain'])
    if (!dirty.ok || dirty.stdout.trim()) return done('ERROR', 'the analysis tree was modified; reproductions are written only under repro/<id>/', { test_file: testFile })
  }
  const text = readFileSync(source)
  const marker = markerFor(id)
  const work = join(stateDir, 'work', id)
  const runs = []
  try {
    const head = runArm(intake.repo, { sha: intake.target.head }, 'head', testFile, text, work, timeoutMs, marker, runs)
    lines.push(`EVIDENCE ${id} runner: ${(head.command || []).join(' ') || 'none'} (network ${head.network || 'n/a'}; ${head.processes || 'n/a'}; files ${head.files || 'n/a'})`)
    lines.push(`EVIDENCE ${id} head ${intake.target.head.slice(0, 7)}: ${head.timedOut ? 'timed out' : head.error ? `error: ${head.error}` : `exit ${head.exit}`}${head.marker ? `, ${marker} seen` : ''}`)
    const needBase = !head.error && !head.timedOut && head.exit !== 0 && head.marker
    const base = needBase ? runArm(intake.repo, { sha: intake.target.mergeBase }, 'merge-base', testFile, text, work, timeoutMs, marker, runs) : null
    if (base) lines.push(`EVIDENCE ${id} merge-base ${intake.target.mergeBase.slice(0, 7)}: ${base.timedOut ? 'timed out' : base.error ? `error: ${base.error}` : `exit ${base.exit}`}${base.marker ? `, ${marker} seen` : ''}`)
    const [verdict, reason] = verdictOf(head, base)
    return done(verdict, reason, { test_file: testFile, runs })
  } catch (e) {
    return done('ERROR', `the run failed: ${e.message}`, { test_file: testFile, runs })
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

// Re-runs every reproduction the ledger relies on and corrects the ledger to
// match, writing it after each finding so a cut-off recheck keeps what it
// proved. A status that claims a run (reproduced, preexisting, not_reproduced)
// with no written reproduction behind it at this head is an ERROR, which takes
// the finding back to confirmed. Returns {checked, corrected, lines, files}, where
// files is the line for the report when a run was not limited, else empty.
export function recheck(stateDir, opts = {}) {
  const ran = []
  const intake = readIntake(stateDir)
  const ledgerFile = join(stateDir, 'ledger.json')
  let ledger = readLedger(ledgerFile, intake.key)
  restoreEndpointTests(stateDir, ledger.findings)
  const lines = []
  const corrected = []
  let checked = 0
  for (const f of ledger.findings) {
    if (f.stale || !['confirmed', 'reproduced', 'preexisting', 'not_reproduced'].includes(f.verification_status)) continue
    const written = Boolean(f.reproduction_artifact && f.reproduction_artifact.written === true)
    const claimsRun = f.verification_status !== 'confirmed'
    if (!written && !claimsRun) continue
    let r
    if (!written || !existsSync(join(stateDir, 'repro', f.finding_id, 'repro.json'))) {
      r = { verdict: 'ERROR', reason: 'no reproduction was written for this finding at this head, so its status has no run behind it', runs: [] }
    } else {
      try { r = repro(stateDir, f.finding_id, opts) } catch (e) { r = { verdict: 'ERROR', reason: `the recheck failed: ${e.message}`, runs: [] } }
    }
    ran.push(...r.runs)
    checked += 1
    lines.push(`RECHECK ${f.finding_id}: ${r.verdict} (the ledger said ${f.verification_status})`)
    // test_results carry every run on file for this finding: the reproduction, and any fix runs.
    const all = written ? readEvidenceRecord(stateDir, f.finding_id).runs || r.runs : r.runs
    const out = reconcile(ledger, { [f.finding_id]: { verdict: r.verdict, reason: r.reason, runs: all } }, intake.files)
    ledger = out.ledger
    writeLedger(ledgerFile, ledger)
    corrected.push(...out.corrected)
  }
  // A committed repair is proven again from its commit.
  for (const f of ledger.findings) {
    const sha = f.fix_artifact && f.fix_artifact.commit
    if (f.stale || !sha || !['verified', 'proposed'].includes(f.fix_status)) continue
    const r = recheckFix(stateDir, intake, f.finding_id, sha, f.fix_artifact.branch, opts, ran)
    checked += 1
    lines.push(`RECHECK ${f.finding_id} fix ${sha.slice(0, 7)}: ${r.verdict} (${r.reason})`)
    const out = reconcileFix(ledger, { [f.finding_id]: r })
    ledger = out.ledger
    writeLedger(ledgerFile, ledger)
    corrected.push(...out.corrected)
  }
  for (const entry of ledger.acceptance || []) {
    const [verdict, reason] = recheckAcceptance(stateDir, intake, entry, opts, ran)
    Object.assign(entry, { verdict, reason })
    writeLedger(ledgerFile, ledger)
    lines.push(`RECHECK ACCEPTANCE ${entry.id}: ${verdict} (${reason})`)
  }
  for (const c of corrected) lines.push(`RECHECK ${c.finding_id}: corrected ${c.from} -> ${c.to}`)
  lines.push(corrected.length ? `RECHECK: CORRECTED ${corrected.length}` : 'RECHECK: PASS')
  return { checked, corrected: corrected.length, lines, files: notLimited(ran) }
}

// ---------- repair ----------

// git in the fix worktree, which holds the PR's code: SAFE_GIT, no system
// config, and the sandbox environment. A post-commit hook the PR committed once
// ran here with the full environment (found in review).
function wgit(dir, args, extraEnv = {}) {
  const r = spawnSync('git', ['-C', dir, ...SAFE_GIT, ...args], { encoding: 'utf8', env: { ...sandboxEnv(), GIT_CONFIG_NOSYSTEM: '1', ...extraEnv }, maxBuffer: 256 * 1024 * 1024, timeout: 120_000 })
  return { ok: r.status === 0, out: `${r.stdout || ''}${r.stderr || ''}`, stdout: r.stdout || '' }
}

// The fix worktree, checked: <state dir>/fix must be a real directory (not a
// symlink) holding a linked worktree of this repo, and git's own record of
// which worktree owns its admin dir (<admin dir>/gitdir) must name this exact
// .git. Without that last check a repairer could point .git at the user's own
// worktree's admin dir, or at the repo, and commit and revert acted on the
// user's branch and files (found in review, twice). Its last commit must
// descend from the head under review. Returns {dir, head} or {error}.
function fixWorktree(stateDir, intake) {
  const dir = join(stateDir, 'fix')
  let st
  try { st = lstatSync(dir) } catch { return { error: `no fix worktree at ${dir}; /bughunt --propose or --fix makes it` } }
  if (!st.isDirectory()) return { error: `${dir} must be a directory, not a symlink` }
  let dotgit
  try { dotgit = lstatSync(join(dir, '.git')) } catch { return { error: `${dir} is not a git worktree` } }
  if (!dotgit.isFile()) return { error: `${dir}/.git must be a linked worktree's .git file` }
  const repoCommon = git(intake.repo, ['rev-parse', '--path-format=absolute', '--git-common-dir']).stdout.trim()
  const gitDir = wgit(dir, ['rev-parse', '--absolute-git-dir']).stdout.trim()
  const top = wgit(dir, ['rev-parse', '--show-toplevel']).stdout.trim()
  let inside = false
  try {
    const admin = realpathSync(gitDir)
    const owner = readFileSync(join(admin, 'gitdir'), 'utf8').trim()
    // git names a linked worktree's admin dir after the worktree's directory: fix, fix1, ...
    inside = admin.startsWith(`${realpathSync(repoCommon)}/worktrees/`) && /^fix[0-9]*$/.test(basename(admin)) && realpathSync(top) === realpathSync(dir) && realpathSync(owner) === realpathSync(join(dir, '.git'))
  } catch { inside = false }
  if (!inside) return { error: `${dir} is not the linked worktree of ${intake.repo} it claims to be` }
  // HEAD is detached (propose) or exactly the fix branch (fix): never a branch
  // under review, which commit would otherwise move (found in review).
  const branchRef = `refs/heads/bughunt/${intake.key}`
  const sym = wgit(dir, ['symbolic-ref', '-q', 'HEAD'])
  const ref = sym.ok ? sym.stdout.trim() : null
  if (ref !== null && ref !== branchRef) return { error: `the fix worktree's HEAD is ${ref}; it must be detached or ${branchRef}` }
  const head = wgit(dir, ['rev-parse', 'HEAD']).stdout.trim()
  if (!wgit(dir, ['merge-base', '--is-ancestor', intake.target.head, head]).ok) return { error: `the fix worktree's commit ${head.slice(0, 7)} does not descend from the head under review` }
  return { dir, head, ref }
}

// Every path the staged tree changes against HEAD: exactly what would be
// checked and committed. Never git status, which reads the worktree's own index
// (skip-worktree or assume-unchanged hid edits from every guard; found in
// review). No rename detection: a rename is a delete plus an add, so a test
// "moved" away is seen as deleted. [{status, path}].
function changesOf(dir, tree) {
  const r = wgit(dir, ['diff-tree', '-r', '--no-renames', '-z', '--name-status', 'HEAD', tree])
  if (!r.ok) throw new Error(`git diff-tree failed in ${dir}`)
  const parts = r.stdout.split('\0').filter(Boolean)
  const out = []
  for (let i = 0; i + 1 < parts.length; i += 2) out.push({ status: parts[i], path: parts[i + 1] })
  return out
}

// The tree the repair would commit: HEAD plus every change, ignored files
// excluded, modes and symlink targets included, staged in a private index so
// the worktree's own index is untouched. Both the fingerprint and the arms the
// checks run come from it, so what is checked is what is committed.
function stagedTree(dir, work) {
  mkdirSync(work, { recursive: true })
  const index = { GIT_INDEX_FILE: join(work, `index-${process.pid}`) }
  try {
    if (!wgit(dir, ['read-tree', 'HEAD'], index).ok) throw new Error('git read-tree failed')
    if (!wgit(dir, ['add', '-A'], index).ok) throw new Error('git add failed')
    const t = wgit(dir, ['write-tree'], index)
    if (!t.ok) throw new Error('git write-tree failed')
    return t.stdout.trim()
  } finally {
    rmSync(index.GIT_INDEX_FILE, { force: true })
  }
}

// Files that define what the suite runs or expects. A repair may add one but
// never edit or delete one: changing the test script to "true" made a broken
// repair pass (found in review).
const SUITE_FILE = /(^|\/)(package\.json|pytest\.ini|tox\.ini|setup\.cfg|pyproject\.toml|conftest\.py|go\.mod|Makefile|\.mocharc[^/]*|(jest|vitest|vite|karma|playwright|cypress|babel)\.config\.[^/]+|tsconfig[^/]*\.json)$|\.snap$|(^|\/)__snapshots__\/|(^|\/)scripts\/(test|validate)\.sh$/

// The reproduction behind a finding, when a test proved it fails at the head
// with its marker: REPRODUCED, or PREEXISTING (failing at the merge-base too),
// which the graph counts as reproduced when the change wrote the finding's
// lines. A missed PREEXISTING here once let such a repair skip the proof and
// pass on the suite alone (found by the first live benchmark run). Such a
// finding must have a readable reproduction, or the check fails closed; any
// other finding (approved by the human) is checked without one. Returns
// {repro} | {none: true} | {error}.
function reproFor(stateDir, id) {
  const rec = readEvidenceRecord(stateDir, id)
  if (rec.verdict !== 'REPRODUCED' && rec.verdict !== 'PREEXISTING') return { none: true }
  try {
    const spec = JSON.parse(readFileSync(join(stateDir, 'repro', id, 'repro.json'), 'utf8'))
    if (testFileProblems(spec.test_file).length || spec.test_file !== rec.test_file) throw new Error('its repro.json no longer names the test that reproduced it')
    const src = join(stateDir, 'repro', id, 'files', spec.test_file)
    if (!lstatSync(src).isFile()) throw new Error('the test is not a regular file')
    return { repro: { testFile: spec.test_file, text: readFileSync(src) } }
  } catch (e) {
    return { error: `the reproduction that proved this finding is unreadable: ${e.message}` }
  }
}

// The repo's own suite (the verify skill) at one tree, sandboxed. Returns its record from `runs`, with `pass`.
// `timeLeft` is asked after the export, which takes time too.
function runSuite(repo, sha, arm, workDir, name, timeLeft, runs) {
  const exported=createSuiteExport({repo,tree:sha})
  try{
    linkSuiteDeps(repo,exported.directory)
    return runSuiteIn(exported.directory,repo,workDir,name,timeLeft(),runs,{arm,sha})
  }finally{exported.cleanup()}
}
// A suite can test with older commits of its repo. The export has one commit; with this it can also read what the repo
// holds, by name. Its own history stays that one commit. Not where the run does not see all of it, such as for a worktree of
// a repo in a shared folder: Git would then complain at each command. So Git first looks for one commit in the same sandbox,
// without the user's settings, which can give warnings of their own. Only what Git itself says counts, which comes on stdout:
// on stderr a shell of the sandbox can warn too, for example of a locale that is not installed. It cannot notice a borrowed store that the run sees as
// an empty folder, which takes a repo that lies inside that store. The path is not quoted, because `git clone` copies this
// line and takes a quoted path for a relative one.
// Returns null, or why the suite cannot read the older commits.
function linkHistory(repo, dir, files) {
  const objects = realpathSync(objectDirectory(repo, sandboxEnv())), link = join(dir, '.git', 'objects', 'info', 'alternates')
  if (objects.includes('\n')) return 'the path of its objects has a line break'
  writeFileSync(link, objects + '\n', { flag: 'wx' })
  const reasonOf = text => text?.match(/^(?:fatal|error): .*/m)?.[0] ?? text?.trim().split('\n', 1)[0], lastOf = text => text?.trim().split('\n').at(-1)
  const argv = wrap(['sh', '-c', 'exec git cat-file -e HEAD 2>&1'], 10, files.args)
  const tried = spawnSync(argv[0], argv.slice(1), { cwd: dir, env: { ...suiteEnv(files), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', LC_ALL: 'C' }, encoding: 'utf8', timeout: 15_000, killSignal: 'SIGKILL' })
  if (tried.status === 0 && tried.stdout === '') return null
  rmSync(link)
  const silent = [`Git did not end well (${tried.error?.code ?? tried.signal ?? tried.status})`, lastOf(tried.stderr)].filter(Boolean).join(': ')
  return (reasonOf(tried.stdout) || silent).slice(0, 300)
}
function runSuiteIn(dir, repo, workDir, name, timeoutMs, runs, fields) {
  const seconds = Math.max(1, Math.ceil(timeoutMs / 1000))
  const capture=armCapture(workDir,name),outFile=capture.path,verifyRoot=join(capture.dir,'verify')
  const files=limitFiles([dir,capture.dir],repo)
  const historyProblem=linkHistory(repo,dir,files)
  const argv=wrap([process.execPath,CAPTURE_JS,'relay','--receipt',join(capture.dir,'capture.json'),'--','bash',VERIFY_SH,'.'],seconds,files.args)
  mkdirSync(verifyRoot,{mode:0o700})
  const noteFiles=fileNote(capture.stateDir,files)
  noteFiles()
  const run=startRecord(runs,{...fields,...filesFields(files),...(historyProblem?{history_problem:historyProblem}:{})}),started=Date.now();let r
  try{r=spawnCaptured(capture,argv,{cwd:dir,env:{...suiteEnv(files),VERIFY_EVIDENCE_DIR:verifyRoot},timeout:(seconds+15)*1000})}finally{noteFiles()}
  const lines=readFileSync(outFile,'utf8').trimEnd().split('\n'),last=lines.at(-1)||''
  const failing=lines.map(l=>l.match(/^  \[(\d+)\] (.+)$/)).filter(m=>m&&m[1]!=='0').map(m=>m[2])
  const timedOut=Boolean(r.error?.code==='ETIMEDOUT'||((r.signal==='SIGKILL'||r.status===137||r.status===124)&&Date.now()-started>=seconds*1000-100))
  const captured=captureResult(capture,r),log=reference(capture.stateDir,outFile,captured.complete)
  let verification=null,error=captured.error|| (r.error&&!timedOut?'Suite execution failed':null)
  const markers=lines.filter(l=>l.startsWith('VERIFY_EVIDENCE: ')).map(l=>l.slice('VERIFY_EVIDENCE: '.length))
  try{
    for(const marker of markers){const rel=relative(verifyRoot,resolve(marker));if(!rel||rel.startsWith('../')||isAbsolute(rel))throw new Error('Verification marker is outside its allocation')}
    if(markers.length){const manifest=markers.at(-1),verified=verifyManifest(verifyRoot,manifest);verification={...verified,path:relative(capture.stateDir,manifest)};if(!verified.complete)throw new Error('Incomplete verification capture')}
    // A timed-out verifier may not have emitted its final manifest. Captured bytes remain useful.
    // Missing nested logs cannot produce a successful fix; baseline failure classification still uses the retained suite transcript.
  }catch{error='Verification evidence manifest or capture is invalid'}
  Object.assign(run,{exit:r.status,failing,timedOut,error,log,verification,tail:lines.slice(-TAIL_LINES).join('\n')})
  return {...run,pass:!timedOut&&!error&&r.status===0&&last==='VERIFY: PASS'}
}

// The names of the red tests of a suite, from the logs that its check kept of each step that runs tests.
function redTestsOf(stateDir, run) {
  if (!run.verification) return []
  const manifest = join(stateDir, run.verification.path), { children = [] } = JSON.parse(readFileSync(manifest, 'utf8'))
  // The check of a subproject prints only the end of each log, and then where the whole ones are.
  const wholeLogs = log => {
    const named = log.trimEnd().endsWith('\nVERIFY: FAIL') ? afterLast(log, EVIDENCE).split('\n', 1)[0] : ''
    const child = children.find(({ path }) => basename(dirname(path)) === basename(dirname(named)))
    return child ? redLogs(join(dirname(manifest), child.path)) : [log]
  }
  const logs = redLogs(manifest), subprojects = bySubproject(readFileSync(join(stateDir, run.log.path), 'utf8'))
  return [...new Set((subprojects ? logs.flatMap(wholeLogs) : logs).flatMap(redTests))]
}
const TEST_STEP = /^(?:repo:.+|.+:(?:test|pytest))$/, EVIDENCE = '\nVERIFY_EVIDENCE: '
const redLogs = manifest => JSON.parse(readFileSync(manifest, 'utf8')).steps.filter(step => step.exitCode !== 0 && TEST_STEP.test(step.label))
  .map(step => readFileSync(join(dirname(manifest), step.log.path), 'utf8'))
const afterLast = (text, mark) => text.includes(mark) ? text.slice(text.lastIndexOf(mark) + mark.length) : ''
// Whether the test steps of this check were checks of subprojects: they all are, or none is. Only its own list at the end
// says that. A suite can print such a list too, and scripts/test.sh can start such checks.
const bySubproject = transcript => /^  \[\d+\] verify subproject /m.test(afterLast(transcript, EVIDENCE))

// Prints `<KIND> F<n>: <reason>` then `<KIND>: <verdict> F<n>[ <extra>]`.
function report(kind, id, verdict, reason, extra = '') {
  return [`${kind} ${id}: ${reason}`, `${kind}: ${verdict} ${id}${extra ? ` ${extra}` : ''}`]
}

// One command's wall clock: the runner agent's Bash call allows 10 minutes, so
// every arm and suite gets what is left of FIX_BUDGET_MS. A suite that cannot
// fit is BLOCKED, never a guess.
const FIX_BUDGET_MS = 9 * 60_000
function clock(budgetMs) {
  const until = Date.now() + budgetMs
  return { left: () => until - Date.now() }
}

// Proves the repair in the fix worktree for one finding. PASS: commit may
// follow. FAIL: this attempt is wrong (feedback, retry). BLOCKED: no attempt
// can pass the check as things stand (a human decides). ERROR: the check
// cannot run at all.
export function fix(stateDir, id, { timeoutMs = DEFAULT_TIMEOUT_MS, suiteTimeoutMs = SUITE_TIMEOUT_MS, budgetMs = FIX_BUDGET_MS } = {}) {
  const intake = readIntake(stateDir)
  const time = clock(budgetMs)
  const out = (verdict, reason, fields = {}, runs = []) => {
    writeEvidence(stateDir, id, 'fix', runs, { verdict, reason, ...fields })
    return { verdict, reason, lines: [...notLimited(runs), ...report('FIX', id, verdict, reason)] }
  }
  const wt = fixWorktree(stateDir, intake)
  if (wt.error) return out('ERROR', wt.error)
  // A fresh check: adversarial tests from an earlier attempt never judge this one.
  rmSync(join(stateDir, 'repro', id, 'adversarial'), { recursive: true, force: true })
  const proof = reproFor(stateDir, id)
  if (proof.error) return out('BLOCKED', proof.error)
  const repro = proof.repro || null
  const work = join(stateDir, 'work', `${id}-fix`)
  rmSync(work, { recursive: true, force: true })
  let changes
  try { changes = changesOf(wt.dir, stagedTree(wt.dir, work)) } catch (e) { return out('ERROR', `staging the repair failed: ${e.message}`) }
  if (!changes.length) return out('FAIL', 'the repair changed nothing')
  // A fix may add tests and suite files; it never edits or deletes one that
  // exists, which is how a counterfeit fix makes a suite pass.
  for (const c of changes) {
    if (repro && c.path === repro.testFile) {
      if (!existsSync(join(wt.dir, c.path)) || !readFileSync(join(wt.dir, c.path)).equals(repro.text)) return out('FAIL', `the repair changed the reproduction test ${named(c.path)}; it must stay as written`)
      continue
    }
    const existed = wgit(wt.dir, ['cat-file', '-e', `HEAD:${c.path}`]).ok
    if (existed && TEST_FILE.test(c.path)) return out('FAIL', `the repair changed an existing test, ${named(c.path)}; a fix may add tests, never edit or delete one`)
    if (existed && SUITE_FILE.test(c.path)) return out('FAIL', `the repair changed ${c.path}, which defines what the suite runs; a fix never edits it`)
  }
  const source = changes.filter(c => !TEST_FILE.test(c.path))
  if (source.length > MAX_FIX_FILES) return out('FAIL', `the repair changed ${source.length} source files; a minimal fix changes at most ${MAX_FIX_FILES}`)
  // The reproduction joins the change as its regression test, at a path no
  // earlier fix already took.
  if (repro) {
    if (wgit(wt.dir, ['cat-file', '-e', `HEAD:${repro.testFile}`]).ok) return out('BLOCKED', `${quoted(repro.testFile)} already exists in the fix worktree (an earlier fix committed a test there); this reproduction needs its own path`)
    const unsafe = unsafeTestPath(wt.dir, repro.testFile)
    if (unsafe) return out('FAIL', unsafe)
    mkdirSync(dirname(join(wt.dir, repro.testFile)), { recursive: true })
    writeFileSync(join(wt.dir, repro.testFile), repro.text)
  }
  const runs = []
  try {
    const tree = stagedTree(wt.dir, work)
    const files = changesOf(wt.dir, tree).map(c => c.path)
    const marker = markerFor(id)
    const armTime = () => Math.min(timeoutMs, time.left())
    if (repro) {
      const fixed = runArm(intake.repo, { sha: tree }, 'fixed', repro.testFile, repro.text, work, armTime(), marker, runs)
      if (fixed.error || fixed.timedOut) return out('FAIL', `with the repair the reproduction could not finish: ${fixed.error || 'timed out'}`, { tree }, runs)
      if (fixed.exit !== 0) return out('FAIL', `with the repair the reproduction still fails${fixed.marker ? ' with its marker: the bug is still there' : ' (for another reason)'}`, { tree }, runs)
      const without = runArm(intake.repo, { sha: wt.head }, 'without', repro.testFile, repro.text, work, armTime(), marker, runs)
      if (without.error || without.timedOut || without.exit === 0 || !without.marker) return out('FAIL', 'without the repair the reproduction does not fail with its marker, so it cannot tell a fix from no fix', { tree }, runs)
    }
    // The suite with the repair must pass. Without it, the suite decides only
    // whether the failure is new (FAIL) or was already there (BLOCKED: a
    // regression inside a failing step cannot be told apart, so no such repair
    // is ever committed).
    const suiteTime = () => Math.min(suiteTimeoutMs, time.left() - 5_000)
    if (suiteTime() < 30_000) return out('BLOCKED', 'no time is left in this check for the suite; the suite must fit in what the 9-minute check leaves', { tree }, runs)
    const withFix=runSuite(intake.repo,tree,'suite with the repair',work,'suite-fixed',suiteTime,runs)
    if (withFix.error) return out('ERROR',withFix.error,{tree},runs)
    if (withFix.pass&&!withFix.verification) return out('ERROR','Missing verification evidence manifest',{tree},runs)
    if (withFix.pass) return out('PASS', `${repro ? 'the reproduction passes with the repair and fails without it; ' : 'no reproduction proved this finding (the human approved it); '}the suite passes`, { tree, files }, runs)
    if (withFix.timedOut) return out('BLOCKED', 'the suite did not finish in the time this check allows', { tree }, runs)
    if (suiteTime() < 30_000) return out('BLOCKED', 'the suite fails with the repair, and no time is left to see whether it failed without it', { tree }, runs)
    const base=runSuite(intake.repo,wt.head,'suite without the repair',work,'suite-base',suiteTime,runs)
    if(base.timedOut)return out('BLOCKED','the baseline suite without the repair timed out; comparison is incomplete',{tree},runs)
    if(base.error)return out('ERROR',base.error,{tree},runs)
    const worse = withFix.failing.filter(step => !base.failing.includes(step))
    if (base.pass || worse.length) return out('FAIL', `the repair breaks the suite: ${worse.length ? worse.join('; ') : 'it passes without the repair and fails with it'}`, { tree }, runs)
    const red = redTestsOf(stateDir, base)
    return out('BLOCKED', `the suite already fails without the repair, at ${base.failing.join('; ') || 'a step it could not name (no stack detected?)'}, so this machine cannot judge a repair with it${red.length ? ` (red without the repair: ${listed(red)})` : ''}; a regression inside those steps cannot be told apart, so this repair is left for a human`, { tree }, runs)
  } catch (e) {
    return out('ERROR', `the check failed: ${e.message}`, {}, runs)
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

// Runs the fix verifier's adversarial tests against the checked repair. They
// assert correct behavior, so each must pass; the staged tree must be exactly
// the one fix checked (the verifier never edits the worktree).
export function adversarial(stateDir, id, { timeoutMs = DEFAULT_TIMEOUT_MS, budgetMs = FIX_BUDGET_MS } = {}) {
  const intake = readIntake(stateDir)
  const time = clock(budgetMs)
  const out = (verdict, reason, runs = []) => {
    writeEvidence(stateDir, id, 'adversarial', runs, { verdict, reason })
    return { verdict, reason, lines: [...notLimited(runs), ...report('ADVERSARIAL', id, verdict, reason)] }
  }
  const wt = fixWorktree(stateDir, intake)
  if (wt.error) return out('ERROR', wt.error)
  const checked = readEvidenceRecord(stateDir, id).fix
  if (!checked || checked.verdict !== 'PASS') return out('FAIL', 'the repair has not passed its fix check')
  const work = join(stateDir, 'work', `${id}-adv`)
  rmSync(work, { recursive: true, force: true })
  const runs = []
  try {
    if (stagedTree(wt.dir, work) !== checked.tree) return out('FAIL', 'the worktree changed after the fix check; adversarial tests are run against the checked repair only')
    const dir = join(stateDir, 'repro', id, 'adversarial')
    if (!existsSync(join(dir, 'adversarial.json'))) return out('PASS', 'no adversarial tests were written')
    let files
    try { files = JSON.parse(readFileSync(join(dir, 'adversarial.json'), 'utf8')).test_files } catch (e) { return out('FAIL', `adversarial.json is unreadable: ${e.message}`) }
    if (!Array.isArray(files) || files.length > MAX_ADVERSARIAL) return out('FAIL', `adversarial.json must list at most ${MAX_ADVERSARIAL} test_files`)
    for (const [i, file] of files.entries()) {
      const problems = testFileProblems(file)
      if (problems.length) return out('FAIL', problems.join('; '), runs)
      if (wgit(wt.dir, ['cat-file', '-e', `${checked.tree}:${file}`]).ok) return out('FAIL', `${file} already exists; an adversarial test is a new file`, runs)
      const src = join(dir, 'files', file)
      let st
      try { st = lstatSync(src) } catch { return out('FAIL', `the adversarial test is missing at ${src}`, runs) }
      if (!st.isFile() || st.size > MAX_TEST_BYTES) return out('FAIL', `the adversarial test at ${src} must be a regular file under ${MAX_TEST_BYTES} bytes`, runs)
      if (time.left() < 10_000) return out('FAIL', 'no time is left in this check for the remaining adversarial tests', runs)
      const r = runArm(intake.repo, { sha: checked.tree }, `adversarial-${i + 1}`, file, readFileSync(src), work, Math.min(timeoutMs, time.left()), '\0never', runs, { test_file: file })
      if (r.error || r.timedOut || r.exit !== 0) return out('FAIL', `${file} fails against the repair: ${r.error || (r.timedOut ? 'timed out' : `exit ${r.exit}`)}`, runs)
    }
    return out('PASS', `${files.length} adversarial test(s) pass against the repair`, runs)
  } catch (e) {
    return out('ERROR', `the run failed: ${e.message}`, runs)
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

// Commits exactly the tree fix checked, with plumbing (commit-tree and
// update-ref), so no hook can run and nothing unchecked rides along.
export function commit(stateDir, id) {
  const intake = readIntake(stateDir)
  const out = (verdict, reason, sha = '') => {
    writeEvidence(stateDir, id, 'commit', [], { verdict, reason, commit: sha || null })
    return { verdict, reason, sha, lines: report('COMMIT', id, verdict, reason, sha) }
  }
  const wt = fixWorktree(stateDir, intake)
  if (wt.error) return out('FAIL', wt.error)
  const checked = readEvidenceRecord(stateDir, id).fix
  if (!checked || checked.verdict !== 'PASS') return out('FAIL', 'the repair has not passed its fix check')
  const work = join(stateDir, 'work', `${id}-commit`)
  try {
    if (stagedTree(wt.dir, work) !== checked.tree) return out('FAIL', 'the worktree changed after the fix check')
    const proof = reproFor(stateDir, id)
    const name = proof.repro?.testFile
    const msg = `bughunt: fix ${id}\n\n${name ? `Regression test: ${named(name)} (fails without this change, passes with it).\n` : ''}Checked by evidence.mjs fix; see the bughunt ledger for the finding.`
    const who = wgit(wt.dir, ['config', 'user.email']).stdout.trim() ? {} : { GIT_AUTHOR_NAME: 'bughunt', GIT_AUTHOR_EMAIL: 'bughunt@localhost', GIT_COMMITTER_NAME: 'bughunt', GIT_COMMITTER_EMAIL: 'bughunt@localhost' }
    const made = wgit(wt.dir, ['commit-tree', checked.tree, '-p', wt.head, '-m', msg], who)
    if (!made.ok) return out('FAIL', `git commit-tree failed: ${made.out.trim()}`)
    const sha = made.stdout.trim()
    // The explicit ref fixWorktree pinned, or a detached HEAD: never through a symref.
    const moved = wt.ref ? wgit(wt.dir, ['update-ref', '-m', `bughunt: fix ${id}`, wt.ref, sha, wt.head]) : wgit(wt.dir, ['update-ref', '--no-deref', '-m', `bughunt: fix ${id}`, 'HEAD', sha, wt.head])
    const synced = moved.ok && wgit(wt.dir, ['reset', '-q']).ok
    if (!synced) return out('FAIL', `could not move the fix worktree to ${sha.slice(0, 7)}: ${moved.out.trim()}`)
    return out('DONE', 'committed in the fix worktree', sha)
  } catch (e) {
    return out('FAIL', `the commit failed: ${e.message}`)
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

// Puts the fix worktree back to its last commit, dropping a failed repair: the
// index rebuilt from HEAD (no skip-worktree or assume-unchanged left), every
// file restored, every untracked or ignored file and nested repo removed. DONE
// only once the worktree stages to exactly HEAD's tree.
export function revert(stateDir, id) {
  const intake = readIntake(stateDir)
  const wt = fixWorktree(stateDir, intake)
  if (wt.error) return { verdict: 'FAIL', lines: report('REVERT', id, 'FAIL', wt.error) }
  const steps = [['read-tree', 'HEAD'], ['checkout-index', '-a', '-f'], ['clean', '-ffdqx']].map(a => wgit(wt.dir, a))
  const failed = steps.find(x => !x.ok)
  if (failed) return { verdict: 'FAIL', lines: report('REVERT', id, 'FAIL', failed.out.trim()) }
  const work = join(stateDir, 'work', `${id}-revert`)
  try {
    const left = changesOf(wt.dir, stagedTree(wt.dir, work))
    if (left.length) return { verdict: 'FAIL', lines: report('REVERT', id, 'FAIL', `the worktree still differs from its last commit: ${left.map(c => c.path).join(', ')}`) }
  } catch (e) {
    return { verdict: 'FAIL', lines: report('REVERT', id, 'FAIL', e.message) }
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
  return { verdict: 'DONE', lines: report('REVERT', id, 'DONE', `the fix worktree is back at ${wt.head.slice(0, 7)}`) }
}

// A committed repair, re-proven from its commit: the commit is still on a
// branch the run kept (the fix worktree's HEAD, or `branch`), the reproduction
// passes at it and fails at its parent. Returns {verdict: PASS|FAIL, reason}.
function recheckFix(stateDir, intake, id, sha, branch, opts, ran) {
  if (!git(intake.repo, ['cat-file', '-e', `${sha}^{commit}`]).ok) return { verdict: 'FAIL', reason: `the fix commit ${sha.slice(0, 7)} no longer exists` }
  const wt = fixWorktree(stateDir, intake)
  const onWorktree = !wt.error && git(intake.repo, ['merge-base', '--is-ancestor', sha, wt.head]).ok
  const onBranch = typeof branch === 'string' && /^[A-Za-z0-9._/-]+$/.test(branch) && git(intake.repo, ['rev-parse', '--verify', '-q', `refs/heads/${branch}`]).ok && git(intake.repo, ['merge-base', '--is-ancestor', sha, `refs/heads/${branch}`]).ok
  if (!onWorktree && !onBranch) return { verdict: 'FAIL', reason: `the fix commit ${sha.slice(0, 7)} is no longer on the fix worktree or ${branch || 'any kept branch'}` }
  const proof = reproFor(stateDir, id)
  if (proof.error) return { verdict: 'FAIL', reason: proof.error }
  if (!proof.repro) return { verdict: 'PASS', reason: 'the commit is kept; no reproduction proved this finding (the human approved it)' }
  const repro = proof.repro
  const parent = git(intake.repo, ['rev-parse', `${sha}^`]).stdout.trim()
  const work = join(stateDir, 'work', `${id}-refix`)
  try {
    const marker = markerFor(id)
    const fixed = runArm(intake.repo, { sha }, 'fixed', repro.testFile, repro.text, work, opts.timeoutMs || DEFAULT_TIMEOUT_MS, marker, ran)
    if (fixed.error || fixed.timedOut || fixed.exit !== 0) return { verdict: 'FAIL', reason: `at the fix commit the reproduction does not pass (${fixed.error || (fixed.timedOut ? 'timed out' : `exit ${fixed.exit}`)})` }
    const without = runArm(intake.repo, { sha: parent }, 'without', repro.testFile, repro.text, work, opts.timeoutMs || DEFAULT_TIMEOUT_MS, marker, ran)
    if (without.error || without.timedOut || without.exit === 0 || !without.marker) return { verdict: 'FAIL', reason: 'at the fix commit\'s parent the reproduction does not fail with its marker' }
    return { verdict: 'PASS', reason: 'the reproduction passes at the fix commit and fails at its parent' }
  } catch (e) {
    return { verdict: 'FAIL', reason: `the recheck failed: ${e.message}` }
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

const USAGE = 'usage: evidence.mjs repro|fix|adversarial|commit|revert <state dir> F<n> [--timeout-ms <ms>] | evidence.mjs recheck <state dir> [--timeout-ms <ms>]'
const COMMANDS = { repro, fix, adversarial, commit: (d, id) => commit(d, id), revert: (d, id) => revert(d, id) }

function main(argv) {
  const opts = {}
  const at = argv.indexOf('--timeout-ms')
  if (at >= 0) {
    const ms = Number(argv[at + 1])
    if (!Number.isInteger(ms) || ms <= 0) { console.error(USAGE); return 2 }
    opts.timeoutMs = ms
    argv = [...argv.slice(0, at), ...argv.slice(at + 2)]
  }
  const [cmd, given, id, ...rest] = argv
  // The sandbox and the ledger writes need an absolute state dir; a person or an agent often
  // types `.git/bughunt/<key>` from the repo root.
  const stateDir = given ? resolve(given) : given
  try {
    if (COMMANDS[cmd] && stateDir && ID.test(id || '') && !rest.length) {
      for (const l of COMMANDS[cmd](stateDir, id, opts).lines) console.log(l)
      return 0
    }
    if (cmd === 'recheck' && stateDir && id === undefined) {
      const { lines, files } = recheck(stateDir, opts)
      for (const l of [...files, ...lines]) console.log(l)
      return 0
    }
  } catch (e) {
    console.log(`EVIDENCE: ERROR ${e.message}`)
    return 1
  }
  console.error(USAGE)
  return 2
}

// Run as a command, also through the ~/.claude/skills symlink install.sh makes.
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  process.exitCode = main(process.argv.slice(2))
}
