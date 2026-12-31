#!/usr/bin/env node
// Compare two PandaStack versions on the same past hunt steps. Prints the plan; sends nothing without --run.
import { readFileSync, realpathSync } from 'node:fs'
import { constants } from 'node:os'
import { fileURLToPath } from 'node:url'
import { isolation } from '../../graphs/hunt/skills/bughunt/evidence.mjs'
import { loadVersions, replayArm } from './hunt-replay-arm.mjs'
import { replayDecision } from './hunt-replay-decision.mjs'
import { runReplayPairs } from './hunt-replay-pair.mjs'
import { planReplay, replayArgs, replayStateDir, SIDES } from './hunt-replay-plan.mjs'
import { replayProvider } from './hunt-replay-providers.mjs'

export const EXIT = { eligibleForReview: 0, reject: 1, inconclusive: 2 }
const NOT_RUN = 3, BROKE_OFF = 4
const HELP = `Replay the reproducer step of finished hunts with two PandaStack versions and compare them.

Usage: node scripts/evals/hunt-replay.mjs --old <checkout> --new <checkout> --items <json> --out <new folder>
         --provider <name> --model <id> --effort <level> [--target tokens|opened:<path suffix>] [--max-steps <n>] [--run]

--items      [{"repo": "<checkout>", "hunt": "<key>/ledger.json", "finding": "F1"}]. "hunt" is a path under that
             repository's .git/bughunt. An earlier run is "<key>/native/<run>/result.json".
--provider   codex, claude, or an endpoint named in agent-config.json. --old-provider and --new-provider (and the same
             for model and effort) set one version. Both must be equal, or nothing runs.
--target     One measure the new version should lower: tokens, or steps that open a file with that path ending.
             Tokens are compared only where both versions settled the finding, and at least 15 such pairs are needed.
--max-steps  Model steps for both versions together (default 40), checked before anything starts.
--run        Send the steps. Without it only the plan is printed.

The versions are their committed HEADs. The source repositories are only read. Installed packages (node_modules) are
shared with them, as in a normal hunt: a version that does not limit files lets a test's tool write its cache there, and
one that does hides packages in a temporary folder such as /tmp, so keep the source elsewhere. Everything else is a private copy
beside the holds, where no step can write, removed at the end. Logs and results are put in --out when the last step ends.
A step the provider declines ends its item for both versions, and that hunt is never replayed again. So does a
step that answers without a test, since its reason can be a refusal: the report counts these and gives the reasons.
Holds are kept in ~/.local/state/pandastack/hunt-replay (XDG_STATE_HOME or PANDASTACK_HUNT_REPLAY_STATE moves them).
Claude gets no shell, so it cannot check its test before it is run; it was tested with a scripted CLI only.
Reproductions run only on Linux with namespaces. Elsewhere, macOS included, the step still runs and its tokens and opened
files are measured, but the result stays unknown, so the answer is inconclusive.

Exit: 0 eligibleForReview (never a promotion), 1 reject, 2 inconclusive, 3 not run, 4 steps were sent but the replay
ended with an error, 128 + signal when stopped.`

const short = id => id.slice(0, 12)

function planLines(plan, providers, canCheck) {
  const { versions, items, steps, options, out, strayHolds } = plan
  const skipped = items.filter(({ skip }) => skip).length
  return [
    ...SIDES.map(side => `${side}: ${short(versions[side].revision)}; ${providers[side].label}`
      + (versions[side].dirty ? '; its uncommitted changes are not used' : '')),
    ...items.map(({ hunt, findingId, target, skip }, index) =>
      `item ${index + 1}: ${hunt} ${findingId} at ${short(target.head)}${skip ? `; skipped: ${skip}` : '; reproducer, once per version'}`),
    `steps: ${steps} of at most ${options.maxSteps}, for ${items.length - skipped} item(s); ${skipped} skipped`,
    `target: ${options.target ?? 'none'}; output: ${out}`,
    ...(canCheck ? ['note: a test the model wrote runs as you, with no network. It can write only in its own folders if its version and this host limit that; else wherever you can'] : []),
    ...strayHolds.map(file => `note: ${file} cannot be read and does not say what it holds, so it holds nothing`),
    ...(canCheck ? [] : ['note: this host cannot run reproductions, so results stay unknown and the answer will be inconclusive']),
  ].map(plain)
}

