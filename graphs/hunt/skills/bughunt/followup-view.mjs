import { readEvidence, renderReport } from '../../../../core/skills/findings/findings.mjs'
import { nativeArtifactPath, readRefusalAtCommon } from './native-status.mjs'
import { acceptedForReview, followupCommon, readFollowupLedger, readFollowups, readPr } from './followups.mjs'

import { closeFollowup, closureOf, receiptId } from './followup-closure.mjs'

const START_MARKER = '<!-- pandastack:accepted-followups -->'
const END_MARKER = '<!-- /pandastack:accepted-followups -->'
const START = `\n\n${START_MARKER}\n`
const END = `\n${END_MARKER}`
const escapeMarkdown = text => text.replace(/[&<>@]/g, c => `&#${c.charCodeAt(0)};`).replace(/[\\*_~`\[\]()!]/g, '\\$&')
const recordLine = r => `${r.id} (${r.severity}) · ${escapeMarkdown(r.why)} · <${r.tracked}> · ${r.acceptedAt}`

export function formatFollowupLedger(records, { closures = new Map(), includeClosed = false } = {}) {
  const visible = records.filter(r => includeClosed || !closures.get(receiptId(r)))
  const sorted = visible.sort((a, b) => a.acceptedAt.localeCompare(b.acceptedAt) || a.pr - b.pr || a.id.localeCompare(b.id))
  return sorted.length ? sorted.map(r => {
    const id = receiptId(r)
    const closed = closures.get(id)
    const state = closed ? ` · closed ${closed.closedAt} · ${escapeMarkdown(closed.why)}` : ''
    return `- PR #${r.pr} · ${recordLine(r)} · receipt ${id.slice(0, 12)}${state}`
  }).join('\n') : 'No open follow-ups.'
}

export function updateFollowupBody(body, records) {
  const start = body.indexOf(START)
  const end = body.indexOf(END)
  const hasSection = body.includes(START_MARKER) || body.includes(END_MARKER)
  if (hasSection && (start === -1 || end < start + START.length ||
      body.split(START_MARKER).length !== 2 || body.split(END_MARKER).length !== 2)) {
    throw Error('The accepted follow-ups section has ambiguous markers')
  }
  const section = records.length ? START + '## Accepted follow-ups\n\n' +
    records.map(r => `- ${recordLine(r)}`).join('\n') + END : ''
  return hasSection ? body.slice(0, start) + section + body.slice(end + END.length) : body + section
}

export function followupsMain(args, { repo = process.cwd(), loadPr = readPr, allowClosure = false } = {}) {
  try {
    if (args[0] === 'close') {
      if (!allowClosure) throw Error('Owner closure is disabled until the review guard is installed')
      if (args.length !== 4 || args[2] !== '--why') throw Error('Usage: pandastack followups close <id> --why "<reason>"')
      const closure = closeFollowup(followupCommon(repo), args[1], args[3])
      console.log(JSON.stringify(closure))
      return 0
    }
    if (!args.length || (args.length === 1 && args[0] === '--all')) {
      const common = followupCommon(repo)
      const records = readFollowups(common)
      const closures = new Map(records.map(r => [receiptId(r), closureOf(common, r)]))
      console.log(formatFollowupLedger(records, { closures, includeClosed: args[0] === '--all' }))
      return 0
    }
    if (args.length !== 2 || !['--pr-body', '--hunt-report'].includes(args[0]) ||
        !/^[1-9][0-9]*$/.test(args[1]) || !Number.isSafeInteger(Number(args[1]))) {
      throw Error('Usage: pandastack followups [--all | --pr-body <number> | --hunt-report <number>]')
    }
    const common = followupCommon(repo)
    const [mode, number] = args
    const ledger = readFollowupLedger(common, number)
    const use = (head, base) => readRefusalAtCommon(common) ? [] :
      acceptedForReview(repo, common, ledger, { pr: Number(number), head, base })
    if (mode === '--pr-body') {
      const pr = loadPr(repo, number, { body: true })
      if (pr?.number !== Number(number) || pr.state !== 'OPEN' || typeof pr.body !== 'string') {
        throw Error('Origin returned no matching open PR with a body')
      }
      process.stdout.write(updateFollowupBody(pr.body, use(pr.headRefOid, pr.baseRefOid)))
    } else {
      const evidence = nativeArtifactPath(common, `bughunt/pr-${number}/evidence`)
      process.stdout.write(renderReport(ledger, readEvidence(evidence), use(ledger.target?.head, ledger.target?.baseSha)))
    }
    return 0
  } catch (e) {
    console.error(`pandastack followups: ${e.message}`)
    return 2
  }
}
