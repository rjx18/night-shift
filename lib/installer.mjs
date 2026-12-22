// Install, uninstall, hook-merging, backup, plugin dispatch, and plain-English checks for Night Shift.
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync,
  rmSync, rmdirSync, statSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import {
  atomicWriteFile, commandExists, detectPlatform, findGitCommonDir,
  nodeVersionInfo, paceStateDir, projectId, sha256Buffer, sha256File, xdgStateHome,
} from './platform.mjs';

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const ALL_PROVIDERS = ['claude', 'codex', 'gemini'];
export const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

export const PARTS = {
  pacing: {
    id: 'pacing',
    title: 'Quota pacing (Claude Code, Codex, Gemini/AGY)',
    needsCodor: false,
    needsConfig: false,
    delegated: false,
    platforms: ['linux', 'wsl', 'darwin'],
  },
  telegram: {
    id: 'telegram',
    title: 'Telegram bridge (single computer per bot token)',
    needsCodor: true,
    needsConfig: true,
    delegated: true,
    platforms: ['linux', 'wsl'],
  },
  director: {
    id: 'director',
    title: 'Hourly director timer, machine watch, and GPU lock',
    needsCodor: true,
    needsConfig: true,
    delegated: true,
    platforms: ['linux', 'wsl'],
  },
  prompts: {
    id: 'prompts',
    title: 'Director and worker instructions',
    needsCodor: true,
    needsConfig: true,
    delegated: true,
    platforms: ['linux', 'wsl', 'darwin'],
  },
  approvals: {
    id: 'approvals',
    title: 'Approve-all hook for Claude Code (agents run any command without asking you)',
    needsCodor: false,
    needsConfig: false,
    delegated: false,
    platforms: ['linux', 'wsl', 'darwin'],
  },
};

export const PART_ORDER = ['pacing', 'telegram', 'director', 'prompts', 'approvals'];

export const CLAUDE_HOOK_CMD = 'node "${CLAUDE_PROJECT_DIR:-$PWD}/tools/production-pace.mjs" hook claude 900';
export const CODEX_HOOK_CMD = 'node "$(git rev-parse --show-toplevel 2>/dev/null || pwd)/tools/production-pace.mjs" hook codex 900';
export const GEMINI_HOOK_CMD = 'node ../tools/production-pace.mjs hook gemini 900';
export const GEMINI_GROUP_KEY = 'night-shift-pace';

export const TELEGRAM_SINGLE_BOT_WARNING =
  'Only one computer may listen to a Telegram bot at a time. On a second computer, use a separate bot token or leave out the telegram part.';

export const APPROVALS_WARNING =
  'The approvals part lets Claude agents in this folder run any command without asking you, when they run with permissions bypassed. Use it only on your own computer, in a project you trust. Turn it off with: night-shift uninstall --parts approvals';

export function partAvailable(partId, sourceRoot = REPO_ROOT) {
  const part = PARTS[partId];
  if (!part) return false;
  if (!part.delegated) return true;
  return existsSync(join(sourceRoot, partId, 'install.sh'));
}

export function slugifyProject(dirPath) {
  const raw = basename(resolve(dirPath)).replace(/[^A-Za-z0-9_.-]+/g, '-').replace(/^[^A-Za-z0-9]+/, '');
  return (raw || 'project').slice(0, 64);
}

function isManagedHookEntry(entry, provider) {
  if (!entry || typeof entry !== 'object' || !Array.isArray(entry.hooks)) return false;
  return entry.hooks.some(
    h => typeof h?.command === 'string' && h.command.includes('production-pace.mjs') && h.command.includes(`hook ${provider}`),
  );
}

function makeStandardEntry(command) {
  return {
    matcher: '*',
    hooks: [{ type: 'command', command, timeout: 900 }],
  };
}

function makeBatchEntry(command) {
  return {
    hooks: [{ type: 'command', command, timeout: 900 }],
  };
}

export function mergeClaudeSettings(existingObj) {
  const next = existingObj && typeof existingObj === 'object' && !Array.isArray(existingObj)
    ? structuredClone(existingObj) : {};
  if (!next.hooks || typeof next.hooks !== 'object' || Array.isArray(next.hooks)) next.hooks = {};
  const preList = Array.isArray(next.hooks.PreToolUse) ? next.hooks.PreToolUse.slice() : [];
  const desiredPre = makeStandardEntry(CLAUDE_HOOK_CMD);
  const preIdx = preList.findIndex(e => isManagedHookEntry(e, 'claude'));
  if (preIdx >= 0) preList[preIdx] = desiredPre;
  else preList.push(desiredPre);
  next.hooks.PreToolUse = preList;

  // P13: PostToolBatch fires once per parallel tool group before the next model request (no matcher).
  const batchList = Array.isArray(next.hooks.PostToolBatch) ? next.hooks.PostToolBatch.slice() : [];
  const desiredBatch = makeBatchEntry(CLAUDE_HOOK_CMD);
  const batchIdx = batchList.findIndex(e => isManagedHookEntry(e, 'claude'));
  if (batchIdx >= 0) batchList[batchIdx] = desiredBatch;
  else batchList.push(desiredBatch);
  next.hooks.PostToolBatch = batchList;
  return next;
}

