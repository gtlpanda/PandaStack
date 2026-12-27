// lens-default.test.mjs - the owner's own lens assignments for every repository on a machine:
// ~/.config/pandastack/hunt.json, read by a Codex discover hunt when the repository sets no bughuntLensProviders.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { test } from '../../../scripts/workflow-harness.mjs'
import { chooseAssignments, OWNER_FILE } from '../skills/bughunt/lens-providers.mjs'

const CLI = join(dirname(fileURLToPath(import.meta.url)), '..', 'skills', 'bughunt', 'native-cli.mjs')
const SECURITY = '{"lensProviders":{"security":"claude"}}'
const OFF = { elsewhere: {}, note: null }
const temp = name => mkdtempSync(join(realpathSync(tmpdir()), name))
const withHome = async (text, fn) => {
  const home = temp('lens-default-'), file = join(home, OWNER_FILE)
  mkdirSync(dirname(file), { recursive: true })
  if (text !== null) writeFileSync(file, text)
  try { await fn({ home, file, choose: (own, mode = 'discover', provider = 'codex') => chooseAssignments(own, { env: { HOME: home }, provider, mode }) }) }
  finally { rmSync(home, { recursive: true, force: true }) }
}

console.log("== lens default: the owner's machine file")
await test('with no owner file a hunt runs every lens as before', () => withHome(null, ({ choose }) => assert.deepEqual(choose(undefined), OFF)))
await test('a HOME that is missing, empty or relative names no owner file', () => withHome(SECURITY, ({ home }) => {
  for (const env of [{}, { HOME: '' }, { HOME: relative(process.cwd(), home) }]) assert.deepEqual(chooseAssignments(undefined, { env, provider: 'codex', mode: 'discover' }), OFF)
}))
await test('the owner file assigns the lens when the repository is silent, and the note says where that came from', () => withHome(` ${SECURITY.replace(':', ' :\n ')}\n`, ({ file, choose }) => {
  const { elsewhere, note } = choose(undefined)
  assert.deepEqual(elsewhere, { security: 'claude' })
  assert.ok(note.startsWith(`security left to claude by ${file}`), note)
  assert.deepEqual(choose(undefined, 'discover', 'claude'), OFF, 'a lens assigned to the provider that hunts stays with it')
}))
await test("the repository's own setting wins, an empty one included, and the owner file is not read", () => withHome('not json', ({ choose }) => {
  assert.deepEqual(choose({}), OFF)
  assert.deepEqual(choose(null), OFF)
  assert.deepEqual(choose({ errors: 'claude' }), { elsewhere: { errors: 'claude' }, note: null })
}))
await test('repair hunts are unchanged: they run every lens and do not read the owner file', () => withHome('not json', ({ choose }) => {
  for (const mode of ['propose', 'fix']) assert.deepEqual(choose(undefined, mode), OFF)
}))
await test('a malformed owner file is refused by name, never ignored', async () => {
  for (const text of ['', 'not json', 'null', '[]', '"x"', '{}', '{"lensProviders":null}', '{"lensProviders":[]}', '{"lensProviders":"claude"}',
    '{"lensProviders":{"security":"gemini"}}', '{"lensProviders":{"secrets":"claude"}}', '{"lensProviders":{"secu rity":"claude"}}',
    '{"lensProviders":{"__proto__":"claude"}}', '{"lensProviders":{"security":"claude"},"more":1}',
    '{"lensProviders":{"security":"claude","security":"codex"}}', '{"lensProviders":{},"lensProviders":{"security":"claude"}}',
    SECURITY + ' '.repeat(5000)]) {
    await withHome(text, ({ file, choose }) => assert.throws(() => choose(undefined), e => e.message.includes(file) && !e.message.includes('bughuntLensProviders'), text.slice(0, 80)))
  }
})
await test('an owner file that cannot be read is refused: a folder, a named pipe, a link to nothing', () => withHome(null, ({ file, choose }) => {
  const refused = what => { assert.throws(() => choose(undefined), e => e.message.includes(file), what); rmSync(file, { recursive: true }) }
  mkdirSync(file); refused('folder')
  assert.equal(spawnSync('mkfifo', [file]).status, 0); refused('pipe')
  symlinkSync(join(dirname(file), 'gone.json'), file); refused('dangling link')
}))

console.log('== lens default: the Codex CLI')
const cli = async (ownerText, autobuild, fn) => withHome(ownerText, ({ home, file }) => {
  const repo = temp('lens-default-repo-')
  const git = (...argv) => assert.equal(spawnSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@localhost', '-c', 'core.hooksPath=/dev/null', ...argv]).status, 0)
  try {
    git('init', '-q', '-b', 'main'); git('commit', '-q', '--allow-empty', '-m', 'base'); git('switch', '-qc', 'feat')
    writeFileSync(join(repo, 'a.mjs'), 'export const a = 1\n'); git('add', 'a.mjs'); git('commit', '-qm', 'feat')
    if (autobuild) writeFileSync(join(repo, 'autobuild.json'), JSON.stringify(autobuild))
    const run = () => spawnSync(process.execPath, [CLI, '--repo', repo, '--base', 'main', '--codex-bin', '/nonexistent'], { encoding: 'utf8', env: { ...process.env, HOME: home } })
    return fn({ run, file, repo, intakeRan: () => existsSync(join(repo, '.git', 'bughunt')) })
  } finally { rmSync(repo, { recursive: true, force: true }) }
})
await test('native-cli prints the source of the assignment before the hunt', () => cli(SECURITY, null, ({ run, file }) => {
  const r = run()
  assert.ok(r.stdout.startsWith(`note: security left to claude by ${file}`), r.stdout + r.stderr)
}))
await test('native-cli stops with exit 12 before intake on a malformed owner file', () => cli('{}', null, ({ run, file, intakeRan }) => {
  const r = run()
  assert.equal(r.status, 12, r.stdout + r.stderr)
  assert.ok(r.stderr.includes(file), r.stderr)
  assert.equal(intakeRan(), false)
}))
await test("a project's env.vars cannot point the hunt at another owner file", async () => {
  const other = temp('lens-default-other-')
  try {
    mkdirSync(dirname(join(other, OWNER_FILE)), { recursive: true }); writeFileSync(join(other, OWNER_FILE), SECURITY)
    await cli(null, { env: { vars: { HOME: other } } }, ({ run }) => {
      const r = run()
      assert.match(r.stdout, /^Native hunt: discover/m, r.stderr)
      assert.doesNotMatch(r.stdout + r.stderr, /left to claude/)
    })
  } finally { rmSync(other, { recursive: true, force: true }) }
})
await test('setting the owner file after a decline does not hand the declined lens over: the hunt still stops', () => cli(SECURITY, null, ({ run, repo, intakeRan }) => {
  writeFileSync(join(repo, '.git', 'native-hunt-refusal.json'), '{}')
  const r = run()
  assert.equal(r.status, 12)
  assert.match(r.stderr, /^HUNT_REFUSAL_STOP: /m)
  assert.equal(intakeRan(), false)
}))
