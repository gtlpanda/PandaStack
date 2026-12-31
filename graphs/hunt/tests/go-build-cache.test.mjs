// `go` runs nothing without a build cache that it can write: GOCACHE, or .cache/go-build in the home folder. A Go
// reproduction must get one, also when the home folder is read-only to the run.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { test, REPO } from '../../../scripts/workflow-harness.mjs'
import { NO_ISOLATION } from './isolation.mjs'

const skill = join(REPO, 'graphs/hunt/skills/bughunt')
const put = (file, text, mode) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text, { mode }) }
const run = (command, args) => {
  const result = spawnSync(command, args, { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stdout + result.stderr)
  return result.stdout.trim()
}

// Stands in for the Go toolchain, so the test needs none. Like the real one it chooses its cache folder from GOCACHE or
// HOME, makes it when it is missing, and stops before any test when it cannot. Its "test" is a look at the source.
const go = `#!/bin/sh
cache=\${GOCACHE:-$HOME/.cache/go-build}
case "$1" in
  version) echo 'go version go1.24.0 linux/amd64'; exit 0;;
  env) echo "$cache"; exit 0;;
  test) ;;
  *) echo "go $1: unknown command" >&2; exit 2;;
esac
mkdir -p "$cache/00" && : > "$cache/00/entry" || { echo "failed to initialize build cache at $cache" >&2; exit 1; }
if grep -q 'a - b' "$2/sum.go"; then echo '--- FAIL: TestSum: BUGHUNT-F1 sum subtracts'; exit 1; fi
echo "ok $2"
`

await test('a Go reproduction can write its build cache', { skip: NO_ISOLATION }, () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'go-build-cache-')))
  try {
    // The home folder holds the tool and the repo, and has no build cache yet. Because its bin is on the PATH, a limited
    // run sees it as it sees a real home folder: there, and read-only.
    const home = join(root, 'home'), repo = join(home, 'repo')
    put(join(home, 'bin/go'), go, 0o755)
    mkdirSync(repo)
    const git = (...args) => run('git', ['-C', repo, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', ...args])
    git('init', '-q', '-b', 'main')
    put(join(repo, 'go.mod'), 'module fixture\n\ngo 1.24\n')
    put(join(repo, 'pkg/sum.go'), 'package pkg\n\nfunc Sum(a, b int) int { return a + b }\n')
    git('add', '.'); git('commit', '-qm', 'base'); git('checkout', '-q', '-b', 'feature')
    put(join(repo, 'pkg/sum.go'), 'package pkg\n\nfunc Sum(a, b int) int { return a - b }\n')
    git('add', '.'); git('commit', '-qm', 'feature')

    const state = dirname(run(process.execPath, [join(skill, 'intake.mjs'), repo]).split('\n')[0])
    put(join(state, 'repro/F1/repro.json'), '{"test_file":"pkg/sum_test.go"}')
    put(join(state, 'repro/F1/files/pkg/sum_test.go'), `package pkg

import "testing"

func TestSum(t *testing.T) {
	if Sum(2, 2) != 4 {
		t.Fatal("BUGHUNT-F1 sum subtracts")
	}
}
`)
    const env = { ...process.env, HOME: home, PATH: join(home, 'bin') + delimiter + process.env.PATH }
    delete env.GOCACHE
    const result = spawnSync(process.execPath, [join(skill, 'evidence.mjs'), 'repro', state, 'F1'], { encoding: 'utf8', env })
    const { runs } = JSON.parse(readFileSync(join(state, 'evidence/F1.json'), 'utf8'))
    assert.equal(result.stdout.trim().split('\n').at(-1), 'EVIDENCE: REPRODUCED F1',
      `go test has no build cache that it can write, so a real reproduction gets no verdict\n${runs.map(({ arm, tail }) => `${arm}: ${tail}\n`).join('')}${result.stdout}${result.stderr}`)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