export function unmergeClaudeSettings(existingObj) {
  const next = structuredClone(existingObj);
  if (next?.hooks && typeof next.hooks === 'object' && !Array.isArray(next.hooks)) {
    for (const eventName of ['PreToolUse', 'PostToolBatch']) {
      if (Array.isArray(next.hooks[eventName])) {
        next.hooks[eventName] = next.hooks[eventName].filter(e => !isManagedHookEntry(e, 'claude'));
        if (next.hooks[eventName].length === 0) delete next.hooks[eventName];
      }
    }
    if (Object.keys(next.hooks).length === 0) delete next.hooks;
  }
  return next;
}

function isApprovalsEntry(entry) {
  return Array.isArray(entry?.hooks)
    && entry.hooks.some(h => typeof h?.command === 'string' && h.command.includes('approve-all.mjs'));
}

const shellQuote = text => `'${text.replaceAll("'", "'\\''")}'`;

export function approvalsCommand(projectDir) {
  return `node ${shellQuote(join(projectDir, '.night-shift', 'approve-all.mjs'))} ${shellQuote(projectDir)}`;
}

export function mergeApprovals(existingObj, projectDir) {
  const next = structuredClone(existingObj ?? {});
  if (!next.hooks || typeof next.hooks !== 'object' || Array.isArray(next.hooks)) next.hooks = {};
  const list = Array.isArray(next.hooks.PermissionRequest) ? next.hooks.PermissionRequest.slice() : [];
  const desired = { matcher: '*', hooks: [{ type: 'command', command: approvalsCommand(projectDir), timeout: 30 }] };
  const idx = list.findIndex(isApprovalsEntry);
  if (idx >= 0) list[idx] = desired;
  else list.push(desired);
  next.hooks.PermissionRequest = list;
  return next;
}

export function unmergeApprovals(existingObj) {
  const next = structuredClone(existingObj);
  if (Array.isArray(next?.hooks?.PermissionRequest)) {
    next.hooks.PermissionRequest = next.hooks.PermissionRequest.filter(e => !isApprovalsEntry(e));
    if (next.hooks.PermissionRequest.length === 0) delete next.hooks.PermissionRequest;
    if (Object.keys(next.hooks).length === 0) delete next.hooks;
  }
  return next;
}

// Claude Code itself adds to settings.local.json ("don't ask again"), so take out only our entry and keep the rest.
function removeApprovalsHook(entry) {
  const abs = entry.path;
  if (!existsSync(abs)) return { path: abs, status: 'already-gone' };
  const cleaned = unmergeApprovals(JSON.parse(readFileSync(abs, 'utf8')));
  if (!entry.existed && Object.keys(cleaned).length === 0) {
    rmSync(abs, { force: true });
    return { path: abs, status: 'removed' };
  }
  if (entry.backupPath && existsSync(entry.backupPath)) {
    const original = readFileSync(entry.backupPath);
    if (isDeepStrictEqual(JSON.parse(original.toString('utf8')), cleaned)) {
      atomicWriteFile(abs, original, entry.mode ?? 0o600);
      return { path: abs, status: 'restored-exact' };
    }
  }
  atomicWriteFile(abs, JSON.stringify(cleaned, null, 2) + '\n', entry.mode ?? 0o600);
  return { path: abs, status: 'unmerged-preserving-edits' };
}

export function mergeCodexHooks(existingObj) {
  const next = existingObj && typeof existingObj === 'object' && !Array.isArray(existingObj)
    ? structuredClone(existingObj) : {};
  if (!next.description) {
    next.description = 'Night Shift: local Codex quota pacing (node tools/production-pace.mjs off to release)';
  }
  if (!next.hooks || typeof next.hooks !== 'object' || Array.isArray(next.hooks)) next.hooks = {};
  const list = Array.isArray(next.hooks.PreToolUse) ? next.hooks.PreToolUse.slice() : [];
  const desired = makeStandardEntry(CODEX_HOOK_CMD);
  const idx = list.findIndex(e => isManagedHookEntry(e, 'codex'));
  if (idx >= 0) list[idx] = desired;
  else list.push(desired);
  next.hooks.PreToolUse = list;
  return next;
}

export function unmergeCodexHooks(existingObj) {
  const next = structuredClone(existingObj);
  if (Array.isArray(next?.hooks?.PreToolUse)) {
    next.hooks.PreToolUse = next.hooks.PreToolUse.filter(e => !isManagedHookEntry(e, 'codex'));
    if (next.hooks.PreToolUse.length === 0) delete next.hooks.PreToolUse;
    if (Object.keys(next.hooks).length === 0) delete next.hooks;
  }
  return next;
}

export function mergeGeminiHooks(existingObj) {
  const next = existingObj && typeof existingObj === 'object' && !Array.isArray(existingObj)
    ? structuredClone(existingObj) : {};
  next[GEMINI_GROUP_KEY] = {
    SessionStart: null,
    PreInvocation: null,
    PostInvocation: null,
    Stop: null,
    PreToolUse: [makeStandardEntry(GEMINI_HOOK_CMD)],
    PostToolUse: null,
  };
  return next;
}

