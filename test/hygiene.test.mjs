import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { scanPath, scanRepo, scanText } from '../scripts/check-hygiene.mjs';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

test('hygiene check passes cleanly on the night-shift repository and its git history', () => {
  const result = scanRepo(REPO_ROOT);
  assert.equal(result.ok, true, `Hygiene findings:\n${JSON.stringify(result.findings, null, 2)}`);
  assert.ok(result.filesScanned >= 8);
});

test('hygiene detector catches tokens, emails, local home paths, chat IDs, ULIDs, and forbidden files', () => {
  // Construct synthetic test payloads dynamically so the test file itself stays clean.
  const fakeTgToken = ['123456789', 'AAFakeTokenValue1234567890abcdefghijk'].join(':');
  const fakeAnthropic = ['sk', 'ant', 'api03-FakeSecretValue1234567890abcdef'].join('-');
  const fakeHome = ['', 'home', 'alice', 'project'].join('/');
  const fakeWin = ['C:', 'Users', 'bob', 'repo'].join('\\');
  const fakeEmail = ['person', 'gmail.com'].join('@');
  const fakeChat = ['chat_id', '= -1001234567890'].join(' ');
  const fakeUlid = '01' + 'ABCDEFGHJKMNPQRSTVWXYZ01';

  assert.ok(scanText(fakeTgToken, 'f').some(x => x.rule === 'telegram-bot-token'));
  assert.ok(scanText(fakeAnthropic, 'f').some(x => x.rule === 'api-key-or-token'));
  assert.ok(scanText(fakeHome, 'f').some(x => x.rule === 'local-home-path'));
  assert.ok(scanText(fakeWin, 'f').some(x => x.rule === 'local-home-path'));
  assert.ok(scanText(fakeEmail, 'f').some(x => x.rule === 'email-address'));
  assert.ok(scanText(fakeChat, 'f').some(x => x.rule === 'hardcoded-chat-or-user-id'));
  assert.ok(scanText(fakeUlid, 'f').some(x => x.rule === 'hardcoded-member-ulid'));

  // Reserved RFC 2606 placeholder emails stay allowed
  assert.equal(scanText('night-shift@users.noreply.invalid', 'f').length, 0);
  // Claude Code's commit signature is allowed, other addresses at the same domain are not
  assert.equal(scanText('Co-Authored-By: Claude <noreply' + '@anthropic.com>', 'f').length, 0);
  assert.equal(scanText('someone' + '@anthropic.com', 'f').length, 1);

  // Forbidden file types and live state files
  assert.ok(scanPath('messages.db').some(x => x.rule === 'forbidden-file-type'));
  assert.ok(scanPath('debug.log').some(x => x.rule === 'forbidden-file-type'));
  assert.ok(scanPath('.credentials.json').some(x => x.rule === 'forbidden-secret-or-state-file'));
  assert.ok(scanPath('switch.json').some(x => x.rule === 'forbidden-secret-or-state-file'));
});

test('hygiene check catches a secret committed earlier in git history even after deletion from HEAD', t => {
  const dir = mkdtempSync(join(tmpdir(), 'ns-hist-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { stdio: 'ignore' });
  git('init', '-q');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.invalid');

  const secret = ['987654321', 'ZZSecretTokenValue0987654321abcdefghij'].join(':');
  writeFileSync(join(dir, 'leaked.txt'), `token=${secret}\n`);
  git('add', 'leaked.txt');
  git('commit', '-qm', 'add secret');

  // Delete in second commit — history still contains it
  git('rm', '-q', 'leaked.txt');
  git('commit', '-qm', 'remove secret');

  const res = scanRepo(dir);
  assert.equal(res.ok, false);
  assert.ok(res.findings.some(f => f.target.startsWith('git-history-diff') && f.rule === 'telegram-bot-token'));
});
