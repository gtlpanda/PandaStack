// Preloaded (node --import) into a child that a test starts: kills it when the test process goes away, even if the
// child is stuck in synchronous code, so a killed test run leaves nothing spinning.
import { Worker } from 'node:worker_threads'

new Worker(`
  const parent = require('node:worker_threads').workerData, pause = new Int32Array(new SharedArrayBuffer(4))
  while (process.ppid === parent) Atomics.wait(pause, 0, 0, 500)
  process.kill(process.pid, 'SIGKILL')
`, { eval: true, execArgv: [], workerData: process.ppid }).unref()
