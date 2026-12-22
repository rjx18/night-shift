#!/usr/bin/env node
// Honest simulation of two independent computers pacing ONE shared provider account
// using the actual production-pace.mjs state machine (snapshot/claim/settle/admit/reserve).
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { admit, claim, settle, snapshot } from '../tools/production-pace.mjs';

const MIN = 60_000;
const HOUR = 60 * MIN;
const FIVE_HOURS = 5 * HOUR;
const SEVEN_DAYS = 7 * 24 * HOUR;

/**
 * Simulates two independent computers (Host A and Host B) sharing one upstream provider account.
 * Each host keeps its own local pacing record, probe timer (5 min), local call counter, and worker queue.
 * Neither host sees the other's state; both observe only the shared upstream rounded usage meter.
 */
export function simulateTwoComputers(opts = {}) {
  const {
    name = 'scenario',
    provider = 'claude',
    reserve5h = 5,            // 5 -> ceiling 95%, 10 -> ceiling 90%
    reserve7d = 2,
    costPerCall = 0.15,       // true percentage points consumed per admitted start
    billingLagMs = 60_000,    // delay between start admission and spend appearing on provider meter
    rounding = 'floor',       // 'floor' (standard integer %) or 'round'
    workersA = 3,
    workersB = 3,
    toolRunMs = 10_000,       // time each worker spends executing a tool before requesting next start
    startOffsetBMs = 0,       // when Host B joins (0 = from start; >0 = joins mid-window)
    probeOffsetBMs = 150_000, // stagger between Host A and Host B probe cycles (0 = synchronized)
    initialUsed = 0,          // starting 5h usage %
    priorEstimate = null,     // optional prior single-host or fleet cost/call carried from before window
    totalDurationMs = 2 * FIVE_HOURS, // simulate across a full 5h window, a reset, and a full post-reset 5h window
    stepMs = 1_000,           // 1-second discrete simulation tick
    hookTimeoutMs = 885_000,  // 900s hook - 15s margin
    maxDelay = undefined,
    minDelay = undefined,
  } = opts;

  const t0 = Date.parse('2027-02-01T00:00:00Z');
  let windowIndex = 0;
  let windowStart = t0;
  let windowReset = t0 + FIVE_HOURS;
  const weekReset = t0 + SEVEN_DAYS;

  // Shared upstream account ledger: tracks true usage and delayed billing postings.
  let trueUsed = initialUsed;
  let billedUsed = initialUsed;
  const pendingCharges = []; // { postAt, amount, win }

  const roundUsed = (val) => {
    const clamped = Math.min(100, Math.max(0, val));
    if (rounding === 'round') return Math.min(100, Math.round(clamped));
    return Math.min(100, Math.floor(clamped));
  };

  const makeConfig = (id) => ({
    id,
    auto: true,
    tune: {
      'reserve-5h': reserve5h,
      'reserve-7d': reserve7d,
      ...(maxDelay !== undefined && { 'max-delay': maxDelay }),
      ...(minDelay !== undefined && { 'min-delay': minDelay }),
    },
  });

  const makeHost = (label, workerCount, joinAt, probeStagger) => {
    const config = makeConfig(`switch-${label}`);
    const record = {};
    if (priorEstimate != null) {
      // Build a real prior window via snapshot() with >=30 starts across >=3 ticks so its carried price is credible.
      const prevReset = t0;
      const mkRaw = (used) => ({
        windows: [
          { duration: 300, used, reset: prevReset },
          { duration: 10080, used: 10, reset: weekReset },
        ],
      });
      const totalPriorCalls = Math.max(36, Math.round(15 / Math.max(0.05, priorEstimate)));
      const perStep = Math.ceil(totalPriorCalls / 4);
      const startUsed = Math.max(20, Math.round(90 - totalPriorCalls * priorEstimate));
      let meter = snapshot(provider, mkRaw(startUsed), {}, t0 - 60 * MIN, 0, 0);
      let c = 0;
      for (let k = 1; k <= 4; k++) {
        c += perStep;
        const used = Math.min(94, Math.round(startUsed + c * priorEstimate));
        meter = snapshot(provider, mkRaw(used), meter, t0 - (60 - k * 14) * MIN, c, c);
      }
      record.calls = c;
      record.meter = meter;
      record.nextRead = t0 + probeStagger;
    } else {
      record.nextRead = joinAt + probeStagger;
    }

    const workers = Array.from({ length: workerCount }, (_, i) => ({
      id: `${label}-w${i + 1}`,
      busyUntil: joinAt + i * 2_000,
      token: null,
      waitStart: null,
      retryAt: joinAt + i * 2_000,
    }));

    return {
      label,
      config,
      record,
      joinAt,
      workers,
      startsByWindow: [0, 0],
      defersByWindow: [0, 0],
      probes: 0,
      firstProbeDone: false,
    };
  };

  const hostA = makeHost('A', workersA, t0, 0);
  const hostB = makeHost('B', workersB, t0 + startOffsetBMs, probeOffsetBMs);
  const hosts = [hostA, hostB];

    // Track metrics separately for Window 0 (initial 5h) and Window 1 (right after 5h reset)
  const windowsStats = [
    { peakTrue: initialUsed, peakBilled: initialUsed, peakReported: roundUsed(initialUsed), peakAtMin: 0, crossedCeilingAtMin: null, hit100AtMin: null, startsA: 0, startsB: 0, first5mPeak: initialUsed },
    { peakTrue: 0, peakBilled: 0, peakReported: 0, peakAtMin: 0, crossedCeilingAtMin: null, hit100AtMin: null, startsA: 0, startsB: 0, first5mPeak: 0 },
  ];

  const ceiling = 100 - reserve5h;

  for (let now = t0; now < t0 + totalDurationMs; now += stepMs) {
    // 1. Handle 5-hour window reset
    if (now >= windowReset) {
      windowIndex += 1;
      windowStart = windowReset;
      windowReset = windowStart + FIVE_HOURS;
      trueUsed = 0;
      billedUsed = 0;
      pendingCharges.length = 0;
      if (!windowsStats[windowIndex]) {
        windowsStats[windowIndex] = {
          peakTrue: 0, peakBilled: 0, peakReported: 0, peakAtMin: 0,
          crossedCeilingAtMin: null, hit100AtMin: null, startsA: 0, startsB: 0, first5mPeak: 0,
        };
      }
    }

    // 2. Post any billing-lagged charges that have matured
    while (pendingCharges.length > 0 && pendingCharges[0].postAt <= now) {
      const ch = pendingCharges.shift();
      if (ch.win === windowIndex) billedUsed += ch.amount;
    }

    const stats = windowsStats[windowIndex];
    const elapsedMin = (now - windowStart) / MIN;
    if (trueUsed > stats.peakTrue) {
      stats.peakTrue = trueUsed;
      stats.peakAtMin = elapsedMin;
    }
    if (billedUsed > stats.peakBilled) stats.peakBilled = billedUsed;
    const repNow = roundUsed(billedUsed);
    if (repNow > stats.peakReported) stats.peakReported = repNow;
    if (stats.crossedCeilingAtMin === null && trueUsed > ceiling + 1e-9) {
      stats.crossedCeilingAtMin = elapsedMin;
    }
    if (stats.hit100AtMin === null && trueUsed >= 100 - 1e-9) {
      stats.hit100AtMin = elapsedMin;
    }
    if (elapsedMin <= 5 && trueUsed > stats.first5mPeak) {
      stats.first5mPeak = trueUsed;
    }

    // 3. Step each host independently
    for (const host of hosts) {
      if (now < host.joinAt) continue;

      // Has any worker arrived or waiting?
      const readyWorkers = host.workers.filter(w => now >= w.busyUntil && now >= w.retryAt);
      if (readyWorkers.length === 0) continue;

      // Refresh provider meter if due (5-min cooldown per host independently)
      if (!host.firstProbeDone || now >= (host.record.nextRead ?? 0)) {
        const probeToken = `probe-${host.label}-${now}`;
        if (claim(host.record, now, probeToken)) {
          host.firstProbeDone = true;
          host.probes += 1;
          const raw = {
            windows: [
              { duration: 300, used: roundUsed(billedUsed), reset: windowReset },
              { duration: 10080, used: 10, reset: weekReset },
            ],
          };
          settle(provider, host.record, probeToken, now, raw, null, host.config);
        }
      }

      // Run admit() for each waiting/ready worker
      for (const w of readyWorkers) {
        if (!w.token) {
          w.token = `${w.id}-${now}`;
          w.waitStart = now;
        }
        const stop = w.waitStart + hookTimeoutMs;
        const decision = admit(host.record, host.config, now, w.token, stop);

        if (decision.action === 'start') {
          w.token = null;
          w.waitStart = null;
          w.busyUntil = now + toolRunMs;
          w.retryAt = w.busyUntil;
          host.startsByWindow[windowIndex] = (host.startsByWindow[windowIndex] ?? 0) + 1;
          if (host.label === 'A') stats.startsA += 1;
          else stats.startsB += 1;

          // Charge true account usage immediately; post to upstream meter after billing lag
          trueUsed += costPerCall;
          if (billingLagMs <= 0) billedUsed += costPerCall;
          else pendingCharges.push({ postAt: now + billingLagMs, amount: costPerCall, win: windowIndex });
        } else if (decision.action === 'defer') {
          host.defersByWindow[windowIndex] = (host.defersByWindow[windowIndex] ?? 0) + 1;
          w.token = null;
          w.waitStart = null;
          // Caller backs off until quoted slot (or at least 30s) before retrying
          w.retryAt = Math.max(now + 30_000, decision.slot ?? now + 60_000);
        } else if (decision.action === 'wait') {
          // Heartbeat inside hook every 4s (or at slot/nextRead)
          w.retryAt = Math.min(decision.slot ?? now + 4_000, host.record.nextRead ?? now + 4_000, now + 4_000);
          if (w.retryAt <= now) w.retryAt = now + stepMs;
        }
      }
    }
  }

  const allPeaks = windowsStats.map(w => w.peakTrue);
  const highestTrue = Math.max(...allPeaks);
  const highestReported = Math.max(...windowsStats.map(w => w.peakReported));
  const everHit100 = windowsStats.some(w => w.hit100AtMin !== null);
  const everCrossedCeiling = windowsStats.some(w => w.crossedCeilingAtMin !== null);

  return {
    name,
    reserve5h,
    ceiling,
    costPerCall,
    billingLagMs,
    highestTrue: Number(highestTrue.toFixed(2)),
    highestReported,
    everCrossedCeiling,
    everHit100,
    windows: windowsStats.map((w, idx) => ({
      window: idx,
      peakTrue: Number(w.peakTrue.toFixed(2)),
      peakReported: w.peakReported,
      peakAtMin: Number(w.peakAtMin.toFixed(1)),
      crossedCeilingAtMin: w.crossedCeilingAtMin == null ? null : Number(w.crossedCeilingAtMin.toFixed(1)),
      hit100AtMin: w.hit100AtMin == null ? null : Number(w.hit100AtMin.toFixed(1)),
      first5mPeak: Number(w.first5mPeak.toFixed(2)),
      startsA: w.startsA,
      startsB: w.startsB,
    })),
  };
}

