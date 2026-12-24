// git-env.mjs - the environment for git calls that name their repo with -C. git's per-repo variables
// (`git rev-parse --local-env-vars`) and the discovery ones are dropped: a hook's GIT_DIR or
// GIT_COMMON_DIR would otherwise aim `git -C repo` at another repository.
import { buildEnv } from '../../../build/skills/build-app/driver/proc.mjs'

export const GIT_VARS = ['GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_CONFIG', 'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_COUNT', 'GIT_OBJECT_DIRECTORY',
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_IMPLICIT_WORK_TREE', 'GIT_GRAFT_FILE', 'GIT_INDEX_FILE', 'GIT_NO_REPLACE_OBJECTS', 'GIT_REPLACE_REF_BASE',
  'GIT_PREFIX', 'GIT_SHALLOW_FILE', 'GIT_COMMON_DIR', 'GIT_CEILING_DIRECTORIES', 'GIT_DISCOVERY_ACROSS_FILESYSTEM']

export function gitEnv() {
  const env = buildEnv()
  for (const k of GIT_VARS) delete env[k]
  return env
}
