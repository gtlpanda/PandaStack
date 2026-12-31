// What a proposed fix may change. What is not allowed here is refused, and nothing that judges a change is ever allowed.
//
// What it promises about private text: an added line, or the name of an added file, is refused when it holds
// - a word that the public base does not have, or such a number of six digits or more. Words are split at every sign, at
//   capitals and at digits, so a private name in an unusual spelling is mostly an unknown word too;
// - as it is written: a secret, a long random value, a name or a text the caller gives, an email address, or a path in a home folder (below
//   /home, /Users, /root, C:\Users, ~/ or $HOME/), unless the base has it.
// INTENDED: text is compared as it is written, so public text in another spelling, or with a sign right behind it, may be refused, and
// what looks like a secret is, unless the base has that whole line. That costs one proposal, and is never the other way round.
// NOT promised: private text made only of words that the base has, in an unusual spelling, as `person@company\.test`. A person
// reads the draft. The price: of the 183 commits of 12 days with at most 40 changed lines and 300 in tests, 63 % would pass.
// 56 are refused only for new words, 29 of them for a single one.
import { homedir, userInfo } from 'node:os'
import { basename } from 'node:path'
import { scrub } from '../core/skills/papercut/papercut.mjs'
import { TEST_FILE } from '../graphs/build/skills/build-app/driver/checks.mjs'
import { safeGit } from '../graphs/hunt/skills/bughunt/git-env.mjs'

export const MAX_LINES = 40
const MAX_TEST_LINES = 300
export const CATALOG = 'spec/offering-capabilities.json'
const MAY_CHANGE = /^(?:core|graphs|kit|scripts|docs)\/|^readme\.md$/
// Programs, and settings that a program reads, may change only when they are here. Each one judges no change, no judge reaches it by
// an import or by its name, and it uses no other file of ours: the test looks for the last two. A new or unknown program is refused.
export const PROGRAMS = ['core/skills/gtm-brief/gtm-brief.mjs']
const TEXT = /\.md$/
// A new test is one file that test-workflow.mjs runs. Another file in a test folder could be a setting of the tests there.
const NEW_TEST = /^(?:tests|graphs\/[^/]+\/tests)\/[^/]+\.test\.mjs$/
// A path is printed in a public text.
const PLAIN = /^[\w@+-][\w.@+-]*(?:\/[\w@+-][\w.@+-]*)*$/

