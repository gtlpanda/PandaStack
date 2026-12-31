// Classify saved shell command metadata and recognize explicit reads of PandaStack files.
import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { readSavedCommand } from './saved-command.mjs'

const search = new Set(['grep', 'rg'])
const readers = new Set(['cat', 'head', 'tail', 'nl', 'wc', 'sed', ...search])
const plainPath = value => typeof value === 'string' && value.length > 0 && !/[\p{Cc}$`*?\[\]{}<>~]/u.test(value)
const below = (root, path) => root === '/' || path.startsWith(root + '/')
const physical = path => { try { return realpathSync(path) } catch { return null } }
const isFile = path => { try { return statSync(path).isFile() } catch { return false } }
const toolWord = /^[a-zA-Z0-9_][\w.-]{0,47}$/
const gitOptionValue = /^--(?:config-env|git-dir|work-tree|namespace|super-prefix)$/
const gitOption = /^(?:-[pP]|--(?:no-pager|paginate|no-replace-objects|literal-pathspecs|glob-pathspecs|noglob-pathspecs|icase-pathspecs|no-optional-locks|bare))$/

// {subcommand, args} of a git command, or null when its options leave the subcommand uncertain.
function gitCommand(words) {
  for (let i = 1; i < words.length; i++) {
    const { text, splits } = words[i], option = text.split('=', 1)[0]
    if (splits) return null
    if (text === '-C' || text === '-c' || gitOptionValue.test(text)) {
      if (words[++i]?.splits) return null
    } else if (text.includes('=') && gitOptionValue.test(option)) continue
    else if (toolWord.test(text)) return { subcommand: text, args: words.slice(i + 1) }
    else if (!gitOption.test(text)) return null
  }
  return null
}

// Options that make exit 1 an answer. A Map: the subcommand is a word of a saved command, and could be `constructor`.
const gitAsks = new Map([['diff', ['--quiet', '--exit-code']], ['merge-base', ['--is-ancestor']]])

// Whether exit 1 is an answer: true, false, or null when that is not known: an argument the shell fills in could make it one,
// and `diff --no-index` exits 1 both for a difference and for a path it cannot open.
function gitExitIsAnswer({ subcommand, args }, output) {
  if (subcommand === 'grep' || subcommand === 'show-ref') return output === false
  const asks = gitAsks.get(subcommand)
  if (!asks) return false
  const separator = args.findIndex(({ text }) => text === '--')
  const flags = separator === -1 ? args : args.slice(0, separator)
  const has = option => flags.some(({ text, literal }) => literal && text === option)
  if (subcommand === 'diff' && has('--no-index')) return null
  if (asks.some(has)) return true
  return flags.every(({ literal }) => literal) ? false : null
}

// The checkouts Git lists beside the main one. A hunt can have run in any of them, and its record does not say in which.
// So when PandaStack itself is hunted and also installed from one of them, that run's reads of the installed files are not listed.
function linkedWorktrees(common) {
  let names
  try { names = readdirSync(join(common, 'worktrees')) } catch { return [] }
  return names.flatMap(name => {
    try { return [dirname(resolve(common, 'worktrees', name, readFileSync(join(common, 'worktrees', name, 'gitdir'), 'utf8').trimEnd()))] } catch { return [] }
  })
}

/**
 * What the commands of one run are read with. `intake` is the latest one of its branch, and can be from a later run.
 * `mergeBase` is the one this run saved in its own result; without it no exit 128 is taken as an answer.
 */
export function commandContext(common, directory, intake, mergeBase) {
  const state = resolve(common, directory, '../..')
  const repro = join(state, 'repro')
  let findings
  try { findings = readdirSync(repro, { withFileTypes: true }) } catch { findings = [] }
  const work = findings.filter(entry => entry.isDirectory() && /^F[1-9][0-9]*$/.test(entry.name))
    .flatMap(entry => [join(repro, entry.name), join(repro, entry.name, 'adversarial')])
  const tree = join(state, 'tree')
  const candidates = [tree, join(state, 'fix'), ...work].filter(dir => physical(dir))
  const review = [tree, join(state, 'fix'), basename(common) === '.git' ? dirname(common) : null, ...linkedWorktrees(common)]
  for (const path of [intake?.tree, intake?.repo]) {
    if (typeof path === 'string' && isAbsolute(path)) review.push(resolve(path))
  }
  return { candidates, review: review.filter(Boolean).flatMap(path => [path, physical(path)].filter(Boolean)), mergeBase }
}

/** Whether a command's whole output is Git's answer that a file of the change is not in `mergeBase`: exit 128 of `git show`. */
export function saysNewFile(output, mergeBase) {
  const revision = /^fatal: path '[^\n]+' exists on disk, but not in '([a-f0-9]{40}|[a-f0-9]{64})'\n?$/.exec(output)?.[1]
  return revision !== undefined && revision === mergeBase
}

const valueOptions = {
  grep: /^-[ABCdefm]$|^--(?:after-context|before-context|context|directories|file|max-count|regexp)$/,
  rg: /^-[ABCdefgmMtT]$|^--(?:after-context|before-context|color|context|encoding|file|glob|max-count|regexp|type|type-not)$/,
  sed: /^-[ef]$|^--(?:expression|file)$/,
  head: /^-[cn]$|^--(?:bytes|lines)$/,
  tail: /^-[cn]$|^--(?:bytes|lines)$/,
  nl: /^-[bdfhilnpsvw]$|^--(?:body-numbering|number-format|number-width|number-separator)$/,
}

function operands(tool, args) {
  if (args.includes('--help') || args.includes('--version') || (search.has(tool) && args.includes('--files'))) return []
  const pattern = search.has(tool) || tool === 'sed'
  const options = valueOptions[tool]
  let explicitPattern = false, flags = true
  const paths = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (flags && arg === '--') {
      flags = false
      continue
    }
    if (flags && arg.startsWith('-')) {
      if (pattern && /^(?:-[ef]|--(?:regexp|expression|file)(?:=|$))/.test(arg)) explicitPattern = true
      if (options?.test(arg)) i++
      continue
    }
    paths.push(arg)
  }
  return pattern && !explicitPattern ? paths.slice(1) : paths
}

function pandaFile(cwd, operand, context) {
  if (!plainPath(operand)) return null
  const absolute = isAbsolute(cwd) || isAbsolute(operand)
  const paths = absolute ? [resolve(cwd, operand)] : context.candidates.map(root => resolve(root, cwd, operand))
  const existing = new Set(paths.map(physical).filter(Boolean))
  if (existing.size !== 1) return null
  const [path] = existing
  if (context.review.some(root => below(root, path)) || !isFile(path)) return null
  for (const marker of path.matchAll(/\/(?=core\/skills\/|graphs\/)/g)) {
    const root = path.slice(0, marker.index) || '/'
    if (isFile(join(root, 'spec/offering-capabilities.json')) && isFile(join(root, 'scripts/pandastack.mjs'))) {
      return relative(root, path)
    }
  }
  return null
}

// A successful straight chain establishes which literal readers ran and where.
function readChain({ commands, operators }) {
  if (operators.some((found, i) => found !== '&&' && !(i === commands.length - 1 && /^[;\n]$/.test(found)))) return []
  const reads = []
  let cwd = '.'
  for (const words of commands) {
    const texts = words.map(({ text }) => text)
    const [bin, ...args] = texts[0] === 'builtin' ? texts.slice(1) : texts
    if (bin === 'cd') {
      const [dir] = args
      if (args.length !== 1 || !plainPath(dir) || dir.startsWith('-')) return []
      if (!isAbsolute(cwd) && !isAbsolute(dir) && dir.split('/').includes('..')) return []
      cwd = isAbsolute(dir) ? resolve(dir) : join(cwd, dir)
    } else if (bin && readers.has(basename(bin))) reads.push({ cwd, bin: basename(bin), args })
    else return []
  }
  return reads
}

// The name of what ran and whether exit 1 is its answer, or null when the command cannot be read with certainty.
function commandName(command, output) {
  if (!command) return null
  const { program, commands: [words] } = command
  if (!program) return { tool: 'shell command', answers: false }
  // Exit 1 can also come from the shell, when it could not open a file and did not start the program.
  const certain = answers => answers && command.opensFile ? null : answers
  // A search exits 1 only when it found nothing, whatever it printed: `grep -c` prints 0. An error exits 2.
  if (search.has(program)) return { tool: program, answers: certain(true) }
  if (program !== 'git') return { tool: program, answers: false }
  const git = gitCommand(words)
  return git && { tool: 'git ' + git.subcommand, answers: certain(gitExitIsAnswer(git, output)) }
}

/**
 * {tool, failed, unread, files} of a saved command. `failed` is null when that is not known. `unread` marks an exit other
 * than 0 of a command that cannot be read with certainty, so what it means is not known. Its `tool` is null.
 */
export function commandFacts({ command, exit, output, newFile = false }, context) {
  const read = readSavedCommand(command)
  const name = commandName(read, output)
  const known = Number.isInteger(exit) && exit >= 0
  let failed = null
  if (known && exit === 0) failed = false
  else if (exit === 128 && newFile && name?.tool === 'git show') failed = false
  else if (known && name) failed = exit !== 1 ? true : name.answers === null ? null : !name.answers
  const files = new Set()
  if (failed === false && context && read) {
    for (const { cwd, bin, args } of readChain(read)) {
      for (const operand of operands(bin, args)) {
        const path = pandaFile(cwd, operand, context)
        if (path) files.add(path)
      }
    }
  }
  return { tool: name?.tool ?? null, failed, unread: !name && known && exit !== 0, files }
}
