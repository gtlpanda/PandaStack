// Observe ordinary filesystem operations inside the macOS run-record child.
import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import fs from 'node:fs'
import { registerHooks, syncBuiltinESMExports } from 'node:module'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { NO_LINUX_STORES } from '../scripts/workflow-harness.mjs'

export const NO_RUN_RECORDS = process.platform === 'darwin' ? false : NO_LINUX_STORES
const storeUrl = new URL('../core/skills/run-records/store.mjs', import.meta.url)
const storeScript = fileURLToPath(storeUrl)

export function foldsCase(directory) {
  const probe = fs.mkdtempSync(join(directory, 'case-'))
  try {
    fs.writeFileSync(join(probe, 'Probe'), '', { flag: 'wx' })
    try { return fs.statSync(join(probe, 'probe')).isFile() }
    catch (error) { if (error.code === 'ENOENT') return false; throw error }
  } finally { fs.rmSync(probe, { recursive: true, force: true }) }
}

export function traceRunStore(work, faults = []) {
  const start = `import { installTrace } from ${JSON.stringify(import.meta.url)}
    installTrace(${JSON.stringify(faults)})`
  const preload = 'data:text/javascript,' + encodeURIComponent(start)
  const spawn = childProcess.spawnSync
  const results = []
  try {
    childProcess.spawnSync = (binary, args, options) => {
      if (binary !== process.execPath || args[0] !== storeScript) return spawn(binary, args, options)
      const child = spawn(binary, ['--import', preload, ...args], {
        ...options, stdio: ['pipe', 'pipe', 'pipe', 'pipe']
      })
      results.push({ child, detached: options.detached })
      return child
    }
    syncBuiltinESMExports()
    work()
  } finally {
    childProcess.spawnSync = spawn
    syncBuiltinESMExports()
  }
  assert.ok(results.length, 'the run store launched its real Node child')
  return results.flatMap(({ child, detached }) => {
    assert.equal(detached, true, 'the record child leaves the terminal’s foreground process group')
    assert.ifError(child.error)
    assert.equal(child.status, 0, child.stderr)
    const { active, trace } = JSON.parse(child.output[3])
    assert.deepEqual(active, [], 'every retained descriptor closed in the run store')
    return trace
  })
}

export function installTrace(faults) {
  let bypass = false
  // Exercise the real child entry point with the metadata available on Node 24.0.
  registerHooks({
    load(url, context, nextLoad) {
      // Older Node releases close their own module-source descriptors through fs.
      const prior = bypass
      bypass = true
      try {
        const loaded = nextLoad(url, context)
        if (url !== storeUrl.href) return loaded
        return { ...loaded, source: 'delete import.meta.main;\n' + Buffer.from(loaded.source).toString('utf8') }
      } finally { bypass = prior }
    }
  })

  const names = ['openSync', 'closeSync', 'readFileSync', 'writeFileSync', 'mkdirSync',
    'fsyncSync', 'linkSync', 'unlinkSync', 'readdirSync', 'statSync']
  const saved = Object.fromEntries(names.map(name => [name, fs[name]]))
  const descriptors = new Map()
  const trace = []
  let linked = false
  for (const name of names) fs[name] = (...args) => {
    if (bypass) return saved[name](...args)
    if (args[0] instanceof URL ||
        (['readFileSync', 'writeFileSync'].includes(name) && !descriptors.has(args[0]))) {
      bypass = true
      try { return saved[name](...args) } finally { bypass = false }
    }
    const path = typeof args[0] === 'number' ? descriptors.get(args[0]) : resolve(args[0])
    const entry = { name, args, path }
    trace.push(entry)
    const fault = faults.find(f => f.name === name && (!f.path || f.path === path) &&
      (!f.temp || (path && basename(path).startsWith('.tmp-'))) && (!f.afterLink || linked))
    const fail = () => {
      entry.injected = fault.code
      throw Object.assign(new Error('PRIVATE injected I/O failure'), { code: fault.code })
    }
    if (fault && !fault.afterClose) fail()
    const value = saved[name](...args)
    if (name === 'openSync') {
      descriptors.set(value, path)
      entry.dir = fs.fstatSync(value).isDirectory()
      entry.fd = value
    }
    if (name === 'closeSync') assert.ok(descriptors.delete(args[0]), 'descriptor is closed exactly once')
    if (name === 'linkSync') linked = true
    if (fault?.afterClose) fail()
    return value
  }
  syncBuiltinESMExports()
  process.on('exit', () => saved.writeFileSync(3, JSON.stringify({ active: [...descriptors], trace })))
}
