// Which saved shell commands are read, as what, and which are left alone because they cannot be read with certainty.
import assert from 'node:assert/strict'
import { test as nodeTest } from 'node:test'
import { pathToFileURL } from 'node:url'
import { readSavedCommand } from '../scripts/saved-command.mjs'
import { test as workflowTest } from '../scripts/workflow-harness.mjs'

const test = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url ? nodeTest : workflowTest
const quote = text => `'${text.replaceAll("'", `'\\''`)}'`
const wrappers = [text => text, text => '/bin/bash -lc ' + quote(text), text => `sh -c ${quote(text)}`,
  text => `bash -l -c ${quote(text)}`, text => `A=1 '/bin/zsh' -eo pipefail -lc ${quote(text)} 2>&1`, text => `bash -c ${quote('sh -c ' + quote(text))}`]
// The words of the only program that runs, or '...' for a list of commands, or null when it cannot be read.
const words = text => {
  const read = readSavedCommand(text)
  return read && (read.program ? [read.program, ...read.commands[0].slice(1).map(word => word.text)] : '...')
}
// What only bash and zsh read this way is not certain for a program named sh.
const bashOnly = /&>|<<<|\+=|\|&/
const check = (text, expected) => {
  for (const wrap of wrappers) {
    const inSh = /(?:^|')sh -c/.test(wrap(''))
    assert.deepEqual(words(wrap(text)), inSh && bashOnly.test(text) ? null : expected, wrap(text))
  }
}

await test('tests/saved-command.test.mjs — reads the program and its arguments, and nothing else, of one command', () => {
  for (const [text, expected] of [
    ['rg a src', ['rg', 'a', 'src']], ['  /usr/bin/rg\ta \\\n src ', ['rg', 'a', 'src']], ['"my dir"/rg a', ['rg', 'a']], ['r"g" a', ['rg', 'a']],
    // Assignments, also with odd values. Quoted or escaped names are no assignments, and later ones are arguments.
    ['LC_ALL=C rg a', ['rg', 'a']], ['A= B+=2 C="x y" D=\'|\' E=a\\ b F=$HOME/x G=~/y rg a', ['rg', 'a']], ['>out A=1 2>&1 rg a', ['rg', 'a']],
    ['env.sh A=1', ['env.sh', 'A=1']], ['rg A=1 B', ['rg', 'A=1', 'B']], ['rg --type=js a', ['rg', '--type=js', 'a']],
    // A quoted or escaped operator is a word.
    ["rg '|' src", ['rg', '|', 'src']], ['rg "&&" src', ['rg', '&&', 'src']], ['rg \\; \\( \\& a\\|b', ['rg', ';', '(', '&', 'a|b']],
    ["rg '\n' src", ['rg', '\n', 'src']], ['rg "a;b" \'c\'"|"d', ['rg', 'a;b', 'c|d']], ["rg '#' a#b", ['rg', '#', 'a#b']],
    ["rg '' src", ['rg', '', 'src']], ['rg "a\\"b\\c\\\\" \'\\\'', ['rg', 'a"b\\c\\', '\\']],
    // Redirections and comments.
    ...['2>&1', '>&2', '&>out', '&>>out', '>|out', '>| out', '1>&2 2>/dev/null', '2>&-', '<&-', '<&0', '<in >>"out file"', '<<<text', '<>file']
      .flatMap(found => [[`rg a src ${found}`, ['rg', 'a', 'src']], [`rg a ${found} src`, ['rg', 'a', 'src']]]),
    ['rg a src2>&1', ['rg', 'a', 'src2']], ['rg a src&>out', ['rg', 'a', 'src']], ["rg a src # don't | (this", ['rg', 'a', 'src']],
    ['# first\n\nrg a src;\n', ['rg', 'a', 'src']], ["python - <<'EOF'\nif (a | b): `x` 'y\nEOF", ['python', '-']],
    ['cat <<-E >out\n\tone $(two)\n\tE\n', ['cat']], ['cat <<A <<"B"\nx\nA\ny\nB', ['cat']],
    // What the shell fills in is no name, but may be an argument.
    ['rg "$PATTERN" ${dir} $1 *.js {a,b} $', ['rg', '$PATTERN', '${dir}', '$1', '*.js', '{a,b}', '$']],
    ['[ -f a ]', ['[', '-f', 'a', ']']], ['g++ a.cc', ['g++', 'a.cc']], ['bash run.sh -c x', ['bash', 'run.sh', '-c', 'x']], ['bash', ['bash']], ['bash -o -c', ['bash', '-o', '-c']],
  ]) check(text, expected)
})

await test('tests/saved-command.test.mjs — knows a list of commands when it sees one', () => {
  for (const text of ['rg a && b', 'rg a || b', 'rg a | b', 'rg a|&b', 'rg a; b', 'rg a & b', 'rg a &', 'rg a\nb', '(rg a)', '( rg a; ) 2>&1',
    'rg a && # why\n b', 'cd x\n\n# why\nrg a', 'for f in a b; do rg "$f"; done', 'if rg a; then b; fi', '{ rg a; }', 'cat <<E\nx\nE\nrg a',
    '(a) && (b | c)', 'A=1; rg a', 'rg a; >out', 'rg a\n>out', '>out\nrg a', 'rg a && >out', '(rg a) >out']) check(text, '...')
})

await test('tests/saved-command.test.mjs — reads nothing that it is not certain about', () => {
  for (const text of ['', ' ', '# rg a', '\n', 'A=1', '>out', '2>&1',
    // The program is filled in by the shell, or is no plain name.
    '$BIN a', '"$BIN" a', '${BIN}/rg a', '/opt/*/rg a', 'r? a', '{rg,a}', 'r*g', '~', '"A=1" rg a', 'A\\=1 rg a', '1A=2 rg a', 'A-B=2 rg a', 'A[0]=2 rg a',
    '"a b" c', "'' rg", '-x', '!', '! rg a', '. x', '\u00a0rg a', 'r\u200bg a', '|', "'|' rg", 'x'.repeat(49),
    // The shell runs something else first, or something that is not in the text.
    'rg $(a)', 'rg "$(a)"', 'rg `a`', 'rg "`a`"', "rg $'a\\'b'", 'rg $"a"', 'rg ${a:-b}', 'rg "${a[0]}"', 'rg $((1))', 'rg $[1]', 'rg <(a)', 'rg >(a)',
    'A=$(a) rg b', 'A=(1 2) rg a', 'rg $\\\nx',
    // A syntax of its own.
    'f() { rg a; }', 'function f { rg a; }', '[[ a && b ]]', '[[ a =~ (b|c) ]]; rg a', '((1))', '((1)); rg a', 'case a in b) rg c;; esac', '!(a|b)',
    // The exit code can be another program's.
    ...['env', 'sudo -n', 'time', 'timeout 5', 'xargs', 'command', 'builtin', 'exec', 'nohup', 'nice', 'eval'].map(first => first + ' rg a'),
    // A keyword without the rest of its command.
    'if rg a', 'then rg a', 'fi', 'do rg a', 'while rg a',
    // Broken or unfinished.
    "rg 'a", 'rg "a', 'rg a\\', 'rg a |', 'rg a &&', '&& rg a', 'rg a; ; b', 'rg a ;; b', 'rg a ;& b', 'rg a;&>b', '(rg a', 'rg a)', '()', '(a &&)', '(a) b', 'a (b)',
    'rg a >', 'rg a > | b', 'rg a > (b)', 'cat <<E\nx', 'cat <<E', 'cat <<$E\nx\n$E', 'cat <<E\nx\\\nE\nE', 'rg a <<<2>b', 'rg a > #b',
    'rg a\u0000', 'rg a\u001b[31m', 'rg a\r\nb',
  ]) check(text, null)
  // Text for a shell that is not there, not plain, or not all of what the shell gets.
  for (const text of ['bash -c', 'bash -lc "rg $a"', 'bash -c $SCRIPT', 'bash -c "$SCRIPT"', 'bash $FLAGS "rg a"', 'bash -c *', 'bash --init-file x -c "rg a"',
    'bash +c "rg a"', 'bash -nc "rg a"', 'bash -c -- ', 'bash -c -- "rg $a"']) assert.equal(words(text), null, text)
  assert.deepEqual(words('bash -c -- "rg a"'), ['rg', 'a'])
  for (const text of ['rg a &>out', 'rg a &>>out src', 'rg a <<<x', 'A+=1 rg a', 'rg a |& b', 'rg a >&out']) {
    for (const shell of ['sh', '/bin/sh', 'dash', 'ksh']) assert.equal(words(`${shell} -c ${quote(text)}`), null, text)
    for (const shell of ['bash', '/bin/zsh']) assert.ok(words(`${shell} -c ${quote(text)}`), text)
    assert.ok(words(`sh -c ${quote(`bash -c ${quote(text)}`)}`), text)
  }
  assert.deepEqual(words(`rg ${'a'.repeat(32765)}`), ['rg', 'a'.repeat(32765)])
  for (const text of [`rg ${'a'.repeat(32766)}`, undefined, null, 7, {}, ['rg', 'a']]) assert.equal(readSavedCommand(text), null)
})

await test('tests/saved-command.test.mjs — says when the shell may fail to open a file, and when a word may be several', () => {
  const opens = text => readSavedCommand(text).opensFile
  for (const found of ['>out', '2>>out', '&>out', '<in', '<>file', '>&out', '>|out', '> "/dev/null "', '>/dev/tty', '>$OUT']) {
    for (const text of [`rg a ${found}`, `bash -c 'rg a' ${found}`, `bash -c ${quote(`rg a ${found}`)} 2>&1`, `rg a | b ${found}`]) assert.equal(opens(text), true, text)
  }
  for (const found of ['', '2>&1', '>&2', '2>&-', '<&-', '>/dev/null', '&>/dev/null', '</dev/null', '<<<text', '<<E\nx\nE']) {
    for (const text of [`rg a ${found}`, `bash -c 'rg a' ${found}`]) assert.equal(opens(text), false, text)
  }
  const splits = readSavedCommand('git $A "$B" \'$C\' *.js "*" {a,b} x${D}y "x"$E \\$F G=$H').commands[0].slice(1).map(word => word.splits)
  assert.deepEqual(splits, [true, false, false, true, false, true, true, true, false, true])
})

await test('tests/saved-command.test.mjs — reads the longest odd commands in time', () => {
  const started = Date.now()
  for (const text of ['A=1 ', '\\\n', '"', "''", '$a', '(', '1', '<<E ', 'a\n', '#', '{', '>a ']) readSavedCommand(text.repeat(Math.floor(32768 / text.length)))
  readSavedCommand('cat <<E\n' + 'x\n'.repeat(16000) + 'E')
  assert.ok(Date.now() - started < 3000, `${Date.now() - started} ms`)
})
