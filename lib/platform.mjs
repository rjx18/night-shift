// Cross-platform host detection, paths, and safe file helpers for Night Shift.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

export function detectPlatform(opts = {}) {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  let procVersion = opts.procVersion;
  if (procVersion === undefined && platform === 'linux') {
    try {
      procVersion = readFileSync('/proc/version', 'utf8');
    } catch {
      procVersion = '';
    }
  }
  const isWsl = platform === 'linux' && (Boolean(env.WSL_DISTRO_NAME || env.WSL_INTEROP) || /microsoft/i.test(procVersion ?? ''));
  const isMac = platform === 'darwin';
  const isLinux = platform === 'linux';

  let systemdActive = opts.systemdActive;
  if (systemdActive === undefined) {
    systemdActive = isLinux && existsSync('/run/systemd/system');
  }

  let label = platform;
  if (isWsl) label = systemdActive ? 'Ubuntu/Linux on WSL (systemd on)' : 'Ubuntu/Linux on WSL (systemd off)';
  else if (isLinux) label = systemdActive ? 'Linux (systemd on)' : 'Linux (systemd off)';
  else if (isMac) label = 'macOS';

  return { platform, isLinux, isWsl, isMac, systemdActive, label };
}

export function commandExists(name, env = process.env) {
  const pathVal = env.PATH ?? '';
  for (const dir of pathVal.split(':').filter(Boolean)) {
    const candidate = join(dir, name);
    try {
      const st = statSync(candidate);
      if (st.isFile() && (st.mode & 0o111) !== 0) return candidate;
    } catch {
      // Not here.
    }
  }
  return null;
}

export function nodeVersionInfo(version = process.versions.node) {
  const [major = 0, minor = 0, patch = 0] = String(version).split('.').map(Number);
  const ok = major > 22 || (major === 22 && minor >= 18);
  return { version, major, minor, patch, ok };
}

export function xdgStateHome(env = process.env) {
  const home = env.HOME || homedir();
  return env.XDG_STATE_HOME ? resolve(env.XDG_STATE_HOME) : join(home, '.local', 'state');
}

export function xdgConfigHome(env = process.env) {
  const home = env.HOME || homedir();
  return env.XDG_CONFIG_HOME ? resolve(env.XDG_CONFIG_HOME) : join(home, '.config');
}

export function projectId(projectDir) {
  const abs = resolve(projectDir);
  return createHash('sha256').update(abs).digest('hex').slice(0, 16);
}

export function sha256Buffer(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

export function sha256File(filePath) {
  return sha256Buffer(readFileSync(filePath));
}

export function atomicWriteFile(filePath, content, mode = 0o644) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  writeFileSync(tmp, content, { mode });
  renameSync(tmp, filePath);
}

export function findGitCommonDir(projectDir) {
  try {
    const out = execFileSync('git', ['rev-parse', '--git-common-dir'], {
      cwd: projectDir, encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return out ? resolve(projectDir, out) : null;
  } catch {
    return null;
  }
}

export function paceStateDir(projectDir) {
  const common = findGitCommonDir(projectDir);
  return common ? resolve(common, 'production-pace') : resolve(projectDir, '.night-shift', 'pace');
}
