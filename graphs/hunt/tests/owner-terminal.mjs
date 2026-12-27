// In-memory terminal for synchronous tests in disposable Git fixtures only.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import tty from 'node:tty'
import crypto from 'node:crypto'
import { syncBuiltinESMExports } from 'node:module'
import { basename, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { resolveIncident as decide } from '../skills/bughunt/refusal-resolution.mjs'

export function terminal(repo, work, { answer = '251025\n', agent, inspect, nonTTY } = {}) {
  assert.equal(dirname(fs.realpathSync(repo)), fs.realpathSync(tmpdir()))
  assert.match(basename(repo), /^(decision|refusal-admission|owner-cli)-[A-Za-z0-9]+$/)
  const { readSync, writeSync } = fs, { isatty } = tty, { randomInt } = crypto, env = process.env
  let prompt = ''
  try {
    process.env = { PATH: env.PATH, ...(agent && { [agent]: 'fixture' }) }
    tty.isatty = fd => fd !== nonTTY
    crypto.randomInt = () => 251025
    fs.writeSync = (fd, ...args) => {
      if (fd !== 2) return writeSync(fd, ...args)
      prompt += args[0]
      return Buffer.byteLength(args[0])
    }
    fs.readSync = (fd, buf, ...args) => {
      if (fd !== 0) return readSync(fd, buf, ...args)
      inspect?.(prompt)
      const n = buf.write(answer)
      answer = answer.slice(n)
      return n
    }
    syncBuiltinESMExports()
    return work()
  } finally {
    Object.assign(fs, { readSync, writeSync })
    tty.isatty = isatty
    crypto.randomInt = randomInt
    process.env = env
    syncBuiltinESMExports()
  }
}

export const resolveIncident = (repo, id, reason) => terminal(repo, () => decide(repo, id, reason))
