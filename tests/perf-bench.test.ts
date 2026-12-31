import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import {
  compareReports,
  countWarmInstallEvents,
  evaluateEffectiveness,
  formatMarkdown,
  formatTable,
  isPackageInstallEvent,
  parseBenchArgs,
  rankSlowestStages,
  stats,
  type BenchmarkReport,
  type StageMetric,
} from '../scripts/perf-bench.ts'

function makeReport(
  stages: Record<string, StageMetric>,
  overrides: Partial<BenchmarkReport> = {},
): BenchmarkReport {
  const totalWorkflowMs = Math.round(
    Object.values(stages).reduce((sum, s) => sum + s.medianMs, 0) * 100,
  ) / 100
  return {
    version: 1,
    timestamp: '2026-01-01T00:00:00.000Z',
    nodeVersion: 'v22.18.0',
    platform: 'linux',
    arch: 'x64',
    binary: '/tmp/design',
    config: { iterations: 3, monorepoFiles: 400 },
    stages,
    totalWorkflowMs,
    effectiveness: evaluateEffectiveness(
      [
        { name: 'warm_build_zero_install', passed: true, detail: '0 installs' },
        { name: 'zero_service_errors', passed: true, detail: '0 errors' },
      ],
      {
        warmBuildSkippedInstall: true,
        parallelSlotsUsed: 4,
        logsErrors: 0,
        logsDropped: 0,
      },
    ),
    serviceLogSummary: { matched: 10, summary: [] },
    ...overrides,
  }
}

describe('perf-bench stats()', () => {
  test('computes median, p95, min, max, and rounding for odd and even sample counts', () => {
    const odd = stats('discover_cli', 'explore', 'CLI discovery', [30.126, 10.004, 20.555])
    assert.equal(odd.medianMs, 20.56)
    assert.equal(odd.minMs, 10)
    assert.equal(odd.maxMs, 30.13)
    assert.equal(odd.p95Ms, 30.13)
    assert.deepEqual(odd.samplesMs, [30.13, 10, 20.56])
    assert.equal('substeps' in odd, false)

    const even = stats(
      'impact_full',
      'understand',
      'Impact analysis',
      [10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110, 120, 130, 140, 150, 160, 170, 180, 190, 200],
      { parseMs: 12.3456, graphMs: 8.111 },
    )
    assert.equal(even.medianMs, 105)
    assert.equal(even.p95Ms, 190)
    assert.equal(even.minMs, 10)
    assert.equal(even.maxMs, 200)
    assert.deepEqual(even.substeps, { parseMs: 12.35, graphMs: 8.11 })
  })

  test('rejects empty sample arrays', () => {
    assert.throws(() => stats('empty_stage', 'explore', 'Empty', []), /at least one sample/)
  })
})

describe('perf-bench evaluateEffectiveness()', () => {
  test('scores passing and partially failing effectiveness checks accurately', () => {
    const cacheMetrics = {
      warmBuildSkippedInstall: true,
      parallelSlotsUsed: 4,
      logsErrors: 0,
      logsDropped: 0,
    }
    const passing = evaluateEffectiveness(
      [
        { name: 'a', passed: true, detail: 'ok' },
        { name: 'b', passed: true, detail: 'ok' },
      ],
      cacheMetrics,
    )
    assert.equal(passing.passed, true)
    assert.equal(passing.checksTotal, 2)
    assert.equal(passing.checksPassed, 2)
    assert.equal(passing.reliabilityRate, 100)
    assert.deepEqual(passing.cacheMetrics, cacheMetrics)

    const failing = evaluateEffectiveness(
      [
        { name: 'a', passed: true, detail: 'ok' },
        { name: 'b', passed: false, detail: 'leak detected' },
        { name: 'c', passed: true, detail: 'ok' },
      ],
      { ...cacheMetrics, logsErrors: 2 },
    )
    assert.equal(failing.passed, false)
    assert.equal(failing.checksTotal, 3)
    assert.equal(failing.checksPassed, 2)
    assert.equal(failing.reliabilityRate, 66.67)
    assert.equal(failing.cacheMetrics.logsErrors, 2)
  })
})

