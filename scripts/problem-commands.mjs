// Classify saved shell command metadata and recognize explicit reads of PandaStack files.
import { readdirSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { shellWords } from '../graphs/autobuild/tool/lib/shell-words.mjs'

const search = new Set(['grep', 'rg'])
const readers = new Set(['cat', 'head', 'tail', 'nl', 'wc', 'sed', ...search])
const shell = /(?:^|\/)(?:bash|sh|zsh)$/
const shellFlags = /^-[a-z]*c[a-z]*$/i
const shellOperators = new Set(['&&', '||', ';', '|', '&', '\n', '(', ')'])
const plainPath = value => typeof value === 'string' && value.length > 0 && !/[\p{Cc}$`*?\[\]{}<>~]/u.test(value)
const below = (root, path) => root === '/' || path.startsWith(root + '/')
const physical = path => { try { return realpathSync(path) } catch { return null } }
const isFile = path => { try { return statSync(path).isFile() } catch { return false } }
const toolWord = /^[a-zA-Z0-9_][\w.-]{0,47}$/
const gitOptionValue = /^--(?:config-env|git-dir|work-tree|namespace|super-prefix)$/
const gitOption = /^--(?:no-pager|paginate|no-replace-objects|literal-pathspecs|glob-pathspecs|noglob-pathspecs|icase-pathspecs|no-optional-locks|bare)$/

function gitCommand(words) {
  for (let i = 1; i < words.length; i++) {
    const word = words[i], option = word.split('=', 1)[0]
    if (toolWord.test(word)) return { subcommand: word, args: words.slice(i + 1) }
    if (word === '-C' || word === '-c' || gitOptionValue.test(word)) i++
    else if (!gitOption.test(word) && !(word.includes('=') && gitOptionValue.test(option))) return null
  }
  return null
}

function gitExitIsAnswer(git, output) {
  if (!git) return false
  const { subcommand, args } = git
  const separator = args.indexOf('--')
  const flags = separator === -1 ? args : args.slice(0, separator)
  if (subcommand === 'grep' || subcommand === 'show-ref') return output === false
  if (subcommand === 'diff') return flags.includes('--quiet') || flags.includes('--exit-code')
  return subcommand === 'merge-base' && flags.includes('--is-ancestor')
}

export function commandContext(common, directory, intake) {
  const state = resolve(common, directory, '../..')
  const repro = join(state, 'repro')
  let findings
  try { findings = readdirSync(repro, { withFileTypes: true }) } catch { findings = [] }
  const work = findings.filter(entry => entry.isDirectory() && /^F[1-9][0-9]*$/.test(entry.name))
    .flatMap(entry => [join(repro, entry.name), join(repro, entry.name, 'adversarial')])
  const tree = join(state, 'tree')
  const candidates = [tree, join(state, 'fix'), ...work].filter(dir => physical(dir))
  const review = [tree, join(state, 'fix'), basename(common) === '.git' ? dirname(common) : null]
  for (const path of [intake?.tree, intake?.repo]) {
    if (typeof path === 'string' && isAbsolute(path)) review.push(resolve(path))
  }
  return { candidates, review: review.filter(Boolean).flatMap(path => [path, physical(path)].filter(Boolean)) }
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
    if (/^(?:[012]?>|[012]?<)/.test(arg)) break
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
function readChain(tokens) {
  const reads = []
  let cwd = '.'
  for (let start = 0; start < tokens.length;) {
    const next = tokens.indexOf('&&', start)
    const words = tokens.slice(start, next === -1 ? tokens.length : next)
    if (words.some(word => shellOperators.has(word))) return []
    const [bin, ...args] = words[0] === 'builtin' ? words.slice(1) : words
    if (bin === 'cd') {
      const [dir] = args
      if (args.length !== 1 || !plainPath(dir) || dir.startsWith('-')) return []
      if (!isAbsolute(cwd) && !isAbsolute(dir) && dir.split('/').includes('..')) return []
      cwd = isAbsolute(dir) ? resolve(dir) : join(cwd, dir)
    } else if (bin && readers.has(basename(bin))) reads.push({ cwd, bin: basename(bin), args })
    else return []
    if (next === -1) break
    start = next + 1
  }
  return reads
}

// shellWords splits at every & and |, also inside a redirection such as 2>&1, &>file, or >|file. Only their own
// & or | is dropped here: quoted text and escapes stay as they are.
const redirection = /\\[^]|'[^']*'|"(?:\\[^]|[^"\\])*"|(&>>?|[<>]&|>\|)/g
const plainRedirections = text => text.replace(redirection, (match, operator) =>
  !operator ? match : operator[0] === '&' ? ' >' : operator[0])

// The words of a saved command, without the `bash -lc` around it.
function commandWords(command) {
  // shellWords puts the script of a bash or sh in place of its quoted word. Named zsh, it stays one word.
  const words = shellWords(command.trimStart().replace(/^(['"]?)((?:[^\s'"]*\/)?)(?:ba)?sh\1(?=\s)/, '$1$2zsh$1'))
  const wrapped = words.length > 2 && shell.test(words[0]) && shellFlags.test(words.at(-2)) &&
    words.slice(1, -2).every(word => /^-[a-z]+$/i.test(word))
  return shellWords(plainRedirections(wrapped ? words.at(-1) : command))
}

export function commandFacts({ command, exit, output }, context) {
  let tokens = []
  if (typeof command === 'string' && command.length <= 32768) {
    try { tokens = commandWords(command) } catch { /* Unparsed shell text supplies no file or command name. */ }
  }
  const compound = tokens.some(word => shellOperators.has(word))
  const bin = compound ? '' : basename(tokens[0] ?? '')
  const git = bin === 'git' ? gitCommand(tokens) : null
  const tool = compound ? 'shell command' : git ? 'git ' + git.subcommand : toolWord.test(bin) ? bin : 'command'
  const noMatch = search.has(bin) && output === false
  const answer = exit === 1 && (noMatch || gitExitIsAnswer(git, output))
  const failed = !Number.isInteger(exit) || exit < 0 || (search.has(bin) && exit === 1 && output === null)
    ? null : exit !== 0 && !answer
  const files = new Set()
  if (failed === false && context) {
    for (const { cwd, bin, args } of readChain(tokens)) {
      for (const operand of operands(bin, args)) {
        const path = pandaFile(cwd, operand, context)
        if (path) files.add(path)
      }
    }
  }
  return { tool, failed, files }
}