export function runSuite() {
  const cases = [
    {
      name: 'steady-normal-staggered (0.15/call, 3+3w, 1m lag, warm)',
      costPerCall: 0.15, billingLagMs: 60_000, workersA: 3, workersB: 3, probeOffsetBMs: 150_000, priorEstimate: 0.15,
    },
    {
      name: 'steady-normal-synced (0.15/call, 3+3w, 2m lag, warm)',
      costPerCall: 0.15, billingLagMs: 120_000, workersA: 3, workersB: 3, probeOffsetBMs: 0, priorEstimate: 0.15,
    },
    {
      name: 'heavy-calls-synced (0.50/call, 2+2w, 2m lag, warm)',
      costPerCall: 0.50, billingLagMs: 120_000, workersA: 2, workersB: 2, probeOffsetBMs: 0, priorEstimate: 0.50,
    },
    {
      name: 'very-heavy-calls-synced (1.00/call, 2+2w, 3m lag, warm)',
      costPerCall: 1.00, billingLagMs: 180_000, workersA: 2, workersB: 2, probeOffsetBMs: 0, priorEstimate: 1.00,
    },
    {
      name: 'cold-unpriced-normal (0.15/call, 3+3w, 1m lag, no prior)',
      costPerCall: 0.15, billingLagMs: 60_000, workersA: 3, workersB: 3, probeOffsetBMs: 0, priorEstimate: null,
    },
    {
      name: 'cold-unpriced-heavy (0.50/call, 2+2w, 2m lag, no prior)',
      costPerCall: 0.50, billingLagMs: 120_000, workersA: 2, workersB: 2, probeOffsetBMs: 0, priorEstimate: null,
    },
    {
      name: 'cold-second-host-joins-late (0.25/call, B joins cold at 4h15m)',
      costPerCall: 0.25, billingLagMs: 90_000, workersA: 3, workersB: 3, startOffsetBMs: 255 * MIN, probeOffsetBMs: 0, priorEstimate: null,
    },
    {
      name: 'cold-second-host-joins-late-heavy (0.50/call, B joins cold at 4h15m)',
      costPerCall: 0.50, billingLagMs: 120_000, workersA: 2, workersB: 2, startOffsetBMs: 255 * MIN, probeOffsetBMs: 0, priorEstimate: null,
    },
    {
      name: 'cold-second-host-joins-late-1pt (1.00/call, B joins cold at 4h15m)',
      costPerCall: 1.00, billingLagMs: 120_000, workersA: 2, workersB: 2, startOffsetBMs: 255 * MIN, probeOffsetBMs: 0, priorEstimate: null,
    },
    {
      name: 'burst-high-lag-near-ceiling (0.40/call, 3+3w, 4m lag, warm)',
      costPerCall: 0.40, billingLagMs: 240_000, workersA: 3, workersB: 3, probeOffsetBMs: 0, priorEstimate: 0.40,
    },
  ];

  const results = [];
  for (const reserve5h of [5, 10]) {
    for (const c of cases) {
      results.push(simulateTwoComputers({ ...c, reserve5h }));
    }
  }
  return results;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const results = runSuite();
  for (const r of [5, 10]) {
    const group = results.filter(x => x.reserve5h === r);
    const worst = group.reduce((a, b) => (b.highestTrue > a.highestTrue ? b : a));
    console.log(`\n=== Two-computer shared-account simulation · reserve-5h = ${r} (ceiling ${100 - r}%) ===`);
    for (const row of group) {
      const w0 = row.windows[0];
      const w1 = row.windows[1];
      const status = row.everHit100 ? 'HIT 100%' : row.everCrossedCeiling ? 'OVER CEILING' : 'UNDER CEILING';
      console.log(`  [${status.padEnd(13)}] ${row.name}`);
      console.log(`    Win0 (initial 5h): peak ${w0.peakTrue.toFixed(2)}% (rep ${w0.peakReported}%) at ${w0.peakAtMin}m · first 5m ${w0.first5mPeak.toFixed(2)}% · starts A=${w0.startsA}, B=${w0.startsB}`);
      console.log(`    Win1 (after reset): peak ${w1.peakTrue.toFixed(2)}% (rep ${w1.peakReported}%) at ${w1.peakAtMin}m · first 5m ${w1.first5mPeak.toFixed(2)}% · starts A=${w1.startsA}, B=${w1.startsB}`);
    }
    console.log(`  --> Highest true usage across all scenarios (reserve ${r}): ${worst.highestTrue.toFixed(2)}% (${worst.name})`);
  }
}
