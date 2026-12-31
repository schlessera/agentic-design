import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import {
  compareReports,
  evaluateEffectiveness,
  formatMarkdown,
  formatTable,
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
})
