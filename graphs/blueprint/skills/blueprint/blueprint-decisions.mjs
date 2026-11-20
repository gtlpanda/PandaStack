// blueprint-decisions.mjs — /blueprint SKILL.md sections 3-6 decision rules as
// code (spec/contracts/codex-parity-cp-04b.md). It turns the human's interview,
// gate and approval-edit answers into state.json through CP-04a's writer, and
// deletes the design and backlog runs a changed answer invalidates.
// Synchronous. It never runs a graph and never touches git.
import { lstatSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import {
  FILES, freshness, readRequest, readRun, readState, redactSecrets, validateState, writeState,
} from './blueprint-state.mjs'

const CODES = ['INVALID_INPUT', 'STATE_EXISTS', 'MALFORMED', 'NOT_NEEDS_HUMAN', 'NOT_BACKLOG_READY', 'STALE_RUN',
  'DUPLICATE_ID', 'UNKNOWN_ID', 'MISSING_ANSWER', 'BAD_PREFLIGHT', 'GATE_ROUNDS_EXHAUSTED', 'IO_ERROR']
export const BLUEPRINT_DECISION_CODES = Object.freeze(Object.fromEntries(CODES.map(c => [c, c])))

const ID = /^[A-Z][0-9]{1,9}$/
const D_ID = /^D([0-9]{1,9})$/
const GATE_NOTE = 'design gate'
const EDIT_TEXT = 'approval edit'
const OVERRIDE_NOTE = 'override'
const MAX_GATE_ROUNDS = 2

function fail(code, extra = {}) {
  const error = new Error(`Blueprint decisions: ${code}.`)
  error.code = code
  Object.assign(error, extra)
  throw error
}

const isPlain = v => v !== null && typeof v === 'object' && !Array.isArray(v) &&
  (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null)
const nonEmpty = s => typeof s === 'string' && s.trim() !== ''
const hasExactly = (o, keys) => Object.keys(o).length === keys.length && keys.every(k => Object.hasOwn(o, k))
const onlyKeys = (o, keys) => Object.keys(o).every(k => keys.includes(k))
const firstSeen = list => [...new Set(list)]

// ---------- caller input ----------
function options(value, allowed, required) {
  if (!isPlain(value) || !onlyKeys(value, allowed) || !required.every(k => Object.hasOwn(value, k))) fail('INVALID_INPUT')
  return value
}
function answerList(value) {
  if (!Array.isArray(value)) fail('INVALID_INPUT')
  for (const a of value) {
    if (!isPlain(a) || !hasExactly(a, ['id', 'answer'])) fail('INVALID_INPUT')
    if (typeof a.id !== 'string' || !ID.test(a.id) || !nonEmpty(a.answer)) fail('INVALID_INPUT')
  }
  return value
}
const freeText = text => redactSecrets(text.trim())

// Duplicates, then unknown ids, then missing ones; each refusal names every id of its kind.
function checkIds(groups) {
  const dup = []
  for (const { given } of groups) {
    const seen = new Set()
    for (const a of given) { if (seen.has(a.id)) dup.push(a.id); seen.add(a.id) }
  }
  if (dup.length) fail('DUPLICATE_ID', { ids: firstSeen(dup) })
  const unknown = groups.flatMap(({ given, known }) => given.filter(a => !known.includes(a.id)).map(a => a.id))
  if (unknown.length) fail('UNKNOWN_ID', { ids: firstSeen(unknown) })
  const missing = groups.filter(g => g.required).flatMap(({ given, known }) => known.filter(id => !given.some(a => a.id === id)))
  if (missing.length) fail('MISSING_ANSWER', { ids: missing })
}

// ---------- files ----------
function exists(dir, file) {
  try { lstatSync(join(dir, file)); return true } catch (e) {
    if (e && e.code === 'ENOENT') return false
    return fail('IO_ERROR', { file })
  }
}
// A changed answer invalidates the design and the backlog. meta.json holds only
// their two basis entries, so it goes too.
function dropDownstream(dir) {
  for (const file of [FILES.run3, FILES.run2, FILES.meta]) {
    try { unlinkSync(join(dir, file)) } catch (e) { if (!e || e.code !== 'ENOENT') fail('IO_ERROR', { file }) }
  }
}
function save(dir, state) {
  const stored = writeState(dir, state)
  dropDownstream(dir)
  return stored
}

// ---------- run1 (the interview ledger) ----------
function interviewOf(run1) {
  const bad = () => fail('MALFORMED', { file: FILES.run1 })
  const { questions, preflight, assumptions } = run1
  if (!Array.isArray(questions) || questions.length === 0) bad()
  for (const q of questions) {
    if (!isPlain(q) || typeof q.id !== 'string' || !ID.test(q.id) || typeof q.question !== 'string') bad()
    if (!Array.isArray(q.options) || !q.options.every(o => isPlain(o) && typeof o.label === 'string')) bad()
    if (!Array.isArray(q.resolves) || !q.resolves.every(r => typeof r === 'string')) bad()
  }
  if (!Array.isArray(preflight) || !preflight.every(p => isPlain(p) &&
    ['what', 'why', 'needed_by'].every(k => typeof p[k] === 'string'))) bad()
  if (!Array.isArray(assumptions) || !assumptions.every(a => isPlain(a) && typeof a.id === 'string' && ID.test(a.id))) bad()
  const ids = [...questions.map(q => q.id), ...assumptions.map(a => a.id)]
  if (new Set(ids).size !== ids.length) bad()
  return { questions, preflight, assumptions }
}

// ---------- applyInterviewAnswers (SKILL.md 3.2-3.5) ----------
export function applyInterviewAnswers(dir, opts) {
  options(opts, ['answers', 'have', 'overrides'], ['answers'])
  const answers = answerList(opts.answers)
  const overrides = answerList(opts.overrides === undefined ? [] : opts.overrides)
  const have = opts.have === undefined ? [] : opts.have
  if (!Array.isArray(have) || !have.every(h => typeof h === 'string')) fail('INVALID_INPUT')

  const request = readRequest(dir)
  if (exists(dir, FILES.state)) fail('STATE_EXISTS', { file: FILES.state })
  const run1 = readRun(dir, 1)
  if (run1.status !== 'needs-human') fail('NOT_NEEDS_HUMAN', { file: FILES.run1 })
  const { questions, preflight, assumptions } = interviewOf(run1)

  checkIds([
    { given: answers, known: questions.map(q => q.id), required: true },
    { given: overrides, known: assumptions.map(a => a.id), required: false },
  ])
  const names = preflight.map(p => p.what)
  if (new Set(have).size !== have.length || !have.every(h => names.includes(h))) fail('BAD_PREFLIGHT')

  const decisions = questions.map(q => {
    const given = answers.find(a => a.id === q.id).answer
    const answer = q.options.some(o => o.label === given) ? given : freeText(given)
    return { id: q.id, question: q.question, answer, resolves: [...q.resolves], note: null }
  })
  for (const a of assumptions) {
    const o = overrides.find(x => x.id === a.id)
    if (o) decisions.push({ id: a.id, question: typeof a.assumption === 'string' ? a.assumption : '', answer: freeText(o.answer), resolves: [], note: OVERRIDE_NOTE })
  }
  const state = {
    request: request.request,
    docs: request.docs,
    brief: run1.brief,
    decisions,
    assumptions: assumptions.filter(a => !overrides.some(o => o.id === a.id)),
    preflight: preflight.map(p => ({ what: p.what, why: p.why, needed_by: p.needed_by, have: have.includes(p.what) })),
    gateRounds: 0,
  }
  if (!validateState(state)) fail('MALFORMED', { file: FILES.run1 })
  return save(dir, state)
}

// ---------- D<n> ----------
function nextDecisionId(state) {
  const ids = new Set([...state.decisions.map(d => d.id), ...state.assumptions.map(a => a.id)])
  let n = 1
  for (const id of ids) { const m = D_ID.exec(id); if (m) n = Math.max(n, Number(m[1]) + 1) }
  while (ids.has(`D${n}`)) n++
  return `D${n}`
}

// ---------- applyGateAnswers (SKILL.md 4.2 needs-human, 5.2 needs-human) ----------
function pendingGate(dir) {
  const run3 = exists(dir, FILES.run3)
  const n = run3 ? 3 : 2
  const file = run3 ? FILES.run3 : FILES.run2
  const run = readRun(dir, n)
  if (run.status !== 'needs-human') fail('NOT_NEEDS_HUMAN', { file })
  const fresh = freshness(dir)
  if ((n === 2 ? fresh.design : fresh.backlog) !== 'fresh') fail('STALE_RUN', { file })
  return { run, file }
}

export function applyGateAnswers(dir, opts) {
  options(opts, ['answers'], ['answers'])
  const answers = answerList(opts.answers)
  const state = readState(dir)
  if (state.gateRounds >= MAX_GATE_ROUNDS) fail('GATE_ROUNDS_EXHAUSTED')
  const { run, file } = pendingGate(dir)

  const known = [...state.decisions.map(d => d.id), ...state.assumptions.map(a => a.id)]
  const qs = run.questions
  if (!Array.isArray(qs) || qs.length === 0 || !qs.every(q => isPlain(q) && hasExactly(q, ['about', 'question']) &&
    nonEmpty(q.question) && (q.about === null || (typeof q.about === 'string' && known.includes(q.about))))) {
    fail('MALFORMED', { file })
  }
  const gateIds = qs.map((_, i) => `G${i + 1}`)
  checkIds([{ given: answers, known: gateIds, required: true }])

  qs.forEach((q, i) => {
    const answer = freeText(answers.find(a => a.id === gateIds[i]).answer)
    const decision = state.decisions.find(d => d.id === q.about)
    if (decision) { decision.answer = answer; decision.note = GATE_NOTE; return }
    const k = state.assumptions.findIndex(a => a.id === q.about)
    const id = k >= 0 ? q.about : nextDecisionId(state)
    if (k >= 0) state.assumptions.splice(k, 1)
    state.decisions.push({ id, question: q.question, answer, resolves: [], note: GATE_NOTE })
  })
  state.gateRounds += 1
  return save(dir, state)
}

// ---------- applyApprovalEdit (SKILL.md 6.4) ----------
export function applyApprovalEdit(dir, opts) {
  options(opts, ['edit'], ['edit'])
  if (!nonEmpty(opts.edit)) fail('INVALID_INPUT')
  const state = readState(dir)
  const run3 = readRun(dir, 3)
  if (run3.status !== 'backlog-ready') fail('NOT_BACKLOG_READY', { file: FILES.run3 })
  if (freshness(dir).backlog !== 'fresh') fail('STALE_RUN', { file: FILES.run3 })
  state.decisions.push({ id: nextDecisionId(state), question: EDIT_TEXT, answer: freeText(opts.edit), resolves: [], note: EDIT_TEXT })
  return save(dir, state)
}
