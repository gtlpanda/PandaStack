// What the propose guard promises about private text: a word that the base does not have is refused in every spelling, and text
// of public words is refused as it is written. The cases outside the promise are here too.
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { test as nodeTest } from 'node:test'
import { pathToFileURL } from 'node:url'
import { test as workflowTest } from '../scripts/workflow-harness.mjs'
import { refused, repository, TOOL } from './propose-guard-support.mjs'

const test = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url ? nodeTest : workflowTest
const PRIVATE = ['docs/new.md: it adds private text']

await test('a word that the base does not have is refused in every spelling', () => repository(({ put, made, guard, base }) => {
  const line = (text, given) => guard(base, made(() => put('docs/new.md', text + '\n')), given)
  assert.deepEqual(line('it reads path.txt and says five words'), { files: [{ path: 'docs/new.md', status: 'A', added: 1, removed: 0 }], tests: [], refusals: [], unknown: [] })
  const spellings = ['zorvex', 'ZORVEX', 'readZorvexFile', 'ZORVEXPath', 'zorvex2', '2zorvex', 'zorvex_file', 'path/zorvex/file', '/\\bzorvex\\b/', '/\\szorvex/', '/\\wzorvex\\w/', '/\\dzorvex/', 'says\\nzorvex',
    '%2Fzorvex', 'file%E9%2Fzorvex%2Fpath', '\u001b[31mzorvex\u001b[0m', '[31mzorvex[0m', '~zorvex/.file', '\\u007aorvex', "'zor' + 'vex'", 'zorvex@path.txt', '-Czorvex', '--file=zorvex', 'z\u00f6rvex', 'file.zorvex']
  for (const text of spellings) {
    const { refusals, unknown } = line(text)
    assert.deepEqual(refusals, PRIVATE, text)
    assert.ok(unknown.length && unknown.every(word => word === word.toLowerCase()), text)
  }
  assert.deepEqual(line('zorvex reads Zorvex and kowal').unknown, ['zorvex', 'kowal'], 'each once')
  // One word of a name is enough, and a short word is a word.
  refused(line('it reads x-zq'), /private/)
  refused(line('reads \u{1d4e9}orvex'), /private/)
}))

await test('a number is unknown from six digits on', () => repository(({ put, made, guard, base }) => {
  const start = made(() => put('docs/more.md', 'port 443221\n'))
  const line = text => guard(start, made(() => { put('docs/more.md', 'port 443221\n'); put('docs/new.md', text + '\n') })).refusals
  for (const text of ['12345', '2027', '1.2.3', '443221', '555 123 4567']) assert.deepEqual(line(text), [], text)
  for (const text of ['123456', '5551234567', 'x123456', '1234567.89', '\uff15\uff15\uff15\uff11\uff12\uff13', '\u096b\u096b\u096b\u0967\u0968\u0969']) assert.deepEqual(line(text), PRIVATE, text)
  assert.ok(base !== start)
}))

await test('only what a change adds counts, and the name of a new file does', () => repository(({ put, made, guard, base }) => {
  const old = made(() => put('docs/more.md', 'one zorvex\ntwo\n'))
  // Its base has the word, so a line with it can change.
  assert.deepEqual(guard(old, made(() => put('docs/more.md', 'two zorvex\ntwo\n'))).refusals, [])
  // A word that only a removed line has.
  assert.deepEqual(guard(old, made(() => put('docs/more.md', 'one\ntwo\n'))).refusals, [])
  const named = guard(base, made(() => { put(TOOL, 'x\n'); put('docs/zorvex.md', 'x\n') }))
  refused(named, /^changed file \d: it adds private text$/)
  assert.deepEqual(named.unknown, ['zorvex'])
  // A word that only a path of the base has is public. New hashes of the catalog are no words.
  assert.deepEqual(guard(base, made(() => { put(TOOL, 'offering capabilities\n'); put('spec/offering-capabilities.json', JSON.stringify({ status: 'ok', assets: [{ source: 'a', sha256: '9f86d081'.repeat(8) }] })) })),
    { files: [{ path: TOOL, status: 'M', added: 1, removed: 4 }], tests: [], refusals: [], unknown: [] })
}))