// Paths in lower case, because macOS finds a file in any case.
const JUDGES = [
  ['the rules of every session', /(?:^|\/)(?:claude|agents)(?:\.\w+)*\.md$/],
  ['the hunt', /^graphs\/hunt\/(?!readme\.md$|agents\/(?:reproducer|repairer)\.md$)|^core\/skills\/bug-lenses\//],
  ['QA and merging', /^graphs\/(?:qa|release)\/(?!readme\.md$|agents\/(?:fixer|scribe)\.md$)|^graphs\/site-qa\/|^kit\/skills\/release\//],
  ['the gate', /^graphs\/autobuild\/tool\//],
  ['a graph\'s pass rules', /^graphs\/[^/]+\/workflows\//],
  ['a judging role', /^core\/agents\/|\/agents\/[^/]*(?:audit|check|merg|qa|review|verif)[^/]*\.md$/],
  ['findings, checks, approvals and declines',
    /^core\/skills\/(?:backlog\/backlog\.mjs$|(?:decisions|findings|harness-review|native-runtime|run-records|verify)\/)/],
  ['a check', /^scripts\/(?:agent-config|agent-start|bench|check|ci-|lint|skill-lint|test|validate|workflow)/],
  ['how problems and proofs are measured',
    /^scripts\/(?:codex-endpoint-probe|evals\/|evidence|problem|propose|provider-report|review-burden|saved-command)|^docs\/(?:dogfood|evals|evidence|reviews|roadmap)\//],
  ['the checks of a build', /^graphs\/build\/skills\/build-app\/driver\/(?:checks|codex-session|driver|finish|proc|session)\.mjs$|\/hooks\//],
  ['the host of a build', /\/dev-(?:host|native)\.mjs$/],
  ['what an audit or an approval rests on',
    /\/(?:audit-(?:facts|inputs|ledger|profile|run)|blocks|blueprint-(?:decisions|state)|journal-data|upstream|write-docs)\.mjs$/],
  ['a copy that is pinned', /\/vendor\//],
  ['what a judge reads', /^core\/skills\/(?:backlog|default-stack|knowledge-map|workflow-state)\/|^kit\/skills\/security\/|\/agents\/(?:planner|slicer)\.md$/],
  ['it reviews by itself', /^kit\/(?:[^/]+\/)+[^/]*(?:audit|review)|^kit\/(?:agents\/terraform-staff-engineer\.md$|skills\/(?:build-scraper|deep-fix|seo|vendor-lens)\/)/],
  ['it runs a graph and acts on its checks', /^graphs\/[^/]+\/skills\//],
  ['a judge by its name',
    /\/[^/]*(?:accept|approv|critic|declin|evidence|finding|gate|guard|policy|protection|refus|scope-check|verdict|verify)[^/]*$/],
]

const isFrozen = (name, frozen) => frozen.some(entry => name === entry.toLowerCase() || name.startsWith(entry.toLowerCase() + '/'))

/** Why a file that exists may not change, or null. `frozen` is the list in autobuild.json. */
export function notAllowed(path, frozen) {
  if (typeof path !== 'string' || !PLAIN.test(path)) return 'not a plain path'
  const name = path.toLowerCase()
  if (isFrozen(name, frozen)) return 'a frozen path'
  if (TEST_FILE.test(name)) return 'an existing test, or one outside the test folders'
  const judge = JUDGES.find(([, pattern]) => pattern.test(name))
  if (judge) return `it judges changes (${judge[0]})`
  if (!MAY_CHANGE.test(name)) return 'outside the folders a proposal may change'
  return TEXT.test(name) || PROGRAMS.includes(name) ? null : 'a program or a setting that is not on the list of those that may change'
}

/**
 * The one PandaStack file a reported tool name stands for, or null. The name only looks up PandaStack's own files (`files`):
 * the first word must be a program's whole file name, or the whole text a skill's name.
 */
export function ownTool(tool, files) {
  if (typeof tool !== 'string' || !tool.trim()) return null
  const name = tool.trim(), [program] = name.split(/\s/)
  const programs = files.filter(file => basename(file) === program && !TEST_FILE.test(file) &&
    (/\.(?:[cm]?js|sh)$/.test(file) || file.includes('/bin/')))
  const skill = `/skills/${name.replace(/^\//, '')}/SKILL.md`
  const found = programs.length ? programs : files.filter(file => file.endsWith(skill) && !file.includes('/vendor/'))
  return found.length === 1 ? found[0] : null
}

export function gitText(repo, args) {
  const { ok, stdout, error } = safeGit(repo, args)
  if (!ok) throw new Error(`Git ${args[0]} failed: ${error}`)
  return stdout
}
export const filesAt = (repo, commit) => gitText(repo, ['ls-tree', '-r', '-z', '--name-only', commit]).split('\0').filter(Boolean)
export const frozenAt = (repo, commit) => {
  const { frozen } = JSON.parse(gitText(repo, ['show', `${commit}:autobuild.json`]))
  if (!Array.isArray(frozen) || !frozen.every(entry => typeof entry === 'string' && entry)) throw new Error('autobuild.json has no frozen list')
  return frozen
}

const DIFF = ['diff', '--no-renames', '--no-ext-diff', '--no-textconv', '--no-color']
function changedFiles(repo, base, commit) {
  const raw = gitText(repo, [...DIFF, '--raw', '-z', base, commit]).split('\0')
  const lines = new Map(gitText(repo, [...DIFF, '--numstat', '-z', base, commit]).split('\0').filter(Boolean)
    .map(row => { const [added, removed, ...path] = row.split('\t'); return [path.join('\t'), { added, removed }] }))
  const files = []
  for (let i = 0; i + 1 < raw.length; i += 2) {
    const [before, after, , , status] = raw[i].slice(1).split(' '), path = raw[i + 1]
    const { added, removed } = lines.get(path) ?? { added: '0', removed: '0' }
    files.push({ path, before, after, status, binary: added === '-', added: Number(added) || 0, removed: Number(removed) || 0 })
  }
  return files
}

// The catalog with each hash made one same hash, as text: another order or layout is a change too, and so is a hash that is gone.
const sameHashes = text => text.replace(/("\w*sha256": ?")[a-f0-9]{64}"/gi, `$1${'0'.repeat(64)}"`)
// The block at the top of a skill or an agent: its tools, model and when it is used.
// A block that ends in an unusual way counts to the end of the text.
const settingsOf = text => (/^\s*---\s*\n[^]*?---/.test(text) ? /^\s*---\s*\n[^]*?\n---[ \t]*\r?(?:\n|$)/.exec(text)?.[0] ?? text : '')
// From the first line that can hold a command a skill runs when it is opened, !`command` or a block that starts with ```!, to the
// end. Where such a command ends is not read: any change there is refused.
const commandsOf = text => /^.*(?:!`|(?:`{3,}|~{3,})!)[^]*/m.exec(text)?.[0] ?? ''

function fileRefusal(repo, base, commit, file, frozen) {
  const { path, before, after, status, binary } = file
  if (status === 'D') return 'it is removed'
  if (!['A', 'M'].includes(status) || !['100644', '100755'].includes(after)) return 'not a regular file'
  if (status !== 'A' && before !== after) return 'its mode changes'
  if (binary) return 'not a text file'
  const read = revision => gitText(repo, ['show', `${revision}:${path}`])
  if (path === CATALOG && status === 'M') return sameHashes(read(base)) === sameHashes(read(commit)) ? null : 'more than its hashes changes'
  if (file.twin) return 'its name differs from another only in case'
  if (!file.test) {
    const why = notAllowed(path, frozen)
    if (why || !TEXT.test(path.toLowerCase())) return why
    if (status === 'A' && after !== '100644') return 'a new file that can be run'
    if (status === 'A' && /\/(?:skills|agents|commands|bin)\//i.test(path)) return 'a new skill, agent, command or program'
    const [old, now] = [status === 'A' ? '' : read(base), read(commit)]
    if (settingsOf(old) !== settingsOf(now)) return 'its settings change'
    return commandsOf(old) === commandsOf(now) ? null : 'a command that it runs changes'
  }
  return !PLAIN.test(path) ? 'not a plain path' : isFrozen(path.toLowerCase(), frozen) ? 'a frozen path' : null
}

// A part of a path that stands for another word: `<user>`, `{user}`, `[user]`, `${USER}` or `$(whoami)`.
const PLACEHOLDER = /\$?(?:<[\w-]+>|\{[\w-]+\}|\[[\w-]+\]|\([\w-]+\))/
// A path in a home folder. `~/.name` and `$HOME/.name` are where tools keep their settings, which our docs name.
const HOME_START = /(?:\/(?:home|Users|root)\/|(?<![\w.-])\/users\/|(?<=\/mnt\/[a-z])\/users\/|[A-Za-z]:\\{1,4}(?:Users|users|USERS)\\{1,4}|\\{1,2}(?:home|Users)\\{1,2}|(?<![\w~])~[A-Za-z_][\w.-]*\/|(?:(?<![\w~])~|\$\{?HOME\}?)\/(?!\.))/
const HOME = new RegExp(`${HOME_START.source}(?:(?<=[/\\\\])${PLACEHOLDER.source}|[^\\s'"\`<>()[\\]{},;:])+`, 'g')
// `/home/\w+`, `/home/.*`, `/home/$USER` and `/home/<user>` name nobody.
const namesNobody = path => !/[\p{L}\p{N}]/u.test(path.replace(/\\[dswDSWbBp]|\$[A-Z_]+/g, '').replace(new RegExp(PLACEHOLDER, 'g'), '').replace(/(?:[a-z]:\\+)?(?:home|users|root)[/\\]+/gi, ''))
// The last part starts with a letter: `name@1.2.3` and `name@1.0.0-beta` are packages.
const EMAIL = /(?<![\p{L}\p{N}_.+-])[\p{L}\p{N}_.+-]+@(?:[\p{L}\p{N}_-]+\.)+\p{L}[\p{L}\p{N}_-]*/gu
const MAX_LINE = 2000
// In the row of words, where "provider's" is two.
const FILTER = / (?:content|safety|provider(?: ?s)?) filter| moderation | classifier | (?:is|be|was|gets?) flagged /

const FIVE_WORDS = 5
// A change that repeats more rows of five words is refused, public or not: each one is looked up in the whole base.
const MAX_REPEATED = 200
// The words of a text however they are joined: `my-app`, `my_app`, `myApp` and "my app" have the same two.
// Capitals and digits next to them are other words: `XYZClient2` has three.
export const wordsIn = text => text.normalize('NFC').replace(/(?<=\p{Ll})(?=\p{Lu})|(?<=\p{Lu})(?=\p{Lu}\p{Ll})|(?<=\p{L})(?=\p{N})|(?<=\p{N})(?=\p{L})/gu, ' ')
  .toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []
const inRow = words => ` ${words.join(' ')} `
// A word of a report is what stands between spaces, so that an error's name is one word. An option, a number or a file's
// name is none, because an honest test runs the reported command again.
const isWord = word => /\p{L}/u.test(word) && !/^\W*-|\.\w+\W*$/.test(word)
// Every row that starts and ends with a word and has five, with whatever stands between them.
function fiveWords(spaced) {
  const at = spaced.flatMap((word, i) => (isWord(word) ? [i] : []))
  return at.slice(FIVE_WORDS - 1).map((end, i) => spaced.slice(at[i], end + 1).flatMap(wordsIn))
}
// A path without what stands around it: brackets, quotes, `--file=`, a line number. The whole word counts too: a folder can have brackets.
const PATH = /[\p{L}\p{N}_.@~+-]*(?:[/\\]+[\p{L}\p{N}_.@+-]+)+/gu
// What a change could copy from a report: five words in a row, or a path.
function copied(reports) {
  const spaced = reports.filter(text => typeof text === 'string').map(text => text.normalize('NFC').split(/\s+/)), words = spaced.flat()
  const paths = [...words.filter(word => word.includes('/')), ...words.flatMap(word => word.match(PATH) ?? [])].filter(path => path.length > 5)
  return [...new Set([...spaced.flatMap(fiveWords), ...paths.map(wordsIn)].filter(row => row.length).map(inRow))]
}

// The public base as one text with the paths, its words as one row for each line, and as a set.
function publicBase(repo, base) {
  const text = `${filesAt(repo, base).join('\n')}\n${gitText(repo, ['grep', '-hI', '-e', '', base])}`.normalize('NFC')
  const lines = text.split('\n').map(wordsIn)
  return { text, row: lines.map(inRow).join('\n'), words: new Set(lines.flat()), random: new Set(randomValues(text)) }
}
// Hashes, keys and ids that look random: sixteen hex digits or more, also in groups joined by : or -, or sixteen letters and digits with
// three groups of digits. Their pieces are too short to be unknown words. A commit's hash is one too: nobody can tell it from a key.
const RUN = /(?<![a-z\d])[a-f\d]{2,}(?:[:-][a-f\d]{2,})+(?![a-z\d])|[a-z\d]{16,}/gi
const isRandom = bare => bare.length >= 16 && (/^[a-f]*\d[a-f\d]*$/.test(bare) || /\d[a-z]+\d+[a-z]+\d/.test(bare))
const randomValues = text => (text.match(RUN) ?? []).map(run => run.toLowerCase()).filter(run => isRandom(run.replace(/[:-]/g, '')))
const newWords = (words, known) => words.filter(word => !known.has(word) && /^\p{L}|^\p{N}{6,}$/u.test(word))

// Why lines cannot be looked at, or null. Asked before anything else: a long line can keep a pattern busy for hours.
// Node reads bytes that are not valid UTF-8 as U+FFFD.
function unreadable(lines) {
  if (lines.some(line => line.length > MAX_LINE)) return `a line is longer than ${MAX_LINE} characters`
  return lines.some(line => line.includes('\uFFFD')) ? 'not a text file' : null
}

// Why the lines a file adds may not become public, or null. Never says which text it was.
function textRefusal(path, lines, { names, reported, shown }) {
  // What the base shows must be the whole of it: `/home/a-b` does not show `/home/a`, and `my.name@x.org` not `name@x.org`.
  // What starts with a sign, as `/home/a`, can stand there behind anything: `/mnt/home/a`.
  const isPublic = text => new RegExp(`${/^[\p{L}\p{N}_.+-]/u.test(text) ? '(?<![\\p{L}\\p{N}_.+-])' : ''}${text.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&')}(?![.-]*[\\p{L}\\p{N}_])`, 'iu').test(shown.text)
  const isPublicName = words => new RegExp(`(?<![\\p{L}\\p{N}_])${words.join('[ _-]?')}(?![\\p{L}\\p{N}_])`, 'iu').test(shown.text)
  const read = lines.map(line => line.normalize('NFC')), words = wordsIn(read.join('\n')), said = inRow(words)
  // A name counts in every spelling, `myapp` and `my-app`. The base must show it as one name with the same words: not `my, app`.
  const named = names.filter(name => !isPublic(name)).map(name => new RegExp(`(?<= )${[...wordsIn(name).join('')].join(' ?')}(?= )`, 'gu')).flatMap(name => said.match(name) ?? [])
  const homes = read.flatMap(line => line.match(HOME) ?? []).filter(path => !namesNobody(path)).map(path => path.replace(/[/.]+$/, ''))
  const found = new Set([...homes, ...read.flatMap(line => line.match(EMAIL) ?? [])])
  const secret = line => scrub(line) !== line && !shown.text.includes(`\n${line}\n`), random = line => randomValues(line).some(value => !shown.random.has(value))
  if (newWords(words, shown.words).length || read.some(line => secret(line) || random(line)) || [...found].some(one => !isPublic(one)) ||
    named.some(name => !isPublicName(name.split(' ')))) return 'it adds private text'
  const repeated = reported.filter(row => said.includes(row))
  if (repeated.length > MAX_REPEATED || repeated.some(row => !shown.row.includes(row))) return 'it repeats the text of a report'
  return /\.md$/i.test(path) && FILTER.test(said) ? 'it speaks of a provider\'s filter' : null
}

// What this machine calls its user. An account that the system does not know has only a home folder.
function ownNames() {
  try { return [basename(homedir()), userInfo().username] } catch { return [basename(homedir())] }
}

/**
 * {files, tests, refusals, unknown} of the change from `base` to `commit`. `unknown` are its words that the base does not have:
 * they may be private, so they stay on this machine. `names` are words and `reports` are texts that must stay on it too, and
 * so are `own`, the names of its user.
 */
export function guardChange({ repo, base, commit, names = [], reports = [], own = ownNames() }) {
  const refusals = []
  const present = filesAt(repo, commit).map(path => path.toLowerCase())
  const all = changedFiles(repo, base, commit).map(file => ({ ...file, test: file.status === 'A' && NEW_TEST.test(file.path),
    twin: present.filter(path => path === file.path.toLowerCase()).length > 1 }))
  const show = ({ path, status, added, removed }) => ({ path, status, added, removed })
  const tests = all.filter(({ test }) => test).map(show)
  const files = all.filter(({ test, path }) => !test && path !== CATALOG).map(show)
  const size = rows => rows.reduce((sum, { added, removed }) => sum + added + removed, 0)
  if (!all.length) refusals.push('the commit changes nothing')
  else if (!files.length) refusals.push('the commit only adds tests or hashes')
  if (size(files) > MAX_LINES) refusals.push(`${size(files)} changed lines without tests; the limit is ${MAX_LINES}`)
  if (size(tests) > MAX_TEST_LINES) refusals.push(`${size(tests)} lines of tests; the limit is ${MAX_TEST_LINES}`)
  if (refusals.length) return { files, tests, refusals, unknown: [] }
  const frozen = frozenAt(repo, base), shown = publicBase(repo, base), unknown = new Set()
  const priv = { names: [...names, ...own].filter(name => typeof name === 'string' && name.length > 2), reported: copied(reports), shown }
  for (const [i, file] of all.entries()) {
    const diff = file.binary ? '' : gitText(repo, [...DIFF, '--unified=0', base, commit, '--', file.path])
    // From the first @@: the lines above it name the file.
    const lines = diff.slice(diff.search(/^@@ /m)).split('\n').filter(line => line.startsWith('+')).map(line => line.slice(1))
    const text = [file.path, ...lines]
    const unread = unreadable(text)
    if (!unread && file.path !== CATALOG) for (const word of newWords(wordsIn(text.join('\n')), shown.words)) unknown.add(word)
    const why = unread ?? fileRefusal(repo, base, commit, file, frozen) ?? (file.path === CATALOG ? null : textRefusal(file.path, text, priv))
    if (why) refusals.push(`${textRefusal('', [file.path], priv) ? `changed file ${i + 1}` : file.path}: ${why}`)
  }
  return { files, tests, refusals, unknown: [...unknown] }
}
