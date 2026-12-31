// What may not change in the hunted repository while a hunt runs, and the names of the parts that did.
import { basename, relative } from 'node:path'
import { gitControlChanges, gitControlDigest } from '../../../autobuild/tool/lib/gate.mjs'
import { git } from '../../../autobuild/tool/lib/proc.mjs'

const SHOWN = 6

// Never throws: what cannot be read any more differs from what was read before.
const read = (config, root, args) => git({ ...config, root }, args).output

// Each key of the repository's own config with its values, which are compared and never shown.
function configValues(config) {
  const values = new Map(), listed = git(config, ['config', '--local', '--list', '-z'])
  // What Git says instead of a list is no key. The digest of the files still shows the change.
  if (!listed.ok) return values
  for (const entry of listed.output.split('\0').filter(Boolean)) {
    const [key] = entry.split('\n', 1)
    values.set(key, [...values.get(key) ?? [], entry.slice(key.length)])
  }
  return values
}

/** The state to compare later. `config` is the autobuild config with the checkout as its root, `tree` the analysis tree. */
export function protectedState({ config, tree }) {
  return {
    control: gitControlDigest(config), values: configValues(config),
    head: read(config, config.root, ['rev-parse', 'HEAD']), treeHead: read(config, tree, ['rev-parse', 'HEAD']), files: read(config, tree, ['status', '--porcelain']),
  }
}

// The middle of a key can be an address with a login in it.
const publicKey = key => key.replace(/^([^.]+)\.(.*)\.([^.]+)$/s, (all, section, middle, name) => /[:@]/.test(middle) ? `${section}.<address>.${name}` : all)
const some = names => names.length > SHOWN ? `${names.slice(0, SHOWN).join(', ')} and ${names.length - SHOWN} more` : names.join(', ')

/** The names of the parts that differ from `before`, in words for a person. Empty when nothing does. */
export function protectedChanges(before, { config, tree }) {
  const now = protectedState({ config, tree }), changed = []
  const common = read(config, config.root, ['rev-parse', '--path-format=absolute', '--git-common-dir']).replace(/\n$/, '')
  const files = gitControlChanges(config, before.control).map(file => {
    const path = relative(common, file)
    return path.startsWith('..') ? basename(file) : path
  })
  const keys = [...new Set([...before.values.keys(), ...now.values.keys()])]
    .filter(key => JSON.stringify(before.values.get(key)) !== JSON.stringify(now.values.get(key))).map(publicKey).sort()
  if (files.includes('config')) changed.push(keys.length ? `Git config (${some([...new Set(keys)])})` : 'Git config')
  const others = files.filter(file => file !== 'config')
  if (others.length) changed.push(`Git control files (${some(others)})`)
  if (now.head !== before.head) changed.push('HEAD of the checkout')
  if (now.treeHead !== before.treeHead) changed.push('HEAD of the analysis tree')
  if (now.files !== before.files) changed.push('files of the analysis tree')
  return changed
}
