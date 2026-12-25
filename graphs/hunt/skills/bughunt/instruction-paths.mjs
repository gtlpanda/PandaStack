// instruction-paths.mjs - the one definition of an agent instruction (merge-policy P5d). Agent instructions decide
// what agents do, so the merge policy reviews them like code: never docs-only, and a hunt never carries past them.
// The review gate still uses isDocPath alone (its frozen tests pin instruction files as docs); reviewStatus takes
// isPlainDoc through its isDoc option when a caller wants this stricter reading.
//
// An instruction is a documentation file (isDocPath) that an agent runtime reads as instructions, derived from what
// install.sh installs: its DIR_TARGETS skills/, agents/ and commands/ under every source root (core, kit, graphs/<g>),
// and its FILE_TARGETS CLAUDE.md and loop.md; plus SKILL.md and AGENTS.md, which Claude Code and Codex read wherever
// they sit. In any repo the policy runs in, so by directory or file name at any depth, in any case. workflows/, bin/
// and settings.json are installed too, but they are code already (not isDocPath).
import { isDocPath } from './review-status.mjs'

const INSTRUCTION_DIRS = ['skills', 'agents', 'commands']
const INSTRUCTION_FILES = ['skill.md', 'claude.md', 'agents.md', 'loop.md']

export function isInstructionPath(path) {
  if (typeof path !== 'string' || path === '' || !isDocPath(path)) return false
  const parts = path.split('/')
  const name = parts.pop().toLowerCase()
  return INSTRUCTION_FILES.includes(name) || parts.some(dir => INSTRUCTION_DIRS.includes(dir.toLowerCase()))
}

// Documentation that is not an instruction: what a bug hunt has nothing to review in.
export const isPlainDoc = path => typeof path === 'string' && path !== '' && isDocPath(path) && !isInstructionPath(path)
