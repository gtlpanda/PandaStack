// The names of the failed tests in the output of a suite, for the person who has to judge it. It knows the lines that node,
// jest, vitest, pytest, unittest, Go and this repo's own tests print. A name decides nothing: a test can print such a line too.
const RED_LINES = [
  /^\s*✖ (.+) \([\d.]+ms\)$/, // node, which always gives the time: "✖ 3 problems" is from a linter
  /^\s*not ok \d+(?: -)? (?!-$|.*(?<!\\)# (?:TODO|SKIP)\b)(.+)$/i, // TAP, where the dash can be missing and a \# is part of the name
  /^\s*--- FAIL: (\S+)/, // Go, one test
  /^FAILED (\S+::[^[]+?(?:\[.*?(?:\]\S*|$))?)(?: - .*)?$/, // pytest
  /^ERROR (\S+\.py(?:::[^[]+?(?:\[.*?(?:\]\S*|$))?)?)(?: - .*)?$/, // pytest: a test whose fixture failed, or a file it could not collect
  /^(?:FAIL|ERROR): ([\w.]+ \(\w+(?:\.[\w<>]+)+\)(?: [[(].*)?|(?:setUp|tearDown)Module \([\w.]+\))$/, // unittest, also a class or file that could not be set up
  /^Doctest: (\S+)$/, // unittest, the line below the name of a doctest
  /^\s*FAIL\s+(\S.*?)(?: \([\d.]+ m?s\))?$/, // jest, vitest, a Go package, this repo
]
const NAME_LENGTH = 120, LINE_LENGTH = 1000
const ANSI = /\x1b\[[0-9;]*m/g, CONTROL = /[\x00-\x1f\x7f-\x9f\u2028\u2029]+/g

export function redTests(output) {
  if (typeof output !== 'string') return []
  const names = new Set()
  for (const raw of output.split('\n')) {
    const line = raw.slice(0, LINE_LENGTH).replace(ANSI, '').replace(CONTROL, ' ').trimEnd()
    const name = RED_LINES.map(pattern => pattern.exec(line)?.[1]).find(Boolean)
    if (name) names.add(name.trim().slice(0, NAME_LENGTH))
  }
  return [...names]
}

// "a", "b" and 3 more. One line whatever the names hold.
export function listed(names, most = 10) {
  const shown = names.slice(0, most).map(name => JSON.stringify(name)).join(', ')
  return names.length > most ? `${shown} and ${names.length - most} more` : shown
}
