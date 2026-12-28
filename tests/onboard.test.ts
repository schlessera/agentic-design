import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test, type TestContext } from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const binary = resolve('target/debug/design')
const record = '.agentic-design/onboarding.json'

function fixture(t: TestContext) {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), 'design quickstart ')))
  const root = join(temp, 'app'),
    home = join(temp, 'user'),
    profile = join(home, 'local data')
  const cwd = join(root, 'src')
  mkdirSync(cwd, { recursive: true })
  mkdirSync(home)
  const env = {
    PATH: [dirname(process.execPath), '/usr/bin', '/bin'].join(':'),
    HOME: home,
    DESIGN_HOME: profile,
    PLAYWRIGHT_BROWSERS_PATH: join(home, 'empty browser cache'),
  }
  t.after(() => {
    if (existsSync(join(profile, 'service.json'))) execFileSync(binary, ['stop'], { env })
    rmSync(temp, { recursive: true, force: true })
  })
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, env, encoding: 'utf8' })
  git('init', '-q')
  git(
    '-c',
    'user.name=Tester',
    '-c',
    'user.email=test@example.invalid',
    'commit',
    '--allow-empty',
    '--no-gpg-sign',
    '-qm',
    'Initial',
  )
  mkdirSync(join(root, '.storybook'))
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({
      name: 'demo',
      dependencies: { react: '19' },
      scripts: { postinstall: 'touch should-not-execute' },
    }),
  )
  writeFileSync(join(root, 'AGENTS.md'), 'Existing instructions\n')
  git('add', 'AGENTS.md')
  const read = (name: string) => readFileSync(join(root, name), 'utf8')
  function run(args: string[], input = '', expected = 0) {
    const result = spawnSync(binary, args, { cwd, env, input, encoding: 'utf8', timeout: 20000 })
    assert.equal(
      result.status,
      expected,
      [args.join(' '), result.error?.message, result.stderr, result.stdout].join('\n'),
    )
    return result.stdout || result.stderr
  }
  return { root, home, profile, env, cwd, read, run }
}

test('wizard previews and cancels without changing the repo, then installs selected skills for the actual Git root', (t) => {
  const p = fixture(t)
  const index = readFileSync(join(p.root, '.git/index'))
  const canned = '1\n2,3\n1,3\n2\n2\nn\nd\n'
  const output = p.run(['init'], canned + 'no\n')
  assert.match(output, /react · storybook/)
  assert.match(output, /autoDesign = true/)
  assert.match(output, /Canceled/)
  assert.equal(p.read('AGENTS.md'), 'Existing instructions\n')
  assert.ok(!existsSync(join(p.root, record)))
  assert.ok(!existsSync(p.profile))
  p.run(['init'], canned + 'yes\n')
  const state = JSON.parse(p.read(record))
  assert.deepEqual(state.selection, {
    agents: ['t3', 'claude'],
    skills: ['design', 'review'],
    mode: 'auto',
    feedback: 't3',
  })
  assert.deepEqual(JSON.parse(p.read('.agentic-design/project.json')), { autoDesign: true })
  assert.ok(!existsSync(join(p.root, 'should-not-execute')))
  assert.ok(!existsSync(join(p.cwd, '.agents')))
  for (const [file, dir] of [
    ['AGENTS.md', '.agents'],
    ['CLAUDE.md', '.claude'],
  ]) {
    const path = dir + '/skills/agentic-design-review/SKILL.md'
    assert.ok(p.read(file).includes(path))
    assert.equal(p.read(path), readFileSync('skills/agentic-design-review/SKILL.md', 'utf8'))
    assert.ok(!existsSync(join(p.root, dir, 'skills/agentic-design-explore/SKILL.md')))
  }
  assert.match(p.run(['update', '--dry-run']), /up to date/)
  assert.match(p.run(['uninstall'], 'no\n'), /Canceled/)
  assert.deepEqual(JSON.parse(p.read(record)), state)
  p.run(['uninstall', '--yes'])
  assert.ok(!existsSync(join(p.root, 'CLAUDE.md')))
  assert.equal(p.read('AGENTS.md'), 'Existing instructions\n')
  assert.deepEqual(readFileSync(join(p.root, '.git/index')), index)
  assert.ok(!existsSync(p.profile))
})

