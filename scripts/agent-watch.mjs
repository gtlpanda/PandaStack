import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs'
import { stripVTControlCharacters } from 'node:util'

const usage = 'Usage: pandastack agent watch [--file PATH | --text TEXT] (default: read stdin)'
const inputLimit = 256 * 1024
const decoder = new TextDecoder('utf-8', { fatal: true })
const divider = /^[─━═]{3,}$/
const prompt = /^[›❯](?:\s+(.*))?$/u
const placeholders = new Set(['Ask Codex to do anything', 'Ask a follow-up question'])
const footer = /^(?:gpt-[\w.-]+(?: [\w-]+){0,4}\s*·|\? for shortcuts\b)/i
const working = /^(?:Working|Thinking|Running)\s*(?:…|\.\.\.)?\s*\([^)]*\besc to interrupt\b[^)]*\)$/i
const usageLimit = /^(?:you(?:['’]ve| have) hit your usage limit|your usage limit has been reached|usage limit reached)(?:[.!,:…]|$)/i
const trust = /^(?:trust this repository|do you trust (?:the (?:contents|files) (?:in|of) )?this (?:working )?(?:directory|folder|repository|workspace))\?$/i
const ended = /^(?:the provider ended (?:this|your) (?:session|turn)|(?:the |your )?session (?:was |has been )?ended by the provider)(?:[.!…]|$)/i
const contentNotice = /^This content can['’]t be shown(?:[.!:…]|$)/i

function screenLines(text) {
  return stripVTControlCharacters(text).replace(/\r\n/g, '\n').trimEnd().split('\n')
    .slice(-32).map(line => line.split('\r').at(-1).trim())
}

function findComposer(lines) {
  let unframed = null
  for (let index = lines.length - 1; index >= Math.max(0, lines.length - 16); index--) {
    const match = prompt.exec(lines[index])
    if (!match) continue
    const first = match[1] ?? ''
    const below = lines.slice(index + 1)
    const closing = below.findIndex(line => divider.test(line))
    const framed = index > 0 && divider.test(lines[index - 1]) && closing >= 0
    const ownFooter = footer.test(below.find(line => line && !divider.test(line)) ?? '')
    const typed = first && !placeholders.has(first)
    if (framed) {
      const more = below.slice(0, closing).some(Boolean)
      return { start: index, end: index + closing + 1, state: typed || more ? 'unsent' : 'idle' }
    }
    if (!unframed && (ownFooter || (placeholders.has(first) && !below.some(Boolean)))) {
      unframed = { start: index, end: index, state: typed ? 'unsent' : 'idle' }
    }
  }
  return unframed
}

function noticeAt(rows, index) {
  const raw = rows[index]
  const line = raw.replace(/^[•■✢✳✶✻✽◦‼!]+\s*/u, '')
  if (working.test(line)) return 'working'
  if (usageLimit.test(line)) return 'usage-limit'
  if (trust.test(line)) return 'trust-prompt'
  if (ended.test(line)) return 'provider-ended'
  const detail = rows.slice(index, index + 6).join(' ')
  if (contentNotice.test(line) &&
      (raw.startsWith('■ ') || /\b(?:Daybreak|Trusted Access|cybersecurity requests)\b/i.test(detail))) {
    return 'provider-ended'
  }
  return null
}

function classifyScreen(text) {
  const lines = screenLines(text)
  const composer = findComposer(lines)
  const history = composer ? lines.slice(0, composer.start) : lines
  const submitted = composer ? history.findLastIndex(line => /^›\s+\S/u.test(line)) : -1
  const evidence = history.slice(submitted + 1)
  if (composer) evidence.push(...lines.slice(composer.end + 1))
  // A visible live spinner can supersede an earlier banner in the same capture.
  for (let index = evidence.length - 1; index >= 0; index--) {
    const notice = noticeAt(evidence, index)
    if (notice) return notice
  }
  return composer?.state ?? 'unknown'
}

function readBounded(fd) {
  const buffer = Buffer.allocUnsafe(inputLimit + 1)
  let length = 0, received
  while (length < buffer.length &&
      (received = readSync(fd, buffer, length, buffer.length - length, null))) length += received
  if (length > inputLimit) throw Error('size limit')
  return decoder.decode(buffer.subarray(0, length))
}

function readFile(file) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.size > inputLimit) throw Error('unsupported file')
    return readBounded(fd)
  } finally { closeSync(fd) }
}

export function agentWatchMain(args) {
  const [option, value] = args
  if ((args.length === 0 && process.stdin.isTTY) ||
      (args.length !== 0 && (args.length !== 2 || !['--file', '--text'].includes(option) || (option === '--file' && !value)))) {
    console.error(usage)
    return 1
  }

  try {
    const text = args.length === 0 ? readBounded(0) : option === '--file' ? readFile(value) : value
    if (Buffer.byteLength(text) > inputLimit) throw Error('size limit')
    console.log(classifyScreen(text))
    return 0
  } catch {
    console.error('pandastack agent watch: could not read a screen of at most 256 KiB')
    return 1
  }
}
