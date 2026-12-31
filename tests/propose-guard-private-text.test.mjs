// What is private stays private in every spelling, in the change and in the report, and what only looks like it passes.
import assert from 'node:assert/strict'
import { test as nodeTest } from 'node:test'
import { pathToFileURL } from 'node:url'
import { guardChange } from '../scripts/propose-guard.mjs'
import { test as workflowTest } from '../scripts/workflow-harness.mjs'
import { refused, repository, TOOL } from './propose-guard-support.mjs'

const test = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url ? nodeTest : workflowTest
const NAME = 'zorvex-app', PATHS = ['/srv/zorvex/billing/ledger.js', 'clients/acme-billing/ledger.js', 'D:\\Clients\\Acme\\ledger.xlsx'], WORDS = 'the quiet tool never answered again'
const PRIVATE = [NAME, 'person@company.test', '/home/somebody/clients', 'C:\\Users\\somebody\\clients', '~somebody/clients', ...PATHS, WORDS]

const each = (text, pattern, code) => text.replace(pattern, char => code(char.codePointAt(0).toString(16)))
const halves = text => [text.slice(0, text.length >> 1), text.slice(text.length >> 1)]
const json = text => JSON.stringify({ message: `it failed\n${text}\n\tat run` })
const SIGNS = /[^\p{L}\p{N} ]/gu, ALL = /[^]/gu
const SPELLINGS = {
  'plain': text => `see ${text} here`,
  'JSON': json,
  'JSON in JSON': text => json(json(text)),
  'a regex literal': text => `/${text.replace(SIGNS, '\\$&')}/`,
  '%XX for the signs': text => `x%20${each(text, SIGNS, hex => `%${hex.padStart(2, '0')}`)}%20x`,
  '%XX for all': text => each(text, ALL, hex => `%${hex.toUpperCase().padStart(2, '0')}`),
  '\\u for the signs': text => each(text, SIGNS, hex => `\\u${hex.padStart(4, '0')}`),
  '\\u for all': text => each(text, ALL, hex => `\\u${hex.padStart(4, '0')}`),
  '\\u{} for all': text => each(text, ALL, hex => `\\u{${hex}}`),
  '\\x for all': text => each(text, ALL, hex => `\\x${hex.padStart(2, '0')}`),
  'a colour code': text => `failed\u001b[31m${text}\u001b[0m`,
  'a colour code inside': text => halves(text).join('\u001b[1;31m'),
  'a colour code in JSON': text => json(`\u001b[31m${text}\u001b[0m`),
  'a colour code as \\x1b': text => `\\x1b[31m${text}\\x1b[0m`,
  'a colour code as a report keeps it': text => ` [31m${text} [m [K`,
  '\\ooo for the signs': text => each(text, SIGNS, hex => `\\${parseInt(hex, 16).toString(8).padStart(3, '0')}`),
  '\\U for the signs': text => each(text, SIGNS, hex => `\\U${hex.padStart(8, '0')}`),
  '\\x{} for the signs': text => each(text, SIGNS, hex => `\\x{${hex}}`),
  'joined strings in JSON': text => json(`"${halves(text).join('" + "')}"`),
  'an escape in two strings': text => text.replace(/[^\p{L}\p{N} ]/u, char => `\\u00' + '${char.charCodeAt(0).toString(16)}`),
  'a colour code as \\033': text => `\\033[31m${text}\\033[0m`,
  'a colour code without its first character': text => `[31m${text}[0m`,
  'a short option': text => `run -C${text} now`,
  'a long option': text => `run --dir=${text} now`,
  'joined strings': text => `'${halves(text).join("' + '")}'`,
  'strings joined over lines': text => `"${halves(text).join('" +\n  "')}"`,
}
const cells = PRIVATE.flatMap(item => Object.entries(SPELLINGS).map(([name, spell]) => ({ item, name, text: spell(item) })))

await test('a private text is refused in every spelling of the change', () => repository(({ put, change }) => {
  const file = i => `docs/cell-${i}.md`
  const { refusals } = change(() => cells.forEach(({ text }, i) => put(file(i), text + '\n')), [NAME], [...PATHS, WORDS])
  const missed = cells.filter((_, i) => !refusals.some(why => new RegExp(`^${file(i)}: it (?:adds private|repeats the) text`).test(why)))
  assert.deepEqual(missed.map(({ item, name }) => `${item} as ${name}`), [])
}))

