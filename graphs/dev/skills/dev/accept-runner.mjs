// Host acceptance child (argv: repo file [harness]). It never ends the process early, so the reporter flush and
// the fd 3 exit handler always run. Harness mode loads the repo's harness, the instance the test file imports.
import { writeSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const [repo, file, mode] = process.argv.slice(2)
try {
  if (mode === 'harness') {
    const { summary } = await import(pathToFileURL(join(repo, 'scripts/workflow-harness.mjs')).href)
    process.on('exit', () => { try { writeSync(3, JSON.stringify(summary())) } catch { /* fd 3 may be closed */ } })
  }
  await import(pathToFileURL(file).href)
} catch (e) {
  // A harness import failure means the test file is never imported. stderr only, never stdout.
  console.error(e?.message)
  process.exitCode = 1
}
