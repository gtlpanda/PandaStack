// Where the replay tests make their fixtures: a hunt runs this suite too, with its files limited, and there a fixed folder
// such as /var/tmp is read-only.
import { spawnSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// /dev/shm can be written both from the shell and in a limited run. It is also not one of the folders that Codex opens to a
// step (/tmp and TMPDIR). It is missing on macOS, and a container may not let programs start from it.
const PLACES = ['/dev/shm', '/var/tmp', tmpdir()]
function canStartPrograms(place) {
  let probe
  try {
    probe = mkdtempSync(join(place, 'hunt-replay-probe-'))
    writeFileSync(join(probe, 'program'), '#!/bin/sh\nexit 7\n', { mode: 0o700 })
    return spawnSync(join(probe, 'program')).status === 7
  } catch { return false } finally { if (probe) rmSync(probe, { recursive: true, force: true }) }
}
const place = PLACES.find(canStartPrograms)
// For a test that needs its fixture where Codex lets no step write.
export const ONLY_TMP = Boolean(place) && `${realpathSync(place)}/`.startsWith(`${realpathSync('/tmp')}/`) && 'this machine has no folder for the fixture outside /tmp'

export function replayFolder(name) {
  if (!place) throw new Error(`no folder for the replay fixtures: ${PLACES.join(', ')} cannot be used`)
  return realpathSync(mkdtempSync(join(place, `hunt-replay-${name}-`)))
}

// The environment of a replay whose fixture is `root`. A limited run finds every shared folder empty, /dev/shm too, but gets
// the home folder back, as for a user whose projects lie there. Without that the packages of the hunted repo are missing.
export const replayEnv = root => ({ ...process.env, HOME: root, REPLAY_FAKE_DIR: root, PANDASTACK_HUNT_REPLAY_STATE: join(root, 'state') })
