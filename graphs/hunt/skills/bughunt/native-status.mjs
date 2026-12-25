// Host-owned refusal evidence and provisional presentation. No scheduler or release API.
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { types } from 'node:util';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { nativeTargetPrIdentity, validRepositoryId } from "./refusal-scope.mjs";
import { mkdirSync, rmdirSync, readdirSync, constants, openSync, closeSync, readSync, fstatSync, lstatSync, realpathSync,
  writeFileSync, renameSync, linkSync, unlinkSync, chmodSync } from 'node:fs';
import { LENSES, MOVES, emptyLedger, ledgerProblems } from '../../../../core/skills/findings/findings.mjs';
import { readCodexResult } from '../../../autobuild/tool/lib/codex.mjs';

const RECEIPT = 'native-hunt-refusal.json';
const RECEIPT_LIMIT = 65536, STATUS_LIMIT = 1048576;
const ROLES = ['impact-mapper', 'hunter', 'skeptic', 'advisor', 'reproducer', 'repairer', 'fix-verifier'];
const STATES = ['completed', 'pending', 'active', 'failed', 'blocked'];
const HASH = /^[a-f0-9]{64}$/;
const OID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const hash = v => typeof v === 'string' && HASH.test(v);
const oid = v => typeof v === 'string' && OID.test(v);
const COMPONENT = /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/;
export const refusalMessage = 'Provider declined this work; automatic retry is blocked.';
const invalid = () => Object.assign(new Error('Native refusal state is invalid; retained work requires inspection.'), { code: 'REFUSAL_STATE_INVALID' });
function requireValue(ok) { if (!ok) throw invalid(); }
const string = (v, max = 4096) => typeof v === 'string' && v.length > 0 && Buffer.byteLength(v) <= max && !/[\x00-\x1f\x7f]/.test(v);
const integer = v => Number.isSafeInteger(v) && v >= 0;
export const nativeArtifactHash = bytes => createHash('sha256').update(bytes).digest('hex');

