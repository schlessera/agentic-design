#!/usr/bin/env node
// Dedicated performance & effectiveness benchmark suite for Agentic Design.
// Measures every stage of the design workflow from initial project exploration
// through codebase understanding, task setup, parallel iteration, preview
// building, browser capture, review, delivery, and CLI/MCP tool roundtrips.
//
// Usage:
//   node scripts/perf-bench.ts [--save baseline.json] [--compare baseline.json]
//                              [--markdown report.md] [--target 80] [--quick]
//                              [--iterations 3] [--files 400] [--json] [--check-regression]
import assert from 'node:assert/strict'
import { execFile, execFileSync, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { parseArgs, promisify } from 'node:util'
import { discover } from '../adapters/explorers/discover.ts'
import { analyze } from '../adapters/explorers/impact.ts'
import { create } from '../starters/create.ts'

const runAsync = promisify(execFile)

export type StageMetric = {
  stage: string
  category: 'explore' | 'understand' | 'setup' | 'iterate' | 'preview' | 'capture' | 'deliver' | 'transport'
  description: string
  samplesMs: number[]
  medianMs: number
  p95Ms: number
  minMs: number
  maxMs: number
  substeps?: Record<string, number>
}

export type EffectivenessReport = {
  passed: boolean
  checksTotal: number
  checksPassed: number
  reliabilityRate: number
  details: Array<{ name: string; passed: boolean; detail: string }>
  cacheMetrics: {
    warmBuildSkippedInstall: boolean
    parallelSlotsUsed: number
    logsErrors: number
    logsDropped: number
  }
}

export type BenchmarkReport = {
  version: number
  timestamp: string
  nodeVersion: string
  platform: string
  arch: string
  binary: string
  config: { iterations: number; monorepoFiles: number }
  stages: Record<string, StageMetric>
  totalWorkflowMs: number
  effectiveness: EffectivenessReport
  serviceLogSummary: unknown
}

export type StageComparison = {
  stage: string
  category: StageMetric['category']
  baselineMs: number
  currentMs: number
  deltaMs: number
  reductionPct: number
  speedup: number
  regressed: boolean
  metTarget?: boolean
}

export type UnmatchedStage = {
  stage: string
  category: StageMetric['category']
  ms: number
  description: string
}

export type CategoryRollup = {
  category: StageMetric['category']
  stages: number
  baselineMs: number
  currentMs: number
  deltaMs: number
  reductionPct: number
  speedup: number
  metTarget?: boolean
}

export type CompareOptions = {
  targetPct?: number
  regressionThresholdPct?: number
  regressionMinDeltaMs?: number
}

export type ComparisonReport = {
  rows: StageComparison[]
  addedStages: UnmatchedStage[]
  missingStages: UnmatchedStage[]
  categories: CategoryRollup[]
  regressions: StageComparison[]
  totalBaselineMs: number
  totalCurrentMs: number
  totalDeltaMs: number
  allCurrentTotalMs: number
  totalReductionPct: number
  totalSpeedup: number
  targetPct?: number
  stagesMeetingTarget: number
  overallMetTarget: boolean
}

export type FormatOptions = {
  targetPct?: number
}

const round2 = (v: number) => Math.round(v * 100) / 100
const round1 = (v: number) => Math.round(v * 10) / 10

function formatReduction(pct: number): string {
  return `${pct >= 0 ? '-' : '+'}${Math.abs(pct).toFixed(1)}%`
}

function formatSpeedup(speedup: number): string {
  return Number.isFinite(speedup) ? `${speedup.toFixed(2)}x` : '∞'
}

export function stats(
  stage: string,
  category: StageMetric['category'],
  description: string,
  samples: number[],
  substeps?: Record<string, number>,
): StageMetric {
  if (samples.length === 0) {
    throw new Error(`stats(${stage}) requires at least one sample`)
  }
  const sorted = [...samples].sort((a, b) => a - b)
  const n = sorted.length
  const mid = Math.floor((n - 1) / 2)
  const median = n % 2 === 1 ? sorted[mid] : (sorted[mid] + sorted[mid + 1]) / 2
  const p95 = sorted[Math.min(n - 1, Math.ceil(n * 0.95) - 1)]
  return {
    stage,
    category,
    description,
    samplesMs: samples.map(round2),
    medianMs: round2(median),
    p95Ms: round2(p95),
    minMs: round2(sorted[0]),
    maxMs: round2(sorted[n - 1]),
    ...(substeps ? { substeps: Object.fromEntries(Object.entries(substeps).map(([k, v]) => [k, round2(v)])) } : {}),
  }
}

export function evaluateEffectiveness(
  details: EffectivenessReport['details'],
  cacheMetrics: EffectivenessReport['cacheMetrics'],
): EffectivenessReport {
  const checksTotal = details.length
  const checksPassed = details.filter(c => c.passed).length
  const reliabilityRate = checksTotal > 0
    ? round2((checksPassed / checksTotal) * 100)
    : 100
  return {
    passed: checksTotal === 0 || checksPassed === checksTotal,
    checksTotal,
    checksPassed,
    reliabilityRate,
    details,
    cacheMetrics,
  }
}

function git(cwd: string, ...args: string[]) {
  execFileSync('git', args, { cwd, stdio: 'pipe' })
}

function initGit(cwd: string) {
  git(cwd, 'init', '--quiet')
  git(cwd, 'add', '.')
  git(cwd, '-c', 'user.name=bench', '-c', 'user.email=bench@example.invalid', 'commit', '--no-gpg-sign', '-qm', 'init')
}

function makeEnv(home: string, binary: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const caches = process.platform === 'darwin'
    ? join(homedir(), 'Library/Caches')
    : process.env.XDG_CACHE_HOME || join(homedir(), '.cache')
  const npmCache = process.env.npm_config_cache || join(homedir(), '.npm')
  return {
    ...process.env,
    PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH || join(caches, 'ms-playwright'),
    npm_config_cache: npmCache,
    DESIGN_HOME: home,
    DESIGN_BIN: binary,
    ...extra,
  }
}

// Generate a realistic multi-package TypeScript/React monorepo with `fileCount`
// source modules, barrel exports, cross-package dependencies, tsconfig aliases,
// stories, tests, and a realistic package-lock.json so every exploration,
// impact analysis, snapshot, diff, and refresh benchmark reflects real projects.
function createMonorepoFixture(dir: string, fileCount: number) {
  mkdirSync(dir, { recursive: true })
  const pkgNames = ['shared', 'tokens', 'ui-kit', 'app'] as const
  const perPkg = Math.max(20, Math.floor(fileCount / pkgNames.length))

  // Build realistic package-lock.json with ~250 entries so lockfile parsing cost is realistic.
  const lockPackages: Record<string, object> = {
    '': { name: 'bench-monorepo', version: '1.0.0', workspaces: ['packages/*'] },
    'node_modules/react': { version: '18.3.1' },
    'node_modules/react-dom': { version: '18.3.1' },
    'node_modules/vite': { version: '8.4.3' },
    'node_modules/typescript': { version: '5.9.3' },
    'node_modules/vitest': { version: '3.0.0' },
    'node_modules/storybook': { version: '11.0.5' },
    'node_modules/@storybook/react-vite': { version: '11.0.5' },
  }
  for (let i = 0; i < 350; i++) {
    lockPackages[`node_modules/@bench-dep/pkg-${i}`] = {
      version: `1.${i % 10}.${i % 25}`,
      resolved: `https://registry.npmjs.org/@bench-dep/pkg-${i}/-/pkg-${i}-1.0.0.tgz`,
      integrity: 'sha512-' + 'A'.repeat(86) + '==',
      dependencies: i > 0 ? { [`@bench-dep/pkg-${i - 1}`]: '^1.0.0' } : {},
    }
  }
  writeFileSync(join(dir, 'package.json'), JSON.stringify({
    name: 'bench-monorepo',
    private: true,
    type: 'module',
    workspaces: ['packages/*'],
    scripts: { typecheck: 'tsc --noEmit', test: 'node --test', build: 'vite build' },
    devDependencies: { typescript: '^5.9.3', vite: '^8.4.3', vitest: '^3.0.0' },
  }, null, 2) + '\n')
  writeFileSync(join(dir, 'package-lock.json'), JSON.stringify({
    name: 'bench-monorepo',
    version: '1.0.0',
    lockfileVersion: 3,
    packages: lockPackages,
  }, null, 2) + '\n')
  writeFileSync(join(dir, 'README.md'), '# Bench Monorepo\n')
  writeFileSync(join(dir, 'AGENTS.md'), '# Agent instructions\n')
  writeFileSync(join(dir, 'tsconfig.json'), JSON.stringify({
    compilerOptions: {
      baseUrl: '.',
      paths: {
        '@shared/*': ['packages/shared/src/*'],
        '@tokens/*': ['packages/tokens/src/*'],
        '@kit/*': ['packages/ui-kit/src/*'],
        '@app/*': ['packages/app/src/*'],
      },
    },
  }, null, 2) + '\n')

  for (const name of pkgNames) {
    const pkgDir = join(dir, 'packages', name)
    mkdirSync(join(pkgDir, 'src', 'components'), { recursive: true })
    mkdirSync(join(pkgDir, 'src', 'utils'), { recursive: true })
    mkdirSync(join(pkgDir, 'stories'), { recursive: true })
    mkdirSync(join(pkgDir, 'tests'), { recursive: true })

    const deps: Record<string, string> = { react: '^18.3.1' }
    if (name === 'tokens') deps['@bench/shared'] = '*'
    if (name === 'ui-kit') {
      deps['@bench/shared'] = '*'
      deps['@bench/tokens'] = '*'
    }
    if (name === 'app') {
      deps['@bench/shared'] = '*'
      deps['@bench/tokens'] = '*'
      deps['@bench/ui-kit'] = '*'
      deps['react-dom'] = '^18.3.1'
    }

    const pkgJson: Record<string, unknown> = {
      name: `@bench/${name}`,
      version: '1.0.0',
      type: 'module',
      dependencies: deps,
      devDependencies: name === 'ui-kit'
        ? { storybook: '^11.0.5', '@storybook/react-vite': '^11.0.5', vite: '^8.4.3', typescript: '^5.9.3' }
        : { vite: '^8.4.3', typescript: '^5.9.3' },
      scripts: { test: 'node --test', build: 'vite build', ...(name === 'app' ? { dev: 'vite' } : {}) },
    }
    if (name !== 'app') {
      pkgJson.exports = { '.': './src/index.ts', './*': './src/*' }
    } else {
      writeFileSync(join(pkgDir, 'index.html'), '<!doctype html><html><body><div id="root"></div></body></html>\n')
    }
    if (name === 'ui-kit') {
      mkdirSync(join(pkgDir, '.storybook'), { recursive: true })
      writeFileSync(join(pkgDir, '.storybook', 'main.ts'), "export default { stories: ['../stories/**/*.stories.tsx'], framework: '@storybook/react-vite' }\n")
    }
    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify(pkgJson, null, 2) + '\n')

    const barrelExports: string[] = []
    for (let i = 0; i < perPkg; i++) {
      const sub = i % 3 === 0 ? 'utils' : 'components'
      const ext = sub === 'components' ? 'tsx' : 'ts'
      const modName = `${name.replace('-', '')}Item${i}`
      const rel = `src/${sub}/${modName}.${ext}`
      barrelExports.push(`export { ${modName} } from './${sub}/${modName}'`)

      const imports: string[] = []
      if (i > 0) {
        const prevSub = (i - 1) % 3 === 0 ? 'utils' : 'components'
        const prevName = `${name.replace('-', '')}Item${i - 1}`
        imports.push(`import { ${prevName} } from '../${prevSub}/${prevName}'`)
      }
      if (name === 'ui-kit' && i < 15) {
        imports.push(`import { tokensItem0 } from '@bench/tokens'`)
        imports.push(`import { sharedItem0 } from '@bench/shared'`)
      }
      if (name === 'app' && i < 15) {
        imports.push(`import { uikitItem0 } from '@bench/ui-kit'`)
        imports.push(`import { uikitItem1 } from '@kit/components/uikitItem1'`)
      }

      const body = ext === 'tsx'
        ? `${imports.join('\n')}\nexport interface ${modName}Props { label?: string; count?: number }\nexport function ${modName}({ label = '${modName}', count = ${i} }: ${modName}Props) {\n  const text = \`\${label}-\${count}\`\n  return <div data-item="${modName}"><span>{text}</span></div>\n}\n`
        : `${imports.join('\n')}\nexport const ${modName} = (value: number) => value + ${i}\nexport type ${modName}Config = { id: string; enabled: boolean }\n`
      writeFileSync(join(pkgDir, rel), body)

      if (name === 'ui-kit' && i < 6 && ext === 'tsx') {
        writeFileSync(
          join(pkgDir, 'stories', `${modName}.stories.tsx`),
          `import { ${modName} } from '../src/components/${modName}'\nexport default { title: 'Kit/${modName}', component: ${modName} }\nexport const Default = { args: { label: '${modName}' } }\n`,
        )
      }
    }
    writeFileSync(join(pkgDir, 'src', 'index.ts'), barrelExports.join('\n') + '\n')
    writeFileSync(join(pkgDir, 'src', 'styles.css'), `.${name}-root { padding: 8px; display: flex; gap: 4px; }\n`)
    writeFileSync(join(pkgDir, 'tests', `${name}.test.mjs`), `import test from 'node:test'\nimport assert from 'node:assert/strict'\ntest('${name} smoke', () => { assert.equal(1 + 1, 2) })\n`)
  }

  initGit(dir)
}

