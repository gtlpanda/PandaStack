// repo-path.mjs - the one rule for a repo path that a person configures or approves (merge-policy entries,
// autobuild frozen paths, hash pins, plan protected changes), and the one fold for matching changed paths.
// A path is kept byte for byte or refused, never trimmed or rewritten, so what a person reads is what applies.

// The Unicode rule. A configured path must be NFC and must not contain: controls (C0, DEL, C1), format
// characters (bidi overrides and isolates, zero-width, BOM), default-ignorable code points (U+034F, soft
// hyphen, fillers: invisible however they are categorized), lone surrogates, private-use and unassigned
// code points, line and paragraph separators, any whitespace but U+0020, or the glob and escape
// characters * ? [ ] \ that git pathspecs would interpret. A changed path from git is never refused: it is
// compared under foldPath below.
const UNSAFE = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}*?[\]\\]|[^\S ]/u

// null for a valid path, else why it is refused. A directory may end in ONE '/' (dir: true); a file may not.
// Also refused: a leading '/' or ':' (pathspec magic), a leading or trailing space, and an empty, '.' or
// '..' segment.
export function pathProblem(p, { dir = true } = {}) {
  if (typeof p !== 'string' || p === '') return 'must be a non-empty string'
  if (UNSAFE.test(p)) return 'contains a control, invisible, glob or escape character'
  if (p.normalize('NFC') !== p) return 'must be in Unicode NFC form'
  if (/^[/:]/.test(p)) return "must not start with '/' or ':'"
  if (p !== p.trim()) return 'must not start or end with a space'
  const body = dir && p.endsWith('/') ? p.slice(0, -1) : p
  if (body.split('/').some(s => s === '' || s === '.' || s === '..')) return "must not have an empty, '.' or '..' segment"
  return null
}

// NFC, then upper, then lower, repeated until nothing changes: every case-insensitive, normalization-
// insensitive spelling of a name meets ('ς' and 'σ', 'ſ' and 's', 'ẞ', 'ß' and 'ss', 'é' and 'e'+U+0301).
// One round is not enough ('ẞ' -> 'ß' -> 'ss'); two reach a fixed point for every code point, so four is a
// safe bound. It may join names a filesystem keeps apart, which only adds protection. Permission (a plan
// covering a protected file) compares exactly.
export function foldPath(p) {
  let x = p.normalize('NFC')
  for (let round = 0; round < 4; round++) {
    const next = x.toUpperCase().toLowerCase().normalize('NFC')
    if (next === x) return x
    x = next
  }
  return x
}
