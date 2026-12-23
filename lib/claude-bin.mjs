// Finds the `claude` program. It is often not on PATH: the desktop app ships its own copy, and a
// board started from a plain terminal has no CLAUDE_CODE_EXECPATH either. Looked up at each use,
// because the app's path changes when the app updates.
import { accessSync, statSync, readdirSync, constants } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';
import { homedir } from 'node:os';

const SYSTEM_DIRS = ['/opt/homebrew/bin', '/usr/local/bin'];
const APP_BINARY = ['claude.app', 'Contents', 'MacOS', 'claude'];

function runnable(file) {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

function list(dir) {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

function mtime(file) {
  try {
    return statSync(file).mtimeMs;
  } catch {
    return 0;
  }
}

// The desktop app's own copies. These folders are not documented and may change.
function appCopies(home) {
  const base = join(home, 'Library', 'Application Support', 'Claude');
  const found = [];
  // claude-code/<version>/<build>/, skipping a download the app has not verified yet
  const versions = list(join(base, 'claude-code')).filter((v) => /^\d+(\.\d+)*$/.test(v));
  for (const v of versions.sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))) {
    for (const build of list(join(base, 'claude-code', v))) {
      const dir = join(base, 'claude-code', v, build);
      if (list(dir).includes('.verified')) found.push(join(dir, ...APP_BINARY));
    }
  }
  const slots = ['a', 'b'].map((s) => join(base, 'claude-code-fixed', s, ...APP_BINARY));
  return [...found, ...slots.sort((a, b) => mtime(b) - mtime(a))];
}

// FLEET_CLAUDE wins as given. Returns null when nothing is found.
export function findClaude({ env = process.env, home = homedir(), platform = process.platform, systemDirs = SYSTEM_DIRS } = {}) {
  if (env.FLEET_CLAUDE) return env.FLEET_CLAUDE;
  const name = platform === 'win32' ? 'claude.exe' : 'claude';
  const candidates = [
    env.CLAUDE_CODE_EXECPATH,
    // a relative PATH entry would depend on the folder the board was started in
    ...String(env.PATH ?? '').split(delimiter).filter(isAbsolute).map((d) => join(d, name)),
    ...[join(home, '.local', 'bin'), join(home, '.claude', 'local'), ...systemDirs].map((d) => join(d, name)),
    ...(platform === 'darwin' ? appCopies(home) : []),
  ];
  return candidates.find((c) => c && runnable(c)) ?? null;
}