// Persistent JSON-RPC client over stdio for measuring real MCP server performance.
class McpClient {
  private child: ChildProcessWithoutNullStreams
  private nextId = 1
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>()
  private stderr = ''

  constructor(env: NodeJS.ProcessEnv) {
    this.child = spawn(process.execPath, ['--experimental-strip-types', resolve('scripts/mcp.ts')], {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    this.child.stderr.on('data', chunk => { this.stderr += chunk.toString() })
    const rl = createInterface({ input: this.child.stdout })
    rl.on('line', line => {
      if (!line.trim()) return
      let msg: any
      try { msg = JSON.parse(line) } catch { return }
      if (typeof msg.id === 'number') {
        const entry = this.pending.get(msg.id)
        if (!entry) return
        this.pending.delete(msg.id)
        if (msg.error) entry.reject(new Error(msg.error.message || JSON.stringify(msg.error)))
        else entry.resolve(msg.result)
      }
    })
    this.child.on('exit', code => {
      for (const entry of this.pending.values()) {
        entry.reject(new Error(`MCP exited (${code}): ${this.stderr.slice(-500)}`))
      }
      this.pending.clear()
    })
  }

  request(method: string, params?: object): Promise<any> {
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    })
  }

  notify(method: string, params?: object) {
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n')
  }

  async init() {
    await this.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'perf-bench', version: '1.0.0' },
    })
    this.notify('notifications/initialized', {})
  }

  async callTool(name: string, args: object = {}) {
    const res = await this.request('tools/call', { name, arguments: args })
    if (res?.isError) throw new Error(`MCP tool ${name} failed: ${JSON.stringify(res.content)}`)
    return res
  }

  async close() {
    this.child.stdin.end()
    this.child.kill('SIGTERM')
    await delay(30)
  }
}

