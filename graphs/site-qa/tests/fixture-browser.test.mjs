import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { runInNewContext } from 'node:vm'
import { markerFor, verdictOf } from '../../hunt/skills/bughunt/evidence.mjs'
import { probeFixture, renderFixtureTest } from '../optional/site-qa/fixture-browser.mjs'
import { isFixtureOrigin } from '../optional/site-qa/origin.mjs'
import { validate } from '../optional/site-qa/plan.mjs'

const marker = markerFor('F1'), path = "/fixture/chrom'ium"
const origin = 'http://127.0.0.1:4000', home = origin + '/', help = origin + '/help'
const plan = { environment: 'disposable', mode: 'inventory', journeys: [{ name: 'Home', path: '/' }] }
const closes = ['context.close', 'browser.close', 'fixture.close']
const privateError = () => Error(marker + ' private detail')
const turn = () => new Promise(resolve => setImmediate(resolve))
const loaded = status => ({ status: () => status })
const anchor = (href, { visible = true, hasRects = true, base = home } = {}) => ({
  href: URL.parse(href, base)?.href ?? href, visibility: visible ? 'visible' : 'hidden',
  getClientRects: () => hasRects ? [{}] : []
})

function fake(options = {}) {
  const calls = []
  const fixtureOrigin = options.origin ?? origin, fixtureHome = fixtureOrigin + '/'
  let http, socket
  const close = name => () => {
    calls.push(name)
    return options.close?.(name)
  }
  const page = {
    async goto(url, settings) {
      calls.push(['goto', url, settings])
      if (url === fixtureHome) await options.onHome?.({ http, socket, calls })
      const status = url === fixtureHome ? options.homeStatus ?? 200 : options.helpStatus ?? 404
      return url === fixtureHome && options.navigate ? options.navigate() : loaded(status)
    },
    evaluate(fn) {
      calls.push('evaluate')
      const links = options.links ?? [anchor(fixtureOrigin + '/help')]
      return runInNewContext('(' + fn + ')()', {
        document: { querySelectorAll: selector => { assert.equal(selector, 'a[href]'); return links } },
        getComputedStyle: el => ({ visibility: el.visibility })
      })
    },
    click() { calls.push('click'); throw privateError() }
  }
  const context = {
    route(pattern, handler) { calls.push(['http', pattern]); http = handler },
    routeWebSocket(pattern, handler) { calls.push(['socket', pattern]); socket = handler },
    newPage() { calls.push('page'); return page },
    close: close('context.close')
  }
  const browser = {
    newContext(settings) { calls.push(['context', settings]); return options.context ?? context },
    close: close('browser.close')
  }
  const load = async () => {
    calls.push('load')
    if (options.setup === 'load') throw privateError()
    return {
      origin: fixtureOrigin,
      chromium: { launch(settings) {
        calls.push(['launch', settings])
        if (options.setup === 'launch') throw privateError()
        return options.launch ?? browser
      } },
      deadline(ms, operation) { calls.push(['deadline', ms]); return (options.deadline ?? ((_ms, run) => run()))(ms, operation) },
      close: close('fixture.close')
    }
  }
  return { calls, load }
}

function registerFixtureTest(source, load) {
  const registered = []
  runInNewContext(source.replace(/^import .*\n/gm, ''), {
    test: (_name, fn) => registered.push(fn), isAbsolute, URL, fixtureLoader: load
  })
  assert.equal(registered.length, 1)
  return registered[0]
}