describe('perf-bench compareReports()', () => {
  test('compares matched stages, preserves matched total when new stages are added, and computes category rollups', () => {
    const baseline = makeReport({
      discover_cli: stats('discover_cli', 'explore', 'CLI discover', [500]),
      discover_ts: stats('discover_ts', 'explore', 'TS discover', [300]),
      preview_build_warm: stats('preview_build_warm', 'preview', 'Warm build', [2000]),
      mcp_roundtrip_15: stats('mcp_roundtrip_15', 'transport', 'MCP 15', [1000]),
    })
    const current = makeReport({
      discover_cli: stats('discover_cli', 'explore', 'CLI discover', [50]),
      discover_ts: stats('discover_ts', 'explore', 'TS discover', [60]),
      preview_build_warm: stats('preview_build_warm', 'preview', 'Warm build', [300]),
      mcp_roundtrip_15: stats('mcp_roundtrip_15', 'transport', 'MCP 15', [150]),
      // Added stage not present in earlier baseline must NOT distort matched totals!
      task_refresh_4: stats('task_refresh_4', 'preview', 'Parallel 4-tile refresh', [950]),
    })

    const cmp = compareReports(baseline, current, { targetPct: 80 })
    assert.equal(cmp.rows.length, 4)
    assert.equal(cmp.addedStages.length, 1)
    assert.equal(cmp.addedStages[0].stage, 'task_refresh_4')
    assert.equal(cmp.addedStages[0].ms, 950)
    assert.equal(cmp.missingStages.length, 0)

    // Baseline matched sum = 500 + 300 + 2000 + 1000 = 3800
    // Current matched sum  = 50 + 60 + 300 + 150 = 560 (excludes task_refresh_4 = 950)
    assert.equal(cmp.totalBaselineMs, 3800)
    assert.equal(cmp.totalCurrentMs, 560)
    assert.equal(cmp.allCurrentTotalMs, 1510)
    assert.equal(cmp.totalDeltaMs, -3240)
    assert.equal(cmp.totalReductionPct, 85.3)
    assert.equal(cmp.totalSpeedup, 6.79)
    assert.equal(cmp.overallMetTarget, true)
    assert.equal(cmp.stagesMeetingTarget, 4)
    assert.equal(cmp.regressions.length, 0)

    // Verify category rollups
    assert.deepEqual(
      cmp.categories.map(c => ({
        category: c.category,
        stages: c.stages,
        baselineMs: c.baselineMs,
        currentMs: c.currentMs,
        reductionPct: c.reductionPct,
        metTarget: c.metTarget,
      })),
      [
        { category: 'explore', stages: 2, baselineMs: 800, currentMs: 110, reductionPct: 86.3, metTarget: true },
        { category: 'preview', stages: 1, baselineMs: 2000, currentMs: 300, reductionPct: 85, metTarget: true },
        { category: 'transport', stages: 1, baselineMs: 1000, currentMs: 150, reductionPct: 85, metTarget: true },
      ],
    )
  })

  test('detects significant regressions while ignoring tiny noise under the delta floor', () => {
    const baseline = makeReport({
      tiny_fast: stats('tiny_fast', 'transport', 'Very fast op', [5]),
      minor_jitter: stats('minor_jitter', 'iterate', 'Minor variance', [100]),
      real_regression: stats('real_regression', 'preview', 'Warm build', [200]),
      removed_stage: stats('removed_stage', 'setup', 'Old stage', [150]),
    })
    const current = makeReport({
      // +60% relative, but only +3ms (<10ms delta floor) -> NOT a regression
      tiny_fast: stats('tiny_fast', 'transport', 'Very fast op', [8]),
      // +12% relative (<15% threshold) -> NOT a regression
      minor_jitter: stats('minor_jitter', 'iterate', 'Minor variance', [112]),
      // +30% relative and +60ms (>15% and >10ms) -> REGRESSION
      real_regression: stats('real_regression', 'preview', 'Warm build', [260]),
    })

    const cmp = compareReports(baseline, current, { targetPct: 80 })
    assert.equal(cmp.regressions.length, 1)
    assert.equal(cmp.regressions[0].stage, 'real_regression')
    assert.equal(cmp.regressions[0].deltaMs, 60)
    assert.equal(cmp.regressions[0].reductionPct, -30)
    assert.equal(cmp.regressions[0].metTarget, false)
    assert.equal(cmp.overallMetTarget, false)
    assert.equal(cmp.missingStages.length, 1)
    assert.equal(cmp.missingStages[0].stage, 'removed_stage')
    // Matched total excludes removed_stage (150): 5 + 100 + 200 = 305 vs 8 + 112 + 260 = 380
    assert.equal(cmp.totalBaselineMs, 305)
    assert.equal(cmp.totalCurrentMs, 380)
  })
})

