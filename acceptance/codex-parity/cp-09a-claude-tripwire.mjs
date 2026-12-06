#!/usr/bin/env node
// CP-09a fixture: stands in for `claude` on a Codex run. Any launch is a Claude fallback, so it
// records the attempt for the test to find and fails.
import { appendFileSync } from 'node:fs'
appendFileSync(process.env.CP09_CLAUDE_TRIPWIRE, `${JSON.stringify({ args: process.argv.slice(2) })}\n`)
process.exit(1)
