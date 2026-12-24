// node:test reporter for host acceptance: one exact-shape JSON line per finished test, nothing else.
export default async function* (source) {
  for await (const { type, data } of source) {
    if (type !== 'test:pass' && type !== 'test:fail') continue
    // Node passes an empty-string reason for t.skip(''), so only undefined and false mean "not set".
    yield JSON.stringify({ type: type === 'test:pass' ? 'pass' : 'fail', file: data.file, line: data.line,
      nesting: data.nesting, skip: data.skip !== undefined && data.skip !== false,
      todo: data.todo !== undefined && data.todo !== false }) + '\n'
  }
}