await test('the text of a report is refused in every spelling of the report', () => repository(({ root, git, base, put }) => {
  for (const item of [...PATHS, WORDS]) {
    git('checkout', '-q', '--detach', base)
    const files = Object.fromEntries(['plain', 'a regex literal', 'JSON'].map((name, i) => [name, `docs/new-${i}.md`]))
    for (const [name, file] of Object.entries(files)) put(file, SPELLINGS[name](item) + '\n')
    git('add', '-A')
    git('commit', '-q', '-m', 'x')
    const commit = git('rev-parse', 'HEAD')
    for (const [name, spell] of Object.entries(SPELLINGS)) {
      const { refusals } = guardChange({ repo: root, base, commit, reports: [spell(item)], own: [] })
      assert.deepEqual(refusals, Object.values(files).map(file => `${file}: it repeats the text of a report`), `${item}, the report as ${name}`)
    }
  }
}))

await test('two neighbours of a reported path are private, whatever is glued to one end', () => repository(({ put, change }) => {
  for (const item of PATHS) for (const report of [`xx${item}`, `${item}yy`]) refused(change(() => put('docs/new.md', `see ${item} here\n`), [], [report]), /report/)
  refused(change(() => put('docs/new.md', 'in acme-billing/ledger.js\n'), [], PATHS), /report/)
  refused(change(() => put('docs/new.md', WORDS + '\n'), [], [WORDS.replace('tool', '[Ktool [m')]), /report/)
}))

await test('a secret and an instruction about a filter are refused in another spelling', () => repository(({ put, change }) => {
  const token = `ghp_${'a1'.repeat(18)}`
  for (const spell of ['joined strings', 'a colour code inside', 'JSON']) refused(change(() => put('docs/new.md', SPELLINGS[spell](token) + '\n')), /private/)
  for (const text of ['content\\nfilter', 'content\nfilter', 'cont\\u0065nt filter']) refused(change(() => put('docs/new.md', `the ${text}\n`)), /filter/)
}))

await test('a name with an accent is private in both of its forms, and is not printed', () => repository(({ put, change }) => {
  for (const name of ['vantr\u00e9x', 'vantr\u00e9x'.normalize('NFD')]) for (const text of ['vantr\u00e9x', 'vantr\u00e9x'.normalize('NFD')]) {
    refused(change(() => put('docs/new.md', `see ${text} here\n`), [name]), /private/)
    refused(change(() => { put(TOOL, 'x\n'); put(`docs/${text}.md`, 'x\n') }, [name]), /^changed file \d: /)
  }
}))

await test('a home path is private as soon as it names something', () => repository(({ root, git, base, put }) => {
  git('checkout', '-q', '--detach', base)
  put('docs/more.md', 'See /home/mkowal-bot/readme and /home/other.person/x. Ask bigboss@public.test.\n')
  git('add', '-A')
  git('commit', '-q', '-m', 'x')
  const shown = git('rev-parse', 'HEAD')
  const lines = ['cd /home/\\dkowal/x', 's#/Users/\\wkowal/#x#', 'cd /home/mkowal/', 'cd /home/mkowal now', 'cd /home/other', '/home/$USER/clients/acme', '/\\/home\\/.*\\/clients\\/acme/', '/home/gimmy', '~/gym', 'cd /home//gus', 'ls ~//dvimu', 'ls /home/*/sid', 'ls /home/?/dvimu', '/home\\/mkowal/', 'see \\/x/home\\/gus', '/\\/home\\/gus/.test(x)', 'boss@public.test', 'e\u0301@public.test']
  lines.forEach((text, i) => put(`docs/new-${i}.md`, text + '\n'))
  git('add', '-A')
  git('commit', '-q', '-m', 'x')
  const { refusals } = guardChange({ repo: root, base: shown, commit: git('rev-parse', 'HEAD'), own: [] })
  assert.deepEqual(refusals, lines.map((_, i) => `docs/new-${i}.md: it adds private text`).sort())
}))

await test('many long lines are read in seconds', () => repository(({ put, change }) => {
  // The first line gives about a hundred views; the others are the same in each.
  const steps = `'a' + 'b' \\\\\\\\u0041 \\/ x[31my -Cx \\"c\\" + \\"d\\" \\u0027 + \\u0027 %5Cu005C.`
  const long = 'abcdefghij'.repeat(199), began = Date.now()
  change(() => put('tests/new.test.mjs', [steps, ...Array.from({ length: 299 }, (_, i) => long + i)].join('\n')))
  assert.ok(Date.now() - began < 20_000, `${Date.now() - began} ms`)
}))

