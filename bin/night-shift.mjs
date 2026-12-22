#!/usr/bin/env node
// Night Shift CLI: install, uninstall, check, and everyday pacing shortcuts.
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import {
  ALL_PROVIDERS, checkProject, formatCheckReport, installProject, PART_ORDER,
  partAvailable, PARTS, slugifyProject, TELEGRAM_SINGLE_BOT_WARNING, uninstallProject,
} from '../lib/installer.mjs';
import { detectPlatform } from '../lib/platform.mjs';

function parseArgs(argv) {
  const opts = { flags: {}, positionals: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') {
      opts.positionals.push(...argv.slice(i + 1));
      break;
    }
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq >= 0) {
        opts.flags[a.slice(2, eq)] = a.slice(eq + 1);
      } else if (['yes', 'enable', 'no-enable', 'help'].includes(a.slice(2))) {
        opts.flags[a.slice(2)] = true;
      } else if (i + 1 < argv.length) {
        opts.flags[a.slice(2)] = argv[++i];
      } else {
        opts.flags[a.slice(2)] = true;
      }
    } else {
      opts.positionals.push(a);
    }
  }
  return opts;
}

function usage() {
  console.log(`Night Shift — multi-provider quota pacing and overnight agent tooling

Usage:
  night-shift install [options]     Install Night Shift into the current project (or --project DIR)
  night-shift uninstall [options]   Uninstall everything, restore backed-up files, and clean up
                                    (--parts approvals turns off only the approve-all hook)
  night-shift check [options]       Check what works and what is missing in plain words
  night-shift pace [args...]        Run the project's pacing command (status, on auto, off, set ...)

Install options:
  --project DIR            Target project folder (default: current directory)
  --parts LIST             Comma-separated: pacing,telegram,director,prompts,approvals (default: pacing)
  --providers LIST         Comma-separated: claude,codex,gemini (default: all three)
  --project-name NAME      Short project slug for shared settings (default: folder name)
  --channel NAME           Codor channel name (also exempts status posts from pacing)
  --director NAME          Director handle in Codor (default: director)
  --owner NAME             Your own handle in Codor (default: owner)
  --reserve-5h N           Initial 5-hour reserve in percentage points (0-50, default 5)
  --reserve-7d N           Initial 7-day reserve in percentage points (0-50, default 2)
  --enable / --no-enable   Turn pacing on right after install
  --yes                    Non-interactive: accept defaults for unasked options

Note: Bot tokens are never passed as flags or environment variables. When telegram is installed,
type the token at the hidden prompt in your own terminal (telegram/set-token.sh).`);
}

async function promptInstall(flags) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const ask = async (question, fallback) => {
    const ans = (await rl.question(`${question}${fallback !== '' ? ` [${fallback}]` : ''}: `)).trim();
    return ans === '' ? fallback : ans;
  };
  try {
    const host = detectPlatform();
    console.log(`Night Shift installer (${host.label})\n`);
    const projectDir = resolve(flags.project ?? await ask('Project folder', process.cwd()));

    const availableParts = PART_ORDER.filter(id => partAvailable(id));
    console.log('Parts:');
    for (const id of PART_ORDER) {
      const part = PARTS[id];
      const status = partAvailable(id) ? 'available' : 'unavailable';
      const codor = part.needsCodor ? ', needs Codor' : ', standalone';
      console.log(`  - ${id}: ${part.title} (${status}${codor})`);
    }
    const partsRaw = flags.parts ?? await ask(`Parts to install (${availableParts.join(',')})`, 'pacing');
    const parts = partsRaw.split(',').map(s => s.trim()).filter(Boolean);

    let providers = ALL_PROVIDERS;
    let reserve5h;
    let reserve7d;
    let enable = false;
    if (parts.includes('pacing')) {
      const provRaw = flags.providers ?? await ask('Providers to wire hooks for (claude,codex,gemini)', ALL_PROVIDERS.join(','));
      providers = provRaw.split(',').map(s => s.trim()).filter(Boolean);
      const r5Raw = flags['reserve-5h'] ?? await ask('5-hour reserve in points (5 for one computer, 10 recommended for two computers)', '5');
      const r7Raw = flags['reserve-7d'] ?? await ask('7-day reserve in points', '2');
      const enableRaw = flags.enable ? 'y' : flags['no-enable'] ? 'n' : await ask('Turn pacing ON now? (y/n)', 'y');
      reserve5h = r5Raw === '5' ? undefined : Number(r5Raw);
      reserve7d = r7Raw === '2' ? undefined : Number(r7Raw);
      enable = /^y(es)?$/i.test(enableRaw);
    }

    const needsConfig = parts.some(p => PARTS[p]?.needsConfig);
    let projectName = flags['project-name'] ?? '';
    let channel = flags.channel ?? '';
    let director = flags.director ?? '';
    let owner = flags.owner ?? '';

    if (parts.includes('telegram')) {
      console.log(`\nWarning: ${TELEGRAM_SINGLE_BOT_WARNING}\n`);
    }

    if (needsConfig) {
      const guess = slugifyProject(projectDir);
      projectName = projectName || await ask('Short project name', guess);
      channel = channel || await ask('Codor channel name', projectName);
      director = director || await ask('Director handle in that channel', 'director');
      owner = owner || await ask('Your handle in that channel', 'owner');
    } else if (!channel) {
      channel = await ask('Optional Codor channel to exempt from pacing (leave blank if standalone)', '');
    }

    return { projectDir, parts, providers, projectName, channel, director, owner, reserve5h, reserve7d, enable, interactive: true };
  } finally {
    rl.close();
  }
}

