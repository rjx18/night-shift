// Integration test with disposable meters: no sign-in, billable turns or real agent traffic.
import test from 'node:test';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { installProject } from '../lib/installer.mjs';
import { waitForSlot, isControl, turnBudget, snapshot, policy, admit, admitStep, claim, settle, schedule, creditForecast, assignmentHint, claudeWindows, response, control, reserve, claudeFetcher, setting , monthEndFor, probeClaudeLimits, withLock, resolveStateDir, actualBurn, paceTargetRate, migrateToStep, separateCost, weightedClaudeTokens } from '../tools/production-pace.mjs';

test('only a missing Claude weekly timestamp uses Saturday at 00:00 UTC', () => {
  const sat = Date.parse('2026-12-19T08:00:00+08:00');
  const week = [{window:'seven_day',used_percent:37}];
  assert.equal(claudeWindows(week,sat - 1)[0].reset,sat);
  assert.equal(claudeWindows(week,sat)[0].reset,sat + 7*86400000);
  const explicit = [{...week[0], resets_at: new Date(sat + 30000).toISOString()}];
  assert.equal(claudeWindows(explicit,sat - 1)[0].reset,sat + 30000);
  assert.equal(claudeWindows(explicit,sat + 60000)[0].reset,sat + 30000);
  for (const key of ['codex','gemini']) {
    const reset = sat + (key==='gemini' ? 5*86400000 : 19200000);
    const meter = snapshot(key,{windows:[{duration:10080,reset,used:62}]},{},sat - 1);
    assert.equal(policy(meter,sat+1).windows[0].reset,reset);
  }
});

test('forecast pauses included spending at either limit, counts overlaps once, and handles resets', () => {
  const h = 3600000, now = Date.UTC(2026, 11, 17);
  const short = { duration:300, reset:now + 4*h, used:50 };
  const week = { duration:10080, reset:now + 150*h, used:90 };
  // Short has one included hour left, weekly has two. Over seven hours:
  // one included, three paid, short resets, one included, two paid.
  assert.deepEqual(creditForecast([short,week], now, now + 7*h),
    { firstPaid: now + h, paidMs: 5*h });
  assert.equal(creditForecast([short], now, now + h), null);
  assert.equal(creditForecast([short,week], now, now + h).paidMs, 0);
  assert.equal(creditForecast([{...short,used:100},{...week,used:100}], now, now+6*h).paidMs, 6*h);
  assert.equal(creditForecast([{...short,used:100},{...week,used:0}], now, now+6*h).paidMs, 5*h);
});

test('credit spacing uses eligible hours only after actual exhaustion', () => {
  const h = 3600000, now = monthEndFor(Date.parse('2026-12-18T12:00:00Z')) - 6 * h;
  const frame = balance => ({
    windows:[{duration:300,reset:now+4*h,used:100},{duration:10080,reset:now+48*h,used:0}],
    credits:{hasCredits:true,balance},
  });
  const base = snapshot('codex', frame(850), {}, now-300000, 5);
  const meter = snapshot('codex', frame(800), base, now, 105);
  const p = policy(meter, now);
  assert.equal(p.forecast.paidMs, 5*h + 300000); // first full reading was five minutes ago
  assert.equal(p.limiting.gap, 11438); // 0.5 per call over 5h05 of eligible time at balance 800
});

const t0 = Date.UTC(2026, 11, 17);
const five = 300000, hour = 3600000;
const auto = { id: 'enabled', auto: true };
const both = (used = 50, weekly = 40, reset = t0 + 4 * hour, weekReset = t0 + 85 * hour) => [
  { duration: 300, used, reset }, { duration: 10080, used: weekly, reset: weekReset },
];
function traffic(key = 'claude', gap = 60000) {
  // 10 points on 10 starts, 14 spendable points after the rounding margin.
  const read = used => ({ windows: both(used, 40, t0 + 14 * gap) });
  const first = snapshot(key, read(70), {}, t0 - five, 0);
  return { meter: snapshot(key, read(80), first, t0, 10), calls: 10, admittedAt: t0, id: auto.id };
}

test('three simultaneous workers keep >45s deadlines; only actual starts count', () => {
  const pool = traffic();
  const agents = ['one', 'two', 'three'];
  // A client capable of holding these waits. The real short hook defers below.
  const request = (agent, now) => admit(pool, auto, now, agent, t0 + 240000);
  assert.deepEqual(agents.map(a => request(a, t0).slot - t0), [60000, 120000, 180000]);
  assert.equal(pool.calls, 10);
  for (const [i, a] of agents.entries()) {
    const at = t0 + (i + 1) * 60000;
    assert.equal(request(a, at - 1).action, 'wait');
    assert.equal(request(a, at).action, 'start');
    assert.equal(pool.calls, 11 + i);
  }
  assert.equal(pool.waiters.length, 0);
});

test('655s spacing remains visible; denials do not buy starts, pile up debt or advance the meter', () => {
  const pool = traffic('gemini', 655000);
  for (let i = 0; i < 100; i++) {
    const d = admit(pool, auto, t0, String(i));
    assert.equal(d.action, 'defer');
    assert.equal(d.slot, t0 + 655000);
  }
  assert.equal(schedule(pool, auto, t0).gap, 655000);
  assert.equal(pool.calls, 10);
  assert.equal(pool.waiters.length, 0);
  assert.equal(admit(traffic('codex'), auto, t0 + 60000, 'independent').action, 'start');
  assert.equal(schedule(pool, auto, t0 + 655000).ready, false, 'stale at the deadline; require a fresh reading');
  const reading = { windows: both(80, 40, t0 + 14 * 655000) };
  pool.meter = snapshot('gemini', reading, pool.meter, t0 + 655000, 10);
  assert.equal(admit(pool, auto, t0 + 655000, 'returned').action, 'start');
  assert.equal(admit(pool, auto, t0 + 655000, 'other').action, 'defer');
});

test('a delayed release shifts the next opening; abandoned tickets expire and off retires the queue', () => {
  const pool = traffic('claude', 10000);
  const take = (token, dt) => admit(pool, auto, t0 + dt, token);
  assert.equal(take('slow', 0).slot, t0 + 10000);
  assert.equal(take('second', 0).slot, t0 + 20000);
  assert.equal(take('slow', 11500).action, 'start');
  assert.ok(take('second', 20000).slot >= t0 + 21000);
  assert.equal(schedule(pool, auto, t0 + 26000).queued, 0);
  assert.equal(take('new', 26000).action, 'start');
  assert.equal(take('wait', 26000).action, 'wait');
  assert.equal(admit(pool, {}, t0 + 26000, 'wait').action, 'off');
  assert.equal(schedule(pool, { ...auto, id:'again' }, t0 + 27000).queued, 0);
});

test('unposted spend survives flat, partial and late samples and consumes reserve room', () => {
  const pool = traffic('claude', 100000);
  const late = { windows: both(78, 40, t0 + 1400000) };
  const flat = snapshot('claude', late, pool.meter, t0 + five, 19);
  assert.equal(flat.windows[0].highWater, 80);
  const price = policy(flat, flat.at, 19).limiting;
  assert.equal(price.cost, 1);
  assert.equal(price.pending, 9);
  assert.equal(price.gap, 220000);
  assert.equal(policy(flat, flat.at, 24).limiting.hold, true);
  assert.equal(snapshot('claude', late, flat, t0, 10), flat);
  const old = pool.meter;
  assert.ok(claim(pool, t0, 'a'));
  assert.equal(claim(pool, t0 + 1, 'b'), false);
  assert.equal(settle('claude', pool, 'lost', t0 + 2, late), false);
  assert.ok(settle('claude', pool, 'a', t0 + 3, { windows: [late.windows[0]] }));
  assert.equal(pool.meter, old);
  assert.equal(admit(pool, auto, t0 + 2 * five, 'stale').action, 'defer');
});

test('saturation has a reset, not a refill rate; a fresh independent weekly budget still applies', () => {
  for (const key of ['codex', 'claude', 'gemini']) {
    for (const [i, cap] of [[0,95],[1,98]]) {
      const windows = both(35, 37, t0 + hour);
      windows[i].used = cap;
      const meter = snapshot(key, { windows, credits:{hasCredits:true,balance:50} }, {}, t0);
      const pool = { meter, calls:0 };
      const hold = admit(pool, auto, t0, 'first');
      assert.equal(hold.action, 'defer');
      assert.equal(hold.slot, windows[i].reset);
      assert.equal(hold.bridge, false);
      assert.equal(admit(pool, auto, t0 + five * 3, 'stale').slot, windows[i].reset);
      assert.equal(admit(pool, auto, windows[i].reset, 'expired').action, 'defer');
      assert.equal(pool.calls, 0);
    }
  }
  const old = snapshot('claude', { windows: both(95, 98, t0 + hour) }, {}, t0);
  const next = snapshot('claude', { windows: both(0, 97, t0 + 6 * hour) }, old, t0 + hour);
  const decision = admit({ meter: next }, auto, t0 + hour, 'new');
  assert.equal(decision.action, 'defer');
  assert.match(decision.reason, /7d/);
  assert.equal(decision.slot, t0 + 85 * hour);
});

test('on-pace traffic uses the observed average; missed readings and a reset do not create a burst', () => {
  const base = snapshot('gemini', { windows: both(60, 20) }, {}, t0 - hour, 0);
  const updated = snapshot('gemini', { windows: both(61, 20) }, base, t0, 30);
  const p = policy(updated, t0);
  assert.equal(p.limiting.gap, Math.ceil(4 * hour / (30 * 33)));
  const r = { meter: updated, calls:30 };
  assert.equal(admit(r, auto, t0, 'first').action, 'start');
  assert.ok(admit(r, auto, t0, 'second').slot > t0);
  const nextAt = t0 + 4 * hour;
  const fresh = snapshot('gemini', { windows: both(0, 20, nextAt + 5 * hour) }, updated, nextAt, 31);
  r.meter = fresh;
  assert.equal(admit(r, auto, nextAt, 'after').action, 'start');
  assert.ok(admit(r, auto, nextAt, 'again').slot > nextAt);
});

test('Codex bridge uses only confirmed exhaustion and counts its own starts, then retires credit debt', () => {
  const raw = { windows: both(100, 60), credits:{hasCredits:true,balance:1200} };
  for (const key of ['claude','gemini']) {
    const p = snapshot(key, raw, {}, t0);
    assert.equal(policy(p,t0).bridge,false);
    assert.equal(p.balance,undefined);
  }
  const initial = snapshot('codex',raw,{},t0,30,0);
  const r = { meter:initial, calls:30 };
  assert.equal(admit(r, auto, t0, 'paid').action,'start');
  assert.equal(r.paidCalls,1);
  const charged = snapshot('codex',{...raw,credits:{hasCredits:true,balance:1198}},initial,t0+five,30,1);
  assert.equal(policy(charged, charged.at).limiting.cost,2);
  assert.equal(policy(charged, charged.at+2*five).bridge,false);
  r.meter = charged;
  assert.equal(admit(r, auto, charged.at, 'other').action,'defer');
  assert.equal(r.calls,31);
  const later = t0 + 4 * hour;
  r.meter = snapshot('codex',{ ...raw, windows:both(2,60,later+5*hour) },charged,later,30,1);
  assert.equal(admit(r, auto, later, 'included').action,'start');
  assert.equal(r.paidCalls,1);
  assert.equal(admit(r, auto, later, 'another').action,'wait');
});

test('hook-specific deferral is visible, never grants permissions and leaves director control available', () => {
  const plan = { action:'defer', reason:'5h reserve', slot:t0+655000 };
  for (const key of ['claude','gemini','codex']) {
    const output = JSON.parse(response(key, plan));
    const d = output.hookSpecificOutput ?? output;
    assert.equal(d.permissionDecision ?? d.decision, 'deny');
    assert.match(d.permissionDecisionReason ?? d.reason, /5h reserve.*2026-12-17T00:10:55/);
    assert.equal(response(key, {action:'start'}), key === 'gemini' ? '{}' : '');
  }
  const bash = command => ({tool_name:'Bash',tool_input:{command}});
  assert.ok(control(bash('node tools/production-pace.mjs off')));
  assert.ok(control({toolCall:{name:'run_command',args:{CommandLine:'node tools/production-pace.mjs 30'}}}));
  assert.equal(control(bash("codor post --channel team-room 'P01 waiting'"), { channel: '' }), false);
  assert.ok(control(bash("codor post --channel team-room 'P01 waiting'"), { channel: 'team-room' }));
  assert.equal(control(bash('node tools/production-pace.mjs off && echo hidden')),false);
  assert.equal(control(bash("codor post --channel team-room 'ok'; echo hidden"), { channel: 'team-room' }),false);
});

test('an expired probe owner cannot overwrite newer state or clear another probe lease', () => {
  const r = traffic();
  assert.ok(claim(r,t0,'old'));
  assert.ok(!claim(r,t0+15000,'early'));
  assert.ok(claim(r,t0+five,'fresh'));
  assert.ok(!settle('claude',r,'old',t0+five+1,{windows:both(0,0)}));
  assert.ok(settle('claude',r,'fresh',t0+five+2,{windows:both(96,41)}));
  assert.equal(schedule(r,auto,t0+five+5).blocked,true);
});

test('a lagging reading cannot erase usage before a genuine window change', () => {
  const t = Date.UTC(2026, 11, 17);
  const sample = (used, prev, at, reset = t + 3600000) =>
    snapshot('claude', { windows: [{ duration: 300, used, reset }] }, prev, at);
  const initial = sample(10, {}, t);
  const busy = sample(40, initial, t + 300000);
  const old = sample(12, busy, t + 600000, t + 3601000);
  assert.equal(old.windows[0].highWater, 40);
  const reset = sample(0, old, t + 3700000, t + 3700000 + 18000000);
  assert.equal(reset.windows[0].highWater, 0);
});

test('only an exhausted Codex pool can bridge, until the local month boundary', () => {
  const end = monthEndFor(Date.parse('2026-12-18T12:00:00Z'));
  const t = end - 10 * 3600000;
  const raw = (balance, used = 100) => ({
    credits: { hasCredits:true, balance },
    windows:[{duration:300, used, reset:t+12000000}],
  });
  const initial = snapshot('codex', raw('1000'), {}, t);
  const next = t + 3600000;
  const check = (balance, used) => policy(snapshot('codex', raw(balance, used), initial, next), next);
  assert.equal(check('900').bridge, true);
  assert.equal(check('800').limiting.label,'credits');
  assert.equal(check('800', 50).bridge, false);
  assert.equal(check('0').bridge, false);
  const spent = snapshot('codex', raw('800'), initial, next);
  const stale = snapshot('codex', raw('999'), spent, next + 300000);
  assert.equal(stale.balance,800);
  const funded = snapshot('codex', raw('998'), stale, next + 600000);
  assert.equal(funded.balance, 998);
  for (const key of ['claude','gemini']) {
    const meter = snapshot(key, raw('1000'), {}, t);
    assert.equal(policy(meter,t).limiting.hold,true);
    assert.equal(meter.balance, undefined);
  }
  const late = snapshot('codex', { ...raw('800'),
    windows:[{duration:300,used:100,reset:end+60000}] },initial,end-1);
  assert.equal(policy(late,end).bridge,false);
});


test('future debt survives a flat refresh but expires with its own window', () => {
  const r = traffic('gemini',655000);
  const quote = admit(r,auto,t0,'one');
  const flat = {windows:both(80,40,t0+14*655000)};
  r.meter = snapshot('gemini',flat,r.meter,t0+five,r.calls);
  assert.equal(admit(r,auto,t0+five,'two').slot,quote.slot);
  assert.equal(r.waiters.length,0);
  const reset = r.meter.windows[0].reset;
  r.meter = snapshot('gemini',{windows:both(0,50,reset+5*hour)},r.meter,reset,10);
  assert.equal(admit(r,auto,reset,'opening').action,'start');
});

test('the director only recommends a pool with a fresh free opening', () => {
  const pool = used => ({meter:snapshot('claude',{windows:both(used,20)},{},t0)});
  const records = {claude:pool(85),gemini:pool(9)};
  assert.match(assignmentHint(records,t0),/gemini over claude/);
  records.gemini.admittedAt = t0;
  assert.doesNotMatch(assignmentHint(records,t0),/gemini over/);
  assert.doesNotMatch(assignmentHint(records,t0+2*five),/gemini over/);
});

test('the stricter weekly rate governs, even if short-term spending is inexpensive', () => {
  const initial = snapshot('claude',{windows:both(40,81)}, {}, t0-five,0);
  const meter = snapshot('claude',{windows:both(41,83)}, initial,t0,100);
  const p = policy(meter,t0);
  assert.equal(p.limiting.label,'7d');
  assert.equal(p.limiting.gap,Math.ceil(.02*85*hour/14));
  const pool = {meter,calls:100,admittedAt:t0};
  assert.equal(admit(pool,auto,t0,'x').action,'defer');
});

