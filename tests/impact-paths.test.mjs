import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test as nodeTest } from 'node:test';
import { pathToFileURL } from 'node:url';
import { test as workflowTest } from '../scripts/workflow-harness.mjs';
import { impactRecord } from '../core/skills/findings/impact-paths.mjs';
import { emptyLedger, ledgerProblems, readLedger, saveRun, writeLedger } from '../core/skills/findings/findings.mjs';

const test = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url ? nodeTest : workflowTest;
const H1 = 'a'.repeat(40);
const H2 = 'b'.repeat(40);
const tmp = () => mkdtempSync(join(tmpdir(), 'impact-paths-test-'));
const EMPTY = { head: H1, paths: [], symbols: [] };
const OLD = { head: H1, paths: ['old.js'], symbols: ['old'] };
const intake = (head, files) => ({ key: 'pr-7', target: { head, label: 'x' }, ...(files ? { files } : {}) });

console.log('== impact-paths: the record built from the impact map');
await test('impactRecord takes paths from changes, callers, protections, tests and contracts, and symbols from changes', () => {
  const cases = [
    [{ changes: [{ file: 'src/a.js', symbol: 'total', change: 'c', old_behavior: 'o' }] }, { head: H1, paths: ['src/a.js'], symbols: ['total'] }],
    [{ callers: [{ symbol: 's', at: 'src/b.js:12', still_matches: true, note: 'n' }], protections: [{ at: 'src/c.js:12-30', rule: 'r' }] }, { ...EMPTY, paths: ['src/b.js', 'src/c.js'] }],
    [{ callers: [{ symbol: 's', at: 'src/d.js:12 ' }] }, { ...EMPTY, paths: ['src/d.js'] }],
    [{ tests: ['tests/a.test.mjs'] }, { ...EMPTY, paths: ['tests/a.test.mjs'] }],
    [{ contracts: ['the shape in api/schema.json must match docs/API.md and config.yml', 'callers must not retry'] }, { ...EMPTY, paths: ['api/schema.json', 'config.yml', 'docs/API.md'] }],
  ];
  for (const [impact, want] of cases) assert.deepEqual(impactRecord(impact, H1), want, JSON.stringify(impact));
});
await test('impactRecord takes only the paths out of prose tests entries, as impact-mappers write them', () => {
  const cases = [
    ['tests/agent-config.test.mjs:73-101: new test that sync re-pins the catalog, keeps the bytes outside the pins, is idempotent, and that check detects a stale pin without writing.', ['tests/agent-config.test.mjs']],
    ['graphs/hunt/test-native/native-runner.test.mjs:56,80,209: hunt leaves and referee model expectations.', ['graphs/hunt/test-native/native-runner.test.mjs']],
    ['UNCOVERED: entrySha256 at spec/offering-capabilities.json:1431 is not maintained by sync. Only catalog.mjs:297 checks it, as ENTRY_SHA_MISMATCH.', ['catalog.mjs', 'spec/offering-capabilities.json']],
    ['acceptance/codex-parity/cp-02a-codex-exec.test.mjs: the amended ignore-user-config test, plus the existing drift test against autobuild codexArgs (lines 58-62).', ['acceptance/codex-parity/cp-02a-codex-exec.test.mjs']],
    ['Not covered: the guard scan misses some import forms. A comment containing `from \'../graphs/x\'` would be a false positive. A multi-line or odd-spaced form may be a false negative.', []],
    ['Not covered: the guard scan reads only core/**/*.{mjs,cjs,js}. It would miss imports built from a variable, a template with an interpolation, or non-JS files such as .json or .sh.', ['.json', '.sh']],
    ['graphs/hunt/test-native/referee-model.test.mjs:1-44: new test for the referee model on the projectless config, with overrides, and for resolveSettings advisorModel/source. It only uses central = readAgentConfig() (the same file cachedAgentConfig reads), so it cannot detect that an injected central is ignored.', ['advisorModel/source', 'graphs/hunt/test-native/referee-model.test.mjs']],
    ['Not covered: the single-definition test misses definitions written as object-literal methods or assignments such as `exports.readCodexResult =`.', ['exports.readCodexResult']],
  ];
  for (const [t, want] of cases) assert.deepEqual(impactRecord({ tests: [t] }, H1).paths, want, t);
});
await test('impactRecord takes every file out of caller and protection at values with line lists, several files and parentheticals', () => {
  const cases = [
    ['graphs/autobuild/tool/lib/loop.mjs:42,436,855,919', ['graphs/autobuild/tool/lib/loop.mjs']],
    ['graphs/autobuild/tool/lib/loop.mjs:721, 870', ['graphs/autobuild/tool/lib/loop.mjs']],
    ['graphs/hunt/skills/bughunt/native-runner.mjs:10,330; graphs/hunt/skills/bughunt/native-status.mjs:9,364', ['graphs/hunt/skills/bughunt/native-runner.mjs', 'graphs/hunt/skills/bughunt/native-status.mjs']],
    ['graphs/autobuild/tool/lib/config.mjs:356 (resolveManagedModels)', ['graphs/autobuild/tool/lib/config.mjs']],
    ['acceptance/phase1/p1-06.test.mjs:24-34; tests/run-followup.test.mjs:16-22', ['acceptance/phase1/p1-06.test.mjs', 'tests/run-followup.test.mjs']],
  ];
  for (const [at, want] of cases) {
    assert.deepEqual(impactRecord({ callers: [{ symbol: 's', at }] }, H1).paths, want, at);
    assert.deepEqual(impactRecord({ protections: [{ at, rule: 'r' }] }, H1).paths, want, at);
  }
});
await test('impactRecord keeps a changed file whole and also reads it as text, so a listed or line-suffixed value loses nothing', () => {
  const both = 'spec/contracts/codex-parity-cp-09.md; retro.md; acceptance/codex-parity/cp-09c-codex-dollars.test.mjs'
  const cases = [
    ['.gitignore', ['.gitignore']],
    ['Makefile', ['Makefile']],
    ['spec/offering-capabilities.json:1431', ['spec/offering-capabilities.json', 'spec/offering-capabilities.json:1431']],
    ['DECISIONS.md, retro.md', ['DECISIONS.md', 'DECISIONS.md, retro.md', 'retro.md']],
    [both, ['acceptance/codex-parity/cp-09c-codex-dollars.test.mjs', 'retro.md', 'spec/contracts/codex-parity-cp-09.md', both]],
  ];
  for (const [file, want] of cases) assert.deepEqual(impactRecord({ changes: [{ file, symbol: 's' }] }, H1).paths, want, file);
});
await test('impactRecord keeps route-style paths with brackets, parentheses and $, and drops a line:column suffix', () => {
  const cases = [
    ['app/[id]/page.tsx:12', ['app/[id]/page.tsx']],
    ['app/(shop)/page.tsx:3', ['app/(shop)/page.tsx']],
    ['src/routes/$id.tsx', ['src/routes/$id.tsx']],
    ['src/a.js:12:5', ['src/a.js']],
  ];
  const code = 'children[].path, runners[testKind].command, isolation().pidns and JSON.stringify(strictOutputSchema(request.schema';
  assert.deepEqual(impactRecord({ tests: [code] }, H1).paths, [], code);
  for (const [v, want] of cases) {
    assert.deepEqual(impactRecord({ callers: [{ symbol: 's', at: v }] }, H1).paths, want, v);
    assert.deepEqual(impactRecord({ changes: [{ file: v, symbol: 's' }] }, H1).paths, [...new Set([...want, v])].sort(), v);
  }
});
await test('impactRecord keeps a changed file whole whatever its characters: catch-all and matcher routes, escaped dots, spaces (hunt F1)', () => {
  for (const file of ['app/[[...slug]]/page.tsx', 'src/routes/blog/[slug=word]/+page.svelte', 'sitemap[.]xml.tsx']) {
    assert.deepEqual(impactRecord({ changes: [{ file, symbol: 'Page' }] }, H1), { head: H1, paths: [file], symbols: ['Page'] }, file);
  }
  assert.ok(impactRecord({ changes: [{ file: 'docs/My Notes.md', symbol: 's' }] }, H1).paths.includes('docs/My Notes.md'));
});
await test('impactRecord takes the changed files git listed verbatim, even when the map misspells or omits them', () => {
  const files = ['app/[[...slug]]/page.tsx', 'docs/My Notes.md', ' lead.js', 'bin/run', 'src/a.js']
  const rec = impactRecord({ changes: [{ file: 'app/[...slug]/page.tsx', symbol: 's' }] }, H1, files)
  for (const f of files) assert.ok(rec.paths.includes(f), f)
  assert.deepEqual(impactRecord({}, H1, ['', '/etc/passwd', '../x', 'a/../b', null, 5, {}, 'ok.js']).paths, ['ok.js'])
  assert.deepEqual(impactRecord({}, H1, 'src/a.js').paths, [])
  assert.equal(impactRecord(null, H1, ['src/a.js']), null, 'no map stays no record')
});
await test('impactRecord reads a quoted or bracketed path followed by a line suffix as the path it names (hunt F1)', () => {
  for (const at of ['`src/b.js`:12', "'src/b.js':12", '"src/b.js":12-30', '(`src/b.js`:12).', '[src/b.js:12:5],', '`src/b.js:12`.']) {
    assert.deepEqual(impactRecord({ callers: [{ symbol: 's', at }] }, H1).paths, ['src/b.js'], `caller at ${at}`);
    assert.deepEqual(impactRecord({ protections: [{ at, rule: 'r' }] }, H1).paths, ['src/b.js'], `protection at ${at}`);
  }
  assert.deepEqual(impactRecord({ tests: ['see "src/b.js":12 for the case'] }, H1).paths, ['src/b.js'])
});
await test('impactRecord errs toward inclusion: dotfiles, upper-case extensions and well-known extensionless files in free text', () => {
  const text = 'Builds from Dockerfile and docker/Dockerfile.dev, runs `Makefile`:3 and Procfile; see README.MD, .gitignore, .env.example, LICENSE, CODEOWNERS and bin/run. The other words stay out.'
  assert.deepEqual(impactRecord({ contracts: [text] }, H1).paths,
    ['.env.example', '.gitignore', 'CODEOWNERS', 'Dockerfile', 'LICENSE', 'Makefile', 'Procfile', 'README.MD', 'bin/run', 'docker/Dockerfile.dev'])
});
await test('impactRecord strips a leading ./ and rejects absolute, .. and empty paths', () => {
  const files = ['./src/e.js', '/etc/passwd', 'src/../x.js', '../x.js', '', '   '];
  const changes = files.map((file, i) => ({ file, symbol: `s${i}` }));
  assert.deepEqual(impactRecord({ changes }, H1).paths, ['src/e.js']);
});
await test('impactRecord de-duplicates and sorts paths and symbols', () => {
  const impact = {
    changes: [{ file: 'src/a.js', symbol: 'b' }, { file: 'src/a.js', symbol: 'a' }, { file: 'src/a.js', symbol: 'b' }],
    callers: [{ at: 'src/a.js:3' }], tests: ['src/a.js'],
  };
  assert.deepEqual(impactRecord(impact, H1), { head: H1, paths: ['src/a.js'], symbols: ['a', 'b'] });
});
await test('impactRecord trims symbols and skips empty ones and ones over 200 characters', () => {
  const symbols = ['  total  ', 'x'.repeat(200), 'y'.repeat(201), '', '   '];
  assert.deepEqual(impactRecord({ changes: symbols.map(symbol => ({ file: 'a.js', symbol })) }, H1).symbols, ['total', 'x'.repeat(200)]);
});
await test('impactRecord skips malformed entries and non-array fields without throwing', () => {
  const malformed = {
    changes: [null, 0, {}, [], { file: 5, symbol: {} }], callers: [null, 0, { at: 7 }, []],
    protections: [null, { at: [] }], contracts: [null, 0, {}, []], tests: [null, 0, {}, ['x']],
  };
  assert.deepEqual(impactRecord(malformed, H1), EMPTY);
  assert.deepEqual(impactRecord({ changes: 'x', callers: {}, tests: 7, contracts: null }, H1), EMPTY);
});
await test('impactRecord returns null for a missing or non-object map, and for a head that is not 40 lowercase hex', () => {
  for (const impact of [null, undefined, 0, 'map', [], [{}]]) assert.equal(impactRecord(impact, H1), null, JSON.stringify(impact));
  const heads = [undefined, null, 'abc', 'a'.repeat(39), 'a'.repeat(41), 'A'.repeat(40), 'g'.repeat(40), 123];
  for (const head of heads) assert.equal(impactRecord({ changes: [] }, head), null, JSON.stringify(head));
});