await test('an accent counts in both of its forms', () => repository(({ put, made, guard }) => {
  const start = made(() => put('docs/more.md', 'vantr\u00e9x\n'))
  const line = text => guard(start, made(() => { put('docs/more.md', 'vantr\u00e9x\n'); put('docs/new.md', text + '\n') })).refusals
  assert.deepEqual(line('vantr\u00e9x'.normalize('NFD')), [])
  assert.deepEqual(line('vantrex'), PRIVATE)
}))

await test('a name with an accent is private, and public, in both of its forms', () => repository(({ put, made, guardWritten, base }) => {
  const forms = ['vantr\u00e9x-app', 'vantr\u00e9x-app'.normalize('NFD')]
  for (const name of forms) for (const text of forms) {
    const add = () => put('docs/new.md', `the ${text}\n`)
    assert.deepEqual(guardWritten(base, made(add), { names: [name] }).refusals, PRIVATE)
    for (const shown of forms) {
      const show = () => put('docs/more.md', `see ${shown}\n`)
      assert.deepEqual(guardWritten(made(show), made(() => { show(); add() }), { names: [name] }).refusals, [])
    }
  }
}))

// From here on the base has every single word, so a refusal is about the text as it is written.
await test('a home path of public words is private as soon as it names something', () => repository(({ put, commit, made, guardWritten }) => {
  const shown = made(() => put('docs/more.md', 'See /home/mkowal-bot/readme and /home/other.person/x.\n'))
  const lines = ['read $HOME/work/client/x.txt', 'read ${HOME}/clients/acme/notes', 'read ~/work/client/x.txt', 'read ~kowal/.ssh/config', 'cd /home/\\dkowal/x', 's#/Users/\\wkowal/#x#', 'cd /home/mkowal/', 'cd /home/mkowal now', 'cd /home/other',
    '/home/$USER/clients/acme', '/home/${USER}/clients', '/home/<user>/clients/billing/notes', '/home/{user}/clients', '/home/[user]/clients', '/home/$(whoami)/clients', '/Users/<your-name>/clients', '$HOME/<project>/clients', 'C:\\Users\\<user>\\clients', 'C:\\Users\\c\\', '/home/gimmy', '~/gym', 'cd /home//gus', 'ls ~//dvimu', 'ls /home/*/sid', 'ls /home/?/dvimu']
  lines.forEach((text, i) => put(`docs/new-${i}.md`, text + '\n'))
  assert.deepEqual(guardWritten(shown, commit()).refusals, lines.map((_, i) => `docs/new-${i}.md: it adds private text`).sort())
}))

await test('an address is public only when the base has the whole of it', () => repository(({ put, commit, made, guardWritten }) => {
  const shown = made(() => put('docs/more.md', 'Ask security-ai-research@public.test, jane.doe@corp.test or team+news@list.test.\n'))
  const all = ['security-ai-research@public.test', 'Jane.Doe@corp.test', 'team+news@list.test', 'research@public.test', 'doe@corp.test', 'news@list.test', 'jane.doe@corp.tes', 'jane.doe@corp.test.org', 'e\u0301@public.test']
  all.forEach((text, i) => put(`docs/new-${i}.md`, `Ask ${text}\n`))
  assert.deepEqual(guardWritten(shown, commit()).refusals, all.slice(3).map((_, i) => `docs/new-${i + 3}.md: it adds private text`))
}))

await test('a file with a private name is refused, and its name is not printed', () => repository(({ put, changeWritten: change }) => {
  for (const name of ['zorvex-app', 'person@company.test', 'home/somebody/clients', 'srv/zorvex/ledger']) {
    refused(change(() => { put(TOOL, 'x\n'); put(`docs/${name}.md`, 'x\n') }, ['zorvex-app'], ['/srv/zorvex/ledger']), /^changed file \d: /)
  }
}))

