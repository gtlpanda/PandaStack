import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test as nodeTest } from 'node:test';
import { pathToFileURL } from 'node:url';
import { test as workflowTest } from '../scripts/workflow-harness.mjs';
import { emptyLedger, renderReport, saveRun, writeLedger } from '../core/skills/findings/findings.mjs';
import * as runner from '../graphs/hunt/skills/bughunt/native-runner.mjs';
import { nativeArtifactReference, publishNativeRefusal } from '../graphs/hunt/skills/bughunt/native-status.mjs';

const test = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url ? nodeTest : workflowTest;
const flag = 'PANDASTACK_CLEAN_HUNT_TREE';
const outcome = { kind: 'provider_refusal', retryable: false };
function snapshot(root) {
  return fs.readdirSync(root, { recursive: true }).sort().map(entry => {
    const path = join(root, entry), stat = fs.lstatSync(path);
    return [entry, stat.isDirectory() ? null : stat.isSymbolicLink() ? fs.readlinkSync(path) : fs.readFileSync(path)];
  });
}

function check(name, { prepare = () => {}, value = '1', expected = false, disabled = false, fault = false } = {}) {
  const root = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), 'gc-producer-'));
  const stateDir = join(root, 'bughunt', 'fixture');
  const owner = { lock: join(root, 'native-hunt.lock'), retained: false, refusalOutcome: null };
  const ledgerPath = join(stateDir, 'ledger.json'), reportPath = join(stateDir, 'report.md');
  const previousFlag = process.env[flag];
  try {
    const intake = { key: 'fixture', target: { kind: 'branch', label: 'fixture \uFFFD', base: 'main', head: 'a'.repeat(40) } };
    const ledger = saveRun(emptyLedger(intake.key), intake, { status: 'done', findings: [] }, '2026-01-01T00:00:00.000Z');
    const write = (published = ledger) => writeLedger(ledgerPath, Object.fromEntries(Object.entries(published).reverse()));
    for (const dir of [owner.lock, join(stateDir, 'native.lock'), join(stateDir, 'tree')]) {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(join(dir, 'marker'), dir);
    }
    write();
    const report = renderReport(ledger);
    fs.writeFileSync(reportPath, report);
    let stopChecks = 0, inspections = 0, injected = 0;
    const logs = [], options = { stateDir, stopped: () => false, log: message => logs.push(message) };
    const f = { options, owner, result: { code: 0, ledger }, report, ledgerPath, reportPath, write, intake,
      receipt: join(root, 'native-hunt-refusal.json') };
    prepare(f);
    const stopped = options.stopped;
    options.stopped = () => { stopChecks++; return stopped(); };
    if (value === null) delete process.env[flag];
    else process.env[flag] = value;
    const filesBefore = snapshot(root), resultBefore = structuredClone(f.result);
    const saved = {};
    let eligible;
    try {
      for (const method of ['existsSync', 'lstatSync', 'statSync', 'realpathSync', 'openSync', 'readFileSync']) {
        saved[method] = fs[method];
        fs[method] = (path, ...args) => {
          if (String(path).startsWith(root + '/')) inspections++;
          if (fault && method === 'readFileSync' && path === reportPath) {
            injected++;
            throw Object.assign(new Error('fixture read denied'), { code: 'EACCES' });
          }
          return saved[method](path, ...args);
        };
      }
      syncBuiltinESMExports();
      assert.doesNotThrow(() => {
        eligible = runner.considerNativeHuntCleanup?.(options, f.owner, f.result, f.report);
      }, name);
    } finally { Object.assign(fs, saved); syncBuiltinESMExports(); }
    assert.equal(eligible, expected, name);
    if (disabled) assert.deepEqual([stopChecks, inspections], [0, 0], name);
    if (fault) assert.equal(injected, 1, name);
    assert.deepEqual(f.result, resultBefore, name);
    assert.deepEqual(snapshot(root), filesBefore, name);
    assert.deepEqual(logs, [], name);
  } finally {
    if (previousFlag === undefined) delete process.env[flag];
    else process.env[flag] = previousFlag;
    fs.rmSync(root, { recursive: true });
  }
}

function replaceWithLink(path) {
  fs.renameSync(path, `${path}.saved`);
  fs.symlinkSync(`${path}.saved`, path);
}