async function main() {
  const { flags, positionals } = parseArgs(process.argv.slice(2));
  const cmd = positionals[0] ?? 'help';
  if (flags.help || cmd === 'help') {
    usage();
    return;
  }

  // Refuse any attempt to pass a secret token via CLI flags.
  if (flags.token !== undefined || flags['bot-token'] !== undefined) {
    console.error('Refused: never pass a bot token as a command-line argument. Run telegram/set-token.sh interactively in your terminal.');
    process.exitCode = 2;
    return;
  }

  if (cmd === 'install') {
    const interactive = process.stdin.isTTY && !flags.yes;
    const config = interactive ? await promptInstall(flags) : {
      projectDir: resolve(flags.project ?? process.cwd()),
      parts: flags.parts ? flags.parts.split(',').map(s => s.trim()).filter(Boolean) : ['pacing'],
      providers: flags.providers ? flags.providers.split(',').map(s => s.trim()).filter(Boolean) : ALL_PROVIDERS,
      projectName: flags['project-name'] ?? '',
      channel: flags.channel ?? '',
      director: flags.director ?? '',
      owner: flags.owner ?? '',
      reserve5h: flags['reserve-5h'] !== undefined ? Number(flags['reserve-5h']) : undefined,
      reserve7d: flags['reserve-7d'] !== undefined ? Number(flags['reserve-7d']) : undefined,
      enable: Boolean(flags.enable),
      interactive: false,
    };

    const result = installProject(config);
    for (const w of result.warnings) console.log(`WARNING: ${w}`);
    if (!result.changed && result.partResults.length === 0) {
      console.log(`Already up to date in ${result.projectDir}. Nothing changed.`);
    } else {
      console.log(`Installed Night Shift (${result.parts.join(', ')}) in ${result.projectDir}:`);
      for (const a of result.actions) {
        console.log(`  ${a.status.padEnd(10)} ${a.path}`);
      }
      for (const pr of result.partResults) {
        if (pr.output) {
          console.log(`\n[${pr.part}]`);
          console.log(pr.output);
        }
      }
    }
    const report = checkProject({ projectDir: result.projectDir, parts: result.parts, providers: result.providers });
    console.log('\n' + formatCheckReport(report));
    if (result.providers.includes('codex')) {
      console.log('\nNote for Codex: open your project in Codex and run /hooks once to review and trust .codex/hooks.json.');
    }
    return;
  }

  if (cmd === 'uninstall') {
    const projectDir = resolve(flags.project ?? process.cwd());
    const parts = typeof flags.parts === 'string' ? flags.parts.split(',').map(s => s.trim()).filter(Boolean) : undefined;
    const result = uninstallProject({ projectDir, parts });
    if (!result.removed) {
      console.log(result.message);
      return;
    }
    console.log(parts ? `Removed ${parts.join(', ')} from ${result.projectDir}:` : `Uninstalled Night Shift from ${result.projectDir}:`);
    for (const pr of result.partResults) {
      if (pr.output) console.log(`  [${pr.part}] ${pr.output.replace(/\n/g, ' | ')}`);
    }
    for (const a of result.actions) {
      console.log(`  ${a.status.padEnd(24)} ${a.path}`);
    }
    return;
  }

  if (cmd === 'check') {
    const projectDir = resolve(flags.project ?? process.cwd());
    const parts = flags.parts ? flags.parts.split(',').map(s => s.trim()).filter(Boolean) : undefined;
    const providers = flags.providers ? flags.providers.split(',').map(s => s.trim()).filter(Boolean) : undefined;
    const report = checkProject({ projectDir, parts, providers });
    console.log(formatCheckReport(report));
    if (!report.ok) process.exitCode = 1;
    return;
  }

  if (cmd === 'pace') {
    const projectDir = resolve(flags.project ?? process.cwd());
    const script = join(projectDir, 'tools', 'production-pace.mjs');
    if (!existsSync(script)) {
      console.error(`Pacing is not installed in ${projectDir}. Run "night-shift install" first.`);
      process.exitCode = 1;
      return;
    }
    execFileSync(process.execPath, [script, ...positionals.slice(1)], { cwd: projectDir, stdio: 'inherit' });
    return;
  }

  console.error(`Unknown command: ${cmd}\n`);
  usage();
  process.exitCode = 2;
}

main().catch(err => {
  console.error('Error:', err.message);
  process.exitCode = 1;
});
