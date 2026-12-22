// Only this entry opts in. Neither an args file nor a workflow can set the policy.
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { graphHostMain } from '../../../../core/skills/native-runtime/graph-host.mjs'
import { failedCompletion } from '../../../../core/skills/native-runtime/completion.mjs'
import { locate } from './dev-native.mjs'
import { checkKit, runVerification } from './host-verify.mjs'

function configure(input, instructions, cwd) {
  const { installationRoot: root, runDir, invocationId, args, provider } = input
  const { top: repo, stateDir } = locate(cwd)
  if (input.workflowId !== 'dev-build' || input.offeringId !== 'dev' || input.maxConcurrentSubagents !== 1 ||
      args.repo !== repo || cwd !== repo || realpathSync(root) !== resolve(import.meta.dirname, '../../../..') ||
      !/^dev-\d{8}T\d{6}Z-[a-f0-9]{8}$/.test(invocationId) ||
      runDir !== join(stateDir, 'native-runs', invocationId)) throw Error('Invalid dev host binding')

  const kit = checkKit(root, repo)
  const provenance = JSON.stringify({ version: 1, verification: 'host', invocationId, root, repo, kit })
  const record = join(runDir, 'host-verification.json')
  try {
    mkdirSync(runDir, { mode: 0o700 })
    writeFileSync(record, provenance, { flag: 'wx', mode: 0o600 })
  } catch (error) {
    if (error.code !== 'EEXIST' || readFileSync(record, 'utf8') !== provenance) throw error
  }

  // The runtime can return a completed reservation without visiting runLeaf.
  // Check its origin under the store lock, including after a usage pause.
  input.guardReplay = store => ({
    ...store,
    async reserve(binding, options) {
      const saved = await store.reserve(binding, options)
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

  for (const name of ['implementer', 'fixer']) {
    instructions.set(name, JSON.stringify({ verification: 'host' }) + '\n' + instructions.get(name))
  }
  input.runLeaf = async request => {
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

process.exitCode = await graphHostMain(process.argv.slice(2), configure)