describe('perf-bench formatTable() and formatMarkdown()', () => {
  const baseline = makeReport({
    discover_cli: stats('discover_cli', 'explore', 'CLI discover', [400]),
    preview_build_warm: stats('preview_build_warm', 'preview', 'Warm build', [1000]),
    review_record: stats('review_record', 'iterate', 'Review record', [100]),
  })
  const current = makeReport({
    discover_cli: stats('discover_cli', 'explore', 'CLI discover', [40]),
    preview_build_warm: stats('preview_build_warm', 'preview', 'Warm build', [180]),
    review_record: stats('review_record', 'iterate', 'Review record', [140]),
    task_refresh_4: stats('task_refresh_4', 'preview', 'Parallel 4-tile refresh', [620]),
  })

  test('formatTable renders standalone and comparison tables with target status and new stages', () => {
    const standalone = formatTable(current)
    assert.match(standalone, /Median \(ms\)/)
    assert.match(standalone, /task_refresh_4/)
    assert.match(standalone, /Effectiveness: 2\/2 checks passed \(100%\)/)

    const compared = formatTable(current, baseline, { targetPct: 80 })
    assert.match(compared, /Target \(-80%\)/)
    assert.match(compared, /\| discover_cli \| explore \| 400\.0 \| 40\.0 \| 10\.00x \| -90\.0% \| PASS \|/)
    assert.match(compared, /\| review_record \| iterate \| 100\.0 \| 140\.0 \| 0\.71x \| \+40\.0% \| MISS \|/)
    assert.doesNotMatch(compared, /--\d/)
    assert.match(compared, /TOTAL \(matched\)/)
    assert.match(compared, /New stages \(not in baseline/)
    assert.match(compared, /\+ task_refresh_4 \(preview\): 620\.0 ms/)
    assert.match(compared, /Target \(-80%\): 2\/3 matched stages met target/)
  })

  test('formatMarkdown exports complete scorecard with before/after table, rollups, effectiveness, and regressions', () => {
    const standaloneMd = formatMarkdown(current)
    assert.match(standaloneMd, /^# Agentic Design Performance & Effectiveness Scorecard/)
    assert.match(standaloneMd, /## Stage-by-Stage Results/)
    assert.match(standaloneMd, /## Category Rollups/)
    assert.match(standaloneMd, /## Effectiveness & Cache Verification/)

    const comparedMd = formatMarkdown(current, baseline, { targetPct: 80 })
    assert.match(comparedMd, /## Stage-by-Stage Comparison/)
    assert.match(comparedMd, /### Additional Stages \(Not in Baseline\)/)
    assert.match(comparedMd, /`task_refresh_4`/)
    assert.match(comparedMd, /## Category Rollups/)
    assert.match(comparedMd, /## Regression Check/)
    assert.match(comparedMd, /`review_record` \| 100\.0 \| 140\.0 \| \+40\.0 \| \+40\.0%/)
    assert.match(comparedMd, /\| `warm_build_zero_install` \| PASS \| 0 installs \|/)
  })

  test('formatTable and formatMarkdown render top-N slowest stages when --top or config.all is enabled', () => {
    const allReport = makeReport(
      {
        discover_cli: stats('discover_cli', 'explore', 'CLI discover', [40]),
        storybook_cold: stats('storybook_cold', 'preview', 'Cold Storybook build', [4500]),
        histoire_cold: stats('histoire_cold', 'preview', 'Cold Histoire build', [3200]),
        artifact_export_png_4: stats('artifact_export_png_4', 'export', '4-tile PNG export', [860]),
      },
      { config: { iterations: 1, monorepoFiles: 120, all: true } },
    )

    const tableAuto = formatTable(allReport)
    assert.match(tableAuto, /all=true/)
    assert.match(tableAuto, /Top 4 slowest stages:/)
    assert.match(tableAuto, /1\. storybook_cold \(preview\): 4500\.0 ms/)
    assert.match(tableAuto, /2\. histoire_cold \(preview\): 3200\.0 ms/)

    const tableTop2 = formatTable(allReport, undefined, { top: 2 })
    assert.match(tableTop2, /Top 2 slowest stages:/)
    assert.match(tableTop2, /1\. storybook_cold/)
    assert.match(tableTop2, /2\. histoire_cold/)
    assert.doesNotMatch(tableTop2, /3\. artifact_export_png_4/)

    const mdAuto = formatMarkdown(allReport)
    assert.match(mdAuto, /iterations=1, monorepoFiles=120, all=true/)
    assert.match(mdAuto, /## Top 4 Slowest Stages/)
    assert.match(mdAuto, /\| 1 \| `storybook_cold` \| preview \| 4500\.0 \| 4500\.0 \| 52\.3% \|/)
    assert.match(mdAuto, /\| 3 \| `artifact_export_png_4` \| export \| 860\.0 \| 860\.0 \| 10\.0% \|/)

    const defaultTable = formatTable(current)
    assert.doesNotMatch(defaultTable, /Top \d+ slowest stages:/)
    const defaultMd = formatMarkdown(current)
    assert.doesNotMatch(defaultMd, /## Top \d+ Slowest Stages/)
  })
})

describe('perf-bench parseBenchArgs()', () => {
  test('parses defaults, --quick, --all/--explorers alias, --top, and validates invalid values', () => {
    const defaults = parseBenchArgs([])
    assert.equal(defaults.quick, false)
    assert.equal(defaults.all, false)
    assert.equal(defaults.top, undefined)
    assert.equal(defaults.iterations, 3)
    assert.equal(defaults.monorepoFiles, 400)
    assert.equal(defaults.json, false)
    assert.equal(defaults.checkRegression, false)

    // --quick must stay fast and MUST NOT enable --all unless explicitly passed
    const quickOnly = parseBenchArgs(['--quick'])
    assert.equal(quickOnly.quick, true)
    assert.equal(quickOnly.all, false)
    assert.equal(quickOnly.top, undefined)
    assert.equal(quickOnly.iterations, 1)
    assert.equal(quickOnly.monorepoFiles, 120)

    const allMode = parseBenchArgs(['--all'])
    assert.equal(allMode.all, true)
    assert.equal(allMode.top, 10)
    assert.equal(allMode.iterations, 3)

    const explorersAlias = parseBenchArgs(['--explorers', '--quick', '--top', '5'])
    assert.equal(explorersAlias.all, true)
    assert.equal(explorersAlias.quick, true)
    assert.equal(explorersAlias.top, 5)
    assert.equal(explorersAlias.iterations, 1)
    assert.equal(explorersAlias.monorepoFiles, 120)

    const explicitTop = parseBenchArgs(['--top', '7', '--target', '80', '--check-regression'])
    assert.equal(explicitTop.all, false)
    assert.equal(explicitTop.top, 7)
    assert.equal(explicitTop.targetPct, 80)
    assert.equal(explicitTop.checkRegression, true)

    assert.throws(() => parseBenchArgs(['--top', '0']), /Invalid --top/)
    assert.throws(() => parseBenchArgs(['--top', 'abc']), /Invalid --top/)
    assert.throws(() => parseBenchArgs(['--top', '2.5']), /Invalid --top/)
    assert.throws(() => parseBenchArgs(['--target', '0']), /Invalid --target/)
    assert.throws(() => parseBenchArgs(['--target', '101']), /Invalid --target/)
  })
})

describe('perf-bench multi-package-manager install detection', () => {
  test('isPackageInstallEvent detects installs across npm, bun, pnpm, yarn, and custom */install ops', () => {
    for (const op of ['npm/install', 'npm/ci', 'bun/install', 'pnpm/install', 'yarn/install', 'deno/install']) {
      assert.equal(
        isPackageInstallEvent({ event: 'shell.exit', op }),
        true,
        `expected ${op} to be detected as an install`,
      )
    }
    // Fallback when op is omitted and only action is present
    assert.equal(isPackageInstallEvent({ event: 'shell.exit', command: 'bun', action: 'install' }), true)
    assert.equal(isPackageInstallEvent({ event: 'shell.exit', command: 'npm', action: 'ci' }), true)

    // Non-install events must never be flagged
    assert.equal(isPackageInstallEvent({ event: 'shell.exit', op: 'vite/build', action: 'build' }), false)
    assert.equal(isPackageInstallEvent({ event: 'shell.exit', op: 'storybook/build', action: 'build' }), false)
    assert.equal(isPackageInstallEvent({ event: 'shell.exit', op: 'histoire/build', action: 'build' }), false)
    assert.equal(isPackageInstallEvent({ event: 'shell.exit', command: 'node', action: 'preview' }), false)
    assert.equal(isPackageInstallEvent({ event: 'api.request', op: 'bun/install' }), false)
    assert.equal(isPackageInstallEvent(null), false)
    assert.equal(isPackageInstallEvent(undefined), false)
  })

  test('countWarmInstallEvents counts only install events belonging to target warm revisions', () => {
    const events = [
      // Cold baseline build running bun install -> excluded (not a warm revision)
      { event: 'shell.exit', revisionId: 'rev-cold', command: 'bun', action: 'install', op: 'bun/install' },
      // Warm build 1 ran only vite build -> not an install
      { event: 'shell.exit', revisionId: 'rev-warm-1', command: 'vite', action: 'build', op: 'vite/build' },
      // Warm build 2 erroneously ran bun install -> counted!
      { event: 'shell.exit', revisionId: 'rev-warm-2', command: 'bun', action: 'install', op: 'bun/install' },
      // Warm build 3 erroneously ran pnpm install -> counted!
      { event: 'shell.exit', revisionId: 'rev-warm-3', command: 'pnpm', action: 'install', op: 'pnpm/install' },
      // Warm build 4 erroneously ran npm ci -> counted!
      { event: 'shell.exit', revisionId: 'rev-warm-4', command: 'npm', action: 'ci', op: 'npm/ci' },
    ]
    assert.equal(countWarmInstallEvents(events, ['rev-warm-1']), 0)
    assert.equal(countWarmInstallEvents(events, ['rev-warm-1', 'rev-warm-2']), 1)
    assert.equal(countWarmInstallEvents(events, ['rev-warm-1', 'rev-warm-2', 'rev-warm-3', 'rev-warm-4']), 3)
  })
})

describe('perf-bench rankSlowestStages()', () => {
  test('ranks stages descending by medianMs with deterministic tie-breaking and share percentages', () => {
    const report = makeReport({
      fast_op: stats('fast_op', 'transport', 'Fast op', [50]),
      tie_b: stats('tie_b', 'export', 'Tie B', [200]),
      tie_a: stats('tie_a', 'preview', 'Tie A', [200]),
      slowest: stats('slowest', 'preview', 'Slowest op', [550]),
    })
    const top3 = rankSlowestStages(report, 3)
    assert.deepEqual(
      top3.map(r => ({ rank: r.rank, stage: r.stage, medianMs: r.medianMs, sharePct: r.sharePct })),
      [
        { rank: 1, stage: 'slowest', medianMs: 550, sharePct: 55 },
        { rank: 2, stage: 'tie_a', medianMs: 200, sharePct: 20 },
        { rank: 3, stage: 'tie_b', medianMs: 200, sharePct: 20 },
      ],
    )
    assert.throws(() => rankSlowestStages(report, 0), /positive integer/)
  })
})