test('plan, probe and standalone test agree on canonical numeric loopback origins', async () => {
  const source = renderFixtureTest(path, async () => fixtureLoader())
  const invalidOrigin = {
    name: 'Error', message: 'Invalid QA plan — use a numeric loopback HTTP origin with port', code: undefined
  }
  for (const [fixtureOrigin, expected] of [
    [origin, 'accepted'], ['http://[::1]:4000', 'accepted'],
    ['http://127.0.0.1:0', 'accepted'], ['http://[::1]:0', 'accepted'],
    ['http://127.0.0.1'], ['http://[::1]'], ['http://127.0.0.1:80'], ['http://[::1]:80'],
    ['http://127.1:4000'], ['http://[0:0:0:0:0:0:0:1]:4000'], ['HTTP://127.0.0.1:4000'],
    ['http://127.0.0.1:04000'], ['http://user@127.0.0.1:4000'], [help], [home],
    [origin + '?extra'], [origin + '#extra'], ['https://127.0.0.1:4000'],
    ['http://localhost:4000'], ['http://[::2]:4000'], ['http://[', 'malformed']
  ]) {
    const input = { ...plan, origin: fixtureOrigin }
    const direct = fake({ origin: fixtureOrigin, helpStatus: 200 })
    const generated = fake({ origin: fixtureOrigin, helpStatus: 200 })
    const runGenerated = registerFixtureTest(source, generated.load)
    if (expected === 'accepted') {
      assert.equal(validate(input), undefined, fixtureOrigin)
      const sameOriginPath = fixtureOrigin.slice('http:'.length) + '/help'
      assert.equal(validate({ ...input, journeys: [{ name: 'Help', path: sameOriginPath }] }), undefined, fixtureOrigin)
      assert.throws(() => validate({ ...input, journeys: [{ name: 'Help', path: '//example.invalid/help' }] }),
        { message: 'Invalid QA plan — off-site or invalid path' }, fixtureOrigin)
      assert.deepEqual(await probeFixture(path, direct.load),
        { ready: true, path: '/help', homeStatus: 200, helpStatus: 200 }, fixtureOrigin)
      await assert.doesNotReject(runGenerated, fixtureOrigin)
      assert.deepEqual(generated.calls.slice(-3), closes, fixtureOrigin)
    } else {
      let expectedError = invalidOrigin
      if (expected === 'malformed') {
        assert.throws(() => new URL(fixtureOrigin), native => {
          assert.ok(native instanceof TypeError)
          assert.equal(native.code, 'ERR_INVALID_URL')
          expectedError = { name: native.name, message: native.message, code: native.code }
          return true
        })
      }
      assert.throws(() => validate(input), error => {
        if (expected === 'malformed') assert.ok(error instanceof TypeError)
        assert.deepEqual({ name: error.name, message: error.message, code: error.code }, expectedError, fixtureOrigin)
        return true
      }, fixtureOrigin)
      for (const [run, calls] of [[() => probeFixture(path, direct.load), direct.calls], [runGenerated, generated.calls]]) {
        await assert.rejects(run, error => {
          assert.equal(error.message, 'Fixture browser setup failed', fixtureOrigin)
          assert.equal(error.stack.includes(marker), false, fixtureOrigin)
          return true
        }, fixtureOrigin)
        assert.deepEqual(calls, ['load', ['deadline', 5000], 'fixture.close'], fixtureOrigin)
      }
    }
  }
})

test('plan preserves origin getter short-circuiting before checking the port', () => {
  const secondRead = new TypeError('origin read twice')
  for (const [firstOrigin, reads] of [['https://127.0.0.1:4000', 1], ['http://localhost:4000', 1],
    ['http://127.0.0.1', 2], [origin, 2]]) {
    let calls = 0
    const input = { ...plan, get origin() {
      if (++calls === 1) return firstOrigin
      throw secondRead
    } }
    assert.throws(() => validate(input), reads === 1
      ? { name: 'Error', message: 'Invalid QA plan — use a numeric loopback HTTP origin with port' }
      : error => error === secondRead, firstOrigin)
    assert.equal(calls, reads, firstOrigin)
  }
})