test('gates combine concurrent calls per provider, release on off, and share state across worktrees', async t => {
  const repo = mkdtempSync(join(tmpdir(), 'production pace-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const src = new URL('../', import.meta.url);
  const meter = join(repo, '.git/production-pace');
  const script = 'tools/production-pace.mjs';
  const bin = join(repo, 'cli/dist');
  const claudeConfigDir = join(repo, '.fake-claude');
  mkdirSync(claudeConfigDir, { recursive: true });
  writeFileSync(join(claudeConfigDir, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'fixture-oauth-val' } }));
  const existsSyncReads = p => { try { readFileSync(p); return true; } catch { return false; } };
  const server = createServer((_req, res) => {
    writeFileSync(join(repo, 'reads'), (existsSyncReads(join(repo, 'reads')) ? readFileSync(join(repo, 'reads'), 'utf8') : '') + 'r');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      five_hour: { utilization: 20, resets_at: new Date(Date.now() + 3600000).toISOString() },
      seven_day: { utilization: 47, resets_at: new Date(Date.now() + 86400000).toISOString() },
    }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const port = server.address().port;
  const fakeHome = join(repo, '.fake-home');
  mkdirSync(fakeHome, { recursive: true });
  const env = {
    ...process.env,
    HOME: fakeHome,
    XDG_STATE_HOME: join(fakeHome, '.local/state'),
    PATH: bin + ':' + process.env.PATH,
    CLAUDE_CONFIG_DIR: claudeConfigDir,
    NIGHT_SHIFT_CLAUDE_USAGE_URL: `http://127.0.0.1:${port}/usage`,
  };
  const run = (cwd, cmd, ...args) => promisify(execFile)(cmd, args, { cwd, env, timeout: 8000 });
  const toggle = (...args) => run(repo, 'node', script, ...args);
  const read = key => JSON.parse(readFileSync(join(meter, key + '.json'), 'utf8'));
  const write = (key, value) => writeFileSync(join(meter, key + '.json'), JSON.stringify(value));
  execFileSync('git', ['init', '-q', repo]);
  installProject({ projectDir: repo, parts: ['pacing'], env });
  mkdirSync(bin, { recursive: true });
  const wt = join(repo,'linked');
  const git = (...args) => execFileSync('git',['-C',repo,...args]);
  git('add','tools','.codex','.claude','.agents');
  git('-c','user.email=fixture@example.invalid','-c','user.name=Fixture','commit','-qm','fixture');
  git('worktree','add','-qd',wt);

  for (const key of ['codex', 'agy']) {
    writeFileSync(join(bin,key), '#!/bin/sh\nexit 1\n', {mode:0o700});
  }
  function call(key, root = repo, defer = false, command = 'test -f ignored') {
    const config = { claude: '.claude/settings.json', codex: '.codex/hooks.json', gemini: '.agents/hooks.json' };
    const input = JSON.parse(readFileSync(join(root,config[key]), 'utf8'));
    const handler = (input.hooks ?? input['night-shift-pace']).PreToolUse[0].hooks[0];
    const cmd = handler.command;
    assert.equal(handler.timeout,900);
    assert.ok(cmd.endsWith('hook ' + key + ' ' + handler.timeout));
    const cwd = key === 'gemini' ? join(root,'.agents') : root;
    const child = promisify(execFile)('sh', ['-c',cmd], {
      cwd, env: { ...env, CLAUDE_PROJECT_DIR: root }, timeout: 8000,
    });
    child.child.stdin.end(JSON.stringify({hook_event_name:'PreToolUse',tool_name:'Bash',tool_input:{command}}));
    return child.then(({ stdout }) => {
      if (defer) assert.match(stdout, /"deny".*PACING DEFER/);
      else assert.equal(stdout.trim(), key === 'gemini' ? '{}' : '');
      return Date.now();
    });
  }
  await call('claude');
  assert.throws(() => read('claude'), { code: 'ENOENT' });
  await toggle('on','1');
  const now = Date.now();
  const windows = both(20, 47, now+hour, now+86400000);
  write('claude', { nextRead: 0, admittedAt: now, meter:{ at: now, windows } });
  write('codex', { nextRead: now+60000, meter:{at: now, windows} });
  const times = await Promise.all([call('claude'),call('claude',wt),call('claude'),call('codex',wt)]);
  const quick = times.pop();
  times.sort((a,b) => a-b);
  assert.ok(quick < times[0]);
  assert.ok(times[0]-now >= 950 && times[1]-times[0] >= 900 && times[2]-times[1] >= 900);
  assert.equal(readFileSync(join(repo,'reads'),'utf8'), 'r');
  assert.equal(read('claude').calls,3);
  t.diagnostic('Concurrent Claude releases in ms: ' + times.map(x=>x-now) + '; Codex: ' + (quick-now));
  await toggle('on','10');
  const pending = call('claude');
  for (let i=0; i<30 && !read('claude').waiters.length; i++) await sleep(50);
  assert.ok(read('claude').waiters.length > 0);
  const off = Date.now();
  await toggle('off');
  assert.ok(await pending - off < 1000);
  assert.equal(read('claude').calls,3);
  await call('claude');
  await toggle('on','auto');
  writeFileSync(join(bin,'agy'), '#!/usr/bin/env node\nconsole.log(' +
    JSON.stringify(JSON.stringify({command:{data:{groups:[{buckets:[
      {id:'gemini-weekly',remaining_fraction:0,reset_time:new Date(now+86400000).toISOString()},
      {id:'gemini-5h',remaining_fraction:.8,reset_time:new Date(now+hour).toISOString()},
      {id:'third-party-weekly',remaining_fraction:1,reset_time:new Date(now+86400000).toISOString()},
    ]}]}}})) + ')\n', { mode:0o700 });
  await call('gemini',repo,true);
  await call('gemini',repo,false,'node tools/production-pace.mjs status');
  assert.equal(read('gemini').meter.windows.length,2);
  const status = (await toggle('status')).stdout;
  assert.match(status,/HOLD; recheck not before/);
  assert.match(status,/7d reserve/);
  assert.equal(read('gemini').calls, undefined);
  const calls = join(repo,'agy-calls');
  writeFileSync(join(bin, 'agy'), '#!/usr/bin/env node\nrequire("node:fs").appendFileSync(' +
    JSON.stringify(calls) + ', "r"); process.exitCode=1;\n');
  await Promise.all([toggle('30'), call('gemini', wt,true)]);
  assert.throws(() => readFileSync(calls), { code: 'ENOENT' });
  assert.equal(readFileSync(join(repo,'reads'),'utf8'), 'r');
  const gemini=read('gemini');
  for (const [i, minutes] of [5, 10, 20, 40, 60, 60].entries()) {
    write('gemini', { ...read('gemini'), nextRead: 0 });
    const before = Date.now();
    await Promise.all([call('gemini',repo,true), call('gemini',wt,true), toggle('30')]);
    const failed = read('gemini');
    assert.equal(readFileSync(calls,'utf8').length, i+1);
    assert.ok(failed.nextRead >= before + minutes * 60000);
    assert.ok(failed.nextRead <= Date.now() + minutes * 60000);
    assert.equal(failed.meter.at, gemini.meter.at);
  }
});

test('three 30s callers wait in-hook without losing work or sharing a start', async () => {
  const pool = traffic('claude',30000);
  const timers = [];
  let now = t0;
  const start = token => waitForSlot({
    config:auto, current:() => auto, clock:() => now, stop:t0+885000,
    sample:() => {}, attempt:() => ({...admit(pool, auto, now, token, t0+885000),nextRead:t0+five}),
    pause:ms => new Promise(resume => timers.push({at:now+ms,resume})),
  });
  const results = Promise.all(['A','B','C'].map(start));
  for (;;) {
    await new Promise(resolve => setImmediate(resolve));
    if (!timers.length) break;
    timers.sort((a,b) => b.at-a.at);
    const next = timers.pop();
    now = next.at;
    assert.ok(now <= t0+92000);
    next.resume();
  }
  const starts = await results;
  assert.deepEqual(starts.map(s => s.action), ['start','start','start']);
  assert.deepEqual(starts.map(s => s.slot-t0), [30000,60000,90000]);
  assert.equal(pool.calls,13);
});

async function simulate(pool, seconds, opts = {}) {
  const stop = t0 + seconds * 1000;
  const calls = [];
  let now = t0;
  pool.nextRead ??= t0+five;
  const decision = await waitForSlot({
    config:auto, stop, clock:() => now,
    current:() => now < (opts.off ?? Infinity) ? auto : {},
    pause:ms => { assert.ok(ms > 0 && ms <= 300); now += ms; },
    sample:() => {
      if (claim(pool,now,'probe')) {
        calls.push(now-t0);
        settle(pool.meter.key,pool,'probe',now,opts.read(now));
      }
    },
    attempt:() => ({...admit(pool,auto,now,'hook',stop),nextRead:pool.nextRead}),
  });
  return { ...decision, elapsed:now-t0, probes:calls };
}

test('long AGY calls automatically resume and re-read only at real probe boundaries', async () => {
  for (const gap of [161000,655000]) {
    const pool = traffic('gemini',gap);
    const result = await simulate(pool,885,{read:()=>({windows:both(80,40,t0+14*gap)})});
    assert.equal(result.action,'start');
    assert.equal(result.elapsed,gap);
    assert.equal(pool.calls,11);
    assert.deepEqual(result.probes, gap===655000 ? [five,2*five] : []);
  }
  const held = traffic('gemini',655000);
  const result = await simulate(held,885,{read:()=>({windows:both(95,40,t0+14*655000)})});
  assert.equal(result.action,'defer');
  assert.equal(result.slot,t0+14*655000);
  assert.equal(held.calls,10);
  assert.deepEqual(result.probes,[five]);
});

test('off releases a live long wait; stale owners expire; old and almost-ended clients stop safely', async () => {
  const pool = traffic('gemini',655000);
  const result = await simulate(pool,885,{off:t0+13100});
  assert.equal(result.action,'off');
  assert.ok(result.elapsed>=13100 && result.elapsed<=13400);
  assert.equal(pool.calls,10);
  assert.equal(schedule(pool,auto,t0+30000).queued,0);
  const short = await simulate(traffic('claude',90000),40);
  assert.equal(short.action,'defer');
  assert.equal(short.elapsed,0);
  assert.equal(turnBudget(t0,t0+885000,50000),t0+885000);
  assert.equal(turnBudget(t0,t0+885000,28*60000),t0+60000);
  assert.equal(turnBudget(t0,t0+885000,30*60000),t0);
});

test('a known reset with an omitted successor permits one starter, never a reset burst', async () => {
  const listed = both(96,44,t0+30000);
  const r = {meter:snapshot('claude',{windows:listed},{},t0), calls:0};
  const result = await simulate(r,885,{read:()=>({windows:listed.slice(1)})});
  assert.equal(result.action,'start');
  assert.equal(result.elapsed,five);
  assert.deepEqual(result.probes,[five]);
  assert.equal(r.calls,1);
  assert.equal(schedule(r,auto,t0+five).ready,false);
  const now = t0+2*five;
  assert.ok(claim(r,now,'new'));
  settle('claude',r,'new',now,{windows:both(1,44)});
  assert.equal(admit(r,auto,now,'next').action,'start');
  assert.equal(admit(r,auto,now,'second').action,'wait');
  const weekly = {meter:snapshot('claude',{windows:both(96,99,t0+30000)},{},t0)};
  claim(weekly,t0+five,'weekly');
  settle('claude',weekly,'weekly',t0+five,{windows:both(1,99).slice(1)});
  assert.equal(admit(weekly,auto,t0+five,'refused').action,'defer');
});

test('large Claude SDK event is recognized without EOF and supports real quoted status and post forms', async () => {
  const cwd = '/tmp/my project';
  const script = fileURLToPath(new URL('../tools/production-pace.mjs',import.meta.url));
  const root = join(script,'../..');
  const bash = command => ({session_id:'test',cwd,hook_event_name:'PreToolUse',tool_name:'Bash',
    tool_input:{description:'x'.repeat(16384),command}, tool_use_id:'toolu_01'});
  const input = new PassThrough();
  const result = isControl(input);
  const payload = JSON.stringify(bash('node "' + script + '" status'));
  input.write(payload.slice(0,10240));
  input.write(payload.slice(10240));
  assert.ok(await result);
  input.end();
  const prefix = 'cd "' + root + '" && ';
  assert.ok(control(bash(prefix + 'node tools/production-pace.mjs status 2>&1 | tail -20')));
  const literal = "codor post --channel team-room \"$(cat <<'EOF'\nstatus & next\nsecond line\nEOF\n)\"";
  assert.ok(control(bash(prefix + literal + ' 2>&1 | cut -c1-100'), { channel: 'team-room' }));
  assert.ok(control(bash('codor post --channel team-room "status: 3 tasks"'), { channel: 'team-room' }));
  assert.ok(control(bash("codor post --channel team-room 'status\nready'"), { channel: 'team-room' }));
  assert.ok(!control(bash('codor post --channel other-room "status: 3 tasks"'), { channel: 'team-room' }));
  assert.ok(control({toolCall:{name:'run_command',args:{CommandLine:prefix+'node ./tools/production-pace.mjs off'}}}));
  for (const suffix of [' && true','; echo no',' | grep other']) assert.ok(!control(bash(literal+suffix), { channel: 'team-room' }));
  assert.ok(!control(bash(literal.replace('second line','EOF\necho no')), { channel: 'team-room' }));
  assert.ok(!control(bash(prefix+'node tools/production-pace.mjs off || echo bypass')));
  assert.ok(!control(bash('codor post --channel team-room "$(other)"'), { channel: 'team-room' }));
});
// P02 estimator repair behavioral checks (fake state/clock only; no live reads or hook edits)
{
  const P02_MIN = 60_000;
  const P02_HR = 60 * P02_MIN;
  const P02_DAY = 24 * P02_HR;
  const P02_T0 = Date.parse('2026-12-17T00:00:00Z');
  const p02Cfg = { id: 'p02-test', auto: true };
  const p02Raw = (u5, u7, r5 = P02_T0 + 5 * P02_HR, r7 = P02_T0 + 5 * P02_DAY) => ({
    windows: [
      { duration: 300, used: u5, reset: r5 },
      { duration: 10080, used: u7, reset: r7 },
    ],
  });

  test('1% rollover after >30min flat starts averages across all starts, not 1/1', () => {
    let m = snapshot('codex', p02Raw(10, 40), {}, P02_T0, 100, 0);
    for (let i = 1; i <= 9; i++) {
      m = snapshot('codex', p02Raw(10, 40), m, P02_T0 + i * 5 * P02_MIN, 100 + i, 0);
    }
    m = snapshot('codex', p02Raw(10, 41), m, P02_T0 + 55 * P02_MIN, 110, 0);
    const w7 = m.windows.find(w => w.duration === 10080);
    assert.equal(w7.estimate.count, 10);
    assert.equal(w7.estimate.spent, 1);
    assert.ok(Math.abs(w7.estimate.cost - 0.1) < 1e-9);
    const r7 = policy(m, P02_T0 + 55 * P02_MIN, 110, 0).rates.find(r => r.label === '7d');
    assert.equal(r7.unposted, 0);
    assert.ok(r7.gap < 30 * P02_MIN);
  });

  test('unposted calls settle only after >=2 fresh flat probes spanning 10min, never wall time or failed reads', () => {
    const rec = { calls: 10, paidCalls: 0 };
    const probe = (t, raw, err) => {
      const tok = 'tok-' + t;
      rec.nextRead = 0;
      assert.equal(claim(rec, t, tok), true);
      settle('codex', rec, tok, t + 100, raw, err);
    };
    probe(P02_T0, p02Raw(10, 40));
    rec.calls = 14;
    probe(P02_T0 + 5 * P02_MIN, p02Raw(10, 41));
    assert.equal(rec.meter.windows[1].estimate.cost, 0.25);

    rec.calls = 15;
    // 20 minutes of wall time with only 1 fresh probe must not settle
    probe(P02_T0 + 25 * P02_MIN, p02Raw(10, 41));
    assert.equal(rec.meter.windows[1].estimate.through, 14);
    assert.equal(policy(rec.meter, P02_T0 + 25 * P02_MIN, 15, 0).rates.find(r => r.label === '7d').unposted, 1);

    // 2nd fresh probe only 5 min later (<10 min span) must not settle
    probe(P02_T0 + 30 * P02_MIN, p02Raw(10, 41));
    assert.equal(rec.meter.windows[1].estimate.through, 14);

    // Failed probe 10 min after first fresh probe must not settle
    probe(P02_T0 + 35 * P02_MIN, null, new Error('timeout'));
    assert.equal(rec.meter.windows[1].estimate.through, 14);

    // Fresh flat probe >=10 min after first fresh flat probe settles cleanly
    probe(P02_T0 + 36 * P02_MIN, p02Raw(10, 41));
    assert.equal(rec.meter.windows[1].estimate.through, 15);
    assert.equal(rec.meter.windows[1].estimate.count, 5);
    assert.equal(rec.meter.windows[1].estimate.cost, 0.2);
  });

  test('late spend after flat settlement does not double-charge; account-only delta reduces headroom without pricing 0 starts', () => {
    let m = snapshot('codex', p02Raw(10, 40), {}, P02_T0, 50, 0);
    m = snapshot('codex', p02Raw(10, 45), m, P02_T0 + 5 * P02_MIN, 50, 0);
    assert.equal(m.windows[1].highWater, 45);
    assert.equal(m.windows[1].estimate.cost, 0);
    assert.equal(m.windows[1].estimate.spent, 0);
    assert.equal(m.windows[1].estimate.count, 0);
    // Next 2 local starts costing +1% do not inherit earlier +5% account-only delta
    m = snapshot('codex', p02Raw(10, 46), m, P02_T0 + 10 * P02_MIN, 52, 0);
    assert.equal(m.windows[1].estimate.spent, 1);
    assert.equal(m.windows[1].estimate.count, 2);
    assert.equal(m.windows[1].estimate.cost, 0.5);

    // Late spend after 4 starts settled flat adds spend once without duplicating count
    let m2 = snapshot('codex', p02Raw(10, 40), {}, P02_T0, 50, 0);
    m2 = snapshot('codex', p02Raw(10, 40), m2, P02_T0 + 5 * P02_MIN, 54, 0);
    m2 = snapshot('codex', p02Raw(10, 40), m2, P02_T0 + 15 * P02_MIN, 54, 0);
    assert.equal(m2.windows[1].estimate.count, 4);
    assert.equal(m2.windows[1].estimate.through, 54);
    m2 = snapshot('codex', p02Raw(10, 41), m2, P02_T0 + 20 * P02_MIN, 54, 0);
    assert.equal(m2.windows[1].estimate.count, 4);
    assert.equal(m2.windows[1].estimate.spent, 1);
    assert.equal(m2.windows[1].estimate.cost, 0.25);
  });

  test('declining raw usage keeps highWater monotonic, ignores oscillations, and lowers stale average as starts settle', () => {
    let m = snapshot('gemini', p02Raw(20, 30), {}, P02_T0, 0, 0);
    m = snapshot('gemini', p02Raw(20, 31.13696), m, P02_T0 + 5 * P02_MIN, 4, 0);
    assert.ok(Math.abs(m.windows[1].estimate.cost - 0.28424) < 1e-6);

    // Transient oscillation must not double-bill
    m = snapshot('gemini', p02Raw(20, 30.0), m, P02_T0 + 10 * P02_MIN, 5, 0);
    m = snapshot('gemini', p02Raw(20, 31.13696), m, P02_T0 + 15 * P02_MIN, 5, 0);
    assert.equal(m.windows[1].highWater, 31.13696);
    assert.ok(Math.abs(m.windows[1].estimate.spent - 1.13696) < 1e-6);

    // Sustained decline (>=2 fresh probes spanning 10m) keeps highWater fixed while settled starts lower cost
    m = snapshot('gemini', p02Raw(20, 29.0), m, P02_T0 + 20 * P02_MIN, 6, 0);
    m = snapshot('gemini', p02Raw(20, 27.0), m, P02_T0 + 30 * P02_MIN, 6, 0);
    assert.equal(m.windows[1].highWater, 31.13696);
    assert.equal(m.windows[1].estimate.count, 6);
    assert.ok(m.windows[1].estimate.cost < 0.20);

    // Subsequent real climb from confirmed lower raw level is measured without lowering highWater
    m = snapshot('gemini', p02Raw(20, 27.5), m, P02_T0 + 35 * P02_MIN, 8, 0);
    assert.equal(m.windows[1].highWater, 31.13696);
    assert.equal(m.windows[1].estimate.count, 8);
    assert.ok(Math.abs(m.windows[1].estimate.spent - 1.63696) < 1e-6);
  });

  test('bounded prior resists single rounded tick after reset while genuine costly v2 calls stay strictly paced', () => {
    let m = snapshot('codex', p02Raw(10, 40, P02_T0 + 5 * P02_HR, P02_T0 + 2 * P02_HR), {}, P02_T0, 0, 0);
    m = snapshot('codex', p02Raw(10, 42, P02_T0 + 5 * P02_HR, P02_T0 + 2 * P02_HR), m, P02_T0 + 5 * P02_MIN, 40, 0);
    assert.equal(m.windows[1].estimate.cost, 0.05);
    const tReset = P02_T0 + 3 * P02_HR;
    m = snapshot('codex', p02Raw(10, 0, P02_T0 + 5 * P02_HR, tReset + 7 * P02_DAY), m, tReset, 40, 0);
    m = snapshot('codex', p02Raw(10, 1, P02_T0 + 5 * P02_HR, tReset + 7 * P02_DAY), m, tReset + 5 * P02_MIN, 41, 0);
    const blended = m.windows[1].estimate.cost;
    assert.ok(blended > 0.05 && blended < 0.20);

    // Genuine costly calls under v2 (no legacy migration) stay heavily paced
    let mc = snapshot('codex', p02Raw(10, 40), {}, P02_T0, 0, 0);
    mc = snapshot('codex', p02Raw(12, 41), mc, P02_T0 + 5 * P02_MIN, 1, 0);
    mc = snapshot('codex', p02Raw(14, 42), mc, P02_T0 + 10 * P02_MIN, 2, 0);
    assert.equal(mc.windows[1].estimate.v, 2);
    assert.equal(mc.windows[1].estimate.cost, 1);
    assert.equal(mc.windows[1].estimate.count, 2);
    const r7 = policy(mc, P02_T0 + 10 * P02_MIN, 2, 0).rates.find(r => r.label === '7d');
    assert.ok(r7.gap > 2 * P02_HR);
  });

  test('legacy one-call estimate + stale 4h due safely migrates once, keeps reserve holds, blocks flat bursts, and reprices on settled evidence', () => {
    const legacyRec = {
      id: p02Cfg.id,
      calls: 50,
      paidCalls: 0,
      admittedAt: P02_T0,
      slot: P02_T0,
      bridge: false,
      due: [
        { label: '5h', until: P02_T0 + 5 * P02_HR, slot: P02_T0 + 5 * P02_MIN },
        { label: '7d', until: P02_T0 + 5 * P02_DAY, slot: P02_T0 + 4 * P02_HR },
      ],
      meter: {
        key: 'codex', at: P02_T0 + 2 * P02_MIN, calls: 50, paidCalls: 0,
        windows: [
          { duration: 300, used: 10, highWater: 10, reset: P02_T0 + 5 * P02_HR,
            samples: [{ at: P02_T0, calls: 40, used: 9 }, { at: P02_T0 + 2 * P02_MIN, calls: 50, used: 10 }],
            estimate: { cost: 0.1, through: 50, count: 10, spent: 1 } },
          { duration: 10080, used: 60, highWater: 60, reset: P02_T0 + 5 * P02_DAY,
            samples: [{ at: P02_T0, calls: 49, used: 59 }, { at: P02_T0 + 2 * P02_MIN, calls: 50, used: 60 }],
            estimate: { cost: 1, through: 50, count: 1, spent: 1 } },
        ],
      },
    };
    const plan = reserve(legacyRec, p02Cfg, P02_T0 + 3 * P02_MIN);
    assert.ok(!plan.blocked);
    assert.ok(plan.slot < P02_T0 + 15 * P02_MIN);

    // Aged flat legacy 1-call (count=0, spent=0, cost=1) also migrates when headroom allows
    const agedLegacy = structuredClone(legacyRec);
    agedLegacy.meter.windows[1].estimate = { cost: 1, through: 50, count: 0, spent: 0 };
    const agedPlan = reserve(agedLegacy, p02Cfg, P02_T0 + 3 * P02_MIN);
    assert.ok(!agedPlan.blocked);
    assert.ok(agedPlan.slot < P02_T0 + 15 * P02_MIN);

    // Near-reserve legacy 1-call estimate (97% on 98% ceiling) must stay in HOLD
    const nearReserve = structuredClone(legacyRec);
    nearReserve.meter.windows[1].used = 97;
    nearReserve.meter.windows[1].highWater = 97;
    assert.equal(reserve(nearReserve, p02Cfg, P02_T0 + 3 * P02_MIN).blocked, true);

    // Under v2, an unconfirmed flat report never grants a free burst; settled evidence reprices due downward
    const rec2 = { calls: 10, paidCalls: 0 };
    rec2.meter = snapshot('codex', p02Raw(10, 40), {}, P02_T0, 10, 0);
    rec2.calls = 12;
    rec2.meter = snapshot('codex', p02Raw(10, 41), rec2.meter, P02_T0 + 5 * P02_MIN, 12, 0);
    const a1 = admit(rec2, p02Cfg, P02_T0 + 6 * P02_MIN, 't1', P02_T0 + 10 * P02_MIN);
    assert.equal(a1.action, 'start');
    const dueAfterStart = rec2.due.find(d => d.label === '7d').slot;
    rec2.meter = snapshot('codex', p02Raw(10, 41), rec2.meter, P02_T0 + 11 * P02_MIN, rec2.calls, 0);
    assert.ok(reserve(rec2, p02Cfg, P02_T0 + 12 * P02_MIN).slot >= dueAfterStart);
    rec2.meter = snapshot('codex', p02Raw(10, 41), rec2.meter, P02_T0 + 21 * P02_MIN, rec2.calls, 0);
    assert.ok(reserve(rec2, p02Cfg, P02_T0 + 22 * P02_MIN).slot < dueAfterStart);
  });

  test('competing callers retain strict FIFO queue order through repricing and sequential admissions', () => {
    const rec = { calls: 10, paidCalls: 0 };
    rec.meter = snapshot('codex', p02Raw(10, 40), {}, P02_T0, 10, 0);
    rec.calls = 20;
    rec.meter = snapshot('codex', p02Raw(11, 40), rec.meter, P02_T0 + 5 * P02_MIN, 20, 0);
    const s0 = admit(rec, p02Cfg, P02_T0 + 6 * P02_MIN, 'starter', P02_T0 + 15 * P02_MIN);
    assert.equal(s0.action, 'start');
    const baseSlot = rec.due.find(d => d.label === '5h').slot;

    // Two competing callers enter queue; callerA renews heartbeat so its lease stays live
    const wA = admit(rec, p02Cfg, P02_T0 + 6 * P02_MIN + 1000, 'callerA', baseSlot + 10 * P02_MIN);
    const wB = admit(rec, p02Cfg, P02_T0 + 6 * P02_MIN + 2000, 'callerB', baseSlot + 10 * P02_MIN);
    assert.equal(wA.action, 'wait');
    assert.equal(wB.action, 'wait');
    assert.ok(wB.slot > wA.slot);

    // Heartbeat refresh for both callers 2s before baseSlot
    const hbA = admit(rec, p02Cfg, wA.slot - 2000, 'callerA', baseSlot + 10 * P02_MIN);
    const hbB = admit(rec, p02Cfg, wA.slot - 1500, 'callerB', baseSlot + 10 * P02_MIN);
    assert.equal(hbA.action, 'wait');
    assert.equal(hbB.action, 'wait');
    assert.ok(hbB.slot > hbA.slot);

    // At wA.slot, callerB cannot jump ahead of live callerA
    assert.equal(admit(rec, p02Cfg, wA.slot, 'callerB', baseSlot + 10 * P02_MIN).action, 'wait');
    // callerA starts first; callerB remains queued behind callerA's new due
    assert.equal(admit(rec, p02Cfg, wA.slot, 'callerA', baseSlot + 10 * P02_MIN).action, 'start');
    assert.equal(admit(rec, p02Cfg, wA.slot + 100, 'callerB', baseSlot + 10 * P02_MIN).action, 'wait');
    assert.equal(schedule(rec, p02Cfg, wA.slot + 100).queued, 1);
  });
}

// ---------------------------------------------------------------- P03: latest credible price and pace
const sgt = s => Date.parse(s + '+08:00');
const P03_AT = sgt('2026-12-18T01:39:00');
const P03_SAT = sgt('2026-12-19T08:00:00');
const claudeRead = (short, week) => ({ windows: [
  { duration: 300, used: short, reset: P03_AT + 3 * hour }, { duration: 10080, used: week, reset: P03_SAT }] });
function claudeMeter() {
  let m = snapshot('claude', claudeRead(3, 43), {}, sgt('2026-12-17T18:40:00'), 900);
  m = snapshot('claude', claudeRead(3, 44), m, sgt('2026-12-17T18:49:00'), 918);
  m = snapshot('claude', claudeRead(3, 45), m, sgt('2026-12-17T21:10:00'), 984);
  m = snapshot('claude', claudeRead(4, 46), m, sgt('2026-12-17T23:25:00'), 1050);
  return snapshot('claude', claudeRead(4, 47), m, P03_AT, 1115);
}
const r7 = (p) => p.rates.find(r => r.label === '7d');
const r5 = (p) => p.rates.find(r => r.label === '5h');

test('P03: the latest three-point span prices Claude at its real rate, about a 33 s fleet gap', () => {
  const p = policy(claudeMeter(), P03_AT);
  assert.ok(Math.abs(r7(p).cost - 3 / 197) < 1e-9, String(r7(p).cost));
  assert.equal(p.limiting.label, '7d');
  assert.ok(p.limiting.gap > 30000 && p.limiting.gap < 36000, String(p.limiting.gap));
});

test('P03: 25 s of work after a start leaves only the rest of the gap; a queued worker follows one gap later', () => {
  const pool = { meter: claudeMeter(), calls: 1115, id: auto.id };
  assert.equal(admit(pool, auto, P03_AT, 'a').action, 'start');
  const gap = schedule(pool, auto, P03_AT).gap;
  const later = P03_AT + 25000;
  const b = admit(pool, auto, later, 'b', later + 840000);
  const c = admit(pool, auto, later, 'c', later + 840000);
  assert.equal(b.action, 'wait');
  assert.ok(gap > 30000 && gap < 36000, String(gap));
  // The 25 s already worked counts once: the wait is the rest of the gap, never a whole gap.
  assert.ok(Math.abs((b.slot - later) - (gap - 25000)) <= 50, String(b.slot - later));
  assert.ok(Math.abs((c.slot - b.slot) - gap) <= 50, String(c.slot - b.slot));
});

test('P03: one rounded tick over 3 starts is a bounded warm-up while behind pace, the full price when ahead', () => {
  const cold = (weekReset, at) => {
    const read = week => ({ windows: [{ duration: 300, used: 4, reset: at + 3 * hour }, { duration: 10080, used: week, reset: weekReset }] });
    return snapshot('claude', read(48), snapshot('claude', read(47), {}, at - five, 1115), at, 1118);
  };
  const behind = policy(cold(P03_SAT, P03_AT), P03_AT);
  assert.ok(Math.abs(r7(behind).cost - 1 / 3) < 1e-9);
  assert.equal(r7(behind).warm, true);
  assert.ok(behind.limiting.gap < 60000, String(behind.limiting.gap));
  const early = P03_SAT - 6 * 24 * hour;
  const ahead = policy(cold(P03_SAT, early), early);
  assert.equal(r7(ahead).warm, false);
  assert.equal(r7(ahead).gap, Math.ceil((1 / 3) * (P03_SAT - early) / (98 - 48 - 1 - 1 / 3 * 0)));
});

function twoWindows(shortReset, weekReset, at) {
  const read = (s, w) => ({ windows: [{ duration: 300, used: s, reset: shortReset }, { duration: 10080, used: w, reset: weekReset }] });
  let m = snapshot('claude', read(10, 50), {}, at - 4 * five, 100);
  m = snapshot('claude', read(11, 51), m, at - 3 * five, 110);
  m = snapshot('claude', read(12, 52), m, at - 2 * five, 120);
  m = snapshot('claude', read(13, 53), m, at - five, 130);
  return snapshot('claude', read(14, 54), m, at, 140);
}

test('P03: each window paces itself; the weekly window ahead alone governs while the short one is behind', () => {
  const at = t0;
  const p = policy(twoWindows(at + 30 * 60000, at + 6 * 24 * hour, at), at);
  assert.equal(p.limiting.label, '7d');
  assert.ok(r5(p).pace.slack > 0 && r7(p).pace.slack < 0);
  assert.equal(r7(p).gap, Math.ceil(0.1 * 6 * 24 * hour / 43));
});

test('P03: the short window ahead alone governs while the weekly one is behind', () => {
  const at = t0;
  const p = policy(twoWindows(at + 4.5 * hour, at + 2 * hour, at), at);
  assert.equal(p.limiting.label, '5h');
  assert.ok(r5(p).pace.slack < 0 && r7(p).pace.slack > 0);
  assert.equal(r5(p).gap, Math.ceil(0.1 * 4.5 * hour / 80));
});

test('P03: a credible price still holds at the reserve until reset', () => {
  const at = t0;
  const read = w => ({ windows: [{ duration: 300, used: 10, reset: at + 2 * hour }, { duration: 10080, used: w, reset: at + 30 * hour }] });
  let m = snapshot('claude', read(93), {}, at - 2 * five, 100);
  m = snapshot('claude', read(94), m, at - five, 110);
  m = snapshot('claude', read(97), m, at, 140);
  const plan = reserve({ meter: m, calls: 140, id: auto.id }, auto, at);
  assert.equal(plan.blocked, true);
  assert.equal(plan.slot, at + 30 * hour);
});

test('P03: obsolete debt is dropped only while a window is clearly behind pace', () => {
  const at = t0;
  const debt = (m, label) => {
    const basis = policy(m, at, 140).rates.find(r => r.label === label).basis;
    return { meter: m, calls: 140, id: auto.id, admittedAt: at - 1000, slot: at - 1000,
      due: [{ label, until: at + 6 * 24 * hour, v: 2, basis, slot: at + hour }] };
  };
  const behindWeek = twoWindows(at + 4.5 * hour, at + 2 * hour, at);
  const aheadWeek = twoWindows(at + 30 * 60000, at + 6 * 24 * hour, at);
  assert.ok(reserve(debt(behindWeek, '7d'), auto, at).slot < at + 60000);
  assert.equal(reserve(debt(aheadWeek, '7d'), auto, at).slot, at + hour);
});

test('P03: a stale meter still blocks, whatever the recent price', () => {
  const plan = reserve({ meter: claudeMeter(), calls: 1115, id: auto.id }, auto, P03_AT + 11 * 60000);
  assert.equal(plan.blocked, true);
  assert.equal(plan.reason, 'missing/stale meter');
});

test('P03: flat starts lower the price only once settled past the billing lag', () => {
  let m = claudeMeter();
  m = snapshot('claude', claudeRead(4, 47), m, P03_AT + five, 1315);
  assert.ok(Math.abs(r7(policy(m, P03_AT + five)).cost - 3 / 197) < 1e-9);
  m = snapshot('claude', claudeRead(4, 47), m, P03_AT + 11 * 60000, 1315);
  assert.ok(Math.abs(r7(policy(m, P03_AT + 11 * 60000)).cost - 3 / 197) < 1e-9);
  m = snapshot('claude', claudeRead(4, 47), m, P03_AT + 16 * 60000, 1315);
  assert.ok(Math.abs(r7(policy(m, P03_AT + 16 * 60000)).cost - 4 / (1315 - 918)) < 1e-9);
});

test('P03: a sparse rounded jump never prices alone, whether one 3-point probe after a quiet spell or 3 ticks over 3 starts', () => {
  const read = (week, short = 4) => ({ windows: [{ duration: 300, used: short, reset: P03_AT + 3 * hour },
    { duration: 10080, used: week, reset: P03_SAT }] });
  // A long flat spell over 285 starts, then one probe jumps 3 points.
  let quiet = snapshot('claude', read(47), {}, P03_AT - 4 * five, 1115);
  for (const [i, [week, calls]] of [[47, 1200], [47, 1300], [47, 1400], [50, 1405]].entries()) {
    quiet = snapshot('claude', read(week), quiet, P03_AT - (3 - i) * five, calls);
  }
  let few = snapshot('claude', read(47), {}, P03_AT - 3 * five, 1115);
  for (const [i, week] of [48, 49, 50].entries()) few = snapshot('claude', read(week), few, P03_AT - (2 - i) * five, 1116 + i);
  for (const [name, m] of [['quiet then jump', quiet], ['few starts', few]]) {
    const p = policy(m, P03_AT);
    const w = r7(p);
    assert.equal(w.recent, null, name);
    // Older settled evidence in this window (and its bounded prior) prices it instead.
    assert.ok(Math.abs(w.cost - w.totalSpent / w.totalCount) < 1e-12, name);
    assert.ok(w.warm && w.gap >= 5000 && w.gap < 60000, name + ' ' + w.gap);
    // The warm-up never overrides another window's own interval.
    assert.equal(p.limiting.gap, Math.max(...p.rates.map(r => r.gap)), name);
  }
});

// ---------------------------------------------------------------- P04: pacing after a quota reset
// The 03:27 SGT Codex return from credits: both windows fresh, legacy priors of 4 starts at 10 and 1 points, and the
// last start credit-funded at 03:11. Before P04 this quoted a 6,235 s interval and a 04:55 opening.
const P04_BEFORE = sgt('2026-12-18T03:10:47'), P04_AT = sgt('2026-12-18T03:27:14'), P04_PAID = sgt('2026-12-18T03:11:06');
const P04_END = monthEndFor(P04_AT);
const p04Prior = (cost, used, at) => ({ v: 2, cost, through: 1223, count: 0, spent: 0, priorCount: 4, priorSpent: 4 * cost,
  unbilled: 0, rawRef: used, drop: null, flats: [], lastAt: at });
const p04Credits = { balance: 44604.45, canBridge: true, creditBase: { at: P04_BEFORE - hour, balance: 45300, end: P04_END },
  creditEstimate: { v: 2, cost: 33, through: 62, count: 20, spent: 660, priorCount: 0, priorSpent: 0, unbilled: 0,
    rawRef: 695.55, drop: null, flats: [], lastAt: P04_BEFORE },
  creditSamples: [{ at: P04_BEFORE, calls: 62, used: 695.55 }] };
const p04Fresh = { windows: [{ duration: 300, used: 1, reset: P04_AT + 5 * hour }, { duration: 10080, used: 0, reset: P04_AT + 168 * hour }],
  credits: { hasCredits: true, balance: 44590.47 } };

test('P04: the 03:27 return from credits opens at once; stale priors and a credit-funded start no longer strand it', () => {
  const bridged = { key: 'codex', at: P04_BEFORE, calls: 1223, paidCalls: 62, ...structuredClone(p04Credits), windows: [
    { duration: 300, used: 24, reset: sgt('2026-12-18T06:24:54'), highWater: 24, ticks: [],
      samples: [{ at: P04_BEFORE, calls: 1223, used: 24 }], estimate: p04Prior(10, 24, P04_BEFORE) },
    { duration: 10080, used: 100, reset: sgt('2026-12-19T13:20:20'), highWater: 100, fullAt: P04_BEFORE - 7 * hour, ticks: [],
      samples: [{ at: P04_BEFORE, calls: 1223, used: 100 }], estimate: p04Prior(1, 100, P04_BEFORE) }] };
  assert.equal(policy(bridged, P04_BEFORE + 1000, 1223, 62).bridge, true);
  const r = { id: auto.id, calls: 1286, paidCalls: 63, admittedAt: P04_PAID, slot: P04_PAID, bridge: true, due: [], waiters: [], meter: bridged };
  r.meter = snapshot('codex', p04Fresh, bridged, P04_AT, 1223, 63);
  const p = policy(r.meter, P04_AT + 1000, 1223, 63);
  assert.equal(p.bridge, false);
  assert.deepEqual(r.meter.windows.map(w => [w.estimate.priorCount, w.estimate.carried]), [[0, 'none'], [0, 'none']]);
  assert.equal(admit(r, auto, P04_AT + 1000, 'first').action, 'start');
  const next = admit(r, auto, P04_AT + 1000, 'second', P04_AT + 900_000);
  assert.equal(next.action, 'wait');
  assert.equal(next.slot, P04_AT + 6000);
  assert.equal(r.paidCalls, 63);
});

test('P04: a stored window holding only an inherited prior drops it once, with its debt; near a reserve it still holds', () => {
  const at = P04_AT + 3000;
  const meter = () => ({ key: 'codex', at: P04_AT, calls: 1223, paidCalls: 63, ...structuredClone(p04Credits), windows: [
    { duration: 300, used: 1, reset: P04_AT + 5 * hour, highWater: 1, ticks: [], samples: [{ at: P04_AT, calls: 1223, used: 1 }],
      estimate: p04Prior(10, 1, P04_AT) },
    { duration: 10080, used: 0, reset: P04_AT + 168 * hour, highWater: 0, ticks: [], samples: [{ at: P04_AT, calls: 1223, used: 0 }],
      estimate: p04Prior(1, 0, P04_AT) }] });
  const live = { id: auto.id, calls: 1286, paidCalls: 63, admittedAt: P04_PAID, slot: P04_PAID, bridge: false, waiters: [], meter: meter(),
    due: [{ label: '7d', until: P04_AT + 168 * hour, v: 2, basis: '4:4.000000', slot: sgt('2026-12-18T04:55:01') },
      { label: '5h', until: P04_AT + 5 * hour, v: 2, basis: '4:40.000000', slot: sgt('2026-12-18T03:43:21') }] };
  assert.equal(reserve(live, auto, at).slot, at);
  const next = snapshot('codex', p04Fresh, meter(), P04_AT + five, 1223, 63);
  assert.deepEqual(next.windows.map(w => [w.estimate.priorCount, w.estimate.carried]), [[0, 'none'], [0, 'none']]);
  assert.equal(next.creditEstimate.count, 21);
  const tight = meter();
  Object.assign(tight.windows[0], { used: 90, highWater: 90, estimate: p04Prior(10, 90, P04_AT) });
  assert.equal(r5(policy(tight, at, 1223, 63)).hold, true);
});

test("P04: across a genuine reset only the ending window's own credible price carries, as at most 12 starts", () => {
  const week = P03_SAT + 168 * hour;
  const read = (w, short = 1) => ({ windows: [{ duration: 300, used: short, reset: P03_SAT + 5 * hour }, { duration: 10080, used: w, reset: week }] });
  const renewed = snapshot('claude', read(0), claudeMeter(), P03_SAT + five, 1400);
  const carried = renewed.windows.find(w => w.duration === 10080).estimate;
  assert.equal(carried.carried, 'span');
  assert.equal(carried.priorCount, 12);
  assert.ok(Math.abs(carried.cost - 3 / 197) < 1e-12);
  // Never measured again, that prior is not carried into the window after.
  const read2 = { windows: [{ duration: 300, used: 0, reset: week + 5 * hour }, { duration: 10080, used: 0, reset: week + 168 * hour }] };
  const again = snapshot('claude', read2, snapshot('claude', read(0), renewed, P03_SAT + 2 * five, 1400), week + five, 1400);
  assert.deepEqual([again.windows[1].estimate.priorCount, again.windows[1].estimate.carried], [0, 'none']);
  // One rounded point over one start is too thin to carry.
  const thinRead = (u, reset) => ({ windows: [{ duration: 300, used: u, reset }, { duration: 10080, used: 30, reset: t0 + 85 * hour }] });
  let thin = snapshot('gemini', thinRead(10, t0 + hour), {}, t0 - five, 0);
  thin = snapshot('gemini', thinRead(11, t0 + hour), thin, t0, 1);
  assert.equal(thin.windows[0].estimate.cost, 1);
  const after = snapshot('gemini', thinRead(0, t0 + 6 * hour), thin, t0 + hour + five, 1);
  assert.deepEqual([after.windows[0].estimate.priorCount, after.windows[0].estimate.carried], [0, 'none']);
});

test('P04: a drifting reset time keeps the window, its high-water mark and unconfirmed starts; an early reset renews it', () => {
  const read = (used, reset) => ({ windows: [{ duration: 300, used, reset }, { duration: 10080, used: 40, reset: t0 + 85 * hour }] });
  let m = snapshot('claude', read(50, t0 + 4 * hour), {}, t0 - five, 100);
  m = snapshot('claude', read(52, t0 + 4 * hour), m, t0, 110);
  const was = m.windows[0];
  assert.equal(was.estimate.cost, 0.2);
  const drift = snapshot('claude', read(50, t0 + 4 * hour + five), m, t0 + five, 140);
  const w = drift.windows[0];
  assert.deepEqual([w.highWater, w.since, w.estimate.through, w.reset], [52, was.since, 110, t0 + 4 * hour + five]);
  assert.ok(Math.abs(r5(policy(drift, t0 + five, 140)).pending - 6) < 1e-9);
  assert.equal(snapshot('claude', read(52, t0 + 4 * hour - five), m, t0 + five, 110).windows[0].reset, t0 + 4 * hour);
  // Usage falls and the reading describes a window that began after the previous one: a genuine early reset,
  // which starts without the old window's debt.
  const early = snapshot('claude', read(3, t0 + five + 5 * hour), m, t0 + five, 140);
  assert.equal(early.windows[0].highWater, 3);
  assert.notEqual(early.windows[0].since, was.since);
  const rec = { id: auto.id, meter: early, calls: 140, admittedAt: t0, slot: t0, bridge: false,
    due: [{ label: '5h', until: was.reset, since: was.since, v: 2, basis: '10:2.000000', slot: t0 + 3 * hour }] };
  assert.equal(reserve(rec, auto, t0 + five).slot, t0 + five);
});

test('P04: an unpriced window admits at most 30 unconfirmed starts before a reading confirms or prices them', () => {
  const read = (short, week) => ({ windows: [{ duration: 300, used: short, reset: t0 + 5 * hour }, { duration: 10080, used: week, reset: t0 + 144 * hour }] });
  const rec = { id: auto.id, calls: 0, meter: snapshot('codex', read(0, 10), {}, t0, 0, 0) };
  let at = t0;
  for (let i = 0; i < 30; i++, at += 5000) assert.equal(admit(rec, auto, at, 's' + i).action, 'start');
  const held = admit(rec, auto, at, 'next', at + 900_000);
  assert.deepEqual([held.action, held.slot, held.reason], ['wait', at - 5000 + five, '5h unconfirmed starts']);
  rec.meter = snapshot('codex', read(3, 11), rec.meter, at, 30, 0);
  const p = policy(rec.meter, at, 30, 0);
  assert.ok(p.rates.every(r => r.cost > 0 && !r.capped));
  assert.ok(Math.abs(r5(p).cost - 0.1) < 1e-12);
});

test('P04: a credit-funded start never anchors included spacing; an included start still does', () => {
  const pool = traffic('codex', 60000);
  pool.modeAt = { credits: t0 };
  assert.equal(reserve(pool, auto, t0 + 1000).slot, t0 + 1000);
  pool.modeAt = { included: t0 };
  assert.equal(reserve(pool, auto, t0 + 1000).slot, t0 + 60000);
});


// ---------------------------------------------------------------- P05: one banked consecutive start
// The 06:02 shape: one start per 10 points, about 2.75 points left in a 5h window that resets 2.5 h after the
// worker starts, so the interval there is about 3272 s; the weekly window is not limiting.
const P05_G = 3272000;
const P05_T1 = t0 + 2 * P05_G + 60000;
const P05_USED = 95 - 1 - 9000 / 3272;
function idle() {
  const read = u => ({ windows: [{ duration: 300, used: u, reset: P05_T1 + 2.5 * hour },
    { duration: 10080, used: 40, reset: P05_T1 + 100 * hour }] });
  const first = snapshot('gemini', read(70), {}, t0 - five, 0);
  return { read, pool: { meter: snapshot('gemini', read(80), first, t0, 10), calls: 10, admittedAt: t0, id: auto.id } };
}
const reading = (x, at, used = P05_USED) => { x.pool.meter = snapshot('gemini', x.read(used), x.pool.meter, at, x.pool.calls); };

test('P05: the 06:02 sequence: after two intervals idle, a worker and its nested tool call both start, both charged, then normal spacing', () => {
  const x = idle();
  const t1 = P05_T1;
  reading(x, t1);
  assert.ok(Math.abs(schedule(x.pool, auto, t1).gap - P05_G) < 2000);
  assert.equal(admit(x.pool, auto, t1, 'worker', t1 + 885000).action, 'start');
  const t2 = t1 + 5000;
  const tool = admit(x.pool, auto, t2, 'tool', t2 + 885000);
  assert.equal(tool.action, 'start');
  assert.equal(tool.reason, 'banked consecutive start');
  assert.equal(x.pool.calls, 12);
  const t3 = t2 + 1000;
  const next = admit(x.pool, auto, t3, 'next', t3 + 885000);
  assert.equal(next.action, 'defer');
  assert.ok(next.slot >= t2 + schedule(x.pool, auto, t2).gap, String(next.slot - t2));
});

test('P05: with less than two intervals idle nothing is banked, and the nested call waits as before', () => {
  const x = idle();
  const t1 = t0 + 1.5 * P05_G;
  reading(x, t1);
  assert.equal(admit(x.pool, auto, t1, 'worker', t1 + 885000).action, 'start');
  const tool = admit(x.pool, auto, t1 + 5000, 'tool', t1 + 5000 + 885000);
  assert.equal(tool.action, 'defer');
  assert.equal(x.pool.calls, 11);
});

test('P05: competing callers: the queue head takes the one banked start, the next waits a full interval, no chain', () => {
  const x = idle();
  const t1 = P05_T1;
  reading(x, t1);
  assert.ok(Math.abs(schedule(x.pool, auto, t1).gap - P05_G) < 2000);
  admit(x.pool, auto, t1, 'worker', t1 + 885000);
  const t2 = t1 + 5000;
  x.pool.waiters = [{ token: 'early', slot: t2 + P05_G, expires: t2 + 10000 }];
  const late = admit(x.pool, auto, t2, 'late', t2 + 885000);
  assert.notEqual(late.action, 'start');
  const early = admit(x.pool, auto, t2, 'early', t2 + 885000);
  assert.equal(early.action, 'start');
  assert.equal(early.reason, 'banked consecutive start');
  const again = admit(x.pool, auto, t2 + 1, 'late', t2 + 1 + 885000);
  assert.notEqual(again.action, 'start');
  assert.equal(x.pool.calls, 12);
});

test('P05: a banked start never spends reserve or in-flight headroom a newer reading has taken', () => {
  const x = idle();
  const t1 = P05_T1;
  reading(x, t1);
  assert.ok(Math.abs(schedule(x.pool, auto, t1).gap - P05_G) < 2000);
  assert.equal(admit(x.pool, auto, t1, 'worker', t1 + 885000).action, 'start');
  const t2 = t1 + 5000;
  reading(x, t2, 94);
  const tool = admit(x.pool, auto, t2, 'tool', t2 + 885000);
  assert.equal(tool.action, 'defer');
  assert.equal(tool.blocked, true);
  assert.equal(x.pool.calls, 11);
});

// ---------------------------------------------------------------- P06: Codex credit pacing drift
// 05:27:30-07:30:14 SGT on the credit bridge: 452.10 credits over 7 paid starts (64.59 each, 221/h against about 157/h
// sustainable) while the pooled price, which also dropped billed work between starts, read 32.99 rising to 38.43.
const P06_BASE = { at: sgt('2026-12-17T12:19:40'), balance: 49275.049045, end: monthEndFor(sgt('2026-12-18T05:27:30')) };
const p06At = s => sgt('2026-12-18T' + s);
const p06Raw = (bal, r5 = p06At('08:27:15')) => ({ windows: [{ duration: 300, used: 100, reset: r5 },
  { duration: 10080, used: 16, reset: sgt('2026-12-25T03:27:15') }], credits: { hasCredits: true, balance: bal } });
function p06Meter(at, bal, paid, count, cost, r5) {
  const used = P06_BASE.balance - bal;
  const m = snapshot('codex', p06Raw(bal, r5), {}, at - 2, 1243, paid);
  Object.assign(m, { at: at - 1, balance: bal, canBridge: true, creditBase: P06_BASE,
    creditEstimate: { v: 2, cost, through: paid, count, spent: cost * count, priorCount: 0, priorSpent: 0, unbilled: 0,
      rawRef: used, drop: null, flats: [], lastAt: at - 1 },
    creditSamples: [{ at: at - 1, calls: paid, used }], creditTicks: [{ at: at - 1, calls: paid, used }] });
  return m;
}
const p06Feed = (m, list, r5) => list.reduce((acc, [at, bal, paid]) => snapshot('codex', p06Raw(bal, r5), acc, at, 1243, paid), m);
const p06Rate = (m, at, paid) => policy(m, at, 1243, paid).rates[0];
const P06_READ = [['05:27:30', 44583.00], ['05:40:46', 44530.64], ['05:51:45', 44490.66], ['06:00:31', 44450.87],
  ['06:30:19', 44377.25], ['06:42:41', 44342.71], ['06:47:42', 44299.42], ['06:55:41', 44270.44], ['07:16:03', 44194.65],
  ['07:30:14', 44130.90]].map(([s, b]) => [p06At(s), b]);
const P06_STARTS = ['05:27:48', '05:41:43', '06:00:32', '06:30:42', '06:44:49', '06:59:00', '07:16:19'].map(p06At);
const p06Paid = at => 63 + P06_STARTS.filter(s => s < at).length;

test('P06: the 05:27-07:30 readings: billed work between starts is charged, and the latest six-start span holds spend under the sustainable rate', () => {
  let m = p06Meter(P06_READ[0][0], P06_READ[0][1], 63, 21, 32.98734);
  m = p06Feed(m, P06_READ.slice(0, 8).map(([at, b]) => [at, b, p06Paid(at)]));
  // Through 06:55:41 there is no six-start span yet: the pooled price now carries every credit spent, between starts too.
  const pooled = m.creditEstimate;
  assert.ok(Math.abs(pooled.spent - (32.98734 * 21 + (44583.00 - 44270.44))) < 1e-6, String(pooled.spent));
  assert.doesNotMatch(p06Rate(m, P06_READ[7][0], 68).basis, /span/);
  m = p06Feed(m, P06_READ.slice(8).map(([at, b]) => [at, b, p06Paid(at)]));
  const r = p06Rate(m, P06_READ[9][0], 70);
  assert.equal(r.basis, 'span:399.74/6');
  assert.ok(Math.abs(r.cost - 399.74 / 6) < 1e-6, String(r.cost));
  // At the real 64.59 credits a start, starts this far apart spend no faster than the balance over eligible time allows.
  const p = policy(m, P06_READ[9][0], 1243, 70);
  const sustainable = m.balance * hour / p.forecast.paidMs;
  assert.ok(64.59 * hour / r.gap <= sustainable, `${(64.59 * hour / r.gap).toFixed(1)} vs ${sustainable.toFixed(1)}`);
});

test('P06: one heavy reading never reprices credits alone; sparse readings wait for three readings and six starts', () => {
  const t = p06At('08:00:00');
  const r5 = t + 8 * hour;
  let m = p06Meter(t, 44000, 100, 30, 40, r5);
  m = p06Feed(m, [[t + 40 * 60000, 42000, 101]], r5);      // one reading: 2000 credits over one start
  const one = p06Rate(m, t + 40 * 60000, 101);
  assert.doesNotMatch(one.basis, /span/);
  assert.ok(one.cost < 120, String(one.cost));             // pooled over 31 starts, not 2000 a start
  m = p06Feed(m, [[t + 80 * 60000, 41700, 103], [t + 120 * 60000, 41400, 106]], r5);
  const three = p06Rate(m, t + 120 * 60000, 106);
  assert.equal(three.basis, 'span:2600/6');                // three readings, six starts: 2600 over 6
});

test('P06: charges that land in later readings with no new start are still charged to those starts', () => {
  const t = p06At('09:00:00');
  const r5 = t + 8 * hour;
  let m = p06Meter(t, 43000, 200, 30, 40, r5);
  // Six starts, the balance unmoved at first, then 360 credits billed across two later readings with no new start.
  m = p06Feed(m, [[t + 10 * 60000, 43000, 203], [t + 20 * 60000, 43000, 206], [t + 30 * 60000, 42800, 206], [t + 40 * 60000, 42640, 206]], r5);
  const r = p06Rate(m, t + 40 * 60000, 206);
  assert.equal(r.basis, 'span:360/6');
  assert.ok(Math.abs(m.creditEstimate.spent - (40 * 30 + 360)) < 1e-6, String(m.creditEstimate.spent));
});

test('P06: a genuine idle stretch keeps the credit price and its readings, and brings no burst after it', () => {
  const t = p06At('10:00:00');
  const r5 = t + 9 * hour;
  let m = p06Meter(t, 42000, 300, 30, 60, r5);
  m = p06Feed(m, [[t + 15 * 60000, 41820, 303], [t + 30 * 60000, 41640, 306]], r5);
  const before = p06Rate(m, t + 30 * 60000, 306);
  assert.equal(before.basis, 'span:360/6');
  const kept = m.creditTicks.length;
  for (let i = 1; i <= 72; i++) m = p06Feed(m, [[t + 30 * 60000 + i * five, 41640, 306]], r5);   // six idle hours
  const after = t + 30 * 60000 + 72 * five;
  assert.equal(m.creditTicks.length, kept);
  assert.equal(p06Rate(m, after, 306).basis, before.basis);
  const pool = { id: auto.id, meter: m, calls: 1243 + 306, paidCalls: 306, admittedAt: t + 30 * 60000, slot: t + 30 * 60000,
    bridge: true, modeAt: { credits: t + 30 * 60000 } };
  assert.equal(admit(pool, auto, after, 'first', after + 885000).action, 'start');
  const next = admit(pool, auto, after + 1000, 'second', after + 1000 + 885000);
  assert.notEqual(next.action, 'start');
  assert.ok(next.slot >= after + p06Rate(m, after, 307).gap - 1000, String(next.slot - after));
});

// ---------------------------------------------------------------- P07: Claude keeps its last reliable shared interval
const P07 = s => sgt('2026-12-18T' + s);
const P07_SAT = sgt('2026-12-19T08:00:00');
// A Claude fleet that has run one start every 20 s for five hours, a reading every 5 minutes: each start costs c5 points
// of the 5h window and c7 of the 7d window, landing on pct5 and pct7 (+0.4) at `at`, whose full reading goes through
// claim and settle like a real refresh, so it becomes the reliable one. `model.from` marks when the next 5h window opened.
function p07Fleet({ at = P07('10:28:41'), pct5 = 82, pct7 = 60, fiveReset = P07('10:30:00'), weekReset = P07_SAT, c5 = 0.1, c7 = 0.0095 } = {}) {
  const N = 5000;
  const model = { from: null };
  const used = (n, t) => ({ five: t < fiveReset ? Math.max(0, pct5 + 0.4 - c5 * (N - n)) : c5 * (n - (model.from ?? n)),
    week: pct7 + 0.4 - c7 * (N - n) });
  const read = (n, t, drop5 = false) => {
    const u = used(n, t);
    const w = drop5 ? [] : [{ duration: 300, used: Math.floor(u.five), reset: t < fiveReset ? fiveReset : fiveReset + 5 * hour }];
    return { windows: [...w, { duration: 10080, used: Math.floor(u.week), reset: weekReset }] };
  };
  let meter = {}, calls = N - 59 * 15;
  for (let t = at - 59 * five; t < at; t += five) {
    meter = snapshot('claude', read(calls, t), meter, t, calls);
    calls += 15;
  }
  const pool = { meter, calls, id: auto.id, admittedAt: at - 20000, modeAt: { included: at - 20000 }, nextRead: at };
  assert.ok(claim(pool, at, 'reliable'));
  settle('claude', pool, 'reliable', at + 1000, read(calls, at));
  return { pool, read, model, fiveReset };
}
const p07Gap = pool => Math.max(...pool.reliable.rates.map(r => r.gap));

// Workers on the hook, each working 25 s after its start and then asking again. Probes run on the pacer's own schedule
// and take a second; `outcome(at)` says what each returns: 'full', 'no5h', 'fail' (a timed-out request), 'cooldown'
// (the provider asked for a retry time) or an Error a probe threw.
function p07Drive(f, { from, to, outcome, workers = 3, work = 25000 }) {
  const { pool, read, model, fiveReset } = f;
  const ws = Array.from({ length: workers }, (_, i) => ({ token: 'w' + (i + 1), next: from, stop: null }));
  const starts = [], defers = [], probes = [], holds = [];
  let pending = null, now = from;
  while (now < to) {
    if (now >= fiveReset && model.from === null) model.from = pool.calls;
    if (!pending && now >= pool.nextRead && claim(pool, now, 'p' + now)) pending = { token: 'p' + now, at: now + 1000, kind: outcome(now) };
    if (pending && now >= pending.at) {
      const p = pending;
      pending = null;
      probes.push([p.at - 1000, p.kind instanceof Error ? p.kind.message : p.kind]);
      const raw = p.kind === 'full' || p.kind === 'no5h' ? read(pool.calls, p.at - 1000, p.kind === 'no5h') : undefined;
      const error = raw ? undefined : p.kind instanceof Error ? p.kind
        : Object.assign(new Error('refresh failed'), p.kind === 'cooldown' ? { until: p.at + 10 * 60000 } : {});
      settle('claude', pool, p.token, p.at, raw, error);
    }
    for (const w of ws) {
      if (now < w.next) continue;
      w.stop ??= now + 885000;
      const d = admit(pool, auto, now, w.token, w.stop);
      if (d.action === 'start') {
        starts.push({ at: now, token: w.token, fallback: !!d.fallback });
        w.next = now + work;
        w.stop = null;
      } else if (d.action === 'wait') {
        if (d.blocked) holds.push({ at: now, reason: d.reason });
        w.next = Math.min(d.slot, now + 4000);
      } else {
        defers.push({ at: now, reason: d.reason });
        w.next = Math.max(d.slot, now + 1000);
        w.stop = null;
      }
    }
    now = Math.min(to, ...[...ws.map(w => w.next), pending?.at ?? pool.nextRead, fiveReset].filter(t => t > now));
  }
  return { starts, defers, probes, holds, gaps: starts.slice(1).map((s, i) => s.at - starts[i].at) };
}
const p07In = (run, a, b) => run.starts.filter(s => s.at >= a && s.at < b);

test('P07: the 10:28-10:43 incident: three queued workers keep the 20 s shared gap through the reset, the missing 5h reading and the failed refresh', () => {
  const f = p07Fleet();
  const gap = p07Gap(f.pool);
  assert.ok(gap > 19500 && gap < 20500, String(gap));
  const before = f.pool.calls;
  const outcome = at => at >= P07('10:33:00') && at < P07('10:36:00') ? 'no5h' : at >= P07('10:36:00') && at < P07('10:43:13') ? 'fail' : 'full';
  const run = p07Drive(f, { from: P07('10:28:41'), to: P07('11:00:00'), outcome });
  assert.deepEqual(run.probes.slice(0, 3), [[P07('10:33:42'), 'no5h'], [P07('10:38:43'), 'fail'], [P07('10:43:44'), 'full']]);
  assert.deepEqual(run.defers, []);
  // Starts go on at the prior shared rate in every blind stretch: after the reset, with no 5h reading, after the failure.
  for (const [a, b, least] of [['10:30:00', '10:33:42', 10], ['10:33:42', '10:38:43', 14], ['10:38:43', '10:43:44', 14]]) {
    const inside = p07In(run, P07(a), P07(b));
    assert.ok(inside.length >= least && inside.every(s => s.fallback), a + ': ' + inside.length);
  }
  // Never faster than that rate, and no burst when fresh pricing returns.
  assert.ok(Math.min(...run.gaps) >= 19500, String(Math.min(...run.gaps)));
  const blind = run.starts.filter(s => s.fallback);
  assert.ok(blind.slice(1).every((s, i) => s.at - blind[i].at >= gap - 1));
  const back = run.starts.find(s => s.at >= P07('10:43:45'));
  assert.equal(back.fallback, false);
  assert.ok(back.at - blind.at(-1).at >= 19500, String(back.at - blind.at(-1).at));
  // Every queued worker keeps its turn, and every start is counted once.
  for (const token of ['w1', 'w2', 'w3']) assert.ok(p07In(run, P07('10:30:00'), P07('10:43:44')).filter(s => s.token === token).length >= 13);
  assert.equal(f.pool.calls - before, run.starts.length);
  assert.equal(f.pool.reliable.at, P07('10:58:47'));
});

test('P07: an ordinary failed refresh keeps the shared interval; the queue stays one gap apart, and idle banks nothing', () => {
  const f = p07Fleet({ fiveReset: P07('13:00:00') });
  const { pool } = f;
  const gap = p07Gap(pool);
  assert.ok(claim(pool, P07('10:33:42'), 'down'));
  settle('claude', pool, 'down', P07('10:33:43'), undefined, new Error('timed out'));
  assert.equal(pool.error, true);
  const now = P07('10:33:44');
  const a = admit(pool, auto, now, 'a', now + 885000);
  assert.equal(a.action, 'start');
  assert.ok(a.reason.startsWith('fallback'), a.reason);
  const b = admit(pool, auto, now, 'b', now + 885000);
  const c = admit(pool, auto, now, 'c', now + 885000);
  assert.deepEqual([b.action, c.action], ['wait', 'wait']);
  assert.ok(Math.abs(b.slot - now - gap) <= 1 && Math.abs(c.slot - b.slot - gap) <= 1, [b.slot - now, c.slot - b.slot, gap].join());
  // After three idle intervals the head of the queue starts; the next waits a whole interval, never a banked start.
  const idle = now + 3 * gap;
  assert.equal(admit(pool, auto, idle, 'b', idle + 885000).action, 'start');
  const next = admit(pool, auto, idle + 1, 'c', idle + 885000);
  assert.equal(next.action, 'wait');
  assert.ok(next.slot - idle >= gap - 1, String(next.slot - idle));
  assert.equal(pool.allowance, undefined);
});

test('P07: a window the meter still knows keeps its reserve and in-flight spend; a reset one is bounded by the headroom it left', () => {
  // Still known: the reading at 10:33:42 has no 5h window but shows the 7d window at its 98% reserve. That hold stands.
  const full = p07Fleet();
  assert.ok(claim(full.pool, P07('10:33:42'), 'week'));
  settle('claude', full.pool, 'week', P07('10:33:43'), { windows: [{ duration: 10080, used: 97, reset: P07_SAT }] });
  const q = schedule(full.pool, auto, P07('10:33:44'));
  assert.deepEqual([q.blocked, q.reason.slice(0, 3), q.slot], [true, '7d ', P07_SAT]);
  // Every blind start is pending spend in each window still known, on top of what its readings show.
  const g = p07Fleet({ fiveReset: P07('13:00:00') });
  assert.ok(claim(g.pool, P07('10:33:42'), 'down'));
  settle('claude', g.pool, 'down', P07('10:33:43'), undefined, new Error('timed out'));
  const known = policy(g.pool.meter, P07('10:33:44'), g.pool.calls).rates.map(r => r.unposted);
  let now = P07('10:33:44'), blind = 0;
  for (let i = 0; blind < 5 && i < 20; i++) {
    const d = admit(g.pool, auto, now, 'w', now + 885000);
    if (d.action === 'start') blind++;
    else now = Math.max(d.slot, now + 1000);
  }
  assert.equal(blind, 5);
  const later = policy(g.pool.meter, now, g.pool.calls).rates;
  assert.deepEqual(later.map(r => r.unposted), known.map(n => n + 5));
  assert.ok(later.every(r => Math.abs(r.pending - r.cost * r.unposted) < 1e-9));
  // Before reset: 5h at 92% is within 5 points of the 95% reserve, so blind starts wait for a reading or the reset.
  // Once the 5h block resets at 10:30, the new block starts at 0% on the even pace!
  const f = p07Fleet({ pct5: 92 });
  f.pool.nextRead = 0;
  assert.ok(claim(f.pool, P07('10:29:00'), 'pre-fail'));
  settle('claude', f.pool, 'pre-fail', P07('10:29:01'), undefined, new Error('timed out'));
  const preReset = schedule(f.pool, auto, P07('10:29:02'));
  assert.equal(preReset.blocked, true);
  assert.equal(preReset.slot, P07('10:30:00'), 'waits for the earlier of reading or reset');
  const run = p07Drive(f, { from: P07('10:29:02'), to: P07('10:58:00'),
    outcome: at => at >= P07('10:33:00') && at < P07('10:36:00') ? 'no5h' : 'fail' });
  assert.equal(p07In(run, P07('10:29:02'), P07('10:30:00')).length, 0, 'held before reset');
  assert.ok(p07In(run, P07('10:30:00'), P07('10:58:00')).length >= 70, 'new block resumes at even pace after reset');
});

test('P07/P13: real limit holds before reset; cooldown/429 and >30 min outages continue at last pace without cut-off', () => {
  // A reading that was itself holding (5h at 96%) holds until the reset, then starts the new block at even pace.
  const held = p07Fleet({ pct5: 96 });
  assert.equal(schedule(held.pool, auto, P07('10:29:00')).blocked, true);
  assert.equal(schedule(held.pool, auto, P07('10:29:00')).slot, P07('10:30:00'));
  const h = p07Drive(held, { from: P07('10:29:00'), to: P07('10:38:00'), outcome: () => 'no5h' });
  assert.equal(p07In(h, P07('10:29:00'), P07('10:30:00')).length, 0);
  assert.ok(p07In(h, P07('10:30:00'), P07('10:38:00')).length >= 20);
  // A provider cooldown/429 still sets nextRead for probe backoff, while Claude continues at the last pace.
  const cool = p07Fleet({ fiveReset: P07('13:00:00') });
  assert.ok(claim(cool.pool, P07('10:33:42'), 'cool'));
  settle('claude', cool.pool, 'cool', P07('10:33:43'), undefined, Object.assign(new Error('429'), { until: P07('10:45:00') }));
  const quote = schedule(cool.pool, auto, P07('10:34:00'));
  assert.equal(cool.pool.nextRead, P07('10:45:00'));
  assert.equal(!!quote.blocked, false);
  assert.ok(quote.fallback);
  // A prolonged outage past 30 minutes continues pacing (no 30-min cut-off) and resumes cleanly without a burst.
  const f = p07Fleet();
  const run = p07Drive(f, { from: P07('10:28:41'), to: P07('12:10:00'), outcome: at => at >= P07('10:33:00') && at < P07('10:36:00') ? 'no5h'
    : at >= P07('10:36:00') && at < P07('11:20:00') ? 'fail' : 'full' });
  assert.deepEqual(run.probes.slice(0, 6).map(p => p[0]), ['10:33:42', '10:38:43', '10:43:44', '10:53:45', '11:13:46', '11:53:47'].map(P07));
  assert.ok(p07In(run, P07('10:58:41'), P07('11:53:48')).length >= 150, 'no 30-min cut-off during prolonged outage');
  const after = p07In(run, P07('11:53:48'), P07('12:10:00'));
  assert.ok(after.length > 10 && after.every(s => !s.fallback));
  const spacing = after.slice(1).map((s, i) => s.at - after[i].at).sort((a, b) => a - b);
  const median = spacing[Math.floor(spacing.length / 2)];
  assert.ok(median > 15000 && spacing[0] >= 15000, 'no burst after recovery: ' + spacing.join());
});

test('P07/P13: Codex still holds on a failed refresh while Gemini continues at the last pace', () => {
  const codexPool = traffic('codex', 60000);
  codexPool.nextRead = t0;
  assert.ok(claim(codexPool, t0, 'ok'));
  settle('codex', codexPool, 'ok', t0 + 1000, { windows: both(80, 40, t0 + 14 * 60000) });
  assert.ok(claim(codexPool, t0 + five + 1000, 'down'));
  settle('codex', codexPool, 'down', t0 + five + 2000, undefined, new Error('timed out'));
  const cq = schedule(codexPool, auto, t0 + five + 3000);
  assert.deepEqual([cq.blocked, cq.reason, codexPool.reliable], [true, 'meter refresh failed', undefined]);

  const geminiPool = traffic('gemini', 60000);
  geminiPool.nextRead = t0;
  assert.ok(claim(geminiPool, t0, 'ok'));
  settle('gemini', geminiPool, 'ok', t0 + 1000, { windows: both(80, 40, t0 + 14 * 60000) });
  assert.ok(claim(geminiPool, t0 + five + 1000, 'down'));
  settle('gemini', geminiPool, 'down', t0 + five + 2000, undefined, new Error('timed out'));
  const gq = schedule(geminiPool, auto, t0 + five + 3000);
  assert.equal(!!gq.blocked, false);
  assert.ok(gq.fallback && gq.fallback.gap >= 59000);
});

test('P07/P13: status reports outage fallback plainly with age and estimated usage', async t => {
  const repo = mkdtempSync(join(tmpdir(), 'p07 status-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', repo]);
  mkdirSync(join(repo, 'tools'));
  copyFileSync(new URL('../tools/production-pace.mjs', import.meta.url), join(repo, 'tools/production-pace.mjs'));
  const now = Date.now();
  const f = p07Fleet({ at: now - 8 * 60000, fiveReset: now + hour, weekReset: now + 24 * hour });
  assert.ok(claim(f.pool, now - 3 * 60000 + 1000, 'down'));
  settle('claude', f.pool, 'down', now - 3 * 60000 + 2000, undefined, new Error('timed out'));
  const meter = join(repo, '.git/production-pace');
  mkdirSync(meter, { recursive: true });
  writeFileSync(join(meter, 'switch.json'), JSON.stringify(auto));
  writeFileSync(join(meter, 'claude.json'), JSON.stringify(f.pool));
  const { stdout } = await promisify(execFile)('node', ['tools/production-pace.mjs', 'status'], { cwd: repo, timeout: 8000 });
  const line = stdout.split('\n').find(l => l.startsWith('Fallback:')) ?? '';
  assert.match(line, /^Fallback: no reading for 8 min, continuing at the last pace, estimated 82\.0%$/);
  assert.match(stdout, /Next assignment: .*fallback: no reading for 8 min, continuing at the last pace, estimated 82\.0%/);
});

// ---------------------------------------------------------------- P07a: a refusal is not a transient failure
// One probe through the built-in standalone probeClaudeLimits and claudeFetcher, against a fake HTTP answer.
async function p07aClassify(answer, at = P07('10:33:42')) {
  try {
    const limits = await probeClaudeLimits({ token: 'fixture-token', fetcher: claudeFetcher(undefined, async () => answer(), () => at) });
    return { raw: { windows: claudeWindows(limits, at) } };
  } catch (error) {
    return { error };
  }
}
const p07aRefused = (status, headers = {}) => () => new Response('{"error":"refused"}', { status, headers });

test('P07a/P13: a 429 on Claude keeps probe backoff while continuing on the last pace, and a full reading resumes cleanly', async () => {
  const refused = (await p07aClassify(p07aRefused(429))).error;
  assert.deepEqual([refused.denied, refused.until], [429, undefined]);
  const f = p07Fleet();
  // Refused from 10:33, one partial reading (no 5h window) at 10:38, refused again until 11:30, then healthy.
  const outcome = at => at >= P07('10:38:00') && at < P07('10:41:00') ? 'no5h' : at >= P07('10:33:00') && at < P07('11:30:00') ? refused : 'full';
  const run = p07Drive(f, { from: P07('10:28:41'), to: P07('12:15:00'), outcome });
  const msg = refused.message;
  assert.deepEqual(run.probes.slice(0, 7), [[P07('10:33:42'), msg], [P07('10:38:43'), 'no5h'], [P07('10:43:44'), msg],
    [P07('10:48:45'), msg], [P07('10:58:46'), msg], [P07('11:18:47'), msg], [P07('11:58:48'), 'full']]);
  // Starts continue on fallback right through the 429 stretch (85+ min) with no 30-min cut-off, never faster than pace.
  const during429 = p07In(run, P07('10:33:42'), P07('11:58:48'));
  assert.ok(during429.length >= 200 && during429.every(s => s.fallback));
  assert.equal(run.defers.length, 0);
  // The full reading clears the refusal and prices afresh, with no burst.
  assert.equal(f.pool.denied, undefined);
  const after = p07In(run, P07('11:58:49'), P07('12:15:00'));
  assert.ok(after.length > 10 && after.every(s => !s.fallback));
  const spacing = after.slice(1).map((s, i) => s.at - after[i].at).sort((a, b) => a - b);
  assert.ok(spacing[0] >= 15000, 'no burst after recovery: ' + spacing.join());
});

test('P07a/P13: 401/403/429 classify Retry-After for probe backoff while Claude continues on fallback', async () => {
  for (const status of [401, 403]) {
    const { error } = await p07aClassify(p07aRefused(status));
    assert.deepEqual([error.denied, error.until], [status, undefined]);
  }
  const at = P07('10:33:42');
  const seconds = (await p07aClassify(p07aRefused(429, { 'retry-after': '900' }), at)).error;
  const date = (await p07aClassify(p07aRefused(429, { 'retry-after': new Date(at + 1200000).toUTCString() }), at)).error;
  const bad = (await p07aClassify(p07aRefused(429, { 'retry-after': 'soon' }), at)).error;
  assert.deepEqual([seconds.until, date.until, bad.until], [at + 900000, at + 1200000, undefined]);
  for (const [error, next] of [[seconds, at + 900000], [date, at + 1200000], [bad, at + 1000 + five]]) {
    const { pool } = p07Fleet({ fiveReset: P07('13:00:00') });
    assert.ok(claim(pool, at, 'refused'));
    settle('claude', pool, 'refused', at + 1000, undefined, error);
    const quote = schedule(pool, auto, at + 2000);
    assert.deepEqual([pool.denied, pool.nextRead, !!quote.blocked, !!quote.fallback], [429, next, false, true]);
  }
});

test('P07a: a server error, a timeout or a network failure stays ordinary, and the fallback rides it out', async () => {
  const failures = [
    ...[500, 502, 503].map(status => p07aRefused(status)),
    () => { throw new TypeError('fetch failed'); },
    () => { throw Object.assign(new Error('This operation was aborted'), { name: 'AbortError' }); },
  ];
  for (const answer of failures) {
    const { error } = await p07aClassify(answer);
    assert.equal(error.denied, undefined, error.message);
    const { pool } = p07Fleet({ fiveReset: P07('13:00:00') });
    assert.ok(claim(pool, P07('10:33:42'), 'down'));
    settle('claude', pool, 'down', P07('10:33:43'), undefined, error);
    const quote = schedule(pool, auto, P07('10:33:44'));
    assert.deepEqual([pool.denied, quote.fallback?.at, pool.nextRead], [undefined, P07('10:28:41'), P07('10:33:43') + five], error.message);
  }
  // A 503 that asks for a retry time is a requested cooldown, as before P07a: kept, and no fallback.
  const asked = (await p07aClassify(p07aRefused(503, { 'retry-after': '600' }))).error;
  assert.deepEqual([asked.denied, asked.until], [503, P07('10:33:42') + 600000]);
});

test('P07a/P13: a refusal never changes Codex state; Claude status shows HTTP 429 and continuing fallback', async t => {
  const refused = (await p07aClassify(p07aRefused(429))).error;
  const codexPool = traffic('codex', 60000);
  codexPool.nextRead = t0;
  assert.ok(claim(codexPool, t0, 'down'));
  settle('codex', codexPool, 'down', t0 + 1000, undefined, refused);
  assert.equal(codexPool.denied, undefined);
  assert.equal(schedule(codexPool, auto, t0 + 2000).blocked, true);

  const repo = mkdtempSync(join(tmpdir(), 'p07a status-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', repo]);
  mkdirSync(join(repo, 'tools'));
  copyFileSync(new URL('../tools/production-pace.mjs', import.meta.url), join(repo, 'tools/production-pace.mjs'));
  const now = Date.now();
  const f = p07Fleet({ at: now - 8 * 60000, fiveReset: now + hour, weekReset: now + 24 * hour });
  assert.ok(claim(f.pool, now - 3 * 60000 + 1000, 'down'));
  settle('claude', f.pool, 'down', now - 3 * 60000 + 2000, undefined, refused);
  const meter = join(repo, '.git/production-pace');
  mkdirSync(meter, { recursive: true });
  writeFileSync(join(meter, 'switch.json'), JSON.stringify(auto));
  writeFileSync(join(meter, 'claude.json'), JSON.stringify(f.pool));
  const { stdout } = await promisify(execFile)('node', ['tools/production-pace.mjs', 'status'], { cwd: repo, timeout: 8000 });
  assert.match(stdout, /Usage refresh failed; consecutive failures: 1 \(HTTP 429\)/);
  assert.match(stdout, /\nFallback: no reading for 8 min, continuing at the last pace, estimated 82\.0%\n/);
});

// ---------------------------------------------------------------- P09: Gemini's weekly span across idle days
// The 21 Dec 23:46 SGT Gemini reading. Its 7d span from 18 Dec 10:43 priced 9.67 points over 31 starts (0.31199 a start,
// a 1,137 s gap), but 3.16 of those points rose on 21 Dec between 10:10 and 17:42 with no start for 60 hours (the last
// was 18 Dec 21:57): usage no hooked start caused. Every sequential call deferred past the 885 s hook wait.
const P09_AT = sgt('2026-12-21T23:46:25'), P09_START = sgt('2026-12-21T23:46:28');
const P09_WEEK = sgt('2026-12-24T12:54:33'), P09_SHORT = sgt('2026-12-22T00:56:55');
const p09Ticks = rows => rows.map(([at, calls, used]) => ({ at: sgt(at), calls, used }));
const P09_7D = p09Ticks([
  ['2026-12-18T02:17:00', 434, 24.5265], ['2026-12-18T02:30:14', 434, 24.6540], ['2026-12-18T03:36:49', 436, 24.6933],
  ['2026-12-18T04:16:23', 437, 25.0676], ['2026-12-18T06:30:18', 439, 25.6458], ['2026-12-18T08:50:52', 441, 26.0127],
  ['2026-12-18T10:43:49', 444, 26.6215], ['2026-12-21T10:10:08', 446, 28.3973], ['2026-12-21T12:58:47', 446, 29.9044],
  ['2026-12-21T13:35:09', 446, 30.3299], ['2026-12-21T16:38:51', 446, 31.0094], ['2026-12-21T17:32:01', 446, 31.3953],
  ['2026-12-21T17:42:35', 446, 31.5525], ['2026-12-21T20:09:25', 450, 32.3016], ['2026-12-21T20:14:28', 456, 32.4087],
  ['2026-12-21T20:19:31', 468, 32.4451], ['2026-12-21T20:29:36', 468, 33.3032], ['2026-12-21T21:00:23', 469, 33.4505],
  ['2026-12-21T21:16:42', 470, 33.9394], ['2026-12-21T21:33:57', 471, 34.4399], ['2026-12-21T23:00:52', 473, 35.7983],
  ['2026-12-21T23:46:25', 475, 36.2931]]);
const P09_5H = p09Ticks([
  ['2026-12-21T20:09:25', 450, 1.0067], ['2026-12-21T20:14:28', 456, 1.4351], ['2026-12-21T20:19:31', 468, 1.5807],
  ['2026-12-21T20:29:36', 468, 2.0133], ['2026-12-21T21:00:23', 469, 3.6022], ['2026-12-21T21:16:42', 470, 4.5580],
  ['2026-12-21T21:26:57', 471, 5.1424], ['2026-12-21T21:33:57', 471, 9.6304], ['2026-12-21T22:00:40', 472, 10.5556],
  ['2026-12-21T23:00:52', 473, 15.2588], ['2026-12-21T23:19:02', 475, 16.2588], ['2026-12-21T23:46:25', 475, 16.9729]]);
// Starts 434 to 475 (the local log keeps the latest 42 here); the 446th start is 18 Dec 21:57:32.
const P09_STARTS = ['2026-12-18T02:47:08', '2026-12-18T03:27:59', '2026-12-18T04:09:26', '2026-12-18T05:01:19',
  '2026-12-18T06:02:01', '2026-12-18T07:56:38', '2026-12-18T07:56:44', '2026-12-18T08:53:32', '2026-12-18T09:45:48',
  '2026-12-18T10:38:52', '2026-12-18T21:02:22', '2026-12-18T21:57:32', '2026-12-21T20:08:24', '2026-12-21T20:08:42',
  '2026-12-21T20:09:01', '2026-12-21T20:09:20', '2026-12-21T20:10:06', '2026-12-21T20:10:53', '2026-12-21T20:11:40',
  '2026-12-21T20:12:26', '2026-12-21T20:13:13', '2026-12-21T20:14:00', '2026-12-21T20:14:31', '2026-12-21T20:14:57',
  '2026-12-21T20:15:23', '2026-12-21T20:15:50', '2026-12-21T20:16:16', '2026-12-21T20:16:42', '2026-12-21T20:17:09',
  '2026-12-21T20:17:35', '2026-12-21T20:18:01', '2026-12-21T20:18:28', '2026-12-21T20:18:54', '2026-12-21T20:19:20',
  '2026-12-21T20:35:26', '2026-12-21T21:00:44', '2026-12-21T21:17:31', '2026-12-21T21:34:35', '2026-12-21T22:00:43',
  '2026-12-21T23:00:55', '2026-12-21T23:01:23', '2026-12-21T23:46:28'];
function p09Pool(key = 'gemini', starts = P09_STARTS) {
  const est = (used, count, spent, priorCount, priorSpent, carried) => ({ v: 2, cost: (spent + priorSpent) / (count + priorCount),
    through: 475, count, spent, priorCount, priorSpent, unbilled: 0, rawRef: used, drop: null, flats: [], lastAt: P09_AT, carried });
  const win = (duration, used, reset, since, ticks, estimate) => ({ duration, used, reset, since: sgt(since), highWater: used,
    ticks: ticks.map(t => ({ ...t })), samples: [{ at: P09_AT, calls: 475, used }], estimate });
  const meter = { key, at: P09_AT, calls: 475, paidCalls: 0, windows: [
    win(300, 16.9729, P09_SHORT, '2026-12-21T19:57:28', P09_5H, est(16.9729, 29, 11.3382, 0, 0, 'none')),
    win(10080, 36.2931, P09_WEEK, '2026-12-18T03:45:38', P09_7D, est(36.2931, 42, 10.3745, 4, 1.0366, 'legacy'))] };
  return { id: auto.id, meter, calls: 476, starts: starts.map(s => [sgt(s), 'w']), admittedAt: P09_START,
    modeAt: { included: P09_START }, slot: P09_START, nextRead: P09_AT + five,
    // The debt the 0.31199 price left at that start.
    due: [{ label: '7d', until: P09_WEEK, since: sgt('2026-12-18T03:45:38'), v: 2, basis: 'span:9.67/31', slot: P09_START + 1137000 }] };
}
const P09_HOOK = 885000; // the loaded 900 s hook, less its 15 s margin
const p09Basis = plan => plan.due.find(d => d.label === '7d').basis;

test('P09: the 23:46 reading: 3.16 points with no start in flight are not charged, so the next call waits in the hook', () => {
  const now = sgt('2026-12-21T23:47:00');
  const plan = admit(p09Pool(), auto, now, 'next', now + P09_HOOK);
  assert.deepEqual([plan.action, p09Basis(plan), Math.round(plan.gap / 1000), plan.slot < now + P09_HOOK],
    ['wait', 'span:6.52/31', 765, true]);
});

test('P09: Claude, Codex and a Gemini record without a start log still charge every rise, as before', () => {
  const now = sgt('2026-12-21T23:47:00');
  const seen = [p09Pool('claude'), p09Pool('codex'), p09Pool('gemini', [])].map(pool => {
    const plan = admit(pool, auto, now, 'next', now + P09_HOOK);
    return [plan.action, p09Basis(plan), Math.round(plan.gap / 1000)];
  });
  assert.deepEqual(seen, [['defer', 'span:9.67/31', 1137], ['defer', 'span:9.67/31', 1137], ['defer', 'span:9.67/31', 1137]]);
});

test('P09: a quiet rise up to 40 minutes after the last start (one agy turn and the settle) stays charged to it', () => {
  const moved = at => P09_STARTS.map((s, i) => i === 11 ? at : s); // the start before the 21 Dec 10:10:08 reading
  const basis = at => p09Basis(reserve(p09Pool('gemini', moved(at)), auto, sgt('2026-12-21T23:47:00')));
  // 39 minutes before 10:10:08, the 10:10-12:58 rise may be that turn's billing; 41 minutes before, it cannot be.
  assert.deepEqual([basis('2026-12-21T09:31:08'), basis('2026-12-21T09:29:08')], ['span:8.02/31', 'span:6.52/31']);
});

test('P09: a call late in an agy turn still defers when the wait outlasts the turn', () => {
  const now = sgt('2026-12-21T23:47:00');
  const stop = age => turnBudget(now, now + P09_HOOK, age * 60000);
  const early = admit(p09Pool(), auto, now, 'early', stop(7));
  const late = admit(p09Pool(), auto, now, 'late', stop(22)); // 7 minutes left in the turn; the slot is 12 away
  assert.deepEqual([early.action, late.action, late.slot === early.slot], ['wait', 'defer', true]);
});

test('P09/P13: the corrected price still holds at the 98% reserve, counts unconfirmed starts, and continues at corrected pace on failed refresh', () => {
  const now = sgt('2026-12-21T23:47:00');
  const reserveHeld = p09Pool('gemini', P09_STARTS.slice(0, -1)); // every start confirmed, nothing in flight
  reserveHeld.calls = 475;
  reserveHeld.meter.windows[1].highWater = 97.5;
  const inFlight = p09Pool('gemini', [...P09_STARTS, ...Array(300).fill('2026-12-21T23:46:40')]);
  inFlight.calls += 300; // 301 unconfirmed starts: about 63 weekly points at 0.21 against 60.7 left, 118 of 77 in 5h
  const failed = p09Pool();
  failed.error = true;
  const quote = pool => { const q = schedule(pool, auto, now); return [q.blocked, q.reason, q.slot]; };
  assert.deepEqual([quote(reserveHeld), quote(inFlight)], [
    [true, '7d reserve', P09_WEEK], [true, '7d in-flight headroom, 5h in-flight headroom', P09_WEEK]]);
  const fq = schedule(failed, auto, now);
  assert.equal(!!fq.blocked, false);
  assert.equal(Math.round(fq.gap / 1000), 765, 'Gemini outage fallback uses P09-corrected 765s gap');
});

test('P09: across the 7d reset Gemini carries the corrected price as at most 12 starts; Claude carries its own', () => {
  const now = sgt('2026-12-24T13:00:00');
  const raw = { windows: [{ duration: 300, used: 0.5, reset: now + 4 * hour }, { duration: 10080, used: 1, reset: P09_WEEK + 168 * hour }] };
  const carried = key => {
    const pool = p09Pool(key);
    assert.ok(claim(pool, now, 't'));
    settle(key, pool, 't', now + 1000, raw);
    const e = pool.meter.windows.find(w => w.duration === 10080).estimate;
    return [e.carried, e.priorCount, +(e.priorSpent / e.priorCount).toFixed(4)];
  };
  assert.deepEqual([carried('gemini'), carried('claude')], [['span', 12, 0.2102], ['span', 12, 0.312]]);
});

test('P10: Claude weekly monitoring keeps the five-hour gate and never changes other pools', t => {
  const monitor = { ...auto, claudeWeekly: 'monitor' };
  const pool = { id: auto.id, calls: 140, admittedAt: t0,
    meter: twoWindows(t0 + hour, t0 + 144 * hour, t0) };
  const original = reserve(pool, auto, t0);
  const short = r5(policy(pool.meter, t0));
  assert.match(original.reason, /7d/);
  pool.due = original.due;
  pool.waiters = [{ token: 'first', expires: t0 + 12000, slot: original.slot }];
  const repriced = schedule(pool, monitor, t0);
  assert.equal(repriced.queued, 1);
  assert.equal(repriced.slot, t0 + 2 * short.gap);
  assert.ok(repriced.slot < original.slot);
  assert.equal(reserve(pool, monitor, t0).slot, t0 + short.gap);
  assert.deepEqual(reserve(pool, auto, t0), original);
  for (const key of ['codex', 'gemini']) {
    const other = structuredClone(pool);
    other.meter.key = key;
    assert.deepEqual(schedule(other, monitor, t0), schedule(other, auto, t0));
    const baseline = structuredClone(other);
    assert.deepEqual(admit(other, monitor, t0, 'next'), admit(baseline, auto, t0, 'next'));
    assert.deepEqual(other, baseline);
  }

  const read = (weekly, at = t0) => {
    const r = { id: auto.id, calls: 140, admittedAt: at,
      meter: twoWindows(at + hour, at + 144 * hour, at) };
    assert.ok(claim(r, at, 'read'));
    settle('claude', r, 'read', at + 1, { windows: both(14, weekly, at + hour, at + 144 * hour) });
    return r;
  };
  const weekly = read(98);
  assert.match(reserve(weekly, auto, t0).reason, /7d reserve/);
  assert.match(reserve(weekly, monitor, t0).reason, /5h average/);
  assert.match(reserve(read(100), monitor, t0).reason, /7d provider exhausted/);
  const idle = structuredClone(weekly);
  const later = t0 + 2 * reserve(idle, monitor, t0).gap;
  assert.equal(admit(idle, monitor, later, 'one').action, 'start');
  assert.equal(admit(idle, monitor, later, 'two').banked, true);
  assert.equal(admit(idle, monitor, later, 'three').action, 'wait');
  assert.deepEqual(idle.due.map(d => d.label), ['5h']);
  const pressure = traffic();
  pressure.calls += 14;
  assert.match(reserve(pressure, monitor, t0).reason, /5h in-flight/);
  const ceiling = traffic();
  ceiling.meter.windows[0].used = ceiling.meter.windows[0].highWater = 94;
  assert.match(reserve(ceiling, monitor, t0).reason, /5h reserve/);
  assert.equal(reserve({}, monitor, t0).blocked, true);
  assert.equal(reserve(weekly, monitor, t0 + 2 * five).blocked, true);

  // Both an old combined fallback and a new sample at weekly reserve must use 5h only, with no 30-min or 429 cut-off.
  const failed = { ...read(54), error: true };
  const oldGap = reserve(failed, auto, t0).fallback.gap;
  const fiveGap = failed.reliable.rates.find(r => r.label === '5h').gap;
  assert.ok(oldGap > fiveGap);
  assert.equal(reserve(failed, monitor, t0).fallback.gap, fiveGap);
  failed.meter.windows.pop();
  failed.calls += 1;
  assert.equal(reserve(failed, monitor, t0).fallback.gap, fiveGap);
  assert.equal(!!reserve(failed, monitor, t0 + 6 * five).blocked, false, 'no 30-min cut-off on Claude');
  const outage = { ...weekly, error: true };
  assert.equal(reserve(outage, monitor, t0).fallback.gap, fiveGap);
  assert.equal(reserve(outage, auto, t0).blocked, true, 'enforced 7d at 98% reserve still holds');
  const refused = reserve({ ...outage, denied: 429, nextRead: t0 + hour }, monitor, t0);
  assert.deepEqual([!!refused.blocked, refused.fallback.gap], [false, fiveGap]);

  // Exercise only local control and status in a disposable common Git directory.
  const repo = mkdtempSync(join(tmpdir(), 'p10-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', repo]);
  mkdirSync(join(repo, 'tools'));
  const tool = 'tools/production-pace.mjs';
  const isSwitch = args => control({ tool_name: 'Bash', tool_input: { command: 'node ' + tool + ' claude-weekly ' + args } });
  assert.equal(isSwitch('monitor'), true);
  assert.equal(isSwitch('enforce'), true);
  assert.equal(isSwitch('monitor && echo extra'), false);
  copyFileSync(new URL('../' + tool, import.meta.url), join(repo, tool));
  const dir = join(repo, '.git/production-pace');
  mkdirSync(dir);
  const state = { switch: auto, claude: { ...read(98, Date.now()), waiters: pool.waiters },
    codex: traffic('codex'), gemini: traffic('gemini') };
  for (const [k, v] of Object.entries(state)) writeFileSync(join(dir, k + '.json'), JSON.stringify(v));
  const run = (...args) => execFileSync(process.execPath, [tool, ...args], { cwd: repo, encoding: 'utf8', timeout: 8000 });
  assert.match(run('status'), /HOLD; .*7d reserve/);
  run('claude-weekly', 'monitor');
  const status = run('status');
  assert.match(status, /5h enforced; 7d monitor-only/);
  assert.match(status, /7d: latest 98\.00%.*reset .+/);
  assert.match(status, /monitor-only .*WARNING/);
  assert.match(status, /Next assignment: .*5h average/);
  run('claude-weekly', 'enforce');
  assert.match(run('status'), /HOLD; .*7d reserve/);
  for (const [k, v] of Object.entries(state)) assert.equal(readFileSync(join(dir, k + '.json'), 'utf8'), JSON.stringify(v));
});

// ---------------------------------------------------------------- P12: weekly target date and settings by command
const P12_NOW = sgt('2026-12-22T09:30:00');
const P12_TARGET = sgt('2026-12-24T20:00:00');
const P12_SHORT = P12_NOW + 2 * hour, P12_WEEK = sgt('2026-12-26T08:00:00');
const P12_RAW = (five_, week, weekReset = P12_WEEK) => ({ windows: both(five_, week, P12_SHORT, weekReset) });
const goalOf = (tune = { target: P12_TARGET }, extra = {}) => ({ ...auto, claudeWeekly: 'monitor', ...extra, tune });
// A meter with a measured price in both windows: 4 five-hour and 4 weekly points over 160 starts.
function p12Pool(week = 42, key = 'claude', short = 20) {
  let meter = {};
  for (let i = 0; i <= 4; i++) {
    meter = snapshot(key, P12_RAW(short - 4 + i, week - 4 + i), meter, P12_NOW - (4 - i) * five, 1000 + 40 * i);
  }
  return { id: auto.id, meter, calls: 1160, admittedAt: P12_NOW, modeAt: { included: P12_NOW } };
}
const sevenOf = p => p.rates.find(r => r.label === '7d');

test('P12: a target paces the week to its ceiling at that date, not at the reset', () => {
  const pool = p12Pool();
  const rate = sevenOf(policy(pool.meter, P12_NOW, pool.calls, 0, null, goalOf()));
  assert.equal(rate.cost, 0.025);
  assert.equal(rate.gap, Math.ceil(0.025 * (P12_TARGET - P12_NOW) / (98 - 42)));
});

test('P12: the five-hour limit still applies and the longer delay wins', () => {
  const pool = p12Pool(42, 'claude', 93); // 1 five-hour point left, 2 h to its reset
  const plan = reserve(pool, goalOf(), P12_NOW);
  assert.deepEqual([plan.reason, plan.gap], ['5h average', Math.ceil(0.025 * 2 * hour / 1)]);
});

test('P12: once the ceiling is reached the week only warns, and real exhaustion still blocks', () => {
  const seen = [97, 98, 99, 100].map(week => {
    const pool = p12Pool(week);
    const plan = reserve(pool, goalOf(), P12_NOW);
    return [week, plan.blocked ?? false, plan.reason];
  });
  assert.deepEqual(seen, [[97, false, '7d target'], [98, false, '5h average'], [99, false, '5h average'],
    [100, true, '7d provider exhausted']]);
});

test('P12: after the target date the week only warns, for a provider that otherwise enforces it', () => {
  const pool = p12Pool(96, 'codex');
  const before = reserve(pool, auto, P12_NOW);
  const after = policy(pool.meter, P12_NOW, pool.calls, 0, null, { ...auto, tune: { target: P12_NOW - 1000 } });
  assert.deepEqual([before.reason, after.warnOnly, after.rates.map(r => r.label), after.monitored.label],
    ['7d average', true, ['5h'], '7d']);
});

test('P12: a claimed reset that keeps the provider reset time starts a new window after two readings', () => {
  const first = p12Pool(90).meter;
  const week = m => m.windows.find(w => w.duration === 10080);
  const one = snapshot('claude', P12_RAW(21, 1), first, P12_NOW + five, 1170, 1170, null, true);
  const two = snapshot('claude', P12_RAW(22, 2), one, P12_NOW + 2 * five, 1180, 1180, null, true);
  assert.deepEqual([week(one).highWater, week(two).highWater, week(two).since, week(two).estimate.carried],
    [90, 2, P12_NOW + 2 * five, 'span']);
  const rate = sevenOf(policy(two, two.at, 1180, 0, null, goalOf()));
  assert.equal(rate.gap, Math.ceil(rate.cost * (P12_TARGET - two.at) / (98 - 2)));
});

test('P12: one lagging reading, a small fall, or no target keeps the high-water mark', () => {
  const week = m => m.windows.find(w => w.duration === 10080);
  const step = (used, prev, i, watch) => snapshot('claude', P12_RAW(21, used), prev, P12_NOW + i * five, 1160 + i, 1160 + i, null, watch);
  const lag = step(90, step(10, p12Pool(90).meter, 1, true), 2, true);
  const later = step(10, lag, 3, true); // the earlier low reading no longer counts towards two
  const small = step(82, step(82, p12Pool(90).meter, 1, true), 2, true);
  const unset = step(1, step(1, p12Pool(90).meter, 1, false), 2, false);
  assert.deepEqual([week(later).highWater, week(small).highWater, week(unset).highWater], [90, 90, 90]);
});

test('P12: a new reset time after a claimed reset paces the fresh window to the same target', () => {
  const pool = p12Pool(98);
  pool.meter = snapshot('claude', P12_RAW(21, 0, P12_NOW + 7 * 24 * hour), pool.meter, P12_NOW + five, 1170, 1170, null, true);
  const rate = sevenOf(policy(pool.meter, P12_NOW + five, 1170, 0, null, goalOf()));
  assert.equal(rate.gap, Math.ceil(rate.cost * (P12_TARGET - P12_NOW - five) / 98));
});

test('P12: the shortest delay lengthens a pace, and the longest shortens one', () => {
  const pool = p12Pool();
  const plain = reserve(pool, goalOf(), P12_NOW).gap;
  assert.ok(plain > 60000 && plain < 120000, String(plain));
  assert.equal(reserve(p12Pool(), goalOf({ target: P12_TARGET, 'min-delay': 300 }), P12_NOW).gap, 300000);
  assert.equal(reserve(p12Pool(), goalOf({ target: P12_TARGET, 'max-delay': 30 }), P12_NOW).gap, 30000);
});

test('P12: the longest delay never overrides a reserve, exhaustion, a failed reading or the unconfirmed-start cap', () => {
  const config = { ...auto, tune: { 'max-delay': 1 } };
  const quote = pool => { const q = reserve(pool, config, P12_NOW); return [q.blocked ?? false, q.slot > P12_NOW]; };
  const atReserve = p12Pool(98, 'codex');
  const exhausted = p12Pool(100, 'codex');
  const failed = { ...p12Pool(42, 'codex'), error: true, nextRead: P12_NOW + five };
  assert.deepEqual([atReserve, exhausted, failed].map(quote), [[true, true], [true, true], [true, true]]);
  const unpriced = { id: auto.id, calls: 40, meter: snapshot('codex', P12_RAW(1, 1), {}, P12_NOW, 0) };
  assert.equal(reserve(unpriced, config, P12_NOW).gap, five);
});

test('P12: a longest delay also cuts a longer wait already owed, and a shortest delay allows no banked start', () => {
  const pool = p12Pool();
  pool.admittedAt = P12_NOW - 1000;
  pool.modeAt = { included: P12_NOW - 1000 };
  pool.due = reserve(pool, goalOf(), P12_NOW).due.map(d => ({ ...d, slot: P12_NOW + hour }));
  pool.bridge = false;
  const capped = reserve(pool, goalOf({ target: P12_TARGET, 'max-delay': 30 }), P12_NOW);
  assert.equal(capped.slot, P12_NOW + 29000);
  const idle = tune => {
    const r = p12Pool();
    const gap = reserve(r, goalOf(tune), P12_NOW).gap;
    r.meter.at = P12_NOW + 2 * gap;
    assert.equal(admit(r, goalOf(tune), P12_NOW + 2 * gap, 'one').action, 'start');
    return admit(r, goalOf(tune), P12_NOW + 2 * gap, 'two', P12_NOW + 2 * gap + 2 * five).action;
  };
  assert.deepEqual([idle({ 'max-delay': 60 }), idle({ 'min-delay': 60 })], ['start', 'wait']);
});

test('P12: the reserve settings move each ceiling', () => {
  const pool = p12Pool(90, 'codex');
  const under = tune => { const q = reserve(pool, { ...auto, tune }, P12_NOW); return q.blocked ? q.reason : 'open'; };
  assert.deepEqual([under({ 'reserve-7d': 2 }), under({ 'reserve-7d': 10 }), under({ 'reserve-5h': 50, 'reserve-7d': 0 })],
    ['open', '7d reserve', 'open']);
  const half = policy(pool.meter, P12_NOW, pool.calls, 0, null, { ...auto, tune: { 'reserve-5h': 50 } });
  assert.equal(half.rates.find(r => r.label === '5h').available, 50 - 1 - 20);
});

test('P12: a changed setting drops a wait priced under the old one', () => {
  const pool = p12Pool();
  pool.due = reserve(pool, goalOf({ target: P12_NOW + hour * 200 }), P12_NOW).due.map(d => ({ ...d, slot: P12_NOW + hour }));
  pool.bridge = false;
  assert.equal(reserve(pool, goalOf(), P12_NOW).slot, P12_NOW + reserve(p12Pool(), goalOf(), P12_NOW).gap);
});

test('P12: a fallback reading paces the week when a target does, not only the five hours', () => {
  const pool = p12Pool();
  assert.ok(claim(pool, P12_NOW, 'read'));
  settle('claude', pool, 'read', P12_NOW + 1000, P12_RAW(21, 43), undefined, goalOf());
  assert.deepEqual(pool.reliable.rates.map(r => r.label).sort(), ['5h', '7d']);
  const failed = { ...pool, error: true };
  const fiveGap = pool.reliable.rates.find(r => r.label === '5h').gap;
  assert.ok(reserve(failed, goalOf(), P12_NOW + 2000).fallback.gap > fiveGap);
});

test('P12: settings are refused unless well formed, and the hook lets the command through', () => {
  const good = [['target', '2026-12-24T20:00'], ['target', '2026-12-24T12:00Z'], ['target', 'default'], ['reserve-5h', '0'],
    ['reserve-7d', '50'], ['min-delay', '1'], ['max-delay', '3600'], ['weekly', 'monitor'], ['weekly', 'enforce']];
  const bad = [['target', '24 Dec'], ['target', '2026-02-30T20:00'], ['target', '2026-12-24T24:00'], ['reserve-5h', '51'],
    ['reserve-7d', '-1'], ['reserve-7d', '2.5'], ['min-delay', '0'], ['min-delay', '601'], ['max-delay', 'soon'],
    ['weekly', 'default'], ['delay', '5'], ['toString', '1']];
  assert.deepEqual(good.filter(([k, v]) => setting(k, v) === undefined), []);
  assert.deepEqual(bad.filter(([k, v]) => setting(k, v) !== undefined), []);
  assert.match(setting('target', '2026-12-24T20:00'), /^2026-12-24T20:00[+-]\d\d:\d\d$/);
  assert.equal(setting('target', '2026-12-24T20:00+08:00'), '2026-12-24T20:00+08:00');
  const command = args => control({ tool_name: 'Bash', tool_input: { command: 'node tools/production-pace.mjs ' + args },
    cwd: fileURLToPath(new URL('../', import.meta.url)) });
  assert.deepEqual(['set claude target 2026-12-24T20:00', 'set gemini max-delay 60', 'set codex weekly monitor',
    'set claude target default', 'claude-weekly enforce', 'status', 'on auto', 'off'].filter(a => !command(a)), []);
  assert.deepEqual(['set claude max-delay 60 && echo hidden', 'set other max-delay 60', 'set claude max-delay 0',
    'set claude max-delay', 'set claude max-delay $(date)'].filter(command), []);
});

function p12Repo(t) {
  const repo = mkdtempSync(join(tmpdir(), 'p12-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', repo]);
  installProject({ projectDir: repo, parts: ['pacing'], providers: ['claude'],
    env: { ...process.env, HOME: repo, XDG_STATE_HOME: join(repo, '.state') } });
  const dir = join(repo, '.git/production-pace');
  mkdirSync(dir);
  const run = (...args) => {
    try {
      return { code: 0, out: execFileSync(process.execPath, ['tools/production-pace.mjs', ...args],
        { cwd: repo, encoding: 'utf8', timeout: 8000, stdio: ['ignore', 'pipe', 'pipe'] }) };
    } catch (e) {
      return { code: e.status, out: e.stdout + e.stderr };
    }
  };
  const write = (key, value) => writeFileSync(join(dir, key + '.json'), typeof value === 'string' ? value : JSON.stringify(value));
  const read = key => JSON.parse(readFileSync(join(dir, key + '.json'), 'utf8'));
  return { repo, dir, run, write, read };
}
// A live-dated pool: both windows priced, five hours ample, the week 56 points short of its ceiling.
function p12Live(now = Date.now(), week = 42) {
  const raw = (s, w) => ({ windows: both(s, w, now + 2 * hour, now + 4 * 24 * hour) });
  let meter = {};
  for (let i = 0; i <= 4; i++) meter = snapshot('claude', raw(16 + i, week - 4 + i), meter, now - (4 - i) * five, 1000 + 40 * i);
  return { id: auto.id, meter, calls: 1160, admittedAt: now - 1000, modeAt: { included: now - 1000 }, nextRead: now + five };
}
const p12Date = ms => new Date(ms).toISOString().slice(0, 16) + 'Z';

test('P12: set stores a setting, refuses a bad one unchanged, and leaves the switch alone', t => {
  const { run, write, read, dir } = p12Repo(t);
  write('switch', auto);
  assert.equal(run('set', 'claude', 'target', p12Date(Date.now() + 2 * 24 * hour)).code, 0);
  assert.equal(run('set', 'claude', 'min-delay', '20').code, 0);
  assert.equal(run('set', 'gemini', 'weekly', 'monitor').code, 0);
  const stored = readFileSync(join(dir, 'settings.json'), 'utf8');
  for (const args of [['claude', 'target', '2026-01-01T00:00'], ['claude', 'max-delay', '19'], ['claude', 'reserve-7d', '99'],
    ['nobody', 'max-delay', '60'], ['claude', 'max-delay', '60', 'extra']]) {
    assert.equal(run('set', ...args).code, 2, args.join(' '));
  }
  assert.equal(readFileSync(join(dir, 'settings.json'), 'utf8'), stored);
  assert.equal(run('set', 'claude', 'min-delay', 'default').code, 0);
  assert.deepEqual([Object.keys(read('settings').claude), read('settings').gemini, read('switch')],
    [['target'], { weekly: 'monitor' }, auto]);
  assert.equal(run('set', 'claude', 'weekly', 'monitor').code, 0);
  assert.deepEqual(read('claude-weekly'), { mode: 'monitor' });
  assert.equal(run('claude-weekly', 'enforce').code, 0);
  assert.deepEqual(read('claude-weekly'), { mode: 'enforce' });
});

test('P12: an unreadable settings file means the defaults, is reported, and is kept aside by the next set', t => {
  const { run, write, read, dir } = p12Repo(t);
  write('switch', auto);
  write('claude', p12Live());
  const delay = () => run('status').out.split('\n').find(l => l.startsWith('Delay now:') && !l.includes('no window'));
  const plain = delay();
  write('settings', '{"claude": {"max-delay": 1');
  const broken = run('status');
  assert.match(broken.out, /Settings file unreadable: every provider uses the defaults\./);
  assert.equal(delay(), plain);
  write('settings', { claude: { 'max-delay': 'lots', 'min-delay': 7 } });
  assert.match(run('status').out, /Ignored bad claude setting\(s\): max-delay/);
  write('settings', 'not json');
  assert.equal(run('set', 'claude', 'max-delay', '60').code, 0);
  assert.deepEqual(read('settings'), { claude: { 'max-delay': 60 } });
  assert.equal(readdirSync(dir).filter(f => f.startsWith('settings.json.unreadable-')).length, 1);
});

test('P12: a setting applies from the next start of the same queue', async t => {
  const { repo, run, write, read } = p12Repo(t);
  write('switch', auto);
  write('claude-weekly', { mode: 'monitor' });
  const pool = p12Live();
  write('claude', { ...pool, admittedAt: Date.now() - 2000, modeAt: { included: Date.now() - 2000 } });
  assert.equal(run('set', 'claude', 'min-delay', '600').code, 0);
  assert.match(run('status').out, /Delay now: 600\.000s, set by the shortest-delay setting/);
  assert.equal(run('set', 'claude', 'min-delay', 'default').code, 0);
  assert.equal(run('set', 'claude', 'max-delay', '1').code, 0);
  const command = JSON.parse(readFileSync(join(repo, '.claude/settings.json'), 'utf8')).hooks.PreToolUse[0].hooks[0].command;
  const child = promisify(execFile)('sh', ['-c', command],
    { cwd: repo, env: { ...process.env, CLAUDE_PROJECT_DIR: repo }, timeout: 8000 });
  child.child.stdin.end(JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'true' } }));
  assert.equal((await child).stdout, '');
  assert.deepEqual([read('claude').calls, read('claude').id], [1161, auto.id]);
});