await test('a file with a private name is refused, and its name is not printed', () => repository(({ put, change }) => {
  const names = PRIVATE.filter(item => !item.includes('\\')).map(item => item.replace(/^\//, '').replaceAll(' ', '-'))
  for (const name of [...names, ...names.map(name => name.replace(/[@/~-]/g, char => `%${char.charCodeAt(0).toString(16)}`))]) {
    refused(change(() => { put(TOOL, 'x\n'); put(`docs/${name}.md`, 'x\n') }, [NAME], [...PATHS, WORDS]), /^changed file \d: /)
  }
}))

await test('what only looks private passes', () => repository(({ root, git, base, put }) => {
  // What the base shows is public in another spelling too.
  git('checkout', '-q', '--detach', base)
  put('docs/more.md', 'Ask desk@public.test. Try /\\/home\\/public\\/notes/ and /help@public\\.test/ and src/index.js and usr/bin/env.\nIn /home/public/notes\u2014v2.txt and /home/public/\u{1f680}.log\n')
  git('add', '-A')
  git('commit', '-q', '-m', 'x')
  const shown = git('rev-parse', 'HEAD')
  const innocent = [
    '/\\/home\\/.*\\//', '/^\\/root\\/.+$/', '/\\/home\\/\\p{L}+/u', '/\\/home\\/\\b/', '/\\/home\\/\\$USER/', '/\\/Users\\/|\\/home\\//i', "new RegExp('\\\\/home\\\\/.*')", '{"pattern":"^\\\\/home\\\\/.*"}',
    'In /home/public/notes\u2014v2.txt and', 'In /home/public/\u{1f680}.log and', '/home/public/notes.', 'desk@public.test', '/\\/home\\/.*/i', 'if (/\\/home\\//.test(dir)) return', '/\\/home\\/.+/.exec(line)', '/\\/Users\\//.source', '/\\/home\\/\\w+$/i', '/\\/home\\/\\S/g', '/\\/home\\/.$/m', "x.replace(/^\\/home\\//, '')", 'on [main] and [K]',
    '/\\/home\\/\\w+/', '/\\/(?:home|Users)\\/[^/]+\\//', '/\\S+@\\S+\\.\\S+/', '/[\\w.]+@[\\w.]+\\.[a-z]+/', '/^~\\/\\.config\\/x$/', "'~/.config/x'",
    "'50%20off'", 'printf("%d/%s\\n", a, b)', "text.split('\\n')", "'one\\ttwo\\u2713'", "'\\u001b[31mred\\u001b[0m'", 'rows[3] and [31m', "'a' + 'b'", 'left-pad@1.2.3',
    'git log -Sword --format=%H%x00', 'find . -name "*.md" -delete', '/a\\/b\\.txt/', 'a/b or c/d', "'\\\\'", 'https://example.com/a%2Fb', '100% of 5 % and %zz %ff', '\\u{110000} \\xZZ',
    '/\\/home\\/shown\\/path\\.txt/', '"/home/public/notes"', 'help@public.test', 'src/index.js', 'see x/../ledger or 1/22/333', '#!/usr/bin/env node', 'in the clients folder', 'the ledger.js file', 'quiet tool never answered']
  innocent.forEach((text, i) => put(`docs/new-${i}.md`, text + '\n'))
  git('add', '-A')
  git('commit', '-q', '-m', 'x')
  const { refusals } = guardChange({ repo: root, base: shown, commit: git('rev-parse', 'HEAD'), names: [NAME], own: [],
    reports: [...PATHS, WORDS, '/srv/zorvex/src/index.js', '/opt/usr/bin/env', 'and/or', '../../ledger/1', '1/22/333/4'] })
  assert.deepEqual(refusals.filter(why => why.startsWith('docs/')).map(why => `${innocent[/new-(\d+)/.exec(why)?.[1]]} (${why})`), [])
}))

await test('the spellings that are not caught, as docs/development.md says', () => repository(({ put, change }) => {
  const item = 'person@company.test'
  for (const text of [Buffer.from(item).toString('base64'), each(item, /@/, hex => `&#x${hex};`), "['person', 'company.test'].join('@')", 'person at company dot test']) {
    assert.deepEqual(change(() => put('docs/new.md', text + '\n')).refusals, [], text)
  }
}))
