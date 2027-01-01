import { spawnSync } from 'node:child_process';
import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { run } from '../../../build/skills/build-app/driver/proc.mjs';
import { ledgerProblems } from '../../../../core/skills/findings/findings.mjs';
import { readNativeArtifact } from './native-status.mjs';

const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const canonical = path => typeof path === 'string' && isAbsolute(path) && resolve(path) === path && !/[\0\r\n]/.test(path);
const within = (path, root) => path === root || path.startsWith(root === '/' ? '/' : root + '/');
function requireProof(ok, reason) { if (!ok) throw new Error(reason); }
function records(text, delimiter) {
  if (!text) return [];
  requireProof(text.endsWith(delimiter), 'Incomplete proof output');
  return text.slice(0, -delimiter.length).split(delimiter);
}
const line = text => text.replace(/\n$/, '');
function probe(repo, args, absent, binary = false, input = undefined) {
  const env = { PATH: process.env.PATH, TMPDIR: '/tmp', LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1', GIT_ALLOW_PROTOCOL: '' };
  const result = spawnSync('git', ['-C', repo, '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args],
    { env, input, timeout: 15000, maxBuffer: 32 * 1024 * 1024 });
  if (!result.error && result.status === absent && !result.stdout?.length
    && (!result.stderr?.length || absent === 2 && String(result.stderr) === 'error: reference does not exist\n')) return null;
  requireProof(!result.error && result.status === 0 && !result.stderr.length, `Git proof failed for ${args[0]}`);
  return binary ? result.stdout : decoder.decode(result.stdout);
}

const BATCH_BYTES = 16 * 1024 * 1024;
// Compares every file with its committed bytes. One Git process answers for up to 16 MiB of files.
function sameContents(tree, files) {
  for (let start = 0, end; start < files.length; start = end) {
    let bytes = files[start].size;
    for (end = start + 1; end < files.length && bytes + files[end].size <= BATCH_BYTES; end++) bytes += files[end].size;
    const batch = files.slice(start, end);
    const output = probe(tree, ['cat-file', '--batch'], undefined, true, batch.map(({ blob }) => blob + '\n').join(''));
    let offset = 0;
    for (const { file, blob, size } of batch) {
      const current = readFileSync(file);
      if (current.length !== size) return false; // Otherwise one file could cover the next one's bytes.
      const committed = Buffer.concat([Buffer.from(`${blob} blob ${size}\n`), current, Buffer.from('\n')]);
      if (!output.subarray(offset, offset += committed.length).equals(committed)) return false;
    }
  }
  return true;
}

function mountPoints() {
  if (process.platform === 'linux') return records(readFileSync('/proc/self/mountinfo', 'utf8'), '\n').map(row => {
    const fields = row.split(' ');
    requireProof(/^\d+ \d+ \d+:\d+ /.test(row) && fields.indexOf('-') >= 6, 'Invalid mountinfo');
    requireProof(!/\\(?!040|011|012|134)/.test(fields[4]), 'Invalid mount escape');
    return fields[4].replace(/\\(040|011|012|134)/g, (_, octal) => String.fromCharCode(parseInt(octal, 8)));
  });
  requireProof(process.platform === 'darwin', 'Mount evidence unavailable');
  const result = run('/sbin/mount', [], { env: { LC_ALL: 'C' }, timeoutMs: 5000 });
  requireProof(result.ok && result.out === result.stdout, 'Mount listing unavailable');
  const data = '/System/Volumes/Data';
  const mounts = records(result.stdout, '\n').map(row => {
    const match = /^[^\n]+? on (\/[^\n]*) \([^()]+\)$/.exec(row);
    requireProof(match && row.split(' on ').length === 2 && !match[1].includes('\\'), 'Ambiguous mount listing');
    return match[1];
  });
  const firmlinks = records(readFileSync('/usr/share/firmlinks', 'utf8'), '\n');
  return mounts.flatMap(path => [path, ...firmlinks.flatMap(row => {
    const [alias, target] = row.split('\t'), source = join(data, target);
    return within(path, source) ? [alias + path.slice(source.length)] : [];
  })]);
}

export function inspectHuntTree(repo, key) {
  try {
    requireProof(typeof key === 'string' && /^[a-z0-9][a-z0-9._-]*$/.test(key) && canonical(repo), 'Invalid repository or hunt key');
    const mounts = mountPoints();
    // Linux can stack mounts at one path. Only the visible boundary matters here.
    requireProof(mounts.includes('/') && mounts.every(canonical)
      && (process.platform === 'linux' || new Set(mounts).size === mounts.length), 'Invalid mount paths');
    const mount = path => mounts.filter(root => within(path, root)).sort((a, b) => b.length - a.length)[0], repoMount = mount(repo);
    function directory(path) {
      if (path !== '/') directory(dirname(path));
      const stat = lstatSync(path);
      requireProof(stat.isDirectory(), 'Proof directory is not ordinary');
      return stat;
    }
    const device = directory(repo).dev;
    function entry(path, folder = false) {
      const stat = folder ? directory(path) : (directory(dirname(path)), lstatSync(path));
      requireProof(realpathSync(path) === path && stat.dev === device && mount(path) === repoMount && !mounts.includes(path)
        && (folder || stat.isFile() && stat.nlink === 1), 'Proof entry crosses a mount or has the wrong type');
      return stat;
    }
    const read = path => { entry(path); return readFileSync(path); };
    const text = path => decoder.decode(read(path));
    const git = (args, absent) => probe(repo, args, absent);
    const marker = join(repo, '.git');
    entry(marker, lstatSync(marker).isDirectory());
    requireProof(realpathSync(repo) === repo && line(git(['rev-parse', '--show-toplevel'])) === repo, 'Wrong repository root');
    const common = line(git(['rev-parse', '--path-format=absolute', '--git-common-dir']));
    requireProof(canonical(common), 'Invalid Git common directory');
    entry(common, true);
    const stateDir = join(common, 'bughunt', key), path = join(stateDir, 'tree');
    const intake = JSON.parse(text(join(stateDir, 'intake.json'))), head = intake?.target?.head;
    requireProof(intake?.version === 1 && intake.key === key && intake.repo === repo && intake.stateDir === stateDir
      && intake.tree === path && intake.target?.dirty === false && typeof head === 'string' && oid.test(head), 'Intake identity mismatch');
    entry(join(stateDir, 'ledger.json'));
    const ledger = JSON.parse(readNativeArtifact(common, `bughunt/${key}/ledger.json`, 8 << 20).toString('utf8'));
    requireProof(!ledgerProblems(ledger).length, 'Incomplete or mismatched publication');
    const lastRun = ledger.runs.at(-1);
    // Filling a lens runs intake again with the merge-base as the base, which rewrites these three fields. The head,
    // the merge-base and the rest of the target must still match.
    const target = value => ({ ...value, base: null, baseSha: null, baseFetched: null }), report = join(stateDir, 'report.md');
    // A hunt that stopped leaves the ledger's target at the hunt before it; its own run still names the commit it hunted.
    requireProof((lastRun?.status === 'done' ? isDeepStrictEqual(target(ledger.target), target(intake.target)) : lastRun?.status === 'escalate')
      && lastRun.head === head && ledger.key === key && ledger.status === lastRun.status
      && typeof lastRun.at === 'string' && lastRun.at && ledger.reason === lastRun.reason
      && (ledger.reason == null || typeof ledger.reason === 'string')
      // A hunt run from Claude Code prints its report and saves none.
      && (!lstatSync(report, { throwIfNoEntry: false }) || read(report).length), 'Incomplete or mismatched publication');

    const registered = records(git(['worktree', 'list', '--porcelain', '-z']), '\0\0');
    const paths = registered.map(record => {
      const match = /^worktree ([^\0]+)\0(?:bare|HEAD (?:[a-f0-9]{40}|[a-f0-9]{64})\0(?:detached|branch refs\/heads\/[^\s\0]+)(?:\0locked(?: [^\0]+)?)?(?:\0prunable(?: [^\0]+)?)?)$/.exec(record);
      requireProof(match && canonical(match[1]), 'Invalid checkout registration');
      return match[1];
    });
    requireProof(new Set(paths).size === paths.length && paths[0] !== path && registered.includes(`worktree ${path}\0HEAD ${head}\0detached`)
      && !paths.some((checkout, index) => checkout !== path && (within(checkout, path) || index > 0 && within(path, checkout))),
    'Checkout registration mismatch');
    const gitfile = join(path, '.git'), pointer = line(text(gitfile)), adminDir = pointer.slice(8);
    requireProof(pointer.startsWith('gitdir: ') && canonical(adminDir) && dirname(adminDir) === join(common, 'worktrees'), 'Invalid checkout gitfile');
    entry(adminDir, true);
    for (const name of readdirSync(adminDir)) {
      const file = join(adminDir, name);
      if (['refs', 'logs'].includes(name)) {
        entry(file, true);
        requireProof(isDeepStrictEqual(readdirSync(file), name === 'refs' ? [] : ['HEAD']), 'Unexpected checkout admin directory contents');
        if (name === 'logs') {
          // Only this log may hold a commit made here. Hunts just move between commits.
          entry(join(file, 'HEAD'));
          requireProof(records(text(join(file, 'HEAD')), '\n').every(row => /^[^\t]*(?:\t(?:checkout: .*)?)?$/.test(row)), 'Commits made in the checkout');
        }
      } else {
        requireProof(['HEAD', 'index', 'commondir', 'gitdir', 'ORIG_HEAD'].includes(name), 'Unexpected checkout admin entry');
        entry(file);
        if (name === 'ORIG_HEAD') {
          // Intake reuses detached trees without advancing ORIG_HEAD.
          const prior = line(text(file));
          requireProof(prior.length === head.length && oid.test(prior), 'Unexpected ORIG_HEAD');
        }
      }
    }
    requireProof(line(text(join(adminDir, 'gitdir'))) === gitfile && ['../..', common].includes(line(text(join(adminDir, 'commondir'))))
      && line(text(join(adminDir, 'HEAD'))) === head, 'Checkout admin identity mismatch');
    entry(join(adminDir, 'index'));
    const treeGit = args => probe(path, args);
    requireProof(treeGit(['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir', '--absolute-git-dir', 'HEAD'])
      === [path, common, adminDir, head, ''].join('\n'), 'Git checkout identity mismatch');

    const unsupported = /^(extensions\.(partialclone|worktreeconfig)|remote\..*\.(promisor|partialclonefilter)|core\.(sparsecheckout|splitindex)|index\.sparse)$/.source;
    requireProof(git(['config', '--name-only', '--get-regexp', unsupported], 1) === null
      && treeGit(['rev-parse', '--shared-index-path']) === ''
      && git(['rev-parse', '--is-shallow-repository']) === 'false\n', 'Unsupported Git configuration or history');
    for (const name of ['shallow', 'info/grafts', 'objects/info/alternates', 'objects/info/http-alternates']) {
      try { lstatSync(join(common, name)); throw new Error('Unsupported Git history metadata'); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    entry(join(common, 'objects', 'pack'), true);
    requireProof(!readdirSync(join(common, 'objects', 'pack')).some(name => name.endsWith('.promisor')), 'Partial Git history');
    // The commit must outlive the checkout: complete locally, and held by a branch, a tag or a remote-tracking ref. The hunt's own
    // branch does not count: landing its fixes deletes it.
    const history = records(git(['rev-list', '--objects', '--no-object-names', '--missing=print', head]), '\n');
    requireProof(history.includes(head) && history.every(id => oid.test(id) && id.length === head.length)
      && records(git(['for-each-ref', '--contains', head, '--format=%(refname)', 'refs/heads', 'refs/remotes', 'refs/tags']), '\n')
        .some(ref => ref !== `refs/heads/bughunt/${key}`),
    'Unverified local history');

    const tracked = new Map(), dirs = new Set();
    const expected = records(treeGit(['ls-tree', '-rlz', '--full-tree', head]), '\0').map(row => {
      const match = /^(100644|100755) blob ([0-9a-f]+) +(\d+)\t(.+)$/s.exec(row);
      requireProof(match && oid.test(match[2]), 'Unsupported tracked entry');
      const [, mode, blob, size, name] = match;
      requireProof(name.split('/').every(part => part && !['.', '..', '.git'].includes(part.toLowerCase())) && !tracked.has(name), 'Invalid tracked path');
      tracked.set(name, { mode, blob, size: Number(size) });
      for (let dir = dirname(name); dir !== '.'; dir = dirname(dir)) dirs.add(dir);
      return `H ${mode} ${blob} 0\t${name}`;
    });
    requireProof(isDeepStrictEqual(records(treeGit(['ls-files', '--sparse', '-vz', '--stage']), '\0'), expected), 'Index differs from HEAD');
    requireProof(treeGit(['diff-index', '--cached', '--ita-invisible-in-index', '--no-ext-diff',
      '--no-textconv', '--ignore-submodules=none', head, '--']) === '', 'Cached changes or intent to add');
    const files = [];
    function walk(dir, prefix = '') {
      for (const bytes of readdirSync(dir, { encoding: 'buffer' })) {
        const name = decoder.decode(bytes), file = join(dir, name), relative = prefix + name;
        if (relative === '.git') continue;
        if (dirs.delete(relative)) { entry(file, true); walk(file, relative + '/'); continue; }
        const trackedFile = tracked.get(relative);
        requireProof(trackedFile && Boolean(entry(file).mode & 0o100) === (trackedFile.mode === '100755'), 'Checkout contents differ from HEAD');
        files.push({ file, ...trackedFile });
        tracked.delete(relative);
      }
    }
    walk(path);
    requireProof(!tracked.size && !dirs.size, 'Missing checkout entries');
    requireProof(sameContents(path, files), 'Checkout contents differ from HEAD');
    return { status: 'CANDIDATE', path, adminDir, head, latestRun: { head, at: lastRun.at } };
  } catch (error) { return { status: 'KEEP', reason: error.message || 'Tree proof unavailable' }; }
}
