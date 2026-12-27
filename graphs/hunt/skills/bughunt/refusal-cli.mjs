// The owner enters resolution directly. The shared writer requires interactive confirmation.
import { existsSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readRegularFile } from '../../../../core/skills/findings/findings.mjs'
import { nativeArtifactHash, parseRefusal, readNativeArtifact } from './native-status.mjs'
import { refusalCommon, refusalInventory, resolveEntry, selectIncident } from './refusal-resolution.mjs'
import { hasReceipt, recordedDeclines } from './review-status.mjs'

function parse(argv) {
  const [action, ...args] = argv
  const usage = () => { throw new Error('Usage: pandastack refusal (list | show ID | resolve ID --reason TEXT) [--repo PATH]') }
  if (!['list', 'show', 'resolve'].includes(action)) usage()
  const id = action === 'list' ? null : args.shift()
  if (action !== 'list' && !id) usage()
  const flags = new Map()
  for (let i = 0; i < args.length; i += 2) {
    const name = args[i], value = args[i + 1]
    if (!['--repo', '--reason'].includes(name) || flags.has(name) || !value?.trim() || value.startsWith('--')) usage()
    flags.set(name, value)
  }
  if ((action === 'resolve') !== flags.has('--reason')) usage()
  return { action, id, reason: flags.get('--reason'), repo: realpathSync.native(flags.get('--repo') ?? '.') }
}

function describe({ digest, refusal, decision }) {
  const { target, leaf, observedAt } = refusal
  return { digest, target, leaf, observedAt, state: decision ? 'resolved_with_limitation' : 'active', decision }
}

const RECEIPT = 'native-hunt-refusal.json', INCIDENTS = 'bughunt/incidents'
const orNull = read => { try { return read() } catch { return null } }

// The receipts in the archive folder that are not also in their place, newest first: [{digest, refusal, path, primary}].
// Only bytes a hunt published count: their hash is in the status file of the hunt's run, or, for an additional receipt,
// which has none, in the file's own name. `primary` says whether the receipt is valid under the first receipt's name.
function movedReceipts(common, inventory) {
  const dir = join(common, INCIDENTS)
  const files = (orNull(() => readdirSync(dir, { withFileTypes: true })) ?? []).filter(entry => entry.isFile())
  return files.map(({ name }) => orNull(() => {
    if (statSync(join(dir, name)).size > 65536) return null
    const bytes = Buffer.from(readRegularFile(join(dir, name))), digest = nativeArtifactHash(bytes), refusal = parseRefusal(common, bytes, true)
    const status = orNull(() => JSON.parse(readNativeArtifact(common, refusal.statusPath, 1048576)))
    if (status?.refusalSha256 !== digest && !name.includes(digest)) return null
    return { digest, refusal, path: `${INCIDENTS}/${name}`, primary: orNull(() => parseRefusal(common, bytes, false)) !== null }
  })).filter(found => found && !inventory.some(entry => entry.digest === found.digest))
    .sort((a, b) => b.refusal.observedAt.localeCompare(a.refusal.observedAt))
}

// Declines a ledger records that no receipt answers for, one row a commit: the owner has nothing to resolve until a
// receipt for that commit is back. The names offered are valid together. Nothing is written here.
function missingReceipts(common, inventory) {
  let declines
  try { declines = recordedDeclines(common) }
  catch (e) { return [{ state: 'record_unreadable', ledgers: [], problem: `the hunt records cannot be listed (${e.message})` }] }
  const rows = new Map(), moved = movedReceipts(common, inventory)
  let primaryFree = !inventory.length
  for (const d of declines.filter(d => !hasReceipt(inventory, d))) {
    const key = d.problem ? d.file : d.head, row = rows.get(key)
    if (row) {
      row.ledgers = [...new Set([...row.ledgers, d.file])]
      if (!d.problem) row.steps = [...new Set([...row.steps, ...d.steps])]
      continue
    }
    if (d.problem) { rows.set(key, { state: 'record_unreadable', ledgers: [d.file], problem: d.problem }); continue }
    const found = moved.find(receipt => receipt.refusal.target.head === d.head)
    rows.set(key, { state: 'receipt_missing', head: d.head, steps: d.steps, ledgers: [d.file],
      digest: found?.digest ?? null, archived: found?.path ?? null, putBackAs: found && primaryFree && found.primary ? RECEIPT : null })
    if (rows.get(key).putBackAs) primaryFree = false
  }
  // Every other receipt goes beside the first one, which must be there: without it the store reads as damaged.
  for (const row of rows.values()) if (row.digest && !row.putBackAs && !primaryFree) row.putBackAs = `native-hunt-refusal-${row.digest}.json`
  return [...rows.values()]
}

export function refusalMain(argv) {
  try {
    if (argv.length === 1 && argv[0] === '--help') {
      console.log('pandastack refusal (list | show ID | resolve ID --reason TEXT) [--repo PATH]')
      console.log('Resolve in an independent terminal. Confirmation deters cooperating agents. Terminal automation and same-user writes remain possible.')
      return 0
    }
    const { action, id, repo, reason } = parse(argv)
    if (action === 'resolve') {
      console.log(JSON.stringify(describe(resolveEntry(repo, id, reason))))
    } else {
      const common = refusalCommon(repo), rows = refusalInventory(common)
      console.log(JSON.stringify(action === 'list' ? [...rows.map(describe), ...missingReceipts(common, rows)] : describe(selectIncident(rows, id))))
    }
    return 0
  } catch (error) {
    console.error('pandastack refusal: ' + error.message)
    return 1
  }
}

// An import never runs this, whatever argv holds.
if (import.meta.main ?? (existsSync(process.argv[1] ?? '') && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)))) process.exitCode = refusalMain(process.argv.slice(2))