test('probe requires an explicit executable and cleans up resources on setup failure', async () => {
  let attempts = 0
  const noDeadline = async () => ({ close: () => { attempts++ } })
  await assert.rejects(probeFixture(path, noDeadline), { message: 'Fixture browser cleanup failed' })
  assert.equal(attempts, 1)
  for (const bad of [undefined, 'chromium', './chromium', '/fixture/a\0b']) {
    const { calls, load } = fake()
    await assert.rejects(probeFixture(bad, load), { message: 'Fixture browser setup failed' })
    assert.deepEqual(calls, [])
  }
  for (const [options, expectedCloses, launched = false] of [
    [{ setup: 'load' }, []], [{ setup: 'launch' }, ['fixture.close'], true],
    [{ get context() { throw privateError() } }, ['browser.close', 'fixture.close'], true]
  ]) {
    const { calls, load } = fake(options)
    await assert.rejects(probeFixture(path, load), { message: 'Fixture browser setup failed' })
    assert.equal(calls.some(entry => entry[0] === 'launch'), launched)
    assert.deepEqual(calls.filter(entry => closes.includes(entry)), expectedCloses)
  }
})

test('probe discovers one visible help anchor and makes only the two direct loaded navigations', async () => {
  for (const [fixtureOrigin, helpStatus] of [[origin, 200], [origin, 404], ['http://[::1]:4000', 200]]) {
    const base = fixtureOrigin + '/', fixtureHelp = fixtureOrigin + '/help'
    const { calls, load } = fake({ origin: fixtureOrigin, helpStatus, links: [
      anchor('help', { base }), anchor('/help', { base, hasRects: false }), anchor('/other', { base, visible: false }),
      anchor('http://example.invalid/help'), anchor('http://[')
    ] })
    const observation = probeFixture(path, load)
    await assert.doesNotReject(observation, `visible malformed href at ${fixtureOrigin}`)
    assert.deepEqual(await observation, { ready: true, path: '/help', homeStatus: 200, helpStatus })
    const goto = url => ['goto', url, { waitUntil: 'load', timeout: 5000 }]
    assert.deepEqual(calls, ['load', ['deadline', 5000], ['launch', { executablePath: path, chromiumSandbox: true }],
      ['context', { serviceWorkers: 'block', acceptDownloads: false }], ['http', '**/*'], ['socket', '**/*'],
      'page', goto(base), 'evaluate', goto(fixtureHelp), ['deadline', 5000], ...closes])
  }
  for (const options of [
    { links: [] }, { links: [anchor('/help'), anchor('/help'), anchor('http://[')] }, { links: [anchor('/help'), anchor('/other')] },
    { links: [anchor('/help#extra')] }, { homeStatus: 404 }, { navigate: () => null }, { helpStatus: 500 }
  ]) {
    const { calls, load } = fake(options)
    await assert.rejects(probeFixture(path, load), { message: 'Fixture browser navigation failed' })
    assert.equal(calls.filter(entry => entry[0] === 'goto').length, options.helpStatus ? 2 : 1)
    assert.deepEqual(calls.slice(-3), closes)
  }
})

test('probe routes only exact fixture GETs and invalidates observations after any policy or routing failure', async () => {
  for (const [kind, value, expected] of [
    ['url', home, ['fetch', 'fulfill']], ['url', help, ['fetch', 'fulfill']],
    ['method', 'POST', ['abort']], ['url', 'http://example.invalid/help', ['abort']],
    ['url', origin + '/other', ['abort']], ['url', help + '?extra', ['abort']], ['url', help + '#extra', ['abort']],
    ['redirect', help, ['fetch', 'abort']], ['redirect', 'http://example.invalid/help', ['fetch', 'abort']],
    ['status', 304, ['fetch', 'abort']],
    ['attachment', 'Attachment; filename=fixture.txt', ['fetch', 'abort']],
    ['fetch error', null, ['fetch', 'abort']], ['fulfill error', null, ['fetch', 'fulfill', 'abort']],
    ['abort error', null, ['abort']], ['socket', null, ['socket.close']]
  ]) {
    const actions = []
    const { calls, load } = fake({ async onHome({ http, socket }) {
      if (kind === 'socket') return socket({ close: () => actions.push('socket.close') })
      const response = {
        status: () => kind === 'redirect' ? 302 : kind === 'status' ? value : 200,
        headers: () => kind === 'redirect' ? { location: value } :
          kind === 'attachment' ? { 'Content-Disposition': value } : {}
      }
      await http({
        request: () => ({ method: () => kind === 'method' ? value : 'GET', url: () =>
          kind === 'url' ? value : kind === 'abort error' ? origin + '/other' : help }),
        fetch(settings) {
          actions.push('fetch')
          assert.deepEqual(settings, { maxRedirects: 0, timeout: 5000 })
          if (kind === 'fetch error') throw privateError()
          return response
        },
        fulfill(settings) {
          actions.push('fulfill')
          assert.deepEqual(settings, { response })
          if (kind === 'fulfill error') throw privateError()
        },
        abort() { actions.push('abort'); if (kind === 'abort error') throw privateError() }
      })
    } })
    if (expected.at(-1) === 'fulfill') assert.equal((await probeFixture(path, load)).ready, true)
    else await assert.rejects(probeFixture(path, load), { message: 'Fixture browser policy failed' }, kind)
    assert.deepEqual(actions, expected, kind)
    assert.deepEqual(calls.slice(-3), closes)
  }
})