test('P12: status shows every setting, what sets the delay, and projections at the target and the reset', t => {
  const { run, write } = p12Repo(t);
  write('switch', auto);
  write('claude-weekly', { mode: 'monitor' });
  write('claude', p12Live());
  run('set', 'claude', 'target', p12Date(Date.now() + 2 * 24 * hour));
  const { out } = run('status');
  assert.match(out, /Budget control: 5h enforced; 7d paced to its target\n/);
  assert.match(out, /Settings: weekly target .+ · reserve 5h 5, 7d 2 points · shortest delay none, longest none · weekly warn-only \(the target replaces this\)/);
  assert.match(out, /Delay now: \d+\.\d{3}s, set by the 7d target \(5h average \d+\.\d{3}s\)/);
  assert.match(out, /at the target .+ 98\.0% at the planned gap, \d+\.\d% at the observed 0 starts\/h/);
  assert.match(out, /at reset \d+\.\d% at the planned gap/);
  assert.equal(out.match(/Settings: weekly target/g).length, 3);
});

test('P12: a full start log is divided by the time it covers, not by an hour', t => {
  const { run, write } = p12Repo(t);
  write('switch', auto);
  const now = Date.now();
  const starts = (n, over) => Array.from({ length: n }, (_, i) => [now - over + i * over / n, 'w']);
  write('claude', { ...p12Live(now), starts: starts(200, 23 * 60_000) });
  const full = run('status').out;
  assert.match(full, /Observed: the latest 200 starts, over 23 min \(52[012]\/h\), median gap/);
  assert.match(full, /at the observed 52[012] starts\/h/);
  write('claude', { ...p12Live(now), starts: starts(120, 23 * 60_000) });
  const short = run('status').out;
  assert.match(short, /Observed last hour: 120 starts, median gap/);
  assert.match(short, /at the observed 120 starts\/h/);
});