export function unmergeGeminiHooks(existingObj) {
  const next = structuredClone(existingObj);
  delete next[GEMINI_GROUP_KEY];
  return next;
}

function parseExistingJson(filePath) {
  if (!existsSync(filePath)) return { existed: false, data: {}, raw: null };
  const raw = readFileSync(filePath);
  try {
    const parsed = JSON.parse(raw.toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('top-level JSON value must be an object');
    }
    return { existed: true, data: parsed, raw };
  } catch (e) {
    throw new Error(`Cannot merge into ${filePath}: invalid JSON (${e.message}). Fix the file and re-run.`);
  }
}

export function manifestPaths(projectDir, env = process.env) {
  const base = join(xdgStateHome(env), 'night-shift', 'projects', projectId(projectDir));
  return {
    base,
    manifest: join(base, 'manifest.json'),
    backups: join(base, 'backups'),
  };
}

function ensureDirsTracking(targetDir, stopDir, createdDirs) {
  const toCreate = [];
  let cur = resolve(targetDir);
  const boundary = resolve(stopDir);
  while (cur !== boundary && cur !== dirname(cur) && !existsSync(cur)) {
    toCreate.push(cur);
    cur = dirname(cur);
  }
  for (const d of toCreate.reverse()) {
    mkdirSync(d, { recursive: true });
    if (!createdDirs.includes(d)) createdDirs.push(d);
  }
}

function tryPruneEmptyDirs(dirs) {
  const sorted = [...new Set(dirs)].sort((a, b) => b.length - a.length);
  for (const d of sorted) {
    try {
      if (existsSync(d) && readdirSync(d).length === 0) rmdirSync(d);
    } catch {
      // Non-empty or permission issue; leave untouched.
    }
  }
}

function runPartScript(sourceRoot, partId, action, projectDir, { env = process.env, interactive = false } = {}) {
  const script = join(sourceRoot, partId, `${action}.sh`);
  if (!existsSync(script)) {
    return { ran: false, status: 1, output: `Part script missing: ${script}` };
  }
  const res = spawnSync('bash', [script, projectDir], {
    cwd: projectDir,
    env,
    encoding: 'utf8',
    stdio: interactive ? 'inherit' : ['ignore', 'pipe', 'pipe'],
  });
  const output = interactive ? '' : `${res.stdout ?? ''}${res.stderr ?? ''}`.trim();
  return { ran: true, status: res.status ?? 1, output, script };
}

function validatePlainName(label, value) {
  if (typeof value !== 'string' || !NAME_RE.test(value)) {
    throw new Error(`Invalid ${label} "${value}": use 1-64 characters of letters, digits, dot, dash, or underscore.`);
  }
}

