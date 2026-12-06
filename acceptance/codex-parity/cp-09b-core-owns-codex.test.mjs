// CP-09b acceptance (spec/contracts/codex-parity-cp-09.md): core owns the Codex result reader and the
// model map, and core/ does not import from graphs/ except the exceptions named below.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = process.env.PANDASTACK_CANDIDATE_ROOT || fileURLToPath(new URL('../../', import.meta.url))
const SELF = fileURLToPath(import.meta.url)
const load = path => import(pathToFileURL(resolve(ROOT, path)))

// Imports from core/ into graphs/ that remain, each with the reason. This list may only shrink.
// doctor.mjs reads autobuild's whole config resolver and Codex install finder; moving those is G8.
const ALLOWED = [
  "core/skills/run-records/doctor.mjs -> ../../../graphs/autobuild/tool/lib/codex-installs.mjs",
  "core/skills/run-records/doctor.mjs -> ../../../graphs/autobuild/tool/lib/config.mjs",
]

// Every module specifier in a source file: static `from '...'`, side-effect `import '...'`, dynamic
// `import('...')` or `import(`...`)` (with or without options), `require('...')`, and
// `new URL('...', import.meta.url)`, the form used to load or resolve a sibling file by path.
export function specifiers(source) {
  const found = []
  for (const pattern of [/\bfrom\s*['"`]([^'"`]+)['"`]/g, /\bimport\s*\(\s*['"`]([^'"`]+)['"`]/g, /\brequire\s*\(\s*['"`]([^'"`]+)['"`]/g,
    /^\s*import\s*['"]([^'"]+)['"]/gm, /\bnew\s+URL\s*\(\s*['"`]([^'"`]+)['"`]\s*,\s*import\.meta\.url/g]) {
    for (const match of source.matchAll(pattern)) found.push(match[1])
  }
  return found
}

function coreImportsOfGraphs() {
  const found = []
  const walk = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules') continue
      const path = join(dir, entry.name)
      if (entry.isDirectory()) { walk(path); continue }
      if (!/\.(mjs|cjs|js)$/.test(entry.name)) continue
      for (const spec of specifiers(readFileSync(path, 'utf8'))) {
        if (!spec.startsWith('.')) continue
        const target = relative(ROOT, resolve(dir, spec))
        if (target.split('/')[0] === 'graphs') found.push(`${relative(ROOT, path)} -> ${spec}`)
      }
    }
  }
  walk(join(ROOT, 'core'))
  return [...new Set(found)].sort()
}

test('core/ imports nothing from graphs/ beyond the named exceptions', () => {
  assert.deepEqual(coreImportsOfGraphs(), ALLOWED)
})

test('the import scan sees every import form, and only relative paths that leave core for graphs', () => {
  assert.deepEqual(specifiers(`import { a } from '../x.mjs'\nexport { b } from "./y.mjs"\nconst c = await import('../../z.mjs')\nconst d = require('./w.cjs')\nimport './side.mjs'`),
    ['../x.mjs', './y.mjs', '../../z.mjs', './w.cjs', './side.mjs'])
  assert.deepEqual(specifiers("await import(`../t.mjs`)\nawait import('../o.mjs', { with: { type: 'json' } })\nconst u = new URL('../../graphs/u.mjs', import.meta.url)"),
    ['../t.mjs', '../o.mjs', '../../graphs/u.mjs'])
  assert.deepEqual(specifiers("const s = 'from the start'; // import nothing"), [])
})

test('core owns the Codex result reader and the model map; autobuild re-exports the same functions', async () => {
  const result = await load('core/skills/native-runtime/codex-result.mjs')
  const models = await load('core/skills/native-runtime/codex-models.mjs')
  assert.equal((await load('graphs/autobuild/tool/lib/codex.mjs')).readCodexResult, result.readCodexResult)
  assert.equal((await load('graphs/autobuild/tool/lib/config.mjs')).codexModel, models.codexModel)
  // Unchanged behaviour: the role equivalents, pass-through and refusal of an unmapped Claude id.
  assert.deepEqual(['opus', 'fable', 'claude-sonnet-4-5', 'haiku', 'gpt-x'].map(models.codexModel), ['gpt-6-astra', 'gpt-6-astra', 'gpt-6.1-sol', 'gpt-6-luna', 'gpt-x'])
  assert.throws(() => models.codexModel('claude-unknown'), /No Codex equivalent/)
})

test('the core definitions are the only ones', () => {
  // A function declaration (async or not, exported or not) or a binding; a re-export or import is not one.
  const defines = /\bfunction\s*\*?\s*(readCodexResult|codexModel)\s*\(|\b(?:const|let|var)\s+(readCodexResult|codexModel)\s*=/g
  const found = []
  const walk = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (['node_modules', '.git'].includes(entry.name)) continue
      const path = join(dir, entry.name)
      if (path === SELF) continue // this test's own sample strings
      if (entry.isDirectory()) walk(path)
      else if (/\.(mjs|cjs|js)$/.test(entry.name)) for (const match of readFileSync(path, 'utf8').matchAll(defines)) found.push(`${relative(ROOT, path)}:${match[1] ?? match[2]}`)
    }
  }
  for (const top of ['core', 'graphs', 'scripts', 'acceptance', 'tests', 'kit']) walk(join(ROOT, top))
  assert.deepEqual(found.sort(), ['core/skills/native-runtime/codex-models.mjs:codexModel', 'core/skills/native-runtime/codex-result.mjs:readCodexResult'])
  defines.lastIndex = 0
  assert.ok(['export async function codexModel(m) {}', 'const readCodexResult = f => f'].every(sample => { defines.lastIndex = 0; return defines.test(sample) }))
  defines.lastIndex = 0
  assert.ok(!defines.test("export { codexModel } from './x.mjs'"))
})
