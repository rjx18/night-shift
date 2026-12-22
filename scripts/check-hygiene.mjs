#!/usr/bin/env node
// Hygiene check: scans tracked/untracked files AND full git history for secrets,
// personal emails, local home paths, chat/user IDs, databases, and logs.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { basename, extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Claude Code signs commits it helped with using this public no-reply address. It belongs to no person.
const ALLOWED_EMAILS = new Set(['noreply@anthropic.com']);
const ALLOWED_EMAIL_DOMAINS = new Set([
  'users.noreply.invalid',
  'example.com',
  'example.org',
  'example.net',
  'example.invalid',
  'localhost.invalid',
]);

const FORBIDDEN_EXTENSIONS = new Set(['.db', '.sqlite', '.sqlite3', '.log', '.jsonl', '.pem', '.key', '.p12']);
const FORBIDDEN_BASENAMES = new Set([
  '.credentials.json', 'credentials.json', '.env', 'bot_token', 'token.txt',
  'switch.json', 'claude.json', 'codex.json', 'gemini.json',
]);

export const CONTENT_RULES = [
  {
    name: 'telegram-bot-token',
    regex: /\b\d{8,12}:[A-Za-z0-9_-]{30,}\b/g,
  },
  {
    name: 'api-key-or-token',
    regex: /\b(?:sk-ant-[A-Za-z0-9_-]{20,}|sk-(?:proj|live|test)-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AIza[0-9A-Za-z_-]{30,}|xox[baprs]-[A-Za-z0-9-]{20,})\b/g,
  },
  {
    name: 'bearer-secret-literal',
    regex: /Authorization['"]?\s*[:=]\s*['"]Bearer\s+[A-Za-z0-9._-]{20,}['"]/g,
  },
  {
    name: 'local-home-path',
    regex: /(?:\/(?:home|Users)\/[A-Za-z0-9._-]+|[A-Za-z]:\\Users\\[A-Za-z0-9._-]+)/g,
  },
  {
    name: 'hardcoded-chat-or-user-id',
    regex: /\b(?:chat_id|user_id|owner_id|allowed_users|telegram_id)\b\s*[:=]\s*[\[\s'"-]*-?\d{7,15}\b/gi,
  },
  {
    name: 'hardcoded-member-ulid',
    regex: /\b01[A-HJ-NP-TV-Z0-9]{24}\b/g,
  },
];

const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@([A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/g;

export function scanPath(filePath) {
  const findings = [];
  const base = basename(filePath).toLowerCase();
  const ext = extname(base);
  if (FORBIDDEN_EXTENSIONS.has(ext)) {
    findings.push({ rule: 'forbidden-file-type', target: filePath, match: ext });
  }
  if (FORBIDDEN_BASENAMES.has(base)) {
    findings.push({ rule: 'forbidden-secret-or-state-file', target: filePath, match: base });
  }
  return findings;
}

export function scanText(text, target, extraPatterns = []) {
  const findings = [];
  if (!text) return findings;
  const lines = String(text).split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const loc = `${target}:${i + 1}`;
    for (const rule of CONTENT_RULES) {
      rule.regex.lastIndex = 0;
      const m = rule.regex.exec(line);
      if (m) findings.push({ rule: rule.name, target: loc, match: m[0].slice(0, 40) });
    }
    EMAIL_RE.lastIndex = 0;
    let em;
    while ((em = EMAIL_RE.exec(line)) !== null) {
      const domain = em[1].toLowerCase();
      if (!ALLOWED_EMAIL_DOMAINS.has(domain) && !ALLOWED_EMAILS.has(em[0].toLowerCase())) {
        findings.push({ rule: 'email-address', target: loc, match: em[0] });
      }
    }
    for (const extra of extraPatterns) {
      extra.regex.lastIndex = 0;
      const m = extra.regex.exec(line);
      if (m) findings.push({ rule: extra.name, target: loc, match: m[0].slice(0, 40) });
    }
  }
  return findings;
}

function gitOut(repoDir, args) {
  return execFileSync('git', args, {
    cwd: repoDir, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
  });
}

export function scanRepo(repoDir, extraPatterns = []) {
  const root = resolve(repoDir);
  const findings = [];

  // 1. Scan all tracked + untracked non-ignored files
  const tracked = gitOut(root, ['ls-files']).split('\n').filter(Boolean);
  const untracked = gitOut(root, ['ls-files', '--others', '--exclude-standard']).split('\n').filter(Boolean);
  const allFiles = [...new Set([...tracked, ...untracked])];

  for (const rel of allFiles) {
    findings.push(...scanPath(rel));
    const abs = resolve(root, rel);
    if (!existsSync(abs)) continue;
    const buf = readFileSync(abs);
    if (buf.includes(0)) continue; // skip binary blobs
    findings.push(...scanText(buf.toString('utf8'), rel, extraPatterns));
  }

  // 2. Scan full git history (metadata + diffs), if any commits exist
  let hasCommits = false;
  try {
    gitOut(root, ['rev-parse', '--verify', 'HEAD']);
    hasCommits = true;
  } catch {
    hasCommits = false;
  }
  if (hasCommits) {
    const historyMeta = gitOut(root, ['log', '--all', '--format=COMMIT %H%nAuthor: %an <%ae>%nCommitter: %cn <%ce>%n%B']);
    findings.push(...scanText(historyMeta, 'git-history-meta', extraPatterns));

    const historyFiles = gitOut(root, ['log', '--all', '--name-only', '--pretty=format:']).split('\n').filter(Boolean);
    for (const f of new Set(historyFiles)) {
      findings.push(...scanPath(`git-history:${f}`));
    }

    const historyDiff = gitOut(root, ['log', '--all', '-p', '--format=COMMIT %H']);
    findings.push(...scanText(historyDiff, 'git-history-diff', extraPatterns));
  }

  return { ok: findings.length === 0, filesScanned: allFiles.length, historyScanned: hasCommits, findings };
}

function loadExtraPatterns(argv) {
  const extras = [];
  const idx = argv.indexOf('--blocklist');
  const raw = idx >= 0 && argv[idx + 1] ? argv[idx + 1] : process.env.NIGHT_SHIFT_BLOCKLIST ?? '';
  for (const word of raw.split(',').map(s => s.trim()).filter(Boolean)) {
    const esc = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    extras.push({ name: 'blocklist-term', regex: new RegExp(esc, 'gi') });
  }
  return extras;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const repoDir = resolve(process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : process.cwd());
  const extras = loadExtraPatterns(process.argv.slice(2));
  const result = scanRepo(repoDir, extras);
  if (result.ok) {
    console.log(`Hygiene OK: scanned ${result.filesScanned} file(s)${result.historyScanned ? ' and full git history' : ' (no commits yet)'}; 0 issues.`);
  } else {
    console.error(`Hygiene FAILED: ${result.findings.length} issue(s) found:`);
    for (const f of result.findings.slice(0, 50)) {
      console.error(`  [${f.rule}] ${f.target} -> ${f.match}`);
    }
    if (result.findings.length > 50) {
      console.error(`  ... and ${result.findings.length - 50} more.`);
    }
    process.exitCode = 1;
  }
}
