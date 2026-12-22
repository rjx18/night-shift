import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { checkProject, formatCheckReport, installProject, manifestPaths, uninstallProject } from '../lib/installer.mjs';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const INSTALL_SH = join(REPO_ROOT, 'install.sh');

function makeEnv(homeDir, extraBin = null) {
  const pathVal = extraBin ? `${extraBin}:${process.env.PATH}` : process.env.PATH;
  return {
    ...process.env,
    HOME: homeDir,
    XDG_STATE_HOME: join(homeDir, '.local', 'state'),
    XDG_CONFIG_HOME: join(homeDir, '.config'),
    PATH: pathVal,
  };
}

test('fresh install in an empty HOME, idempotent second run, and exact clean uninstall via install.sh', async t => {
  const scratch = mkdtempSync(join(tmpdir(), 'ns-fresh-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));

  const emptyHome = join(scratch, 'home');
  const project = join(scratch, 'my-project');
  mkdirSync(emptyHome, { recursive: true });
  mkdirSync(project, { recursive: true });
  execFileSync('git', ['init', '-q', project]);

  const env = makeEnv(emptyHome);

  // 1. Fresh install via ./install.sh --yes
  const out1 = execFileSync(INSTALL_SH, ['--yes'], { cwd: project, env, encoding: 'utf8' });
  assert.match(out1, /Installed Night Shift \(pacing\)/);
  assert.match(out1, /Result: ready\./);

  const installedFiles = [
    join(project, 'tools', 'production-pace.mjs'),
    join(project, '.claude', 'settings.json'),
    join(project, '.codex', 'hooks.json'),
    join(project, '.agents', 'hooks.json'),
  ];
  for (const f of installedFiles) assert.ok(existsSync(f), `expected ${f}`);

  // Installed pacer works standalone (on/status/off) inside the project
  const onOut = execFileSync(process.execPath, ['tools/production-pace.mjs', 'on', 'auto'], { cwd: project, env, encoding: 'utf8' });
  assert.match(onOut, /Pacing ON/);
  const statusOut = execFileSync(process.execPath, ['tools/production-pace.mjs', 'status'], { cwd: project, env, encoding: 'utf8' });
  assert.match(statusOut, /Pacing ON/);
  execFileSync(process.execPath, ['tools/production-pace.mjs', 'off'], { cwd: project, env, encoding: 'utf8' });

  // Record exact bytes & mtimes before second run
  const paths = manifestPaths(project, env);
  const tracked = [...installedFiles, paths.manifest];
  const beforeSnap = new Map(tracked.map(f => [f, { bytes: readFileSync(f), mtimeMs: statSync(f).mtimeMs }]));

  await sleep(30);

  // 2. Second run changes NOTHING
  const out2 = execFileSync(INSTALL_SH, ['--yes'], { cwd: project, env, encoding: 'utf8' });
  assert.match(out2, /Nothing changed/);
  for (const f of tracked) {
    const prev = beforeSnap.get(f);
    assert.deepEqual(readFileSync(f), prev.bytes, `bytes changed on second run: ${f}`);
    assert.equal(statSync(f).mtimeMs, prev.mtimeMs, `mtime changed on second run: ${f}`);
  }

  // 3. Check command runs cleanly
  const checkOut = execFileSync(INSTALL_SH, ['check'], { cwd: project, env, encoding: 'utf8' });
  assert.match(checkOut, /Result: ready\./);
  assert.match(checkOut, /tools\/production-pace\.mjs is installed/);

  // 4. Uninstall removes all created files, empty dirs, and manifest cleanly
  const unOut = execFileSync(INSTALL_SH, ['uninstall'], { cwd: project, env, encoding: 'utf8' });
  assert.match(unOut, /Uninstalled Night Shift/);
  for (const f of installedFiles) assert.ok(!existsSync(f), `should be removed: ${f}`);
  for (const d of ['tools', '.claude', '.codex', '.agents']) {
    assert.ok(!existsSync(join(project, d)), `created empty dir should be pruned: ${d}`);
  }
  assert.ok(!existsSync(paths.manifest), 'manifest should be removed');
});

test('existing hooks in Claude, Codex, and Gemini survive install, second run, and exact byte-for-byte uninstall', async t => {
  const scratch = mkdtempSync(join(tmpdir(), 'ns-merge-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));

  const home = join(scratch, 'home');
  const project = join(scratch, 'existing-project');
  mkdirSync(home, { recursive: true });
  mkdirSync(join(project, '.claude'), { recursive: true });
  mkdirSync(join(project, '.codex'), { recursive: true });
  mkdirSync(join(project, '.agents'), { recursive: true });
  execFileSync('git', ['init', '-q', project]);

  // Deliberately non-standard formatting & custom hooks/keys to verify exact byte-for-byte backup restoration.
  const origClaude = Buffer.from(
    '{\n  "model": "sonnet",\n  "hooks": {\n    "PreToolUse": [\n      { "matcher": "Bash", "hooks": [{ "type": "command", "command": "echo keep-claude-pre" }] }\n    ],\n    "PostToolUse": [\n      { "matcher": "*", "hooks": [{ "type": "command", "command": "echo keep-claude-post" }] }\n    ]\n  }\n}\n',
    'utf8',
  );
  const origCodex = Buffer.from(
    '{\n  "description": "My existing Codex hooks",\n  "hooks": {\n    "PreToolUse": [\n      { "matcher": "*", "hooks": [{ "type": "command", "command": "echo keep-codex-pre", "timeout": 30 }] }\n    ]\n  }\n}\n',
    'utf8',
  );
  const origGemini = Buffer.from(
    '{\n  "custom-lint-guard": {\n    "PreToolUse": [\n      { "matcher": "*", "hooks": [{ "type": "command", "command": "echo keep-gemini-pre" }] }\n    ]\n  }\n}\n',
    'utf8',
  );

  const claudeFile = join(project, '.claude', 'settings.json');
  const codexFile = join(project, '.codex', 'hooks.json');
  const geminiFile = join(project, '.agents', 'hooks.json');
  writeFileSync(claudeFile, origClaude);
  writeFileSync(codexFile, origCodex);
  writeFileSync(geminiFile, origGemini);

  const env = makeEnv(home);

  // Install
  const r1 = installProject({ projectDir: project, parts: ['pacing'], env });
  assert.equal(r1.changed, true);

  // Verify ALL existing hooks & settings survived alongside our hooks (PreToolUse + PostToolBatch)
  const claudeMerged = JSON.parse(readFileSync(claudeFile, 'utf8'));
  assert.equal(claudeMerged.model, 'sonnet');
  assert.equal(claudeMerged.hooks.PreToolUse.length, 2);
  assert.equal(claudeMerged.hooks.PreToolUse[0].hooks[0].command, 'echo keep-claude-pre');
  assert.match(claudeMerged.hooks.PreToolUse[1].hooks[0].command, /production-pace\.mjs.*hook claude 900/);
  assert.equal(claudeMerged.hooks.PostToolBatch.length, 1);
  assert.equal(claudeMerged.hooks.PostToolBatch[0].matcher, undefined, 'PostToolBatch must not have a matcher');
  assert.match(claudeMerged.hooks.PostToolBatch[0].hooks[0].command, /production-pace\.mjs.*hook claude 900/);
  assert.equal(claudeMerged.hooks.PostToolUse[0].hooks[0].command, 'echo keep-claude-post');

  const codexMerged = JSON.parse(readFileSync(codexFile, 'utf8'));
  assert.equal(codexMerged.description, 'My existing Codex hooks');
  assert.equal(codexMerged.hooks.PreToolUse.length, 2);
  assert.equal(codexMerged.hooks.PreToolUse[0].hooks[0].command, 'echo keep-codex-pre');
  assert.match(codexMerged.hooks.PreToolUse[1].hooks[0].command, /production-pace\.mjs.*hook codex 900/);

  const geminiMerged = JSON.parse(readFileSync(geminiFile, 'utf8'));
  assert.equal(geminiMerged['custom-lint-guard'].PreToolUse[0].hooks[0].command, 'echo keep-gemini-pre');
  assert.match(geminiMerged['night-shift-pace'].PreToolUse[0].hooks[0].command, /production-pace\.mjs hook gemini 900/);

  // Second run is a no-op and never overwrites original backups
  const r2 = installProject({ projectDir: project, parts: ['pacing'], env });
  assert.equal(r2.changed, false);

  // Uninstall restores EXACT original bytes
  const un = uninstallProject({ projectDir: project, env });
  assert.equal(un.removed, true);
  assert.deepEqual(readFileSync(claudeFile), origClaude, 'Claude settings must be restored byte-for-byte');
  assert.deepEqual(readFileSync(codexFile), origCodex, 'Codex hooks must be restored byte-for-byte');
  assert.deepEqual(readFileSync(geminiFile), origGemini, 'Gemini hooks must be restored byte-for-byte');
  assert.ok(!existsSync(join(project, 'tools', 'production-pace.mjs')));
});

test('uninstall preserves new hooks added by the user AFTER install', t => {
  const scratch = mkdtempSync(join(tmpdir(), 'ns-postedit-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));

  const home = join(scratch, 'home');
  const project = join(scratch, 'proj');
  mkdirSync(home, { recursive: true });
  mkdirSync(join(project, '.claude'), { recursive: true });
  const claudeFile = join(project, '.claude', 'settings.json');
  writeFileSync(claudeFile, JSON.stringify({
    hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo before' }] }] },
  }, null, 2) + '\n');

  const env = makeEnv(home);
  installProject({ projectDir: project, parts: ['pacing'], providers: ['claude'], env });

  // User adds another hook after install
  const edited = JSON.parse(readFileSync(claudeFile, 'utf8'));
  edited.hooks.PreToolUse.push({ matcher: 'Write', hooks: [{ type: 'command', command: 'echo after' }] });
  writeFileSync(claudeFile, JSON.stringify(edited, null, 2) + '\n');

  const un = uninstallProject({ projectDir: project, env });
  assert.equal(un.removed, true);
  const remaining = JSON.parse(readFileSync(claudeFile, 'utf8'));
  assert.deepEqual(remaining.hooks.PreToolUse.map(h => h.hooks[0].command), ['echo before', 'echo after']);
  assert.equal(remaining.hooks.PostToolBatch, undefined, 'PostToolBatch must be removed on uninstall');
});

test('existing pre-P13 install upgrades cleanly on re-running install.sh, adding PostToolBatch without losing backups', t => {
  const scratch = mkdtempSync(join(tmpdir(), 'ns-upgrade-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));

  const home = join(scratch, 'home');
  const project = join(scratch, 'old-install-proj');
  mkdirSync(home, { recursive: true });
  mkdirSync(join(project, '.claude'), { recursive: true });
  execFileSync('git', ['init', '-q', project]);

  const claudeFile = join(project, '.claude', 'settings.json');
  const origUserClaude = Buffer.from(
    '{\n  "hooks": {\n    "PreToolUse": [{ "matcher": "Bash", "hooks": [{ "type": "command", "command": "echo user-hook" }] }]\n  }\n}\n',
    'utf8',
  );
  writeFileSync(claudeFile, origUserClaude);

  const env = makeEnv(home);
  // First install creates backups and manifest.
  installProject({ projectDir: project, parts: ['pacing'], providers: ['claude'], env });

  // Simulate an older pre-P13 install where .claude/settings.json only had PreToolUse (no PostToolBatch)
  // and tools/production-pace.mjs was an older copy.
  const preP13 = JSON.parse(readFileSync(claudeFile, 'utf8'));
  delete preP13.hooks.PostToolBatch;
  writeFileSync(claudeFile, JSON.stringify(preP13, null, 2) + '\n');
  writeFileSync(join(project, 'tools', 'production-pace.mjs'), '// older pacer\n');

  // Check detects the missing PostToolBatch hook before upgrade
  const beforeCheck = checkProject({ projectDir: project, parts: ['pacing'], providers: ['claude'], env });
  assert.equal(beforeCheck.ok, false);

  // Re-running install.sh upgrades both tools/production-pace.mjs and .claude/settings.json cleanly!
  const upOut = execFileSync(INSTALL_SH, ['--yes', '--providers', 'claude'], { cwd: project, env, encoding: 'utf8' });
  assert.match(upOut, /Result: ready\./);
  const upgraded = JSON.parse(readFileSync(claudeFile, 'utf8'));
  assert.equal(upgraded.hooks.PreToolUse.length, 2);
  assert.equal(upgraded.hooks.PostToolBatch.length, 1);
  assert.equal(upgraded.hooks.PostToolBatch[0].matcher, undefined);
  assert.match(readFileSync(join(project, 'tools', 'production-pace.mjs'), 'utf8'), /admitStep/);

  // Uninstall still restores the original pre-install user settings byte-for-byte!
  const un = uninstallProject({ projectDir: project, env });
  assert.equal(un.removed, true);
  assert.deepEqual(readFileSync(claudeFile), origUserClaude);
});

test('check command reports plain-English status across WSL (no systemd), macOS, missing Codor, and non-git projects', t => {
  const scratch = mkdtempSync(join(tmpdir(), 'ns-check-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));

  const home = join(scratch, 'home');
  const project = join(scratch, 'nongit-project');
  const emptyBin = join(scratch, 'bin');
  mkdirSync(home, { recursive: true });
  mkdirSync(project, { recursive: true });
  mkdirSync(emptyBin, { recursive: true });

  // Install into non-git project with empty PATH (no codor, no git)
  const envNoCodor = { ...makeEnv(home), PATH: emptyBin };
  installProject({ projectDir: project, parts: ['pacing'], providers: ['claude', 'codex'], env: envNoCodor });

  // 1. WSL with systemd OFF + standalone pacing: passes and explains systemd & Codor plainly
  const wslReport = checkProject({
    projectDir: project,
    parts: ['pacing'],
    providers: ['claude', 'codex'],
    env: envNoCodor,
    platform: 'linux',
    procVersion: 'Linux version 5.15.153.1-microsoft-standard-WSL2',
    systemdActive: false,
  });
  assert.equal(wslReport.ok, true);
  const wslText = formatCheckReport(wslReport);
  assert.match(wslText, /WSL \(systemd off\)/);
  assert.match(wslText, /not needed for standalone pacing/i);
  assert.match(wslText, /not a git repository|git not found/i);

  // 2. macOS standalone pacing: passes with portable lockfile note
  const macReport = checkProject({
    projectDir: project,
    parts: ['pacing'],
    providers: ['claude'],
    env: envNoCodor,
    platform: 'darwin',
    systemdActive: false,
  });
  assert.equal(macReport.ok, true);
  assert.match(formatCheckReport(macReport), /macOS-compatible, no flock required/);

  // 3. Part requiring Codor (e.g. telegram) when Codor is missing: fails plainly
  const codorMissing = checkProject({
    projectDir: project,
    parts: ['pacing', 'telegram'],
    providers: ['claude'],
    env: envNoCodor,
    platform: 'linux',
    systemdActive: true,
  });
  assert.equal(codorMissing.ok, false);
  assert.match(formatCheckReport(codorMissing), /\[MISSING\] Codor: codor is missing from PATH/);

  // Clean uninstall on non-git project
  const un = uninstallProject({ projectDir: project, env: envNoCodor });
  assert.equal(un.removed, true);
  assert.equal(readdirSync(project).length, 0);
});

test('refuses passing a Telegram bot token as a CLI flag', t => {
  const scratch = mkdtempSync(join(tmpdir(), 'ns-notok-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  let failed = false;
  try {
    execFileSync(INSTALL_SH, ['--yes', '--token', '123456789:neverpass'], {
      cwd: scratch, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (e) {
    failed = true;
    assert.equal(e.status, 2);
    assert.match(e.stderr, /never pass a bot token/i);
  }
  assert.equal(failed, true);
});

test('full multi-part install (pacing, telegram, director, prompts) in empty HOME with systemd off, safe re-run, check, and exact uninstall', async t => {
  const scratch = mkdtempSync(join(tmpdir(), 'ns-allparts-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));

  const emptyHome = join(scratch, 'home');
  const fakeBin = join(scratch, 'bin');
  const project = join(scratch, 'demo-proj');
  mkdirSync(emptyHome, { recursive: true });
  mkdirSync(fakeBin, { recursive: true });
  mkdirSync(project, { recursive: true });
  execFileSync('git', ['init', '-q', project]);

  // Pre-existing Claude hook and git exclude file to verify exact restoration
  mkdirSync(join(project, '.claude'), { recursive: true });
  const claudePath = join(project, '.claude', 'settings.json');
  const origClaude = Buffer.from('{\n  "hooks": { "PreToolUse": [{ "matcher": "Bash", "hooks": [{ "type": "command", "command": "echo mine" }] }] }\n}\n');
  writeFileSync(claudePath, origClaude);
  const excludePath = join(project, '.git', 'info', 'exclude');
  const origExclude = readFileSync(excludePath);

  // Fake codor binary so delegated parts succeed without real Codor
  writeFileSync(join(fakeBin, 'codor'), '#!/usr/bin/env bash\nexit 0\n', { mode: 0o755 });

  const env = { ...makeEnv(emptyHome, fakeBin), NIGHT_SHIFT_NO_SYSTEMD: '1' };
  t.after(() => { try { uninstallProject({ projectDir: project, env }); } catch {} });
  const flags = [
    '--yes',
    '--parts', 'pacing,telegram,director,prompts',
    '--project-name', 'demo',
    '--channel', 'demo-room',
    '--director', 'lead',
    '--owner', 'operator',
  ];

  // 1. Fresh install of all 4 parts
  const out1 = execFileSync(INSTALL_SH, flags, { cwd: project, env, encoding: 'utf8' });
  assert.match(out1, /Only one computer may listen to a Telegram bot at a time/);
  assert.match(out1, /Installed Night Shift \(pacing, telegram, director, prompts\)/);

  // Verify shared config contract and git-ignored .night-shift/
  const cfgPath = join(project, '.night-shift', 'config.json');
  assert.ok(existsSync(cfgPath));
  const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
  assert.deepEqual(cfg, {
    project: 'demo',
    channel: 'demo-room',
    director: 'lead',
    owner: 'operator',
    parts: ['pacing', 'telegram', 'director', 'prompts'],
  });
  const gitStatus = execFileSync('git', ['status', '--short'], { cwd: project, encoding: 'utf8' });
  assert.doesNotMatch(gitStatus, /\.night-shift/);

  // Verify delegated artifacts created (WSL no-systemd start script, prompts, watch, gpu-turn, telegram wrapper)
  assert.ok(existsSync(join(project, '.night-shift', 'telegram')));
  assert.ok(existsSync(join(project, '.night-shift', 'watch')));
  assert.ok(existsSync(join(project, '.night-shift', 'gpu-turn')));
  assert.ok(existsSync(join(project, '.night-shift', 'start.sh')));
  assert.ok(existsSync(join(project, '.night-shift', 'prompts', 'director.md')));
  assert.ok(existsSync(join(project, '.night-shift', 'prompts', 'worker.md')));

  // Verify pacer control exemption reads channel automatically from .night-shift/config.json
  const { control } = await import(join(project, 'tools', 'production-pace.mjs'));
  assert.equal(control({ tool_name: 'Bash', tool_input: { command: "codor post --channel demo-room 'hi'" }, cwd: project }), true);
  assert.equal(control({ tool_name: 'Bash', tool_input: { command: "codor post --channel wrong-room 'hi'" }, cwd: project }), false);

  // 2. Second run is safe and preserves pacing files & original backups untouched
  const beforePaceMtime = statSync(join(project, 'tools', 'production-pace.mjs')).mtimeMs;
  const beforeClaudeMtime = statSync(claudePath).mtimeMs;
  await sleep(30);
  execFileSync(INSTALL_SH, flags, { cwd: project, env, encoding: 'utf8' });
  assert.equal(statSync(join(project, 'tools', 'production-pace.mjs')).mtimeMs, beforePaceMtime);
  assert.equal(statSync(claudePath).mtimeMs, beforeClaudeMtime);

  // 3. Check command runs all parts (telegram check notes missing token/chat/start.sh plainly)
  const checkRes = checkProject({ projectDir: project, env, platform: 'linux', systemdActive: false });
  const checkText = formatCheckReport(checkRes);
  assert.match(checkText, /\[OK\]\s+prompts part:.*director rules are in place/);
  assert.match(checkText, /telegram part:.*No bot token yet/);
  assert.match(checkText, /\[OK\]\s+director part:.*start script/);

  // 4. Uninstall cleanly removes all 4 parts and restores pre-existing files byte-for-byte
  const unOut = execFileSync(INSTALL_SH, ['uninstall'], { cwd: project, env, encoding: 'utf8' });
  assert.match(unOut, /Uninstalled Night Shift/);
  assert.deepEqual(readFileSync(claudePath), origClaude);
  assert.deepEqual(readFileSync(excludePath), origExclude);
  assert.ok(!existsSync(join(project, 'tools', 'production-pace.mjs')));
  assert.ok(!existsSync(join(project, '.night-shift')));
  assert.ok(!existsSync(join(emptyHome, '.local', 'share', 'night-shift', 'demo')));
});
