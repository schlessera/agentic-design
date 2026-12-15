import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { installed, plan, type Selection, type Targets } from '../scripts/onboard-files.ts'

const skill = '.agents/skills/agentic-design/SKILL.md'
const review = '.claude/skills/agentic-design-review/SKILL.md'
const config = '.agentic-design/project.json'
const manifest = '.agentic-design/onboarding.json'
const agents = 'AGENTS.md'
const selected: Selection = { agents: ['t3'], skills: ['design'], mode: 'auto', feedback: 'manual' }
const targets: Targets = {
  files: { [skill]: 'Skill v1\n' },
  blocks: { [agents]: 'Workflow v1' },
  settings: { autoDesign: true },
}
const empty: Targets = { files: {}, blocks: {} }

function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'design setup ')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const path = (name: string) => join(root, name)
  const read = (name: string) => readFileSync(path(name), 'utf8')
  const write = (name: string, body: string) => {
    mkdirSync(dirname(path(name)), { recursive: true })
    writeFileSync(path(name), body)
  }
  const setup = () => plan(root, 'project', selected, targets)
  const remove = () => plan(root, 'project', null, empty)
  return { root, path, read, write, setup, remove }
}

test('project onboarding previews only managed data, updates subsets and restores settings without staging', (t) => {
  const { root, path, read, write, setup, remove } = fixture(t)
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' })
  git('init', '-q')
  const guide = 'Private repo instructions\n<!-- agentic-design:begin -->\nLegacy\n<!-- agentic-design:end -->\n'
  const settings =
    '{"key":"Private value", "autoDesign" : false , "id":12345678901234567890,' +
    '"limits":{"minutes":10,"details":[",",{"active":true}]},"quote":"a\\\"b"}\n'
  write(agents, guide)
  chmodSync(path(agents), 0o640)
  write(config, settings)
  git('add', '--', agents, config)
  const index = readFileSync(path('.git/index'))
  const preview = setup()
  assert.match(preview.diff, /Skill v1/)
  assert.match(preview.diff, /autoDesign = true/)
  assert.doesNotMatch(preview.diff, /Private|Legacy|123456789/)
  assert.deepEqual(preview.files.sort(), [agents, config, manifest, skill].sort())
  assert.equal(installed(root, 'project'), null)
  assert.equal(read(agents), guide)
  assert.equal(read(config), settings)
  assert.ok(!existsSync(path('.agents')))
  preview.apply()
  assert.deepEqual(installed(root, 'project'), selected)
  assert.equal(read(config), settings.replace('false', 'true'))
  assert.equal(statSync(path(agents)).mode & 0o777, 0o640)
  assert.ok(read(agents).startsWith(guide))
  assert.doesNotMatch(read(manifest), /Private|Legacy|123456789/)
  assert.equal(setup().diff, '')
  assert.deepEqual(setup().files, [])
  const instructions = 'Additional user guidance\n'
  appendFileSync(path(agents), instructions)
  const second = {
    ...selected,
    agents: ['claude', 'codex'],
    skills: ['design', 'review'],
    mode: 'required' as const,
  }
  const updated = plan(root, 'project', second, {
    files: { [skill]: 'Skill v2\n', [review]: 'Review v1\n' },
    blocks: { [agents]: 'Workflow v2', 'CLAUDE.md': 'Claude workflow' },
    settings: { autoDesign: true, mandatory: true },
  })
  assert.equal(read(skill), 'Skill v1\n')
  updated.apply()
  assert.equal(read(skill), 'Skill v2\n')
  assert.ok(read(agents).endsWith(instructions))
  assert.ok(JSON.parse(read(config)).mandatory)
  assert.equal(read(review), 'Review v1\n')
  assert.deepEqual(installed(root, 'project'), second)
  setup().apply()
  assert.ok(!existsSync(path(review)) && !existsSync(path('CLAUDE.md')))
  assert.equal(read(config), settings.replace('false', 'true'))
  remove().apply()
  assert.equal(read(config), settings)
  assert.equal(read(agents), guide + instructions)
  assert.ok(!existsSync(path(skill)) && !existsSync(path(manifest)))
  assert.equal(remove().diff, '')
  assert.deepEqual(readFileSync(path('.git/index')), index)
})

test('uninstall keeps user-owned settings, original line endings and newly added text', (t) => {
  const { root, path, read, write, remove } = fixture(t)
  const manual = { ...selected, mode: 'manual' as const }
  const guide = 'Project note\r\nLast line, no newline'
  write(agents, guide)
  write(config, '{"mandatory":true,"other":4}')
  plan(root, 'project', manual, { ...targets, settings: { autoDesign: false, mandatory: false } }).apply()
  assert.deepEqual(JSON.parse(read(config)), { mandatory: true, autoDesign: false, other: 4 })
  write(config, JSON.stringify({ ...JSON.parse(read(config)), another: true }))
  remove().apply()
  assert.deepEqual(JSON.parse(read(config)), { mandatory: true, other: 4, another: true })
  assert.equal(read(agents), guide)
  unlinkSync(path(agents))
  unlinkSync(path(config))
  plan(root, 'project', selected, targets).apply()
  appendFileSync(path(agents), 'Keep this.\n')
  remove().apply()
  assert.equal(read(agents), 'Keep this.\n')
  assert.ok(!existsSync(path(config)))
})

