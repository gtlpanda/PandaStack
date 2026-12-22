import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

// Reviewed executable files at b28532e. Validate before loading retention or launching Bash.
const pins = {
  'capture-owner.sh': '9ee962022bd7a90b366c4a73331413d77fb33a9a9cf1f033fb95ab554a8465a9',
  'retention.sh': '31908db3286f76719c525b244fe592d5fce14e0b912eaed4b2b293202d32c054',
  'verify.sh': '15dbc47220f5bb7416e58b8a184640cdd53de9f489c960f4d9263bf040191e74',
  'packages.mjs': 'afedf53c53b75fde6314ba84e2255a6af596a2f8bfae704b0628aa25ae1aa1da',
  'retention.mjs': '6540ac516a8ccbaf0b1d6e50f3bd7bbca27c7105723c56a998402dbef6fc6bdb',
  'scope-record.mjs': '6f0d22df495569bc769e79b6b70b8caacbfecf15dfca3c73de1920959c350d6a',
}
function requireValid(ok) {
  if (!ok) throw Error('Invalid host verification')
}
const inside = (path, root) => path === root || path.startsWith(root + '/')
const digest = bytes => createHash('sha256').update(bytes).digest('hex')

export function checkKit(root, repo) {
  requireValid(root === resolve(import.meta.dirname, '../../../..') && realpathSync(repo) === repo &&
    !inside(root, repo) && !inside(repo, root))
  for (const [file, sha] of Object.entries(pins)) {
    const path = join(root, 'core/skills/verify', file)
    requireValid(realpathSync(path) === path && lstatSync(path).isFile() && digest(readFileSync(path)) === sha)
  }
  return digest(JSON.stringify(pins))
}

function launch(script, repo, env, deadline, signal) {
  return new Promise((accept, reject) => {
    signal?.throwIfAborted()
    const ms = deadline - Date.now()
    requireValid(ms > 0)
    const child = spawn('/bin/bash', [script, repo], { cwd: repo, env, stdio: ['ignore','pipe','pipe'] })
    const chunks = []
    let stopped = false, cleanup
    function stop() {
      if (stopped) return
      stopped = true
      child.kill('SIGKILL')
      cleanup = setTimeout(() => {
        child.stdout.destroy()
        child.stderr.destroy()
        child.unref()
        reject(Object.assign(Error('Verifier cleanup uncertain'), { uncertain: true }))
      }, 500)
    }
    const timer = setTimeout(stop, ms)
    signal?.addEventListener('abort', stop, { once: true })
    child.on('error', stop)
    for (const stream of [child.stdout, child.stderr]) {
      let bytes = 0
      stream.on('error', stop)
      stream.on('data', chunk => {
        bytes += chunk.length
        if (bytes > 1048576) stop()
        else if (stream === child.stdout) chunks.push(chunk)
      })
    }
    child.once('close', code => {
      clearTimeout(timer)
      clearTimeout(cleanup)
      signal?.removeEventListener('abort', stop)
      if (stopped || (code !== 0 && code !== 1)) reject(Error('Verifier failed'))
      else accept({ code, stdout: Buffer.concat(chunks).toString() })
    })
  })
}

// Only the fixed command vocabulary can reach a prompt. Never forward log lines.
const commands = {
  'repo:test': 'scripts/test.sh', 'repo:validate': 'scripts/validate.sh',
  'go:fmt': 'gofmt -l . (fails if any file is listed)', 'go:vet': 'go vet ./...', 'go:test': 'go test ./...',
  'tf:fmt': 'terraform fmt -check -recursive', 'tf:validate': 'terraform validate', 'tf:tflint': 'tflint --recursive',
  'node:tsc': 'node_modules/.bin/tsc --noEmit -p tsconfig.json', 'py:ruff': 'ruff check .',
}
function command(label, shown, repo) {
  if (Object.hasOwn(commands, label) && commands[label] === shown) return shown
  if (label === 'repo:test' && shown.startsWith('verify subproject ' + repo + '/')) return 'verify subproject'
  if (/^(npm|pnpm|yarn|bun) run (lint|typecheck|test)( -- --no-file-parallelism)?$/.test(shown) &&
      label === 'node:' + shown.split(' ')[2]) return shown
  if (/^(python3? -m|uv run) (pytest -q|mypy \.)$/.test(shown) && label === 'py:' + shown.split(' ')[2]) return shown
  throw Error('Unrecognized summary')
}