// ---------------------------------------------------------------- P11: Codex uncounted spending never prices starts
function p11LiveCodex(now) {
  const dec18Inc = now - 4 * 24 * hour - 2 * hour;
  const dec18Paid = now - 4 * 24 * hour;
  const fiveReset = now + 2 * hour + 25 * 60000;
  const weekReset = now + 6 * 24 * hour;
  const ticks7d = [16, 23, 31, 35, 42, 47, 53, 62].map((used, i) => ({
    at: now - (8 - i) * hour, calls: 1244, used,
  }));
  const creditTicks = [19165.6, 28500.0, 39000.0, 46755.35, 47299.67, 47309.92316].map((used, i) => ({
    at: now - (30 - i * 5) * hour, calls: 74, used,
  }));
  return {
    id: auto.id,
    lastHook: dec18Paid + 12 * 60000,
    admittedAt: dec18Paid,
    slot: dec18Paid,
    modeAt: { included: dec18Inc, credits: dec18Paid },
    calls: 1318,
    paidCalls: 74,
    bridge: true,
    hookSeconds: 55,
    waiters: [],
    due: [{ label: 'credits', until: monthEndFor(now), v: 2, basis: '32:43241.833000', slot: now + 2 * 24 * hour }],
    defer: { at: dec18Paid + 12 * 60000, slot: dec18Paid + 20 * 60000, reason: 'credits average' },
    meter: {
      key: 'codex', at: now - 60000, calls: 1244, paidCalls: 74, bootstrap: false,
      windows: [
        { duration: 300, used: 100, reset: fiveReset, since: now - 2 * hour, highWater: 100, fullAt: now - 110 * 60000,
          ticks: [{ at: now - 110 * 60000, calls: 1244, used: 100 }],
          samples: [{ at: now - 60000, calls: 1244, used: 100 }],
          estimate: { v: 2, cost: 0, through: 1244, count: 0, spent: 0, priorCount: 0, priorSpent: 0, unbilled: 0, rawRef: 100, drop: null, flats: [], lastAt: now - 60000, carried: 'none' } },
        { duration: 10080, used: 62, reset: weekReset, since: now - 18 * hour, highWater: 62,
          ticks: ticks7d,
          samples: [{ at: now - 60000, calls: 1244, used: 62 }],
          estimate: { v: 2, cost: 0, through: 1244, count: 0, spent: 0, priorCount: 0, priorSpent: 0, unbilled: 0, rawRef: 62, drop: null, flats: [], lastAt: now - 60000, carried: 'none' } },
      ],
      balance: 1965.125885,
      creditBase: { at: dec18Inc - 24 * hour, balance: 49275.049045, end: monthEndFor(now) },
      canBridge: true,
      creditSamples: [{ at: now - 60000, calls: 74, used: 47309.92316 }],
      creditEstimate: { v: 2, cost: 1351.30728125, through: 74, count: 32, spent: 43241.833, priorCount: 0, priorSpent: 0, unbilled: 0, rawRef: 47309.92316, drop: null, flats: [], lastAt: now - 60000 },
      creditTicks,
    },
  };
}

