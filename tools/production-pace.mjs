#!/usr/bin/env node
// Project-local multi-provider quota pacing (Night Shift).
import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process';
import { writeSync, closeSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { promisify } from 'node:util';
import { createInterface } from 'node:readline';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { randomUUID, createHash } from 'node:crypto';

const [mode = '30', value, extra] = process.argv.slice(2);
const hook = mode === 'hook';
const probes = { codex, claude, gemini };
const providers = Object.keys(probes);
const root = fileURLToPath(new URL('../', import.meta.url));
const started = Date.now();
// Timeout travels with the cached hook command. A process that still has the
// previous 55s command must never assume the timeout from a newer file on disk.
const hostSeconds = hook && extra === '900' ? 900 : 55;
const hookBudgetMs = hostSeconds * 1000 - 15_000;
const deadline = started + hookBudgetMs;
const leaseMs = 12_000; // renewed only by a live waiting hook
const heartbeatMs = 4_000;

const probeMs = 10_000;
const lockMs = 1800;
function formatter() {
  const tz = process.env.NIGHT_SHIFT_TZ || undefined;
  return new Intl.DateTimeFormat('en-GB', {
    ...(tz ? { timeZone: tz } : {}),
    day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit', timeZoneName: 'short',
  });
}
const stamp = ms => formatter().format(Math.ceil(ms / 1000) * 1000);
const labels = { 300: '5h', 10080: '7d' };
const ceilings = { 300: 95, 10080: 98 };
const refreshMs = 5 * 60_000;
const maxAgeMs = 2 * refreshMs;
const historyMs = 30 * 60_000;
const settleMs = 2 * refreshMs; // 10 min across >=2 fresh non-rising probes
const settleProbes = 2;
const priorCap = 12;            // bounded prior starts carried across resets
const legacyPriorCap = 4;       // bounded prior weight for aged v1 multi-call estimates
const handoffMs = 30 * 60_000;
const defaultGapMs = 5000;
const spanPoints = 3;           // a recent price needs this many points of rise, over this many separate ticks
const spanStarts = 30;          // and at least this many admitted starts, so a few calls never price the fleet
const tickCap = 32;             // rise points kept per window
const creditSpanStarts = 6;     // P06: a recent credit price needs this many paid starts, over at least three readings
const creditTickCap = 96;       // P06: credit readings kept (unchanged ones are not added, so idle never erases them)
const startsCap = 200;          // compact local admissions kept for observed gaps: time and session tag only
const workerGapMs = 5 * 60_000; // aim: under five minutes between one worker's successive starts
const fallbackKeys = ['claude', 'gemini']; // P13: providers that continue at last pace on failed reads (Codex keeps strict holds to protect credits)
const blindStopMargin = 5;        // P13: wait for a reading or reset when blind estimate comes within 5 points of limit
const coldStepCost = { claude: 0.2, gemini: 0.5 }; // P13: conservative cost/step when starting with nothing saved
const lagKeys = ['gemini'];      // P09: providers whose spans charge a quiet rise only inside one turn of the last start
const turnLagMs = 30 * 60_000 + settleMs; // P09: an agy turn's 30-minute wall deadline, then the billing settle
const resetDrop = 10;             // P12: a weekly fall this large, read twice, is a claimed reset (with a target set)
const settingKeys = ['target', 'reserve-5h', 'reserve-7d', 'min-delay', 'max-delay', 'weekly'];
const burnMinMs = 14.5 * 60_000;  // P13: shortest 15-20 min lookback on the provider meter
const burnTargetMs = 15 * 60_000; // P13: preferred 15-min lookback inside 15-20 min for crisp response
const burnMaxMs = 35 * 60_000;    // P13: ignore pre-idle readings older than 35 min
const catchupMs = 18 * 60_000;    // P13: smooth catch-up time constant (~30 min to rejoin even line on 5h)
const burnSignalPts = 0.85;       // P13: expected points over 15m lookback (>=3.4%/h) so slow 7d windows avoid integer rounding noise
const paceGain = 0.55;            // P13: smooth feedback gain per 5-min reading (stable even with 2 computers)
const paceScaleMax = 20;          // P13: upper clamp on feedback scale (e.g. heavy second-computer load)
const lastPointsGuard = 5;        // P13: in the last 5 points, never spend faster than the even pace
const defaultStepMaxGapMs = 60_000; // P13: default longest wait between steps (60 s) before the last 5 points
const minHighStepCount = 10;      // P13: minimum local steps in a probe interval before raising our step price
const minHighStepRatePerMin = 2.0; // P13: minimum local step rate (steps/min) before raising our step price
const burstWindowMs = 2000;       // P13: coalesce parallel PreToolUse calls from one session into one step
const defaultCallsPerStep = 1.5;  // P13: measured calls/step when migrating saved per-call prices
const stepHistoryCap = 60;        // P13: keep up to 5 h of meter samples for own-cost vs outside-use separation
const batchSessionTtlMs = 24 * 60 * 60_000; // P13: remember sessions that fire PostToolBatch
let workerTag = '';
let hookMeta = { event: '', toolUseId: '', toolIds: [], batchSize: 1 };
let dir;

async function codex(signal) {
  // Ask the signed-in app server; no model turn, credit redemption or user profile query.
  const server = spawn('codex', ['app-server', '--stdio'], { stdio: ['pipe', 'pipe', 'ignore'] });
  const lines = createInterface({ input: server.stdout });
  const stop = () => server.kill('SIGKILL');
  signal.addEventListener('abort', stop, { once: true });
  const send = (request) => server.stdin.write(JSON.stringify(request) + '\n');
  server.stdin.on('error', () => server.kill());
  server.on('error', () => lines.close());
  try {
    send({ id: 1, method: 'initialize', params: {
      clientInfo: { name: 'night_shift_pace', title: 'Night Shift pacing', version: '1.0' },
    } });
    for await (const line of lines) {
      const msg = JSON.parse(line);
      if (msg.error && [1, 2].includes(msg.id)) break;
      if (msg.id === 1) {
        send({ method: 'initialized' });
        send({ id: 2, method: 'account/rateLimits/read', params: { excludeResetCreditDetails: true } });
      } else if (msg.id === 2) {
        const bucket = msg.result.rateLimitsByLimitId?.codex ?? msg.result.rateLimits;
        if (!bucket || (bucket.limitId && bucket.limitId !== 'codex')) break;
        const windows = [bucket.primary, bucket.secondary].filter(Boolean).map(w => ({
          duration: w.windowDurationMins, used: w.usedPercent, reset: w.resetsAt * 1000,
        }));
        return { windows, credits: bucket.credits };
      }
    }
    throw new Error('Codex rate limits unavailable');
  } finally {
    signal.removeEventListener('abort', stop);
    lines.close();
    server.stdin.end();
    server.stdout.destroy();
    if (server.exitCode === null) {
      const guard = setTimeout(() => server.kill('SIGKILL'), 1000);
      server.once('close', () => clearTimeout(guard));
    }
  }
}

// Claude's fallback weekly boundary when resets_at is omitted is Saturday 00:00 UTC.
// Prefer explicit provider timestamps, and never roll an expired sample forward.
export function claudeWindows(limits, now) {
  const saturday = new Date(now);
  saturday.setUTCHours(0, 0, 0, 0);
  saturday.setUTCDate(saturday.getUTCDate() + (6 - saturday.getUTCDay() || 7));
  const durations = { five_hour: 300, seven_day: 10080 };
  return (limits ?? []).map(w => ({
    duration: durations[w.window], used: w.used_percent,
    reset: w.window === 'seven_day' && !w.resets_at ? saturday.getTime() : Date.parse(w.resets_at),
  }));
}

// P07a: the adapter reports every failed usage response as a plain error, so the response is classified here, at the
// HTTP boundary. 401, 403 and 429 are the provider refusing this account, and a valid Retry-After is a requested
// cooldown: either is a denial, which allows no fallback or reset starter until a full reading. A valid Retry-After
// also sets the earliest next read; without one the normal backoff applies. Any other failure (a server error, a
// timeout, a network error) stays an ordinary failure for the fallback to ride out.
const refusals = [401, 403, 429];
export function claudeFetcher(signal, fetchImpl = fetch, clock = Date.now) {
  return async (url, init) => {
    const response = await fetchImpl(url, { ...init, signal });
    if (response.ok) return response;
    const retry = response.headers.get('retry-after')?.trim() ?? '';
    const until = /^\d+$/.test(retry) ? clock() + Number(retry) * 1000 : retry ? Date.parse(retry) : NaN;
    if (!refusals.includes(response.status) && !Number.isFinite(until)) return response;
    throw Object.assign(new Error('Claude usage request refused (' + response.status + ')'),
      { denied: response.status, ...(Number.isFinite(until) && { until }) });
  };
}

export const CLAUDE_USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';

function parseClaudeToken(rawText) {
  try {
    const creds = JSON.parse(rawText);
    if (!creds || typeof creds !== 'object' || Array.isArray(creds)) return undefined;
    const oauth = creds.claudeAiOauth && typeof creds.claudeAiOauth === 'object' ? creds.claudeAiOauth : undefined;
    const value = oauth?.accessToken ?? creds.access_token;
    return typeof value === 'string' && value !== '' ? value : undefined;
  } catch {
    return undefined;
  }
}

async function readClaudeAccessToken(options = {}) {
  const credentialsPath = options.credentialsPath
    ?? join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'), '.credentials.json');
  try {
    const token = parseClaudeToken(await readFile(credentialsPath, 'utf8'));
    if (token !== undefined) return token;
  } catch {
    // Missing or unreadable file; fall through on macOS to Keychain.
  }
  const platform = options.platform ?? process.platform;
  if (platform === 'darwin' && !options.credentialsPath) {
    try {
      const execImpl = options.execFileImpl ?? promisify(execFile);
      const { stdout } = await execImpl('security', ['find-generic-password', '-s', 'Claude Code-credentials', '-w'], {
        signal: options.signal, timeout: 4000,
      });
      return parseClaudeToken(String(stdout ?? ''));
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function mapClaudeWindow(windowName, source) {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return undefined;
  const used = typeof source.utilization === 'number' && Number.isFinite(source.utilization)
    && source.utilization >= 0 && source.utilization <= 100 ? source.utilization : undefined;
  const resetMs = typeof source.resets_at === 'string' && source.resets_at ? Date.parse(source.resets_at) : NaN;
  const resets_at = Number.isFinite(resetMs) ? new Date(resetMs).toISOString() : undefined;
  if (used === undefined && resets_at === undefined) return undefined;
  return { window: windowName, ...(used !== undefined && { used_percent: used }), ...(resets_at !== undefined && { resets_at }) };
}

// The request carries the account's sign-in token, so a project or environment must never be able to send it anywhere
// else. Only a server on this machine may stand in for the real address, for the tests.
export function localTestUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname) ? url.href : undefined;
  } catch {
    return undefined;
  }
}

// Standalone Claude Code OAuth usage probe: reads Claude Code's own credentials on Linux, WSL, or macOS Keychain.
export async function probeClaudeLimits(options = {}) {
  const token = options.token ?? await readClaudeAccessToken(options);
  if (token === undefined) return undefined;
  const fetcher = options.fetcher ?? ((url, init) => fetch(url, init));
  const url = options.url ?? localTestUrl(process.env.NIGHT_SHIFT_CLAUDE_USAGE_URL) ?? CLAUDE_USAGE_URL;
  const res = await fetcher(url, {
    method: 'GET',
    headers: { Authorization: `Bearer ${token}`, 'anthropic-beta': 'oauth-2025-04-20' },
  });
  if (!res.ok) throw new Error(`Claude usage probe failed (${String(res.status ?? 'unknown')})`);
  const payload = await res.json();
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return undefined;
  const limits = [
    mapClaudeWindow('five_hour', payload.five_hour),
    mapClaudeWindow('seven_day', payload.seven_day),
  ].filter(Boolean);
  return limits.length > 0 ? limits : undefined;
}

async function claude(signal) {
  const limits = await probeClaudeLimits({ fetcher: claudeFetcher(signal), signal });
  return { windows: claudeWindows(limits, Date.now()) };
}


async function gemini(signal) {
  const { stdout } = await promisify(execFile)('agy', ['usage', '--json'], { signal, killSignal: 'SIGKILL' });
  const groups = JSON.parse(stdout).command?.data?.groups ?? [];
  const windows = [];
  for (const group of groups) {
    for (const b of group.buckets ?? []) {
      const id = String(b.id).toLowerCase();
      const fraction = b.remaining_fraction;
      if (b.disabled || !id.includes('gemini') || !Number.isFinite(fraction)) continue;
      const duration = /week|7d/.test(id) ? 10080 : /5h|5.hour|five.hour/.test(id) ? 300 : 0;
      windows.push({ duration, used: 100 * (1 - fraction), reset: Date.parse(b.reset_time) });
    }
  }
  return { windows };
}


function read(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
    return {};
  }
}

function save(key, data) {
  const file = resolve(dir, key + '.json');
  const temp = file + '.' + process.pid;
  writeFileSync(temp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  renameSync(temp, file);
}

function state(key) {
  const record = read(resolve(dir, key + '.json'));
  if (record.meter) record.meter.key = key;
  return record;
}
const active = id => id && state('switch').id === id;

// P12: one setting's stored form; null for 'default' (remove it); undefined when the value is refused.
export function setting(key, value) {
  if (!settingKeys.includes(key) || typeof value !== 'string') return undefined;
  if (key === 'weekly') return ['monitor', 'enforce'].includes(value) ? value : undefined;
  if (value === 'default') return null;
  if (key === 'target') {
    // Local time unless the value names its own offset. A date the calendar would roll over is refused.
    const m = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d)(:\d\d)?(Z|[+-]\d\d:\d\d)?$/.exec(value);
    if (!m) return undefined;
    const [y, month, day, hour, minute] = m.slice(1, 6).map(Number);
    const sec = m[6] ? Number(m[6].slice(1)) : 0;
    const wall = new Date(Date.UTC(y, month - 1, day, hour, minute, sec));
    if (wall.getUTCMonth() !== month - 1 || wall.getUTCDate() !== day || hour >= 24 || minute >= 60 || sec >= 60) {
      return undefined;
    }
    if (m[7]) return Number.isFinite(Date.parse(value)) ? value : undefined;
    const local = new Date(y, month - 1, day, hour, minute, sec);
    if (!Number.isFinite(local.getTime())) return undefined;
    const off = -local.getTimezoneOffset();
    const sign = off >= 0 ? '+' : '-';
    const abs = Math.abs(off);
    const tz = `${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`;
    return value + tz;
  }
  const n = /^\d{1,4}$/.test(value) ? Number(value) : NaN;
  const [low, high] = { 'reserve-5h': [0, 50], 'reserve-7d': [0, 50], 'min-delay': [1, 600], 'max-delay': [1, 3600] }[key];
  return n >= low && n <= high ? n : undefined;
}

// The operator's settings. A file that cannot be read or parsed gives today's defaults.
function settingsFile() {
  try {
    const all = read(resolve(dir, 'settings.json'));
    if (all && typeof all === 'object' && !Array.isArray(all)) return { all };
  } catch {
    // Unreadable or not JSON.
  }
  return { all: {}, broken: true };
}

// The values in force for one provider, or undefined when none is set. Claude's weekly mode stays in its own file.
function tuneOf(key, stored) {
  const tune = {};
  for (const name of settingKeys) {
    const value = setting(name, String(stored?.[name]));
    if (value != null && !(key === 'claude' && name === 'weekly')) tune[name] = name === 'target' ? Date.parse(value) : value;
  }
  return Object.keys(tune).length ? tune : undefined;
}

// Separate from the global switch: neither policy change rotates the queue ID.
// Re-read under the provider lock on each admission, including waiting hooks.
function localPolicy(key, config) {
  const local = key === 'claude' && state('claude-weekly').mode === 'monitor'
    ? { ...config, claudeWeekly: 'monitor' } : config;
  const tune = tuneOf(key, settingsFile().all[key]);
  return { ...local, provider: key, ...(tune && { tune }) };
}
const weeklyMonitored = (meter, config, key = meter?.key ?? config?.provider) =>
  (key === 'claude' && config?.claudeWeekly === 'monitor') || config?.tune?.weekly === 'monitor';
const reserveOf = (duration, config) => config?.tune?.[duration === 300 ? 'reserve-5h' : 'reserve-7d'];
const ceilingFor = (duration, config) => {
  const reserve = reserveOf(duration, config);
  return reserve === undefined ? ceilings[duration] : 100 - reserve;
};

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code === 'EPERM';
  }
}