await test('a random value is private in every usual form, unless the base shows the whole of it', () => repository(({ put, commit, made, guardWritten }) => {
  const hex = '8f3a1b2c9d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8', split = (size, sign) => hex.slice(0, 32).match(new RegExp(`.{${size}}`, 'g')).join(sign)
  const values = [...[16, 20, 32, 40, 48, 64].map(size => hex.slice(0, size)), hex.slice(0, 40).toUpperCase(), `0x${hex.slice(0, 40)}`, `sha256:${hex}`, `sha256-${hex}`, `key_${hex.slice(0, 40)}`,
    `id${hex.slice(0, 40)}`, '8f3a1b2c-9d4e-4f60-8182-93a4b5c6d7e8', '8F3A1B2C-9D4E-4F60-8182-93A4B5C6D7E8', split(2, ':'), split(4, '-'), split(4, ':'), '4111-1111-1111-1111',
    'k3v9x2m7q4w8z1t6', 'A7QK2M9XW4T3ZB6R', 'q7W3e9R1t5Y2u8I4o6P0', '12345a12345b12345c12345']
  const start = made(() => put('docs/more.md', 'More.\n')), add = value => guardWritten(start, made(() => put('docs/more.md', `More.\nUse ${value} here.\n`))).refusals
  assert.deepEqual(add('it'), [])
  assert.deepEqual(values.filter(value => String(add(value)) !== 'docs/more.md: it adds private text'), [])
  // A name of a file is text too, and it is not printed.
  refused(guardWritten(start, made(() => { put('docs/more.md', 'More.\n'); put(`docs/${hex.slice(0, 40)}.md`, 'More.\n') })), /^changed file 1: it adds private text$/)
  // What the base shows passes, in either case. A part of it, or more than it, does not.
  put('docs/values.md', values.join('\n') + '\n')
  const shown = commit(), again = text => { put('docs/again.md', `Use ${text} here.\n`); return guardWritten(shown, commit()) }
  assert.deepEqual(values.flatMap(value => again(`"${value}"`).refusals), [])
  for (const text of [hex.toUpperCase(), `sha384-${hex}`, '8f3a1b2c-9d4e-4f60-8182-93a4b5c6d7e8-description']) assert.deepEqual(again(text).refusals, [])
  for (const text of [hex.slice(0, 24), `${hex.slice(0, 40)}77`, hex.slice(8, 48)]) refused(again(text), /private text/)
}))
await test('what looks like a secret passes only in a line that the base has as a whole', () => repository(({ put, made, guardWritten }) => {
  const line = "  id: 'dev-20261122T010203Z-0123abcd', path: 'x'", value = 'dev-20261122T010203Z-0123abcd'
  const start = made(() => put('docs/more.md', `${line}\nMore.\n`)), add = text => guardWritten(start, made(() => { put('docs/more.md', `${line}\nMore.\n`); put('docs/new.md', text + '\n') }))
  assert.deepEqual(add(`One.\n${line}\nTwo.`).refusals, [])
  // The value is public, but not in this line. The same for a line that says more or less, or that has another value.
  for (const text of [`id: '${value}'`, line.trim(), line.slice(0, -1), `${line} x`, `x ${line}`, line.replace('abcd', 'abce'), `${line}\nid: '${value.replace('0123', '3210')}'`]) refused(add(text), /new\.md: it adds private text/)
}))

await test('INTENDED: public text in another spelling, or with a sign right behind it, may be refused', () => repository(({ put, changeWritten: change }) => {
  const add = text => change(() => put('docs/new.md', text + '\n'))
  assert.deepEqual(add('It reads /home/shown/path.txt, or not').refusals, [])
  for (const text of ['/home/shown/path.txt? Or not', String.raw`'/home/shown/path.txt\n'`, String.raw`C:\home\shown\path.txt`]) refused(add(text), /private text/)
}))

await test('what is not valid UTF-8 cannot be read, so it is refused', () => repository(({ root, put, change }) => {
  const word = [0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2], bad = Buffer.from([...word, 0x0a])
  for (const path of ['docs/new.md', 'docs/shown.md', TOOL]) refused(change(() => put(path, bad)), /\.(?:md|mjs): not a text file$/)
  refused(change(() => { put(TOOL, 'one\n'); put('tests/new.test.mjs', bad) }), /^tests\/new\.test\.mjs: not a text file$/)
  // macOS allows no such name.
  if (process.platform === 'darwin') return
  for (const end of ['.md', '.test.mjs', '']) {
    const name = Buffer.concat([Buffer.from(`${root}/${end === '.md' ? 'docs' : 'tests'}/`), Buffer.from(word), Buffer.from(end)])
    refused(change(() => { put(TOOL, 'one\n'); writeFileSync(name, 'one\n') }), /: not a text file$/)
  }
}))

