// Import this wherever a test starts a native audit: this machine's record of native runs (native-runs.mjs) then lies in the tests' sandbox, never in the real home. Not a test file.
import { join } from 'node:path'
import { sandbox } from './audit-fixtures.mjs'

export const STATE_HOME = process.env.XDG_STATE_HOME = join(sandbox, 'state')