test('probe bounds navigation and cleanup, attempts remaining closes, and ignores late completions', async () => {
  for (const stage of ['navigation', 'cleanup', 'close rejection']) {
    const late = Promise.withResolvers(), expiry = Promise.withResolvers(), bounds = []
    const { calls, load } = fake({
      navigate: stage === 'navigation' ? () => late.promise : undefined,
      close(name) {
        if (stage === 'cleanup' && name === closes[0]) return late.promise
        if (stage !== 'navigation' && name === closes[1]) throw privateError()
      },
      deadline(ms, run) {
        bounds.push(ms)
        const pending = run()
        return bounds.length === (stage === 'navigation' ? 1 : 2) ? Promise.race([pending, expiry.promise]) : pending
      }
    })
    const label = stage === 'navigation' ? stage : 'cleanup'
    const checked = assert.rejects(probeFixture(path, load), { message: `Fixture browser ${label} failed` })
    await turn()
    assert.deepEqual(bounds, stage === 'navigation' ? [5000] : [5000, 5000])
    assert.deepEqual(calls.filter(entry => closes.includes(entry)),
      stage === 'navigation' ? [] : stage === 'cleanup' ? [closes[0]] : closes)
    if (stage !== 'close rejection') expiry.reject(privateError())
    await checked
    assert.deepEqual(bounds, [5000, 5000])
    assert.deepEqual(calls.slice(-3), closes)
    const trace = calls.slice()
    if (stage === 'navigation') late.resolve(loaded(200))
    if (stage === 'cleanup') late.reject(privateError())
    await turn()
    assert.deepEqual(calls, trace, 'late completion cannot navigate or retry a close')
  }
})

test('a browser or context acquired after expiry receives one late close', async () => {
  for (const stage of ['launch', 'context']) {
    const late = Promise.withResolvers(), expiry = Promise.withResolvers()
    let deadlines = 0
    const { calls, load } = fake({
      [stage]: late.promise,
      deadline: (_ms, run) => ++deadlines === 1 ? Promise.race([run(), expiry.promise]) : run()
    })
    const checked = assert.rejects(probeFixture(path, load), { message: 'Fixture browser setup failed' })
    await turn()
    assert.equal(calls.at(-1)[0], stage)
    expiry.reject(privateError())
    await checked
    assert.deepEqual(calls.filter(c => closes.includes(c)), closes.slice(stage === 'launch' ? 2 : 1))
    const trace = calls.slice()
    late.resolve({ close: () => calls.push('late.close') })
    await turn()
    assert.deepEqual(calls, [...trace, 'late.close'])
  }
})

