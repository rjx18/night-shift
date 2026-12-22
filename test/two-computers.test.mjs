import test from 'node:test';
import assert from 'node:assert/strict';
import { runSuite, simulateTwoComputers } from '../scripts/sim-two-computers.mjs';

test('two-computer simulation: calibrated hosts stay under 100% across a full 5h window and after reset', () => {
  for (const reserve5h of [5, 10]) {
    const steady = simulateTwoComputers({
      name: 'steady',
      reserve5h,
      costPerCall: 0.15,
      billingLagMs: 120_000,
      workersA: 3,
      workersB: 3,
      probeOffsetBMs: 0,
      priorEstimate: 0.15,
    });
    assert.equal(steady.everHit100, false, `reserve ${reserve5h} should not hit 100% in steady state`);
    assert.ok(steady.windows[1].first5mPeak < 5, `post-reset 5m peak should stay bounded: ${steady.windows[1].first5mPeak}`);
    assert.ok(steady.highestTrue <= (100 - reserve5h) + 2.0, `unexpected overshoot: ${steady.highestTrue}`);
  }
});

test('two-computer simulation: 10-point reserve leaves materially more headroom than 5-point reserve', () => {
  const r5 = simulateTwoComputers({ reserve5h: 5, costPerCall: 0.40, billingLagMs: 240_000, workersA: 3, workersB: 3, probeOffsetBMs: 0, priorEstimate: 0.40 });
  const r10 = simulateTwoComputers({ reserve5h: 10, costPerCall: 0.40, billingLagMs: 240_000, workersA: 3, workersB: 3, probeOffsetBMs: 0, priorEstimate: 0.40 });
  assert.ok(r10.highestTrue < r5.highestTrue - 3.5, `expected r10 (${r10.highestTrue}) well below r5 (${r5.highestTrue})`);
  assert.equal(r5.everHit100, false);
  assert.equal(r10.everHit100, false);
});

test('two-computer simulation honestly surfaces the cold unpriced late-joiner heavy-call overrun', () => {
  const coldHeavy = simulateTwoComputers({
    reserve5h: 5,
    costPerCall: 1.00,
    billingLagMs: 120_000,
    workersA: 2,
    workersB: 2,
    startOffsetBMs: 255 * 60_000,
    probeOffsetBMs: 0,
    priorEstimate: null,
  });
  // Unpriced host B joining late on 1pt/call turns burns 30 starts before its first 5m refresh, hitting 100%.
  assert.equal(coldHeavy.everHit100, true);
  // Once calibrated, the post-reset window stays safely under 100%.
  assert.equal(coldHeavy.windows[1].hit100AtMin, null);
  assert.ok(coldHeavy.windows[1].peakTrue < 97);
});

test('full two-computer suite runs deterministically for both 5-point and 10-point reserves', () => {
  const rows = runSuite();
  assert.equal(rows.filter(r => r.reserve5h === 5).length, 10);
  assert.equal(rows.filter(r => r.reserve5h === 10).length, 10);
  // Every post-reset window across all 10 scenarios for both reserves stays below 100%.
  for (const row of rows) {
    assert.equal(row.windows[1].hit100AtMin, null, `post-reset window unexpectedly hit 100%: ${row.name} (r=${row.reserve5h})`);
  }
});