test('P11: poisoned Codex credit state reports hook not counting, drops 1351/start and 24 Dec debt', t => {
  const { dir, run } = p12Repo(t);
  const now = Date.now();
  const pool = p11LiveCodex(now);
  writeFileSync(join(dir, 'switch.json'), JSON.stringify(auto));
  writeFileSync(join(dir, 'codex.json'), JSON.stringify(pool));
  const q = schedule(pool, auto, now);
  assert.equal(q.bridge, true);
  assert.equal(q.ready, true);
  assert.ok(q.slot <= now, 'stale 24 Dec debt must not hold');
  const res = run('status');
  assert.equal(res.code, 0, res.err);
  assert.match(res.out, /Hook is not counting: 5h, 7d, credits moved with no starts counted since .+/);
  assert.match(res.out, /credits: unpriced;/);
  assert.doesNotMatch(res.out, /1351\./);
  assert.doesNotMatch(res.out, /Next assignment: defer; not before/);
  // Pre-probe recovery: admitting a first and second paid start before the next probe never resurrects 1351/start.
  const preProbe = structuredClone(pool);
  assert.equal(admit(preProbe, auto, now, 's75').action, 'start');
  assert.equal(preProbe.paidCalls, 75);
  const second = admit(preProbe, auto, now + 5000, 's76');
  assert.equal(second.action, 'start');
  assert.equal(preProbe.paidCalls, 76);
  // First probe after those two counted starts prices only their 100-credit delta (50/start), not 43,241 + 100.
  assert.ok(claim(preProbe, now + five, 'after-fix'));
  const afterFixRaw = {
    windows: preProbe.meter.windows.map(w => ({ duration: w.duration, used: w.used, reset: w.reset })),
    credits: { hasCredits: true, balance: 1965.125885 - 100 },
  };
  assert.ok(settle('codex', preProbe, 'after-fix', now + five + 1000, afterFixRaw));
  assert.equal(preProbe.meter.creditEstimate.bounded, true);
  assert.ok(Math.abs(preProbe.meter.creditEstimate.cost - 50) < 1e-6, String(preProbe.meter.creditEstimate.cost));
  // Meanwhile, another uncounted drop via settle keeps credits unpriced and marks bounded=true.
  assert.ok(claim(pool, now + five, 'probe'));
  const raw = {
    windows: pool.meter.windows.map(w => ({ duration: w.duration, used: w.used, reset: w.reset })),
    credits: { hasCredits: true, balance: 1500 },
  };
  assert.ok(settle('codex', pool, 'probe', now + five + 1000, raw));
  assert.equal(pool.meter.creditEstimate.bounded, true);
  assert.equal(pool.meter.creditEstimate.cost, 0);
  assert.equal(pool.meter.creditTicks.at(-1).uncounted, true);
});

