// The home folder can lie in the repo. Then a commit can make ~/.local/state a link to any folder, and that link must not
// choose which folder becomes an empty private one: an empty /usr breaks the limit, and the run would go on without it.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from '../../../scripts/workflow-harness.mjs'
import { limitFiles } from '../skills/bughunt/evidence.mjs'
import { privateFilesArgs } from '../skills/bughunt/private-files.mjs'
import { NO_ISOLATION } from './isolation.mjs'

// Whether this machine can make such mounts, asked without the code under test: a fault there must fail, not skip.
const MOUNTS = `mount -n -t tmpfs tmpfs /tmp && grep ' / / ' /proc/self/mountinfo | { read -r _ _ _ _ _ options _; mount -n -o "remount,bind,ro\${options#rw}" /; }`
const NO_LIMIT = NO_ISOLATION || (spawnSync('unshare', ['-cnpf', '--keep-caps', '--mount-proc', 'sh', '-c', MOUNTS]).status === 0
  ? false : 'this machine cannot make mounts read-only without root')

for (const [name, folder] of [['the repo', '.'], ['a folder in the repo', 'home']]) await test(`a link that a commit holds at ~/.local/state does not lift the limit when the home folder is ${name}`, { skip: NO_LIMIT }, () => {
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'private-files-home-'))), HOME = process.env.HOME
  try {
    const own = join(root, 'export'), repo = join(root, 'repo'), home = join(repo, folder)
    for (const path of [own, join(home, '.local')]) fs.mkdirSync(path, { recursive: true })
    process.env.HOME = home
    const before = limitFiles([own], repo)
    assert.ok(before.args, `the same folders without the link: ${before.problem}`)

    fs.symlinkSync('/usr', join(home, '.local', 'state'))
    const { args, problem } = limitFiles([own], repo)
    assert.ok(args, `BUGHUNT-F12 a committed link from ~/.local/state to /usr lifts the file limit: ${problem}`)
  } finally {
    if (HOME === undefined) delete process.env.HOME; else process.env.HOME = HOME
    fs.rmSync(root, { recursive: true, force: true })
  }
})

// Every path that privateFilesArgs takes from the machine, when it lies in the repo and a commit made it a link. A name in
// capitals is a variable that leads to the path; `at` is where the link is when the variable leads to a folder above it.
const HOME_PATHS = ['.local/state', '.local', '.cache', '.npm', '.yarn/berry', '.bun/install/cache', 'go/pkg/mod', '.local/share/pnpm/store']
const VARIABLES = [['HOME'], ['TMPDIR'], ['PATH'], ['PATH', 'bin'], ['PATH', 'store'], ['PNPM_HOME', 'store'], ['XDG_DATA_HOME', 'pnpm/store'], ['GOCACHE'], ['GOMODCACHE'], ['GOPATH'], ['GOPATH', 'pkg/mod'],
  ...['NODE_PATH', 'GOROOT', 'PYTHONPATH', 'PYTHONHOME', 'VIRTUAL_ENV', 'CONDA_PREFIX', 'JAVA_HOME', 'CARGO_HOME', 'RUSTUP_HOME'].map(name => [name])]
const CASES = [...HOME_PATHS.map(at => ['HOME', at]), ...VARIABLES]
await test('no link that a commit holds chooses a folder for a run, whatever path of the machine leads to it', () => {
  // The same link outside the repo is the user's own and counts, which shows that the case does reach the path.
  for (const [name, at = ''] of CASES) for (const holder of ['repo', 'user']) {
    const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'private-files-link-'))), before = process.env[name]
    try {
      const own = join(root, 'export'), repo = join(root, 'repo'), chosen = join(root, holder, 'chosen'), outside = join(root, 'outside'), link = join(chosen, at)
      for (const path of [own, repo, join(outside, 'state'), dirname(link)]) fs.mkdirSync(path, { recursive: true })
      if (at === 'store') fs.writeFileSync(join(chosen, 'pnpm'), '') // a folder of PATH counts for pnpm when it holds pnpm
      fs.symlinkSync(outside, link)
      process.env[name] = name === 'PATH' ? `${at === 'bin' ? link : chosen}:${before}` : chosen
      const reached = privateFilesArgs([own], repo).args.some(path => path === outside || path.startsWith(outside + '/'))
      assert.equal(reached, holder === 'user', `${name} ${at}, held by the ${holder}`)
    } finally {
      if (before === undefined) delete process.env[name]; else process.env[name] = before
      fs.rmSync(root, { recursive: true, force: true })
    }
  }
})