// Cross-platform lock: uses flock on Linux when available (kernel-released on crash),
// and falls back to an atomic O_EXCL lockfile with PID/age stale recovery on macOS or minimal hosts.
export async function withLock(lockPath, task, { end = Date.now() + lockMs, staleMs = 10_000, useFlock = process.platform === 'linux' } = {}) {
  if (useFlock) {
    const fd = openSync(lockPath, 'a', 0o600);
    let fallback = false;
    try {
      do {
        const result = spawnSync('flock', ['-n', '3'], {
          stdio: ['ignore', 'ignore', 'ignore', fd], timeout: 500,
        });
        if (result.status === 0) return task();
        if (result.error?.code === 'ENOENT' || result.status === 127) {
          fallback = true;
          break;
        }
        if (result.status !== 1) throw new Error('Lock command failed');
        await sleep(50);
      } while (Date.now() < end);
      if (!fallback) throw new Error('Pacing state busy');
    } finally {
      closeSync(fd);
    }
  }
  const exclusive = lockPath + '.ex';
  for (;;) {
    try {
      const fd = openSync(exclusive, 'wx', 0o600);
      try {
        writeSync(fd, `${process.pid}\n${Date.now()}\n`);
      } finally {
        closeSync(fd);
      }
      try {
        return task();
      } finally {
        try { unlinkSync(exclusive); } catch { /* already gone */ }
      }
    } catch (e) {
      if (e?.code !== 'EEXIST') throw e;
      try {
        const info = readFileSync(exclusive, 'utf8').trim().split('\n');
        const holder = Number(info[0]);
        const st = statSync(exclusive);
        if ((Number.isInteger(holder) && !pidAlive(holder)) || Date.now() - st.mtimeMs > staleMs) {
          try { unlinkSync(exclusive); } catch { /* raced */ }
          continue;
        }
      } catch {
        // Lock disappeared between EEXIST and inspect; retry immediately.
        continue;
      }
      if (Date.now() >= end) throw new Error('Pacing state busy');
      await sleep(50);
    }
  }
}

// The callback is synchronous: never keep a provider lock over a probe or a wait.
async function locked(key, task) {
  return withLock(resolve(dir, key + '.lock'), () => task(state(key)), {
    end: Math.min(deadline, Date.now() + lockMs),
  });
}


function usable(w, now) {
  return w && Object.hasOwn(labels, w.duration) && Number.isFinite(w.used) &&
    w.used >= 0 && w.used <= 100 && Number.isFinite(w.reset) && w.reset > now;
}

function margin(w, config) {
  return Math.max(0, ceilingFor(w.duration, config) - (w.highWater ?? w.used));
}

// Monthly credit budgeting boundary: the start of next calendar month in local time.
export function monthEndFor(now = Date.now()) {
  const d = new Date(now);
  return new Date(d.getFullYear(), d.getMonth() + 1, 1, 0, 0, 0, 0).getTime();
}

// Normalize legacy (v1/pre-estimate) state into v2 cumulative accounting.
// One-time safe migration clears old single-call estimates when headroom allows,
// while preserving multi-call observed averages and never bypassing reserve holds.
// `window` marks a usage window (not Codex credits): only windows migrate aged one-point estimates, and only windows
// carry a prior's provenance. A window estimate from before P04 that holds nothing but a prior was inherited across
// resets without being measured again; it is stale and drops once, on the same headroom terms.
function normalizeEstimate(est, points, calls, rawUsed, safeHeadroom = Infinity, window = true) {
  if (est?.v === 2) {
    const through = Math.min(calls, est.through ?? calls);
    const stale = window && !('carried' in est) && !(est.count > 0) && est.priorCount > 0 && safeHeadroom >= (est.cost ?? 0);
    const norm = {
      v: 2,
      cost: stale ? 0 : est.cost ?? 0,
      through,
      count: est.count ?? 0,
      spent: est.spent ?? 0,
      priorCount: stale ? 0 : est.priorCount ?? 0,
      priorSpent: stale ? 0 : est.priorSpent ?? 0,
      unbilled: est.unbilled ?? 0,
      rawRef: est.rawRef ?? rawUsed,
      drop: est.drop ?? null,
      flats: (est.flats ?? []).filter(f => f.calls > through && f.calls <= calls),
      lastAt: est.lastAt,
      migrated: stale || !!est.migrated,
    };
    if (window) norm.carried = est.carried ?? (stale ? 'none' : 'legacy');
    if (est.bounded) norm.bounded = true;
    if (est.perStep) norm.perStep = true;
    if (est.tokenBase) norm.tokenBase = est.tokenBase;
    return norm;
  }
  const validPts = (points ?? []).filter(p => p.calls <= calls);
  const first = validPts[0];
  const lastPeak = validPts.length ? validPts.find(p => p.used === validPts.at(-1).used) : null;
  const ptCount = lastPeak && first ? Math.max(0, lastPeak.calls - first.calls) : 0;
  const ptSpent = lastPeak && first ? Math.max(0, lastPeak.used - first.used) : 0;
  const count = est?.count ?? ptCount;
  const spent = est?.spent ?? ptSpent;
  const cost = est?.cost ?? (count > 0 ? spent / count : 0);
  const through = Math.min(calls, est?.through ?? lastPeak?.calls ?? calls);
  const ref = rawUsed ?? validPts.at(-1)?.used ?? 0;

  // Legacy one-call spike (count===1, or aged flat v1 file with cost>=1 and 0 window count).
  const legacyOneCall = cost > 0 && ((count === 1 && spent > 0) || (window && count === 0 && spent === 0 && cost >= 1));
  if (legacyOneCall && safeHeadroom >= cost) {
    return {
      v: 2, cost: 0, through, count: 0, spent: 0, priorCount: 0, priorSpent: 0,
      unbilled: 0, rawRef: ref, drop: null, flats: [], lastAt: validPts.at(-1)?.at, migrated: true,
    };
  }
  if (count > 0 && spent > 0) {
    return {
      v: 2, cost: spent / count, through, count, spent, priorCount: 0, priorSpent: 0,
      unbilled: 0, rawRef: ref, drop: null, flats: [], lastAt: validPts.at(-1)?.at, migrated: false,
    };
  }
  if (cost > 0) {
    const pCount = legacyPriorCap;
    return {
      v: 2, cost, through, count: 0, spent: 0, priorCount: pCount, priorSpent: pCount * cost,
      unbilled: 0, rawRef: ref, drop: null, flats: [], lastAt: validPts.at(-1)?.at, migrated: false,
    };
  }
  return {
    v: 2, cost: 0, through, count: 0, spent: 0, priorCount: 0, priorSpent: 0,
    unbilled: 0, rawRef: ref, drop: null, flats: [], lastAt: validPts.at(-1)?.at, migrated: false,
  };
}

// Codex credits across a new credit base: their own bounded prior, as before.
function resetSeed(priorEst, priorPoints, calls, rawUsed, window = false) {
  if (!priorEst && !priorPoints?.length) {
    return {
      v: 2, cost: 0, through: calls, count: 0, spent: 0, priorCount: 0, priorSpent: 0,
      unbilled: 0, rawRef: rawUsed, drop: null, flats: [], migrated: false,
    };
  }
  const prev = normalizeEstimate(priorEst, priorPoints, calls, rawUsed, Infinity, window);
  const totalPrev = prev.priorCount + prev.count;
  const priorCount = prev.cost > 0 && totalPrev > 0 ? Math.min(priorCap, totalPrev) : 0;
  const priorSpent = priorCount * (prev.cost ?? 0);
  return {
    v: 2,
    cost: priorCount > 0 ? priorSpent / priorCount : 0,
    through: calls,
    count: 0,
    spent: 0,
    priorCount,
    priorSpent,
    unbilled: 0,
    rawRef: rawUsed,
    drop: null,
    flats: [],
    migrated: prev.migrated && priorCount === 0,
  };
}

// A usage window across a genuine reset carries only the price the ending window measured itself: its latest
// credible span, or else its own settled average over at least spanStarts starts, as a bounded prior of at most
// priorCap starts. A prior it had only inherited, or a thinner measurement, is not carried, so a stale or rounded
// price never paces a fresh window; until its own evidence arrives, the unconfirmed-start cap in spacing() holds it.
function windowSeed(prior, calls, rawUsed, startAt = null, codexIncAt = null) {
  const est = prior?.estimate || prior?.samples?.length
    ? normalizeEstimate(prior.estimate, prior.samples, calls, prior.used ?? rawUsed, Infinity, true) : null;
  const span = prior ? recentCost(prior.ticks, est?.through ?? calls, startAt, codexIncAt) : null;
  const sep = prior?.estimate?.perStep ? separateCost(prior, est?.cost ?? 0) : null;
  const pooled = est && est.count >= spanStarts && est.spent > 0 ? { cost: est.spent / est.count, starts: est.count } : null;
  const take = sep && sep.cost > 0 && (sep.busyCount > 0 || Number.isFinite(sep.minBound))
    ? { cost: sep.cost, starts: Math.max(spanStarts, est?.count ?? 0), from: 'separated' }
    : span ? { cost: span.cost, starts: span.starts, from: 'span' }
    : pooled ? { ...pooled, from: 'pooled' } : null;
  const priorCount = take ? Math.min(priorCap, take.starts) : 0;
  return {
    v: 2, cost: take?.cost ?? 0, through: calls, count: 0, spent: 0, priorCount, priorSpent: priorCount * (take?.cost ?? 0),
    unbilled: 0, rawRef: rawUsed, drop: null, flats: [], migrated: false, carried: take?.from ?? 'none',
    ...(prior?.estimate?.perStep && { perStep: true }),
    ...(prior?.estimate?.tokenBase && { tokenBase: prior.estimate.tokenBase }),
  };
}

// A new window starts when the last one has ended, or early when usage falls and the reading describes a window that
// began after the previous reading. A reset time that only drifts is the same window: it keeps its high-water mark,
// price evidence, debt and unconfirmed starts, and the later of the two resets, so drift can never free a start.
function renewed(prior, w, prevAt, now) {
  if (!(prior.reset > now)) return true;
  return w.used < prior.used && w.reset - w.duration * 60000 >= (prevAt ?? now) - 30_000;
}

// Measure over participating starts with per-window cumulative accounting and a
// bounded prior across resets. Flat/declining starts settle only after at least
// two fresh non-rising probes spanning settleMs (10 min), never wall time alone.
// Account-only rises (zero starts) advance rawRef without pricing zero starts.
// P06: `allIn` (Codex credits only) charges a rise with no new start to the starts already counted: in credit mode the
// balance keeps falling as a worker's model turn runs between its tool starts, and that billed work is theirs.
function trend(previous, seed, now, calls, rawUsed, allIn = false, allowLate = true) {
  const valid = (previous ?? []).filter(p => p.at < now && p.calls <= calls);
  const keepMs = seed.perStep ? 5 * 60 * 60_000 : historyMs;
  const points = valid.filter(p => p.at >= now - keepMs);
  if (!points.length && valid.length) points.push(valid.at(-1));
  const last = { at: now, calls, used: rawUsed };
  const series = [...points.slice(-(seed.perStep ? stepHistoryCap - 1 : 10)), last];

  const isNewProbe = seed.lastAt == null || now > seed.lastAt;
  let {
    cost, through, count, spent, priorCount, priorSpent,
    unbilled, rawRef, drop, flats, migrated, carried,
  } = seed;
  through = Math.min(calls, through ?? calls);
  rawRef ??= rawUsed;
  flats = (flats ?? []).filter(f => f.calls > through && f.calls <= calls).map(f => ({ ...f }));

  if (rawUsed > rawRef) {
    const delta = rawUsed - rawRef;
    rawRef = rawUsed;
    drop = null;
    flats = [];
    const newCalls = Math.max(0, calls - through);
    if (newCalls > 0) {
      const dtMin = Math.max(1, (now - (seed.lastAt ?? now - refreshMs)) / 60_000);
      const rateMin = newCalls / dtMin;
      const rawRatio = delta / newCalls;
      const fewSteps = !!seed.perStep && (newCalls < minHighStepCount || rateMin < minHighStepRatePerMin);
      if (fewSteps && cost > 0 && rawRatio > cost) {
        // P13: a stretch with few local steps must not raise our step price; attribute the excess to outside use.
        const ownDelta = Math.min(delta, newCalls * cost);
        count += newCalls;
        spent += ownDelta;
      } else if (seed.perStep && cost > 0 && newCalls >= 8 && (delta + 1) / newCalls < cost) {
        // Provably below current cost even after +1 pt rounding: drop stale high prior so a high price heals rapidly.
        const fresh = Math.max(delta / newCalls, ((delta + 0.5) / newCalls) * 0.85);
        priorCount = Math.min(priorCount, 4);
        priorSpent = priorCount * fresh;
        count = newCalls;
        spent = delta;
      } else {
        count += newCalls;
        spent += delta;
      }
      through = calls;
      unbilled = 0;
      migrated = false;
    } else if (unbilled > 0 && allowLate) {
      // Late spend after recently settled flat starts: add spend without duplicating count.
      if (!seed.perStep || !(cost > 0)) spent += delta;
      unbilled = 0;
      migrated = false;
    } else if (allIn && count + priorCount > 0) {
      // Credits billed between starts (or charged late): add to the starts already counted, without counting a start.
      spent += delta;
      migrated = false;
    }
    // Else: account-only delta (0 local starts) — rawRef & highWater advance, cost untouched.
  } else {
    // Non-rising probe (flat or declining raw reading).
    if (isNewProbe && calls > through) {
      for (const f of flats) f.probes += 1;
      const top = flats.at(-1)?.calls ?? through;
      if (calls > top) flats.push({ at: now, calls, probes: 1 });
      let settled = through;
      while (flats.length && flats[0].probes >= settleProbes && now - flats[0].at >= settleMs) {
        settled = flats.shift().calls;
      }
      if (settled > through) {
        const deltaCalls = settled - through;
        count += deltaCalls;
        unbilled += deltaCalls;
        through = settled;
        migrated = false;
      }
    }
    if (rawUsed < rawRef) {
      if (isNewProbe) {
        drop = drop ? { at: drop.at, probes: drop.probes + 1 } : { at: now, probes: 1 };
        // Rebase rawRef downward only after sustained decline (>=2 fresh probes spanning 10 min)
        // so transient oscillations never double-bill. highWater is never reduced.
        if (drop.probes >= settleProbes && now - drop.at >= settleMs) {
          rawRef = rawUsed;
          drop = null;
          unbilled = 0;
        }
      }
    } else {
      drop = null;
    }
  }

  const totalCount = priorCount + count;
  const totalSpent = priorSpent + spent;
  if (totalCount > 0 && totalSpent > 0) {
    cost = totalSpent / totalCount;
  } else if (totalCount > 0 && totalSpent === 0) {
    cost = 0;
  }

  const estimate = {
    v: 2, cost, through, count, spent, priorCount, priorSpent,
    unbilled, rawRef, drop, flats, lastAt: now,
  };
  if (migrated) estimate.migrated = true;
  if (carried !== undefined) estimate.carried = carried;
  if (seed.bounded) estimate.bounded = true;
  if (seed.perStep) estimate.perStep = true;
  if (seed.tokenBase) estimate.tokenBase = seed.tokenBase;
  return { samples: series, estimate };
}

// P11: detect Codex usage or credit movement past the turn lag with no starts counted.
function hasUncountedCreditTicks(ticks, calls, startAt) {
  if (!ticks?.length) return false;
  const baseAt = startAt ?? ticks.find(t => t.calls === calls)?.at;
  for (let i = 0; i < ticks.length; i++) {
    const t = ticks[i];
    if (t.calls !== calls) continue;
    if (t.uncounted) return true;
    const rose = i > 0 ? t.used > ticks[i - 1].used : (calls === 0 && t.used > 0);
    if (rose && (calls === 0 || (baseAt != null && t.at - baseAt > turnLagMs))) return true;
  }
  return false;
}

function uncountedCreditAt(meter, paidCalls, paidStartAt) {
  if (!meter || meter.key !== 'codex' || !Number.isFinite(meter.balance)) return null;
  const ticks = meter.creditTicks ?? [];
  const baseAt = paidStartAt ?? ticks.find(t => t.calls === paidCalls)?.at;
  let latest = null;
  for (let i = 0; i < ticks.length; i++) {
    const t = ticks[i];
    if (t.calls !== paidCalls) continue;
    const rose = i > 0 ? t.used > ticks[i - 1].used : (paidCalls === 0 && t.used > 0);
    if (t.uncounted || (rose && (paidCalls === 0 || (baseAt != null && t.at - baseAt > turnLagMs)))) {
      latest = Math.max(latest ?? 0, t.at);
    }
  }
  if (latest == null && paidCalls === 0 && meter.creditBase && meter.balance < meter.creditBase.balance) {
    latest = meter.at;
  }
  return latest;
}

function uncountedWindowAt(w, calls, incStartAt, meterAt) {
  const ticks = w.ticks ?? [];
  let latest = null;
  for (let i = 0; i < ticks.length; i++) {
    const t = ticks[i];
    if (t.calls !== calls) continue;
    if (t.uncounted) {
      latest = Math.max(latest ?? 0, t.at);
      continue;
    }
    const rose = i > 0 ? t.used > ticks[i - 1].used
      : (w.since != null && incStartAt != null && w.since > incStartAt + turnLagMs && t.used > 0);
    if (rose && (calls === 0 || (incStartAt != null && t.at - incStartAt > turnLagMs))) {
      latest = Math.max(latest ?? 0, t.at);
    }
  }
  if (latest == null && w.used > 0) {
    if (calls === 0) latest = meterAt;
    else if (incStartAt != null && w.since != null && w.since > incStartAt + turnLagMs) latest = meterAt;
  }
  return latest;
}

