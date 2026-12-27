// renderFixtureTest embeds this function verbatim. The cwd must be a trusted disposable fixture.
export async function loadFixture() {
  const cwd = process.cwd()
  let active = true, serving = false, cancel
  const requireActive = () => { if (!active) throw Error('Fixture setup expired') }
  async function deadline(ms, operation) {
    let timer
    const expiry = new Promise((_, reject) => { timer = setTimeout(() => reject(Error('Fixture deadline expired')), ms) })
    try { return await Promise.race([expiry, Promise.resolve().then(operation)]) }
    finally { clearTimeout(timer) }
  }

  try {
    const publish = await deadline(5000, async () => {
      const [{ createRequire }, { pathToFileURL }, { createServer }] = await Promise.all([
        import('node:module'), import('node:url'), import('node:http')])
      requireActive()
      const handlerUrl = new URL('help.mjs', pathToFileURL(cwd + '/'))
      const { default: handleHelp } = await import(handlerUrl)
      requireActive()
      if (typeof handleHelp !== 'function') throw Error('Invalid fixture handler')
      const entry = createRequire(handlerUrl).resolve('./node_modules/playwright/')
      const playwright = await import(pathToFileURL(entry))
      requireActive()
      const chromium = playwright.chromium ?? playwright.default?.chromium
      if (typeof chromium?.launch !== 'function') throw Error('Invalid fixture Chromium')

      async function dispatch(req, res) {
        if (!serving) return req.destroy()
        if (req.method !== 'GET') return res.writeHead(405).end()
        if (req.url === '/') return res.writeHead(200, { 'Content-Type': 'text/html' }).end('<!doctype html><link rel="icon" href="data:,"><a href="/help">Help</a>')
        if (req.url !== '/help') return res.writeHead(403).end()
        try { await handleHelp(req, res) }
        catch {
          if (!res.headersSent) res.writeHead(500).end()
          else if (!res.writableEnded) res.destroy()
        }
      }
      function onConnect(_req, socket) {
        if (!serving) return socket.destroy()
        socket.on('error', () => socket.destroy())
        socket.end('HTTP/1.1 405 Method Not Allowed\r\nConnection: close\r\nContent-Length: 0\r\n\r\n', () => socket.destroy())
      }
      const server = createServer(dispatch).on('checkContinue', dispatch).on('checkExpectation', dispatch).on('connect', onConnect)
      const controller = new AbortController(), ready = Promise.withResolvers()
      let shutdown, setupError, runtimeError
      const detach = () => server.off('listening', onListening).off('error', onError).off('close', onClose)
      function release() {
        detach()
        server.off('error', onRuntimeError).off('connect', onConnect).off('request', dispatch)
          .off('checkContinue', dispatch).off('checkExpectation', dispatch)
      }
      function close() {
        serving = false
        if (shutdown) return shutdown
        const closed = Promise.withResolvers()
        shutdown = closed.promise.then(() => { if (runtimeError) throw runtimeError }).finally(release)
        try {
          server.close(error => error ? closed.reject(error) : closed.resolve())
          server.closeAllConnections()
        } catch (error) { runtimeError ??= error; closed.reject(error) }
        return shutdown
      }
      const dispose = () => { void close().catch(() => {}) }
      function onRuntimeError(error) { runtimeError ??= error; dispose() }
      function onListening() { if (!active) dispose(); ready.resolve() }
      function onError(error) {
        setupError ??= error
        ready.reject(error)
        if (error.code !== 'ERR_SERVER_NOT_RUNNING' && !server.listening && !shutdown) release()
      }
      function onClose() { if (!shutdown) onError(Error('Fixture listener closed before readiness')) }
      // An abort requests cancellation. Keep observing until a terminal event or a late bind.
      cancel = error => {
        ready.reject(error)
        if (server.listening) dispose()
        else if (!shutdown) controller.abort()
      }
      server.once('listening', onListening).on('error', onError).on('close', onClose)
      try { server.listen({ host: '127.0.0.1', port: 0, signal: controller.signal }) }
      catch (error) { onError(error) }
      await ready.promise
      requireActive()
      const origin = 'http://127.0.0.1:' + server.address().port
      return () => {
        if (setupError) throw setupError
        detach()
        server.on('error', onRuntimeError)
        serving = true
        return { origin, chromium, close, deadline }
      }
    })
    return publish()
  } catch (error) {
    active = false
    cancel?.(error)
    throw error
  }
}
