import { chromium } from 'playwright'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { validate, summarize } from './plan.mjs'
import { execute } from './browser.mjs'

export async function run(plan, { timeout = 5000, budget = 900000 } = {}) {
  validate(plan)
  const directory = await mkdtemp(join(tmpdir(), 'site-qa-'))
  const digest = createHash('sha256').update(JSON.stringify(plan)).digest('hex')
  const rows = []
  const deadline = Date.now() + budget
  const browser = await chromium.launch()
  try {
    for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
      for (const journey of plan.journeys) {
        const row = Date.now() >= deadline
          ? { name: journey.name, viewport, status: 'blocked', signals: ['budget'], discovered: [], exercised: [] }
          : await execute(browser, plan.origin, journey, viewport, directory, rows.length, timeout)
        rows.push(row)
        await writeFile(join(directory, rows.length + '.json'), JSON.stringify(row, null, 2))
      }
    }
  } finally {
    await browser.close()
  }
  const report = { directory, digest, summary: summarize(rows), rows }
  await writeFile(join(directory, 'report.json'), JSON.stringify(report, null, 2))
  return report
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv.length !== 4 || process.argv[2] !== '--disposable')
      throw new Error('Usage: node run.mjs --disposable plan.json')
    const { summary, directory } = await run(JSON.parse(await readFile(process.argv[3], 'utf8')))
    console.log(JSON.stringify({ directory, ...summary }, null, 2))
    process.exitCode = { 'plan-passed': 0, failed: 1, partial: 2 }[summary.status]
  } catch (error) {
    console.error(error instanceof SyntaxError ? 'Invalid JSON' : error.message)
    process.exitCode = 3
  }
}
