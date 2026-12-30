#!/usr/bin/env node
// Dispatch PandaStack's command-line tools.
import { realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { inspectDoctor } from '../graphs/autobuild/tool/lib/doctor.mjs'
import { HostProviderUsageError, detectHostProvider } from '../core/skills/native-runtime/host-provider.mjs'

export async function main(args) {
  if (args?.[0] === 'agent') {
    const { agentStartMain } = await import('./agent-start.mjs')
    return agentStartMain(args.slice(1))
  }
  if (args?.[0] === 'provider-report') {
    const { providerReportMain } = await import('./provider-report.mjs')
    return providerReportMain(args.slice(1))
  }
  if (args?.[0] === 'problems') {
    const { problemsMain } = await import('./problems.mjs')
    return problemsMain(args.slice(1))
  }
  if (args?.[0] === 'refusal') {
    const { refusalMain } = await import('../graphs/hunt/skills/bughunt/refusal-cli.mjs')
    return refusalMain(args.slice(1))
  }
  if (args?.[0] === 'gc') {
    const { gcMain } = await import('./gc.mjs')
    return gcMain(args.slice(1))
  }
  if (args?.[0] === 'decision') {
    const { decisionMain } = await import('./decision-cli.mjs')
    return decisionMain(args.slice(1))
  }
  // The owner's plan approval: `pandastack approve ID [--repo PATH]`. Only approve; request stays agent-side.
  if (args?.[0] === 'approve') {
    const { approvalMain } = await import('../graphs/hunt/skills/bughunt/plan-approval.mjs')
    return approvalMain(args)
  }
  try {
    if (args[0] !== 'doctor') throw Error('usage')
    const options = {}, seen = new Set()
    for (let i = 1; i < args.length; i++) {
      const flag = args[i]
      if (!['--repo', '--backend', '--model', '--json'].includes(flag) || seen.has(flag)) throw Error('usage')
      seen.add(flag)
      if (flag === '--json') options.json = true
      else {
        const value = args[++i]
        if (!value || value.startsWith('--')) throw Error('usage')
        options[flag.slice(2)] = value
      }
    }
    if (!options.repo || (options.backend && !['claude', 'codex'].includes(options.backend)) ||
      (options.model !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/.test(options.model))) throw Error('usage')
    // No --backend: the app the user is in (Codex CLI or Claude Code) decides; see host-provider.mjs.
    const backend = options.backend ?? detectHostProvider({ env: process.env }).provider
    const report = await inspectDoctor({ repo: resolve(options.repo), backend,
      overrides: options.model === undefined ? {} : { model: options.model } })
    console.log(options.json ? JSON.stringify(report) : [`Doctor: ${report.status} (${report.backend})`,
      ...report.checks.map(c => `${c.status}: ${c.id}: ${c.message}`),
      ...Object.entries(report.settings.values).map(([key, value]) => `${key}: ${value ?? 'unknown'} (${report.settings.sources[key]})`)].join('\n'))
    return report.status === 'ready' ? 0 : 2
  } catch (error) {
    if (error instanceof HostProviderUsageError) { console.error(`pandastack: ${error.message}`); return 1 }
    console.error('Usage: pandastack doctor --repo PATH [--backend claude|codex] [--model MODEL] [--json]')
    return 1
  }
}
// Direct run only, also through a symlinked bin: import.meta.main (Node 24.2+) is never true for an import,
// whatever argv holds. Older Node falls back to comparing real paths, which `node -e` can fool.
const legacyMain = () => { try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)) } catch { return false } }
if (import.meta.main ?? (process.argv[1] && legacyMain())) process.exitCode = await main(process.argv.slice(2))