function codexUncounted(record, meter, includedCalls, paidCalls, modeAt) {
  if (!meter || meter.key !== 'codex') return null;
  const incStartAt = modeAt?.included ?? meter.incStartAt ?? null;
  const paidStartAt = modeAt?.credits ?? meter.creditStartAt ?? null;
  const lastCountedAt = Math.max(record?.admittedAt ?? 0, incStartAt ?? 0, paidStartAt ?? 0);
  const moved = [];
  let latest = 0;
  for (const w of meter.windows ?? []) {
    const at = uncountedWindowAt(w, includedCalls, incStartAt, meter.at);
    if (at != null && at > lastCountedAt) {
      moved.push(labels[w.duration]);
      latest = Math.max(latest, at);
    }
  }
  const creditAt = uncountedCreditAt(meter, paidCalls, paidStartAt);
  if (creditAt != null && creditAt > lastCountedAt) {
    moved.push('credits');
    latest = Math.max(latest, creditAt);
  }
  if (!moved.length) return null;
  return { moved, latest, since: lastCountedAt || null };
}

export function snapshot(key, raw, prev, now, calls = 0, paidCalls = calls, startAt = null, watchReset = false, modeAt = null) {
  if (prev.at > now) return prev;
  const prevInc = prev.calls ?? calls;
  const incStartAt = key === 'codex'
    ? (modeAt?.included ?? (calls > prevInc ? now : prev.incStartAt ?? (prev.at != null ? prev.at : (calls > 0 ? now : undefined))))
    : null;
  const incInFlight = key !== 'codex' || (incStartAt != null && now - incStartAt <= turnLagMs);
  const windows = [];
  for (const duration of [300, 10080]) {
    const w = raw.windows.filter(v => v.duration === duration && usable(v, now))
      .sort((a, b) => b.used - a.used)[0];
    if (!w) continue;
    const prior = prev.windows?.find(v => v.duration === duration);
    let old = prior && !renewed(prior, w, prev.at, now) ? prior : null;
    // P12: a claimed reset can keep the provider's reset time, which renewed() reads as the same window and keeps the
    // old high-water mark. With a weekly target, a large fall seen by two readings starts a new window.
    let fall, claimed = old?.claimed;
    if (watchReset && duration === 10080 && old && (old.highWater ?? old.used) - w.used >= resetDrop) {
      if (old.fall !== undefined && now - old.fall >= refreshMs - 60_000) {
        old = null;
        claimed = now;
      } else fall = old.fall ?? now;
    }
    const reset = old ? Math.max(w.reset, old.reset) : w.reset;
    const since = old ? old.since ?? prev.at : now;
    const highWater = Math.max(w.used, old?.highWater ?? old?.used ?? 0);
    const fullAt = w.used === 100 ? old?.fullAt ?? now : undefined;
    const safeHeadroom = Math.max(0, ceilings[duration] - highWater - 1);
    const seed = old
      ? normalizeEstimate(old.estimate, old.samples, calls, old.used ?? w.used, safeHeadroom)
      : windowSeed(prior, calls, w.used, startAt, key === 'codex' ? incStartAt : null);
    // A tick is the first reading at a new usage level in this window, with the starts admitted by then.
    const ticks = (old?.ticks ?? []).filter(t => t.calls <= calls).slice(-(tickCap - 1));
    const uncountedWin = key === 'codex' && calls === prevInc && !incInFlight;
    if (old && w.used > old.used && w.used > (ticks.at(-1)?.used ?? -1)) {
      ticks.push({ at: now, calls, used: w.used, ...(uncountedWin && { uncounted: true }) });
    }
    windows.push({ ...w, reset, since, highWater, fullAt, ticks, ...(fall !== undefined && { fall }),
      ...(claimed !== undefined && { claimed }), ...trend(old?.samples, seed, now, calls, w.used, false, !uncountedWin) });
  }
  const meter = { key, at: now, calls, paidCalls, windows };
  if (key === 'codex' && incStartAt != null) meter.incStartAt = incStartAt;

  if (key === 'codex') {
    const c = raw.credits;
    const balance = c?.balance == null ? NaN : Number(c.balance);
    if (Number.isFinite(balance) && balance >= 0 && !c.unlimited) {
      const base = prev.creditBase;
      // Confirm a top-up twice before letting an out-of-order balance reset the budget.
      const end = monthEndFor(now);
      const higher = base?.end === end && balance > prev.balance;
      if (higher && !prev.pendingIncrease) meter.pendingIncrease = true;
      meter.balance = meter.pendingIncrease ? prev.balance : balance;
      meter.creditBase = base?.end === end && !(higher && prev.pendingIncrease)
        ? base : { at: now, balance, end };
      meter.canBridge = !!c.hasCredits && meter.balance > 0 && now < end;
      const same = meter.creditBase === base;
      const creditUsed = meter.creditBase.balance - meter.balance;
      const prevCreditUsed = same ? prev.creditBase.balance - prev.balance : creditUsed;
      const prevPaid = prev.paidCalls ?? paidCalls;
      const prevTicks = (same ? prev.creditTicks ?? prev.creditSamples ?? [] : []).filter(t => t.at < now && t.calls <= paidCalls);
      const prevPaidAt = paidCalls > prevPaid
        ? (prev.creditStartAt ?? prevTicks.find(t => t.calls === prevPaid)?.at ?? prev.at)
        : (modeAt?.credits ?? prev.creditStartAt ?? prevTicks.find(t => t.calls === paidCalls)?.at ?? prev.at);
      const paidStartAt = modeAt?.credits ?? (paidCalls > prevPaid ? now
        : prev.creditStartAt ?? (same ? prevTicks.find(t => t.calls === paidCalls)?.at ?? prev.at : (paidCalls > 0 ? now : undefined)));
      if (paidStartAt != null) meter.creditStartAt = paidStartAt;
      const creditInFlight = paidStartAt != null && now - paidStartAt <= turnLagMs;
      const uncountedCredit = same && paidCalls === prevPaid && creditUsed > prevCreditUsed && !creditInFlight;
      // P11: a pre-P11 credit estimate that absorbed uncounted drops must be cleared rather than pricing starts.
      const poisoned = same && !prev.creditEstimate?.bounded &&
        (uncountedCredit || hasUncountedCreditTicks(prevTicks, prevPaid, prevPaidAt));
      let creditSeed = same
        ? normalizeEstimate(prev.creditEstimate, prev.creditSamples, paidCalls, prevCreditUsed, meter.balance, false)
        : resetSeed(prev.creditEstimate, prev.creditSamples, paidCalls, creditUsed, false);
      if (poisoned) {
        creditSeed = {
          v: 2, cost: 0, through: prevPaid, count: 0, spent: 0, priorCount: 0, priorSpent: 0,
          unbilled: 0, rawRef: prevCreditUsed, drop: null, flats: [], lastAt: prev.at, migrated: true, bounded: true,
        };
      }
      const paid = trend(same ? prev.creditSamples : null, creditSeed, now, paidCalls, creditUsed, creditInFlight, creditInFlight);
      paid.estimate.bounded = true;
      meter.creditSamples = paid.samples;
      meter.creditEstimate = paid.estimate;
      // P06: every reading that changed the balance or the paid starts, for the recent all-in credit price. A meter from
      // before P06 starts from its recent credit samples, which are readings of the same shape.
      const ticks = prevTicks.slice(-(creditTickCap - 1)).map(t => ({
        at: t.at, calls: t.calls, used: t.used, ...(t.uncounted && { uncounted: true }),
      }));
      const last = ticks.at(-1);
      if (!last || last.used !== creditUsed || last.calls !== paidCalls) {
        ticks.push({ at: now, calls: paidCalls, used: creditUsed, ...(uncountedCredit && { uncounted: true }) });
      }
      meter.creditTicks = ticks;
    }
  }
  return meter;
}

// Project included time first. Each window burns at its own observed average
// rate only while BOTH have headroom. Count overlapping credit periods once.
// This is a forecast, never an instruction to start paying early.
export function creditForecast(windows, now, end = monthEndFor(now), sampledAt = now) {
  if (now >= end) return null;
  const pools = [];
  for (const duration of [300, 10080]) {
    const w = windows.find(item => item.duration === duration && usable(item, now));
    if (!w) return null;
    const period = duration * 60000;
    const elapsed = (w.fullAt ?? sampledAt) - (w.reset - period);
    if (elapsed <= 0 && w.used > 0) return null;
    const msPerPoint = w.used ? elapsed / w.used : Infinity;
    pools.push({ reset: w.reset, period, msPerPoint, left: (100 - w.used) * msPerPoint });
  }
  let paidMs = 0;
  let firstPaid;
  for (let t = now; t < end;) {
    const next = Math.min(end, ...pools.map(p => p.reset));
    const included = Math.min(next - t, ...pools.map(p => p.left));
    if (included < next - t) {
      firstPaid ??= t + included;
      paidMs += next - t - included;
    }
    for (const pool of pools) {
      pool.left -= included;
      if (pool.reset === next) {
        pool.reset += pool.period;
        pool.left = 100 * pool.msPerPoint;
      }
    }
    t = next;
  }
  return { paidMs, firstPaid };
}

// The latest credible price, from many samples: points risen over starts between the newest tick and the
// most recent earlier tick with at least spanPoints of rise, spanPoints separate ticks after it and spanStarts
// starts. A single jump, however large, never prices alone; thinner evidence pools into the long average.
// Starts settled flat since the newest tick (past the billing lag) cap it: without another tick they cost under
// one point together.
// P09: with `startAt` (lagKeys only: the time of the start that brought the count to n, from the local start log), a
// rise between two ticks with no start between them, whose earlier tick came more than turnLagMs after the last start,
// accrued after every admitted start's turn and billing settle had ended. It is account usage no hooked start caused
// (an unhooked turn, other use of the shared group). The high-water mark still spends it from the headroom; the span
// does not charge it to the starts, nor count it as one of its ticks. A rise not provably outside the lag stays charged.
function recentCost(ticks, through, startAt = null, codexIncAt = null) {
  const last = ticks?.at(-1);
  if (!last) return null;
  let idle = 0, charged = 0;
  for (let i = ticks.length - 2; i >= 0; i--) {
    const ref = ticks[i], next = ticks[i + 1];
    const quiet = startAt && next.calls === ref.calls ? startAt(ref.calls) : undefined;
    const uncounted = !!next.uncounted || (codexIncAt != null && next.calls === ref.calls &&
      next.calls === last.calls && next.used > ref.used && next.at - codexIncAt > turnLagMs);
    if (uncounted || (Number.isFinite(quiet) && ref.at - quiet > turnLagMs)) idle += next.used - ref.used;
    else charged += 1;
    const rise = last.used - ref.used - idle;
    const starts = last.calls - ref.calls;
    if (charged < spanPoints || rise < spanPoints || starts < spanStarts) continue;
    let cost = rise / starts;
    if (through > last.calls) cost = Math.min(cost, (rise + 1) / (through - ref.calls));
    return { cost, rise, starts, since: ref.at, ...(idle > 0 && { idle }) };
  }
  return null;
}

// P09: the local start log as a clock for lagKeys: the time of the start that brought the included count to n, while
// it is still logged. Gemini never bridges, so its log and its included count advance together.
function startClock(key, record) {
  if (!lagKeys.includes(key) || (record?.paidCalls ?? 0) > 0) return null;
  const log = record?.starts ?? [];
  const first = (record?.calls ?? 0) - log.length;
  return n => log[n - 1 - first]?.[0];
}

// P06: the latest credible all-in credit price: the credits spent from an earlier reading to the newest, billed work
// between starts included, over the paid starts admitted between them. It needs creditSpanStarts starts and at least
// three readings, so one reading never reprices; the shortest such span is the most recent.
export function recentCredit(ticks, paidStartAt = null) {
  const last = ticks?.at(-1);
  if (!last) return null;
  let idle = 0, steps = 0;
  for (let i = ticks.length - 2; i >= 0; i--) {
    const ref = ticks[i], next = ticks[i + 1];
    const uncounted = !!next.uncounted || (paidStartAt != null && next.calls === ref.calls &&
      next.calls === last.calls && next.used > ref.used && next.at - paidStartAt > turnLagMs);
    if (uncounted) idle += Math.max(0, next.used - ref.used);
    else steps += 1;
    const starts = last.calls - ref.calls;
    if (steps < 2 || starts < creditSpanStarts) continue;
    const rise = last.used - ref.used - idle;
    return rise > 0 ? { cost: rise / starts, rise, starts, since: ref.at, ...(idle > 0 && { idle }) } : null;
  }
  return null;
}

// P13: usage really burned over the last 15 to 20 minutes from the provider's own meter readings
// (so work on another computer sharing this account counts automatically).
export function actualBurn(samples) {
  if (!samples || samples.length < 2) return null;
  const last = samples.at(-1);
  let ref = null, best = Infinity;
  for (let i = samples.length - 2; i >= 0; i--) {
    const dt = last.at - samples[i].at;
    if (dt < burnMinMs || dt > burnMaxMs) continue;
    const diff = Math.abs(dt - burnTargetMs);
    if (diff < best) { best = diff; ref = samples[i]; }
  }
  if (!ref) return null;
  const dt = last.at - ref.at;
  const used = Math.max(0, last.used - ref.used);
  return { rate: used / dt, used, dt, calls: Math.max(0, last.calls - ref.calls), since: ref.at, at: last.at };
}

// P13: desired burn rate (points/ms) aiming for `top` (100 - reserve) at `end`.
// Behind the even line: smoothly catch up within ~30 min (5h) or 10% of longer windows.
// Ahead of the even line: slow down smoothly without stopping dead or swinging.
// In the last 5 points: never spend faster than the even pace.
export function paceTargetRate(win, now, estUsed, top, aim) {
  const end = aim ?? win.reset;
  const horizon = end - now;
  if (!(horizon > 0)) return null;
  const start = win.claimed ?? win.reset - win.duration * 60_000;
  const span = Math.max(1, end - start);
  const share = Math.min(1, Math.max(0, (now - start) / span));
  const target = top * share;
  const slack = target - estUsed;
  const evenRate = top / span;
  const left = Math.max(0, top - estUsed);
  const baseRate = left / horizon;
  const tau = Math.max(catchupMs, span * 0.06);
  const T = Math.min(tau, horizon);
  let desiredRate = baseRate;
  const finalGuard = left <= lastPointsGuard;
  if (slack > 0) {
    // Blend gently across 0..1 pt so there is no step jump at slack = 1; cap at 2.5x evenRate for smoothness.
    const weight = Math.min(1, slack);
    const catchup = Math.min(evenRate * 2.5, (Math.min(top, target + evenRate * T) - estUsed) / T);
    desiredRate = baseRate + weight * Math.max(0, catchup - baseRate);
  } else if (slack < 0) {
    // Smooth exponential slowdown when ahead; never plan below half of baseRate (left / horizon) until the last 5 points.
    const smooth = evenRate * Math.exp(slack / Math.max(1e-9, evenRate * tau));
    const floor = finalGuard ? baseRate * 0.18 : baseRate * 0.5;
    desiredRate = Math.min(baseRate, Math.max(floor, smooth));
  }
  if (finalGuard) desiredRate = Math.min(desiredRate, evenRate, baseRate);
  return { target, slack, evenRate, baseRate, desiredRate, left, tau, finalGuard };
}

// P13: weighted token score from a single Claude assistant usage object (numeric only; never reads prompts/content).
export function weightedClaudeTokens(usage) {
  if (!usage || typeof usage !== 'object') return 0;
  const inp = Number(usage.input_tokens) || 0;
  const cc = Number(usage.cache_creation_input_tokens) || 0;
  const cr = Number(usage.cache_read_input_tokens) || 0;
  const out = Number(usage.output_tokens) || 0;
  const total = inp + 1.25 * cc + 0.1 * cr + 5 * out;
  return Number.isFinite(total) && total > 0 ? total : 0;
}

// P13: fast tail-only cross-check of recent local Claude JSONL logs (called only during 5-min probes, never in hooks).
// Returns only the numeric median weighted tokens per step; returns null safely if logs are absent or unreadable.
function localClaudeTokens(projectsDir = join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'), 'projects'), now = Date.now()) {
  try {
    const candidates = [];
    for (const sub of readdirSync(projectsDir, { withFileTypes: true })) {
      if (!sub.isDirectory()) continue;
      const pdir = join(projectsDir, sub.name);
      for (const f of readdirSync(pdir)) {
        if (!f.endsWith('.jsonl')) continue;
        const full = join(pdir, f);
        try {
          const st = statSync(full);
          if (now - st.mtimeMs <= 30 * 60_000 && st.size > 0) candidates.push({ full, mtime: st.mtimeMs, size: st.size });
        } catch { /* ignore disappearing file */ }
      }
    }
    candidates.sort((a, b) => b.mtime - a.mtime);
    const scores = [];
    const maxTail = 131_072;
    for (const c of candidates.slice(0, 6)) {
      let fd;
      try {
        fd = openSync(c.full, 'r');
        const len = Math.min(c.size, maxTail);
        const buf = Buffer.allocUnsafe(len);
        const n = readSync(fd, buf, 0, len, c.size - len);
        const text = buf.subarray(0, n).toString('utf8');
        const lines = text.split('\n');
        for (let i = c.size > maxTail ? 1 : 0; i < lines.length; i++) {
          if (!lines[i] || !lines[i].includes('"usage"')) continue;
          try {
            const obj = JSON.parse(lines[i]);
            if (obj?.message?.role === 'assistant' && obj.message.usage) {
              const wt = weightedClaudeTokens(obj.message.usage);
              if (wt > 0) scores.push(wt);
            }
          } catch { /* skip partial tail line */ }
        }
      } catch { /* ignore unreadable file */ } finally {
        if (fd != null) try { closeSync(fd); } catch { /* ignore */ }
      }
    }
    if (scores.length < 5) return null;
    scores.sort((a, b) => a - b);
    return { medianTokens: Math.round(scores[Math.floor(scores.length / 2)]), samples: scores.length };
  } catch {
    return null;
  }
}

