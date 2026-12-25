import { createHash } from 'node:crypto'
import { nativeArtifactPath, readNativeArtifact } from './native-status.mjs'
import { followupFilename, isFollowupNote, readFollowups } from './followups.mjs'
import { publishOwnerRecord } from './plan-approval.mjs'

export const receiptId = record => createHash('sha256').update(followupFilename(record)).digest('hex')
const filename = record => `${followupFilename(record)}.closed`

export function closureOf(common, record) {
  const bytes = readNativeArtifact(common, `pandastack/followups/${filename(record)}`, 8192, { absent: true })
  if (!bytes) return null
  const r = JSON.parse(bytes)
  if (r.receipt !== receiptId(record) || !isFollowupNote(r.why) ||
      typeof r.closedAt !== 'string' || new Date(r.closedAt).toISOString() !== r.closedAt) {
    throw Error('Invalid follow-up closure')
  }
  return r
}

export function closeFollowup(common, id, why) {
  if (typeof id !== 'string' || !/^(?:F[1-9][0-9]*|[0-9a-f]{12,64})$/.test(id) || !isFollowupNote(why)) {
    throw Error('A receipt ID and one-line closure reason are required')
  }
  const matches = readFollowups(common).filter(r => r.id === id || receiptId(r).startsWith(id))
  if (!matches.length) throw Error('No follow-up matches that ID')
  if (matches.length !== 1) throw Error(`The follow-up ID is ambiguous. Use ${matches.map(receiptId).join(' or ')}`)
  const [record] = matches
  const closure = { receipt: receiptId(record), why, closedAt: new Date().toISOString() }
  const dir = nativeArtifactPath(common, 'pandastack/followups')
  const { result: created } = publishOwnerRecord(dir, filename(record), closure)
  return created ? closure : closureOf(common, record)
}