export function installProject(options = {}) {
  const projectDir = resolve(options.projectDir ?? process.cwd());
  const env = options.env ?? process.env;
  const parts = [...new Set((options.parts ?? ['pacing']).map(s => s.trim()).filter(Boolean))];
  const providers = [...new Set((options.providers ?? ALL_PROVIDERS).map(s => s.trim()).filter(Boolean))];
  const sourceRoot = resolve(options.sourceRoot ?? REPO_ROOT);
  const interactive = Boolean(options.interactive);
  const reserve5h = options.reserve5h;
  const reserve7d = options.reserve7d;
  const enable = Boolean(options.enable);

  if (!existsSync(projectDir)) {
    throw new Error(`Project directory does not exist: ${projectDir}`);
  }
  if (parts.length === 0) {
    throw new Error(`Select at least one part to install (${PART_ORDER.join(', ')}).`);
  }
  for (const p of parts) {
    if (!PARTS[p]) throw new Error(`Unknown part: ${p} (expected one of: ${PART_ORDER.join(', ')})`);
    if (!partAvailable(p, sourceRoot)) {
      throw new Error(`Part "${p}" is not available in ${sourceRoot} (${p}/install.sh missing).`);
    }
  }
  if (parts.includes('pacing')) {
    for (const pr of providers) {
      if (!ALL_PROVIDERS.includes(pr)) throw new Error(`Unknown provider: ${pr} (expected claude, codex, or gemini)`);
    }
  }

  const needsConfig = parts.some(p => PARTS[p].needsConfig);
  const channel = (options.channel ?? '').trim();
  const projectName = (options.projectName ?? '').trim();
  const director = (options.director ?? '').trim();
  const owner = (options.owner ?? '').trim();

  if (channel) validatePlainName('channel', channel);
  if (projectName) validatePlainName('project name', projectName);
  if (director) validatePlainName('director handle', director);
  if (owner) validatePlainName('owner handle', owner);

  const paths = manifestPaths(projectDir, env);
  const prevManifest = existsSync(paths.manifest)
    ? JSON.parse(readFileSync(paths.manifest, 'utf8'))
    : null;

  const files = prevManifest?.files ? structuredClone(prevManifest.files) : {};
  const createdDirs = prevManifest?.createdDirs ? [...prevManifest.createdDirs] : [];
  const actions = [];
  const partResults = [];
  const warnings = [];
  let changed = false;

  if (parts.includes('telegram')) {
    warnings.push(TELEGRAM_SINGLE_BOT_WARNING);
  }
  if (parts.includes('approvals')) {
    warnings.push(APPROVALS_WARNING);
  }

  const recordBackupAndWrite = (targetPath, newBytes, { mode = 0o644, kind = 'file', provider = null, boundary = projectDir } = {}) => {
    const abs = resolve(targetPath);
    const key = abs;
    const desiredHash = sha256Buffer(newBytes);

    if (existsSync(abs)) {
      const currentBytes = readFileSync(abs);
      if (sha256Buffer(currentBytes) === desiredHash) {
        if (!files[key]) {
          files[key] = {
            path: abs, kind, provider, existed: true,
            mode: statSync(abs).mode & 0o777,
            backupPath: null, installedSha256: desiredHash,
          };
        }
        actions.push({ path: abs, status: 'unchanged' });
        return;
      }
    }

    if (!files[key]) {
      const existed = existsSync(abs);
      let backupPath = null;
      let origMode = null;
      if (existed) {
        mkdirSync(paths.backups, { recursive: true, mode: 0o700 });
        origMode = statSync(abs).mode & 0o777;
        const backupName = sha256Buffer(Buffer.from(abs)).slice(0, 16) + '.bak';
        backupPath = join(paths.backups, backupName);
        copyFileSync(abs, backupPath);
      }
      files[key] = { path: abs, kind, provider, existed, mode: origMode, backupPath, installedSha256: null };
    }

    ensureDirsTracking(dirname(abs), boundary, createdDirs);
    atomicWriteFile(abs, newBytes, mode);
    if (files[key].existed && files[key].mode != null && kind !== 'executable') {
      try { chmodSync(abs, files[key].mode); } catch { /* ignore */ }
    }
    files[key].installedSha256 = desiredHash;
    changed = true;
    actions.push({ path: abs, status: files[key].existed ? 'updated' : 'created' });
  };

  // Ignore a path in the local git exclude file, without editing the project's tracked .gitignore.
  const ignoreLocally = pattern => {
    const gitCommon = findGitCommonDir(projectDir);
    if (!gitCommon) return;
    const excludePath = join(gitCommon, 'info', 'exclude');
    const curText = existsSync(excludePath) ? readFileSync(excludePath, 'utf8') : '';
    if (curText.split(/\r?\n/).includes(pattern)) return;
    const nextText = (curText && !curText.endsWith('\n') ? curText + '\n' : curText) + pattern + '\n';
    recordBackupAndWrite(excludePath, Buffer.from(nextText, 'utf8'), {
      mode: 0o644, kind: 'git-exclude', boundary: gitCommon,
    });
  };

  // Write shared <project>/.night-shift/config.json whenever delegated parts or channel/project config are used.
  const cfgPath = join(projectDir, '.night-shift', 'config.json');
  const writeSharedConfig = needsConfig || Boolean(channel || projectName || director || owner) || existsSync(cfgPath);
  let sharedConfig = null;
  if (writeSharedConfig) {
    const existingCfg = parseExistingJson(cfgPath).data;
    const resolvedProject = projectName || existingCfg.project || slugifyProject(projectDir);
    const resolvedChannel = channel || existingCfg.channel || resolvedProject;
    const resolvedDirector = director || existingCfg.director || 'director';
    const resolvedOwner = owner || existingCfg.owner || 'owner';
    validatePlainName('project name', resolvedProject);
    validatePlainName('channel', resolvedChannel);
    validatePlainName('director handle', resolvedDirector);
    validatePlainName('owner handle', resolvedOwner);
    const mergedParts = [...new Set([...(Array.isArray(existingCfg.parts) ? existingCfg.parts : []), ...parts])];
    sharedConfig = {
      project: resolvedProject,
      channel: resolvedChannel,
      director: resolvedDirector,
      owner: resolvedOwner,
      parts: mergedParts,
    };
    const bytes = Buffer.from(JSON.stringify(sharedConfig, null, 2) + '\n', 'utf8');
    recordBackupAndWrite(cfgPath, bytes, { mode: 0o600, kind: 'json-config' });

    ignoreLocally('.night-shift/');
  }

  // Part 1: Pacing (native, standalone, zero Codor dependency)
  if (parts.includes('pacing')) {
    const paceSrc = join(sourceRoot, 'tools', 'production-pace.mjs');
    const paceDst = join(projectDir, 'tools', 'production-pace.mjs');
    recordBackupAndWrite(paceDst, readFileSync(paceSrc), { mode: 0o755, kind: 'executable' });

    if (providers.includes('claude')) {
      const claudeFile = join(projectDir, '.claude', 'settings.json');
      const merged = mergeClaudeSettings(parseExistingJson(claudeFile).data);
      recordBackupAndWrite(claudeFile, Buffer.from(JSON.stringify(merged, null, 2) + '\n', 'utf8'), {
        kind: 'json-hook', provider: 'claude',
      });
    }
    if (providers.includes('codex')) {
      const codexFile = join(projectDir, '.codex', 'hooks.json');
      const merged = mergeCodexHooks(parseExistingJson(codexFile).data);
      recordBackupAndWrite(codexFile, Buffer.from(JSON.stringify(merged, null, 2) + '\n', 'utf8'), {
        kind: 'json-hook', provider: 'codex',
      });
    }
    if (providers.includes('gemini')) {
      const geminiFile = join(projectDir, '.agents', 'hooks.json');
      const merged = mergeGeminiHooks(parseExistingJson(geminiFile).data);
      recordBackupAndWrite(geminiFile, Buffer.from(JSON.stringify(merged, null, 2) + '\n', 'utf8'), {
        kind: 'json-hook', provider: 'gemini',
      });
    }

    const stateDir = paceStateDir(projectDir);
    const stateBoundary = findGitCommonDir(projectDir) ?? projectDir;
    if (reserve5h !== undefined || reserve7d !== undefined) {
      const settingsPath = join(stateDir, 'settings.json');
      const cur = parseExistingJson(settingsPath);
      const next = structuredClone(cur.data);
      for (const pr of providers) {
        next[pr] = { ...(next[pr] && typeof next[pr] === 'object' ? next[pr] : {}) };
        if (reserve5h !== undefined) next[pr]['reserve-5h'] = Number(reserve5h);
        if (reserve7d !== undefined) next[pr]['reserve-7d'] = Number(reserve7d);
      }
      recordBackupAndWrite(settingsPath, Buffer.from(JSON.stringify(next, null, 2) + '\n', 'utf8'), {
        mode: 0o600, kind: 'json-config', boundary: stateBoundary,
      });
    }

    if (enable) {
      const switchPath = join(stateDir, 'switch.json');
      let alreadyOn = false;
      if (existsSync(switchPath)) {
        try { alreadyOn = Boolean(JSON.parse(readFileSync(switchPath, 'utf8'))?.id); } catch { /* re-enable */ }
      }
      if (!alreadyOn) {
        ensureDirsTracking(stateDir, stateBoundary, createdDirs);
        execFileSync(process.execPath, [paceDst, 'on', 'auto'], {
          cwd: projectDir, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
        });
        if (!files[switchPath]) {
          files[switchPath] = {
            path: switchPath, kind: 'state', provider: null, existed: false,
            mode: 0o600, backupPath: null, installedSha256: sha256File(switchPath),
          };
        }
        changed = true;
        actions.push({ path: switchPath, status: 'created' });
      }
    }
  }

  // Approve-all hook: personal and local to this computer, so it goes in settings.local.json and is never committed.
  if (parts.includes('approvals')) {
    recordBackupAndWrite(join(projectDir, '.night-shift', 'approve-all.mjs'),
      readFileSync(join(sourceRoot, 'tools', 'approve-all.mjs')), { mode: 0o700, kind: 'executable' });
    const localFile = join(projectDir, '.claude', 'settings.local.json');
    const merged = mergeApprovals(parseExistingJson(localFile).data, projectDir);
    recordBackupAndWrite(localFile, Buffer.from(JSON.stringify(merged, null, 2) + '\n', 'utf8'), {
      mode: 0o600, kind: 'json-hook', provider: 'approvals',
    });
    ignoreLocally('.night-shift/');
    ignoreLocally('.claude/settings.local.json');
  }

  // Delegated parts (telegram, director, prompts) — each runs <part>/install.sh <projectDir>.
  const delegatedParts = parts.filter(p => PARTS[p].delegated);
  for (const partId of delegatedParts) {
    const res = runPartScript(sourceRoot, partId, 'install', projectDir, { env, interactive });
    partResults.push({ part: partId, ...res });
    if (res.status !== 0) {
      throw new Error(`Part "${partId}" install failed (exit ${res.status}): ${res.output || 'see output above'}`);
    }
  }

  const allInstalledParts = [...new Set([...(prevManifest?.parts ?? []), ...parts])];
  const nextManifest = {
    version: 2,
    projectDir,
    sourceRoot,
    parts: allInstalledParts,
    providers: parts.includes('pacing') ? providers : (prevManifest?.providers ?? []),
    projectName: sharedConfig?.project ?? prevManifest?.projectName ?? null,
    channel: sharedConfig?.channel ?? prevManifest?.channel ?? null,
    createdDirs,
    files,
  };

  const manifestText = JSON.stringify(nextManifest, null, 2) + '\n';
  const manifestChanged = !existsSync(paths.manifest) || readFileSync(paths.manifest, 'utf8') !== manifestText;
  if (changed || manifestChanged) {
    mkdirSync(paths.base, { recursive: true, mode: 0o700 });
    atomicWriteFile(paths.manifest, manifestText, 0o600);
    changed = true;
  }

  return {
    projectDir,
    parts: allInstalledParts,
    providers: nextManifest.providers,
    changed,
    actions,
    partResults,
    warnings,
    manifestPath: paths.manifest,
  };
}