async function runBenchmarks(opts: { iterations: number; monorepoFiles: number; binary: string }): Promise<BenchmarkReport> {
  const { iterations, monorepoFiles, binary } = opts
  if (!existsSync(binary)) {
    throw new Error(`Missing design binary at ${binary}. Run cargo build --locked first.`)
  }
  const workRoot = mkdtempSync(join(tmpdir(), 'design-perf-bench-'))
  const monorepoDir = join(workRoot, 'monorepo')
  const appRepoDir = join(workRoot, 'app-repo')
  const home = join(workRoot, 'home')
  const env = makeEnv(home, binary)

  const callCli = async (op: string, input: object = {}, cwd?: string) => {
    const { stdout } = await runAsync(binary, ['call', op, JSON.stringify(input)], {
      env,
      cwd,
      maxBuffer: 32 * 1024 * 1024,
    })
    return JSON.parse(stdout)
  }
  const runCmd = async (args: string[], cwd?: string) => {
    const { stdout } = await runAsync(binary, args, {
      env,
      cwd,
      maxBuffer: 32 * 1024 * 1024,
    })
    return stdout
  }

  const checks: EffectivenessReport['details'] = []
  const check = (name: string, passed: boolean, detail: string) => {
    checks.push({ name, passed, detail })
  }

  try {
    // Prepare fixtures before starting timers.
    createMonorepoFixture(monorepoDir, monorepoFiles)
    await create(appRepoDir, 'react-ui-sdk', { explorer: 'app' })
    writeFileSync(
      join(appRepoDir, 'picker.test.mjs'),
      `import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { readFileSync } from 'node:fs'\ntest('picker file exists', () => { assert.ok(readFileSync('src/Picker.jsx','utf8').length > 0) })\n`,
    )
    initGit(appRepoDir)

    const stages: Record<string, StageMetric> = {}

    // -----------------------------------------------------------------------
    // STAGE 1: Initial Project Exploration (design discover + discover.ts)
    // -----------------------------------------------------------------------
    {
      const cliSamples: number[] = []
      const tsSamples: number[] = []
      let discoveredPkgs = 0
      for (let i = 0; i < iterations; i++) {
        const t0 = performance.now()
        const out = await runCmd(['discover', monorepoDir])
        cliSamples.push(performance.now() - t0)
        const parsed = JSON.parse(out)
        discoveredPkgs = parsed.packages.length

        const t1 = performance.now()
        const tsRes = await discover(monorepoDir)
        tsSamples.push(performance.now() - t1)
        assert.equal(tsRes.packages.length, parsed.packages.length)
      }
      check('discover_packages', discoveredPkgs === 5, `Found ${discoveredPkgs} packages (root + 4 workspace packages)`)
      stages.discover_cli = stats('discover_cli', 'explore', `design discover on ${monorepoFiles}-file monorepo`, cliSamples)
      stages.discover_ts = stats('discover_ts', 'explore', `adapters/explorers/discover.ts on ${monorepoFiles}-file monorepo`, tsSamples)
    }

    // -----------------------------------------------------------------------
    // STAGE 2: Understanding the Codebase (impact.ts full graph + validateOnly)
    // -----------------------------------------------------------------------
    {
      const candidateDir = join(workRoot, 'monorepo-candidate')
      execFileSync('cp', ['-a', monorepoDir, candidateDir])
      rmSync(join(candidateDir, '.git'), { recursive: true, force: true })
      const editedFile = 'packages/ui-kit/src/components/uikitItem1.tsx'
      const p = join(candidateDir, editedFile)
      writeFileSync(p, readFileSync(p, 'utf8').replace('label = ', 'label = /* bench */ '))

      const fullSamples: number[] = []
      const validateSamples: number[] = []
      let consumerCount = 0
      for (let i = 0; i < iterations; i++) {
        const t0 = performance.now()
        const full = await analyze(monorepoDir, candidateDir, {
          scope: { kind: 'feature', paths: [editedFile] },
          changes: [editedFile],
          validateOnly: false,
        })
        fullSamples.push(performance.now() - t0)
        consumerCount = full.consumers?.length ?? 0

        const t1 = performance.now()
        await analyze(monorepoDir, candidateDir, {
          scope: { kind: 'feature', paths: [editedFile] },
          changes: [editedFile],
          validateOnly: true,
        })
        validateSamples.push(performance.now() - t1)
      }
      check('impact_consumers_found', consumerCount >= 10, `Resolved ${consumerCount} transitive consumers across packages`)
      stages.impact_full = stats('impact_full', 'understand', `Full package-graph impact analysis on ${monorepoFiles}-file monorepo`, fullSamples)
      stages.impact_validate = stats('impact_validate', 'understand', `Write-scope AST validation on ${monorepoFiles}-file monorepo`, validateSamples)
    }

    // -----------------------------------------------------------------------
    // STAGE 3: Setting Up the Design Flow (service start + task.bind on 400-file monorepo)
    // -----------------------------------------------------------------------
    let monoTaskId = ''
    let monoEventId = ''
    {
      const bindSamples: number[] = []
      for (let i = 0; i < iterations; i++) {
        const t0 = performance.now()
        const task = await callCli('task.bind', {
          checkout: monorepoDir,
          trusted: true,
          baseline: false,
          brief: `Benchmark exploration setup ${i}`,
          options: { package: 'packages/ui-kit', explorer: 'storybook' },
        })
        bindSamples.push(performance.now() - t0)
        monoTaskId = task.id
        monoEventId = task.events[0].id
      }
      check('task_bind_monorepo', monoTaskId.length === 32, `Opened task ${monoTaskId.slice(0, 8)} on monorepo`)
      stages.task_bind_monorepo = stats('task_bind_monorepo', 'setup', `task.bind (capture + verify + scope) on ${monorepoFiles}-file monorepo`, bindSamples)
    }

    // -----------------------------------------------------------------------
    // STAGE 4: Preparing Parallel Design Iterations (round.reserve count=4 on monorepo)
    // -----------------------------------------------------------------------
    {
      const reserveSamples: number[] = []
      let slotDirsOk = true
      for (let i = 0; i < iterations; i++) {
        const ev = await callCli('feedback.submit', {
          taskId: monoTaskId,
          requestId: `bench-reserve-${i}`,
          text: `Explore 4 layout directions (pass ${i})`,
          count: 4,
        })
        const t0 = performance.now()
        const res = await callCli('round.reserve', {
          taskId: monoTaskId,
          eventId: ev.id,
          count: 4,
        })
        reserveSamples.push(performance.now() - t0)
        if (!Array.isArray(res.slots) || res.slots.length !== 4 || !res.slots.every((s: any) => existsSync(s.dir))) {
          slotDirsOk = false
        }
      }
      check('round_reserve_4_slots', slotDirsOk, 'All 4 isolated working copies materialized on monorepo')
      stages.round_reserve_4 = stats('round_reserve_4', 'iterate', `round.reserve (4 parallel slots) on ${monorepoFiles}-file monorepo`, reserveSamples)
    }

    // -----------------------------------------------------------------------
    // STAGE 5: Real React + Vite App Workflow: Cold Build, Warm Edit Build,
    // Parallel 4-Slot Round, State Capture Batch (8 states), Review & Lock,
    // Refresh, Patch Prepare + Verify!
    // -----------------------------------------------------------------------
    const appTask = await callCli('task.bind', {
      checkout: appRepoDir,
      trusted: true,
      baseline: false,
      story: 'auto',
      brief: 'Benchmark full React+Vite preview, capture, review, and delivery workflow',
      options: { explorer: 'app' },
    })
    const appTaskId = appTask.id
    const appEventId = appTask.events[0].id

    // 5a. Cold preview build (baseline Current: install + Vite + Chromium capture)
    let baselineRevId = appTask.revisions[0].id
    {
      const t0 = performance.now()
      const built = await callCli('preview.build', { taskId: appTaskId, revisionId: baselineRevId })
      const coldMs = performance.now() - t0
      assert.equal(built.status, 'ready')
      check('preview_build_cold', built.status === 'ready' && existsSync(built.imagePath), `Cold build produced ${built.observationId}`)
      stages.preview_build_cold = stats('preview_build_cold', 'preview', 'Cold Vite+React preview.build (install + bundle + capture)', [coldMs])
    }

    // 5b. Warm iterative preview builds (single-slot edits)
    let lastBuilt: any
    {
      const warmSamples: number[] = []
      const revEvent = await callCli('feedback.submit', {
        taskId: appTaskId,
        requestId: 'bench-warm-iters',
        text: 'Iterate on picker copy',
        count: iterations,
      })
      const reserved = await callCli('round.reserve', { taskId: appTaskId, eventId: revEvent.id, count: iterations })
      let allMatched = true
      for (let i = 0; i < iterations; i++) {
        const slot = reserved.slots[i]
        const pickerPath = join(slot.dir, 'src/Picker.jsx')
        const marker = `BenchWarmLabel${i}`
        writeFileSync(pickerPath, readFileSync(pickerPath, 'utf8').replace('Destination', marker))
        const t0 = performance.now()
        const built = await callCli('preview.build', { taskId: appTaskId, revisionId: slot.id })
        warmSamples.push(performance.now() - t0)
        assert.equal(built.status, 'pending')
        const siteAssets = join(home, 'jobs', built.attempt, 'site', 'assets')
        const js = readdirSync(siteAssets).filter(f => f.endsWith('.js')).map(f => readFileSync(join(siteAssets, f), 'utf8')).join('\n')
        if (!js.includes(marker)) allMatched = false
        lastBuilt = built
      }
      check('preview_build_warm_isolation', allMatched, `All ${iterations} warm builds reflected exact edits with zero leakage`)
      stages.preview_build_warm = stats('preview_build_warm', 'preview', 'Warm Vite+React preview.build (seal + diff + sync + bundle + capture)', warmSamples)
    }

    // 5c. Parallel 4-slot round build (1a–1d simultaneously)
    let parallelSlots: any[] = []
    let parallelBuilt: any[] = []
    {
      const parSamples: number[] = []
      let allIsolated = true
      for (let pass = 0; pass < Math.min(iterations, 2); pass++) {
        const ev = await callCli('feedback.submit', {
          taskId: appTaskId,
          requestId: `bench-parallel-4-${pass}`,
          text: `Parallel 4 alternatives pass ${pass}`,
          count: 4,
        })
        const res = await callCli('round.reserve', { taskId: appTaskId, eventId: ev.id, count: 4 })
        parallelSlots = res.slots
        for (let idx = 0; idx < 4; idx++) {
          const p = join(res.slots[idx].dir, 'src/Picker.jsx')
          writeFileSync(p, readFileSync(p, 'utf8').replace('Destination', `ParallelDir_${pass}_${idx}`))
        }
        const t0 = performance.now()
        parallelBuilt = await Promise.all(
          res.slots.map((s: any) => callCli('preview.build', { taskId: appTaskId, revisionId: s.id })),
        )
        parSamples.push(performance.now() - t0)
        for (let idx = 0; idx < 4; idx++) {
          const siteAssets = join(home, 'jobs', parallelBuilt[idx].attempt, 'site', 'assets')
          const js = readdirSync(siteAssets).filter(f => f.endsWith('.js')).map(f => readFileSync(join(siteAssets, f), 'utf8')).join('\n')
          if (!js.includes(`ParallelDir_${pass}_${idx}`)) allIsolated = false
        }
      }
      check('preview_build_parallel_4_isolation', allIsolated, 'All 4 parallel builds produced distinct verified previews')
      stages.preview_build_parallel_4 = stats('preview_build_parallel_4', 'preview', '4 concurrent preview.build calls in one round', parSamples)
    }

    // 5d. Review + Lock + Freshness check (on both app and monorepo freshness)
    let lockedRevId = parallelSlots[0].id
    {
      const reviewSamples: number[] = []
      for (let idx = 0; idx < parallelSlots.length; idx++) {
        const t0 = performance.now()
        await callCli('review.record', {
          taskId: appTaskId,
          revisionId: parallelSlots[idx].id,
          observationId: parallelBuilt[idx].observationId,
          note: `Verified parallel direction ${idx}`,
          ...(parallelBuilt[idx].screenObservationId
            ? { screenObservationId: parallelBuilt[idx].screenObservationId, screenPassed: true, screenNote: 'Screen matches' }
            : {}),
        })
        reviewSamples.push(performance.now() - t0)
      }
      // Also measure task.changes freshness check on the 400-file monorepo!
      const freshSamples: number[] = []
      for (let i = 0; i < iterations; i++) {
        const t0 = performance.now()
        const ch = await callCli('task.changes', { taskId: monoTaskId })
        freshSamples.push(performance.now() - t0)
        assert.equal(ch.changed, false)
      }
      stages.review_record = stats('review_record', 'iterate', 'review.record (freshness + evidence + editor release)', reviewSamples)
      stages.freshness_check_monorepo = stats('freshness_check_monorepo', 'iterate', `task.changes freshness scan on ${monorepoFiles}-file monorepo`, freshSamples)
    }

    // Lock direction for state canvas & delivery benchmarks (using delegated agent mode or confirm via service)
    // Re-open with delegate:'visual' or set decision via direction.lock if agent? Wait: let's check task.decision!
    // Use a separate delegated task or inspect: default task has decision='agent' when policy allows, or 'reviewer'?
    // Wait: let's check if we can lock via a delegated task, or test state.captureBatch on a delegated task!
    const delTask = await callCli('task.bind', {
      checkout: appRepoDir,
      trusted: true,
      baseline: false,
      story: 'auto',
      policy: 'reported',
      brief: 'Delegated benchmark for state canvas and delivery',
      options: { explorer: 'app' },
    })
    await callCli('decision.set', { taskId: delTask.id, decision: 'agent' })
    await callCli('preview.build', { taskId: delTask.id, revisionId: delTask.revisions[0].id })
    const delRes = await callCli('round.reserve', { taskId: delTask.id, eventId: delTask.events[0].id, count: 1 })
    const delSlot = delRes.slots[0]
    const delPicker = join(delSlot.dir, 'src/Picker.jsx')
    writeFileSync(delPicker, readFileSync(delPicker, 'utf8').replace('Destination', 'LockedDirection'))
    const delBuilt = await callCli('preview.build', { taskId: delTask.id, revisionId: delSlot.id })
    await callCli('review.record', {
      taskId: delTask.id,
      revisionId: delSlot.id,
      observationId: delBuilt.observationId,
      note: 'Approved for state canvas',
      ...(delBuilt.screenObservationId
        ? { screenObservationId: delBuilt.screenObservationId, screenPassed: true, screenNote: 'Screen matches' }
        : {}),
    })
    await callCli('direction.lock', { taskId: delTask.id, revisionId: delSlot.id, reason: 'Bench lock' })

    // -----------------------------------------------------------------------
    // STAGE 6: State Canvas Batch Capture (8 cases across viewports & themes)
    // -----------------------------------------------------------------------
    const cases = [
      { id: 'mobile-light', title: 'Mobile Light', width: 390, height: 640, theme: 'light', required: true },
      { id: 'mobile-dark', title: 'Mobile Dark', width: 390, height: 640, theme: 'dark', required: true },
      { id: 'tablet-light', title: 'Tablet Light', width: 768, height: 900, theme: 'light', required: true },
      { id: 'tablet-dark', title: 'Tablet Dark', width: 768, height: 900, theme: 'dark', required: true },
      { id: 'desktop-light', title: 'Desktop Light', width: 1280, height: 800, theme: 'light', required: true },
      { id: 'desktop-dark', title: 'Desktop Dark', width: 1280, height: 800, theme: 'dark', required: true },
      { id: 'compact-light', title: 'Compact Light', width: 320, height: 568, theme: 'light', required: true },
      { id: 'wide-dark', title: 'Wide Dark', width: 1440, height: 900, theme: 'dark', required: true },
    ]
    await callCli('state.inventory', { taskId: delTask.id, cases })
    {
      const batchSamples: number[] = []
      let batchResult: any
      for (let i = 0; i < iterations; i++) {
        const t0 = performance.now()
        batchResult = await callCli('state.captureBatch', {
          taskId: delTask.id,
          revisionId: delSlot.id,
          caseIds: cases.map(c => c.id),
        })
        batchSamples.push(performance.now() - t0)
      }
      assert.equal(batchResult.results.length, 8)
      await callCli('state.reviewBatch', {
        taskId: delTask.id,
        revisionId: delSlot.id,
        reviews: batchResult.results.map((r: any) => ({
          caseId: r.caseId,
          observationId: r.observationId,
          passed: true,
          note: 'Verified state render',
        })),
      })
      check('state_capture_batch_8', batchResult.results.length === 8, 'Captured and reviewed all 8 responsive/theme states')
      stages.capture_batch_8 = stats('capture_batch_8', 'capture', 'state.captureBatch for 8 viewports & themes in Chromium', batchSamples)
    }

    // Complete any additional auto-inventoried required cases before implementation.request
    const delStateAfterLock = await callCli('task.get', { taskId: delTask.id, watch: false })
    const allRequiredCaseIds: string[] = (delStateAfterLock.cases ?? [])
      .filter((c: any) => c.required)
      .map((c: any) => c.id)
    const remainingCases = (delStateAfterLock.cases ?? [])
      .filter((c: any) => c.required && c.status !== 'ready')
      .map((c: any) => c.id)
    if (remainingCases.length) {
      const extra = await callCli('state.captureBatch', {
        taskId: delTask.id,
        revisionId: delSlot.id,
        caseIds: remainingCases,
      })
      await callCli('state.reviewBatch', {
        taskId: delTask.id,
        revisionId: delSlot.id,
        reviews: extra.results.map((r: any) => ({
          caseId: r.caseId,
          observationId: r.observationId,
          passed: true,
          note: 'Verified auto-inventoried state',
        })),
      })
    }

    // -----------------------------------------------------------------------
    // STAGE 7: Implementation Request, Patch Prepare & Verification
    // -----------------------------------------------------------------------
    {
      const reqStart = performance.now()
      const impl = await callCli('implementation.request', {
        taskId: delTask.id,
        requestId: 'bench-impl-1',
        revisionId: delSlot.id,
        scope: { kind: 'feature', paths: ['src/Picker.jsx'] },
      })
      const implReqMs = performance.now() - reqStart
      const implEditor = await callCli('implementation.reserve', {
        taskId: delTask.id,
        requestId: 'bench-impl-1',
      })
      const implPicker = join(implEditor.dir, 'src/Picker.jsx')
      writeFileSync(implPicker, readFileSync(implPicker, 'utf8').replace('Destination', 'LockedDirection'))
      const implBuilt = await callCli('preview.build', {
        taskId: delTask.id,
        revisionId: implEditor.id,
        editorId: implEditor.editorId,
        rationale: 'Apply locked direction label',
      })
      await callCli('review.record', {
        taskId: delTask.id,
        revisionId: implEditor.id,
        observationId: implBuilt.observationId,
        note: 'Candidate matches design',
        ...(implBuilt.screenObservationId
          ? { screenObservationId: implBuilt.screenObservationId, screenPassed: true, screenNote: 'Screen matches' }
          : {}),
      })
      const candBatch = await callCli('state.captureBatch', {
        taskId: delTask.id,
        revisionId: implEditor.id,
        caseIds: allRequiredCaseIds,
      })
      await callCli('state.reviewBatch', {
        taskId: delTask.id,
        revisionId: implEditor.id,
        reviews: candBatch.results.map((r: any) => ({
          caseId: r.caseId,
          observationId: r.observationId,
          passed: true,
          note: 'Candidate state verified',
        })),
      })
      const plan = await callCli('verification.plan', {
        taskId: delTask.id,
        revisionId: delSlot.id,
        candidateId: implEditor.id,
        checks: [{
          id: 'picker-smoke',
          purpose: 'Run picker smoke test',
          cwd: '.',
          argv: ['node', '--test', 'picker.test.mjs'],
          expectedTest: 'picker.test.mjs',
        }],
      })
      const tPrep = performance.now()
      const prepared = await callCli('patch.prepare', {
        taskId: delTask.id,
        revisionId: delSlot.id,
        candidateId: implEditor.id,
        planId: plan.planId,
      })
      const prepMs = performance.now() - tPrep
      const tVer = performance.now()
      const verified = await callCli('patch.verify', {
        taskId: delTask.id,
        revisionId: delSlot.id,
        candidateId: implEditor.id,
        patchId: prepared.patchId,
        checkIds: ['picker-smoke'],
      })
      const verifyMs = performance.now() - tVer
      check('patch_verified', verified.status === 'verified', `Patch ${prepared.patchId.slice(0, 8)} verified (${impl.status})`)
      stages.deliver_prepare_verify = stats(
        'deliver_prepare_verify',
        'deliver',
        'implementation.request + patch.prepare + patch.verify',
        [implReqMs + prepMs + verifyMs],
        { implementationRequestMs: implReqMs, patchPrepareMs: prepMs, patchVerifyMs: verifyMs },
      )
    }

    // -----------------------------------------------------------------------
    // STAGE 7b: Parallel 4-Tile Refresh After Checkout Edit (task_refresh_4)
    // -----------------------------------------------------------------------
    {
      const refreshTask = await callCli('task.bind', {
        checkout: appRepoDir,
        trusted: true,
        baseline: true,
        story: 'auto',
        brief: 'Benchmark parallel 4-tile task.refresh with strict isolation',
        options: { explorer: 'app' },
      })
      const refreshTaskId = refreshTask.id
      for (let i = 0; i < 400; i++) {
        const cur = (await callCli('task.get', { taskId: refreshTaskId, watch: false })).revisions[0]
        if (cur.status === 'ready') break
        if (cur.status === 'failed') throw new Error(`Refresh baseline failed: ${cur.error}`)
        await delay(50)
      }
      const refRes = await callCli('round.reserve', {
        taskId: refreshTaskId,
        eventId: refreshTask.events[0].id,
        count: 3,
      })
      const variationMarkers = ['RefreshVar_0', 'RefreshVar_1', 'RefreshVar_2']
      for (let idx = 0; idx < 3; idx++) {
        const p = join(refRes.slots[idx].dir, 'src/Picker.jsx')
        writeFileSync(p, readFileSync(p, 'utf8').replace('Destination', variationMarkers[idx]))
      }
      const builtVars = await Promise.all(
        refRes.slots.map((s: any) => callCli('preview.build', { taskId: refreshTaskId, revisionId: s.id })),
      )
      for (let idx = 0; idx < 3; idx++) {
        await callCli('review.record', {
          taskId: refreshTaskId,
          revisionId: refRes.slots[idx].id,
          observationId: builtVars[idx].observationId,
          note: `Verified refresh variation ${idx}`,
          ...(builtVars[idx].screenObservationId
            ? { screenObservationId: builtVars[idx].screenObservationId, screenPassed: true, screenNote: 'Screen matches' }
            : {}),
        })
      }

      const refreshPasses = Math.min(iterations, 2)
      const refreshSamples: number[] = []
      let allTilesVerified = true
      const appJsxPath = join(appRepoDir, 'src/App.jsx')
      const originalAppJsx = readFileSync(appJsxPath, 'utf8')
      try {
        for (let pass = 0; pass < refreshPasses; pass++) {
          const editMarker = `Field notes RefreshPass_${pass}`
          writeFileSync(appJsxPath, originalAppJsx.replace('Field notes', editMarker))
          const t0 = performance.now()
          const refreshed = await callCli('task.refresh', { taskId: refreshTaskId })
          refreshSamples.push(performance.now() - t0)
          assert.equal(refreshed.refresh?.status, 'ready')
          const active = (refreshed.revisions ?? []).filter((r: any) => !r.superseded)
          if (active.length !== 4) {
            allTilesVerified = false
            continue
          }
          const seenVariations = new Set<string>()
          for (const rev of active) {
            if (!['ready', 'pending'].includes(rev.status) || !rev.attempt) {
              allTilesVerified = false
              continue
            }
            const siteAssets = join(home, 'jobs', rev.attempt, 'site', 'assets')
            const js = readdirSync(siteAssets)
              .filter(f => f.endsWith('.js'))
              .map(f => readFileSync(join(siteAssets, f), 'utf8'))
              .join('\n')
            if (!js.includes(editMarker)) {
              allTilesVerified = false
            }
            if (rev.label === 'Current') {
              if (!js.includes('Destination') || variationMarkers.some(m => js.includes(m))) {
                allTilesVerified = false
              }
            } else {
              const matched = variationMarkers.filter(m => js.includes(m))
              if (matched.length !== 1) {
                allTilesVerified = false
              } else {
                seenVariations.add(matched[0])
              }
            }
          }
          if (seenVariations.size !== variationMarkers.length) {
            allTilesVerified = false
          }
          if (pass + 1 < refreshPasses) {
            for (const rev of active) {
              if (rev.label === 'Current' || rev.status !== 'pending') continue
              const compObs = (rev.observations ?? []).find((o: any) => o.attempt === rev.attempt && (o.view === 'component' || !o.view))
                ?? rev.observations?.[0]
              const screenObs = (rev.observations ?? []).find((o: any) => o.attempt === rev.attempt && o.view === 'screen')
              if (compObs?.id) {
                await callCli('review.record', {
                  taskId: refreshTaskId,
                  revisionId: rev.id,
                  observationId: compObs.id,
                  note: `Verified refreshed variation ${rev.label} pass ${pass}`,
                  ...(screenObs?.id ? { screenObservationId: screenObs.id, screenPassed: true, screenNote: 'Screen matches' } : {}),
                })
              }
            }
          }
        }
      } finally {
        writeFileSync(appJsxPath, originalAppJsx)
      }
      check(
        'task_refresh_4_isolation',
        allTilesVerified,
        `All 4 tiles rebuilt with checkout edit and kept distinct variation text across ${refreshPasses} pass(es)`,
      )
      stages.task_refresh_4 = stats(
        'task_refresh_4',
        'preview',
        'Parallel 4-tile task.refresh (Current + 3 variations) after checkout edit',
        refreshSamples,
      )
    }

    // -----------------------------------------------------------------------
    // STAGE 8: CLI & MCP Agent Tool Roundtrip Overhead (15 calls each)
    // -----------------------------------------------------------------------
    {
      const cliCount = 15
      const tCli = performance.now()
      for (let i = 0; i < cliCount; i++) {
        await callCli('task.get', { taskId: appTaskId, watch: false })
      }
      const cliTotal = performance.now() - tCli
      stages.cli_roundtrip_15 = stats('cli_roundtrip_15', 'transport', `15 sequential CLI design call task.get invocations`, [cliTotal], {
        perCallMs: cliTotal / cliCount,
      })

      const mcp = new McpClient(env)
      try {
        await mcp.init()
        const mcpCount = 15
        const tMcp = performance.now()
        for (let i = 0; i < mcpCount; i++) {
          await mcp.callTool('design_task_get', { taskId: appTaskId })
        }
        const mcpTotal = performance.now() - tMcp
        check('mcp_roundtrip_ok', true, `${mcpCount} MCP tool calls succeeded (${(mcpTotal / mcpCount).toFixed(1)} ms/call)`)
        stages.mcp_roundtrip_15 = stats('mcp_roundtrip_15', 'transport', `15 sequential MCP design_task_get tool calls`, [mcpTotal], {
          perCallMs: mcpTotal / mcpCount,
        })
      } finally {
        await mcp.close()
      }
    }

    // -----------------------------------------------------------------------
    // STAGE 9: Service Telemetry & Cache Effectiveness Audit
    // -----------------------------------------------------------------------
    const logSummary = JSON.parse(await runCmd(['logs', '--summary', '--since', '1h']))
    const appEvents = JSON.parse(await runCmd(['logs', '--task', appTaskId, '--limit', '400'])).events
    const warmInstalls = appEvents.filter(
      (e: any) => e.revisionId === lastBuilt?.revisionId && e.event === 'shell.exit' && e.action === 'install',
    ).length
    const totalLogErrors = (logSummary.summary ?? []).reduce((sum: number, r: any) => sum + (r.errors ?? 0), 0)
    const totalLogDropped = (logSummary.summary ?? []).reduce((sum: number, r: any) => sum + (r.dropped ?? 0), 0)

    const wsRoot = join(home, 'cache', 'workspaces')
    let maxSlotsUsed = 0
    if (existsSync(wsRoot)) {
      for (const ws of readdirSync(wsRoot)) {
        const wsPath = join(wsRoot, ws)
        try {
          const slots = readdirSync(wsPath).filter(n => n.startsWith('slot-'))
          maxSlotsUsed = Math.max(maxSlotsUsed, slots.length)
        } catch {}
      }
    }

    check('warm_build_zero_install', warmInstalls === 0, `Warm edit build ran ${warmInstalls} package installs`)
    check('zero_service_errors', totalLogErrors === 0, `Service logged ${totalLogErrors} errors across benchmark`)

    const effectiveness = evaluateEffectiveness(checks, {
      warmBuildSkippedInstall: warmInstalls === 0,
      parallelSlotsUsed: maxSlotsUsed,
      logsErrors: totalLogErrors,
      logsDropped: totalLogDropped,
    })
    const totalWorkflowMs = round2(
      Object.values(stages).reduce((acc, s) => acc + s.medianMs, 0),
    )

    return {
      version: 1,
      timestamp: new Date().toISOString(),
      nodeVersion: process.version,
      platform: process.platform,
      arch: process.arch,
      binary,
      config: { iterations, monorepoFiles },
      stages,
      totalWorkflowMs,
      effectiveness,
      serviceLogSummary: logSummary,
    }
  } finally {
    try { execFileSync(binary, ['stop'], { env, stdio: 'pipe' }) } catch {}
    rmSync(workRoot, { recursive: true, force: true })
  }
}