await test('cleanup checks exact opt-in and binds eligibility to both completed publications', () => {
  check('complete fixture with exact opt-in', { expected: true });
  for (const value of [null, '', '0', 'true', '1 ']) check(`disabled ${JSON.stringify(value)}`, { value, disabled: true });
  for (const [name, prepare] of [
    ['nonzero code', f => { f.result.code = 12; }], ['missing code', f => { delete f.result.code; }],
    ['absent ledger', f => { delete f.result.ledger; }], ['non-done result', f => { f.result.ledger.status = 'escalate'; f.write(); }],
    ['empty runs', f => { f.result.ledger.runs = []; f.write(); }],
    ['incomplete latest', f => { f.result.ledger.runs[0].status = 'escalate'; f.write(); }],
    ['missing timestamp', f => { delete f.result.ledger.runs[0].at; f.write(); }],
    ['empty timestamp', f => { f.result.ledger.runs[0].at = ''; f.write(); }],
    ['missing head', f => { delete f.result.ledger.runs[0].head; delete f.result.ledger.target.head; f.write(); }],
    ['empty head', f => { f.result.ledger.runs[0].head = f.result.ledger.target.head = ''; f.write(); }],
    ['different head', f => { f.result.ledger.runs[0].head = 'b'.repeat(40); f.write(); }],
    ['older done run', f => { f.result.ledger.runs.push({ ...f.result.ledger.runs[0], status: 'escalate' }); f.write(); }],
    ['missing ledger', f => fs.unlinkSync(f.ledgerPath)], ['malformed ledger', f => fs.writeFileSync(f.ledgerPath, '{')],
    ['linked ledger', f => replaceWithLink(f.ledgerPath)],
    ['provisional ledger', f => f.write({ ...f.result.ledger, status: 'escalate' })],
    ['mismatched ledger', f => f.write({ ...f.result.ledger, reason: 'different result' })],
    ['different timestamp', f => f.write({ ...f.result.ledger, runs: [{ ...f.result.ledger.runs[0], at: '2026-01-02T00:00:00.000Z' }] })],
    ['missing report', f => fs.unlinkSync(f.reportPath)], ['linked report', f => replaceWithLink(f.reportPath)],
    ['missing expected report', f => { delete f.report; }], ['empty report', f => fs.writeFileSync(f.reportPath, '')],
    ['truncated report', f => fs.writeFileSync(f.reportPath, f.report.slice(0, -1))],
    ['different report bytes with the same decoded text', f => {
      const [before, after] = f.report.split('\uFFFD');
      fs.writeFileSync(f.reportPath, Buffer.concat([Buffer.from(before), Buffer.from([0xff]), Buffer.from(after)]));
    }],
  ]) check(name, { prepare });
});

await test('cleanup fails closed on stop, retention, refusal, and inspection errors', () => {
  for (const [name, prepare] of [
    ['stop requested', f => { f.options.stopped = () => true; }], ['owner absent', f => { delete f.owner; }],
    ['owner retained', f => { f.owner.retained = true; }], ['owner refusal', f => { f.owner.refusalOutcome = outcome; }],
    ['returned refusal', f => { f.result.outcome = outcome; }], ['invalid receipt', f => fs.writeFileSync(f.receipt, '{')],
    ['valid receipt', f => {
      const common = dirname(f.receipt), runDir = join(f.options.stateDir, 'native', 'saved-fixture');
      const leaf = { id: '001-impact-mapper', role: 'impact-mapper', label: 'impact-map' }, file = join(runDir, `${leaf.id}.jsonl`);
      fs.mkdirSync(runDir, { recursive: true });
      fs.writeFileSync(file, '{"type":"turn.failed","error":{"message":"Synthetic fixture"}}\n');
      publishNativeRefusal({ common, intake: f.intake, runDir, leaf,
        protocol: { ...nativeArtifactReference(common, file), event: 'turn.failed', line: 1 } });
    }],
    ['stop check throws', f => { f.options.stopped = () => { throw new Error('fixture stop failure'); }; }],
  ]) check(name, { prepare });
  check('report read denied', { fault: true });
});

await test('native runner checks regular ledger and calls cleanup inside the state lock', () => {
  const source = fs.readFileSync(new URL('../graphs/hunt/skills/bughunt/native-runner.mjs', import.meta.url), 'utf8');
  assert.ok(/import \{ readHunt \} from '\.\/land\.mjs'/.test(source), 'runner imports the shared completion reader');
  assert.ok(/if \(!lstatSync\(join\(stateDir, 'ledger\.json'\)\)\.isFile\(\)\) return false;\s+.*readHunt\(\{ stateDir, key: returnedLedger\.key, head: returnedLedger\.target\.head \}\)/.test(source),
    'regular ledger check precedes readHunt at the returned key and head');
  assert.match(source, /const published = readHunt\([^\n]+\);[^}]*return isCleanupPublication\(\{ \.\.\.published, returnedLedger, reportMatches \}\);/,
    'runner forwards the shared completion decision without overriding it');
  assert.ok(/try \{\s+writeFileSync\(join\(lock, 'owner\.json'\)[^\n]*\n\s+const publication = \{\};\s+const result = await runPreparedHunt\(options, publication\);\s+considerNativeHuntCleanup\(options, owner, result, publication\.report\);\s+return result;\s+\} catch \(error\)/.test(source),
    'synchronous cleanup check follows the prepared run and precedes the original return inside the state lock');
});
