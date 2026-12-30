// A link that a commit holds must not give a limited run the socket of a program outside it, also when that socket lies in
// the temporary folder (tmux keeps its own in /tmp/tmux-<uid>).
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { spawnSync } from 'node:child_process'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { test } from '../../../scripts/workflow-harness.mjs'
import { limitFiles, sandboxEnv, wrapIsolation } from '../skills/bughunt/evidence.mjs'
import { NO_ISOLATION } from './isolation.mjs'

// Whether this machine can make such mounts, asked without the code under test: a fault there must fail, not skip.
const MOUNTS = `mount -n -t tmpfs tmpfs /tmp && grep ' / / ' /proc/self/mountinfo | { read -r _ _ _ _ _ options _; mount -n -o "remount,bind,ro\${options#rw}" /; }`
const NO_LIMIT = NO_ISOLATION || (spawnSync('unshare', ['-cnpf', '--keep-caps', '--mount-proc', 'sh', '-c', MOUNTS]).status === 0
  ? false : 'this machine cannot make mounts read-only without root')

// Old kernels make no overlay in a user namespace. There such a folder comes back as it is.
const NO_OVERLAY = NO_LIMIT || (spawnSync('unshare', ['-cnpf', '--keep-caps', '--mount-proc', 'sh', '-c',
  'mount -n -t tmpfs tmpfs /tmp && mkdir /tmp/a /tmp/b /tmp/c && mount -n -t overlay -o lowerdir=/tmp/a:/tmp/b overlay /tmp/c']).status === 0
  ? false : 'this machine cannot make overlays without root')

const temporary = async work => {
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'shared-socket-')))
  try { return await work(root) } finally { fs.rmSync(root, { recursive: true, force: true }) }
}
const listen = async socket => {
  const server = createServer(client => client.on('error', () => {}).end())
  await new Promise((done, failed) => server.once('error', failed).listen(socket, done))
  return server
}
// What a limited run gets when it connects to a socket.
const connect = (files, own, socket) => {
  const script = `const client = require('net').connect(process.argv[1])
    client.on('connect', () => { console.log('connected'); client.destroy() }).on('error', error => console.log(error.code))`
  const [program, ...args] = wrapIsolation([process.execPath, '-e', script, socket], 20_000, files)
  // The kernel takes the connection, so the server of this process does not have to run.
  const result = spawnSync(program, args, { cwd: own, env: sandboxEnv(), encoding: 'utf8', timeout: 30_000 })
  assert.equal(result.status, 0, result.stdout + result.stderr)
  return result.stdout.trim()
}

await test('a socket in the temporary folder is out of reach when node_modules is a link to its folder', { skip: NO_LIMIT }, () => temporary(async root => {
  const own = join(root, 'export'), repo = join(root, 'repo'), service = join(root, 'service'), socket = join(service, 'default')
  for (const folder of [own, repo, service]) fs.mkdirSync(folder)
  const server = await listen(socket)
  try {
    fs.symlinkSync(service, join(repo, 'node_modules'))
    const { args, problem } = limitFiles([own], repo)
    assert.ok(args, problem)
    assert.equal(connect(args, own, socket), 'ENOENT')
  } finally { server.close() }
}))

await test('a repo in the temporary folder can hold a socket: the run is limited, and the socket leads nowhere', { skip: NO_OVERLAY }, () => temporary(async root => {
  const own = join(root, 'export'), repo = join(root, 'repo'), socket = join(repo, 'server.sock')
  for (const folder of [own, repo]) fs.mkdirSync(folder)
  const server = await listen(socket)
  try {
    const { args, problem } = limitFiles([own], repo)
    assert.ok(args, problem)
    assert.equal(connect(args, own, socket), 'ECONNREFUSED')
  } finally { server.close() }
}))

await test('a tool folder in the temporary folder is left out when it holds a socket, and one that comes later leads nowhere', { skip: NO_OVERLAY }, () => temporary(async root => {
  const own = join(root, 'export'), repo = join(root, 'repo'), tools = join(root, 'tools'), socket = join(tools, 'late.sock'), PATH = process.env.PATH
  for (const folder of [own, repo, tools]) fs.mkdirSync(folder)
  let server
  try {
    process.env.PATH += delimiter + tools
    const { args, problem } = limitFiles([own], repo)
    assert.ok(args, problem)
    server = await listen(socket)
    assert.equal(connect(args, own, socket), 'ECONNREFUSED', 'made after the look at the folder')
    assert.equal(connect(limitFiles([own], repo).args, own, socket), 'ENOENT', 'there at the look')
  } finally { process.env.PATH = PATH; server?.close() }
}))
