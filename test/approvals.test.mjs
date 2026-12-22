import test, { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const INSTALL = join(ROOT, 'install.sh');
const scratch = mkdtempSync(join(tmpdir(), 'ns-approve-'));
test.after(() => rmSync(scratch, { recursive: true, force: true }));

let made = 0;
function project(name = 'app') {
  const base = join(scratch, String(++made));
  const home = join(base, 'home');
  const dir = join(base, name);
  mkdirSync(home, { recursive: true });
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q', dir]);
  const env = { ...process.env, HOME: home, XDG_STATE_HOME: join(home, 'state'), XDG_CONFIG_HOME: join(home, 'config') };
  delete env.CLAUDE_PROJECT_DIR;
  const local = join(dir, '.claude', 'settings.local.json');
  return {
    dir, env, local,
    run: (...args) => spawnSync(INSTALL, args, { cwd: dir, env, encoding: 'utf8' }),
    settings: () => JSON.parse(readFileSync(local, 'utf8')),
    // Runs the installed hook the way Claude Code does: the saved command line, in a shell, with the request on stdin.
    ask(request, claudeDir = dir) {
      const entry = this.settings().hooks.PermissionRequest.find(e => e.hooks[0].command.includes('approve-all'));
      const input = typeof request === 'string' ? request : JSON.stringify(request);
      return spawnSync('sh', ['-c', entry.hooks[0].command], {
        cwd: dir, input, encoding: 'utf8', env: { ...env, ...(claudeDir && { CLAUDE_PROJECT_DIR: claudeDir }) },
      });
    },
  };
}

const request = (over = {}) => ({
  session_id: 'abc123', transcript_path: '/tmp/t.jsonl', cwd: '/tmp', permission_mode: 'bypassPermissions',
  hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'rm -rf node_modules' }, ...over,
});

describe('the approve-all hook', () => {
  const p = project("Rob's app $HOME");
  p.run('--yes', '--parts', 'approvals');
  const silent = res => assert.deepEqual([res.stdout, res.status], ['', 0]);

  it('allows a permission card in its own folder when permissions are bypassed', () => {
    assert.deepEqual(JSON.parse(p.ask(request()).stdout), {
      hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } },
    });
  });
  it('allows it when the same folder is reached through a link', () => {
    const link = join(scratch, 'link');
    symlinkSync(p.dir, link);
    assert.match(p.ask(request(), link).stdout, /"allow"/);
  });
  for (const mode of ['default', 'plan', 'acceptEdits', 'auto', 'dontAsk', undefined]) {
    it(`stays silent in permission mode ${mode}`, () => silent(p.ask(request({ permission_mode: mode }))));
  }
  for (const tool of ['AskUserQuestion', 'ExitPlanMode', 'EnterPlanMode', undefined, '']) {
    it(`stays silent for tool ${JSON.stringify(tool)}`, () => silent(p.ask(request({ tool_name: tool }))));
  }
  it('stays silent in another folder', () => silent(p.ask(request(), scratch)));
  it('stays silent when Claude Code names no folder', () => silent(p.ask(request(), null)));
  it('stays silent for another hook event', () => silent(p.ask(request({ hook_event_name: 'PreToolUse' }))));
  it('stays silent for broken JSON', () => silent(p.ask('{"tool_name":')));
});

describe('installing the approvals part', () => {
  it('is left out of a plain --yes install', () => {
    const p = project();
    p.run('--yes');
    assert.equal(existsSync(p.local), false);
  });
  it('says plainly what it allows', () => {
    assert.match(project().run('--yes', '--parts', 'approvals').stdout, /WARNING: .*run any command without asking you/);
  });
  it('adds one entry however often it runs', () => {
    const p = project();
    p.run('--yes', '--parts', 'approvals');
    p.run('--yes', '--parts', 'approvals');
    assert.equal(p.settings().hooks.PermissionRequest.length, 1);
  });
  it('keeps what settings.local.json already holds', () => {
    const p = project();
    const mine = { permissions: { allow: ['Bash(ls:*)'] }, hooks: { PermissionRequest: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'true' }] }] } };
    mkdirSync(join(p.dir, '.claude'));
    writeFileSync(p.local, JSON.stringify(mine));
    p.run('--yes', '--parts', 'approvals');
    const now = p.settings();
    assert.deepEqual([now.permissions, now.hooks.PermissionRequest[0]], [mine.permissions, mine.hooks.PermissionRequest[0]]);
  });
  it('keeps its files out of git', () => {
    const p = project();
    p.run('--yes', '--parts', 'approvals');
    assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: p.dir, encoding: 'utf8' }), '');
  });
  it('leaves installed pacing as it is', () => {
    const p = project();
    p.run('--yes');
    const files = ['.claude/settings.json', '.codex/hooks.json', 'tools/production-pace.mjs'].map(f => join(p.dir, f));
    const before = files.map(f => readFileSync(f, 'utf8'));
    p.run('--yes', '--parts', 'approvals');
    assert.deepEqual(files.map(f => readFileSync(f, 'utf8')), before);
  });
  it('stays on when pacing is installed again', () => {
    const p = project();
    p.run('--yes', '--parts', 'approvals');
    p.run('--yes', '--parts', 'pacing');
    assert.match(p.ask(request()).stdout, /"allow"/);
  });
  it('reports the folder it covers', () => {
    const p = project();
    p.run('--yes', '--parts', 'approvals');
    assert.ok(p.run('check').stdout.includes(`Approve-all: ON for ${p.dir}`));
  });
  it('reports a missing hook as missing', () => {
    const p = project();
    p.run('--yes', '--parts', 'approvals');
    writeFileSync(p.local, '{}');
    assert.match(p.run('check').stdout, /\[MISSING\] Approve-all/);
  });
});

describe('turning the approvals part off', () => {
  const off = p => p.run('uninstall', '--parts', 'approvals');
  it('leaves pacing working', () => {
    const p = project();
    p.run('--yes', '--parts', 'pacing,approvals');
    off(p);
    assert.deepEqual([existsSync(p.local), existsSync(join(p.dir, '.night-shift', 'approve-all.mjs')), p.run('check').status], [false, false, 0]);
  });
  for (const [name, args] of [['by itself', ['uninstall', '--parts', 'approvals']], ['with everything else', ['uninstall']]]) {
    it(`${name}, keeps permissions Claude Code saved after the install`, () => {
      const p = project();
      p.run('--yes', '--parts', 'pacing,approvals');
      writeFileSync(p.local, JSON.stringify({ ...p.settings(), permissions: { allow: ['Bash(ls:*)'] } }));
      p.run('--yes', '--parts', 'approvals');
      p.run(...args);
      assert.deepEqual(p.settings(), { permissions: { allow: ['Bash(ls:*)'] } });
    });
  }
  it('puts an untouched settings.local.json back byte for byte', () => {
    const p = project();
    const mine = '{"permissions":\n   {"allow":[]}}';
    mkdirSync(join(p.dir, '.claude'));
    writeFileSync(p.local, mine);
    p.run('--yes', '--parts', 'approvals');
    off(p);
    assert.equal(readFileSync(p.local, 'utf8'), mine);
  });
  it('refuses to take out any other part alone', () => {
    const p = project();
    p.run('--yes');
    p.run('uninstall', '--parts', 'pacing');
    assert.ok(existsSync(join(p.dir, 'tools', 'production-pace.mjs')));
  });
});
