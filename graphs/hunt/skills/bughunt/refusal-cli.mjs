// The owner enters resolution directly. The shared writer requires interactive confirmation.
import { existsSync, readdirSync, realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { nativeArtifactHash, readNativeArtifact } from './native-status.mjs'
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
const names = dir => { try { return readdirSync(dir).sort() } catch { return [] } }
const bytesOf = (common, path, limit) => { try { return readNativeArtifact(common, path, limit) } catch { return null } }

// The digests of the receipts the hunts beside `ledger` published for `head`, as their status files saved them.
function publishedDigests(common, { file, head }) {
  const runs = `${dirname(file)}/native`
  return names(join(common, runs)).map(run => {
    try { return JSON.parse(bytesOf(common, `${runs}/${run}/status.json`, 1048576)) } catch { return null }
  }).filter(status => status?.run?.head === head).map(status => status.refusalSha256)
}

// Declines a ledger records that no receipt answers for: the owner has nothing to resolve until the receipt is back. Only
// a file with the exact bytes the hunt published is offered, with the name to copy it to. Nothing is written here.
function missingReceipts(common, inventory) {
  const moved = new Map(names(join(common, INCIDENTS)).map(name => `${INCIDENTS}/${name}`)
    .map(path => [path, bytesOf(common, path, 65536)]).filter(([, bytes]) => bytes).map(([path, bytes]) => [nativeArtifactHash(bytes), path]))
  let primaryFree = !existsSync(join(common, RECEIPT))
  const rows = new Map()
  for (const d of recordedDeclines(common).filter(d => !hasReceipt(inventory, d))) {
    if (d.problem) { rows.set(d.file, { state: 'record_unreadable', ledger: d.file, problem: d.problem }); continue }
    const row = rows.get(`${d.file} ${d.head}`)
    if (row) { row.steps = [...new Set([...row.steps, ...d.steps])]; continue }
    const digest = publishedDigests(common, d).find(id => moved.has(id)) ?? null
    const putBackAs = digest && (primaryFree ? RECEIPT : `native-hunt-refusal-${digest}.json`)
    if (digest) primaryFree = false
    rows.set(`${d.file} ${d.head}`, { state: 'receipt_missing', head: d.head, steps: d.steps, ledger: d.file, digest, archived: moved.get(digest) ?? null, putBackAs })
  }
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

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) process.exitCode = refusalMain(process.argv.slice(2))
