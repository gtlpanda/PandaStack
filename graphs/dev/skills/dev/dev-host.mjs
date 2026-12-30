// Only this entry opts in. Neither an args file nor a workflow can set the policy.
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { graphHostMain } from '../../../../core/skills/native-runtime/graph-host.mjs'
import { failedCompletion } from '../../../../core/skills/native-runtime/completion.mjs'
import { readBuilderSandbox } from '../../../../core/skills/native-runtime/codex-mode.mjs'
import { reviewGateArgs } from '../../../../core/skills/native-runtime/codex-exec.mjs'
import { trustedReviewGate } from '../../../hunt/skills/bughunt/codex-hook.mjs'
import { sha, canonical } from '../../../../core/skills/native-runtime/boundary.mjs'
import { snapshot, verify } from './scope-check.mjs'
import { locate } from './dev-native.mjs'
import { checkKit, runVerification } from './host-verify.mjs'
import { candidates, listFiles, runAcceptance } from './host-accept.mjs'
import { acceptanceTargets, citationCandidates, confirm, mentionsJs } from './host-accept-cite.mjs'

function configure(input, instructions, cwd) {
  const { installationRoot: root, runDir, invocationId, args, provider } = input
  const { top: repo, stateDir } = locate(cwd)
  if (input.workflowId !== 'dev-build' || input.offeringId !== 'dev' || input.maxConcurrentSubagents !== 1 ||
      args.repo !== repo || cwd !== repo || realpathSync(root) !== resolve(import.meta.dirname, '../../../..') ||
      !/^dev-\d{8}T\d{6}Z-[a-f0-9]{8}$/.test(invocationId) ||
      runDir !== join(stateDir, 'native-runs', invocationId)) throw Error('Invalid dev host binding')

  const kit = checkKit(root, repo)
  const scope = sha(readFileSync(join(import.meta.dirname, 'scope-check.mjs')))
  const provenance = JSON.stringify({ version: 2, scope, verification: 'host', invocationId, root, repo, kit })
  const record = join(runDir, 'host-verification.json')
  try {
    mkdirSync(runDir, { mode: 0o700 })
    writeFileSync(record, provenance, { flag: 'wx', mode: 0o600 })
  } catch (error) {
    if (error.code !== 'EEXIST' || readFileSync(record, 'utf8') !== provenance) throw error
  }

  const writer = name => name === 'implementer' || name === 'fixer'
  const proofFile = id => join(runDir, 'scope-' + id + '.json')
  async function scoped(request) {
    const { callId, agentType, workflowPath, selection } = request
    const prefix = instructions.get(agentType) + '\n\n'
    const prompt = request.prompt.slice(prefix.length)
    const build = agentType === 'implementer'
    const expected = build ? ['dev-build'] : ['dev-build', 'harness-repair']
    let token, completion, report
    try {
      if (!request.prompt.startsWith(prefix) || canonical(workflowPath) !== canonical(expected) || request.workflowId !== expected.at(-1))
        throw Error('Invalid writer path')
      const { allowedFiles } = JSON.parse(prompt.split('\n', 1)[0])
      token = snapshot(repo, allowedFiles).token
    } catch (e) { report = { error: e.message } }
    if (token) {
      // An uncertain dispatch leaves the lock in place. Only a settled
      // provider call (including a refusal) can be followed by verification.
      completion = await provider.runLeaf(request)
      if (request.signal.aborted) throw Error('Writer interrupted')
      try { report = verify(repo, token) }
      catch (e) { report = { error: e.message } }
    }
    // Clean usage-limit attempts are deferred and can dispatch again under
    // the same call ID. Drift must stop even that retry.
    if (!report.error && !report.violations.length && completion.code === 'USAGE_LIMIT') return completion
    if (report.error || report.violations.length) {
      if (completion?.outcome === 'failed') report.providerFailure = completion.code
      const failure = build ? { done: false, tests_added: [], test_changes: [], unchecked: [] }
        : { fixed: [], unfixed: [] }
      const { violations = [], ignored = [], ...details } = report
      const sample = violations.slice(0, 50).map(path => path.slice(0, 1024))
      const summary = { ...details, violationCount: violations.length, ignoredCount: ignored.length,
        violations: sample, truncated: violations.length > 50 || sample.some((path, i) => path !== violations[i]) }
      const json = JSON.stringify({ ...failure, touched: [], verify_verdict: 'NOT_RUN',
        summary: 'DEV_SCOPE:' + JSON.stringify(summary) })
      completion = { outcome: 'returned', wire: { json }, usage: completion?.usage ?? null,
        receipt: completion?.receipt ?? { ...selection, invocationId: 'scope:' + callId } }
    }
    const proof = { callId, promptHash: sha(prompt), report, digest: sha(canonical([report, completion])) }
    writeFileSync(proofFile(callId), JSON.stringify(proof), { mode: 0o600, flag: 'wx' })
    return completion
  }

  // The runtime can return a completed reservation without visiting runLeaf.
  // Check its origin under the store lock, including after a usage pause.
  input.guardReplay = store => ({
    ...store,
    async reserve(binding, options) {
      const saved = await store.reserve(binding, options)
      // Failed reservations (including manually reconciled calls and
      // oversized prompts) can never advance the graph as a successful edit.
      if (writer(binding.agentType) && saved.completion?.outcome === 'returned') {
        const proof = JSON.parse(readFileSync(proofFile(binding.callId)))
        if (proof.callId !== binding.callId || proof.promptHash !== binding.promptHash ||
            !proof.report || proof.digest !== sha(canonical([proof.report, saved.completion]))) throw Error('Invalid writer replay')
      }
      if (binding.agentType === 'checker' && saved.completion?.outcome === 'returned') {
        const { receipt, usage, wire } = saved.completion
        const proof = JSON.parse(readFileSync(join(runDir, 'verify-' + binding.callId + '.json')))
        if (receipt.invocationId !== 'host-verify:' + binding.callId || usage !== null ||
            proof.kit !== kit || !proof.ref?.complete || JSON.stringify(proof.result) !== wire.json) {
          throw Error('Invalid host replay')
        }
      }
      return saved
    },
  })

  // The auditor's sandbox cannot run JS tests. The host runs every cited test file itself (accepted below).
  async function accepted(request) {
    const { selection, callId, workflowPath, signal, deadlineMs } = request
    const id = 'host-accept:' + callId
    const prefix = instructions.get('acceptance-auditor') + '\n\n'
    if (JSON.stringify(workflowPath) !== '["dev-build"]' || request.workflowId !== 'dev-build' ||
        !request.prompt.startsWith(prefix)) return failedCompletion({ selection, invocationId: id, code: 'HOST_ACCEPT_FAILED' })
    const completion = await provider.runLeaf(request)
    if (completion.outcome !== 'returned') return completion
    let parsed
    try { parsed = JSON.parse(completion.wire.json) } catch { return completion }
    // A malformed answer goes back as is: the runtime's own contract check rejects it.
    if (parsed === null || typeof parsed !== 'object' || !Array.isArray(parsed.criteria)) return completion
    const met = c => c !== null && typeof c === 'object' && c.status === 'MET' && typeof c.evidence === 'string'
    const criteria = parsed.criteria.map(c => met(c) ? { ...c, evidence: c.evidence.split(repo + '/').join('') } : c)
    const mets = criteria.filter(met)
    // Evidence with no .js/.mjs/.cjs ending needs no host discovery, so git is never read for it.
    if (!mets.some(c => mentionsJs(c.evidence))) return completion
    try {
      // Trust rule A, per MET, against the names git lists: every JS path:L resolves to a listed file, and every test
      // file named is cited with :L and served. Escalates before any test runs. Git is asked only about the names the
      // evidence could cite, so discovery is bounded by the evidence, not the size of the repository.
      const listed = await listFiles({ repo, paths: citationCandidates(mets) })
      const { unmatched, tests } = acceptanceTargets(mets, listed)
      const served = unmatched || !tests.length ? [] : await candidates({ repo, paths: tests })
      if (unmatched || served.length !== tests.length) {
        return failedCompletion({ selection, invocationId: id, code: 'HOST_ACCEPT_UNMATCHED' })
      }
      if (!served.length) return completion
      const results = await runAcceptance({ root, repo, runDir, signal, deadlineMs,
        files: served.map(s => s.kind === 'vitest' ? { path: s.path, harness: false, vitest: s.vitest }
          : { path: s.path, harness: s.kind !== 'node' }) })
      const verdict = confirm(criteria, served.map(s => ({ ...s, result: results.find(r => r.path === s.path) })), listed)
      if (verdict.outcome === 'escalate') return failedCompletion({ selection, invocationId: id, code: verdict.code })
      return { ...completion, wire: { json: JSON.stringify({ ...parsed, criteria: verdict.criteria }) } }
    } catch (error) {
      if (signal.aborted || error?.uncertain) throw error
      const message = typeof error?.message === 'string' ? error.message.slice(0, 2000) : ''
      writeFileSync(join(runDir, 'accept-' + callId + '-refused.txt'), message, { mode: 0o600, flag: 'w' })
      const named = ['HOST_ACCEPT_GIT', 'HOST_ACCEPT_READ', 'HOST_ACCEPT_TOO_MANY', 'HOST_ACCEPT_NO_RUNNER']
      const code = named.includes(error?.code) ? error?.code : 'HOST_ACCEPT_FAILED'
      return failedCompletion({ selection, invocationId: id, code })
    }
  }

  for (const name of ['implementer', 'fixer']) {
    instructions.set(name, JSON.stringify({ verification: 'host' }) + '\n' + instructions.get(name))
  }
  instructions.set('acceptance-auditor', '{"acceptance":"host"}\n' + instructions.get('acceptance-auditor'))
  input.runLeaf = async request => {
    if (writer(request.agentType)) return scoped(request)
    if (request.agentType === 'acceptance-auditor') return accepted(request)
    if (request.agentType !== 'checker') return provider.runLeaf(request)
    const { selection, callId, workflowPath, signal, deadlineMs } = request
    const id = 'host-verify:' + callId
    try {
      if (!['["dev-build"]', '["dev-build","harness-repair"]'].includes(JSON.stringify(workflowPath)) ||
          workflowPath.at(-1) !== request.workflowId) throw Error('Invalid checker path')
      const result = await runVerification({ root, repo, runDir, callId, signal, deadlineMs })
      return { outcome: 'returned', wire: { json: JSON.stringify(result) }, usage: null,
        receipt: { ...selection, invocationId: id } }
    } catch (error) {
      if (signal.aborted || error.uncertain) throw error
      const code = error.code === 'HOST_ACCOUNT_HOME_HAS_GIT_ANCESTRY' ? error.code : 'HOST_VERIFY_FAILED'
      return failedCompletion({ selection, invocationId: id, code })
    }
  }
}

