// What this machine can run, for acceptance tests. Each condition is false where the test runs, or the
// reason it cannot (node:test prints it as the skip message). Every one comes from the product's own
// capability check, so a test skips exactly where the product refuses or takes another path.
// Hunt reproduction isolation is graphs/hunt/tests/isolation.mjs (NO_ISOLATION), imported directly.
import { existsSync, realpathSync } from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = process.env.PANDASTACK_CANDIDATE_ROOT || fileURLToPath(new URL('../', import.meta.url))

// macOS keeps the temp dir under a symlink (/var -> /private/var). The code under test refuses
// symlinked parents or resolves them, by design, so fixtures are made at the real path. Where the
// temp dir is not a symlink (Linux /tmp) this is os.tmpdir() unchanged.
export const tmpdir = () => realpathSync(os.tmpdir())

// The run store, decision queue and audit journal (DECISIONS.md D22): the workflow suite's condition.
export { NO_LINUX_STORES } from '../scripts/workflow-harness.mjs'

// verify's owned capture (capture-owner.sh, process ownership proved from /proc) exists only where
// retention.mjs says so; elsewhere a step runs directly and an inherited capture scope is refused.
const { OWNED_CAPTURE } = await import(pathToFileURL(join(ROOT, 'core/skills/verify/retention.mjs')).href)
export const NO_OWNED_CAPTURE = OWNED_CAPTURE ? false : "verify's owned capture (capture-owner.sh) exists only on Linux (retention.mjs OWNED_CAPTURE)"

// Tests that account for owned processes through /proc/<pid>/stat themselves, or drive the no-Node
// retention.sh path, which reads /proc and has no JavaScript switch (DECISIONS.md: stays Linux-only).
export const NO_PROC = existsSync('/proc/self/stat') ? false : 'needs Linux /proc to account for owned processes'