await test('what only looks private passes', () => repository(({ put, commit, made, guardWritten }) => {
  const shown = made(() => put('docs/more.md', 'Ask desk@public.test. See src/index.js and usr/bin/env.\nIn /home/public/notes\u2014v2.txt and /home/public/\u{1f680}.log\n'))
  const innocent = [
    '/\\/home\\/.*\\//', '/^\\/root\\/.+$/', '/\\/Users\\/|\\/home\\//i', "new RegExp('/home/.*')", "'/home/\\\\w+'", '/home/$USER/', '/home/${USER}/', '/home/<user>/', '/home/{user}/', '/home/[user]', '/home/$(whoami)/.', '/home/<your-name>/ and clients', 'C:\\Users\\<user>\\', 'c:\\\\Users\\\\{user}', 'C:\\Users\\$USER\\', '~/<project>', '/home/[a-z]+/', 'if (/\\/home\\//.test(dir)) return', '/\\/(?:home|Users)\\/[^/]+\\//', '$HOME/.config', '${HOME}/.config/x', '$HOME',
    'In /home/public/notes\u2014v2.txt and', 'In /home/public/\u{1f680}.log and', '/home/public/notes.', 'read(/home/public/notes(more))', 'desk@public.test', '/\\S+@\\S+\\.\\S+/', '/[\\w.]+@[\\w.]+\\.[a-z]+/', "'~/.config/x'", 'on [main] and [K]',
    "'50%20off'", 'printf("%d/%s\\n", a, b)', "text.split('\\n')", "'\\u001b[31mred\\u001b[0m'", 'left-pad@1.2.3', 'git log -Sword --format=%H%x00', 'a/b or c/d', '100% of 5 % and %zz %ff', '\\u{110000} \\xZZ',
    '"/home/public/notes"', 'src/index.js', 'see x/../ledger or 1/22/333', '#ff8800 and #1a2b3c4d', 'at 68ff68a, 3523994 or 8b942db01c2f', 'v24.21.0 and 1.2.3-beta.4', '2026-12-31 10:20:30-11:22:33', '2026-12-31-10-20-30', 'aa:bb:cc:dd:ee:01', 'lines 10-20 and 1024:2048',
    'graphs-hunt-tests-native-stage', 'assertNoUnhandledRejectionTwice', 'isAnHTTPServerOnIPv4', 'dead-beef-cafe-face-fade', 'utf8 base64 sha256 x86_64 ES2022', '#!/usr/bin/env node', 'in the clients folder', 'the ledger.js file', 'quiet tool never answered']
  innocent.forEach((text, i) => put(`docs/new-${i}.md`, text + '\n'))
  const { refusals } = guardWritten(shown, commit(), { names: ['zorvex-app'],
    reports: ['clients/acme-billing/ledger.js', 'the quiet tool never answered again', '/srv/zorvex/src/index.js', '/opt/usr/bin/env', 'and/or', '../../ledger/1', '1/22/333/4'] })
  assert.deepEqual(refusals.filter(why => why.startsWith('docs/')).map(why => `${innocent[/new-(\d+)/.exec(why)?.[1]]} (${why})`), [])
}))

await test('NOT promised: public words in an unusual spelling, as the header of the guard says', () => repository(({ put, changeWritten: change }) => {
  for (const text of ['/person@company\\.test/', '/\\/home\\/somebody\\/clients/', "'/home/' + 'somebody/clients'", "['person', 'company.test'].join('@')", 'person at company dot test', 'person%40company.test']) {
    assert.deepEqual(change(() => put('docs/new.md', text + '\n')).refusals, [], text)
  }
}))

await test('the text of a report is public only when it stands in one line of the base', () => repository(({ put, made, guard, change }) => {
  // Two paths of the base in a row, and two lines of a text in a row.
  assert.ok(change(() => put(TOOL, 'more shown.md/scripts/locked\n'), [], ['see shown.md/scripts/locked']).refusals.includes(`${TOOL}: it repeats the text of a report`))
  const more = 'it reads two of our\nnew files here\nall of it: reads three of our new files\n', start = made(() => put('docs/more.md', more))
  const line = text => guard(start, made(() => { put('docs/more.md', more); put('docs/new.md', text + '\n') }), { reports: [text] }).refusals
  assert.deepEqual(line('two of our new files'), ['docs/new.md: it repeats the text of a report'])
  assert.deepEqual(line('three of our new files'), [])
}))