export function compareReports(
  baseline: BenchmarkReport,
  current: BenchmarkReport,
  options: CompareOptions = {},
): ComparisonReport {
  const {
    targetPct,
    regressionThresholdPct = 15,
    regressionMinDeltaMs = 10,
  } = options
  const rows: StageComparison[] = []
  const addedStages: UnmatchedStage[] = []
  const missingStages: UnmatchedStage[] = []

  for (const [stage, cur] of Object.entries(current.stages)) {
    const base = baseline.stages[stage]
    if (!base) {
      addedStages.push({
        stage,
        category: cur.category,
        ms: round2(cur.medianMs),
        description: cur.description,
      })
      continue
    }
    const deltaMs = round2(cur.medianMs - base.medianMs)
    const reductionPct = base.medianMs > 0
      ? round1(((base.medianMs - cur.medianMs) / base.medianMs) * 100)
      : 0
    const speedup = cur.medianMs > 0 ? round2(base.medianMs / cur.medianMs) : Infinity
    const regressed = cur.medianMs > base.medianMs * (1 + regressionThresholdPct / 100)
      && (cur.medianMs - base.medianMs) > regressionMinDeltaMs
    rows.push({
      stage,
      category: cur.category,
      baselineMs: round2(base.medianMs),
      currentMs: round2(cur.medianMs),
      deltaMs,
      reductionPct,
      speedup,
      regressed,
      ...(targetPct !== undefined ? { metTarget: reductionPct >= targetPct } : {}),
    })
  }

  for (const [stage, base] of Object.entries(baseline.stages)) {
    if (!current.stages[stage]) {
      missingStages.push({
        stage,
        category: base.category,
        ms: round2(base.medianMs),
        description: base.description,
      })
    }
  }

  const categoryMap = new Map<StageMetric['category'], { stages: number; baselineMs: number; currentMs: number }>()
  for (const r of rows) {
    const entry = categoryMap.get(r.category) ?? { stages: 0, baselineMs: 0, currentMs: 0 }
    entry.stages += 1
    entry.baselineMs += r.baselineMs
    entry.currentMs += r.currentMs
    categoryMap.set(r.category, entry)
  }
  const categories: CategoryRollup[] = []
  for (const [category, entry] of categoryMap.entries()) {
    const baselineMs = round2(entry.baselineMs)
    const currentMs = round2(entry.currentMs)
    const deltaMs = round2(currentMs - baselineMs)
    const reductionPct = baselineMs > 0 ? round1(((baselineMs - currentMs) / baselineMs) * 100) : 0
    const speedup = currentMs > 0 ? round2(baselineMs / currentMs) : Infinity
    categories.push({
      category,
      stages: entry.stages,
      baselineMs,
      currentMs,
      deltaMs,
      reductionPct,
      speedup,
      ...(targetPct !== undefined ? { metTarget: reductionPct >= targetPct } : {}),
    })
  }

  const totalBaselineMs = round2(rows.reduce((sum, r) => sum + r.baselineMs, 0))
  const totalCurrentMs = round2(rows.reduce((sum, r) => sum + r.currentMs, 0))
  const totalDeltaMs = round2(totalCurrentMs - totalBaselineMs)
  const allCurrentTotalMs = round2(
    Object.values(current.stages).reduce((sum, s) => sum + s.medianMs, 0),
  )
  const totalReductionPct = totalBaselineMs > 0
    ? round1(((totalBaselineMs - totalCurrentMs) / totalBaselineMs) * 100)
    : 0
  const totalSpeedup = totalCurrentMs > 0
    ? round2(totalBaselineMs / totalCurrentMs)
    : Infinity
  const regressions = rows.filter(r => r.regressed)
  const stagesMeetingTarget = targetPct !== undefined
    ? rows.filter(r => r.metTarget).length
    : 0
  const overallMetTarget = targetPct !== undefined ? totalReductionPct >= targetPct : false

  return {
    rows,
    addedStages,
    missingStages,
    categories,
    regressions,
    totalBaselineMs,
    totalCurrentMs,
    totalDeltaMs,
    allCurrentTotalMs,
    totalReductionPct,
    totalSpeedup,
    ...(targetPct !== undefined ? { targetPct } : {}),
    stagesMeetingTarget,
    overallMetTarget,
  }
}