// P13: separate our own step cost from outside use (e.g., another computer sharing the account).
// Uses high-step stretches (where our own steps dominate), joint two-parameter regression
// (use = steps * price + time * outside_rate), provable upper bounds (since outside_rate >= 0),
// and an optional local token cross-check. Everything above our own step share is outside use.
export function separateCost(win, baseCost = 0, tokenCheck = null) {
  const rawPts = [...(win?.ticks ?? []), ...(win?.samples ?? [])]
    .filter(p => p && Number.isFinite(p.at) && Number.isFinite(p.calls) && Number.isFinite(p.used))
    .sort((a, b) => a.at - b.at || a.calls - b.calls);
  const pts = [];
  for (const p of rawPts) {
    const prev = pts.at(-1);
    if (prev && Math.abs(p.at - prev.at) < 1000) {
      if (p.calls >= prev.calls && p.used >= prev.used) pts[pts.length - 1] = p;
    } else if (!prev || (p.calls >= prev.calls && p.used >= prev.used - 0.5)) {
      pts.push(p);
    }
  }

  // 1. Collect high-step spans (own steps dominate) and all-rate upper bounds (since outside_rate >= 0).
  const busy = [];
  let minBound = Infinity;
  for (let i = 0; i < pts.length; i++) {
    for (let j = i + 1; j < pts.length; j++) {
      const dt = pts[j].at - pts[i].at;
      if (dt < 4.5 * 60_000) continue;
      if (dt > 40 * 60_000) break;
      const dn = pts[j].calls - pts[i].calls;
      if (dn < 10) continue;
      const du = Math.max(0, pts[j].used - pts[i].used);
      if (dt >= 14 * 60_000) {
        const bound = du >= 3 && dn >= 20 ? (du + 0.5) / dn : (du + 1) / dn;
        if (bound < minBound) minBound = bound;
      }
      const rateMin = dn / (dt / 60_000);
      if (dn >= 20 && du >= 2 && rateMin >= minHighStepRatePerMin) {
        busy.push(du / dn);
      }
    }
  }

  // 2. Joint two-parameter fit: (du / dt) = price * (dn / dt) + outside_rate over recent consecutive intervals.
  let fitCost = null;
  const lastAt = pts.at(-1)?.at ?? 0;
  const ivs = [];
  let anchor = null;
  for (const p of pts) {
    if (p.at < lastAt - 90 * 60_000) continue;
    if (!anchor) { anchor = p; continue; }
    const dt = p.at - anchor.at;
    if (dt < 4 * 60_000) continue;
    const dn = Math.max(0, p.calls - anchor.calls);
    const du = Math.max(0, p.used - anchor.used);
    ivs.push({ dt, dn, du, x: dn / dt, y: du / dt });
    anchor = p;
  }
  if (ivs.length >= 4) {
    let wSum = 0, xSum = 0, ySum = 0;
    for (const v of ivs) { wSum += v.dt; xSum += v.dt * v.x; ySum += v.dt * v.y; }
    const mx = xSum / wSum, my = ySum / wSum;
    let sxx = 0, sxy = 0, maxX = 0;
    for (const v of ivs) {
      const dx = v.x - mx;
      sxx += v.dt * dx * dx;
      sxy += v.dt * dx * (v.y - my);
      if (v.x > maxX) maxX = v.x;
    }
    const stdPerMin = Math.sqrt(sxx / wSum) * 60_000;
    if (stdPerMin >= 0.8 && maxX * 60_000 >= minHighStepRatePerMin && sxx > 0) {
      const cHat = sxy / sxx;
      const eHat = my - cHat * mx;
      if (cHat > 0 && eHat >= -1e-9 && (!Number.isFinite(minBound) || cHat <= minBound)) {
        fitCost = cHat;
      }
    }
  }

  // 3. Combine cleanly: busy stretches anchor own cost, upper bound always heals high priors, token check guards drift.
  let cost = baseCost > 0 ? baseCost : 0;
  if (busy.length >= 2) {
    busy.sort((a, b) => a - b);
    const busyCost = busy[Math.floor(busy.length * 0.25)];
    cost = fitCost != null && fitCost >= 0.5 * busyCost && fitCost <= busyCost
      ? 0.5 * busyCost + 0.5 * fitCost : busyCost;
  } else if (busy.length === 1) {
    if (cost === 0 || busy[0] < cost || (baseCost > 0 && busy[0] > baseCost * 1.25)) {
      cost = busy[0];
    }
  }
  if (Number.isFinite(minBound) && (cost === 0 || cost > minBound)) {
    cost = minBound;
  }
  const tc = tokenCheck ?? (win?.estimate?.tokenBase && win?.tokenRecent
    ? { baseTokens: win.estimate.tokenBase.tokens, baseCost: win.estimate.tokenBase.cost, recentTokens: win.tokenRecent }
    : null);
  if (tc && tc.baseTokens > 0 && tc.baseCost > 0 && tc.recentTokens > 0) {
    const tokenCap = tc.baseCost * Math.min(3.0, Math.max(0.4, tc.recentTokens / tc.baseTokens)) * 1.5;
    if (cost > tokenCap) cost = tokenCap;
  }

  // 4. Everything above our own step share in the recent 15-25 min burn is outside use.
  const burn = actualBurn(win?.samples?.length >= 2 ? win.samples : pts);
  const extRate = burn && cost > 0 ? Math.max(0, (burn.used - burn.calls * cost) / burn.dt)
    : (burn && burn.calls === 0 ? burn.rate : 0);
  return { cost, extRate, busyCount: busy.length, minBound, fitCost };
}

// P13: relearn the cost per step when switching from per-call to per-step counting.
// Starts from the separated own-call price times the measured calls/step (default 1.5), as a bounded prior
// so an outside-use spike on slow calls never poisons the migrated step price.
export function migrateToStep(record, ratio = defaultCallsPerStep) {
  if (!record || record.counting === 'step') return false;
  record.counting = 'step';
  record.callsPerStep = record.callsPerStep ?? ratio;
  const meter = record.meter;
  if (!meter?.windows?.length) return true;
  const included = counts(record)[0];
  for (const w of meter.windows) {
    if (w.estimate?.perStep) continue;
    const norm = w.estimate || w.samples?.length
      ? normalizeEstimate(w.estimate, w.samples, included, w.used, Infinity, true) : null;
    const recent = recentCost(w.ticks, norm?.through ?? included, startClock(meter.key, record),
      meter.key === 'codex' ? meter.incStartAt ?? null : null);
    const sep = separateCost(w, norm?.cost ?? 0);
    const oldCost = sep.busyCount > 0 || Number.isFinite(sep.minBound)
      ? Math.min(sep.cost, recent ? recent.cost : Infinity)
      : (recent ? recent.cost : (norm?.cost ?? 0));
    const stepCost = oldCost * ratio;
    const totalPrev = (norm?.priorCount ?? 0) + (norm?.count ?? 0);
    const priorCount = stepCost > 0 ? Math.min(priorCap, Math.max(4, totalPrev)) : 0;
    w.estimate = {
      v: 2,
      cost: priorCount > 0 ? stepCost : 0,
      through: included,
      count: 0,
      spent: 0,
      priorCount,
      priorSpent: priorCount * stepCost,
      unbilled: 0,
      rawRef: w.used,
      drop: null,
      flats: [],
      lastAt: meter.at,
      carried: 'step-migrated',
      perStep: true,
    };
    // Reset ticks and samples to the latest reading so old per-call ratios never mix with new per-step counts.
    w.ticks = [{ at: meter.at, calls: included, used: w.used }];
    w.samples = [{ at: meter.at, calls: included, used: w.used }];
  }
  return true;
}

// P13: effective max wait between steps for a window before the last 5 points (60 s default on 5h step mode,
// unless overridden by explicit max-delay or a higher min-delay; never caps real limits or final 5 points).
function stepCapMs(win, finalGuard, config, stepMode = false) {
  const explicit = config?.tune?.['max-delay'] ? config.tune['max-delay'] * 1000 : null;
  const fallbackCap = (stepMode || win?.estimate?.perStep) && win?.duration === 300 && !finalGuard ? defaultStepMaxGapMs : null;
  const cap = explicit ?? fallbackCap;
  return cap != null ? Math.max(cap, floorMs(config)) : Infinity;
}

// P13: update each window's closed-loop pace controller on a fresh complete meter reading.
// Compares usage really burned over the last 15-20 min on the provider meter against desiredRate
// and adjusts the wait directly, keeping our own step cost separated from outside use and preventing windup.
function paceUpdate(meter, prevMeter, calls, config, startAt = null, stepMode = false, tokenInfo = null) {
  const now = meter.at;
  const goal = config?.tune?.target;
  for (const w of meter.windows ?? []) {
    const prior = prevMeter?.windows?.find(v => v.duration === w.duration && v.since === w.since);
    if (tokenInfo?.medianTokens > 0) w.tokenRecent = tokenInfo.medianTokens;
    else if (prior?.tokenRecent) w.tokenRecent = prior.tokenRecent;
    const weekly = w.duration === 10080;
    const aim = weekly && goal > now ? Math.min(goal, w.reset) : undefined;
    const top = ceilingFor(w.duration, config);
    const norm = w.estimate || w.samples?.length
      ? normalizeEstimate(w.estimate, w.samples, calls, w.used, Math.max(0, margin(w, config) - (aim ? 0 : 1)), true)
      : null;
    const recent = recentCost(w.ticks, norm?.through ?? calls, startAt,
      meter.key === 'codex' ? meter.incStartAt ?? null : null);
    const rawCost = recent ? recent.cost : (norm?.cost ?? 0);
    const isStep = stepMode || !!w.estimate?.perStep;
    const sep = isStep ? separateCost(w, norm?.cost ?? rawCost) : null;
    const cost = sep && sep.cost > 0 ? sep.cost : rawCost;
    if (isStep && w.estimate && sep?.busyCount >= 2 && w.tokenRecent > 0 && !w.estimate.tokenBase && cost > 0) {
      w.estimate.tokenBase = { tokens: w.tokenRecent, cost };
    }
    const unposted = Math.max(0, calls - (norm?.through ?? calls));
    const pending = cost * unposted;
    const burn = actualBurn(w.samples);
    const extRate = sep ? sep.extRate : (burn ? Math.max(0, burn.rate - (burn.calls * cost) / burn.dt) : (prior?.ctrl?.extRate ?? 0));
    const estUsed = (w.highWater ?? w.used) + pending;
    const tr = paceTargetRate(w, now, estUsed, top, aim);
    if (!tr || !(cost > 0)) continue;

    // Require enough expected burn over the lookback (>=0.85 pts in 15m, i.e. >=3.4%/h) and either
    // a real 15-20m meter burn sample or active step-mode pacing (keeping legacy raw fixtures untouched).
    const lookbackMs = burn?.dt ?? burnTargetMs;
    const fastEnough = tr.desiredRate * lookbackMs >= burnSignalPts || (stepMode && tr.evenRate * lookbackMs >= burnSignalPts);
    if (!prior?.ctrl && (!fastEnough || (!burn && !stepMode))) continue;

    const effCap = stepCapMs(w, tr.finalGuard, config, stepMode);
    const openGap = Math.min(effCap, Math.ceil(cost / tr.desiredRate));
    let gap = prior?.ctrl?.gap != null ? Math.min(effCap, prior.ctrl.gap) : openGap;
    let lastUpdated = prior?.ctrl?.at ?? 0;
    let actualRate = prior?.ctrl?.actualRate ?? null;
    let burnUsed = prior?.ctrl?.burnUsed ?? null;
    let burnMs = prior?.ctrl?.burnMs ?? null;

    if (burn && now > lastUpdated && tr.desiredRate > 0) {
      actualRate = burn.rate;
      burnUsed = burn.used;
      burnMs = burn.dt;
      const err = (actualRate - tr.desiredRate) / tr.desiredRate;
      const stepFactor = Math.min(1.5, Math.max(0.25, (lastUpdated ? now - lastUpdated : refreshMs) / refreshMs));
      // openGap is already bounded by effCap (60 s in 5h step mode), so braking from a low gap stays responsive without windup.
      const ref = Math.max(gap, openGap, 2000);
      const rawDelta = paceGain * err * ref * stepFactor;
      const delta = Math.max(-0.35 * ref, Math.min(0.40 * ref, rawDelta));
      const upper = Number.isFinite(effCap) ? effCap : openGap * paceScaleMax;
      gap = Math.max(0, Math.min(upper, Math.round(gap + delta)));
      lastUpdated = now;
    } else if (!burn) {
      // Before 15 min of meter history exist, track openGap directly (capped at effCap) so early drift is smooth.
      gap = openGap;
    }

    w.ctrl = {
      gap,
      desiredRate: tr.desiredRate,
      actualRate,
      burnUsed,
      burnMs,
      extRate,
      ownCost: cost,
      at: lastUpdated || now,
      ...(Number.isFinite(prior?.ctrl?.lastGap) && { lastGap: Math.min(effCap, prior.ctrl.lastGap) }),
    };
  }
}

// Uncapped spacing = average charge per admitted start / sustainable charge per ms.
// A known reserve is a hold until reset, not a finite rate with a tiny refill.
function spacing(label, points, estimate, calls, remaining, horizon, until, now, win = null, given = null, startAt = null,
  { top, aim, tag = '', codexIncAt = null, config = null } = {}) {
  const norm = estimate || points?.length
    ? normalizeEstimate(estimate, points, calls, points?.at(-1)?.used ?? 0, remaining, !!win)
    : { v: 2, cost: 0, through: calls, count: 0, spent: 0, priorCount: 0, priorSpent: 0, migrated: false };
  const totalCount = norm.priorCount + norm.count;
  const totalSpent = norm.priorSpent + norm.spent;
  const recent = win ? recentCost(win.ticks, norm.through, startAt, codexIncAt) : given;
  const sep = win?.estimate?.perStep ? separateCost(win, norm.cost) : null;
  const cost = sep && sep.cost > 0 ? sep.cost : (recent ? recent.cost : norm.cost);
  const count = norm.count;
  const spent = norm.spent;
  const unposted = Math.max(0, calls - norm.through);
  const pending = cost * unposted;
  const available = Math.max(0, remaining - pending);
  const hold = available <= 0 || cost > available;
  let gap = hold ? until - now : cost ? Math.ceil(cost * horizon / available) : defaultGapMs;
  // Pace: this window's linear share of its reserve by now, against its high-water mark and pending spend
  // (plus estimated external spend since the last reading when closed-loop pacing is active).
  let pace = null;
  let warm = false;
  let ctrl = null;
  if (win) {
    const extRate = sep?.extRate ?? win.ctrl?.extRate ?? 0;
    const extSince = extRate ? Math.min(5, extRate * Math.max(0, now - (norm.lastAt ?? now))) : 0;
    const estUsed = (win.highWater ?? win.used) + pending + extSince;
    const tr = paceTargetRate(win, now, estUsed, top ?? ceilings[win.duration], aim);
    if (tr) {
      pace = { target: tr.target, slack: tr.slack, estUsed, desiredRate: tr.desiredRate,
        baseRate: tr.baseRate, evenRate: tr.evenRate, finalGuard: tr.finalGuard };
    } else {
      const start = win.claimed ?? win.reset - win.duration * 60000;
      const share = Math.min(1, Math.max(0, (now - start) / ((aim ?? win.reset) - start)));
      const target = (top ?? ceilings[win.duration]) * share;
      pace = { target, slack: target - (win.highWater ?? win.used) - pending, estUsed };
    }
    const effCap = stepCapMs(win, !!tr?.finalGuard, config, !!win.estimate?.perStep);
    if (!hold && cost > 0 && win.ctrl && tr && tr.desiredRate > 0) {
      const openGap = Math.min(effCap, cost / tr.desiredRate);
      const ctrlGap = Number.isFinite(win.ctrl.gap) ? Math.min(effCap, win.ctrl.gap) : openGap;
      const refRate = win.ctrl.desiredRate > 0 ? win.ctrl.desiredRate : tr.desiredRate;
      // Between 5-min probes, adjust smoothly if live estimated usage shifted desiredRate (still bounded by effCap).
      const rateRatio = Math.max(0.5, Math.min(2.0, refRate / tr.desiredRate));
      let targetGap = ctrlGap > 0
        ? Math.max(0, Math.round(ctrlGap * rateRatio))
        : (rateRatio > 1.05 ? Math.round(openGap * (rateRatio - 1)) : 0);
      // P13 E: in the last 5 points, never shorten below a smooth floor that respects even pace.
      if (tr.finalGuard && tr.slack < 0) {
        targetGap = Math.max(targetGap, Math.round(openGap * 0.5));
      }
      targetGap = Math.min(effCap, targetGap);
      if (Number.isFinite(win.ctrl.lastGap)) {
        // P13 B: move the wait smoothly a little at each step; clamp stale high lastGap to effCap immediately.
        const prevGap = Math.min(effCap, win.ctrl.lastGap);
        const maxDelta = Math.max(350, Math.round(0.12 * Math.max(prevGap, targetGap)));
        const delta = Math.max(-maxDelta, Math.min(maxDelta, targetGap - prevGap));
        gap = Math.max(0, Math.min(effCap, Math.round(prevGap + delta)));
      } else {
        gap = targetGap;
      }
      ctrl = {
        gap: ctrlGap,
        desiredRate: tr.desiredRate,
        actualRate: win.ctrl.actualRate,
        burnUsed: win.ctrl.burnUsed,
        burnMs: win.ctrl.burnMs,
        extRate,
        openGap: Math.ceil(openGap),
        targetGap,
        finalGuard: tr.finalGuard,
        defaultCap: Number.isFinite(effCap) && !config?.tune?.['max-delay'] ? effCap : null,
      };
    } else if (!hold && win.estimate?.perStep && win.duration === 300 && !tr?.finalGuard) {
      gap = Math.min(effCap, gap);
    } else if (!hold && !recent && cost > 0 && pace.slack >= 1) {
      // Too few ticks to price a start, yet clearly behind pace: a bounded shared warm-up. At the pooled price
      // one settle period spends at most half the slack, and never faster than the anti-burst floor.
      const bound = Math.max(defaultGapMs, Math.ceil(settleMs * cost / (pace.slack / 2)));
      if (bound < gap) {
        gap = bound;
        warm = true;
      }
    }
  }
  // A changed setting or updated closed-loop wait changes the basis so obsolete debt never stalls an adjustment.
  const basis = (norm.migrated ? 'migrated' : (recent && !sep) ? 'span:' + +recent.rise.toFixed(2) + '/' + recent.starts
    : totalCount + ':' + totalSpent.toFixed(6)) + tag + (ctrl ? ' ctrl:' + Math.round(ctrl.gap / 250) + ':' + Math.round(gap / 250) : '');
  return {
    label, gap, cost, count, spent, totalCount, totalSpent,
    unposted, pending, available, hold, until, basis, migrated: !!norm.migrated, recent: sep ? null : recent,
    pace, warm, ctrl, capped: false,
    since: win?.since, carried: norm.carried,
  };
}

