// The spellings in which a text can hold the same words, so that a check for private text reads them all.

const CONTROL = { n: '\n', r: '\r', t: '\t', f: '\f', v: '\v', e: '\u001b', '\\': '\\' }
// \n, \\, \x2f, \x{2f}, \u002f, \u{2f}, \U0000002f, \057 and %2F as the characters they stand for. What stands for none stays.
const ESCAPE = /\\(?:x([\da-fA-F]{2})|u([\da-fA-F]{4})|[ux]\{0*([\da-fA-F]{1,5}|10[\da-fA-F]{4})\}|U00(0[\da-fA-F]{5}|10[\da-fA-F]{4})|([0-3][0-7]{2})|([\\nrtfve]))/g
const decoded = text => text.replace(ESCAPE, (_, x, u, braced, long, octal, sign) => (sign ? CONTROL[sign] : String.fromCodePoint(octal ? parseInt(octal, 8) : parseInt(x ?? u ?? braced ?? long, 16))))
  .replace(/(?:%[\da-f]{2})+/gi, run => { try { return decodeURIComponent(run) } catch { return run } })
// The \ before a sign, as in a regex literal. The / that ends the literal goes too, with its flags or `.test` apart.
const unescaped = text => text.replace(/(\\\/\S*?)(?<!\\)\/(?=[dgimsuvy]*(?:$|[^\p{L}\p{N}/]))/gmu, '$1 ').replace(/\\([^\p{L}\p{N}\s])/gu, '$1')
// Also a colour code that lost its first character, as in a saved report.
const COLOUR = /\u001b\[[\d;]*[A-Za-z]|\[(?:\d[\d;]*)?[mK]/g
// `-C/srv/x` and `-Cname` are an option and its value.
const optionApart = text => text.replace(/(?<![^\s'"`[(,=])-[A-Za-z](?=[\p{L}\p{N}/\\~.])/gu, '$& ')
// 'one' + 'two' is one text.
const joined = text => text.replace(/['"`]\s*\+\s*['"`]/g, '')

// Each step is tried on every view so far, and a text in which it changes nothing adds none. Twice decoded: JSON in JSON.
// Joined first and last: an escape can be cut in two, and a quote can be escaped.
const STEPS = [joined, decoded, decoded, unescaped, text => text.replace(COLOUR, ''), text => text.replace(COLOUR, ' '), optionApart, joined]

/** `text` as it is, and in each other way to read it. */
export const viewsOf = text => STEPS.reduce((views, step) => [...new Set([...views, ...views.map(step)])], [text]).map(view => view.normalize('NFC'))
