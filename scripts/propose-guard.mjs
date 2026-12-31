// What a proposed fix may change. What is not allowed here is refused, and nothing that judges a change is ever allowed.
import { homedir, userInfo } from 'node:os'
import { basename } from 'node:path'
import { scrub } from '../core/skills/papercut/papercut.mjs'
import { TEST_FILE } from '../graphs/build/skills/build-app/driver/checks.mjs'
import { safeGit } from '../graphs/hunt/skills/bughunt/git-env.mjs'
import { viewsOf } from './propose-views.mjs'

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
  const found = programs.length ? programs : files.filter(file => file.endsWith(skill))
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
// The commands that a skill runs when it is opened: !`command`, or a block that starts with ```!, anywhere in a line.
const COMMANDS = [/(?<!`)!`[^`]+`/g, /`{3,}![^]*?(?:`{3,}|$(?![^]))/g, /~{3,}![^]*?(?:~{3,}|$(?![^]))/g]
const commandsOf = text => COMMANDS.flatMap(pattern => text.match(pattern) ?? []).join('\n')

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

// A path in a home folder. `~/.name` is where tools keep their settings, which our docs name.
const HOME = /(?:\/(?:home|Users|root)\/|(?<![\w.-])\/users\/|(?<=\/mnt\/[a-z])\/users\/|[A-Za-z]:\\{1,4}(?:Users|users|USERS)\\{1,4}|\\{1,2}(?:home|Users)\\{1,2}|(?<![\w~])~(?:[A-Za-z_][\w.-]*)?\/(?!\.))[^\s'"`<>()[\]{},;:]+/g
// `/home/\w+`, `/home/.*` and `/home/$USER` name nobody. The flags of a regex literal are no name either.
const namesNobody = path => !/[\p{L}\p{N}]/u.test(path.replace(/\\[dswDSWbBp]|\$[A-Z_]+|(?<=[/*+?])\/[dgimsuvy]+$/g, '').replace(/(?:home|users|root)[/\\]+/gi, ''))
// The last part starts with a letter: `name@1.2.3` and `name@1.0.0-beta` are packages.
const EMAIL = /[\p{L}\p{N}_.+-]+@(?:[\p{L}\p{N}_-]+\.)+\p{L}[\p{L}\p{N}_-]*/gu
const MAX_LINE = 2000
const FILTER = /\b(?:content|safety|provider'?s?) filter|\bmoderation\b|\bclassifier\b|\b(?:is|be|was|gets?) flagged\b/i

const FIVE_WORDS = 5
// The words of a text however they are joined: `my-app`, `my_app`, `myApp` and "my app" have the same two.
// Capitals and digits next to them are other words: `XYZClient2` has three.
const wordsIn = text => text.normalize('NFC').replace(/(?<=\p{Ll})(?=\p{Lu})|(?<=\p{Lu})(?=\p{Lu}\p{Ll})|(?<=\p{L})(?=\p{N})|(?<=\p{N})(?=\p{L})/gu, ' ')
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
// Two neighbours of a path are enough to know it, so that nothing glued to one end hides the rest. Two numbers are not.
function pairsOf(path) {
  const parts = path.split(/[/\\]+/)
  return parts.slice(1).map((part, i) => [parts[i], part]).filter(pair => pair.every(part => /[\p{L}\p{N}]/u.test(part)) && /\p{L}/u.test(pair.join(''))).map(pair => pair.join('/'))
}
// What a change could copy from a report: five words in a row, a path, or two neighbours of a path.
function copied(reports) {
  const texts = reports.filter(text => typeof text === 'string').flatMap(viewsOf), spaced = texts.map(text => text.split(/\s+/))
  const paths = [...spaced.flat().filter(word => word.includes('/')), ...texts.flatMap(text => text.match(PATH) ?? [])]
  const rows = [...spaced.flatMap(fiveWords), ...paths.flatMap(path => [path, ...pairsOf(path)]).filter(path => path.length > 5).map(wordsIn)]
  return [...new Set(rows.filter(words => words.length).map(inRow))].map(row => row.trim().split(' '))
}

// Why the lines a file adds may not become public. Never says which text it was. `paths`, those of
// the base, are public.
function textRefusal(repo, base, path, lines, { names, reported, paths }) {
  if (lines.some(line => line.length > MAX_LINE)) return `a line is longer than ${MAX_LINE} characters`
  const has = (pattern, flags = '-qiIwE') => safeGit(repo, ['grep', flags, '-e', pattern, base]).ok
  // What the public base already shows is not private, also when it stands there with a \ before its signs. It must be the
  // whole name there: `/home/a-b` does not show `/home/a`.
  const spelled = text => text.replace(/[!-/:-@[-`{-~]/g, sign => (/[\\^]/.test(sign) ? `\\\\*\\${sign}` : `\\\\*[${sign}]`))
  const isPublic = text => has(`(^|[^[:alnum:]_])${spelled(text)}($|[.-]*($|[^[:alnum:]_.-]))`, '-qiIE')
  const inPath = (words, between) => new RegExp(`(?<![\\p{L}\\p{N}_])${words.join(between)}(?![\\p{L}\\p{N}_])`, 'iu').test(paths)
  const isPublicName = words => inPath(words, '[ _-]?') || has(words.join('[ _-]?'))
  const isPublicRow = words => inPath(words, '[^\\p{L}\\p{N}\\n]*') || has(words.join('[^[:alnum:]]*'))
  const views = viewsOf(lines.join('\n')), said = [...new Set(views.map(view => inRow(wordsIn(view))))]
  const isSaid = words => said.some(row => row.includes(inRow(words)))
  // A name counts in every spelling, `myapp` and `my-app`. The base must show it as one name with the same words: not `my, app`.
  const named = names.map(name => new RegExp(`(?<= )${[...wordsIn(name).join('')].join(' ?')}(?= )`, 'gu')).flatMap(name => said.flatMap(row => row.match(name) ?? []))
  // A path, an address and a secret stand in one line, and most lines are the same in every view.
  const read = [...new Set(views.flatMap(view => view.split('\n')))]
  const homes = read.flatMap(line => line.match(HOME) ?? []).filter(path => !namesNobody(path)).map(path => path.replace(/[/.]+$/, ''))
  const found = new Set([...homes, ...read.flatMap(line => line.match(EMAIL) ?? [])])
  if (read.some(line => scrub(line) !== line) || [...found].some(one => !isPublic(one)) || named.some(name => !isPublicName(name.split(' ')))) return 'it adds private text'
  if (reported.some(words => isSaid(words) && !isPublicRow(words))) return 'it repeats the text of a report'
  return /\.md$/i.test(path) && views.some(view => FILTER.test(view.replaceAll('\n', ' '))) ? 'it speaks of a provider\'s filter' : null
}

// What this machine calls its user. An account that the system does not know has only a home folder.
function ownNames() {
  try { return [basename(homedir()), userInfo().username] } catch { return [basename(homedir())] }
}

/**
 * {files, tests, refusals} of the change from `base` to `commit`. `names` are words and `reports` are texts that must stay
 * on this machine, and so are `own`, the names of its user.
 */
export function guardChange({ repo, base, commit, names = [], reports = [], own = ownNames() }) {
  const frozen = frozenAt(repo, base), refusals = []
  const priv = { names: [...names, ...own].filter(name => typeof name === 'string' && name.length > 2), reported: copied(reports), paths: filesAt(repo, base).join('\n') }
  const present = filesAt(repo, commit).map(path => path.toLowerCase())
  const all = changedFiles(repo, base, commit).map(file => ({ ...file, test: file.status === 'A' && NEW_TEST.test(file.path),
    twin: present.filter(path => path === file.path.toLowerCase()).length > 1 }))
  for (const [i, file] of all.entries()) {
    const diff = file.binary ? '' : gitText(repo, [...DIFF, '--unified=0', base, commit, '--', file.path])
    // From the first @@: the lines above it name the file.
    const lines = diff.slice(diff.search(/^@@ /m)).split('\n').filter(line => line.startsWith('+')).map(line => line.slice(1))
    const why = fileRefusal(repo, base, commit, file, frozen) ?? textRefusal(repo, base, file.path, [file.path, ...lines], priv)
    if (why) refusals.push(`${textRefusal(repo, base, '', [file.path], priv) ? `changed file ${i + 1}` : file.path}: ${why}`)
  }
  const show = ({ path, status, added, removed }) => ({ path, status, added, removed })
  const tests = all.filter(({ test }) => test).map(show)
  const files = all.filter(({ test, path }) => !test && path !== CATALOG).map(show)
  const size = rows => rows.reduce((sum, { added, removed }) => sum + added + removed, 0)
  if (!all.length) refusals.push('the commit changes nothing')
  else if (!files.length) refusals.push('the commit only adds tests or hashes')
  if (size(files) > MAX_LINES) refusals.push(`${size(files)} changed lines without tests; the limit is ${MAX_LINES}`)
  if (size(tests) > MAX_TEST_LINES) refusals.push(`${size(tests)} lines of tests; the limit is ${MAX_TEST_LINES}`)
  return { files, tests, refusals }
}
