import { constants, openSync, closeSync, fstatSync, readSync, writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { runSuite, validateSuite, sealArtifact } from './suite.mjs'
import { compareTrials } from './compare.mjs'

const MAX_INPUT_BYTES = 2 * 1024 * 1024
const HELP = `Offline historical mock evaluation (no live providers)
Usage:
  node scripts/evals/cli.mjs run --mock before|reference|partial --repetitions N --out FILE
  node scripts/evals/cli.mjs compare --baseline FILE --candidate FILE --out FILE
  node scripts/evals/cli.mjs --help
Repetitions: decimal integer 1..10. Outputs must not exist; parents must exist.
Digests pin JSON values/order, not authenticity. eligibleForReview is not promotion.`

function parse(args) {
  const [command, ...flags] = args
  const allowed = command === 'run' ? ['--mock', '--repetitions', '--out'] :
    command === 'compare' ? ['--baseline', '--candidate', '--out'] : null
  if (!allowed || flags.length !== allowed.length * 2) throw Error('Invalid command or flags')
  const values = {}
  for (let i = 0; i < flags.length; i += 2) {
    const flag = flags[i], value = flags[i + 1]
    if (!allowed.includes(flag) || Object.hasOwn(values, flag) || !value || value.startsWith('--')) {
      throw Error('Invalid, missing or repeated flag')
    }
    values[flag] = value
  }
  if (command === 'run' && (!['before', 'reference', 'partial'].includes(values['--mock']) ||
      /^(?:[1-9]|10)$/.exec(values['--repetitions'])?.[0] !== values['--repetitions'])) {
    throw Error('Invalid scenario or repetitions')
  }
  return { command, values }
}

function readSuite(file) {
  // Check the opened descriptor, do not follow a final-component symlink, and
  // bound the read itself. No candidate commands or paths are decoded from JSON.
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.size > MAX_INPUT_BYTES) throw Error('Input must be a regular file of at most 2 MiB')
    const buffer = Buffer.alloc(MAX_INPUT_BYTES + 1)
    let count = 0
    while (count < buffer.length) {
      const bytes = readSync(fd, buffer, count, buffer.length - count, null)
      if (!bytes) break
      count += bytes
    }
    if (count > MAX_INPUT_BYTES) throw Error('Input exceeds 2 MiB')
    return validateSuite(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, count))))
  } finally { closeSync(fd) }
}

export function main(args) {
  if (args.length === 1 && args[0] === '--help') { console.log(HELP); return 0 }
  try {
    const { command, values } = parse(args)
    let artifact, status
    if (command === 'run') {
      artifact = runSuite({ scenario: values['--mock'], repetitions: Number(values['--repetitions']) })
      status = artifact.trials.some(t => ['adapter_error', 'evaluator_error', 'environment_error'].includes(t.outcome)) ? 2 :
        artifact.trials.every(t => t.accepted) ? 0 : 1
    } else {
      const baseline = readSuite(values['--baseline']), candidate = readSuite(values['--candidate'])
      const comparison = compareTrials({ baseline: baseline.trials, candidate: candidate.trials })
      artifact = sealArtifact({ schemaVersion: 1, kind: 'eval-comparison', mode: 'historical-mock-replay',
        baselineDigest: baseline.digest, candidateDigest: candidate.digest, comparison })
      status = comparison.decision === 'eligibleForReview' ? 0 : comparison.decision === 'reject' ? 1 : 2
    }
    writeFileSync(values['--out'], JSON.stringify(artifact, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
    console.log(`historical-mock-replay: ${artifact.comparison?.decision ?? `${artifact.trials.filter(t => t.accepted).length}/${artifact.trials.length} accepted`}`)
    return status
  } catch (error) {
    // Do not echo input contents or paths that might contain sensitive data.
    console.error(`Evaluation failed (${error.code ?? 'INVALID_INPUT'}). See --help for usage.`)
    return 2
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main(process.argv.slice(2))