test('P11: uncounted credit drops never contaminate a clean credit price or span, and recovery resumes cleanly', () => {
  const t = p06At('10:00:00');
  const r5 = t + 8 * hour;
  let m = p06Meter(t, 42000, 300, 30, 50, r5);
  m.creditEstimate.bounded = true;
  m = p06Feed(m, [[t + 10 * 60000, 41850, 303], [t + 20 * 60000, 41700, 306]], r5);
  assert.equal(p06Rate(m, t + 20 * 60000, 306).basis, 'span:300/6');
  // Hook stops counting: two hours later credits drop by 5000 with paidCalls stuck at 306.
  const drop1 = t + 140 * 60000;
  const drop2 = t + 150 * 60000;
  m = p06Feed(m, [[drop1, 39200, 306], [drop2, 36700, 306]], r5);
  assert.equal(m.balance, 36700);
  const afterDrop = p06Rate(m, drop2, 306);
  assert.equal(afterDrop.basis, 'span:300/6');
  assert.equal(afterDrop.cost, 50);
  assert.equal(m.creditEstimate.cost, 50);
  // Real balance exhaustion still blocks.
  const empty = p06Feed(m, [[drop2 + five, 0, 306]], r5);
  assert.equal(policy(empty, drop2 + five, 1243, 306).bridge, false);
  // Hook resumes counting 6 new starts spending 360 credits: span prices at 60/start, ignoring the 5000 drop.
  m = p06Feed(m, [
    [drop2 + 10 * 60000, 36580, 308],
    [drop2 + 20 * 60000, 36460, 310],
    [drop2 + 30 * 60000, 36340, 312],
  ], r5);
  const resumed = p06Rate(m, drop2 + 30 * 60000, 312);
  assert.equal(resumed.basis, 'span:360/6');
  assert.equal(resumed.cost, 60);
});