const shown = value => value ?? 'unknown'
// Item names, provider errors and hunt failures can carry text a model or a repository wrote. Each report line stays one
// line and cannot steer the terminal.
const plain = line => line.replace(/[\p{C}\p{Zl}\p{Zp}]+/gu, ' ')
function armText(arm) {
  if (arm.declined) return 'declined'
  if (arm.unwritten) return `wrote no test: ${arm.unwritten}`
  if (arm.skipped) return `not started (${arm.skipped})`
  if (!arm.finished) return `not finished (${arm.endRun ?? arm.error ?? 'the answer is unknown'})`
  const settled = arm.settled === null ? 'result unknown' : arm.settled ? 'settled' : 'not settled'
  return `${settled}, ${arm.verdict ?? 'no verdict'}, ${arm.commands} commands, ${shown(arm.tokens)} tokens`
    + (arm.opened === null ? '' : arm.opened ? ', opened the target file' : ', did not open the target file')
    + (arm.unsaved ? `, logs not saved (${arm.unsaved.join('; ')})` : '')
}

// The text and the numbers of a finished replay. Declines and answers without a test stand beside the decision and are no
// part of it.
export function replayReport({ results, steps }, target) {
  const answer = replayDecision(results, target)
  const count = outcome => Object.fromEntries(SIDES.map(side => [side, results.filter(row => row[side][outcome]).length]))
  const declined = count('declined'), unwritten = count('unwritten')
  const { decision, pairs, wins, losses, targetPairs, improvements, regressions, p } = answer
  const lines = [
    ...results.flatMap((row, index) => row.skip ? [`item ${index + 1}: skipped: ${row.skip}`]
      : [`item ${index + 1}: ${row.hunt} ${row.finding}, ${row.first} first`, ...SIDES.map(side => `  ${side}: ${armText(row[side])}`)]),
    `steps sent: ${steps}`,
    `declined: old ${declined.old}, new ${declined.new} (not part of the answer)`,
    `wrote no test: old ${unwritten.old}, new ${unwritten.new}; held, not part of the answer`,
    ...(unwritten.old || unwritten.new ? ['  a person should read a clear difference between these two: the answer leaves these items out'] : []),
    `settled: new wins ${wins}, loses ${losses}, over ${pairs} complete pair(s)`,
    ...(target ? [`target ${target}: better in ${improvements}, worse in ${regressions}, over ${targetPairs} pair(s), p = ${shown(p)}`] : []),
    `answer: ${decision}`,
  ]
  return { lines: lines.map(plain), answer, declined, unwritten }
}

export async function main(args, { env = process.env, print = console.log } = {}) {
  if (args.length === 1 && args[0] === '--help') { print(HELP); return 0 }
  const options = replayArgs(args)
  const providers = Object.fromEntries(SIDES.map(side => [side, replayProvider(options.arms[side], { env })]))
  let rows
  try { rows = JSON.parse(readFileSync(options.items, 'utf8')) } catch (error) { throw new Error(`Cannot read --items: ${error.message}`) }
  const plan = planReplay(options, rows, replayStateDir(env))
  const canCheck = isolation().pidns
  planLines(plan, providers, canCheck).forEach(line => print(line))
  if (!options.run) { print('Nothing was sent. Add --run to replay.'); return 0 }
  let versions, report
  const { signal } = await runReplayPairs(plan,
    (item, side, context) => replayArm(item, side, { ...context, version: versions[side], settings: options.arms[side],
      provider: providers[side], target: options.target, sources: plan.sources }),
    async ({ work }) => { versions = await loadVersions(plan, work) },
    outcome => {
      report = replayReport(outcome, options.target)
      return { versions: { old: plan.versions.old.revision, new: plan.versions.new.revision }, arms: options.arms, target: options.target,
        steps: outcome.steps, stoppedBy: outcome.signal, answer: report.answer, declined: report.declined, unwritten: report.unwritten, results: outcome.results }
    })
  report.lines.forEach(line => print(line))
  if (signal) { print(`Stopped by ${signal}`); return 128 + constants.signals[signal] }
  return EXIT[report.answer.decision]
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  // A Git hook exports GIT_DIR and others, which would aim every step at that repository.
  for (const key of Object.keys(process.env)) if (key.startsWith('GIT_')) delete process.env[key]
  try { process.exitCode = await main(process.argv.slice(2)) }
  catch (error) { console.error(`${plain(error.message)}\nSee --help.`); process.exitCode = error.stepsSent ? BROKE_OFF : NOT_RUN }
}
