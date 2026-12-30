// A `node --import` preload for a native host CLI (graph-host.mjs, or /dev's dev-host.mjs): makes the save of a finished
// call outlast the run's deadline.
// SLOW_SAVE_DIR holds the state: `hosts` counts the host processes, and each one listed in SLOW_SAVE_HOSTS (1-based)
// is slow at its first save of a returned call. Every other process, and every other write, is left alone.
import { appendFileSync, readFileSync } from 'node:fs'
import fsp from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'

if (/\/(graph|dev)-host\.mjs$/.test(process.argv[1] ?? '')) {
  const counter = join(process.env.SLOW_SAVE_DIR, 'hosts')
  appendFileSync(counter, '.')
  const slowHost = process.env.SLOW_SAVE_HOSTS.split(',').includes(String(readFileSync(counter, 'utf8').length))
  const { timeoutMs } = JSON.parse(readFileSync(process.argv[3], 'utf8'))
  const { open } = fsp
  let waited = !slowHost
  fsp.open = async (...args) => {
    const handle = await open(...args)
    const { writeFile, sync } = handle
    let finished = false
    handle.writeFile = (text, ...rest) => { finished = String(text).includes('"state":"returned"'); return writeFile.call(handle, text, ...rest) }
    handle.sync = async () => {
      // The whole time limit again, so the deadline passes while this save is open, however loaded the machine is.
      if (finished && !waited) { waited = true; await new Promise(done => setTimeout(done, timeoutMs)) }
      return sync.call(handle)
    }
    return handle
  }
  syncBuiltinESMExports()
}