test('global defaults, enforced project review and instructions-only setup stay independent', (t) => {
  const p = fixture(t)
  const config = ['init', '--global', '--agents', 'pi', '--skills', 'design', '--mode', 'auto']
  p.run([...config, '--dry-run'])
  assert.ok(!existsSync(p.profile))
  p.run([...config, '--yes'])
  assert.ok(existsSync(join(p.home, '.pi/agent/skills/agentic-design/SKILL.md')))
  assert.ok(!existsSync(join(p.root, record)))
  const task = () =>
    JSON.parse(p.run(['call', 'task.bind', JSON.stringify({ checkout: p.root, trusted: true, baseline: false })]))
  const first = task()
  assert.equal(first.automation.source, 'personal')
  assert.equal(first.automation.active, true)
  p.run(['init', '--agents', 'other', '--skills', 'none', '--mode', 'required', '--yes'])
  assert.ok(!existsSync(join(p.root, '.agents')))
  const next = task()
  assert.equal(next.automation.source, 'project-mandate')
  assert.equal(next.automation.mandatory, true)
  const report = JSON.parse(p.run(['doctor', '--json'], '', 1))
  assert.equal(report.ok, false)
  assert.ok(
    report.checks.some((c: { name: string; status: string }) => c.name === 'Chromium' && c.status === 'error'),
  )
  assert.ok(
    report.checks.some(
      (c: { name: string; detail: string }) => c.name === 'Service' && c.detail === 'Running ' + report.version,
    ),
  )
  p.run(['uninstall', '--yes'])
  assert.equal(task().automation.source, 'personal')
  p.run(['uninstall', '--global', '--yes'])
  assert.equal(task().automation.source, 'default')
  assert.ok(!existsSync(join(p.home, record)))
  assert.ok(!existsSync(join(p.profile, 'settings.json')))
  assert.equal(
    JSON.parse(p.run(['call', 'task.get', JSON.stringify({ taskId: next.id })])).automation.mandatory,
    true,
  )
})

test('invalid selections fail before writing and disconnected checks have no side effects', (t) => {
  const p = fixture(t)
  for (const args of [
    ['init', '--agents', 'typo'],
    ['init', '--agents', 'other', '--feedback', 't3'],
    ['init', '--skills', '../design'],
    ['init', '--global', '--mode', 'required'],
    ['init', '--feedback', 'manual', '--connect'],
    ['update', '--skills', 'all'],
    ['uninstall', '--global', '--project'],
    ['uninstall', '--dry-run'],
  ])
    p.run([...args, '--yes'], '', 1)
  const report = JSON.parse(p.run(['doctor', '--json'], '', 1))
  assert.equal(report.selection, null)
  assert.ok(!existsSync(p.profile))
  assert.ok(!existsSync(join(p.root, record)))
  assert.ok(!existsSync(join(p.home, record)))
})

test('the generated stdio MCP registration starts a working agent server', async (t) => {
  const p = fixture(t)
  const server = JSON.parse(p.run(['connect', 'mcp', '--json'])).mcpServers['agentic-design']
  const client = new Client({ name: 'setup', version: '1' })
  try {
    await client.connect(new StdioClientTransport({ ...server, env: p.env, cwd: p.cwd }))
    const tools = await client.listTools()
    assert.ok(tools.tools.some((row) => row.name === 'design_task_get'))
    assert.ok(tools.tools.some((row) => row.name === 'design_round_reserve'))
    assert.ok(!tools.tools.some((row) => row.name === 'design_patch_apply'))
    assert.deepEqual((await client.callTool({ name: 'design_task_list', arguments: {} })).structuredContent, {
      tasks: [],
    })
  } finally {
    await client.close()
  }
})

test('the MCP registration names the original installation, not a managed release', (t) => {
  const p = fixture(t)
  const launcher = join(p.root, 'installed')
  mkdirSync(launcher)
  writeFileSync(join(launcher, 'design.mjs'), '')
  Object.assign(p.env, { DESIGN_LAUNCHER: join(launcher, 'design'), DESIGN_LAUNCHER_ROOT: launcher })
  const server = () => JSON.parse(p.run(['connect', 'mcp', '--json'])).mcpServers['agentic-design']
  assert.deepEqual(server(), { command: process.execPath, args: [join(launcher, 'design.mjs'), 'mcp'] })
  // The standalone archive has no JavaScript launcher.
  rmSync(join(launcher, 'design.mjs'))
  assert.deepEqual(server(), { command: join(launcher, 'design'), args: ['mcp'] })
})
