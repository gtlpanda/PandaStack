// Read the text of a saved shell command, or say that it cannot be read with certainty. Nothing is run or expanded.
import { basename } from 'node:path'

const blank = /(?:[ \t]|\\\n)+/y
const comment = /#[^\n]*/y
const redirection = /&>>?|\d*(?:<<<|<<-?|<>|[<>]&-?|>>|>\||[<>])/y
const operator = /&&|\|\||\|&|[;|&\n()]/y
const assignment = /[A-Za-z_]\w*\+?=/y
const variable = /\$(?:\w+|\{\w+\}|[@*#?$!-])/y
// $(...), ${name:-...}, $((...)), $[...], $'...', $"..." and `...`, or a $ whose name is on the next line. Inside double
// quotes the two with a quote are plain text.
const expansion = /\$(?:[({['"]|\\\n)|`/y
const quotedExpansion = /\$(?:[({[]|\\\n)|`/y
const wordEnd = /[ \t\n;|&()<>]/
const otherControl = /[^\P{Cc}\t\n]/u
const maxLength = 32768

const shellProgram = /^(?:ba|da|k|z)?sh$/
// What bash and zsh read differently from other shells. A program named sh can be either kind.
const bashOnly = /^(?:&>|\d*<<<|\|&|[A-Za-z_]\w*\+=)/
const shellOption = /^--(?:login|norc|noprofile|noediting|posix|restricted|verbose)$/
// Inside these, operators and parentheses do not mean what they mean elsewhere.
const ownSyntax = /^(?:\[\[|case|function)$/
// The exit code of these can be their own or that of the program they start.
const launcher = /^(?:builtin|command|coproc|doas|env|eval|exec|ionice|nice|nohup|setsid|stdbuf|sudo|time|timeout|xargs)$/
const keyword = /^(?:if|then|elif|else|fi|for|while|until|do|done|select|esac)$/
const programName = /^(?:\[|[a-zA-Z0-9_][\w.+-]{0,47})$/

class Unreadable extends Error {}
const unreadable = () => { throw new Unreadable('the command cannot be read with certainty') }

// A place in a text. `take` steps over what a sticky pattern matches there and returns it, or returns null.
class Reader {
  constructor(text, anyShell) {
    this.text = text
    this.at = 0
    this.anyShell = anyShell
  }
  get next() { return this.text[this.at] }
  take(pattern) {
    pattern.lastIndex = this.at
    const found = pattern.exec(this.text)?.[0] ?? null
    if (found && this.anyShell && bashOnly.test(found)) unreadable()
    this.at += found?.length ?? 0
    return found
  }
  takeUntil(end) {
    const stop = this.text.indexOf(end, this.at)
    if (stop === -1) unreadable()
    const found = this.text.slice(this.at, stop)
    this.at = stop + end.length
    return found
  }
}

// {text, literal, splits, assigns}. `literal` is false when the shell may put something else in its place: a variable, a
// file pattern or a brace list. `splits` is true when that may be several words, or none. `assigns` is true for NAME=value
// with an unquoted name.
function readWord(reader) {
  const name = reader.take(assignment)
  const word = { text: name ?? '', literal: true, splits: false, assigns: name !== null }
  let quoted = false
  while (reader.next !== undefined && (quoted || !wordEnd.test(reader.next))) {
    const value = reader.take(variable)
    if (value) {
      word.text += value
      word.literal = false
      word.splits ||= !quoted
      continue
    }
    if (reader.take(quoted ? quotedExpansion : expansion)) unreadable()
    const char = reader.text[reader.at++]
    if (char === '"') quoted = !quoted
    else if (char === "'" && !quoted) word.text += reader.takeUntil("'")
    else if (char === '\\') {
      if (reader.next === undefined) unreadable()
      const escaped = reader.text[reader.at++]
      if (escaped !== '\n') word.text += quoted && !'$`"\\'.includes(escaped) ? '\\' + escaped : escaped
    } else {
      if (!quoted && '*?[{'.includes(char)) {
        word.literal = false
        word.splits = true
      }
      word.text += char
    }
  }
  // A number right before < or > can belong to the redirection.
  if (quoted || (/^\d+$/.test(word.text) && /[<>]/.test(reader.next ?? ''))) unreadable()
  // Alone it is the name of a program, not the start of a file pattern.
  if (word.text === '[') word.literal = true
  return word
}

// Steps over the target. {heredoc} has the line that ends it. {opensFile} is true when the shell can fail to open a file,
// and then it does not start the program.
function readRedirection(reader, found) {
  // This closes a descriptor.
  if (found.endsWith('&-')) return {}
  reader.take(blank)
  if (reader.next === undefined || reader.next === '#' || wordEnd.test(reader.next)) unreadable()
  const { text, literal } = readWord(reader)
  if (found.endsWith('<<<')) return {}
  if (/<<-?$/.test(found)) return literal ? { heredoc: { end: text, tabs: found.endsWith('-') } } : unreadable()
  if (/[<>]&$/.test(found) && /^\d+$/.test(text)) return {}
  if (reader.anyShell && /[<>]&$/.test(found)) unreadable()
  return { opensFile: text !== '/dev/null' }
}

function skipHeredoc(reader, { end, tabs }) {
  for (let before = ''; ;) {
    if (reader.at >= reader.text.length) unreadable()
    const [line] = reader.text.slice(reader.at).split('\n', 1)
    reader.at += line.length + 1
    if ((tabs ? line.replace(/^\t+/, '') : line) === end) {
      // A backslash can join this line to the one before.
      if (before.endsWith('\\')) unreadable()
      return
    }
    before = line
  }
}

// The simple commands of a text, each a list of words, and the operators after them. Redirections are left out, so a
// command that is only a redirection has no words.
function readCommands(text, anyShell) {
  const reader = new Reader(text, anyShell), commands = [], operators = []
  let words = [], redirected = false, opensFile = false, heredocs = [], depth = 0, afterGroup = false
  const mayEnd = () => words.length > 0 || redirected || afterGroup
  const endCommand = () => {
    if (words.length || redirected) commands.push(words)
    words = []
    redirected = false
  }
  while (reader.next !== undefined) {
    if (reader.take(blank) || reader.take(comment)) continue
    const direction = reader.take(redirection)
    if (direction) {
      const target = readRedirection(reader, direction)
      if (target.heredoc) heredocs.push(target.heredoc)
      opensFile ||= target.opensFile === true
      redirected = true
      continue
    }
    const found = reader.take(operator)
    if (!found) {
      const word = readWord(reader)
      if (afterGroup || (!words.length && ownSyntax.test(word.text))) unreadable()
      words.push(word)
      continue
    }
    if (found === '\n') {
      heredocs.forEach(heredoc => skipHeredoc(reader, heredoc))
      heredocs = []
      if (!mayEnd()) continue
    }
    // ;; and ;& belong to a case.
    if (found === ';' && /[;&]/.test(reader.next ?? '')) unreadable()
    if (found === '(') {
      // name() and name=(...) are no groups, and neither is ((...)).
      if (mayEnd() || reader.next === '(') unreadable()
      depth++
    } else if (found === ')') {
      if (!depth || !(mayEnd() || /^[;&\n]$/.test(operators.at(-1)))) unreadable()
      depth--
    } else if (!mayEnd()) unreadable()
    endCommand()
    afterGroup = found === ')'
    operators.push(found)
  }
  if (depth || heredocs.length || (!mayEnd() && !/^[;&\n]$/.test(operators.at(-1)))) unreadable()
  endCommand()
  return { commands, operators, opensFile }
}

// The script of `bash -lc script`, or null for a shell that runs a file or its input.
function shellScript(args) {
  let runsScript = false
  for (let i = 0; i < args.length; i++) {
    const { text, literal } = args[i]
    if (!literal) unreadable()
    if (/^[-+][a-z]+$/i.test(text)) {
      if (text.includes('c')) {
        if (text[0] === '+') unreadable()
        runsScript = true
      }
      // Each -o and -O takes a name from the words that follow. -n runs nothing.
      if (/n/.test(text)) unreadable()
      i += text.match(/o/gi)?.length ?? 0
    } else if (text === '--' || text === '-') return runsScript ? args[i + 1] ?? unreadable() : null
    else if (text.startsWith('-')) { if (!shellOption.test(text)) unreadable() }
    else return runsScript ? args[i] : null
  }
  return runsScript ? unreadable() : null
}

function readText(text, anyShell = false) {
  if (otherControl.test(text)) unreadable()
  const { commands, operators, opensFile } = readCommands(text, anyShell)
  const list = commands.map(words => {
    const program = words.findIndex(({ assigns }) => !assigns)
    return program === -1 ? [] : words.slice(program)
  })
  if (list.length !== 1 || operators.some(found => !/^[;\n]$/.test(found))) return { program: null, commands: list, operators, opensFile }
  const [first, ...args] = list[0]
  // A word with a = may be meant as an assignment, whose value is never shown.
  const program = first?.literal && !first.text.includes('=') ? basename(first.text) : ''
  if (!programName.test(program) || launcher.test(program) || keyword.test(program)) unreadable()
  const script = shellProgram.test(program) ? shellScript(args) : null
  if (!script) return { program, commands: list, operators, opensFile }
  if (!script.literal) unreadable()
  const read = readText(script.text, !/^(?:ba|z)sh$/.test(program))
  return { ...read, opensFile: read.opensFile || opensFile }
}

/**
 * {program, commands, operators, opensFile} of a saved command, without the `bash -lc` around it, or null when it cannot
 * be read with certainty. `program` is the name of the one program it runs, or null when the shell runs several commands.
 * Each of `commands` starts at its program: words {text, literal, splits} without assignments and redirections.
 * `opensFile` is true when a redirection names a file, so exit 1 can mean that the program was never started.
 */
export function readSavedCommand(text) {
  if (typeof text !== 'string' || text.length > maxLength) return null
  try { return readText(text) }
  catch (error) {
    if (error instanceof Unreadable) return null
    throw error
  }
}
