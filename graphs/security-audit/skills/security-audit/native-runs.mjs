// native-runs.mjs - this machine's own record of the native runs it started, kept outside every audited repository. A target can be delivered with its .git directory, and with it a run
// nobody here made, whose journal says what its author wants; so what another run's journal says was declined counts only when that run is in this record, or the person named it with
// --prior (native-declines.mjs). One file per run: <state home>/pandastack/security-audit/native-runs/<commit>/<id>.json, { version: 1, run: <its directory> }. The random id is also in the
// run's own native-run.json, so another directory unpacked at the same path later is not taken for the run.
import { randomUUID } from 'node:crypto'
import { mkdirSync, readdirSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { isCommitId, readJson, refuse, writeJson } from './audit-run.mjs'
import { NATIVE_DIR } from './native-codex.mjs'

export const nativeRunFile = runDir => join(runDir, NATIVE_DIR, 'native-run.json')
const ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const isId = v => typeof v === 'string' && ID.test(v)

function recordDir(commit) {
  const base = isAbsolute(process.env.XDG_STATE_HOME ?? '') ? process.env.XDG_STATE_HOME : join(homedir(), '.local', 'state')
  return join(base, 'pandastack', 'security-audit', 'native-runs', commit)
}

/** Records a run before it sends anything, on every start and resume. A run that cannot be recorded is refused: a later audit would send again what this one saw declined. */
export function recordNativeRun(runDir) {
  const file = nativeRunFile(runDir), native = readJson(file), commit = readJson(join(runDir, 'run-metadata.json'))?.source_ref?.commit
  if (!isCommitId(commit)) refuse(`${runDir} does not say which commit it audits, so it cannot be recorded; nothing was sent`)
  const id = isId(native?.id) ? native.id : randomUUID()
  if (id !== native?.id) writeJson(file, { ...native, id })
  const dir = recordDir(commit)
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    writeJson(join(dir, `${id}.json`), { version: 1, run: realpathSync(runDir) })
  } catch (e) { refuse(`the run could not be recorded in ${dir} (${e.code ?? e.message}), so a later audit would not know what it saw declined; nothing was sent`) }
}

/** The recorded runs of `commit` that are still where they were: { runs: [directory], unreadable: [{ run, why }] }. */
export function recordedRuns(commit) {
  const dir = recordDir(commit), runs = [], unreadable = []
  let names
  try { names = readdirSync(dir) } catch (e) { if (e.code === 'ENOENT') return { runs, unreadable }; throw e }
  for (const name of names.filter(n => n.endsWith('.json')).sort()) {
    let run = join(dir, name)
    try {
      const saved = readJson(run)
      if (saved?.version !== 1 || !isAbsolute(saved.run)) throw new Error('not a record of a run')
      run = saved.run
      if (`${readJson(nativeRunFile(run))?.id}.json` === name) runs.push(run)
    } catch (e) { unreadable.push({ run, why: String(e.code ?? e.message) }) }
  }
  return { runs, unreadable }
}