await test('a short name says nothing, and the base must show the whole of a name', () => repository(({ put, made, guard }) => {
  const more = 'b topsecret-app secret-applet\n', start = made(() => put('docs/more.md', more + 'secret\n0 app\n'))
  const line = (text, name) => guard(start, made(() => { put('docs/more.md', more + 'secret\n0 app\n'); put('docs/new.md', text + '\n') }), { names: [name] }).refusals
  assert.deepEqual(line('new a b', 'ab'), [])
  assert.deepEqual(line('new secret-app here', 'secret-app'), PRIVATE)
}))

await test('what the base shows as it is written is public: a name with a dot or a slash, a path with a home folder inside', () => repository(({ put, made, guard }) => {
  const more = 'It reads new.one, path/here and /mnt/home/shown/files.\nsays (five), all\n', start = made(() => put('docs/more.md', more))
  const line = (text, names = []) => guard(start, made(() => { put('docs/more.md', more); put('docs/new.md', text + '\n') }), { names }).refusals
  for (const [text, name] of [['reads new.one here', 'new.one'], ['reads path/here', 'path/here'], ['reads New.One', 'new.one']]) assert.deepEqual(line(text, [name]), [], name)
  // The base has both words, but not the name.
  for (const [text, name] of [['reads all.new', 'all.new'], ['says five.all', 'five.all']]) assert.deepEqual(line(text, [name]), PRIVATE, name)
  assert.deepEqual(line('reads /mnt/home/shown/files'), [])
  assert.deepEqual(line('reads /mnt/home/shown/path'), PRIVATE)
}))

await test('a change may repeat two hundred public rows of a report, and no more', () => repository(({ put, made, guard }) => {
  const letters = [...'abcdefghijklmno'], words = letters.flatMap(a => letters.map(b => `q${a}${b}`)), more = words.join(' ') + '\n'
  const start = made(() => put('docs/more.md', more))
  const copy = count => guard(start, made(() => { put('docs/more.md', more); put('docs/new.md', words.slice(0, count).join(' ') + '\n') }), { reports: [more] }).refusals
  assert.deepEqual(copy(204), [])
  assert.deepEqual(copy(205), ['docs/new.md: it repeats the text of a report'])
}))

await test('the limits are looked at before anything else of a file', () => repository(({ put, change }) => {
  const began = Date.now(), long = 'a line is longer than 2000 characters'
  for (const sign of ['`', '~', '-', ' ', '/', 'b']) {
    const { refusals, unknown } = change(() => put('docs/new.md', sign.repeat(500_000) + '\n'))
    assert.deepEqual([refusals, unknown], [[`docs/new.md: ${long}`], []])
    // Not a text that may change at all, and still only its length is said.
    assert.deepEqual(change(() => put('spec/x.md', sign.repeat(500_000) + '\n')).refusals, [`spec/x.md: ${long}`])
  }
  const many = change(() => put('docs/new.md', 'zorvex\n'.repeat(5000)))
  assert.deepEqual([many.refusals, many.unknown], [['5000 changed lines without tests; the limit is 40'], []])
  assert.ok(Date.now() - began < 20_000, `${Date.now() - began} ms`)
}))

await test('no text inside the limits takes more than seconds', () => repository(({ put, changeWritten: change }) => {
  const fill = part => part.repeat(Math.ceil(1980 / part.length)).slice(0, 1980)
  const shapes = [`'${fill('abcdefghij')}' +`, ...['a/', 'a.', 'a@', 'a@a.a', '-', 'a-', '\\', '%2F', '/home/a', '$HOME/a', '~/a', 'one two three ', 'aB', '1234567 '].map(fill)]
  for (const shape of shapes) {
    const lines = Array(298).fill(shape), began = Date.now()
    change(() => { put('docs/new.md', 'x\n'); put('tests/new.test.mjs', lines.join('\n') + '\n') }, ['my-app'], [lines.slice(0, 40).join('\n')])
    assert.ok(Date.now() - began < 20_000, `${shape.slice(0, 20)}: ${Date.now() - began} ms`)
  }
}))