export function formatTable(
  report: BenchmarkReport,
  baseline?: BenchmarkReport,
  options: FormatOptions = {},
): string {
  const { targetPct } = options
  const lines: string[] = []
  lines.push(`\nAgentic Design Performance & Effectiveness Report (${report.timestamp})`)
  lines.push(`Node ${report.nodeVersion} · ${report.platform}/${report.arch} · iterations=${report.config.iterations} · monorepoFiles=${report.config.monorepoFiles}`)
  lines.push('')
  if (baseline) {
    const cmp = compareReports(baseline, report, { targetPct })
    if (targetPct !== undefined) {
      lines.push(`| Stage | Category | Baseline (ms) | Current (ms) | Speedup | Reduction | Target (-${targetPct}%) |`)
      lines.push('| --- | --- | ---: | ---: | ---: | ---: | :---: |')
      for (const r of cmp.rows) {
        lines.push(`| ${r.stage} | ${r.category} | ${r.baselineMs.toFixed(1)} | ${r.currentMs.toFixed(1)} | ${formatSpeedup(r.speedup)} | ${formatReduction(r.reductionPct)} | ${r.metTarget ? 'PASS' : 'MISS'} |`)
      }
      lines.push(`| **TOTAL (matched)** | **all** | **${cmp.totalBaselineMs.toFixed(1)}** | **${cmp.totalCurrentMs.toFixed(1)}** | **${formatSpeedup(cmp.totalSpeedup)}** | **${formatReduction(cmp.totalReductionPct)}** | **${cmp.overallMetTarget ? 'PASS' : 'MISS'}** |`)
    } else {
      lines.push('| Stage | Category | Baseline (ms) | Current (ms) | Speedup | Reduction |')
      lines.push('| --- | --- | ---: | ---: | ---: | ---: |')
      for (const r of cmp.rows) {
        lines.push(`| ${r.stage} | ${r.category} | ${r.baselineMs.toFixed(1)} | ${r.currentMs.toFixed(1)} | ${formatSpeedup(r.speedup)} | ${formatReduction(r.reductionPct)} |`)
      }
      lines.push(`| **TOTAL (matched)** | **all** | **${cmp.totalBaselineMs.toFixed(1)}** | **${cmp.totalCurrentMs.toFixed(1)}** | **${formatSpeedup(cmp.totalSpeedup)}** | **${formatReduction(cmp.totalReductionPct)}** |`)
    }
    if (cmp.addedStages.length > 0) {
      lines.push('')
      lines.push('New stages (not in baseline — excluded from matched total):')
      for (const s of cmp.addedStages) {
        lines.push(`  + ${s.stage} (${s.category}): ${s.ms.toFixed(1)} ms — ${s.description}`)
      }
    }
    if (cmp.missingStages.length > 0) {
      lines.push('')
      lines.push('Missing baseline stages:')
      for (const s of cmp.missingStages) {
        lines.push(`  - ${s.stage} (${s.category}): baseline ${s.ms.toFixed(1)} ms`)
      }
    }
    if (cmp.categories.length > 0) {
      lines.push('')
      lines.push('Category rollups:')
      for (const c of cmp.categories) {
        const badge = targetPct !== undefined ? ` [${c.metTarget ? 'PASS' : 'MISS'}]` : ''
        lines.push(`  ${c.category}: ${c.baselineMs.toFixed(1)} ms -> ${c.currentMs.toFixed(1)} ms (${formatSpeedup(c.speedup)}, ${formatReduction(c.reductionPct)})${badge}`)
      }
    }
    if (targetPct !== undefined) {
      lines.push('')
      lines.push(
        `Target (-${targetPct}%): ${cmp.stagesMeetingTarget}/${cmp.rows.length} matched stages met target · ` +
        `Overall ${formatReduction(cmp.totalReductionPct)} (${formatSpeedup(cmp.totalSpeedup)} speedup) — ` +
        `${cmp.overallMetTarget ? 'TARGET MET' : 'BELOW TARGET'}`,
      )
    }
  } else {
    lines.push('| Stage | Category | Median (ms) | p95 (ms) | Min (ms) | Max (ms) |')
    lines.push('| --- | --- | ---: | ---: | ---: | ---: |')
    for (const s of Object.values(report.stages)) {
      lines.push(`| ${s.stage} | ${s.category} | ${s.medianMs.toFixed(1)} | ${s.p95Ms.toFixed(1)} | ${s.minMs.toFixed(1)} | ${s.maxMs.toFixed(1)} |`)
    }
    lines.push(`| **TOTAL** | **all** | **${report.totalWorkflowMs.toFixed(1)}** | | | |`)
  }
  lines.push('')
  lines.push(`Effectiveness: ${report.effectiveness.checksPassed}/${report.effectiveness.checksTotal} checks passed (${report.effectiveness.reliabilityRate}%)`)
  lines.push(`Cache metrics: warmSkippedInstall=${report.effectiveness.cacheMetrics.warmBuildSkippedInstall}, parallelSlotsUsed=${report.effectiveness.cacheMetrics.parallelSlotsUsed}, logErrors=${report.effectiveness.cacheMetrics.logsErrors}, logDropped=${report.effectiveness.cacheMetrics.logsDropped}`)
  for (const c of report.effectiveness.details) {
    lines.push(`  ${c.passed ? '✓' : '✗'} ${c.name}: ${c.detail}`)
  }
  return lines.join('\n')
}