// Asked before every edit worker. The setting comes from this process's own environment, never the args file's; the gate
// is looked up where the worker will run. An unclear setting keeps the sandbox on; a gate that is not trusted stops the
// worker. Either way a note says why.
const builderGate = file => async ({ signal, timeoutMs }) => {
  // The reason is saved in the run directory or, when it cannot be, in a file beside it. It is never printed: stderr
  // holds the host's one JSON error line, or nothing. If neither file can be written this throws, and the worker does
  // not start.
  const note = (name, text) => {
    try { writeFileSync(join(file.runDir, name), `${text}\n`, { mode: 0o600 }) } catch (error) {
      const unsaved = `${text} (${name} could not be written: ${error.message})`
      try { writeFileSync(`${file.runDir}.${name}`, `${unsaved}\n`, { mode: 0o600 }) } catch (e) {
        throw Error(`${unsaved} (nor could the file beside the run directory: ${e.message})`)
      }
    }
  }
  try {
    const { builderSandbox, reason } = readBuilderSandbox({ env: process.env })
    if (reason) note('builder-sandbox.txt', reason)
    if (builderSandbox === 'on') return null
    return await trustedReviewGate({ codexBin: file.codexBin, env: file.env, gateArgs: reviewGateArgs, signal, timeoutMs })
  } catch (error) {
    note('builder-refused.txt', `The edit worker was not started: ${error.message}`)
    throw error
  }
}

process.exitCode = await graphHostMain(process.argv.slice(2), configure, undefined, undefined, builderGate)