test('P11: uncounted Codex included usage never inflates start price, still keeps reserves, and reports hook not counting', t => {
  const { dir, run } = p12Repo(t);
  const now = Date.now();
  const baseAt = now - 5 * hour;
  const r5 = now + 2 * hour, r7 = now + 5 * 24 * hour;
  const frame = (u5, u7) => ({ windows: [{ duration: 300, used: u5, reset: r5 }, { duration: 10080, used: u7, reset: r7 }] });
  let m = snapshot('codex', frame(0, 0), {}, baseAt, 0, 0);
  // 40 counted starts over 4 ticks raise 7d from 0% to 10% (0.25/start).
  for (let i = 1; i <= 4; i++) {
    m = snapshot('codex', frame(i * 2, i * 2.5), m, baseAt + i * five, i * 10, 0);
  }
  const countedAt = baseAt + 4 * five;
  const before = policy(m, countedAt, 40, 0, null, auto, { included: countedAt }).rates.find(r => r.label === '7d');
  assert.equal(before.basis, 'span:7.5/30');
  assert.equal(before.cost, 0.25);
  // Hook stops counting: hours later 7d climbs 10 -> 40% and 5h climbs 8 -> 30% with calls stuck at 40.
  m = snapshot('codex', frame(20, 25), m, now - 10 * 60000, 40, 0, null, false, { included: countedAt });
  m = snapshot('codex', frame(30, 40), m, now - 60000, 40, 0, null, false, { included: countedAt });
  const after = policy(m, now, 40, 0, null, auto, { included: countedAt });
  const w7 = after.rates.find(r => r.label === '7d');
  assert.equal(w7.cost, 0.25);
  assert.equal(after.windows.find(w => w.duration === 10080).highWater, 40);
  const pool = { id: auto.id, meter: m, calls: 40, paidCalls: 0, admittedAt: countedAt, modeAt: { included: countedAt }, bridge: false };
  writeFileSync(join(dir, 'switch.json'), JSON.stringify(auto));
  writeFileSync(join(dir, 'codex.json'), JSON.stringify(pool));
  const res = run('status');
  assert.equal(res.code, 0, res.err);
  assert.match(res.out, /Hook is not counting: 5h, 7d moved with no starts counted/);
  // Real 95% 5h reserve still holds even when usage climbed uncounted.
  const atReserve = snapshot('codex', frame(95, 40), m, now, 40, 0, null, false, { included: countedAt });
  assert.equal(policy(atReserve, now, 40, 0, null, auto, { included: countedAt }).rates.find(r => r.label === '5h').hold, true);
});

test('P11: Codex included usage works normally again once the 5h reset is read and clears hook warning on counted start', t => {
  const { dir, run } = p12Repo(t);
  const now = Date.now();
  const pool = p11LiveCodex(now);
  const afterReset = pool.meter.windows[0].reset + 2000;
  // Simulate the 12:36 SGT 5h reset arriving via a normal probe.
  pool.nextRead = afterReset;
  assert.ok(claim(pool, afterReset, 'reset'));
  const fresh = {
    windows: [
      { duration: 300, used: 0, reset: afterReset + 5 * hour },
      { duration: 10080, used: 62, reset: pool.meter.windows[1].reset },
    ],
    credits: { hasCredits: true, balance: 1965.125885 },
  };
  assert.ok(settle('codex', pool, 'reset', afterReset + 1000, fresh));
  const p = policy(pool.meter, afterReset + 2000, 1244, 74, null, auto, { included: pool.modeAt.included, credits: pool.modeAt.credits });
  assert.equal(p.bridge, false);
  assert.equal(pool.meter.creditEstimate.bounded, true);
  assert.equal(pool.meter.creditEstimate.cost, 0);
  // Included start is admitted immediately, paidCalls unchanged, hook warning clears.
  const first = admit(pool, auto, afterReset + 2000, 'inc1');
  assert.equal(first.action, 'start');
  assert.equal(first.bridge, false);
  assert.equal(pool.paidCalls, 74);
  assert.equal(pool.calls, 1319);
  // Shift timestamps relative to Date.now() to verify status output clears warning after counted start.
  const shift = (now - 1000) - (afterReset + 2000);
  const shifted = JSON.parse(JSON.stringify(pool));
  const moveTs = o => {
    if (!o || typeof o !== 'object') return;
    for (const k of Object.keys(o)) {
      if (typeof o[k] === 'number' && o[k] > 1e12 && k !== 'end') o[k] += shift;
      else if (Array.isArray(o[k])) o[k].forEach(item => Array.isArray(item) ? (item[0] += shift) : moveTs(item));
      else moveTs(o[k]);
    }
  };
  moveTs(shifted);
  writeFileSync(join(dir, 'switch.json'), JSON.stringify(auto));
  writeFileSync(join(dir, 'codex.json'), JSON.stringify(shifted));
  const res = run('status');
  assert.equal(res.code, 0, res.err);
  assert.doesNotMatch(res.out, /Hook is not counting/);
  assert.match(res.out, /· included/);
});

test('P11: Claude and Gemini decisions, 5h guard, and real provider limits stay unchanged', () => {
  // Claude: P12 target + 5h reserve guard + 7d exhaustion still behave identically.
  const claudeTarget = reserve(p12Pool(42, 'claude', 20), goalOf(), P12_NOW);
  const claude5hGuard = reserve(p12Pool(42, 'claude', 95), goalOf(), P12_NOW);
  const claude7dMax = reserve(p12Pool(100, 'claude', 20), goalOf(), P12_NOW);
  assert.deepEqual([claudeTarget.blocked ?? false, claudeTarget.reason], [false, '7d target']);
  assert.deepEqual([claude5hGuard.blocked, claude5hGuard.reason], [true, '5h reserve']);
  assert.deepEqual([claude7dMax.blocked, claude7dMax.reason], [true, '7d provider exhausted']);
  // Gemini: P09 lag exclusion and 98% reserve stay unchanged.
  const gNow = sgt('2026-12-21T23:47:00');
  const gPlan = admit(p09Pool('gemini'), auto, gNow, 'g1', gNow + P09_HOOK);
  assert.deepEqual([gPlan.action, p09Basis(gPlan), Math.round(gPlan.gap / 1000)], ['wait', 'span:6.52/31', 765]);
  const gRes = p09Pool('gemini', P09_STARTS.slice(0, -1));
  gRes.calls = 475;
  gRes.meter.windows[0].highWater = 95;
  assert.deepEqual([schedule(gRes, auto, gNow).blocked, schedule(gRes, auto, gNow).reason], [true, '5h reserve']);
});

// ---------------------------------------------------------------- Standalone & cross-platform pacer checks
test('standalone probeClaudeLimits reads .credentials.json on Linux/WSL and falls back to Keychain on macOS', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pace-claude-creds-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const credsFile = join(dir, '.credentials.json');
  writeFileSync(credsFile, JSON.stringify({ claudeAiOauth: { accessToken: 'linux-fixture-cred' } }), { mode: 0o600 });

  let seenAuth = '';
  const fakeFetch = async (_url, init) => {
    seenAuth = init.headers.Authorization;
    return new Response(JSON.stringify({
      five_hour: { utilization: 12, resets_at: '2027-02-01T05:00:00+00:00' },
      seven_day: { utilization: 34, resets_at: '2027-02-06T00:00:00+00:00' },
    }), { status: 200 });
  };
  const limits = await probeClaudeLimits({ credentialsPath: credsFile, fetcher: fakeFetch });
  assert.equal(seenAuth, 'Bearer linux-fixture-cred');
  assert.equal(limits.length, 2);
  assert.equal(limits[0].used_percent, 12);
  assert.equal(limits[0].resets_at, '2027-02-01T05:00:00.000Z');

  // macOS Keychain fallback when no .credentials.json exists
  let macAuth = '';
  const prevCfg = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = join(dir, 'missing-dir');
  try {
    const macLimits = await probeClaudeLimits({
      platform: 'darwin',
      execFileImpl: async (cmd, args) => {
        assert.equal(cmd, 'security');
        assert.ok(args.includes('Claude Code-credentials'));
        return { stdout: JSON.stringify({ claudeAiOauth: { accessToken: 'mac-keychain-cred' } }) };
      },
      fetcher: async (_url, init) => {
        macAuth = init.headers.Authorization;
        return new Response(JSON.stringify({ five_hour: { utilization: 7, resets_at: '2027-02-01T05:00:00Z' } }), { status: 200 });
      },
    });
    assert.equal(macAuth, 'Bearer mac-keychain-cred');
    assert.equal(macLimits[0].used_percent, 7);
  } finally {
    if (prevCfg === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = prevCfg;
  }
});

test('portable O_EXCL lock works without flock (macOS/minimal Linux) and recovers dead-PID stale locks', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pace-lock-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const lockPath = join(dir, 'test.lock');

  const value = await withLock(lockPath, () => 42, { useFlock: false });
  assert.equal(value, 42);

  writeFileSync(lockPath + '.ex', '99999999\n0\n', { mode: 0o600 });
  const recovered = await withLock(lockPath, () => 'ok', { useFlock: false });
  assert.equal(recovered, 'ok');
});

