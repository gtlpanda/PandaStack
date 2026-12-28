// The owner enters resolution directly. The shared writer requires interactive confirmation.
import { realpathSync } from 'node:fs'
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

// The declines saved in ledgers that no receipt answers for: they hold work, and there is nothing to resolve until the
// receipt is back. A record that cannot be read is listed as that, and never hides the receipts.
function unanswered(common, inventory) {
  try {
    return recordedDeclines(common).filter(d => !hasReceipt(inventory, d)).map(({ file, head, at, steps, problem }) => problem
      ? { state: 'record_unreadable', ledger: file, problem } : { state: 'receipt_missing', head, at, steps, ledger: file })
  } catch (e) { return [{ state: 'record_unreadable', ledger: null, problem: `the hunt records cannot be listed: ${e.message}` }] }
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
      console.log(JSON.stringify(action === 'list' ? [...rows.map(describe), ...unanswered(common, rows)] : describe(selectIncident(rows, id))))
    }
    return 0
  } catch (error) {
    console.error('pandastack refusal: ' + error.message)
    return 1
  }
}

// Node 24.2 and later. Older Node has no safe way to tell a direct run from an import: use `pandastack refusal` there.
if (import.meta.main) process.exitCode = refusalMain(process.argv.slice(2))