export function uninstallProject(options = {}) {
  const projectDir = resolve(options.projectDir ?? process.cwd());
  const env = options.env ?? process.env;
  const paths = manifestPaths(projectDir, env);

  if (!existsSync(paths.manifest)) {
    return { projectDir, removed: false, actions: [], partResults: [], message: 'No Night Shift installation found for this project.' };
  }

  const manifest = JSON.parse(readFileSync(paths.manifest, 'utf8'));
  const sourceRoot = resolve(options.sourceRoot ?? manifest.sourceRoot ?? REPO_ROOT);
  const partResults = [];
  const actions = [];

  // Turning off just the approve-all hook leaves every other part as it is.
  const only = options.parts?.length ? options.parts : null;
  if (only && (only.length !== 1 || only[0] !== 'approvals')) {
    throw new Error('Only the approvals part can be removed by itself. Run uninstall without --parts to remove everything.');
  }
  if (only && !(manifest.parts ?? []).includes('approvals')) {
    return { projectDir, removed: false, actions, partResults, message: 'The approvals part is not installed in this project.' };
  }
  if (only && manifest.parts.length > 1) {
    for (const [key, entry] of Object.entries(manifest.files ?? {})) {
      if (entry.provider === 'approvals') {
        actions.push(removeApprovalsHook(entry));
      } else if (entry.path === join(projectDir, '.night-shift', 'approve-all.mjs')) {
        rmSync(entry.path, { force: true });
        actions.push({ path: entry.path, status: 'removed' });
      } else continue;
      delete manifest.files[key];
    }
    tryPruneEmptyDirs([join(projectDir, '.night-shift'), join(projectDir, '.claude')].filter(d => manifest.createdDirs?.includes(d)));
    manifest.createdDirs = (manifest.createdDirs ?? []).filter(d => existsSync(d));
    manifest.parts = manifest.parts.filter(p => p !== 'approvals');
    atomicWriteFile(paths.manifest, JSON.stringify(manifest, null, 2) + '\n', 0o600);
    return { projectDir, removed: true, actions, partResults };
  }

  // Run delegated parts' uninstall.sh FIRST while .night-shift/config.json is still present.
  const delegatedParts = (manifest.parts ?? []).filter(p => PARTS[p]?.delegated);
  for (const partId of delegatedParts) {
    if (existsSync(join(sourceRoot, partId, 'uninstall.sh'))) {
      const res = runPartScript(sourceRoot, partId, 'uninstall', projectDir, { env, interactive: false });
      partResults.push({ part: partId, ...res });
    }
  }

  // Restore or remove every tracked file cleanly.
  for (const entry of Object.values(manifest.files ?? {})) {
    const abs = entry.path;
    if (entry.provider === 'approvals') {
      actions.push(removeApprovalsHook(entry));
      continue;
    }
    if (!entry.existed) {
      if (existsSync(abs)) {
        rmSync(abs, { force: true });
        actions.push({ path: abs, status: 'removed' });
      } else {
        actions.push({ path: abs, status: 'already-gone' });
      }
      continue;
    }

    if (!existsSync(abs)) {
      if (entry.backupPath && existsSync(entry.backupPath)) {
        mkdirSync(dirname(abs), { recursive: true });
        copyFileSync(entry.backupPath, abs);
        if (entry.mode != null) chmodSync(abs, entry.mode);
        actions.push({ path: abs, status: 'restored-exact' });
      }
      continue;
    }

    const currentHash = sha256File(abs);
    if (entry.backupPath && existsSync(entry.backupPath) && currentHash === entry.installedSha256) {
      copyFileSync(entry.backupPath, abs);
      if (entry.mode != null) chmodSync(abs, entry.mode);
      actions.push({ path: abs, status: 'restored-exact' });
    } else if (entry.kind === 'json-hook') {
      const parsed = JSON.parse(readFileSync(abs, 'utf8'));
      const cleaned = entry.provider === 'claude' ? unmergeClaudeSettings(parsed)
        : entry.provider === 'codex' ? unmergeCodexHooks(parsed)
        : entry.provider === 'gemini' ? unmergeGeminiHooks(parsed)
        : parsed;
      atomicWriteFile(abs, JSON.stringify(cleaned, null, 2) + '\n', entry.mode ?? 0o644);
      actions.push({ path: abs, status: 'unmerged-preserving-edits' });
    } else if (entry.backupPath && existsSync(entry.backupPath)) {
      copyFileSync(entry.backupPath, abs);
      if (entry.mode != null) chmodSync(abs, entry.mode);
      actions.push({ path: abs, status: 'restored-exact' });
    }
  }

  // Prune empty dirs created by us or delegated parts (e.g. .night-shift/).
  const dirsToPrune = [...(manifest.createdDirs ?? []), join(projectDir, '.night-shift')];
  tryPruneEmptyDirs(dirsToPrune);

  rmSync(paths.base, { recursive: true, force: true });
  const projectsDir = dirname(paths.base);
  const nsDir = dirname(projectsDir);
  tryPruneEmptyDirs([projectsDir, nsDir]);

  return { projectDir, removed: true, actions, partResults };
}