export function policy(meter, now, calls = meter?.calls ?? 0, paidCalls = meter?.paidCalls ?? 0, startAt = null, config, modeAt = null) {
  const windows = (meter?.windows ?? []).filter(w => usable(w, now));
  const fresh = !!meter && meter.at <= now && now - meter.at < maxAgeMs;
  const end = meter?.creditBase?.end ?? monthEndFor(now);
  const bridge = fresh && meter.key === 'codex' && meter.canBridge === true && meter.balance > 0 &&
    now < end && windows.some(w => w.used === 100);
  const forecast = bridge ? creditForecast(windows, now, end, meter.at) : null;
  const rates = [];
  let monitored;
  // P12: with a target date the weekly window paces to it, and only warns once the date or the ceiling is reached.
  const goal = config?.tune?.target;
  let warnOnly = goal === undefined ? weeklyMonitored(meter, config) : now >= goal;
  const paidStartAt = meter?.key === 'codex' ? (modeAt?.credits ?? meter.creditStartAt ?? null) : null;
  const incStartAt = meter?.key === 'codex' ? (modeAt?.included ?? meter.incStartAt ?? null) : null;
  if (bridge) {
    // Budget only over the time credits could actually be used. Never activate
    // from a forecast, a high-water mark, a lag allowance or another provider.
    const meterPaid = meter.paidCalls ?? paidCalls;
    const meterPaidAt = meter.creditStartAt ?? (paidCalls === meterPaid ? paidStartAt : null);
    const poisoned = !meter.creditEstimate?.bounded &&
      hasUncountedCreditTicks(meter.creditTicks, meterPaid, meterPaidAt);
    const creditEst = poisoned ? {
      v: 2, cost: 0, through: meterPaid, count: 0, spent: 0, priorCount: 0, priorSpent: 0,
      unbilled: 0, rawRef: meter.creditEstimate?.rawRef ?? 0, drop: null, flats: [],
      lastAt: meter.at, migrated: true, bounded: true,
    } : meter.creditEstimate;
    rates.push(spacing('credits', poisoned ? [] : meter.creditSamples, creditEst, paidCalls,
      meter.balance, forecast?.paidMs || end - now, end, now, null, recentCredit(meter.creditTicks, paidStartAt)));
  } else {
    for (const w of windows) {
      const weekly = w.duration === 10080;
      const paced = weekly && goal > now;
      const aim = paced ? Math.min(goal, w.reset) : undefined;
      const reserve = reserveOf(w.duration, config);
      const tag = (paced ? ' target:' + goal : '') + (reserve === undefined ? '' : ' reserve:' + reserve);
      // One point of headroom is kept back for rounded readings; a target aims at the ceiling itself.
      const rate = spacing(labels[w.duration], w.samples, w.estimate, calls,
        Math.max(0, margin(w, config) - (paced ? 0 : 1)), (aim ?? w.reset) - now, w.reset, now, w, null, startAt,
        { top: ceilingFor(w.duration, config), aim, tag, codexIncAt: incStartAt, config });
      if (paced) {
        rate.aim = aim;
        if (rate.hold) warnOnly = true;
      }
      // Still require, price and report both windows. Never ignore actual exhaustion.
      if (weekly && warnOnly && Math.max(w.used, w.highWater ?? 0) < 100) {
        monitored = rate;
      } else rates.push(rate);
    }
  }
  if (!rates.length && meter?.bootstrap) {
    rates.push(spacing('starter', [], null, 0, 1, refreshMs, meter.at + refreshMs, now));
  }
  // Billing lag with no price in any window: a start costs an unknown amount until a reading shows it, so admit at most
  // spanStarts unconfirmed starts, then wait one reading period from the last start for the meter to confirm or price
  // them. Once any window has a price, its pending spend guards the lag instead.
  if (!rates.some(r => r.cost > 0)) {
    for (const r of rates) {
      if (!r.hold && r.unposted >= spanStarts) Object.assign(r, { capped: true, gap: refreshMs });
    }
  }
  rates.sort((a, b) => Number(b.hold) - Number(a.hold) || b.gap - a.gap);
  return { bridge, forecast, windows, fresh, rates, limiting: rates[0], monitored, warnOnly,
    complete: [300, 10080].every(d => windows.some(w => w.duration === d)) };
}

// P13: what a complete, successful reading saves for Claude and Gemini so they can continue pacing through failed
// readings (including 429s) with no 30-minute cut-off. Saves every window's latest usage, cost, measured outside burn
// rate, last pace gap and reset time, so a running estimate can stop 5 points before the limit and start any reset
// block cleanly at the even pace.
function reliableFrom(meter, included, config, startAt = null) {
  const p = policy(meter, meter.at, included, 0, startAt, config);
  if (p.bridge || !p.windows.length) return null;
  const allRates = p.monitored ? [...p.rates, p.monitored] : p.rates;
  const rates = [];
  for (const r of allRates) {
    const w = p.windows.find(v => labels[v.duration] === r.label);
    if (!w) continue;
    const burn = actualBurn(w.samples);
    const localBurn = burn && burn.calls > 0 && r.cost > 0 ? (burn.calls * r.cost) / burn.dt : 0;
    const extRate = Number.isFinite(w.ctrl?.extRate) ? w.ctrl.extRate
      : (burn ? Math.max(0, burn.rate - localBurn) : 0);
    rates.push({
      label: r.label,
      duration: w.duration,
      used: Math.max(w.used, w.highWater ?? w.used),
      gap: r.hold ? 0 : r.gap,
      cost: r.cost,
      extRate,
      capped: r.capped,
      available: r.available,
      reset: w.reset,
      since: w.since,
      aim: r.aim,
      hold: !!r.hold,
    });
  }
  return rates.length ? { at: meter.at, calls: included, rates } : null;
}

// P13: when a block resets while readings are failing, record the call count at the first step of the new block
// so steps in the new block stay exact even past the 200-entry recent-starts log.
function rollBlindBlocks(record, now) {
  const rel = record.reliable;
  if (!rel?.rates?.length) return;
  const inc = counts(record)[0];
  for (const r of rel.rates) {
    if (!Number.isFinite(r.reset) || now < r.reset) continue;
    const periodMs = (r.duration ?? (r.label === '5h' ? 300 : 10080)) * 60_000;
    const curStart = r.reset + Math.floor((now - r.reset) / periodMs) * periodMs;
    if (r.blockStart !== curStart) {
      r.blockStart = curStart;
      r.blockBaseCalls = inc;
    }
  }
}

const counts = r => [(r.calls ?? 0) - (r.paidCalls ?? 0), r.paidCalls ?? 0];
const codexMode = (key, r) => key === 'codex' ? {
  included: r?.modeAt?.included ?? (r && !r.bridge ? r.admittedAt : undefined),
  credits: r?.modeAt?.credits ?? (r?.bridge ? r.admittedAt : undefined),
} : null;
const budget = (r, now, config) => policy(r.meter, now, ...counts(r), startClock(r.meter?.key, r), config, codexMode(r.meter?.key, r));
const sameMode = (r, p) => !!r.bridge === p.bridge;
const floorMs = config => (config.tune?.['min-delay'] ?? 0) * 1000;
// P12: the shortest delay only lengthens. The longest shortens a pace, never a reserve hold or the unconfirmed-start cap.
const gapFor = (r, config) => {
  const gap = config.seconds ? Math.max(config.seconds * 1000, r.cost || r.capped ? r.gap : 0) : r.gap;
  const cap = config.tune?.['max-delay'];
  return Math.max(floorMs(config), cap && !r.hold && !r.capped ? Math.min(gap, cap * 1000) : gap);
};

// The last start in this billing mode: a credit-funded start never anchors included spacing, nor the reverse.
// Records from before P04 know only their latest start, which anchors only the mode it was last planned in.
function lastStart(record, bridge, config) {
  if (record.modeAt) return record.modeAt[bridge ? 'credits' : 'included'];
  const last = record.admittedAt ?? (record.id === config.id ? record.slot : undefined);
  return !!record.bridge === bridge ? last : undefined;
}
const interval = (p, config) => Math.max(0, ...p.rates.map(r => gapFor(r, config)));

// P13: for Claude and Gemini, any failed reading (including 429/refused) carries on at the last pace with no 30-min
// cut-off. Keeps a running estimate (last reading + our steps + measured outside use) and pauses only when within
// 5 points of the limit (waiting for a reading or the reset). If a block resets meanwhile, starts the new block at
// the even pace. Codex keeps strict holds because past its limit it spends paid credits.
function fallback(record, config, at, p) {
  const key = record.meter?.key ?? record.key ?? config?.provider;
  if (!fallbackKeys.includes(key) || p.bridge || record.limitReached) return null;
  const lapsed = !!(record.probe && !(record.probe.expires > at));
  const failed = !!(record.error || lapsed);
  if (!failed && p.complete) return null;

  const monitor = weeklyMonitored(record.meter, config, key) && config?.tune?.target === undefined
    ? true : p.warnOnly;
  let rel = record.reliable ?? (monitor ? record.reliable5h : null);
  if (!rel && failed && record.meter?.windows?.length) {
    rel = reliableFrom(record.meter, record.meter.calls ?? 0, config, startClock(key, record));
  }
  if (!rel && !failed) return null;

  const incCalls = counts(record)[0];
  const refresh = Math.max(at, record.nextRead ?? 0, record.probe?.expires ?? 0);
  const coldCost = coldStepCost[key] ?? 0.25;

  // Starting with nothing saved (no prior meter or reliable snapshot) when the first probe fails:
  // pace conservatively on a 5h even pace and stop 5 points before the limit.
  if (!rel) {
    const startAt = record.failedSince ?? at;
    const baseCalls = record.failedCalls ?? 0;
    const steps = Math.max(0, incCalls - baseCalls);
    const top = ceilingFor(300, config);
    const periodMs = 300 * 60_000;
    const estUsed = steps * coldCost;
    const stopAt = Math.max(0, top - blindStopMargin);
    const hitLimit = estUsed >= stopAt || estUsed + coldCost > stopAt + 1e-9;
    const evenGap = Math.ceil(coldCost * periodMs / Math.max(1, top));
    const waitGap = gapFor({ cost: coldCost, gap: evenGap, hold: false, capped: false }, config);
    return {
      at: startAt, gap: waitGap, provisional: steps, estUsed, primaryLabel: '5h',
      cold: true, resetLabels: [], hold: hitLimit ? '5h' : null, holdSlot: refresh,
    };
  }

  if (at < rel.at) return null;
  const evals = [];
  for (const r of rel.rates) {
    const duration = r.duration ?? (r.label === '5h' ? 300 : 10080);
    const periodMs = duration * 60_000;
    const liveWin = record.meter?.windows?.find(w => w.duration === duration);
    const reset = Number.isFinite(r.reset) ? r.reset : (liveWin?.reset ?? Infinity);
    const top = ceilingFor(duration, config);
    const baseUsed = Number.isFinite(r.used) ? r.used
      : (liveWin ? Math.max(liveWin.used, liveWin.highWater ?? liveWin.used)
        : Math.max(0, top - (r.available ?? 0) - 1));

    if (r.label === '7d' && monitor) {
      // Monitored 7d does not pace, unless the last reading itself hit 100% exhaustion before reset.
      if (baseUsed >= 100 && (!Number.isFinite(reset) || at < reset)) {
        evals.push({ label: '7d', top: 100, estUsed: baseUsed, waitGap: 0, hitLimit: true, didReset: false, until: reset });
      }
      continue;
    }

    const cost = r.cost > 0 ? r.cost : coldCost;
    const extRate = r.extRate ?? 0;
    const didReset = Number.isFinite(reset) && at >= reset;
    let estUsed, waitGap, until;
    if (didReset) {
      const cycles = Math.floor((at - reset) / periodMs);
      const curStart = reset + cycles * periodMs;
      const curReset = curStart + periodMs;
      const stepsInBlock = r.blockStart === curStart && Number.isFinite(r.blockBaseCalls)
        ? Math.max(0, incCalls - r.blockBaseCalls)
        : (record.starts ?? []).filter(s => s[0] >= curStart).length;
      const elapsedInBlock = Math.max(0, at - curStart);
      estUsed = cost * stepsInBlock + extRate * elapsedInBlock;
      const evenRate = top / periodMs;
      const localEvenRate = Math.max(evenRate * 0.1, evenRate - extRate);
      const evenGap = Math.ceil(cost / localEvenRate);
      waitGap = gapFor({ cost, gap: evenGap, hold: false, capped: false }, config);
      until = curReset;
    } else {
      const freshLive = p.fresh && liveWin && usable(liveWin, at);
      const stepsSince = freshLive ? Math.max(0, incCalls - (record.meter.calls ?? incCalls)) : Math.max(0, incCalls - rel.calls);
      const elapsed = Math.max(0, at - (freshLive ? record.meter.at : rel.at));
      const used0 = freshLive ? Math.max(liveWin.used, liveWin.highWater ?? liveWin.used) : baseUsed;
      estUsed = used0 + cost * stepsSince + extRate * elapsed;
      const evenRate = top / periodMs;
      const fallbackGap = r.cost > 0 && Number.isFinite(r.gap) && !r.hold
        ? r.gap : Math.ceil(cost / Math.max(evenRate * 0.1, evenRate - extRate));
      waitGap = gapFor({ cost, gap: fallbackGap, hold: false, capped: false }, config);
      until = reset;
    }
    const stopAt = Math.max(0, top - blindStopMargin);
    const hitLimit = (!didReset && baseUsed >= top) || estUsed >= stopAt || (cost > 0 && estUsed + cost > stopAt + 1e-9);
    evals.push({ label: r.label, top, estUsed, waitGap, hitLimit, didReset, until });
  }
  if (!evals.length) return null;

  const held = evals.filter(e => e.hitLimit);
  const hold = held.length ? held.map(e => e.label).join(', ') : null;
  const holdReset = held.length ? Math.max(...held.map(e => e.until)) : Infinity;
  const holdSlot = held.length
    ? (refresh > at ? Math.min(refresh, holdReset) : (Number.isFinite(holdReset) && holdReset > at ? holdReset : at))
    : refresh;
  const primary = (held.length ? held : evals).reduce((a, b) =>
    (b.estUsed / Math.max(1, b.top)) > (a.estUsed / Math.max(1, a.top)) ? b : a);
  return {
    at: rel.at,
    gap: Math.max(0, ...evals.map(e => e.waitGap)),
    provisional: Math.max(0, incCalls - rel.calls),
    estUsed: primary.estUsed,
    primaryLabel: primary.label,
    cold: false,
    resetLabels: evals.filter(e => e.didReset).map(e => e.label),
    hold,
    holdSlot,
  };
}