test('standalone source is deterministic and marks only a ready 404 after cleanup', async () => {
  const loader = async () => fixtureLoader()
  const source = renderFixtureTest(path, loader)
  assert.equal(source, renderFixtureTest(path, loader))
  assert.deepEqual(source.match(/^import .*$/gm), ["import test from 'node:test'", "import { isAbsolute } from 'node:path'"])
  const predicateIndex = source.search(/^function isFixtureOrigin\(/m)
  const probeIndex = source.search(/^async function probeFixture\(/m)
  assert.ok(predicateIndex >= 0 && predicateIndex < probeIndex, 'declare isFixtureOrigin before probeFixture')
  assert.equal(source.slice(predicateIndex, probeIndex).trimEnd(), isFixtureOrigin.toString())
  for (const file of ['plan.mjs', 'fixture-browser.mjs']) {
    const moduleText = readFileSync(new URL('../optional/site-qa/' + file, import.meta.url), 'utf8')
    assert.match(moduleText, /^import\s*\{\s*isFixtureOrigin\s*\}\s*from\s*(['"])\.\/origin\.mjs\1;?[ \t]*$/m,
      file + ' imports the shared predicate directly')
    assert.doesNotMatch(moduleText, /\b(?:function|class|const|let|var)\s+isFixtureOrigin\b/,
      file + ' must not define a local predicate')
  }
  assert.match(source.slice(probeIndex), /\bisFixtureOrigin\(/, 'the standalone probe calls the shared predicate')
  const planSource = validate.toString()
  assert.match(planSource, /\bisFixtureOrigin\(/, 'plan validation calls the shared predicate')
  for (const [caller, arity] of [[validate, 1], [probeFixture, 2], [renderFixtureTest, 2]]) {
    assert.equal(caller.length, arity, `${caller.name} public arity`)
    const parameters = caller.toString().match(/^[^(]+\(([^)]*)\)/)?.[1].split(',')
    assert.equal(parameters?.length, arity, `${caller.name} public parameter count`)
  }
  const journeyResolution = planSource.match(
    /const (\w+) = new URL\(plan\.origin\)[\s\S]*(new URL\(journey\.path,\s*\1\)\.origin\s*===\s*\1\.origin)/
  )
  assert.ok(journeyResolution, 'journey resolution reuses the parsed plan URL')
  // Ignore the raw plan input and the origin reads used for journeys and discovered links.
  for (const [name, callerSource] of [
    ['validate', planSource.replace(journeyResolution[2], '').replace(/\bplan\.origin\b/g, '')],
    ['probeFixture', probeFixture.toString().replace(/URL\.parse\(href\)\?\.origin/, '')]
  ]) {
    assert.doesNotMatch(callerSource, /\.\s*(?:origin|protocol|hostname|port)\b|127\.0\.0\.1|\[::1\]/,
      `${name} delegates the entire origin rule to isFixtureOrigin`)
  }
  for (const [options, message] of [
    [{ helpStatus: 200 }], [{ helpStatus: 404 }, marker], [{ setup: 'load' }, 'Fixture browser setup failed'],
    [{ navigate: () => { throw privateError() } }, 'Fixture browser navigation failed'],
    [{ onHome: ({ socket }) => socket({ close() {} }) }, 'Fixture browser policy failed'],
    [{ close: () => { throw privateError() } }, 'Fixture browser cleanup failed']
  ]) {
    const closed = Promise.withResolvers()
    if (message === marker) options.close = name => name === 'fixture.close' ? closed.promise : undefined
    const { calls, load } = fake(options)
    const runGenerated = registerFixtureTest(source, load)
    let settled = false
    const result = runGenerated().finally(() => { settled = true })
    const checked = message ? assert.rejects(result, error => {
      if (message === marker) {
        assert.deepEqual(calls.slice(-3), closes)
        const classify = out => verdictOf({ exit: 1, marker: out.includes(marker) }, { exit: 0, marker: false })[0]
        assert.equal(classify(error.message), 'REPRODUCED')
        assert.equal(classify(error.message.replace(marker, '')), 'ERROR')
      }
      return error.message === message && (message === marker || !error.stack.includes(marker))
    }) : result
    if (message === marker) {
      await turn()
      assert.equal(calls.at(-1), 'fixture.close')
      assert.equal(settled, false, '404 must wait for the fixture close to settle')
      closed.resolve()
    }
    await checked
    if (!options.setup) assert.equal(calls.find(entry => entry[0] === 'launch')[1].executablePath, path)
  }
})