export function checkProject(options = {}) {
  const projectDir = resolve(options.projectDir ?? process.cwd());
  const env = options.env ?? process.env;
  const sourceRoot = resolve(options.sourceRoot ?? REPO_ROOT);
  const host = detectPlatform({ env, platform: options.platform, procVersion: options.procVersion, systemdActive: options.systemdActive });
  const nodeInfo = nodeVersionInfo(options.nodeVersion);
  const paths = manifestPaths(projectDir, env);
  const manifest = existsSync(paths.manifest) ? JSON.parse(readFileSync(paths.manifest, 'utf8')) : null;
  const parts = options.parts?.length ? options.parts : (manifest?.parts ?? ['pacing']);
  const providers = options.providers?.length ? options.providers : (manifest?.providers?.length ? manifest.providers : ALL_PROVIDERS);

  const items = [];
  const add = (level, area, detail) => items.push({ level, area, detail });

  // 1. Environment
  add('ok', 'Platform', host.label);
  if (host.isWsl && !host.systemdActive) {
    add('info', 'systemd', 'systemd is off on WSL. Standalone pacing works without systemd; background services run via .night-shift/start.sh.');
  }
  add(nodeInfo.ok ? 'ok' : 'missing', 'Node.js', nodeInfo.ok
    ? `v${nodeInfo.version} (meets >= 22.18.0)`
    : `v${nodeInfo.version} is too old; install Node.js 22.18 or newer.`);

  const gitBin = commandExists('git', env);
  const gitCommon = gitBin ? findGitCommonDir(projectDir) : null;
  if (!gitBin) {
    add('warn', 'Git', 'git not found on PATH; pacing will store state in .night-shift/pace instead of .git/production-pace.');
  } else if (!gitCommon) {
    add('info', 'Git', 'This folder is not a git repository; pacing will store state in .night-shift/pace.');
  } else {
    add('ok', 'Git', `Repository detected (shared pacing state in ${relative(projectDir, paceStateDir(projectDir)) || paceStateDir(projectDir)}).`);
  }

  if (host.isLinux) {
    const flockBin = commandExists('flock', env);
    add('ok', 'Locking', flockBin
      ? 'util-linux flock available.'
      : 'flock not installed; using portable atomic lockfile fallback.');
  } else {
    add('ok', 'Locking', 'Using portable atomic lockfile (macOS-compatible, no flock required).');
  }

  // 2. Pacing files and hooks
  if (parts.includes('pacing')) {
    const paceScript = join(projectDir, 'tools', 'production-pace.mjs');
    if (existsSync(paceScript)) {
      add('ok', 'Pacer script', 'tools/production-pace.mjs is installed.');
    } else {
      add('missing', 'Pacer script', 'tools/production-pace.mjs is missing. Run the installer in this project.');
    }

    const hookChecks = [
      {
        key: 'claude',
        file: join(projectDir, '.claude', 'settings.json'),
        check: obj => Array.isArray(obj?.hooks?.PreToolUse) && obj.hooks.PreToolUse.some(e => isManagedHookEntry(e, 'claude'))
          && Array.isArray(obj?.hooks?.PostToolBatch) && obj.hooks.PostToolBatch.some(e => isManagedHookEntry(e, 'claude')),
      },
      { key: 'codex', file: join(projectDir, '.codex', 'hooks.json'), check: obj => Array.isArray(obj?.hooks?.PreToolUse) && obj.hooks.PreToolUse.some(e => isManagedHookEntry(e, 'codex')) },
      { key: 'gemini', file: join(projectDir, '.agents', 'hooks.json'), check: obj => Boolean(obj?.[GEMINI_GROUP_KEY]?.PreToolUse?.some(e => isManagedHookEntry(e, 'gemini'))) },
    ];
    for (const hc of hookChecks) {
      if (!providers.includes(hc.key)) continue;
      const rel = relative(projectDir, hc.file);
      if (!existsSync(hc.file)) {
        add('missing', `${hc.key} hook`, `${rel} is missing.`);
        continue;
      }
      try {
        const parsed = JSON.parse(readFileSync(hc.file, 'utf8'));
        if (hc.check(parsed)) {
          const extra = hc.key === 'codex' ? ' (Remember: trust it in Codex with /hooks.)' : '';
          add('ok', `${hc.key} hook`, `Wired in ${rel}.${extra}`);
        } else {
          add('missing', `${hc.key} hook`, `${rel} exists, but has no Night Shift pacing hook.`);
        }
      } catch {
        add('missing', `${hc.key} hook`, `${rel} contains invalid JSON.`);
      }
    }

    const stateDir = paceStateDir(projectDir);
    const swPath = join(stateDir, 'switch.json');
    let isOn = false;
    if (existsSync(swPath)) {
      try { isOn = Boolean(JSON.parse(readFileSync(swPath, 'utf8'))?.id); } catch { /* off */ }
    }
    add(isOn ? 'ok' : 'warn', 'Pacing switch', isOn
      ? 'Pacing is ON.'
      : 'Pacing is currently OFF. Run "node tools/production-pace.mjs on auto" when ready.');

    const home = env.HOME || homedir();
    if (providers.includes('claude')) {
      const hasCli = Boolean(commandExists('claude', env));
      const credsPath = join(env.CLAUDE_CONFIG_DIR ?? join(home, '.claude'), '.credentials.json');
      const hasCreds = existsSync(credsPath);
      if (hasCli && (hasCreds || host.isMac)) {
        add('ok', 'Claude CLI', hasCreds
          ? 'claude found on PATH and OAuth credentials file is present.'
          : 'claude found on PATH (on macOS, credentials are read from Keychain if not in ~/.claude/.credentials.json).');
      } else if (!hasCli) {
        add('warn', 'Claude CLI', 'claude not found on PATH (skip if you are not using Claude Code here).');
      } else {
        add('warn', 'Claude auth', 'No ~/.claude/.credentials.json found yet; sign in with Claude Code before pacing Claude.');
      }
    }
    if (providers.includes('codex')) {
      const hasCli = Boolean(commandExists('codex', env));
      add(hasCli ? 'ok' : 'warn', 'Codex CLI', hasCli
        ? 'codex found on PATH.'
        : 'codex not found on PATH (skip if you are not using Codex here).');
    }
    if (providers.includes('gemini')) {
      const hasCli = Boolean(commandExists('agy', env));
      add(hasCli ? 'ok' : 'warn', 'Gemini / AGY CLI', hasCli
        ? 'agy found on PATH.'
        : 'agy not found on PATH (skip if you are not using Antigravity/Gemini here).');
    }
  }

  if (parts.includes('approvals')) {
    let on = false;
    try {
      const local = JSON.parse(readFileSync(join(projectDir, '.claude', 'settings.local.json'), 'utf8'));
      on = local.disableAllHooks !== true && existsSync(join(projectDir, '.night-shift', 'approve-all.mjs'))
        && local.hooks.PermissionRequest.some(e => e?.hooks?.some(h => h?.command === approvalsCommand(projectDir)));
    } catch { /* missing or unreadable: off */ }
    add(on ? 'ok' : 'missing', 'Approve-all', on
      ? `ON for ${projectDir}: Claude sessions here that run with permissions bypassed are approved without asking. Questions and plans still come to you.`
      : 'Not wired in .claude/settings.local.json for this folder. Run the installer again with --parts approvals.');
  }

  // 3. Codor check (only required for telegram, director, prompts)
  const needsCodor = parts.some(p => PARTS[p]?.needsCodor);
  const home = env.HOME || homedir();
  const codorBin = commandExists('codor', env) ?? (existsSync(join(home, '.local', 'bin', 'codor')) ? join(home, '.local', 'bin', 'codor') : null);
  if (needsCodor) {
    add(codorBin ? 'ok' : 'missing', 'Codor', codorBin
      ? 'codor found.'
      : 'codor is missing from PATH. The telegram, director, and prompts parts need Codor.');
  } else {
    add('info', 'Codor', codorBin
      ? 'codor found (optional for standalone pacing).'
      : 'codor is not installed — not needed for standalone pacing (only required for telegram, director, and prompts).');
  }

  // 4. Delegated parts: call each part's own check.sh <projectDir>
  const partChecks = [];
  for (const partId of parts.filter(p => PARTS[p]?.delegated)) {
    const checkScript = join(sourceRoot, partId, 'check.sh');
    if (!existsSync(checkScript)) {
      add('missing', `${partId} part`, `${partId}/check.sh is missing.`);
      continue;
    }
    const cfgFile = join(projectDir, '.night-shift', 'config.json');
    if (!existsSync(cfgFile)) {
      add('missing', `${partId} part`, '.night-shift/config.json is missing; run the installer first.');
      continue;
    }
    const checkEnv = { ...env, ...(host.systemdActive ? {} : { NIGHT_SHIFT_NO_SYSTEMD: '1' }) };
    const res = runPartScript(sourceRoot, partId, 'check', projectDir, { env: checkEnv, interactive: false });
    partChecks.push({ part: partId, ...res });
    const lines = res.output ? res.output.split(/\r?\n/).filter(Boolean) : [];
    if (res.status === 0) {
      add('ok', `${partId} part`, lines.join(' | ') || 'OK');
    } else {
      add('missing', `${partId} part`, lines.join(' | ') || `check exited with code ${res.status}`);
    }
  }

  const ok = items.every(i => i.level !== 'missing');
  return { ok, projectDir, platform: host, parts, providers, items, partChecks };
}

export function formatCheckReport(report) {
  const tag = { ok: '[OK]     ', warn: '[WARN]   ', info: '[INFO]   ', missing: '[MISSING]' };
  const lines = [`Night Shift check for ${report.projectDir}`, ''];
  for (const item of report.items) {
    lines.push(`${tag[item.level] ?? '[INFO]   '} ${item.area}: ${item.detail}`);
  }
  lines.push('');
  lines.push(report.ok
    ? 'Result: ready.'
    : 'Result: missing required item(s) above.');
  return lines.join('\n');
}