// Reject hooks before inspecting values; pure rendering also accepts only inert JSON.
export function assertNativeData(value) { validateData(value, true); }
// Inspect all descriptors before projection. Capacity applies to the persisted
// artifact, not to unrelated intake fields or an as-yet unpublished refresh.
function validateData(value, bounded) {
  let nodes = 0;
  const seen = new Set();
  function walk(v, depth) {
    requireValue((!bounded || ++nodes <= 50000) && depth <= 30);
    if (v === null || typeof v === 'boolean') return;
    if (typeof v === 'string') { requireValue(!bounded || Buffer.byteLength(v) <= STATUS_LIMIT); return; }
    if (typeof v === 'number') { requireValue(!bounded || Number.isSafeInteger(v)); return; }
    requireValue(typeof v === 'object' && !types.isProxy(v) && !seen.has(v));
    const array = Array.isArray(v);
    requireValue(Object.getPrototypeOf(v) === (array ? Array.prototype : Object.prototype));
    seen.add(v);
    const descriptors = Object.getOwnPropertyDescriptors(v);
    requireValue(Reflect.ownKeys(descriptors).every(k => typeof k === 'string'));
    if (array) requireValue((!bounded || v.length <= 1000) && Object.keys(v).length === v.length);
    for (const [key, d] of Object.entries(descriptors)) {
      if (array && key === 'length') continue;
      requireValue('value' in d && d.enumerable && (!array || /^(0|[1-9][0-9]*)$/.test(key)));
      walk(d.value, depth + 1);
    }
    seen.delete(v);
  }
  walk(value, 0);
}
function exact(v, keys) {
  requireValue(v !== null && typeof v === 'object' && !Array.isArray(v));
  requireValue(Object.keys(v).sort().join('\0') === [...keys].sort().join('\0'));
}
function relativePath(v) {
  requireValue(string(v) && !isAbsolute(v) && v.split('/').every(c => string(c, 256) && COMPONENT.test(c) && c !== '.' && c !== '..'));
  return v;
}
export function nativeCommonDirectory(repo) {
  const result = spawnSync('git', ['-C', repo, '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
    'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8', timeout: 15000 });
  if (result.error || result.status !== 0) throw invalid();
  return realpathSync(result.stdout.trim());
}
// Static component checks; this is not hostile same-user race containment.
export function nativeArtifactPath(common, path) {
  relativePath(path);
  let current = common;
  const parts = path.split('/');
  for (let i = 0; i < parts.length; i++) {
    current = join(current, parts[i]);
    let st;
    try { st = lstatSync(current); } catch (e) { if (e.code === 'ENOENT') continue; throw invalid(); }
    requireValue(!st.isSymbolicLink() && (i === parts.length - 1 || st.isDirectory()));
  }
  return current;
}
export function nativeRelativePath(common, file) {
  requireValue(isAbsolute(file) && resolve(file) === file);
  const path = relative(common, file);
  requireValue(nativeArtifactPath(common, path) === file);
  return path;
}
export function readNativeArtifact(common, path, limit, { absent = false } = {}) {
  const file = nativeArtifactPath(common, path);
  let fd;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const st = fstatSync(fd);
    requireValue(st.isFile() && integer(st.size) && st.size <= limit);
    const bytes = Buffer.alloc(st.size + 1);
    let used = 0, n;
    while (used < bytes.length && (n = readSync(fd, bytes, used, bytes.length - used, null))) used += n;
    requireValue(used === st.size);
    return bytes.subarray(0, used);
  } catch (e) { if (absent && e.code === 'ENOENT') return null; throw invalid(); }
  finally { if (fd !== undefined) closeSync(fd); }
}
export function nativeArtifactReference(common, file) {
  const path = nativeRelativePath(common, file);
  let fd;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const st = fstatSync(fd);
    requireValue(st.isFile() && integer(st.size));
    const hash = createHash('sha256'), block = Buffer.alloc(65536);
    let bytes = 0, n;
    while ((n = readSync(fd, block, 0, block.length, null))) { bytes += n; hash.update(block.subarray(0, n)); }
    requireValue(bytes === st.size && integer(bytes));
    return { path, sha256: hash.digest('hex'), bytes };
  } finally { if (fd !== undefined) closeSync(fd); }
}
function parse(bytes) { try { const v = JSON.parse(bytes.toString('utf8')); assertNativeData(v); return v; } catch { throw invalid(); } }
function ref(v) { exact(v, ['path', 'sha256', 'bytes']); relativePath(v.path); requireValue(hash(v.sha256) && integer(v.bytes)); }
function leafIdentity(v, runner = false) {
  requireValue(string(v.id, 256) && string(v.label, 256) && [...ROLES, ...(runner ? ['runner'] : [])].includes(v.role));
  requireValue(new RegExp(`^[0-9]{3,}-${v.role === 'runner' ? 'evidence' : v.role}$`).test(v.id));
}
function runDirectory(v) {
  relativePath(v);
  const parts = v.split('/');
  requireValue(parts.length === 4 && parts[0] === 'bughunt' && parts[2] === 'native');
}
function validateRefusal(r, common) {
  assertNativeData(r);
  exact(r, ['version', 'kind', 'retryable', 'repository', 'run', 'target', 'leaf', 'protocol', 'observedAt', 'statusPath']);
  requireValue(r.version === 1 && r.kind === 'provider_refusal' && r.retryable === false && r.repository === common && string(common) && isAbsolute(common));
  exact(r.run, ['id', 'directory']); runDirectory(r.run.directory);
  requireValue(r.run.id === basename(r.run.directory) && r.statusPath === `${r.run.directory}/status.json`);
  requireValue(r.target != null);
  const hasUrl = Object.hasOwn(r.target, 'url');
  const hasId = Object.hasOwn(r.target, 'repositoryId');
  exact(r.target, ['kind', 'label', 'base', 'head', ...(hasUrl ? ['url'] : []), ...(hasId ? ['repositoryId'] : [])]);
  if (hasId) requireValue(hasUrl && validRepositoryId(r.target.repositoryId));
  if (hasUrl) requireValue(string(r.target.url) && nativeTargetPrIdentity(r.target, true) !== null);
  requireValue(['branch', 'pr', 'range', 'detached'].includes(r.target.kind) && string(r.target.label) && string(r.target.base) && oid(r.target.head));
  exact(r.leaf, ['id', 'role', 'label']); leafIdentity(r.leaf);
  exact(r.protocol, ['path', 'sha256', 'bytes', 'event', 'line']);
  ref({ path: r.protocol.path, sha256: r.protocol.sha256, bytes: r.protocol.bytes });
  requireValue(r.protocol.path === `${r.run.directory}/${r.leaf.id}.jsonl` && ['error', 'turn.failed'].includes(r.protocol.event) && integer(r.protocol.line) && r.protocol.line > 0);
  requireValue(typeof r.observedAt === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(r.observedAt) && Number.isFinite(Date.parse(r.observedAt)) && new Date(r.observedAt).toISOString() === r.observedAt);
  requireValue(Buffer.byteLength(JSON.stringify(r)) <= RECEIPT_LIMIT);
  return r;
}
function receiptBytes(common) { return readNativeArtifact(common, RECEIPT, RECEIPT_LIMIT, { absent: true }); }
export function readRefusalAtCommon(common) {
  const bytes = receiptBytes(common);
  return bytes === null ? null : validateRefusal(parse(bytes), common);
}
export function readNativeHuntRefusal(repo) { return readRefusalAtCommon(nativeCommonDirectory(repo)); }
export function nativeRefusalOutcome(r) {
  return { kind: 'provider_refusal', retryable: false, refusalFile: join(r.repository, RECEIPT),
    statusFile: join(r.repository, r.statusPath), reportFile: join(r.repository, r.run.directory, 'partial-report.md') };
}
export function assertNativeHuntAdmission(repo) {
  const r = readNativeHuntRefusal(repo);
  if (r) {
    const outcome = nativeRefusalOutcome(r);
    let reportState = 'unavailable';
    try { reportState = readPartialStatusAtCommon(r.repository).report.state; }
    catch { /* Optional presentation corruption never replaces the known refusal. */ }
    throw Object.assign(new Error(`${refusalMessage} Nonretryable; status=${outcome.statusFile}; report=${outcome.reportFile}. Partial report: ${reportState}; inspect saved status. A separately reviewed future resolution is required.`),
      { code: 'NATIVE_HUNT_REFUSED', outcome });
  }
}
function atomicWrite(common, path, bytes, exclusive = false) {
  const file = nativeArtifactPath(common, path);
  const temp = join(dirname(file), `.native-status-${randomUUID()}.tmp`);
  let created = false;
  try {
    writeFileSync(temp, bytes, { flag: 'wx', mode: 0o600 }); created = true;
    chmodSync(temp, 0o600);
    if (exclusive) linkSync(temp, file); else renameSync(temp, file);
  } finally { if (created) { try { unlinkSync(temp); } catch (e) { /* The publication outcome is independent of temp cleanup. */ } } }
}
function receiptTarget(target, identity = false) {
  const { kind, label, base, head, url, pr } = target;
  const saved = { kind, label, base, head };
  // Always validate the mandatory identity before considering optional URL evidence.
  const numbered = Object.hasOwn(target, 'pr') ? { ...saved, pr } : saved;
  const number = nativeTargetPrIdentity(numbered, true);
  if (identity && number && string(url)) {
    try { nativeTargetPrIdentity(target, true); saved.url = url; }
    catch (error) { if (error.code !== 'REFUSAL_STATE_INVALID') throw error; }
  }
  if (saved.url && validRepositoryId(target.repositoryId)) saved.repositoryId = target.repositoryId;
  return saved;
}
function makeRefusal({ common, intake, runDir, leaf, protocol }, identity = false) {
  const directory = nativeRelativePath(common, runDir);
  const r = { version: 1, kind: 'provider_refusal', retryable: false, repository: common,
    run: { id: basename(runDir), directory },
    target: receiptTarget(intake.target, identity),
    leaf, protocol, observedAt: new Date().toISOString(), statusPath: `${directory}/status.json` };
  return validateRefusal(r, common);
}
export function publishNativeRefusal(options) {
  const r = makeRefusal(options), common = r.repository;
  const prior = readRefusalAtCommon(common);
  if (prior) return prior;
  const bytes = JSON.stringify(r) + '\n';
  requireValue(Buffer.byteLength(bytes) <= RECEIPT_LIMIT);
  try { atomicWrite(common, RECEIPT, bytes, true); }
  catch (e) { if (e.code !== 'EEXIST') throw e; return readRefusalAtCommon(common); }
  const { url, repositoryId } = receiptTarget(options.intake.target, true);
  if (url) {
    const digest = nativeArtifactHash(bytes);
    try { atomicWrite(common, companion(digest), JSON.stringify({ version: 1, digest, url, repositoryId }), true); }
    catch { /* The primary remains authoritative without optional identity. */ }
  }
  return r;
}
const companion = digest => 'native-pr-v1-' + digest + '.json';
function enrichPrimary(common, digest, receipt) {
  if (receipt.target.kind !== 'pr' || receipt.target.url) return receipt;
  try {
    const identity = parse(readNativeArtifact(common, companion(digest), RECEIPT_LIMIT));
    const { version, digest: bound, ...fields } = identity;
    requireValue(version === 1 && bound === digest && string(fields.url));
    exact(fields, Object.hasOwn(fields, 'repositoryId') ? ['url', 'repositoryId'] : ['url']);
    return validateRefusal({ ...receipt, target: { ...receipt.target, ...fields } }, common);
  } catch { return receipt; }
}
// The original singleton remains primary. Additional receipts are opt-in
// and never replace it. Keep the exact bytes for partial-status binding.
const extraName = digest => `native-hunt-refusal-${digest}.json`;
function checkRun(common, refusal, paths, identities) {
  const directory = refusal.run.directory;
  requireValue(!paths.has(directory));
  paths.add(directory);
  const path = nativeArtifactPath(common, directory);
  let stat;
  try { stat = lstatSync(path, { bigint: true }); }
  catch (error) {
    if (error.code === 'ENOENT') return; // Historical evidence may be missing.
    throw invalid();
  }
  const identity = `${stat.dev}:${stat.ino}`;
  requireValue(stat.isDirectory() && !identities.has(identity));
  identities.add(identity);
}