export function formatMarkdown(
  report: BenchmarkReport,
  baseline?: BenchmarkReport,
  options: FormatOptions = {},
): string {
  const { targetPct } = options
  const lines: string[] = []
  lines.push('# Agentic Design Performance & Effectiveness Scorecard')
  lines.push('')
  lines.push(`- **Timestamp:** ${report.timestamp}`)
  lines.push(`- **Environment:** Node ${report.nodeVersion} · ${report.platform}/${report.arch}`)
  lines.push(`- **Config:** iterations=${report.config.iterations}, monorepoFiles=${report.config.monorepoFiles}`)

  if (baseline) {
    const cmp = compareReports(baseline, report, { targetPct })
    lines.push(`- **Matched Workflow Total:** ${cmp.totalBaselineMs.toFixed(1)} ms -> ${cmp.totalCurrentMs.toFixed(1)} ms (**${formatSpeedup(cmp.totalSpeedup)}**, **${formatReduction(cmp.totalReductionPct)}**)`)
    if (cmp.addedStages.length > 0) {
      lines.push(`- **Full Suite Total (incl. ${cmp.addedStages.length} new stage(s)):** ${cmp.allCurrentTotalMs.toFixed(1)} ms`)
    }
    if (targetPct !== undefined) {
      lines.push(`- **Target (-${targetPct}%):** ${cmp.overallMetTarget ? 'PASS' : 'MISS'} (${cmp.stagesMeetingTarget}/${cmp.rows.length} matched stages met target)`)
    }
    lines.push(`- **Effectiveness:** ${report.effectiveness.checksPassed}/${report.effectiveness.checksTotal} checks passed (${report.effectiveness.reliabilityRate}%)`)
    lines.push('')

    lines.push('## Stage-by-Stage Comparison')
    lines.push('')
    if (targetPct !== undefined) {
      lines.push(`| Stage | Category | Baseline (ms) | Current (ms) | Delta (ms) | Speedup | Reduction | Target (-${targetPct}%) |`)
      lines.push('| --- | --- | ---: | ---: | ---: | ---: | ---: | :---: |')
      for (const r of cmp.rows) {
        const delta = `${r.deltaMs >= 0 ? '+' : ''}${r.deltaMs.toFixed(1)}`
        lines.push(`| \`${r.stage}\` | ${r.category} | ${r.baselineMs.toFixed(1)} | ${r.currentMs.toFixed(1)} | ${delta} | ${formatSpeedup(r.speedup)} | ${formatReduction(r.reductionPct)} | ${r.metTarget ? 'PASS' : 'MISS'} |`)
      }
      const totalDelta = `${cmp.totalDeltaMs >= 0 ? '+' : ''}${cmp.totalDeltaMs.toFixed(1)}`
      lines.push(`| **TOTAL (matched)** | **all** | **${cmp.totalBaselineMs.toFixed(1)}** | **${cmp.totalCurrentMs.toFixed(1)}** | **${totalDelta}** | **${formatSpeedup(cmp.totalSpeedup)}** | **${formatReduction(cmp.totalReductionPct)}** | **${cmp.overallMetTarget ? 'PASS' : 'MISS'}** |`)
    } else {
      lines.push('| Stage | Category | Baseline (ms) | Current (ms) | Delta (ms) | Speedup | Reduction |')
      lines.push('| --- | --- | ---: | ---: | ---: | ---: | ---: |')
      for (const r of cmp.rows) {
        const delta = `${r.deltaMs >= 0 ? '+' : ''}${r.deltaMs.toFixed(1)}`
        lines.push(`| \`${r.stage}\` | ${r.category} | ${r.baselineMs.toFixed(1)} | ${r.currentMs.toFixed(1)} | ${delta} | ${formatSpeedup(r.speedup)} | ${formatReduction(r.reductionPct)} |`)
      }
      const totalDelta = `${cmp.totalDeltaMs >= 0 ? '+' : ''}${cmp.totalDeltaMs.toFixed(1)}`
      lines.push(`| **TOTAL (matched)** | **all** | **${cmp.totalBaselineMs.toFixed(1)}** | **${cmp.totalCurrentMs.toFixed(1)}** | **${totalDelta}** | **${formatSpeedup(cmp.totalSpeedup)}** | **${formatReduction(cmp.totalReductionPct)}** |`)
    }

    if (cmp.addedStages.length > 0) {
      lines.push('')
      lines.push('### Additional Stages (Not in Baseline)')
      lines.push('')
      lines.push('| Stage | Category | Current (ms) | Description |')
      lines.push('| --- | --- | ---: | --- |')
      for (const s of cmp.addedStages) {
        lines.push(`| \`${s.stage}\` | ${s.category} | ${s.ms.toFixed(1)} | ${s.description} |`)
      }
    }

    if (cmp.missingStages.length > 0) {
      lines.push('')
      lines.push('### Missing Baseline Stages')
      lines.push('')
      lines.push('| Stage | Category | Baseline (ms) | Description |')
      lines.push('| --- | --- | ---: | --- |')
      for (const s of cmp.missingStages) {
        lines.push(`| \`${s.stage}\` | ${s.category} | ${s.ms.toFixed(1)} | ${s.description} |`)
      }
    }

    lines.push('')
    lines.push('## Category Rollups')
    lines.push('')
    if (targetPct !== undefined) {
      lines.push(`| Category | Stages | Baseline (ms) | Current (ms) | Speedup | Reduction | Target (-${targetPct}%) |`)
      lines.push('| --- | ---: | ---: | ---: | ---: | ---: | :---: |')
      for (const c of cmp.categories) {
        lines.push(`| ${c.category} | ${c.stages} | ${c.baselineMs.toFixed(1)} | ${c.currentMs.toFixed(1)} | ${formatSpeedup(c.speedup)} | ${formatReduction(c.reductionPct)} | ${c.metTarget ? 'PASS' : 'MISS'} |`)
      }
    } else {
      lines.push('| Category | Stages | Baseline (ms) | Current (ms) | Speedup | Reduction |')
      lines.push('| --- | ---: | ---: | ---: | ---: | ---: |')
      for (const c of cmp.categories) {
        lines.push(`| ${c.category} | ${c.stages} | ${c.baselineMs.toFixed(1)} | ${c.currentMs.toFixed(1)} | ${formatSpeedup(c.speedup)} | ${formatReduction(c.reductionPct)} |`)
      }
    }

    lines.push('')
    lines.push('## Regression Check')
    lines.push('')
    if (cmp.regressions.length === 0) {
      lines.push('No performance regressions detected (>15% and >10ms threshold).')
    } else {
      lines.push('| Stage | Baseline (ms) | Current (ms) | Delta (ms) | Change |')
      lines.push('| --- | ---: | ---: | ---: | ---: |')
      for (const r of cmp.regressions) {
        lines.push(`| \`${r.stage}\` | ${r.baselineMs.toFixed(1)} | ${r.currentMs.toFixed(1)} | +${r.deltaMs.toFixed(1)} | ${formatReduction(r.reductionPct)} |`)
      }
    }
  } else {
    lines.push(`- **Total Workflow Time:** ${report.totalWorkflowMs.toFixed(1)} ms`)
    lines.push(`- **Effectiveness:** ${report.effectiveness.checksPassed}/${report.effectiveness.checksTotal} checks passed (${report.effectiveness.reliabilityRate}%)`)
    lines.push('')

    lines.push('## Stage-by-Stage Results')
    lines.push('')
    lines.push('| Stage | Category | Median (ms) | p95 (ms) | Min (ms) | Max (ms) |')
    lines.push('| --- | --- | ---: | ---: | ---: | ---: |')
    for (const s of Object.values(report.stages)) {
      lines.push(`| \`${s.stage}\` | ${s.category} | ${s.medianMs.toFixed(1)} | ${s.p95Ms.toFixed(1)} | ${s.minMs.toFixed(1)} | ${s.maxMs.toFixed(1)} |`)
    }
    lines.push(`| **TOTAL** | **all** | **${report.totalWorkflowMs.toFixed(1)}** | | | |`)

    const catTotals = new Map<StageMetric['category'], { stages: number; ms: number }>()
    for (const s of Object.values(report.stages)) {
      const entry = catTotals.get(s.category) ?? { stages: 0, ms: 0 }
      entry.stages += 1
      entry.ms += s.medianMs
      catTotals.set(s.category, entry)
    }
    lines.push('')
    lines.push('## Category Rollups')
    lines.push('')
    lines.push('| Category | Stages | Median Total (ms) | Share |')
    lines.push('| --- | ---: | ---: | ---: |')
    for (const [category, entry] of catTotals.entries()) {
      const share = report.totalWorkflowMs > 0 ? (entry.ms / report.totalWorkflowMs) * 100 : 0
      lines.push(`| ${category} | ${entry.stages} | ${entry.ms.toFixed(1)} | ${share.toFixed(1)}% |`)
    }
  }

  lines.push('')
  lines.push('## Effectiveness & Cache Verification')
  lines.push('')
  lines.push(`- **Checks Passed:** ${report.effectiveness.checksPassed}/${report.effectiveness.checksTotal} (${report.effectiveness.reliabilityRate}%)`)
  lines.push(`- **Warm Build Skipped Install:** ${report.effectiveness.cacheMetrics.warmBuildSkippedInstall}`)
  lines.push(`- **Parallel Slots Used:** ${report.effectiveness.cacheMetrics.parallelSlotsUsed}`)
  lines.push(`- **Service Log Errors / Dropped:** ${report.effectiveness.cacheMetrics.logsErrors} / ${report.effectiveness.cacheMetrics.logsDropped}`)
  lines.push('')
  lines.push('| Check | Status | Detail |')
  lines.push('| --- | :---: | --- |')
  for (const c of report.effectiveness.details) {
    lines.push(`| \`${c.name}\` | ${c.passed ? 'PASS' : 'FAIL'} | ${c.detail} |`)
  }
  lines.push('')
  return lines.join('\n')
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const { values } = parseArgs({
    options: {
      save: { type: 'string' },
      compare: { type: 'string' },
      markdown: { type: 'string' },
      target: { type: 'string' },
      quick: { type: 'boolean', default: false },
      iterations: { type: 'string' },
      files: { type: 'string' },
      binary: { type: 'string', default: resolve('target/debug/design') },
      json: { type: 'boolean', default: false },
      'check-regression': { type: 'boolean', default: false },
    },
  })
  const defaultIterations = values.quick ? 1 : 3
  const defaultFiles = values.quick ? 120 : 400
  const targetPct = values.target !== undefined ? Number(values.target) : undefined
  if (targetPct !== undefined && (!Number.isFinite(targetPct) || targetPct <= 0 || targetPct > 100)) {
    throw new Error(`Invalid --target value "${values.target}": expected a number in (0, 100]`)
  }
  const report = await runBenchmarks({
    iterations: Math.max(1, Number(values.iterations) || defaultIterations),
    monorepoFiles: Math.max(40, Number(values.files) || defaultFiles),
    binary: resolve(values.binary!),
  })
  if (values.save) {
    mkdirSync(dirname(resolve(values.save)), { recursive: true })
    writeFileSync(resolve(values.save), JSON.stringify(report, null, 2) + '\n')
  }
  const baseline = values.compare ? JSON.parse(readFileSync(resolve(values.compare), 'utf8')) as BenchmarkReport : undefined
  const comparison = baseline ? compareReports(baseline, report, { targetPct }) : undefined
  if (values.markdown) {
    mkdirSync(dirname(resolve(values.markdown)), { recursive: true })
    writeFileSync(resolve(values.markdown), formatMarkdown(report, baseline, { targetPct }))
  }
  if (values.json) {
    console.log(JSON.stringify(comparison ? { report, comparison } : report, null, 2))
  } else {
    console.log(formatTable(report, baseline, { targetPct }))
  }
  if (!report.effectiveness.passed) {
    process.exitCode = 1
  }
  if (values['check-regression'] && comparison && comparison.regressions.length > 0) {
    console.error('\nPerformance regressions detected:', comparison.regressions)
    process.exitCode = 1
  }
}