// Only actual releases advance the ledger. A long deferral quotes the first
// unclaimed opening; it is not a promise or a placeholder in a future queue.
export function reserve(record, config, at, ahead = 0) {
  const p = budget(record, at, config);
  const { limiting, rates, bridge } = p;
  const fb = fallback(record, config, at, p);
  const knownGap = fb
    ? Math.max(0, ...rates.filter(r => !r.capped).map(r => gapFor(r, config)))
    : interval(p, config);
  const gap = Math.max(knownGap, fb?.gap ?? 0);
  const holds = rates.filter(r => r.hold);
  const refresh = Math.max(at, record.nextRead ?? 0, record.probe?.expires ?? 0);
  if (holds.length) {
    const reason = holds.map(r => r.label === '7d' && p.warnOnly
      ? '7d provider exhausted' : r.label + (r.pending || r.available ? ' in-flight headroom' : ' reserve')).join(', ');
    return { gap, slot: Math.max(...holds.map(r => r.until)), reason, blocked: true, bridge, fallback: fb };
  }
  const starter = record.meter?.bootstrap && !record.denied &&
    (record.calls ?? 0) === record.meter.calls + record.meter.paidCalls;
  if (record.probe?.expires > at || (!fb && (!p.fresh || (!p.complete && !starter) || record.probe || record.error))) {
    const reason = record.limitReached ? 'provider limit reached' : record.error && !fb ? 'meter refresh failed'
      : record.probe?.expires > at ? 'meter refreshing' : record.probe ? 'interrupted probe'
      : !p.fresh ? 'missing/stale meter' : 'window missing or reset';
    return { gap, slot: record.limitReached?.until ?? refresh, reason, blocked: true, bridge, fallback: fb };
  }
  if (fb?.hold) {
    return {
      gap, slot: fb.holdSlot,
      reason: 'fallback estimate within ' + blindStopMargin + ' points of ' + fb.hold + ' limit',
      blocked: true, bridge, fallback: fb,
    };
  }
  const last = lastStart(record, bridge, config);
  // Keep debt from the last admission even if a later sample is flatter.
  // Retire each constraint independently on reset or a billing mode switch.
  const previous = sameMode(record, p) ? (record.due ?? []).filter(d => d.until > at) : [];
  // Anchor the interval to the reading or admission, not a repeatedly
  // shrinking time-to-reset at each retry. Each queued start still rechecks.
  const anchored = record.meter ? budget(record, Math.max(last ?? 0, record.meter.at), config) : { rates: [] };
  const dueRates = fb ? anchored.rates.filter(r => !r.capped) : anchored.rates;
  const due = dueRates.map(r => {
    // Debt belongs to the window instance it was taken in; a renewed window starts without it.
    const prev = previous.find(d => d.label === r.label &&
      (d.since != null ? d.since === r.since : Math.abs(d.until - r.until) <= 30_000));
    // Keep debt while estimate evidence is unchanged (no free burst on unconfirmed flat reports),
    // or while warming up under v2. Reprice when credible new evidence or v1 migration updates basis.
    // A window clearly behind its pace drops obsolete debt; the interval from the last start still applies.
    const keepDebt = prev?.v === 2 && !(r.pace?.slack >= 1) &&
      (prev.basis === r.basis || (r.cost === 0 && !r.migrated));
    const debt = keepDebt ? prev.slot : 0;
    let next = Math.max(debt, last == null ? 0 : last + gapFor(r, config));
    // An older, longer wait never outlasts the longest delay.
    const cap = config.tune?.['max-delay'];
    if (cap && last != null && !r.hold && !r.capped) next = Math.min(next, last + Math.max(cap * 1000, floorMs(config)));
    return { label: r.label, until: r.until, since: r.since, v: 2, basis: r.basis, slot: next };
  });
  const slot = Math.max(at, ...due.map(d => d.slot), fb && last != null ? last + fb.gap : 0) + ahead * gap;
  // P05: one banked consecutive start (see admit) may start inside the gap, for the caller at the head of the queue
  // only, in the same billing mode and while the banking start's own interval lasts. Every hold, in-flight headroom
  // and meter check above still applies first; nothing else is ever exempt.
  const bank = record.allowance;
  const banked = !fb && !!bank && ahead === 0 && bank.bridge === !!bridge && at < bank.at + bank.gap &&
    (!bank.shortOnly || p.warnOnly) && slot > at && !(floorMs(config) && last != null && at < last + floorMs(config));
  const fbMins = fb ? Math.max(0, Math.round((at - fb.at) / 60_000)) : 0;
  return { gap, slot: banked ? at : slot, due, banked, reason: banked ? 'banked consecutive start'
    : fb ? 'fallback: no reading for ' + fbMins + ' min, continuing at the last pace, estimated ' + fb.estUsed.toFixed(1) + '%'
    : starter ? 'one reset starter' : limiting.label + (limiting.aim && limiting.cost ? ' target' : limiting.cost ? ' average'
      : limiting.capped ? ' unconfirmed starts' : ' warming up'),
    bridge, fallback: fb };
}

// Tickets exist only while the originating hook can still be alive. Wakeups
// re-enter this transaction; a delayed first release shifts the next one too.
const tickets = (record, config, now) => record.id === config.id
  ? (record.waiters ?? []).filter(t => t.expires > now) : [];

export function admit(record, config, now, token, stop = now + hookBudgetMs) {
  if (!config.id) return { action: 'off' };
  const queue = tickets(record, config, now);
  const index = queue.findIndex(t => t.token === token);
  const ahead = index < 0 ? queue.length : index;
  const plan = reserve(record, config, now, ahead);
  const { slot, reason, bridge } = plan;
  if (plan.due) {
    record.due = plan.due;
    record.bridge = bridge;
  }
  record.id = config.id;
  record.lastHook = now;
  record.waiters = queue;
  delete record.queue; // obsolete burst bucket
  if ((plan.blocked && slot <= now) || slot > stop || now >= stop || ahead >= 16) {
    if (index >= 0) queue.splice(index, 1);
    record.defer = { at: now, slot, reason };
    return { action: 'defer', ...plan };
  }
  if (slot > now) {
    const ticket = { token, slot, expires: Math.min(stop + 1, slot + 2000, now + leaseMs) };
    if (index < 0) queue.push(ticket);
    else queue[index] = ticket;
    return { action: 'wait', ...plan };
  }
  if (index >= 0) queue.splice(index, 1);
  const p = budget(record, now, config);
  const { rates } = p;
  // P05: an included start after at least two of its intervals of idle inside the same window instances banks exactly
  // one consecutive start, so a worker's nested tool call need not wait a whole interval more; the idle it spends was
  // never used. Idle across a window reset or a billing-mode switch is not this window's allowance (the reset already
  // renewed it), credits never bank, a banked start never banks another, and both starts are charged in full below.
  const before = lastStart(record, bridge, config);
  // Each window instance's `since` is when it was first seen; a start before it belongs to an older instance.
  const opened = p.windows.length === 2 ? Math.max(...p.windows.map(w => w.since ?? Infinity)) : Infinity;
  if (plan.banked || plan.fallback || bridge || before == null || before < opened || !(plan.gap > 0) || now - before < 2 * plan.gap) {
    delete record.allowance;
  } else {
    record.allowance = { at: now, gap: plan.gap, bridge: false };
    if (p.warnOnly) record.allowance.shortOnly = true;
  }
  record.admittedAt = now;
  record.modeAt = { ...record.modeAt, [bridge ? 'credits' : 'included']: now };
  record.slot = now;
  record.bridge = bridge;
  record.due = rates.map(r => ({
    label: r.label, until: r.until, since: r.since, v: 2, basis: r.basis, slot: now + gapFor(r, config),
  }));
  // P13 B: remember the smoothed gap used on this step so the next step glides from it.
  if (record.meter?.windows) {
    for (const r of rates) {
      if (!r.ctrl) continue;
      const w = record.meter.windows.find(v => labels[v.duration] === r.label && v.since === r.since);
      if (w?.ctrl) w.ctrl.lastGap = r.gap;
    }
  }
  if (!record.reliable && record.error && record.meter?.windows?.length && fallbackKeys.includes(record.meter.key)) {
    record.reliable = reliableFrom(record.meter, record.meter.calls ?? 0, config, startClock(record.meter.key, record));
  }
  rollBlindBlocks(record, now);
  record.calls = (record.calls ?? 0) + 1;
  record.starts = [...(record.starts ?? []), [now, workerTag]].slice(-startsCap);
  if (bridge) record.paidCalls = (record.paidCalls ?? 0) + 1;
  delete record.defer;
  return { action: 'start', ...plan };
}

// P13 A: group a session's parallel tool calls into one step.
// - Claude PostToolBatch: fires once per batch before the next model request; counts 1 step and waits smoothly,
//   never blocking/denying (refusals stay in PreToolUse). Deduplicates batch 1 against tool_use_ids already counted.
//   If PostToolBatch returns defer (limit reached, 16 already waiting, or hook budget hit), the model request still
//   goes out, so that step is still counted.
// - Claude PreToolUse (for sessions known to fire PostToolBatch): limit/outage gate only; waits whenever a short-lived
//   block (such as a meter refresh retry) clears inside the hook's budget, and refuses only when it does not.
// - PreToolUse without PostToolBatch (Claude sessions before the settings file watcher picks up PostToolBatch, Codex,
//   Gemini): coalesces parallel calls from the same session within burstWindowMs (or while the burst's leader is waiting)
//   into one shared step and one shared wait.
function pruneMap(obj, keep) {
  if (!obj) return {};
  const out = {};
  for (const [k, v] of Object.entries(obj)) if (keep(v)) out[k] = v;
  return out;
}

function recordBatchSize(record, n) {
  if (!(n >= 1)) return;
  const prev = record.callsPerStep;
  record.callsPerStep = Number.isFinite(prev) ? +(prev * 0.85 + n * 0.15).toFixed(3) : n;
}

// P13: count an outgoing PostToolBatch step even when admit() returns defer, since PostToolBatch never blocks.
function countBatchDefer(record, config, now, result, tag) {
  const p = budget(record, now, config);
  const bridge = result.bridge ?? p.bridge;
  record.admittedAt = now;
  record.modeAt = { ...record.modeAt, [bridge ? 'credits' : 'included']: now };
  record.slot = now;
  record.bridge = bridge;
  delete record.allowance;
  if (!result.blocked) {
    const prevDue = sameMode(record, { bridge }) ? (record.due ?? []).filter(d => d.until > now) : [];
    record.due = p.rates.filter(r => !r.hold).map(r => {
      const prev = prevDue.find(d => d.label === r.label &&
        (d.since != null ? d.since === r.since : Math.abs(d.until - r.until) <= 30_000));
      return {
        label: r.label, until: r.until, since: r.since, v: 2, basis: r.basis,
        slot: Math.max(prev?.slot ?? 0, now + gapFor(r, config)),
      };
    });
  }
  if (!record.reliable && record.error && record.meter?.windows?.length && fallbackKeys.includes(record.meter.key)) {
    record.reliable = reliableFrom(record.meter, record.meter.calls ?? 0, config, startClock(record.meter.key, record));
  }
  rollBlindBlocks(record, now);
  record.calls = (record.calls ?? 0) + 1;
  record.starts = [...(record.starts ?? []), [now, tag || workerTag]].slice(-startsCap);
  if (bridge) record.paidCalls = (record.paidCalls ?? 0) + 1;
}

export function admitStep(record, config, now, token, stop = now + hookBudgetMs, meta = {}) {
  if (!config.id) return { action: 'off' };
  const event = meta.event ?? '';
  const tag = meta.tag ?? workerTag;
  const provider = meta.provider ?? record.meter?.key ?? '';
  const toolUseId = meta.toolUseId ?? '';
  const toolIds = Array.isArray(meta.toolIds) ? meta.toolIds : [];
  const batchSize = Math.max(1, Number(meta.batchSize) || toolIds.length || 1);

  if (record.batchSessions) record.batchSessions = pruneMap(record.batchSessions, at => now - at <= batchSessionTtlMs);
  if (record.preCounted) record.preCounted = pruneMap(record.preCounted, at => now - at <= 15 * 60_000);
  if (record.bursts) {
    record.bursts = pruneMap(record.bursts, b => (b.started ? now - b.startedAt <= burstWindowMs : b.expires > now));
  }

  // Claude native PostToolBatch: count and wait once per batch, never block.
  if (event === 'PostToolBatch') {
    migrateToStep(record);
    if (tag) (record.batchSessions ??= {})[tag] = now;
    recordBatchSize(record, batchSize);
    if (toolIds.length && record.preCounted && toolIds.some(id => id in record.preCounted)) {
      for (const id of toolIds) delete record.preCounted[id];
      return { action: 'start', grouped: true, reason: 'batch already counted in PreToolUse' };
    }
    const result = admit(record, config, now, token, stop);
    if (result.action === 'defer') {
      countBatchDefer(record, config, now, result, tag);
      return { ...result, counted: true };
    }
    return result;
  }

  // Claude PreToolUse when this session has already fired PostToolBatch: real-limit gate only.
  // Match admit(): wait whenever the next slot fits inside the hook's time budget; refuse only when it does not.
  if (provider === 'claude' && tag && record.batchSessions?.[tag]) {
    const plan = reserve(record, config, now, 0);
    record.id = config.id;
    record.lastHook = now;
    if (plan.blocked) {
      if (plan.slot <= now || plan.slot > stop || now >= stop) {
        record.defer = { at: now, slot: plan.slot, reason: plan.reason };
        return { action: 'defer', ...plan };
      }
      return { action: 'wait', gate: true, ...plan };
    }
    return { action: 'start', gate: true, ...plan, reason: 'PostToolBatch paces this session' };
  }

  // PreToolUse with a known session tag (Claude sessions that have not fired PostToolBatch yet, Codex, Gemini):
  // coalesce simultaneous parallel calls from one session into one step and one wait.
  if (tag) {
    migrateToStep(record);
    const activeBurst = record.bursts?.[tag];
    if (activeBurst && activeBurst.token !== token) {
      const plan = reserve(record, config, now, 0);
      record.id = config.id;
      record.lastHook = now;
      if (plan.blocked) {
        if (plan.slot <= now || plan.slot > stop || now >= stop) {
          record.defer = { at: now, slot: plan.slot, reason: plan.reason };
          return { action: 'defer', ...plan };
        }
        return { action: 'wait', grouped: true, ...plan };
      }
      if (activeBurst.started && now - activeBurst.startedAt <= burstWindowMs) {
        activeBurst.size = (activeBurst.size ?? 1) + 1;
        recordBatchSize(record, activeBurst.size);
        if (toolUseId) (record.preCounted ??= {})[toolUseId] = now;
        return { action: 'start', grouped: true, ...plan, reason: 'grouped in active step' };
      }
      if (!activeBurst.started && activeBurst.expires > now) {
        if (activeBurst.slot > stop || now >= stop) {
          record.defer = { at: now, slot: activeBurst.slot, reason: plan.reason };
          return { action: 'defer', ...plan, slot: activeBurst.slot };
        }
        if (activeBurst.slot > now) {
          return { action: 'wait', grouped: true, ...plan, slot: activeBurst.slot };
        }
      }
    }
    const result = admit(record, config, now, token, stop);
    if (result.action === 'wait') {
      (record.bursts ??= {})[tag] = {
        token, slot: result.slot, started: false, size: 1,
        expires: Math.min(stop + 1, result.slot + 2000, now + leaseMs),
      };
    } else if (result.action === 'start') {
      (record.bursts ??= {})[tag] = { token, slot: now, started: true, startedAt: now, size: 1 };
      recordBatchSize(record, 1);
      if (toolUseId) (record.preCounted ??= {})[toolUseId] = now;
    } else if (record.bursts?.[tag]?.token === token) {
      delete record.bursts[tag];
    }
    return result;
  }

  return admit(record, config, now, token, stop);
}

// Probe leases deduplicate reports and hooks in every linked checkout. An
// interrupted owner leaves at most one cooldown, not a lock or a live ticket.
export function claim(record, now, token) {
  if (record.probe?.expires > now || record.nextRead > now) return false;
  record.nextRead = now + refreshMs;
  record.probe = { token, at: now, expires: now + probeMs + lockMs, counts: counts(record) };
  return true;
}

// Providers may omit an exhausted bucket's successor until its first use.
// A *successful* probe may authorize one starter after a known boundary or
// an explicit unused bucket, never for missing live data or a failed request.
function bootstrapWindows(raw, old, next, now) {
  const missing = [300, 10080].filter(d => !next.windows.some(w => w.duration === d));
  if (!missing.length || !raw.windows.length) return false;
  return missing.every(duration => {
    const prior = old?.windows.find(w => w.duration === duration);
    if (prior?.reset > now) return false;
    return prior?.reset <= now || old?.bootstrap?.includes(duration) ||
      raw.windows.some(w => w.duration === duration && w.used === 0 && !w.reset);
  }) && missing;
}

