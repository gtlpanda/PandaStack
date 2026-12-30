// Bounded, link-free reads of the files a native hunt keeps in the Git directory. No scheduler or release API.
import { spawnSync } from 'node:child_process';
import { types } from 'node:util';
import { isAbsolute, join } from 'node:path';
import { gitEnv } from './git-env.mjs';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';

const DATA_LIMIT = 1048576;
const COMPONENT = /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/;
const invalid = () => Object.assign(new Error('Native hunt state is invalid; retained work requires inspection.'), { code: 'NATIVE_STATE_INVALID' });
function requireValue(ok) { if (!ok) throw invalid(); }
const string = (v, max = 4096) => typeof v === 'string' && v.length > 0 && Buffer.byteLength(v) <= max && !/[\x00-\x1f\x7f]/.test(v);
const integer = v => Number.isSafeInteger(v) && v >= 0;

// Accepts only inert, bounded JSON values: no accessor, proxy or cycle, checked by descriptor before anything reads them.
export function assertNativeData(value) {
  let nodes = 0;
  const seen = new Set();
  function walk(v, depth) {
    requireValue(++nodes <= 50000 && depth <= 30);
    if (v === null || typeof v === 'boolean') return;
    if (typeof v === 'string') { requireValue(Buffer.byteLength(v) <= DATA_LIMIT); return; }
    if (typeof v === 'number') { requireValue(Number.isSafeInteger(v)); return; }
    requireValue(typeof v === 'object' && !types.isProxy(v) && !seen.has(v));
    const array = Array.isArray(v);
    requireValue(Object.getPrototypeOf(v) === (array ? Array.prototype : Object.prototype));
    seen.add(v);
    const descriptors = Object.getOwnPropertyDescriptors(v);
    requireValue(Reflect.ownKeys(descriptors).every(k => typeof k === 'string'));
    if (array) requireValue(v.length <= 1000 && Object.keys(v).length === v.length);
    for (const [key, d] of Object.entries(descriptors)) {
      if (array && key === 'length') continue;
      requireValue('value' in d && d.enumerable && (!array || /^(0|[1-9][0-9]*)$/.test(key)));
      walk(d.value, depth + 1);
    }
    seen.delete(v);
  }
  walk(value, 0);
}
function relativePath(v) {
  requireValue(string(v) && !isAbsolute(v) && v.split('/').every(c => string(c, 256) && COMPONENT.test(c) && c !== '.' && c !== '..'));
  return v;
}
export function nativeCommonDirectory(repo) {
  const result = spawnSync('git', ['-C', repo, '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
    'rev-parse', '--path-format=absolute', '--git-common-dir'], { env: gitEnv(), encoding: 'utf8', timeout: 15000 });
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
