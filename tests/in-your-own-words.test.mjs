// in-your-own-words.test.mjs - the skill is prose, so its rules are what can regress: it fires only when the
// human asks, changes nothing before a yes, restates every part, and no graph, agent or global rule names it.
// It pins the written rules by short phrases; it does not prove what a model does in a live run.
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { test, REPO } from '../scripts/workflow-harness.mjs'
import { parseSkill } from '../scripts/lint-skills.mjs'

const ID = 'in-your-own-words'
const read = file => readFileSync(join(REPO, file), 'utf8')
const skillText = () => read(`kit/skills/${ID}/SKILL.md`)
const flat = text => text.replace(/[*`]/g, '').replace(/\s+/g, ' ')
const missing = (text, rules) => rules.filter(rule => !rule.test(text)).map(String)

// Each name must sit in the limit sentence itself: the body also mentions /dev elsewhere.
const UNATTENDED_RUNS = [
  /unattended run[^.]*\/dev(?![\w-])/i,
  /unattended run[^.]*\/bughunt(?![\w-])/i,
  /unattended run[^.]*\bautobuild\b/i,
  /unattended run[^.]*\/build-app(?![\w-])/i,
]
const CODEX_FORM = /\$in-your-own-words in Codex/i   // Codex names a skill with $, not /
const DESCRIPTION = [/Use only when/i, /\/in-your-own-words/i, CODEX_FORM, /"in your own words"/i, /"repeat it back"/i,
  /"say it back to me"/i, /on demand only/i, /subagent/i, /unattended/i]
const BODY = {
  'when it runs': [...UNATTENDED_RUNS, CODEX_FORM, /on demand only/i, /never apply it yourself/i, /never in a subagent or an unattended run/i,
    /counts only in the human's own message/i, /is a question, not a trigger/i, /the task the human gave just before/i,
    /if there is none, ask for the task/i],
  'before confirmation': [/until the human says yes, change nothing/i, /no edits/i, /no commands that change state/i, /no messages to other agents/i,
    /read-only lookups/i, /only to resolve what the human referred to/i],
  'the restatement': [/keep it short/i, /plain language/i, /your own wording, not a transcript/i, /the goal/i, /what will be done/i,
    /what will not be done/i, /constraints and preferences/i, /mark each one as an assumption/i,
    /never present an assumption as something the human said/i, /what "done" looks like/i, /whose answer would change the work/i,
    /group scattered points/i, /drop filler/i, /flag contradictions/i, /leave out a part that has nothing in it/i],
  'the confirmation': [/exactly one confirmation question/i, /restate only what changed/i, /ask again/i, /on a yes, start the work/i,
    /with its corrections/i, /the task brief/i, /as the task text/i, /silence is not a yes/i,
    /an answer that is not a yes never starts the work/i, /in plain chat/i],
}

console.log('== in-your-own-words: the written rules')
await test('the description names the triggers, the on-demand limits and the four unattended runs, and the skill stays invocable', () => {
  const { frontmatter } = parseSkill(skillText())
  assert.ok(frontmatter, 'the frontmatter parses')
  assert.equal(frontmatter.name, ID)
  assert.ok(!Object.hasOwn(frontmatter, 'disable-model-invocation'), 'a spoken phrase must be able to load the skill')
  assert.deepEqual(missing(flat(frontmatter.description), [...DESCRIPTION, ...UNATTENDED_RUNS]), [])
})
for (const [topic, rules] of Object.entries(BODY)) {
  await test(`the body states every rule about ${topic}`, () => assert.deepEqual(missing(flat(parseSkill(skillText()).body), rules), []))
}

console.log('== in-your-own-words: nothing calls it')
await test('no graph, core skill, agent, command or global rule file names the skill', () => {
  const names = text => text.includes(ID)   // the hyphenated id only: other skills use the spaced phrase
  const swept = ['core', 'graphs', 'kit/agents', 'kit/commands'].flatMap(root => readdirSync(join(REPO, root), { recursive: true })
    .map(f => `${root}/${String(f).replaceAll('\\', '/')}`)
    .filter(f => /\.(md|js|mjs|cjs|json|sh)$/.test(f) && !/\/(tests|vendor|node_modules)\//.test(f)))
    .concat('loop.md', 'CLAUDE.md', 'AGENTS.md')
  for (const f of ['graphs/dev/skills/dev/SKILL.md', 'graphs/dev/workflows/dev-build.js', 'graphs/hunt/agents/hunter.md',
    'core/skills/verify/SKILL.md', 'loop.md', 'CLAUDE.md', 'AGENTS.md']) assert.ok(swept.includes(f), `the sweep reads ${f}`)
  assert.ok(names(skillText()), 'the matcher finds the id where it is')
  assert.deepEqual(swept.filter(f => names(read(f))), [])
})

console.log('== in-your-own-words: the docs that list or count skills')
await test('the README and the install guide match the kit directory and the catalog', () => {
  const { offerings } = JSON.parse(read('spec/offering-capabilities.json'))
  const kitSkills = readdirSync(join(REPO, 'kit/skills'), { withFileTypes: true }).filter(entry => entry.isDirectory()).length
  const kitBullet = flat(read('README.md')).match(/- The kit\. .*? They replace/)?.[0] ?? ''
  assert.deepEqual(missing(kitBullet, [new RegExp(`The kit\\. ${kitSkills} skills\\b`), new RegExp(`(?<![\\w/-])${ID}(?![\\w-])`)]), [], 'README.md')
  assert.deepEqual(missing(flat(read('docs/install.md')), [new RegExp(`\\ball ${offerings.length} catalog offerings\\b`),
    new RegExp(`: ${offerings.filter(o => o.entrySkill).length} entry skills\\b`)]), [], 'docs/install.md')
})