test('resolveStateDir falls back to .night-shift/pace outside a git repository', t => {
  const dir = mkdtempSync(join(tmpdir(), 'pace-nongit-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.equal(resolveStateDir(dir), join(dir, '.night-shift', 'pace'));
});


// ---------------------------------------------------------------- P13: closed-loop pace & per-step batching
test('P13: closed-loop feedback compares 15-20 min meter burn vs needed rate and adjusts wait smoothly', () => {
  const start = sgt('2026-12-22T14:00:00');
  const reset = start + 5 * hour;
  const weekReset = start + 5 * 24 * hour;
  const cfg = { id: auto.id, auto: true, claudeWeekly: 'monitor', tune: { 'reserve-5h': 0 } };
  const raw = u5 => ({ windows: [{ duration: 300, used: u5, reset }, { duration: 10080, used: 40, reset: weekReset }] });
  const rec = { id: auto.id, calls: 100, paidCalls: 0, nextRead: 0, starts: [] };
  const probe = (t, u5) => {
    rec.nextRead = 0;
    assert.ok(claim(rec, t, 'p' + t));
    assert.ok(settle('claude', rec, 'p' + t, t + 100, raw(u5), undefined, cfg));
  };
  probe(start, 0);
  rec.calls = 125; probe(start + 5 * 60_000, 1);
  rec.calls = 150; probe(start + 10 * 60_000, 2);
  rec.calls = 175; probe(start + 15 * 60_000, 3);
  const gap15 = schedule(rec, cfg, start + 15 * 60_000 + 200).gap;
  rec.calls = 200; probe(start + 20 * 60_000, 4);
  const gap20 = schedule(rec, cfg, start + 20 * 60_000 + 200).gap;
  assert.ok(gap20 < gap15, `expected wait to shorten when burning too slowly (${gap20} vs ${gap15})`);

  rec.calls = 225; probe(start + 25 * 60_000, 7);
  rec.calls = 250; probe(start + 30 * 60_000, 10);
  rec.calls = 275; probe(start + 35 * 60_000, 13);
  const gap35 = schedule(rec, cfg, start + 35 * 60_000 + 200).gap;
  assert.ok(gap35 > gap20, `expected wait to lengthen when meter burns too fast (${gap35} vs ${gap20})`);
  const burn = actualBurn(rec.meter.windows[0].samples);
  assert.ok(burn && burn.used >= 9 && burn.dt >= 14.5 * 60_000);
});

test('P13: last 5 points never spend faster than even pace, and behind/ahead includes estimated pending spend', () => {
  const start = sgt('2026-12-22T14:00:00');
  const reset = start + 5 * hour;
  const win = { duration: 300, used: 95, highWater: 95, reset, since: start };
  const now = reset - 9 * 60_000;
  const tr = paceTargetRate(win, now, 95.5, 100, undefined);
  assert.equal(tr.finalGuard, true);
  assert.ok(tr.desiredRate <= tr.evenRate + 1e-12);

  const mid = start + 2 * hour;
  const wMid = {
    duration: 300, used: 38, highWater: 38, reset, since: start,
    ticks: [{ at: mid - 15 * 60_000, calls: 100, used: 35 }, { at: mid - 10 * 60_000, calls: 120, used: 36 },
      { at: mid - 5 * 60_000, calls: 140, used: 37 }, { at: mid, calls: 160, used: 38 }],
    samples: [{ at: mid - 15 * 60_000, calls: 100, used: 35 }, { at: mid, calls: 160, used: 38 }],
    estimate: { v: 2, cost: 0.05, through: 160, count: 60, spent: 3, priorCount: 0, priorSpent: 0, unbilled: 0, rawRef: 38, drop: null, flats: [], lastAt: mid },
    ctrl: { gap: 7000, desiredRate: 20 / hour, actualRate: 20 / hour, extRate: 10 / hour, at: mid },
  };
  const m = { key: 'claude', at: mid, calls: 160, paidCalls: 0, windows: [wMid, { duration: 10080, used: 40, highWater: 40, reset: start + 5 * 24 * hour, since: start - hour, ticks: [], samples: [] }] };
  const cfg = { id: auto.id, auto: true, claudeWeekly: 'monitor', tune: { 'reserve-5h': 0 } };
  const p = policy(m, mid + 3 * 60_000, 180, 0, null, cfg);
  const r5 = p.rates.find(r => r.label === '5h');
  assert.ok(Math.abs(r5.pace.estUsed - 39.5) < 0.05, String(r5.pace.estUsed));
});

test('P13: two agents falling behind hit 0 wait and status prints plain-English warning', t => {
  const { run, write } = p12Repo(t);
  const now = Date.now();
  const start = now - 2 * hour;
  const reset = start + 5 * hour;
  const weekReset = now + 4 * 24 * hour;
  const cfg = { id: auto.id, auto: true, claudeWeekly: 'monitor', tune: { 'reserve-5h': 0 } };
  const raw = u5 => ({ windows: [{ duration: 300, used: u5, reset }, { duration: 10080, used: 40, reset: weekReset }] });
  const rec = { id: auto.id, calls: 100, paidCalls: 0, nextRead: 0, starts: [[now - 60_000, 'a1'], [now - 30_000, 'a2']] };
  const probe = (at, u5) => {
    rec.nextRead = 0;
    assert.ok(claim(rec, at, 'p' + at));
    assert.ok(settle('claude', rec, 'p' + at, at + 100, raw(u5), undefined, cfg));
  };
  probe(now - 40 * 60_000, 12);
  rec.calls = 120; probe(now - 35 * 60_000, 13);
  rec.calls = 140; probe(now - 30 * 60_000, 14);
  rec.calls = 160; probe(now - 25 * 60_000, 14);
  rec.calls = 180; probe(now - 20 * 60_000, 14);
  rec.calls = 200; probe(now - 15 * 60_000, 15);
  rec.calls = 220; probe(now - 10 * 60_000, 15);
  rec.calls = 240; probe(now - 5 * 60_000, 15);
  rec.calls = 260; probe(now - 1000, 15);
  assert.equal(schedule(rec, cfg, now).gap, 0);
  write('switch', auto);
  write('claude-weekly', { mode: 'monitor' });
  write('settings', { claude: { 'reserve-5h': 0 } });
  write('claude', rec);
  const { code, out } = run('status');
  assert.equal(code, 0, out);
  assert.match(out, /Delay now: no wait, still \d+\.\d points behind: needs more agents working/);
});

test('P13: PostToolBatch counts and waits once per group and never blocks; PreToolUse stays limit-only gate', () => {
  const pool = traffic('claude', 10_000);
  pool.calls = 10;
  const t1 = t0 + 20_000;
  const p1 = admitStep(pool, auto, t1, 'pre1', t1 + 60_000, { event: 'PreToolUse', tag: 'sessA', provider: 'claude', toolUseId: 'tu1' });
  const p2 = admitStep(pool, auto, t1 + 50, 'pre2', t1 + 60_000, { event: 'PreToolUse', tag: 'sessA', provider: 'claude', toolUseId: 'tu2' });
  const p3 = admitStep(pool, auto, t1 + 100, 'pre3', t1 + 60_000, { event: 'PreToolUse', tag: 'sessA', provider: 'claude', toolUseId: 'tu3' });
  assert.deepEqual([p1.action, p2.action, p3.action], ['start', 'start', 'start']);
  assert.equal(pool.calls, 11);
  const b1 = admitStep(pool, auto, t1 + 500, 'batch1', t1 + 60_000, {
    event: 'PostToolBatch', tag: 'sessA', provider: 'claude', toolIds: ['tu1', 'tu2', 'tu3'], batchSize: 3,
  });
  assert.equal(b1.action, 'start');
  assert.equal(b1.grouped, true);
  assert.equal(pool.calls, 11);

  const t2 = t1 + 3000;
  const ids = Array.from({ length: 10 }, (_, i) => 'b2_' + i);
  for (const id of ids) {
    const g = admitStep(pool, auto, t2, 'pre_' + id, t2 + 60_000, { event: 'PreToolUse', tag: 'sessA', provider: 'claude', toolUseId: id });
    assert.equal(g.action, 'start');
    assert.equal(g.gate, true);
  }
  assert.equal(pool.calls, 11);
  const b2Wait = admitStep(pool, auto, t2 + 200, 'batch2', t2 + 60_000, {
    event: 'PostToolBatch', tag: 'sessA', provider: 'claude', toolIds: ids, batchSize: 10,
  });
  assert.equal(b2Wait.action, 'wait');
  const b2Go = admitStep(pool, auto, b2Wait.slot, 'batch2', t2 + 60_000, {
    event: 'PostToolBatch', tag: 'sessA', provider: 'claude', toolIds: ids, batchSize: 10,
  });
  assert.equal(b2Go.action, 'start');
  assert.equal(pool.calls, 12);

  pool.meter.windows[0].used = 95;
  pool.meter.windows[0].highWater = 95;
  const blocked = admitStep(pool, auto, b2Wait.slot + 100, 'pre_lim', b2Wait.slot + 60_000, {
    event: 'PreToolUse', tag: 'sessA', provider: 'claude', toolUseId: 'tu_lim',
  });
  assert.equal(blocked.action, 'defer');
  assert.match(response('claude', blocked, 'PreToolUse'), /"permissionDecision":"deny"/);
  assert.equal(response('claude', blocked, 'PostToolBatch'), '');
});

test('P13: Codex and Gemini (and Claude without PostToolBatch) coalesce parallel PreToolUse calls per session into 1 step', () => {
  for (const key of ['codex', 'gemini']) {
    const pool = traffic(key, 10_000);
    pool.calls = 10;
    const t1 = t0 + 20_000;
    for (let i = 0; i < 5; i++) {
      const d = admitStep(pool, auto, t1 + i * 40, 'c' + i, t1 + 60_000, { event: 'PreToolUse', tag: 'S1', provider: key });
      assert.equal(d.action, 'start', key + ' call ' + i);
    }
    assert.equal(pool.calls, 11);
    const other = admitStep(pool, auto, t1 + 200, 'other', t1 + 60_000, { event: 'PreToolUse', tag: 'S2', provider: key });
    assert.equal(other.action, 'wait');
  }
});

test('P13: gate and grouped calls wait when a block clears inside hook budget and defer only when it does not', () => {
  const now = t0 + 5_000;
  const stop = now + 890_000;
  const gatePool = traffic('claude', 10_000);
  gatePool.calls = 10;
  gatePool.batchSessions = { A: t0 };
  gatePool.meter.windows[0].used = 92;
  gatePool.meter.windows[0].highWater = 92;
  gatePool.meter.windows[0].reset = now + 2 * hour;
  gatePool.error = true;
  gatePool.nextRead = now + 35_000;
  const gateWait = admitStep(gatePool, auto, now, 'g1', stop, { event: 'PreToolUse', tag: 'A', provider: 'claude' });
  assert.equal(gateWait.action, 'wait');
  assert.equal(gateWait.blocked, true);
  assert.equal(gateWait.slot, now + 35_000);
  assert.equal(gatePool.calls, 10);
  assert.equal(gatePool.defer, undefined);

  gatePool.nextRead = stop + 60_000;
  const gateTooLong = admitStep(gatePool, auto, now, 'g2', stop, { event: 'PreToolUse', tag: 'A', provider: 'claude' });
  assert.equal(gateTooLong.action, 'defer');
  assert.match(gatePool.defer.reason, /within 5 points/);

  const staleGate = traffic('claude', 10_000);
  staleGate.batchSessions = { A: t0 };
  staleGate.nextRead = now - 1000;
  const gatePast = admitStep(staleGate, auto, t0 + 15 * 60_000, 'g3', t0 + 15 * 60_000 + 890_000, { event: 'PreToolUse', tag: 'A', provider: 'claude' });
  assert.equal(gatePast.action, 'defer');

  delete gatePool.error;
  gatePool.meter.windows[0].used = 95;
  gatePool.meter.windows[0].highWater = 95;
  gatePool.meter.windows[0].reset = now + 60_000;
  const gateShortHold = admitStep(gatePool, auto, now, 'g4a', stop, { event: 'PreToolUse', tag: 'A', provider: 'claude' });
  assert.equal(gateShortHold.action, 'wait');
  gatePool.meter.windows[0].reset = now + 2 * hour;
  const gateLimit = admitStep(gatePool, auto, now, 'g4', stop, { event: 'PreToolUse', tag: 'A', provider: 'claude' });
  assert.equal(gateLimit.action, 'defer');

  const burstPool = traffic('codex', 10_000);
  burstPool.calls = 10;
  burstPool.bursts = { B: { token: 'leader', slot: now, started: true, startedAt: now - 100, size: 1 } };
  burstPool.error = true;
  burstPool.nextRead = now + 35_000;
  const burstWait = admitStep(burstPool, auto, now, 'follower1', stop, { event: 'PreToolUse', tag: 'B', provider: 'codex' });
  assert.equal(burstWait.action, 'wait');
  assert.equal(burstWait.blocked, true);
  assert.equal(burstWait.slot, now + 35_000);
  assert.equal(burstPool.calls, 10);

  burstPool.nextRead = stop + 60_000;
  const burstDefer = admitStep(burstPool, auto, now, 'follower2', stop, { event: 'PreToolUse', tag: 'B', provider: 'codex' });
  assert.equal(burstDefer.action, 'defer');
});

test('P13: PostToolBatch still counts the outgoing step when admit returns defer', () => {
  const now = t0 + 20_000;
  const stop = now + 890_000;

  const atLimit = traffic('claude', 10_000);
  atLimit.calls = 10;
  atLimit.counting = 'step';
  atLimit.batchSessions = { A: t0 };
  atLimit.meter.windows[0].used = 95;
  atLimit.meter.windows[0].highWater = 95;
  atLimit.meter.windows[0].reset = now + 2 * hour;
  const dLimit = admitStep(atLimit, auto, now, 'b_lim', stop, {
    event: 'PostToolBatch', tag: 'A', provider: 'claude', toolIds: ['z1'], batchSize: 2,
  });
  assert.equal(dLimit.action, 'defer');
  assert.equal(response('claude', dLimit, 'PostToolBatch'), '');
  assert.equal(atLimit.calls, 11);
  assert.equal(atLimit.admittedAt, now);
  assert.equal(atLimit.starts.at(-1)[0], now);
  assert.equal(atLimit.defer.reason, '5h reserve');

  const fullQueue = traffic('claude', 10_000);
  fullQueue.calls = 10;
  fullQueue.counting = 'step';
  fullQueue.batchSessions = { A: t0 };
  fullQueue.waiters = Array.from({ length: 16 }, (_, i) => ({ token: 'w' + i, expires: now + 9e5, slot: now + 9e4 }));
  const dQueue = admitStep(fullQueue, auto, now, 'b_q', stop, {
    event: 'PostToolBatch', tag: 'A', provider: 'claude', toolIds: ['z2'], batchSize: 1,
  });
  assert.equal(dQueue.action, 'defer');
  assert.equal(response('claude', dQueue, 'PostToolBatch'), '');
  assert.equal(fullQueue.calls, 11);
  assert.equal(fullQueue.admittedAt, now);
  const d5 = fullQueue.due.find(d => d.label === '5h');
  assert.ok(d5 && d5.slot >= now + dQueue.gap);

  const waitThenDefer = traffic('claude', 10_000);
  waitThenDefer.calls = 10;
  waitThenDefer.counting = 'step';
  waitThenDefer.batchSessions = { A: t0 };
  const dWait = admitStep(waitThenDefer, auto, t0 + 2_000, 'b_w', t0 + 60_000, {
    event: 'PostToolBatch', tag: 'A', provider: 'claude', toolIds: ['z3'], batchSize: 1,
  });
  assert.equal(dWait.action, 'wait');
  assert.equal(waitThenDefer.calls, 10);
  const dStop = admitStep(waitThenDefer, auto, t0 + 2_000, 'b_w', t0 + 2_000, {
    event: 'PostToolBatch', tag: 'A', provider: 'claude', toolIds: ['z3'], batchSize: 1,
  });
  assert.equal(dStop.action, 'defer');
  assert.equal(waitThenDefer.calls, 11);
});

test('P13: migrateToStep scales saved per-call price by 1.5x and relearns true per-step cost from the meter', () => {
  const rec = p12Pool(42, 'claude', 20);
  const old5 = policy(rec.meter, P12_NOW, rec.calls, 0, null, auto).rates.find(r => r.label === '5h').cost;
  assert.equal(old5, 0.025);
  assert.equal(migrateToStep(rec), true);
  assert.equal(migrateToStep(rec), false);
  const migrated5 = policy(rec.meter, P12_NOW, rec.calls, 0, null, auto).rates.find(r => r.label === '5h').cost;
  assert.ok(Math.abs(migrated5 - 0.025 * 1.5) < 1e-9);
  assert.equal(rec.meter.windows[0].ticks.length, 1);
  let m = rec.meter;
  for (let i = 1; i <= 3; i++) {
    m = snapshot('claude', P12_RAW(20 + i, 42), m, P12_NOW + i * five, rec.calls + i * 10);
  }
  const relearned = policy(m, P12_NOW + 3 * five, rec.calls + 30, 0, null, auto).rates.find(r => r.label === '5h');
  assert.ok(Math.abs(relearned.cost - 0.1) < 1e-9);
});

// ---------------------------------------------------------------- P13 outage continuation (Claude & Gemini; Codex strict)
function p13BlindRecord(key, { at, used5 = 30, used7 = 20, reset5 = at + 3 * hour, reset7 = at + 5 * 24 * hour,
  cost5 = 0.05, cost7 = 0.005, extPerHr = 0, cfg = { id: auto.id, auto: true, claudeWeekly: 'monitor', tune: { 'reserve-5h': 0 } } } = {}) {
  const rec = { id: auto.id, calls: 0, paidCalls: 0, nextRead: 0, starts: [], counting: 'step' };
  const raw = (u5, u7) => ({ windows: [{ duration: 300, used: u5, reset: reset5 }, { duration: 10080, used: u7, reset: reset7 }] });
  const seed = (t, calls, u5, u7) => {
    rec.calls = calls;
    rec.nextRead = 0;
    assert.ok(claim(rec, t, 's' + t));
    assert.ok(settle(key, rec, 's' + t, t + 100, raw(u5, u7), undefined, cfg));
  };
  const baseCalls = 100;
  const localPer5m = Math.max(4, Math.round(1.0 / Math.max(0.01, cost5)));
  const localPts5m = localPer5m * cost5;
  const extPts5m = extPerHr / 12;
  const startU5 = Math.max(0, used5 - 3 * (localPts5m + extPts5m));
  const startU7 = Math.max(0, used7 - 3 * localPer5m * cost7);
  for (let i = 0; i < 4; i++) {
    const t = at - (3 - i) * five;
    seed(t, baseCalls + i * localPer5m, startU5 + i * (localPts5m + extPts5m), startU7 + i * localPer5m * cost7);
  }
  rec.admittedAt = at - 5_000;
  rec.modeAt = { included: at - 5_000 };
  rec.nextRead = at + five;
  if (extPerHr > 0) {
    const w5 = rec.meter.windows.find(w => w.duration === 300);
    if (w5) w5.ctrl = { ...(w5.ctrl ?? { gap: 15_000, desiredRate: 20 / hour, at }), extRate: extPerHr / hour };
    const r5 = rec.reliable?.rates?.find(r => r.label === '5h');
    if (r5) {
      r5.cost = cost5;
      r5.extRate = extPerHr / hour;
    }
  }
  return { rec, cfg };
}

test('P13 outage: readings failing for 10 min keep last pace, count outside use in running estimate, and report plain status', async t => {
  const now = Date.now();
  const baseAt = now - 10 * 60_000;
  const cfg = { id: auto.id, auto: true, claudeWeekly: 'monitor', tune: { 'reserve-5h': 0 } };
  const { rec } = p13BlindRecord('claude', { at: baseAt, used5: 40, reset5: baseAt + 3 * hour, cost5: 0.05, extPerHr: 12, cfg });
  assert.ok(claim(rec, baseAt + five, 'fail1'));
  settle('claude', rec, 'fail1', baseAt + five + 100, undefined, new Error('network down'), cfg);

  let cur = baseAt + five + 1000;
  for (let i = 0; i < 20; i++) {
    const d = admit(rec, cfg, cur, 'w' + i, cur + 885_000);
    if (d.action === 'wait') {
      cur = d.slot;
      const go = admit(rec, cfg, cur, 'w' + i, cur + 885_000);
      assert.equal(go.action, 'start');
    } else {
      assert.equal(d.action, 'start');
    }
    cur += 1000;
  }
  const q = schedule(rec, cfg, now);
  assert.equal(!!q.blocked, false);
  assert.ok(q.fallback && Math.abs(q.fallback.estUsed - 43.0) < 0.15, String(q.fallback?.estUsed));

  const { run, write } = p12Repo(t);
  write('switch', auto);
  write('claude-weekly', { mode: 'monitor' });
  write('settings', { claude: { 'reserve-5h': 0 } });
  write('claude', rec);
  const { code, out } = run('status');
  assert.equal(code, 0, out);
  assert.match(out, /Fallback: no reading for 10 min, continuing at the last pace, estimated 43\.0%/);

  const gCfg = { id: auto.id, auto: true, tune: { 'reserve-5h': 5, 'reserve-7d': 2 } };
  const { rec: gRec } = p13BlindRecord('gemini', { at: baseAt, used5: 30, used7: 25, reset5: baseAt + 3 * hour, cost5: 0.2, cost7: 0.02, cfg: gCfg });
  assert.ok(claim(gRec, baseAt + five, 'gfail'));
  settle('gemini', gRec, 'gfail', baseAt + five + 100, undefined, new Error('agy timeout'), gCfg);
  const gq = schedule(gRec, gCfg, now);
  assert.equal(!!gq.blocked, false);
  assert.ok(gq.fallback && gq.fallback.estUsed >= 30);
});

test('P13 outage: readings failing for 90 min keep pacing past 30 min and stop 5 points before the limit', () => {
  const start = sgt('2026-12-22T14:00:00');
  for (const [key, cfg, top] of [
    ['claude', { id: auto.id, auto: true, claudeWeekly: 'monitor', tune: { 'reserve-5h': 0 } }, 100],
    ['gemini', { id: auto.id, auto: true, tune: { 'reserve-5h': 5, 'reserve-7d': 2 } }, 95],
  ]) {
    const { rec } = p13BlindRecord(key, {
      at: start, used5: 58, used7: 15, reset5: start + 2.5 * hour, cost5: 0.1, cost7: 0.01, extPerHr: 12, cfg,
    });
    assert.ok(claim(rec, start + five, 'fail'));
    settle(key, rec, 'fail', start + five + 100, undefined, new Error('outage'), cfg);
    const baseCalls = rec.calls;
    let cur = start + five + 1000;
    const end90 = start + 90 * 60_000;
    const beforeReset = start + 2.5 * hour - 1000;
    let startsAfter30 = 0;
    let stopped = null;
    while (cur < beforeReset) {
      const q = schedule(rec, cfg, cur);
      if (q.blocked) { stopped = { at: cur, q }; break; }
      const slot = Math.max(cur, q.slot);
      if (slot >= beforeReset) break;
      cur = slot;
      const d = admit(rec, cfg, cur, 's' + cur, cur + 885_000);
      if (d.action === 'start') {
        if (cur >= start + 35 * 60_000 && cur <= end90) startsAfter30++;
        cur += 1000;
      } else if (d.action === 'wait' && !d.blocked) {
        cur = Math.max(cur + 1000, d.slot);
      } else {
        stopped = { at: cur, q: d };
        break;
      }
    }
    assert.ok(startsAfter30 > 30, key + ': must keep pacing past 30 min through 90-min outage (' + startsAfter30 + ')');
    assert.ok(stopped, key + ': must stop when running estimate reaches 5 points from limit');
    assert.match(stopped.q.reason, /within 5 points of 5h limit/);
    const realUsed = 58 + (rec.calls - baseCalls) * 0.1 + 12 * ((stopped.at - start) / hour);
    assert.ok(realUsed <= top - 5 + 0.25, key + ': never passes 5-point buffer (' + realUsed + ' vs ' + top + ')');
    assert.ok(realUsed < top, key + ': never passes limit');
  }
});

test('P13 outage: a block resetting mid-outage starts the new block at even pace and tracks >200 steps accurately', () => {
  const start = sgt('2026-12-22T14:00:00');
  const reset5 = start + 10 * 60_000;
  const cfg = { id: auto.id, auto: true, claudeWeekly: 'monitor', tune: { 'reserve-5h': 0 } };
  const { rec } = p13BlindRecord('claude', { at: start, used5: 96, reset5, cost5: 0.2, extPerHr: 0, cfg });
  assert.ok(claim(rec, start + five, 'fail'));
  settle('claude', rec, 'fail', start + five + 100, undefined, new Error('outage'), cfg);

  const before = schedule(rec, cfg, start + five + 200);
  assert.equal(before.blocked, true);
  assert.equal(before.slot, reset5);

  const after = schedule(rec, cfg, reset5 + 1000);
  assert.equal(!!after.blocked, false);
  assert.equal(after.gap, 36_000);
  assert.equal(after.fallback.estUsed, 0);
  assert.deepEqual(after.fallback.resetLabels, ['5h']);

  let cur = reset5 + 1000;
  let newSteps = 0;
  let stopped = null;
  for (let i = 0; i < 600; i++) {
    const d = admit(rec, cfg, cur, 'n' + i, cur + 885_000);
    if (d.action === 'start') {
      newSteps++;
      cur += after.gap;
    } else if (d.action === 'wait' && !d.blocked) {
      cur = d.slot;
    } else {
      stopped = d;
      break;
    }
  }
  assert.equal(newSteps, 475);
  assert.ok(stopped && stopped.blocked);
  assert.match(stopped.reason, /within 5 points of 5h limit/);
});

test('P13 outage: HTTP 429 continues pacing for Claude and Gemini, real limits still hold, and Codex stays strict', async () => {
  const start = sgt('2026-12-22T14:00:00');
  const cfg = { id: auto.id, auto: true, claudeWeekly: 'monitor', tune: { 'reserve-5h': 0 } };
  const err429 = (await p07aClassify(p07aRefused(429, { 'retry-after': '1200' }), start + five)).error;

  const { rec } = p13BlindRecord('claude', { at: start, used5: 35, reset5: start + 3 * hour, cost5: 0.1, cfg });
  rec.batchSessions = { A: start };
  assert.ok(claim(rec, start + five, 'r429'));
  settle('claude', rec, 'r429', start + five + 100, undefined, err429, cfg);
  assert.equal(rec.nextRead, start + five + 1_200_000);
  const tCheck = start + five + 25_000;
  const gate = admitStep(rec, cfg, tCheck, 'g', tCheck + 885_000, { event: 'PreToolUse', tag: 'A', provider: 'claude' });
  assert.equal(gate.action, 'start');
  const batch = admitStep(rec, cfg, tCheck + 100, 'b', tCheck + 885_000, { event: 'PostToolBatch', tag: 'A', provider: 'claude', toolIds: ['t1'] });
  assert.equal(batch.action, 'start');

  const { rec: hit100 } = p13BlindRecord('claude', { at: start, used5: 100, reset5: start + 3 * hour, cost5: 0.1, cfg });
  assert.ok(claim(hit100, start + five, 'r429b'));
  settle('claude', hit100, 'r429b', start + five + 100, undefined, err429, cfg);
  assert.equal(schedule(hit100, cfg, start + five + 1000).blocked, true);

  const { rec: explicitLim } = p13BlindRecord('claude', { at: start, used5: 35, reset5: start + 3 * hour, cost5: 0.1, cfg });
  assert.ok(claim(explicitLim, start + five, 'lim'));
  settle('claude', explicitLim, 'lim', start + five + 100, undefined,
    Object.assign(new Error('limit reached'), { limitReached: true, until: start + 2 * hour }), cfg);
  assert.equal(schedule(explicitLim, cfg, start + five + 1000).blocked, true);

  const codex = traffic('codex', 60_000);
  codex.nextRead = t0;
  assert.ok(claim(codex, t0, 'c429'));
  settle('codex', codex, 'c429', t0 + 100, undefined, err429);
  assert.deepEqual([schedule(codex, auto, t0 + 1000).blocked, schedule(codex, auto, t0 + 1000).fallback], [true, null]);
});

test('P13 outage: starting with nothing saved keeps pacing conservatively on Claude and Gemini without passing the limit, while Codex holds', t => {
  const now = Date.now();
  const start = now - 6 * 60_000;
  for (const [key, cfg, top, expectedCost] of [
    ['claude', { id: auto.id, auto: true, claudeWeekly: 'monitor', tune: { 'reserve-5h': 0 } }, 100, 0.2],
    ['gemini', { id: auto.id, auto: true, tune: { 'reserve-5h': 5, 'reserve-7d': 2 } }, 95, 0.5],
  ]) {
    const rec = {};
    assert.ok(claim(rec, start, 'first-fail'));
    settle(key, rec, 'first-fail', start + 100, undefined, new Error('initial outage'), cfg);
    assert.equal(rec.meter, undefined);
    const first = schedule(rec, cfg, start + 1000);
    assert.equal(!!first.blocked, false);
    assert.equal(first.fallback.cold, true);

    let cur = start + 1000;
    let steps = 0;
    let stopped = null;
    for (let i = 0; i < 600; i++) {
      const d = admit(rec, cfg, cur, 'c' + i, cur + 885_000);
      if (d.action === 'start') {
        steps++;
        cur += first.gap;
      } else if (d.action === 'wait' && !d.blocked) {
        cur = d.slot;
      } else {
        stopped = d;
        break;
      }
    }
    assert.equal(steps, Math.floor((top - 5) / expectedCost));
    assert.ok(stopped && stopped.blocked);
    assert.match(stopped.reason, /within 5 points of 5h limit/);
  }

  const { run, write } = p12Repo(t);
  const fresh = {};
  assert.ok(claim(fresh, now - 6 * 60_000, 'f1'));
  settle('claude', fresh, 'f1', now - 6 * 60_000 + 100, undefined, new Error('down'), auto);
  write('switch', auto);
  write('claude-weekly', { mode: 'monitor' });
  write('claude', fresh);
  const { code, out } = run('status');
  assert.equal(code, 0, out);
  assert.match(out, /Fallback: no reading for 6 min, continuing at the last pace, estimated 0\.0%/);

  const codex = {};
  assert.ok(claim(codex, start, 'cf1'));
  settle('codex', codex, 'cf1', start + 100, undefined, new Error('down'), auto);
  assert.equal(schedule(codex, auto, start + 1000).blocked, true);
});

// ---------------------------------------------------------------- P13: cost separation, gentle slowdown & 60 s cap
test('P13: few-steps stretch with outside use does not raise step cost and separates outside burn rate', () => {
  const start = sgt('2026-12-22T15:20:00');
  const reset = start + 5 * hour;
  const weekReset = start + 5 * 24 * hour;
  const cfg = { id: auto.id, auto: true, claudeWeekly: 'monitor', tune: { 'reserve-5h': 0 } };
  const raw = u5 => ({ windows: [{ duration: 300, used: u5, reset }, { duration: 10080, used: 50, reset: weekReset }] });
  const rec = { id: auto.id, calls: 100, paidCalls: 0, nextRead: 0, starts: [], counting: 'step' };
  const probe = (t, calls, u5) => {
    rec.calls = calls;
    rec.nextRead = 0;
    assert.ok(claim(rec, t, 'p' + t));
    assert.ok(settle('claude', rec, 'p' + t, t + 100, raw(u5), undefined, cfg));
    const e = rec.meter.windows[0].estimate;
    e.perStep = true;
  };
  probe(start, 100, 10);
  probe(start + five, 125, 11.5);
  probe(start + 2 * five, 150, 13);
  probe(start + 3 * five, 175, 14.5);
  probe(start + 4 * five, 200, 16);
  const cleanPrice = policy(rec.meter, start + 4 * five + 200, 200, 0, null, cfg).rates.find(r => r.label === '5h').cost;
  assert.ok(Math.abs(cleanPrice - 0.06) < 0.01, String(cleanPrice));

  for (let i = 1; i <= 5; i++) {
    probe(start + (4 + i) * five, 200 + i * 4, 16 + i * 1.4);
  }
  const after = policy(rec.meter, start + 9 * five + 200, 220, 0, null, cfg).rates.find(r => r.label === '5h');
  assert.ok(after.cost < 0.09, 'few-steps stretch must not inflate cost: ' + after.cost);
  assert.ok(after.ctrl.extRate * hour > 10, 'outside burn must be separated: ' + (after.ctrl.extRate * hour));
  const withPending = policy(rec.meter, start + 9 * five + 200, 233, 0, null, cfg).rates.find(r => r.label === '5h');
  assert.ok(withPending.pending < 1.2, 'pending must stay realistic: ' + withPending.pending);
});

test('P13: gentle slowdown never plans below half of baseRate (left / horizon) until the last 5 points', () => {
  const start = sgt('2026-12-22T14:40:00');
  const reset = start + 5 * hour;
  const w80 = { duration: 300, used: 80, highWater: 80, reset, since: start };
  const trAhead = paceTargetRate(w80, reset - 75 * 60_000, 88, 100, undefined);
  assert.equal(trAhead.finalGuard, false);
  assert.ok(trAhead.desiredRate >= trAhead.baseRate * 0.5 - 1e-12);

  const trFinal = paceTargetRate(w80, reset - 20 * 60_000, 96, 100, undefined);
  assert.equal(trFinal.finalGuard, true);
  assert.ok(trFinal.desiredRate <= trFinal.evenRate + 1e-12);
});

test('P13: default 60 s longest wait caps step gaps before last 5 points, heals stale high lastGap, and respects real limits', () => {
  const start = sgt('2026-12-22T14:40:00');
  const reset = start + 5 * hour;
  const now = reset - 75 * 60_000;
  const cfg = { id: auto.id, auto: true, claudeWeekly: 'monitor', tune: { 'reserve-5h': 0 } };
  const w5 = {
    duration: 300, used: 80, highWater: 80, reset, since: start,
    ticks: [{ at: now - 5 * 60_000, calls: 100, used: 79 }, { at: now, calls: 101, used: 80 }],
    samples: [{ at: now - 15 * 60_000, calls: 90, used: 77 }, { at: now, calls: 101, used: 80 }],
    estimate: { v: 2, cost: 0.5, through: 101, count: 1, spent: 1, priorCount: 12, priorSpent: 5.5, unbilled: 0, rawRef: 80, drop: null, flats: [], lastAt: now, perStep: true },
    ctrl: { gap: 375_000, desiredRate: 1.87e-6, actualRate: 3.33e-6, burnUsed: 3, burnMs: 900_000, extRate: 0, at: now, lastGap: 750_000 },
  };
  const m = { key: 'claude', at: now, calls: 101, paidCalls: 0, windows: [w5, { duration: 10080, used: 54, highWater: 54, reset: start + 4 * 24 * hour, since: start - hour, ticks: [], samples: [] }] };
  const rec = { id: auto.id, meter: m, calls: 114, paidCalls: 0, admittedAt: now - 10_000, modeAt: { included: now - 10_000 }, counting: 'step' };

  const q = schedule(rec, cfg, now + 1000);
  assert.ok(!q.blocked && q.gap <= 60_000, 'default max wait must cap at 60 s (got ' + q.gap + ')');

  const q30 = schedule(rec, { ...cfg, tune: { 'reserve-5h': 0, 'max-delay': 30 } }, now + 1000);
  assert.ok(q30.gap <= 30_000, String(q30.gap));

  w5.used = w5.highWater = 100;
  const qLim = schedule(rec, cfg, now + 1000);
  assert.equal(qLim.blocked, true);
  assert.equal(qLim.slot, reset);
});

test('P13: Claude JSONL token cross-check caps inflated step cost while allowing genuinely heavier steps', () => {
  const wt = weightedClaudeTokens({ input_tokens: 1000, cache_creation_input_tokens: 2000, cache_read_input_tokens: 200_000, output_tokens: 1500 });
  assert.equal(wt, 1000 + 2500 + 20_000 + 7500);
  const win = { ticks: [], samples: [] };
  const capped = separateCost(win, 0.50, { baseTokens: 30_000, baseCost: 0.06, recentTokens: 31_000 });
  assert.ok(capped.cost <= 0.10, 'token cross-check prevents outside inflation: ' + capped.cost);
  const heavier = separateCost(win, 0.20, { baseTokens: 30_000, baseCost: 0.06, recentTokens: 75_000 });
  assert.ok(Math.abs(heavier.cost - 0.20) < 1e-9, 'heavier steps allowed up to token scale: ' + heavier.cost);
});
