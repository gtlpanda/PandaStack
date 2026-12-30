// Classify saved shell command metadata and recognize explicit reads of PandaStack files.
import { readdirSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { simpleCommands, shellWords } from '../graphs/autobuild/tool/lib/shell-words.mjs'

const search = new Set(['grep', 'rg'])
const readers = new Set(['cat', 'head', 'tail', 'nl', 'wc', 'sed', ...search])
const shell = /(?:^|\/)(?:bash|sh|zsh)$/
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

export function commandFacts({ command, exit, output }, context) {
  let commands = []
  let uncertain = false
  let compound = false
  if (typeof command === 'string' && command.length <= 32768) {
    try {
      const words = shellWords(command)
      const zsh = /(?:^|\/)zsh$/.test(words[0]) && /^-[a-z]*c[a-z]*$/i.test(words[1]) && words.length === 3
      const script = zsh ? words[2] : command
      const tokens = zsh ? shellWords(script) : words
      compound = tokens.some(word => ['&&', '||', ';', '|', '&', '\n'].includes(word))
      // An OR branch may be skipped. The shared tokenizer also discards a leading
      // parent traversal in relative cd, so it cannot anchor those operands.
      uncertain = tokens.includes('||') || tokens.some((word, i) => word === 'cd' &&
        typeof tokens[i + 1] === 'string' && !isAbsolute(tokens[i + 1]) && tokens[i + 1].split('/').includes('..'))
      commands = simpleCommands(script)
        .filter(({ words }) => !(words.length === 2 && shell.test(words[0]) && /^-[a-z]*c[a-z]*$/i.test(words[1])))
    } catch { /* Unparsed shell text supplies no file or command name. */ }
  }
  const words = commands.at(-1)?.words ?? []
  const last = basename(words[0] ?? '')
  const git = last === 'git' ? gitCommand(words) : null
  const tool = git ? 'git ' + git.subcommand : toolWord.test(last) ? last : 'command'
  const noMatch = search.has(last) && output === false
  const answer = exit === 1 && (noMatch || (!compound && commands.length === 1 && gitExitIsAnswer(git, output)))
  const failed = !Number.isInteger(exit) || exit < 0 || (search.has(last) && exit === 1 && output === null)
    ? null : exit !== 0 && !answer
  const files = new Set()
  if (failed === false && context && !uncertain) {
    for (const { cwd, words: [bin, ...args] } of commands) {
      const reader = basename(bin)
      if (!readers.has(reader)) continue
      for (const operand of operands(reader, args)) {
        const path = pandaFile(cwd, operand, context)
        if (path) files.add(path)
      }
    }
  }
  return { tool, failed, files }
}