export function settle(key, record, token, now, raw, error, config, tokenInfo = null) {
  const lease = record.probe;
  if (lease?.token !== token) return false;
  delete record.probe;
  record.key = key;
  let next;
  if (raw && now < lease.expires && lease.at >= (record.meter?.at ?? 0)) {
    next = snapshot(key, raw, record.meter ?? {}, lease.at, ...lease.counts, startClock(key, record),
      config?.tune?.target !== undefined, codexMode(key, record));
  }
  if (next) next.bootstrap = bootstrapWindows(raw, record.meter, next, now);
  if (next && (next.bootstrap || next.windows.length === 2) && next.windows.every(w => usable(w, now))) {
    if (!next.bootstrap) paceUpdate(next, record.meter, lease.counts[0], config, startClock(key, record), record.counting === 'step', tokenInfo);
    record.meter = next;
    record.nextRead = now + refreshMs;
    delete record.failures;
    delete record.error;
    delete record.failedSince;
    delete record.failedCalls;
    delete record.limitReached;
    // P13: save every window's baseline on a complete reading for Claude and Gemini. A partial bootstrap keeps the
    // previous baseline so reset blocks and running estimates stay continuous.
    if (fallbackKeys.includes(key) && !next.bootstrap) {
      const tuned = config?.tune && { tune: config.tune };
      record.reliable = reliableFrom(next, lease.counts[0], tuned || undefined, startClock(key, record));
      delete record.reliable5h;
      delete record.denied;
    }
  } else {
    if (fallbackKeys.includes(key)) {
      if (error?.limitReached) {
        record.limitReached = { at: now, until: Number.isFinite(error.until) ? error.until : now + refreshMs };
      }
      if (error?.denied || Number.isFinite(error?.until)) record.denied = error.denied ?? true;
      if (!record.reliable && record.meter?.windows?.length) {
        record.reliable = reliableFrom(record.meter, record.meter.calls ?? 0, config, startClock(key, record));
      }
      if (record.failedSince == null) {
        record.failedSince = now;
        record.failedCalls = counts(record)[0];
      }
    }
    record.failures = Math.min(5, (record.failures ?? 0) + 1);
    const backoff = Math.min(60 * 60_000, refreshMs * 2 ** (record.failures - 1));
    record.nextRead = Math.max(now + backoff, Number.isFinite(error?.until) ? error.until : 0);
    record.error = true;
  }
  return true;
}

async function refresh(key, config) {
  const token = randomUUID();
  const mine = await locked(key, record => {
    if (hook && !active(config.id)) return false;
    if (!claim(record, Date.now(), token)) return false;
    save(key, record);
    return true;
  });
  if (!mine) return;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), probeMs);
  const cancel = hook && setInterval(() => {
    if (!active(config.id)) controller.abort();
  }, 200);
  let raw, error;
  try {
    raw = await Promise.race([probes[key](controller.signal), new Promise((_, reject) =>
      controller.signal.addEventListener('abort', () => reject(new Error('probe stopped')), { once: true }))]);
  } catch (e) {
    error = e;
  } finally {
    clearTimeout(timer);
    if (cancel) clearInterval(cancel);
  }
  const tokenInfo = key === 'claude' && raw ? localClaudeTokens() : null;
  await locked(key, record => {
    const now = Date.now();
    if (!settle(key, record, token, now, raw, error, localPolicy(key, config), tokenInfo)) return;
    // A planning report may discover a slower rate before the next hook.
    // Preserve that debt even if a second sample is flat.
    if (active(config.id)) {
      const quote = reserve(record, localPolicy(key, config), now);
      if (quote.due) {
        record.due = quote.due;
        record.bridge = quote.bridge;
      }
    }
    save(key, record);
  });
}

// Codor starts one agy --print process per turn, with a 30-minute wall
// deadline shared by all its tool calls. Reserve a minute for the turn to end.
export function turnBudget(start, limit, ageMs) {
  if (ageMs == null) return limit;
  return Math.min(limit, start + Math.max(0, 29 * 60_000 - ageMs));
}

function printAge() {
  if (process.platform !== 'linux') return null;
  let pid = process.ppid;
  try {
    for (let hop = 0; pid > 1 && hop < 12; hop++) {
      const stat = readFileSync('/proc/' + pid + '/stat', 'utf8');
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      if (stat.slice(stat.indexOf('(') + 1, stat.lastIndexOf(')')) === 'agy') {
        const ticks = Number(execFileSync('getconf', ['CLK_TCK'], { encoding:'utf8', timeout:500 }));
        const up = parseFloat(readFileSync('/proc/uptime', 'utf8'));
        const age = (up - Number(fields[19]) / ticks) * 1000;
        if (Number.isFinite(age)) return Math.max(0, Math.ceil(age));
      }
      pid = Number(fields[1]);
    }
  } catch {
    // No Linux process metadata: only the hook's own timeout is known.
  }
  return null;
}
// A wait is resumable inside one hook. Touch the short ticket lease, not the
// provider, on heartbeats. Recheck the meter at its own next-read boundary
// and atomically reprice the slot before permitting the original call.
export async function waitForSlot({ config, stop, current, sample, attempt,
  clock = Date.now, pause = sleep }) {
  let readAt = 0;
  for (;;) {
    const live = current();
    if (!live.id) return { action: 'off' };
    if (live.id !== config.id) {
      config = live;
      readAt = 0;
    }
    if (clock() >= stop) return { action: 'defer', reason: 'client time budget', slot: clock() };
    if (clock() >= readAt) await sample(config);
    const result = await attempt(config);
    if (result.action === 'changed') continue;
    if (result.action !== 'wait') return result;
    readAt = result.nextRead;
    const wake = Math.min(result.slot, clock() + heartbeatMs, readAt, stop);
    while (clock() < wake && current().id === config.id) {
      await pause(Math.min(300, wake - clock()));
    }
  }
}

async function check(key, config) {
  if (!hook) {
    await refresh(key, config);
    return locked(key, record => record);
  }
  const token = randomUUID();
  const stop = key === 'gemini' ? turnBudget(started, deadline, printAge()) : deadline;
  const result = await waitForSlot({
    config, stop, current: () => state('switch'), sample: live => refresh(key, live),
    attempt: live => locked(key, record => {
      if (!active(live.id)) return { action: 'changed' };
      const now = Date.now();
      if (record.probe?.expires > now) {
        return { action: 'wait', slot: now + 500, nextRead: record.nextRead };
      }
      const res = admitStep(record, localPolicy(key, live), now, token, stop, {
        ...hookMeta, tag: workerTag, provider: key,
      });
      record.hookSeconds = hostSeconds;
      save(key, record);
      return { ...res, nextRead: record.nextRead };
    }),
  });
  if (hookMeta.event === 'PostToolBatch' && result?.action === 'defer' && !result.counted) {
    await locked(key, record => {
      const live = state('switch');
      if (!active(live.id)) return;
      const now = Date.now();
      const toolIds = hookMeta.toolIds ?? [];
      if (toolIds.length && record.preCounted && toolIds.some(id => id in record.preCounted)) {
        for (const id of toolIds) delete record.preCounted[id];
        save(key, record);
        return;
      }
      const queue = tickets(record, live, now);
      const idx = queue.findIndex(t => t.token === token);
      if (idx >= 0) queue.splice(idx, 1);
      record.waiters = queue;
      migrateToStep(record);
      if (workerTag) (record.batchSessions ??= {})[workerTag] = now;
      recordBatchSize(record, hookMeta.batchSize || toolIds.length || 1);
      countBatchDefer(record, localPolicy(key, live), now, result, workerTag);
      record.defer = { at: now, slot: result.slot ?? now, reason: result.reason ?? 'client time budget' };
      save(key, record);
    });
  }
  return result;
}

const seconds = ms => (ms / 1000).toFixed(3) + 's';

export function schedule(record, config, now) {
  const queue = tickets(record, config, now);
  const plan = reserve(record, config, now, queue.length);
  // Keep every live ticket in order, but don't reuse quotes priced on a former weekly gap.
  const deadline = budget(record, now, config).warnOnly ? plan.slot : Math.max(plan.slot, ...queue.map(t => t.slot));
  return { ...plan, queued: queue.length, slot: deadline,
    ready: !plan.blocked && !queue.length && deadline <= now };
}

const rateName = r => r.label + (r.hold ? ' reserve' : r.aim && r.cost ? ' target' : r.capped ? ' unconfirmed starts'
  : r.ctrl ? ' pace' : r.warm ? ' warm-up' : r.cost ? ' average' : ' unpriced default');

function describeSettings(key, config) {
  const t = config.tune ?? {};
  const warn = key === 'claude' ? config.claudeWeekly === 'monitor' : t.weekly === 'monitor';
  const span = name => t[name] ? t[name] + 's' : 'none';
  return 'Settings: weekly target ' + (t.target === undefined ? 'none' : stamp(t.target) + (t.target <= Date.now() ? ' (passed)' : '')) +
    ' · reserve 5h ' + (t['reserve-5h'] ?? 100 - ceilings[300]) + ', 7d ' + (t['reserve-7d'] ?? 100 - ceilings[10080]) +
    ' points · shortest delay ' + span('min-delay') + ', longest ' + span('max-delay') +
    ' · weekly ' + (warn ? 'warn-only' : 'enforced') + (t.target === undefined ? '' : ' (the target replaces this)');
}

// P12 / P13: the delay in force now and what sets it.
function describeDelay(p, next, config) {
  if (next.blocked) return 'Delay now: on hold (' + next.reason + ')';
  if (!p.rates.length) {
    if (next.fallback) return 'Delay now: ' + seconds(next.gap) + ', set by the last pace (fallback)';
    return 'Delay now: none (no window to pace)';
  }
  const top = p.rates.reduce((a, b) => b.gap > a.gap ? b : a);
  if (next.gap === 0) {
    const behind = p.rates.filter(r => !r.hold && r.pace?.slack >= 1).sort((a, b) => b.pace.slack - a.pace.slack)[0];
    if (behind) {
      return 'Delay now: no wait, still ' + behind.pace.slack.toFixed(1) + ' points behind: needs more agents working';
    }
    return 'Delay now: 0.000s (no wait), set by the ' + rateName(top);
  }
  const cap = config.tune?.['max-delay'];
  const by = next.fallback && next.fallback.gap >= Math.max(0, ...p.rates.filter(r => !r.capped).map(r => gapFor(r, config)))
    ? 'the last pace (fallback)'
    : cap && top.gap > next.gap ? 'the longest-delay setting (' + rateName(top) + ' alone asks ' + seconds(top.gap) + ')'
    : floorMs(config) && next.gap === floorMs(config) && top.gap < next.gap ? 'the shortest-delay setting'
    : config.seconds && next.gap === config.seconds * 1000 && top.gap < next.gap ? 'the fixed ' + config.seconds + 's switch'
    : 'the ' + rateName(top);
  const others = p.rates.filter(r => r !== top).map(r => rateName(r) + ' ' + seconds(r.gap));
  if (p.monitored) others.push(p.monitored.label + ' warn-only');
  return 'Delay now: ' + seconds(next.gap) + ', set by ' + by + (others.length ? ' (' + others.join('; ') + ')' : '');
}

function report(key, record, config, minutes) {
  const now = Date.now();
  console.log('\n' + key + (record.lastHook ? ' · last hook ' + stamp(record.lastHook) : ' · hook not observed'));
  if (record.hookSeconds) console.log('Last observed hook command: ' + record.hookSeconds + 's timeout' +
    (record.hookSeconds === 55 ? ' (old session; reload)' : ''));
  const hookGap = codexUncounted(record, record.meter, ...counts(record), codexMode(key, record));
  if (hookGap) console.log('Hook is not counting: ' + hookGap.moved.join(', ') +
    ' moved with no starts counted' + (hookGap.since ? ' since ' + stamp(hookGap.since) : '') +
    '; uncounted spend does not price starts.');
  const p = budget(record, now, config);
  const { bridge, windows, rates, monitored } = p;
  const goal = config.tune?.target;
  if (key === 'claude') console.log('Budget control: 5h enforced; 7d ' +
    (goal !== undefined ? p.warnOnly ? 'monitor-only, target ' + (now >= goal ? 'date' : 'ceiling') +
      ' reached (provider exhaustion still blocks)' : 'paced to its target'
      : config.claudeWeekly === 'monitor' ? 'monitor-only (provider exhaustion still blocks)' : 'enforced'));
  console.log(describeSettings(key, config));
  const next = schedule(record, config, now);
  console.log(describeDelay(p, next, config));
  const meter = record.meter;
  if (record.defer && record.id === config.id) console.log('Last defer: ' + stamp(record.defer.at) + ' — ' + record.defer.reason);
  if (record.error) console.log('Usage refresh failed; consecutive failures: ' + (record.failures ?? 1) +
    (record.denied && record.denied !== true ? ' (HTTP ' + record.denied + ')' : ''));
  const fb = next.fallback;
  if (fb) {
    const mins = Math.max(0, Math.round((now - fb.at) / 60_000));
    const est = fb.estUsed.toFixed(1) + '%';
    if (fb.hold) {
      console.log('Fallback: no reading for ' + mins + ' min, paused within ' + blindStopMargin +
        ' points of ' + fb.hold + ' limit, estimated ' + est + ' (waiting for a reading or reset)');
    } else {
      const note = fb.cold ? ' (starting without a saved reading)' : fb.resetLabels?.length
        ? ' (new ' + fb.resetLabels.join('/') + ' block at even pace)' : '';
      console.log('Fallback: no reading for ' + mins + ' min, continuing at the last pace, estimated ' + est + note);
    }
  } else if (record.limitReached) {
    console.log('Provider limit reached at ' + stamp(record.limitReached.at) + '; normal holds until a full reading.');
  }
  if (record.nextRead > now) console.log('Next provider read no earlier than ' + stamp(record.nextRead));
  if (meter) console.log('Sample ' + stamp(meter.at) + (p.fresh ? '' : ' · stale') +
    (bridge ? ' · Codex credit bridge' : ' · included'));
  if (minutes && (!p.fresh || (!p.complete && !meter?.bootstrap))) process.exitCode = 1;
  for (const duration of [300, 10080]) {
    const w = windows.find(w => w.duration === duration);
    if (!w) {
      console.log(labels[duration] + ': unknown or reset — fresh reading required');
      continue;
    }
    const remaining = margin(w, config);
    console.log(labels[duration] + ': latest ' + w.used.toFixed(2) + '%, high ' +
      (w.highWater ?? w.used).toFixed(2) + '%, ' + remaining.toFixed(2) + ' points to ' + ceilingFor(duration, config) +
      '% reserve; reset ' + stamp(w.reset));
    if (monitored?.label === labels[duration]) continue;
    if (minutes && !bridge && p.fresh && p.complete && !record.error && !record.probe) {
      const rate = rates.find(r => r.label === labels[duration]);
      const even = rate.available * Math.min(1, minutes * 60000 / ((rate.aim ?? w.reset) - now));
      console.log('  Next block: ' + (rate.hold ? 'hold' : even.toFixed(2) + ' points after safety margin'));
    }
  }
  if (key === 'codex' && Number.isFinite(meter?.balance)) {
    console.log('Separate Codex credits: ' + meter.balance.toFixed(2));
    const end = meter?.creditBase?.end ?? monthEndFor(now);
    if (now < end) {
      const hourly = meter.balance * 3_600_000 / (end - now);
      const forecast = p.fresh && meter.canBridge && creditForecast(windows, now, end, meter.at);
      console.log('  Calendar average ' + hourly.toFixed(2) + '/hr to ' + stamp(end) + ' (planning date).');
      if (forecast?.paidMs) console.log('  Projected eligible time ' + (forecast.paidMs / 3600000).toFixed(1) +
        'h; ' + (meter.balance * 3600000 / forecast.paidMs).toFixed(2) + ' credits/eligible hour.');
    }
  }
  const gap = interval(p, config);
  const recentStarts = (record.starts ?? []).filter(s => s[0] > now - 3_600_000);
  // P12: the log keeps startsCap starts; when they all fall inside the hour, it covers only the time since the oldest.
  const full = recentStarts.length >= startsCap;
  const covered = full ? Math.max(1000, now - recentStarts[0][0]) : 3_600_000;
  const hourly = recentStarts.length * 3_600_000 / covered;
  for (const r of monitored ? [...rates, monitored] : rates) {
    console.log('  ' + r.label + ': ' + (r.cost ? r.cost.toFixed(5) + '/start' +
      (r.recent ? ' from the latest ' + (r.label === 'credits' ? r.recent.rise.toFixed(2) + ' credits' : r.recent.rise + ' points') +
        ' over ' + r.recent.starts + ' starts since ' +
        stamp(r.recent.since) + (r.recent.idle ? ' (' + r.recent.idle.toFixed(2) +
        (r.label === 'credits' ? ' credits' : ' points') + ' with no start in flight not charged)' : '')
        : r.spent > 0 && r.count > 0 ? ' pooled over ' + r.count + ' settled starts' :
        ' carried over ' + r.totalCount + ' starts from the previous window') : 'unpriced') +
      '; ' + r.unposted + ' unconfirmed starts, ' + r.pending.toFixed(3) + ' estimated pending; ' +
      (r === monitored ? 'monitor-only' + (r.hold ? ' — WARNING: weekly budget at reserve' : '') :
        r.hold ? 'HOLD through reset/budget boundary' : r.capped ? 'awaiting a reading after ' + r.unposted +
        ' unconfirmed starts, gap ' + seconds(r.gap) : (r.warm ? 'warm-up gap ' : 'uncapped gap ') + seconds(r.gap)));
    const w = windows.find(v => labels[v.duration] === r.label);
    if (r.pace && w && r.cost && !r.hold) {
      const horizon = r.until - now;
      const high = w.highWater ?? w.used;
      const observed = high + r.pending + r.cost * hourly * horizon / 3_600_000;
      let planned = gap > 0 ? high + r.pending + r.cost * horizon / gap : observed;
      const percent = used => Math.min(100, used).toFixed(1);
      if (r.aim && r !== monitored && gap > 0) {
        // After the target only the short window paces, at its own sustainable delay.
        const toAim = r.aim - now;
        const atAim = high + r.pending + r.cost * toAim / gap;
        const short = rates.find(v => v.label === '5h' && v.cost > 0);
        const after = short ? gapFor({ cost: short.cost, gap: Math.ceil(short.cost * 300 * 60_000 / ceilingFor(300, config)) },
          config) : gap;
        planned = atAim + r.cost * (r.until - r.aim) / after;
        console.log('    at the ' + (r.aim < goal ? 'reset, which comes before the target,' : 'target ' + stamp(r.aim)) + ' ' +
          percent(atAim) + '% at the planned gap, ' + percent(high + r.pending + r.cost * hourly * toAim / 3_600_000) +
          '% at the observed ' + Math.round(hourly) + ' starts/h');
      }
      if (r === monitored && (planned >= ceilingFor(w.duration, config) || observed >= ceilingFor(w.duration, config))) {
        console.log('    WARNING: projected to reach the weekly reserve before reset (monitor-only).');
      }
      const burnNote = r.ctrl?.actualRate != null
        ? '; recent burn ' + (r.ctrl.actualRate * 3_600_000).toFixed(1) + '%/h vs ' +
          (r.ctrl.desiredRate * 3_600_000).toFixed(1) + '%/h needed' +
          (r.ctrl.extRate > 0.5 / 3_600_000 ? ' (outside ~' + (r.ctrl.extRate * 3_600_000).toFixed(1) + '%/h)' : '')
        : '';
      const shortNote = r.gap === 0 && r.pace.slack >= 1
        ? '; no wait, still ' + r.pace.slack.toFixed(1) + ' points behind: needs more agents working'
        : '';
      console.log('    pace: ' + r.pace.target.toFixed(1) + '% by now, high ' + high.toFixed(1) + '% (' +
        (r.pace.slack >= 0 ? 'behind by ' : 'ahead by ') + Math.abs(r.pace.slack).toFixed(1) + ' points)' +
        burnNote + shortNote + '; at reset ' +
        (gap > 0 ? percent(planned) + '% at the planned gap, ' : '') + percent(observed) +
        '% at the observed ' + Math.round(hourly) + ' starts/h');
    }
  }
  if (!bridge && gap > 0 && p.fresh) console.log('Sustainable gap ' + seconds(gap) + ' between provider starts; ' +
    'economical concurrency ' + Math.max(1, Math.floor(workerGapMs / gap)) + ' worker(s) for under 5 min each');
  if (recentStarts.length > 1) {
    const median = xs => xs.length ? [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] : 0;
    const gaps = list => list.slice(1).map((s, i) => s[0] - list[i][0]);
    const tags = [...new Set(recentStarts.map(s => s[1]))];
    console.log((full ? 'Observed: the latest ' + recentStarts.length + ' starts, over ' + (covered / 60_000).toFixed(0) +
      ' min (' + Math.round(hourly) + '/h)' : 'Observed last hour: ' + recentStarts.length + ' starts') +
      ', median gap ' + seconds(median(gaps(recentStarts))) +
      '; per session ' + tags.map(t => (t || 'untagged') + ' ' + seconds(median(gaps(recentStarts.filter(s => s[1] === t))))).join(', '));
  }
  if (record.admittedAt) console.log('Last actual start: ' + stamp(record.admittedAt));
  if (next.queued) console.log('Live short waits: ' + next.queued);
  const when = next.slot > now ? 'not before ' + stamp(next.slot) + ' (' + seconds(next.slot - now) + ')' : 'now';
  console.log('Next assignment' + (config.id ? '' : ' (advisory; OFF)') + ': ' +
    (next.ready ? 'ready' : next.blocked ? 'HOLD; recheck ' + when : 'defer; ' + when) +
    ' — ' + next.reason + '. One opening, subject to fresh meter and admissions.');
}