test('the preview checks every target again before applying, including unchanged files', (t) => {
  const { root, path, read, write, setup, remove } = fixture(t)
  const preview = setup()
  write(agents, 'Concurrent edit')
  assert.throws(preview.apply, /changed since preview/)
  assert.deepEqual(readdirSync(root), [agents])
  setup().apply()
  const update = plan(root, 'project', selected, { ...targets, files: { [skill]: 'New skill' } })
  appendFileSync(path(agents), 'New notes\n')
  assert.throws(update.apply, /changed since preview/)
  assert.equal(read(skill), 'Skill v1\n')
  const uninstall = remove()
  chmodSync(path(manifest), 0o600)
  assert.throws(uninstall.apply, /changed since preview/)
  assert.ok(existsSync(path(skill)))
  assert.ok(existsSync(path(config)))
})

test('a late write failure rolls back the earlier files', { skip: process.getuid?.() === 0 }, (t) => {
  const { path, write, read, setup } = fixture(t)
  write(agents, 'Original instructions')
  mkdirSync(path('.agentic-design'), { mode: 0o500 })
  const preview = setup()
  try {
    assert.throws(preview.apply, /EACCES|EPERM/)
  } finally {
    chmodSync(path('.agentic-design'), 0o700)
  }
  assert.equal(read(agents), 'Original instructions')
  for (const file of [skill, config, manifest]) assert.ok(!existsSync(path(file)))
})

test('preserves skill collisions, hand-edited blocks and manual setting changes', (t) => {
  const { path, read, write, setup, remove } = fixture(t)
  write(skill, 'My own skill')
  assert.throws(setup, /Existing or edited/)
  unlinkSync(path(skill))
  setup().apply()
  for (const [file, replace] of [
    [agents, 'Workflow v1'],
    [skill, 'Skill v1'],
    [config, 'true'],
  ]) {
    const body = read(file)
    const edited = body.replace(replace, replace === 'true' ? 'false' : 'Mine')
    write(file, edited)
    assert.throws(setup, /Existing or edited/)
    assert.throws(remove, /Existing or edited/)
    assert.equal(read(file), edited)
    write(file, body)
  }
  remove().apply()
  write(config, '{"hidden":"do not print","autoDesign":')
  assert.throws(setup, { message: 'Expected a valid JSON object with unique keys in ' + config })
})

test('project receipts and symlinks cannot redirect a write or removal', (t) => {
  const { root, path, write, read, setup, remove } = fixture(t)
  const other = fixture(t)
  const preview = setup()
  symlinkSync(other.root, path('.agents'))
  assert.throws(setup, /ordinary directory/)
  assert.throws(preview.apply, /ordinary directory/)
  assert.deepEqual(readdirSync(other.root), [])
  unlinkSync(path('.agents'))
  other.write('secret', 'Do not change')
  symlinkSync(other.path('secret'), path(agents))
  assert.throws(setup, /regular file/)
  unlinkSync(path(agents))
  setup().apply()
  const data = JSON.parse(read(manifest))
  for (const key of ['../other', '.agents/skills/../../outside', other.path('secret'), '.git/config']) {
    const changed = { ...data, files: { [key]: data.files[skill] } }
    write(manifest, JSON.stringify(changed))
    assert.throws(remove, /Unexpected skill/)
    assert.throws(() => installed(root, 'project'), /Unexpected skill/)
  }
  write(manifest, JSON.stringify({ ...data, blocks: { [other.path('secret')]: data.blocks[agents] } }))
  assert.throws(remove, /Unexpected instruction/)
  assert.equal(other.read('secret'), 'Do not change')
})

test('global installation pins the chosen personal profile and keeps project policy separate', (t) => {
  const { root, path, read } = fixture(t)
  const profile = fixture(t)
  const previous = process.env.DESIGN_HOME
  t.after(() => {
    if (previous === undefined) delete process.env.DESIGN_HOME
    else process.env.DESIGN_HOME = previous
  })
  process.env.DESIGN_HOME = profile.root
  const guide = '.pi/agent/AGENTS.md'
  const file = '.pi/agent/skills/agentic-design/SKILL.md'
  const recipe = { files: { [file]: 'Pi skill' }, blocks: { [guide]: 'Pi manual' }, settings: { autoDesign: true } }
  const pi = { ...selected, agents: ['pi'] }
  profile.write('settings.json', '{"providers":[]}')
  const install = () => plan(root, 'global', pi, recipe)
  const first = install()
  process.env.DESIGN_HOME = path('other-profile')
  assert.throws(first.apply, /DESIGN_HOME changed/)
  assert.deepEqual(readdirSync(root), [])
  process.env.DESIGN_HOME = profile.root
  install().apply()
  assert.equal(read(file), 'Pi skill')
  assert.equal(statSync(path(file)).mode & 0o777, 0o600)
  assert.ok(!existsSync(path(config)))
  assert.deepEqual(JSON.parse(profile.read('settings.json')), { providers: [], autoDesign: true })
  assert.throws(() => installed(root, 'project'), /Different installation scope/)
  assert.equal(install().diff, '')
  process.env.DESIGN_HOME = path('other-profile')
  assert.throws(() => plan(root, 'global', null, empty), /original DESIGN_HOME/)
  process.env.DESIGN_HOME = profile.root
  plan(root, 'global', null, empty).apply()
  assert.equal(profile.read('settings.json'), '{"providers":[]}')
  assert.ok(!existsSync(path(guide)))
  profile.write('settings.json', '{"autoDesign":true}')
  install().apply()
  process.env.DESIGN_HOME = path('other-profile')
  assert.throws(install, /original DESIGN_HOME/)
})