// Keep each diagnostic attached to its own file. Admission still requires
// a complete, valid inventory. An unrelated error cannot hide known reports.
function inventory(common, candidate = null, inspect = false) {
  const paths = new Set(), identities = new Set(), entries = [];
  try {
    requireValue(string(common) && isAbsolute(common) && realpathSync(common) === common);
    const names = readdirSync(common).filter(name => /^native-hunt-refusal-/i.test(name)).sort();

    for (const name of [RECEIPT, ...names]) {
      const primary = name === RECEIPT;
      let state = 'malformed';
      try {
        const path = nativeArtifactPath(common, name);
        try { if (lstatSync(path).size > RECEIPT_LIMIT) state = 'oversized'; }
        catch (error) { if (primary && !names.length && error.code === 'ENOENT') continue; throw error; }
        const bytes = primary ? receiptBytes(common) : readNativeArtifact(common, name, RECEIPT_LIMIT);
        if (primary && bytes === null && !names.length) continue;
        requireValue(bytes !== null);
        const digest = nativeArtifactHash(bytes);
        requireValue(primary || name === extraName(digest));
        const raw = validateRefusal(parse(bytes), common);
        const refusal = primary ? enrichPrimary(common, digest, raw) : raw;
        checkRun(common, refusal, paths, identities);
        state = refusal.target.kind === 'pr' && !refusal.target.url ? 'legacy' : 'valid';
        entries.push({ digest, refusal, bytes, state });
      } catch {
        const digest = /^native-hunt-refusal-([a-f0-9]{64})\.json$/.exec(name)?.[1] ?? null;
        entries.push({ name, digest, state, code: 'REFUSAL_STATE_INVALID' });
      }
    }
    if (!inspect) requireValue(entries.every(row => row.refusal) && names.length <= 256);
    if (candidate) {
      requireValue(entries.length && names.length < 256);
      checkRun(common, candidate, paths, identities);
    }
    return entries;
  } catch { throw invalid(); }
}
export function inspectRefusalInventoryAtCommon(common) {
  return inventory(common, null, true).map(({ bytes, ...row }) => row);
}
export function readRefusalInventoryAtCommon(common) {
  return inventory(common).map(({ digest, refusal }) => ({ digest, refusal }));
}
export function publishAdditionalNativeRefusal(options) {
  validateData(options, false);
  exact(options, ['common', 'intake', 'runDir', 'leaf', 'protocol']);
  const { common, intake } = options;
  requireValue(intake?.target && string(common) && isAbsolute(common) && realpathSync(common) === common);
  const refusal = makeRefusal(options, true);

  const bytes = JSON.stringify(refusal) + '\n';
  requireValue(Buffer.byteLength(bytes) <= RECEIPT_LIMIT);
  const digest = nativeArtifactHash(bytes);
  return reserve(common, () => {
    inventory(common, refusal);
    atomicWrite(common, extraName(digest), bytes, true);
    return { digest, refusal };
  });
}
function validStart(value) {
  return string(value) && /^[A-Z][a-z]{2} [A-Z][a-z]{2} +\d{1,2} \d\d:\d\d:\d\d \d{4}$/.test(value) && Number.isFinite(Date.parse(value + ' UTC'));
}
function started(pid) {
  const result = spawnSync('ps', ['-p', String(pid), '-o', 'lstart='], { encoding: 'utf8', env: { PATH: '/bin:/usr/bin', LC_ALL: 'C', TZ: 'UTC' } });
  requireValue(result.status === 0 && validStart(result.stdout.trim()));
  return result.stdout.trim();
}
function reclaim(common, slot) {
  const names = readdirSync(slot), token = names[0];
  if (!names.length) return;
  requireValue(names.length === 1 && /^[a-f0-9-]{36}$/.test(token));
  const owner = parse(readNativeArtifact(common, 'native-receipt.lock/' + token, 512));
  exact(owner, ['pid', 'start']);
  requireValue(integer(owner.pid) && owner.pid > 0 && owner.pid <= 2147483647 && validStart(owner.start));
  let gone = false;
  try { process.kill(owner.pid, 0); } catch (error) { requireValue(error.code === 'ESRCH'); gone = true; }
  requireValue(gone || Date.parse(owner.start + ' UTC') !== Date.parse(started(owner.pid) + ' UTC'));
  // A stale observer can remove only this owner's unique token.
  unlinkSync(join(slot, token));
}
function reserve(common, publish) {
  const slot = nativeArtifactPath(common, 'native-receipt.lock'), token = randomUUID();
  const temp = join(common, '.reservation-' + token);
  mkdirSync(temp, { mode: 0o700 });
  let held = false;
  try {
    try {
      writeFileSync(join(temp, token), JSON.stringify({ pid: process.pid, start: started(process.pid) }), { flag: 'wx', mode: 0o600 });
      try { renameSync(temp, slot); }
      catch (error) {
        requireValue(['ENOTEMPTY', 'EEXIST'].includes(error.code));
        reclaim(common, slot);
        renameSync(temp, slot);
      }
      held = true;
    } catch { throw invalid(); }
    return publish();
  } finally {
    if (held) {
      try { renameSync(slot, temp); held = false; } catch { /* release by token */ }
    }
    const dir = held ? slot : temp;
    try { unlinkSync(join(dir, token)); } catch {}
    try { rmdirSync(dir); } catch {}
  }
}
function additional(common, digest) {
  requireValue(hash(digest));
  const entry = inventory(common, null, true).slice(1).find(row => row.refusal && row.digest === digest);
  requireValue(entry);
  return entry;
}
export function readAdditionalPartialStatusAtCommon(common, digest) {
  const { refusal, bytes } = additional(common, digest);
  try {
    const input = parse(readNativeArtifact(common, refusal.statusPath, STATUS_LIMIT));
    exact(input, ['version', 'refusalSha256', 'leaves', 'result', 'coverage', 'provisionalFindings']);
    const status = validateStatus({ ...makeStatus(refusal, digest, input.leaves, input.result), ...input }, refusal, bytes);
    const text = 'Last recorded snapshot\n\n' + renderNativeHuntPartialStatus(status);
    delete status.report;
    return { refusal, status, report: { state: 'last_recorded', text } };
  } catch {
    return { refusal, status: null, report: { state: 'pending', text: null } };
  }
}
export function publishAdditionalNativePartialStatus(options) {
  validateData(options, false);
  requireValue(options && Object.keys(options).every(key => ['common', 'digest', 'leaves', 'resultFile', 'result'].includes(key)));
  const { common, digest, leaves, resultFile = null, result = null } = options;
  const { refusal, bytes } = additional(common, digest);
  const status = makeStatus(refusal, digest, leaves, resultFile ? nativeArtifactReference(common, resultFile) : null, result);
  validateStatus(status, refusal, bytes);
  const { version, refusalSha256, coverage, provisionalFindings } = status;
  writeStatus(common, refusal.statusPath, { version, refusalSha256, leaves, result: status.result, coverage, provisionalFindings });
  delete status.report;
  return status;
}
function writeStatus(common, path, value) {
  const data = JSON.stringify(value) + '\n';
  requireValue(Buffer.byteLength(data) <= STATUS_LIMIT);
  atomicWrite(common, path, data);
}
function canonical(v) {
  if (Array.isArray(v)) return v.map(canonical);
  if (v && typeof v === 'object') return Object.fromEntries(Object.keys(v).sort().map(k => [k, canonical(v[k])]));
  return v;
}
function semanticHash(status) { const { report, ...semantic } = status; return nativeArtifactHash(JSON.stringify(canonical(semantic))); }
export function nativeLeafCounts(leaves) {
  const counts = Object.fromEntries(STATES.map(s => [s, 0]));
  for (const row of leaves) { requireValue(STATES.includes(row.state)); counts[row.state]++; }
  return counts;
}
export function assertNativeInventoryCapacity(leaves, directory) {
  assertNativeData(leaves); runDirectory(directory);
  const reserved = leaves.map(row => {
    leafIdentity(row, true);
    const protocol = { path: `${directory}/${row.id}.jsonl`, sha256: '0'.repeat(64), bytes: Number.MAX_SAFE_INTEGER };
    const output = row.role === 'runner' ? null : { ...protocol, path: `${directory}/${row.id.split('-')[0]}.result.json` };
    return { ...row, protocol, output };
  });
  requireValue(Buffer.byteLength(JSON.stringify(reserved)) <= STATUS_LIMIT - RECEIPT_LIMIT);
}
function validateStatus(s, r = null, bytes = null) {
  assertNativeData(s);
  exact(s, ['version', 'refusalSha256', 'run', 'state', 'retryable', 'leaves', 'counts', 'unplannedWork', 'result', 'coverage', 'provisionalFindings', 'report']);
  requireValue(s.version === 1 && s.state === 'blocked' && s.retryable === false && s.unplannedWork === 'unknown' && hash(s.refusalSha256));
  exact(s.run, ['id', 'head']); requireValue(string(s.run.id, 256) && COMPONENT.test(s.run.id) && oid(s.run.head));
  requireValue(Array.isArray(s.leaves) && s.leaves.length <= 1000);
  const ids = new Set();
  for (const row of s.leaves) {
    exact(row, ['id', 'role', 'label', 'state', 'protocol', 'output']); leafIdentity(row, true);
    requireValue(!ids.has(row.id) && STATES.includes(row.state)); ids.add(row.id);
    for (const key of ['protocol', 'output']) if (row[key] !== null) ref(row[key]);
    if (row.state === 'completed') requireValue(row.protocol !== null && (row.role === 'runner' || row.output !== null));
    if (row.state === 'blocked') requireValue(row.role !== 'runner' && row.protocol !== null);
    if (r) {
      if (row.protocol) requireValue(row.protocol.path === `${r.run.directory}/${row.id}.jsonl`);
      if (row.output) requireValue(row.output.path === `${r.run.directory}/${row.id.split('-')[0]}.result.json`);
    }
  }
  exact(s.counts, STATES);
  const counts = nativeLeafCounts(s.leaves);
  requireValue(STATES.every(k => integer(s.counts[k]) && s.counts[k] === counts[k]) && counts.blocked > 0);
  if (s.result !== null) { ref(s.result); if (r) requireValue(s.result.path === `${r.run.directory}/result.json`); }
  requireValue(Array.isArray(s.coverage) && Array.isArray(s.provisionalFindings));
  for (const c of s.coverage) {
    exact(c, ['lens', 'status', 'areas']);
    requireValue(LENSES.includes(c.lens) && ['covered', 'partial', 'not_covered'].includes(c.status) && (c.areas === null || integer(c.areas)));
  }
  for (const f of s.provisionalFindings) {
    exact(f, ['findingId', 'verificationStatus', 'fixStatus']);
    requireValue(typeof f.findingId === 'string' && /^F[1-9][0-9]*$/.test(f.findingId) && string(f.findingId, 256));
    requireValue(Object.hasOwn(MOVES.verification_status, f.verificationStatus));
    requireValue(Object.hasOwn(MOVES.fix_status, f.fixStatus));
  }
  exact(s.report, ['state', 'path', 'sha256', 'bytes', 'semanticSha256']); relativePath(s.report.path);
  requireValue(['pending', 'current', 'unavailable'].includes(s.report.state));
  if (s.report.state === 'current') requireValue(hash(s.report.sha256) && hash(s.report.semanticSha256) && integer(s.report.bytes) && s.report.bytes <= STATUS_LIMIT);
  else requireValue(s.report.sha256 === null && s.report.bytes === null && s.report.semanticSha256 === null);
  if (r) {
    requireValue(s.refusalSha256 === nativeArtifactHash(bytes) && s.run.id === r.run.id && s.run.head === r.target.head);
    requireValue(s.report.path === `${r.run.directory}/partial-report.md`);
    const blocked = s.leaves.find(l => l.id === r.leaf.id);
    requireValue(blocked?.state === 'blocked' && blocked.role === r.leaf.role && blocked.label === r.leaf.label && blocked.protocol?.path === r.protocol.path && blocked.protocol.sha256 === r.protocol.sha256 && blocked.protocol.bytes === r.protocol.bytes);
  }
  requireValue(Buffer.byteLength(JSON.stringify(s)) <= STATUS_LIMIT);
  return s;
}
const display = text => String(text).replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]).replace(/[\\`*_{}\[\]()#+.!|~-]/g, '\\$&');
export function renderNativeHuntPartialStatus(status) {
  validateStatus(status);
  const lines = ['# Provisional native hunt — incomplete', '', `${refusalMessage} provider_refusal; retryable: false.`,
    'A separately reviewed future resolution is required. Separately selected ordinary builds and static review remain independent work.',
    'Artifact hashes describe publication-time evidence; source streams are not revalidated by this view. Missing or changed source evidence never releases the stop.',
    'These source-only indexes are provisional, not reproduced vulnerabilities, verified fixes or complete review evidence.',
    'Completed means a schema-valid model response (or returned host command); active means terminal result unknown. Unplanned future work: unknown.', '',
    `Run: ${display(status.run.id)}; head: ${status.run.head}`, '', ...STATES.map(k => `- ${k}: ${status.counts[k]}`), '', '## Admitted and pending work'];
  for (const l of status.leaves) lines.push(`- ${display(l.id)} / ${display(l.role)} / ${display(l.label)}: ${l.state}${l.state === 'active' ? ' (unknown terminal)' : ''}`);
  lines.push('', '## Provisional coverage');
  for (const c of status.coverage) lines.push(`- ${c.lens}: ${c.status}; areas: ${c.areas ?? 'unknown'}`);
  if (!status.coverage.length) lines.push('Coverage unavailable; no complete future schedule is claimed.');
  lines.push('', '## Provisional finding indexes');
  for (const f of status.provisionalFindings) lines.push(`- ${f.findingId}: ${f.verificationStatus}; fix: ${f.fixStatus}`);
  if (!status.provisionalFindings.length) lines.push('No finding indexes available; this is not a clean-hunt claim.');
  return lines.join('\n') + '\n';
}
const publicationMarker = directory => `${directory}/status-publication-pending`;
function publicationHeld(common, directory) {
  // A retained owner lock also covers failure to write the publication marker.
  // While a live owner drains work, conservatively withhold a current-prose claim.
  for (const path of [publicationMarker(directory), 'native-hunt.lock']) {
    try { lstatSync(nativeArtifactPath(common, path)); return true; }
    catch (error) { if (error.code !== 'ENOENT') return true; }
  }
  return false;
}
function pendingReport(directory) {
  return { state: 'pending', path: `${directory}/partial-report.md`, sha256: null, bytes: null, semanticSha256: null };
}
function makeStatus(refusal, refusalSha256, leaves, resultReference, result) {
  return { version: 1, refusalSha256, run: { id: refusal.run.id, head: refusal.target.head }, state: 'blocked', retryable: false,
    leaves, counts: nativeLeafCounts(leaves), unplannedWork: 'unknown', result: resultReference,
    coverage: (result?.coverage || []).map(c => ({ lens: c.lens, status: c.status, areas: c.areas ?? null })),
    provisionalFindings: (result?.findings || []).map(f => ({ findingId: f.finding_id, verificationStatus: f.verification_status, fixStatus: f.fix_status })),
    report: pendingReport(refusal.run.directory) };
}
export function publishNativePartialStatus(refusal, leaves, resultFile = null, result = null) {
  const common = refusal.repository, bytes = receiptBytes(common);
  requireValue(bytes !== null);
  const saved = validateRefusal(parse(bytes), common);
  requireValue(JSON.stringify(saved) === JSON.stringify(refusal));
  return publishPartial(refusal, bytes, leaves, resultFile, result);
}
function publishPartial(refusal, bytes, leaves, resultFile, result) {
  const common = refusal.repository;
  // Mark publication before any fallible projection or pending-status replacement.
  // A failed update leaves this private marker, so old self-consistent prose is stale.
  const marker = publicationMarker(refusal.run.directory);
  const notice = 'Native partial status publication is pending.\n';
  try { atomicWrite(common, marker, notice); }
  catch (error) {
    // Even when atomic replacement failed, an exclusive marker can retire
    // old prose without replacing an existing marker or touching evidence.
    try { writeFileSync(nativeArtifactPath(common, marker), notice, { flag: 'wx', mode: 0o600 }); }
    catch (second) { if (second.code !== 'EEXIST') throw second; }
    throw error;
  }
  // Invalidate old prose before computing or validating the next projection.
  // If capacity/index admission fails, the prior snapshot remains explicitly pending.
  const priorBytes = readNativeArtifact(common, refusal.statusPath, STATUS_LIMIT, { absent: true });
  if (priorBytes !== null) {
    const prior = validateStatus(parse(priorBytes), refusal, bytes);
    prior.report = pendingReport(refusal.run.directory);
    writeStatus(common, refusal.statusPath, prior);
  }
  const status = makeStatus(refusal, nativeArtifactHash(bytes), leaves,
    resultFile ? nativeArtifactReference(common, resultFile) : null, result);
  validateStatus(status, refusal, bytes);
  writeStatus(common, refusal.statusPath, status);
  try {
    const prose = renderNativeHuntPartialStatus(status);
    requireValue(Buffer.byteLength(prose) <= STATUS_LIMIT);
    atomicWrite(common, status.report.path, prose);
    status.report = { state: 'current', path: status.report.path, sha256: nativeArtifactHash(prose), bytes: Buffer.byteLength(prose), semanticSha256: semanticHash(status) };
    validateStatus(status, refusal, bytes);
    writeStatus(common, refusal.statusPath, status);
    unlinkSync(nativeArtifactPath(common, marker));
  } catch { status.report = pendingReport(refusal.run.directory); /* Disk retains the pending descriptor. */ }
  return status;
}
export function readPartialStatusAtCommon(common) {
  return readPartial(common, receiptBytes(common));
}
function readPartial(common, bytes) {
  if (bytes === null) return { refusal: null, status: null, report: { state: 'absent', text: null } };
  const refusal = validateRefusal(parse(bytes), common);
  const data = readNativeArtifact(common, refusal.statusPath, STATUS_LIMIT, { absent: true });
  if (data === null) return { refusal, status: null, report: { state: 'pending', text: null } };
  const status = validateStatus(parse(data), refusal, bytes);
  let state = status.report.state, text = null;
  if (state === 'current' && publicationHeld(common, refusal.run.directory)) state = 'unavailable';
  if (state === 'current') {
    try {
      const prose = readNativeArtifact(common, status.report.path, STATUS_LIMIT);
      if (prose.length !== status.report.bytes || nativeArtifactHash(prose) !== status.report.sha256 || semanticHash(status) !== status.report.semanticSha256 || prose.toString('utf8') !== renderNativeHuntPartialStatus(status)) state = 'stale';
      else text = prose.toString('utf8');
    } catch { state = 'unavailable'; }
  }
  return { refusal, status, report: { state, text } };
}
export function readNativeHuntPartialStatus(repo) { return readPartialStatusAtCommon(nativeCommonDirectory(repo)); }

// Only the runner's live branded repository owner may call this composition.
export function prepareRefusalAdoption({ repo, common, intakeFile, runDir, leaf, expected }) {
  try {
    assertNativeData({ repo, intakeFile, runDir, leaf, expected });
    exact(leaf, ['id', 'role', 'label']); leafIdentity(leaf);
    exact(expected, ['intakeSha256', 'protocolSha256', 'resultSha256']);
    requireValue(Object.values(expected).every(hash));
    const directory = nativeRelativePath(common, runDir); runDirectory(directory);
    const stateDir = dirname(dirname(runDir));
    requireValue(intakeFile === join(stateDir, 'intake.json') && realpathSync(repo) === repo);
    const intakeBytes = readNativeArtifact(common, nativeRelativePath(common, intakeFile), 8 * 1024 * 1024);
    const resultFile = join(runDir, 'result.json');
    const resultBytes = readNativeArtifact(common, nativeRelativePath(common, resultFile), 16 * 1024 * 1024);
    requireValue(nativeArtifactHash(intakeBytes) === expected.intakeSha256 && nativeArtifactHash(resultBytes) === expected.resultSha256);
    const intake = JSON.parse(intakeBytes), result = JSON.parse(resultBytes);
    requireValue(intake.version === 1 && intake.repo === repo && intake.stateDir === stateDir && intake.tree === join(stateDir, 'tree') && intake.key === basename(stateDir));
    requireValue(realpathSync(stateDir) === stateDir && realpathSync(intake.tree) === intake.tree && realpathSync(runDir) === runDir);
    requireValue(result && result.status === 'escalate' && result.head === intake.target.head && ['discover', 'propose', 'fix'].includes(result.mode));
    for (const field of ['findings', 'added', 'merged', 'dropped', 'coverage', 'history']) requireValue(Array.isArray(result[field]));
    requireValue(ledgerProblems({ ...emptyLedger(intake.key), findings: result.findings, coverage: result.coverage }).length === 0);
    requireValue(typeof result.reason === 'string' && result.reason.length > 0 && 'routing' in result && 'impact' in result);
    const file = join(runDir, `${leaf.id}.jsonl`), reference = nativeArtifactReference(common, file);
    requireValue(reference.sha256 === expected.protocolSha256);
    const parsed = readCodexResult(file);
    requireValue(parsed?.providerRefusal?.kind === 'provider_refusal' && parsed.is_error === true);
    const protocol = { ...reference, event: parsed.providerRefusal.event, line: parsed.providerRefusal.line };
    // Validate every publication index before creating the immutable receipt.
    const candidate = { version: 1, kind: 'provider_refusal', retryable: false, repository: common,
      run: { id: basename(runDir), directory }, target: receiptTarget(intake.target),
      leaf, protocol, observedAt: new Date().toISOString(), statusPath: `${directory}/status.json` };
    validateRefusal(candidate, common);
    const leaves = [{ ...leaf, state: 'blocked', protocol: reference, output: null }];
    const trial = makeStatus(candidate, '0'.repeat(64), leaves, nativeArtifactReference(common, resultFile), result);
    validateStatus(trial);
    return { intake, protocol, leaves, resultFile, result, candidate };
  } catch { throw Object.assign(new Error('Saved refusal evidence does not match the reviewed binding.'), { code: 'REFUSAL_ADOPTION_INVALID' }); }
}