// Compare only fresh, complete, included accounts. Never recommend a busy one.
export function assignmentHint(records, now, config = { auto: true }, configFor = () => config) {
  const low = [], ample = [];
  for (const [name, record] of Object.entries(records)) {
    const own = configFor(name);
    const p = budget(record, now, own);
    if (!p.fresh || !p.complete || p.bridge || record.error || record.probe) continue;
    const margins = p.windows.filter(w => labels[w.duration] !== p.monitored?.label)
      .map(w => ({ left: margin(w, own), until: w.reset - now }));
    if (margins.some(m => !m.left || (m.left <= 15 && m.until > handoffMs))) low.push(name);
    if (margins.every(m => m.left >= 40) && schedule(record, own, now).ready) ample.push(name);
  }
  if (low.length && ample.length) {
    return 'For new work, consider ' + ample.join(' or ') + ' over ' + low.join(' or ') +
      ' (low included headroom).';
  }
  return 'Use next-assignment times above; compare only fresh included headroom.';
}

function usage() {
  console.error('Usage: node tools/production-pace.mjs [on [auto | 1–10 seconds] | off | claude-weekly monitor|enforce | status | 1–300 minutes]\n' +
    '       node tools/production-pace.mjs set codex|claude|gemini SETTING VALUE\n' +
    '         target YYYY-MM-DDTHH:MM (local time or offset) | reserve-5h 0–50 | reserve-7d 0–50 (points)\n' +
    '         min-delay 1–600 | max-delay 1–3600 (seconds) | weekly monitor|enforce\n' +
    "         'default' removes any setting except weekly");
  process.exitCode = 2;
}

function refuse(why) {
  console.error('Refused: ' + why + '. Nothing changed.');
  process.exitCode = 2;
}

// P12: set or clear one setting. It applies from the next admission; the switch and its queue ID are untouched.
async function change(args) {
  const [provider, key, value] = args;
  const stored = args.length === 3 && providers.includes(provider) ? setting(key, value) : undefined;
  if (stored === undefined) return usage();
  if (key === 'target' && stored !== null && !(Date.parse(stored) > Date.now())) return refuse('the target date has passed');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (provider === 'claude' && key === 'weekly') {
    await locked('claude', () => save('claude-weekly', { mode: stored }));
  } else {
    const problem = await locked('settings-edit', () => {
      const file = settingsFile();
      const own = { ...file.all[provider] };
      if (stored === null) delete own[key];
      else own[key] = stored;
      if (own['min-delay'] > own['max-delay']) return 'the shortest delay cannot exceed the longest';
      if (file.broken) {
        const path = resolve(dir, 'settings.json');
        renameSync(path, path + '.unreadable-' + Date.now());
        console.log('The old settings file could not be read; it is kept aside and every other setting is back to default.');
      }
      save('settings', { ...file.all, [provider]: own });
    });
    if (problem) return refuse(problem);
  }
  console.log(provider + ' · ' + describeSettings(provider, localPolicy(provider, state('switch'))));
}

function describe(config) {
  if (!config.id) return 'Pacing OFF.';
  return config.auto ? 'Pacing ON: adaptive intervals, uncapped; automatic waits inside the loaded hook timeout.' :
    'Pacing ON: fixed ' + config.seconds + 's minimum interval plus budget holds.';
}

export function resolveStateDir(projectRoot = root) {
  try {
    const common = execFileSync('git', ['rev-parse', '--git-common-dir'],
      { cwd: projectRoot, timeout: lockMs, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (common) return resolve(projectRoot, common, 'production-pace');
  } catch {
    // Not a git repository: store local pacing state inside the project folder.
  }
  return resolve(projectRoot, '.night-shift', 'pace');
}

function configuredChannel(stateDirectory = dir) {
  const candidates = [];
  if (stateDirectory) candidates.push(resolve(stateDirectory, 'config.json'));
  candidates.push(resolve(root, '.night-shift', 'config.json'));
  for (const file of candidates) {
    try {
      const cfg = JSON.parse(readFileSync(file, 'utf8'));
      const ch = cfg?.controlChannel ?? cfg?.channel;
      if (typeof ch === 'string' && /^[a-z0-9][a-z0-9._-]{0,63}$/i.test(ch)) return ch;
    } catch {
      // Optional config file.
    }
  }
  return '';
}

async function main() {
  dir = resolveStateDir(root);
  const base = state('switch');
  if (hook) {
    if (!providers.includes(value) || !base.id) return;
    return check(value, base);
  }

  if (mode === 'set') return change(process.argv.slice(3));
  if (extra !== undefined) return usage();
  if (mode === 'claude-weekly') {
    if (!['monitor', 'enforce'].includes(value)) return usage();
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    await locked('claude', () => save('claude-weekly', { mode: value }));
    console.log('Claude weekly budget: ' + value + '. Global pacing and meters unchanged.');
    return;
  }
  if (mode === 'on' || mode === 'off') {
    const auto = value === undefined || value === 'auto';
    const seconds = Number(value);
    if ((mode === 'off' && value !== undefined) ||
        (!auto && (!Number.isInteger(seconds) || seconds < 1 || seconds > 10))) return usage();
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const next = mode === 'on' ? { id: randomUUID(), ...(auto ? { auto } : { seconds }) } : {};
    save('switch', next);
    console.log(describe(next));
    return;
  }
  if (value !== undefined) return usage();
  const own = key => localPolicy(key, base);
  if (mode === 'status') {
    console.log(describe(base));
    warnSettings();
    const records = Object.fromEntries(providers.map(key => [key, state(key)]));
    for (const key of providers) report(key, records[key], own(key));
    console.log('\n' + assignmentHint(records, Date.now(), base, own));
    return;
  }
  const minutes = Number(mode);
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > 300) return usage();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const readings = await Promise.all(providers.map(key => check(key, base)));
  console.log(stamp(Date.now()) + ' · ' + minutes + '-minute block. Compare windows independently.');
  warnSettings();
  providers.forEach((key, i) => report(key, readings[i], own(key), minutes));
  console.log('\n' + assignmentHint(Object.fromEntries(providers.map((key, i) =>
    [key, readings[i]])), Date.now(), base, own));
}

// A hand-edited file never stops pacing; say what is being left out.
function warnSettings() {
  const { all, broken } = settingsFile();
  if (broken) console.log('Settings file unreadable: every provider uses the defaults.');
  for (const key of providers) {
    const bad = Object.keys(all[key] ?? {}).filter(name => setting(name, String(all[key][name])) == null);
    if (bad.length) console.log('Ignored bad ' + key + ' setting(s): ' + bad.join(', '));
  }
}


// Parse just the narrow forms used for operator control. No shell evaluation:
// reject substitutions and extra commands, including inside double quotes.
function shellWords(command) {
  const words = [];
  let quote = '', word = '';
  for (let i = 0; i < command.length; ++i) {
    const c = command[i];
    if (quote === "'") {
      if (c === "'") quote = '';
      else word += c;
    } else if (c === '\\') {
      if (++i === command.length) return [];
      word += command[i];
    } else if (c === '$' || c.charCodeAt(0) === 96) return [];
    else if (quote === '"') {
      if (c === '"') quote = '';
      else word += c;
    } else if (c === '"' || c === "'") quote = c;
    else if (c === ' ' || c === '\t') {
      if (word) words.push(word);
      word = '';
    } else if (';&|<>\n\r'.includes(c)) return [];
    else word += c;
  }
  if (quote) return [];
  if (word) words.push(word);
  return words;
}

export function control(event, options = {}) {
  const command = event?.tool_name === 'Bash' || event?.tool_name === 'shell_command'
    ? event.tool_input?.command
    : event?.tool_name === 'exec_command' ? event.tool_input?.cmd
    : event?.toolCall?.name === 'run_command' ? event.toolCall.args?.CommandLine : null;
  if (typeof command !== 'string') return false;
  let line = command.trim();
  let cwd = typeof event.cwd === 'string' ? event.cwd : root;
  const prefix = line.match(/^cd\s+(?:--\s+)?("[^"\n]+"|'[^'\n]+'|[^\s;|&]+)\s*&&\s*/);
  if (prefix) {
    const path = shellWords(prefix[1]);
    if (path.length !== 1) return false;
    cwd = resolve(cwd, path[0]);
    line = line.slice(prefix[0].length);
  }
  // Only formatting filters with numeric arguments; no generic pipelines.
  const clean = line.replace(/\s*\|\s*(?:(?:tail|head)\s+-(?:n\s+)?\d+|cut\s+-c\s*\d+-\d+)$/, '')
    .replace(/\s+2>&1$/, '');
  const ch = options.channel !== undefined ? options.channel : configuredChannel(resolveStateDir(cwd));
  if (ch && /^[a-z0-9][a-z0-9._-]{0,63}$/i.test(ch)) {
    // Claude sends long posts as "$(cat <<'EOF' ... EOF ... )". Only
    // recognize a literal, quoted delimiter, with no shell after its first end.
    const esc = ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const doc = clean.match(new RegExp('^codor post --channel ' + esc + ' "\\$\\(cat <<\'(\\w+)\'\\n'));
    if (doc) {
      const body = clean.slice(doc[0].length).split('\n');
      return body.at(-1) === ')"' && body.indexOf(doc[1]) === body.length - 2;
    }
  }
  const words = shellWords(clean);
  const [bin, script, ...args] = words;
  if (ch && bin === 'codor' && script === 'post') {
    return args.length === 3 && args[0] === '--channel' && args[1] === ch;
  }
  if (!bin || !(bin === 'node' || bin === process.execPath) || !script) return false;
  if (resolve(cwd, script) !== fileURLToPath(import.meta.url)) return false;
  if (args[0] === 'claude-weekly') return args.length === 2 && ['monitor', 'enforce'].includes(args[1]);
  if (args[0] === 'set') return args.length === 4 && providers.includes(args[1]) && setting(args[2], args[3]) !== undefined;
  return /^(?:off|status|on(?: (?:auto|[1-9]|10))?|[1-9]\d{0,2})?$/.test(args.join(' '));
}


export function response(key, decision, eventName = hookMeta.event) {
  // P13 A: PostToolBatch must NEVER block or deny (blocking there ends the agent's turn).
  // Real-limit refusals happen in PreToolUse.
  if (eventName === 'PostToolBatch') return '';
  if (decision?.action !== 'defer') return key === 'gemini' ? '{}' : '';
  const reason = 'PACING DEFER ' + key + ': ' + decision.reason + '. Not before ' +
    stamp(decision.slot) + ' (' + new Date(decision.slot).toISOString() + '). ' +
    (hostSeconds === 55 ? 'Old 55s hook: reload the client before resuming. ' : 'Reserve or client time limit. ') +
    'Keep progress; report the checkpoint and resume only after the director checks node tools/production-pace.mjs status.';
  return JSON.stringify(key === 'gemini' ? { decision: 'deny', reason } : { hookSpecificOutput: {
    hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason,
  } });
}

// A short local tag for the calling session: never its content, prompt or tool arguments.
function tagOf(event) {
  const id = event?.session_id ?? event?.sessionId ?? event?.conversation_id ?? event?.conversationId;
  return id == null ? '' : createHash('sha256').update(String(id)).digest('hex').slice(0, 8);
}

export function isControl(input = process.stdin) {
  if (input.isTTY) return false;
  return new Promise(resolve => {
    let text = '';
    const finish = result => {
      clearTimeout(timer);
      input.off('data', consume);
      input.off('end', end);
      input.off('error', end);
      resolve(result);
    };
    const end = () => finish(false);
    const timer = setTimeout(end, 2000);
    const consume = chunk => {
      text += chunk;
      if (text.length > 8 * 1024 * 1024) return finish(false);
      if (!text.trimEnd().endsWith('}')) return;
      // Some SDK pipes stay open awaiting the response. Don't wait for EOF,
      // and don't drop the command just because preceding fields are large.
      try {
        const event = JSON.parse(text);
        workerTag = tagOf(event);
        hookMeta = {
          event: event?.hook_event_name ?? event?.hookEventName ?? '',
          toolUseId: event?.tool_use_id ?? '',
          toolIds: Array.isArray(event?.tool_calls) ? event.tool_calls.map(c => c?.tool_use_id).filter(Boolean) : [],
          batchSize: Array.isArray(event?.tool_calls) ? event.tool_calls.length : 1,
        };
        finish(control(event));
      }
      catch { /* a chunk can end on a nested object */ }
    };
    input.setEncoding('utf8');
    input.on('error', end);
    input.on('end', end);
    input.on('data', consume);
  });
}

if (import.meta.main && hook) {
  // A client timeout can silently allow the tool, notably on AGY. Complete
  // with a native denial before that, even if a meter subprocess hangs.
  const finish = result => {
    const line = response(value, result);
    if (line) writeSync(1, line + '\n');
    process.exit(0);
  };
  const unavailable = () => finish({
    action: 'defer', reason: 'controller unavailable; check local state', slot: Date.now() + refreshMs,
  });
  setTimeout(unavailable, hookBudgetMs + 3000);
  try {
    if (await isControl()) finish();
    finish(await main());
  } catch {
    unavailable();
  }
} else if (import.meta.main) {
  await main();
}
