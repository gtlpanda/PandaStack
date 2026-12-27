import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { registerHooks, syncBuiltinESMExports } from 'node:module'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { markerFor } from '../../hunt/skills/bughunt/evidence.mjs'
import { probeFixture, renderFixtureTest } from '../optional/site-qa/fixture-browser.mjs'
import { baseLine, headLine } from '../optional/site-qa/fixture-finding.mjs'
import { loadFixture } from '../optional/site-qa/fixture-loader.mjs'
const turn = () => new Promise(resolve => setImmediate(resolve))
const marker = markerFor('F1'), executable = '/fixture/fake chromium'
const expiry = { message: 'Fixture deadline expired' }
const noLaunch = 'const chromium = { launches: 0, launch() { this.launches++; throw Error("unexpected launch") } }'
const home = '<!doctype html><link rel="icon" href="data:,"><a href="/help">Help</a>', help = '<!doctype html><p>Help response</p>'
const routes = [['/', 'GET', 200, home], ['/help', 'GET', 200, help], ['/help', 'GET', 404, help],
  ['/other', 'GET', 403, ''], ['/?q', 'GET', 403, ''], ['/help?q', 'GET', 403, ''], ['/help', 'POST', 405, '']]
const keys = ['chromium', 'close', 'deadline', 'origin']
const handler = `export default async (req, res) => {
  globalThis.fixtureHelpCalls?.push(req.url)
  const failure = req.headers['x-failure']; if (failure === 'before') throw Error()
  if (failure) { res.writeHead(200).flushHeaders(); if (failure === 'after') throw Error(); return }
  res.writeHead(Number(req.headers['x-status'] ?? 200), {'Content-Type':'text/html'}).end(${JSON.stringify(help)})
}`
const producer = () => Object.fromEntries(['entered', 'release', 'settled'].map(key => [key, Promise.withResolvers()]))
const gatedModule = body => `const gate = globalThis.fixtureImportGate; gate.entered.resolve()
try { await gate.release.promise; ${body} } finally { gate.settled.resolve() }`
function workspace(t) {
  const root = mkdtempSync(join(tmpdir(), 'fixture # ')), cwd = process.cwd()
  t.after(() => { process.chdir(cwd); rmSync(root, { recursive: true, force: true }) })
  return root
}
function fixture(root, name, { source = handler, playwright = noLaunch + '; export { chromium }', entry = 'entry.mjs' } = {}) {
  const cwd = join(root, name), pkg = join(cwd, 'node_modules', 'playwright')
  mkdirSync(playwright === false ? cwd : pkg, { recursive: true })
  if (source !== false) writeFileSync(join(cwd, 'help.mjs'), source)
  if (playwright === false) return cwd
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({ main: entry }))
  writeFileSync(join(pkg, entry), playwright)
  return cwd
}
function intercept(t, createServer) {
  const original = http.createServer
  http.createServer = createServer; syncBuiltinESMExports()
  t.after(() => { http.createServer = original; syncBuiltinESMExports() })
}
function timers(t) {
  const live = new Map(), armed = []
  t.mock.method(globalThis, 'setTimeout', (fire, ms) => { armed.push(ms); live.set(fire, ms); return fire })
  t.mock.method(globalThis, 'clearTimeout', fire => live.delete(fire))
  return { live, armed, expire: ms => [...live].find(([, delay]) => delay === ms)[0]() }
}
function child(cwd, args, code) {
  const { NODE_TEST_CONTEXT, ...env } = process.env
  const { status, signal, error, stdout, stderr } = spawnSync(process.execPath, args, { cwd, env, encoding: 'utf8', timeout: 15000 })
  assert.deepEqual([status, signal, error?.code], [code, null, undefined], stdout + stderr + (error?.message ?? ''))
  return stdout + stderr
}
test('every fixture page declares an empty icon, so the browser requests nothing else', async t => {
  // Chromium fetches /favicon.ico around the request policy when a page names no icon.
  const root = workspace(t)
  for (const [name, source, status] of [['base', baseLine, 200], ['regression', headLine, 404]]) {
    process.chdir(fixture(root, name, { source: source + '\n' }))
    const served = await loadFixture()
    try {
      for (const [path, expected] of [['/', 200], ['/help', status]]) {
        const response = await fetch(served.origin + path), body = await response.text()
        assert.deepEqual([response.status, response.headers.get('content-type')], [expected, 'text/html'], name + path)
        assert.ok(body.startsWith('<!doctype html><link rel="icon" href="data:,">'), name + path + ': ' + body)
      }
    } finally { await served.close() }
  }
})
test('setup rejects invalid fixture modules and listen failures, clearing its timer', async t => {
  const root = workspace(t), clock = timers(t), server = new EventEmitter(); fixture(root, '.')
  const imports = [], loaderUrl = new URL('../optional/site-qa/fixture-loader.mjs', import.meta.url).href
  const hooks = registerHooks({ resolve(specifier, context, next) {
    if (context.parentURL === loaderUrl && specifier.startsWith('node:')) imports.push([...clock.live.values()])
    return next(specifier, context)
  } }); t.after(() => hooks.deregister())
  let mode, creations = 0
  intercept(t, () => { creations++; return server })
  server.listen = () => {
    const error = Error(marker + ' private detail')
    if (mode === 'throw') throw error
    server.emit('error', error)
  }
  for (const [name, options] of [['no handler', { source: false }], ['bad handler', { source: 'export default 1' }],
    ['no local package', { playwright: false }], ['bad chromium', { playwright: 'export const chromium = {}' }],
    ['throw', {}], ['event', {}]]) {
    mode = name; process.chdir(fixture(root, name, options))
    await assert.rejects(probeFixture(executable, loadFixture), { message: 'Fixture browser setup failed' }, name)
    const expected = name === 'event' ? 2 : Number(name === 'throw')
    assert.deepEqual([creations, clock.live.size, server.eventNames()], [expected, 0, []], name)
  }
  assert.deepEqual(clock.armed, Array(6).fill(5000))
  assert.deepEqual(imports[0], [5000], 'deadline at first import')
})
test('imported loader serves exact routes and closes active HTTP connections', { timeout: 8000 }, async t => {
  process.chdir(fixture(workspace(t), 'direct', { entry: 'entry.cjs', playwright: noLaunch + '; module.exports = { chromium }' }))
  const loaded = await loadFixture(), { origin, close } = loaded; t.after(close)
  assert.deepEqual([Object.keys(loaded).sort(), loaded.chromium.launches], [keys, 0])
  assert.match(origin, /^http:\/\/127\.0\.0\.1:[1-9]\d*$/)
  globalThis.fixtureHelpCalls = []; t.after(() => { delete globalThis.fixtureHelpCalls })
  for (const [path, method, code, body] of routes) {
    const response = await fetch(origin + path, { method, headers: { 'x-status': String(code) } })
    assert.deepEqual([response.status, await response.text()], [code, body], method + ' ' + path)
    if (body) assert.equal(response.headers.get('content-type'), 'text/html')
  }
  assert.deepEqual(globalThis.fixtureHelpCalls, ['/help', '/help'])
  const request = value => fetch(origin + '/help', { headers: { 'x-failure': value }, signal: AbortSignal.timeout(2000) })
  const failed = await request('before'); assert.deepEqual([failed.status, await failed.text()], [500, ''])
  await assert.rejects(async () => (await request('after')).text(), /fetch failed|terminated/)
  const connect = () => createConnection(Number(new URL(origin).port), '127.0.0.1')
  const socket = connect(); t.after(() => socket.destroy())
  socket.write('GET /help HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Failure: hold\r\n\r\n'); await once(socket, 'data')
  const disconnected = once(socket, 'close'), closing = close()
  assert.equal(close(), closing); await Promise.all([closing, disconnected])
  const newSocket = connect(); t.after(() => newSocket.destroy())
  await assert.rejects(once(newSocket, 'connect'), { code: 'ECONNREFUSED' }); await close()
})
function checkRendered(t, controlled) {
  const root = workspace(t), rendered = join(root, 'rendered.mjs')
  writeFileSync(rendered, renderFixtureTest(executable, loadFixture))
  const browser = `import { Server } from 'node:http'
    ${controlled ? `
    Server.prototype.listen = function () {
      globalThis.fetch = url => new Promise(resolve => {
        let status
        const response = { writeHead(code) { status = code; return this }, end(body) { resolve({ status, text: () => body }) } }
        this.emit('request', { url: new URL(url).pathname, method: 'GET', headers: {} }, response)
      })
      this.emit('listening')
    }
    Server.prototype.address = () => ({ port: 43210 })
    Server.prototype.close = function (done) { this.emit('close'); done() }` : ''}
    const close = Server.prototype.close
    Server.prototype.close = function (done) { return close.call(this, error => { console.log('fixture closed'); done?.(error) }) }
    let links
    const page = { async goto(url) {
      const res = await fetch(url), body = await res.text()
      if (new URL(url).pathname === '/') links = Array.from(body.matchAll(/href="([^"]+)"/g), m => new URL(m[1], url).href)
      return { status: () => res.status }
    }, evaluate: () => links }
    const context = { route() {}, routeWebSocket() {}, newPage: () => page, close() {} }
    export const chromium = { launch: () => ({ newContext: () => context, close() {} }) }`
  for (const status of ['missing', 200, 404]) {
    const cwd = fixture(root, String(status), { source: handler.replace('?? 200', '?? ' + (status === 404 ? 404 : 200)),
      playwright: status === 'missing' ? false : browser })
    const output = child(cwd, ['--test', rendered], status === 200 ? 0 : 1)
    assert.deepEqual([output.includes(marker), output.includes('fixture closed')], [status === 404, status !== 'missing'], output)
    if (status === 404) assert.ok(output.indexOf('fixture closed') < output.indexOf(marker), output)
    if (status === 'missing') assert.match(output, /Fixture browser setup failed/)
  }
}
test('controlled HTTP exercises the actual rendered loader through shutdown', t => checkRendered(t, true))
test('rendered loader marks only HTML 404 after shutdown', t => checkRendered(t, false))
test('a final import that settles after setup expiry cannot create a server', async t => {
  const clock = timers(t), pending = globalThis.fixtureImportGate = producer()
  t.after(() => { pending.release.resolve(); delete globalThis.fixtureImportGate })
  const cwd = fixture(workspace(t), 'stalled', { playwright: gatedModule('') + '\n' + noLaunch + '; export { chromium }' }); process.chdir(cwd)
  let creations = 0
  intercept(t, () => { creations++; throw Error('server creation after expiry') })
  const rejected = assert.rejects(loadFixture(), expiry); await pending.entered.promise
  assert.deepEqual(clock.armed, [5000])
  clock.expire(5000); await rejected
  pending.release.resolve(); await pending.settled.promise
  await import(pathToFileURL(join(cwd, 'node_modules/playwright/entry.mjs'))); await turn()
  assert.deepEqual([creations, clock.live.size], [0, 0])
})
test('setup owns pending, bound and late listeners and deadlines clear their own timers', async t => {
  const root = workspace(t), clock = timers(t)
  let create
  intercept(t, callback => create(callback))
  globalThis.fixtureHelpCalls = []; t.after(() => { delete globalThis.fixtureHelpCalls })
  for (const order of ['pending', 'bound', 'committed', 'ready']) {
    process.chdir(fixture(root, order))
    const started = Promise.withResolvers(), server = new EventEmitter(), trace = []
    let socket, finish, signal, dispatch
    create = callback => { dispatch = callback; return server }; server.address = () => ({ port: 43210 })
    server.listen = options => {
      assert.deepEqual([options.host, options.port], ['127.0.0.1', 0])
      signal = options.signal
      if (order === 'bound') signal.addEventListener('abort', () => server.close(), { once: true })
      if (order === 'committed') trace.push('committed')
      started.resolve()
    }
    const bind = () => {
      if (order === 'pending' && signal.aborted) { trace.push('cancelled'); server.emit('close'); return }
      server.listening = socket = true
      trace.push('listener and socket acquired')
    }
    server.close = done => { server.listening = false; finish = done; trace.push('listener closed') }
    server.closeAllConnections = () => { socket = false; trace.push('socket disposed'); server.emit('close'); finish() }
    let published = false
    const loading = loadFixture().then(result => { published = true; return result })
    const rejected = order === 'ready' ? null : assert.rejects(loading, expiry); await started.promise
    const [setupErrorObserver] = server.listeners('error')
    if (order !== 'pending' && order !== 'committed') bind()
    await turn()
    assert.deepEqual([published, [...clock.live.values()]], [false, [5000]], order)
    if (rejected) {
      clock.expire(5000); await rejected; trace.push('load rejected')
      if (order === 'committed') server.emit('error', Object.assign(Error(), { code: 'ERR_SERVER_NOT_RUNNING' }))
      if (order !== 'bound') bind()
    }
    if (order === 'committed') for (const url of ['/', '/help']) {
      let destroyed = false
      const req = { url, method: 'GET', headers: {}, destroy() { destroyed = true } }
      const res = { writeHead: () => assert.fail('inactive fixture responded') }
      await dispatch(req, res)
      assert.deepEqual([signal.aborted, destroyed], [true, true], url)
      for (const event of ['checkContinue', 'checkExpectation', 'connect']) {
        destroyed = false
        server.emit(event, req, event === 'connect' ? req : res)
        assert.equal(destroyed, true, event + ' while inactive')
      }
    }
    server.emit('listening'); await turn()
    if (!rejected) {
      const loaded = await loading, { deadline, close, chromium } = loaded
      assert.notEqual(server.listeners('error')[0], setupErrorObserver)
      assert.deepEqual(Object.keys(loaded).sort(), keys)
      assert.equal(loaded.origin, 'http://127.0.0.1:43210')
      for (const [url, method, status, body, event] of [...routes, ['/help', 'POST', 405, '', 'checkContinue'],
        ['/other', 'GET', 403, '', 'checkContinue'], ['/help', 'GET', 200, help, 'checkExpectation'],
        ['/help', 'POST', 405, '', 'checkExpectation'], ['/help', 'CONNECT', 405, '', 'connect']]) {
        let result, destroyed = false
        const req = { method, url, headers: { 'x-status': String(status) } }
        const res = { writeHead(code, headers) { this.code = code; this.type = headers?.['Content-Type']; return this },
          end(text = '') { result = [this.code, text, this.type] } }
        const tunnel = { on() { return this }, destroy() { destroyed = true }, end(raw, done) {
          const [head, text] = raw.split('\r\n\r\n')
          result = [Number(head.split(' ')[1]), text, undefined]; done()
        } }
        if (event) server.emit(event, req, event === 'connect' ? tunnel : res)
        else await dispatch(req, res)
        assert.deepEqual(result, [status, body, body ? 'text/html' : undefined], [event, method, url].join(' '))
        if (event === 'connect') assert.equal(destroyed, true)
      }
      assert.deepEqual(globalThis.fixtureHelpCalls, Array(3).fill('/help'))
      const slow = Promise.withResolvers(), expired = assert.rejects(deadline(7, () => slow.promise), expiry)
      const bad = () => { throw Error('operation failed') }
      for (const [ms, run] of [[8, bad], [9, async () => bad()]]) await assert.rejects(deadline(ms, run), /operation failed/)
      assert.deepEqual([await deadline(10, () => 42), chromium.launches], [42, 0])
      assert.deepEqual([...clock.live.values()], [7])
      clock.expire(7); await expired; slow.resolve(42)
      const fault = Error('server failed after readiness')
      server.emit('error', fault)
      assert.equal(server.listening, false, 'runtime error initiates shutdown')
      await assert.rejects(close(), error => error === fault)
    }
    const acquired = ['listener and socket acquired'], disposed = ['listener closed', 'socket disposed']
    assert.deepEqual(trace, { pending: ['load rejected', 'cancelled'], bound: [...acquired, ...disposed, 'load rejected'],
      committed: ['committed', 'load rejected', ...acquired, ...disposed], ready: [...acquired, ...disposed] }[order])
    assert.deepEqual([published, !!socket, !!server.listening, server.eventNames(), clock.live.size], [!rejected, false, false, [], 0])
  }
  assert.deepEqual(clock.armed, [5000, 5000, 5000, 5000, 7, 8, 9, 10])
})
test('strict child sees setup and operation producers reject only after real expiry', t => {
  const root = workspace(t), cwd = fixture(root, 'late', { playwright: gatedModule('throw Error("late module")') }), second = fixture(root, 'short')
  const output = child(cwd, ['--unhandled-rejections=strict', '--input-type=module', '-e', `
    import assert from 'node:assert/strict'
    import http from 'node:http'; import { syncBuiltinESMExports } from 'node:module'; import { MessageChannel } from 'node:worker_threads'
    import { loadFixture } from ${JSON.stringify(new URL('../optional/site-qa/fixture-loader.mjs', import.meta.url).href)}
    import { probeFixture } from ${JSON.stringify(new URL('../optional/site-qa/fixture-browser.mjs', import.meta.url).href)}
    const moduleGate = globalThis.fixtureImportGate = (${producer})()
    const rejected = assert.rejects(probeFixture(${JSON.stringify(executable)}, loadFixture), { message: 'Fixture browser setup failed' })
    await moduleGate.entered.promise; await rejected; console.log('setup expired')
    moduleGate.release.resolve(); await moduleGate.settled.promise; console.log('module settled')
    process.chdir(${JSON.stringify(second)})
    const { port1, port2 } = new MessageChannel(); port1.on('message', () => {})
    http.createServer = listener => Object.assign(new http.Server(listener), {
      listen() { this.emit('listening') }, address: () => ({ port: 43210 }),
      close(done) { port1.once('close', () => { this.emit('close'); done() }); port1.close(); port2.close() }
    }); syncBuiltinESMExports()
    const { chromium, deadline, close } = await loadFixture(), operation = (${producer})()
    await assert.rejects(deadline(10, async () => {
      try { await operation.release.promise; throw Error('late operation') }
      finally { operation.settled.resolve() }
    }), ${JSON.stringify(expiry)})
    console.log('operation expired'); operation.release.resolve()
    await operation.settled.promise; console.log('operation settled')
    assert.equal(chromium.launches, 0); await close(); console.log('closed')
  `], 0)
  assert.deepEqual(output.trim().split('\n'), ['setup expired', 'module settled', 'operation expired', 'operation settled', 'closed'])
})
