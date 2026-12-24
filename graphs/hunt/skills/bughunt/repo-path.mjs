// repo-path.mjs - the one rule for a repo path that a person configures or approves (merge-policy entries,
// autobuild frozen paths, hash pins, plan protected changes), and the one fold for matching changed paths.
// A path is kept byte for byte or refused, never trimmed or rewritten, so what a person reads is what applies.

// Refused anywhere: controls (C0, DEL, C1), format characters (bidi overrides and isolates, zero-width,
// BOM), lone surrogates, private-use and unassigned code points, line and paragraph separators, any
// whitespace but U+0020, and the glob and escape characters * ? [ ] \ that git pathspecs would interpret.
const UNSAFE = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}*?[\]\\]|[^\S ]/u

// null for a valid path, else why it is refused. A directory may end in ONE '/' (dir: true); a file may not.
// Also refused: a leading '/' or ':' (pathspec magic), a leading or trailing space, and an empty, '.' or
// '..' segment.
export function pathProblem(p, { dir = true } = {}) {
  if (typeof p !== 'string' || p === '') return 'must be a non-empty string'
  if (UNSAFE.test(p)) return 'contains a control, invisible, glob or escape character'
  if (/^[/:]/.test(p)) return "must not start with '/' or ':'"
  if (p !== p.trim()) return 'must not start or end with a space'
  const body = dir && p.endsWith('/') ? p.slice(0, -1) : p
  if (body.split('/').some(s => s === '' || s === '.' || s === '..')) return "must not have an empty, '.' or '..' segment"
  return null
}

// NFC, then upper, then lower: every case-insensitive, normalization-insensitive spelling of a name meets
// ('ς' and 'σ', 'ſ' and 's', 'ß' and 'ss', 'é' and 'e'+U+0301). It may join names a filesystem keeps
// apart, which only adds protection. Permission (a plan covering a protected file) compares exactly.
export const foldPath = p => p.normalize('NFC').toUpperCase().toLowerCase().normalize('NFC')