function decode({ stdout, code }, repo, evidence, verifyManifest) {
  const lines = stdout.trimEnd().split('\n')
  const markers = lines.filter(line => line.startsWith('VERIFY_EVIDENCE: '))
  requireValid(markers.length && new Set(markers).size === markers.length)
  const manifest = markers.at(-1).slice('VERIFY_EVIDENCE: '.length)
  requireValid(manifest.startsWith(evidence + '/') && /^run[.-][\w-]+\/manifest\.json$/.test(manifest.slice(evidence.length + 1)))
  const ref = verifyManifest(evidence, manifest)
  requireValid(ref.complete)
  const { steps, children = [] } = JSON.parse(readFileSync(manifest))
  const nested = new Set(children.map(child => 'VERIFY_EVIDENCE: ' + join(dirname(manifest), child.path)))
  requireValid(markers.slice(0, -1).every(marker => nested.has(marker)))
  const rows = lines.slice(lines.indexOf(markers.at(-1)) + 1)
  requireValid(rows.shift() === '')
  const verdict = code === 0 ? 'PASS' : 'FAIL'
  requireValid(rows.pop() === 'VERIFY: ' + verdict)
  if (rows.at(-1) === '  capture: direct (no /proc on this platform: steps ran without process-group ownership)') rows.pop()
  requireValid(rows.length === steps.length && steps.some(s => /(:test|:pytest|^repo:validate|^tf:validate)$/.test(s.label)))
  const failures = []
  const block = steps.map(({ label, exitCode: exit, log }, i) => {
    const prefix = '  [' + exit + '] '
    requireValid(exit >= 0 && exit < 125 && rows[i].startsWith(prefix))
    const step = command(label, rows[i].slice(prefix.length), repo)
    if (exit) {
      const text = readFileSync(join(dirname(manifest), log.path), 'utf8')
      const first = text.match(/^.*(?:fail|error|not ok).*$/im)?.[0].slice(0, 512) || label
      const key = digest(first.replace(/\/\S+|\d+/g, '_')).slice(0, 16)
      failures.push({ step, exit, error_key: key, excerpt: step + ' exited ' + exit + ' (diagnostic ' + key + ')' })
    }
    return prefix + step
  })
  requireValid(Boolean(failures.length) === Boolean(code))
  requireValid(block.filter(step => step.endsWith(' verify subproject')).length === children.length)
  if (!code) for (const child of children) {
    const doc = JSON.parse(readFileSync(join(dirname(manifest), child.path)))
    requireValid(doc.steps.length && doc.steps.every(s => s.exitCode === 0))
  }
  return { ref, result: { verdict, verify_block: [...block, 'VERIFY: ' + verdict].join('\n'), failures } }
}

function toolPath(repo) {
  const dirs = []
  for (const entry of process.env.PATH.split(':')) {
    requireValid(isAbsolute(entry))
    try {
      const path = realpathSync(entry)
      requireValid(!inside(path, repo) && !path.includes(':') && statSync(path).isDirectory())
      dirs.push(path)
    } catch (error) { if (error.code !== 'ENOENT') throw error }
  }
  requireValid(dirs.length)
  return dirs.join(':')
}

export async function runVerification({ root, repo, runDir, callId, signal, deadlineMs }) {
  const deadline = Math.min(Date.now() + 1200000, deadlineMs - 1000)
  signal?.throwIfAborted()
  const kit = checkKit(root, repo)
  const dir = join(root, 'core/skills/verify')
  const { verifyManifest } = await import(pathToFileURL(join(dir, 'retention.mjs')).href)
  requireValid(isAbsolute(tmpdir()))
  // A HOME under a system temp root would give guard checks the wrong
  // writable-path policy. HOME and TMPDIR must also be siblings.
  const parent = realpathSync(runDir)
  for (const temp of ['/tmp', '/private/tmp', realpathSync('/tmp'), realpathSync(tmpdir())]) {
    requireValid(!inside(parent, temp))
  }
  const PATH = toolPath(repo)
  const evidence = mkdtempSync(join(runDir, 'dev-evidence-'))
  const scratch = mkdtempSync(join(parent, 'dev-scratch-'))
  try {
    const env = { PATH, HOME: mkdtempSync(join(scratch, 'home-')), TMPDIR: mkdtempSync(join(scratch, 'tmp-')),
      VERIFY_EVIDENCE_DIR: evidence }
    const output = await launch(join(dir, 'verify.sh'), repo, env, deadline, signal)
    const { ref, result } = decode(output, repo, evidence, verifyManifest)
    requireValid(Date.now() < deadline && !signal?.aborted)
    writeFileSync(join(runDir, 'verify-' + callId + '.json'), JSON.stringify({ kit, evidence, ref, result }),
      { flag: 'wx', mode: 0o600 })
    return result
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}