console.log('== impact-paths: the ledger stores and checks the record');
await test('saveRun: a finished run stores the derived record, and it round-trips through write and read', () => {
  const done = { status: 'done', findings: [], impact: { changes: [{ file: 'src/a.js', symbol: 'total' }] } };
  const l = saveRun(emptyLedger('pr-7'), intake(H1), done, 't');
  assert.deepEqual(l.impact, { head: H1, paths: ['src/a.js'], symbols: ['total'] });
  const path = join(tmp(), 'ledger.json');
  writeLedger(path, l);
  assert.deepEqual(readLedger(path, 'pr-7').impact, l.impact);
});
await test('saveRun: a finished run adds the intake\'s changed files to the record; an intake without files still saves', () => {
  const done = { status: 'done', findings: [], impact: { changes: [{ file: 'src/a.js', symbol: 'total' }] } };
  const files = [{ path: 'app/[[...slug]]/page.tsx', status: 'M' }, { path: 'docs/My Notes.md', status: 'A' }, null, { path: 7 }];
  assert.deepEqual(saveRun(emptyLedger('pr-7'), intake(H1, files), done, 't').impact.paths, ['app/[[...slug]]/page.tsx', 'docs/My Notes.md', 'src/a.js']);
  assert.deepEqual(saveRun(emptyLedger('pr-7'), intake(H1, 'x'), done, 't').impact.paths, ['src/a.js']);
});
await test('saveRun: a finished run with no map stores null over an older head\'s record', () => {
  const prior = { ...emptyLedger('pr-7'), impact: OLD };
  assert.equal(saveRun(prior, intake(H2), { status: 'done', findings: [], impact: null }, 't').impact, null);
  assert.equal(saveRun(prior, intake(H2), { status: 'done', findings: [] }, 't').impact, null);
});
await test('saveRun: a finished run whose head is not a full lowercase sha stores null, never throws (null forbids any carry-over: the safe direction)', () => {
  const done = { status: 'done', findings: [], impact: { changes: [{ file: 'src/a.js', symbol: 'total' }] } };
  for (const head of ['abc', 'a'.repeat(64), 'A'.repeat(40)]) assert.equal(saveRun({ ...emptyLedger('pr-7'), impact: OLD }, intake(head), done, 't').impact, null, head);
});
await test('saveRun: an unfinished run keeps the existing record, and leaves an absent key absent', () => {
  const stopped = { status: 'escalate', reason: 'r', findings: [], impact: { changes: [{ file: 'new.js', symbol: 'n' }] } };
  assert.deepEqual(saveRun({ ...emptyLedger('pr-7'), impact: OLD }, intake(H2), stopped, 't').impact, OLD);
  assert.equal('impact' in saveRun(emptyLedger('pr-7'), intake(H2), stopped, 't'), false);
});
await test('ledgerProblems accepts a missing, null or valid impact and flags a malformed one', () => {
  const L = saveRun(emptyLedger('pr-7'), intake(H1), { status: 'done', findings: [] }, 't');
  const { impact: _dropped, ...withoutImpact } = L;
  for (const ok of [{ ...L, impact: null }, { ...L, impact: OLD }, withoutImpact]) assert.deepEqual(ledgerProblems(ok), [], JSON.stringify(ok.impact));
  const bad = [
    [{ ...OLD, paths: [1] }, 'impact.paths'],
    [{ ...OLD, paths: 'src/a.js' }, 'impact.paths'],
    [{ ...OLD, symbols: [null] }, 'impact.symbols'],
    [{ ...OLD, head: 'abc' }, 'impact.head'],
    [{ ...OLD, head: 'A'.repeat(40) }, 'impact.head'],
    ['x', 'impact must be null or an object with head, paths and symbols'],
    [[], 'impact must be null or an object with head, paths and symbols'],
  ];
  for (const [impact, want] of bad) {
    const p = ledgerProblems({ ...L, impact });
    assert.ok(p.some(s => s.includes(want)), `${JSON.stringify(impact)} gave ${JSON.stringify(p)}`);
  }
});
await test('readLedger loads an old ledger without impact; writeLedger refuses a malformed impact', () => {
  const path = join(tmp(), 'ledger.json');
  writeFileSync(path, JSON.stringify({ version: 1, key: 'pr-7', findings: [], runs: [], coverage: [] }));
  assert.equal('impact' in readLedger(path, 'pr-7'), false);
  assert.throws(() => writeLedger(path, { ...emptyLedger('pr-7'), impact: { head: 'abc', paths: [], symbols: [] } }), /refusing to write an unsound ledger/);
});
