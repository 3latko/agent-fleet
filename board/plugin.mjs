// Is the installed agent-fleet plugin behind the default branch on GitHub, and updating it.
// Claude Code's files are only read; the update itself runs through `claude plugin`.
import { execFile } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { findClaude } from '../lib/claude-bin.mjs';
import { scrub } from '../lib/scrub.mjs';
import { ghCommand, shortMessage } from './github/poll.mjs';

export const MARKETPLACE = 'agent-fleet';
export const PLUGIN_ID = 'agent-fleet@agent-fleet';
export const CHECK_MS = 60 * 60 * 1000;
export const RETRY_MS = 10 * 60 * 1000;
export const STEP_TIMEOUT_MS = 180_000;
// Fixed: nothing from a request ever reaches these.
export const STEPS = [
  ['plugin', 'marketplace', 'update', MARKETPLACE],
  ['plugin', 'update', PLUGIN_ID, '--scope', 'user'],
];

const HERE = dirname(fileURLToPath(import.meta.url));
const SHA = /^[0-9a-f]{40}$/i;
const REPO = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/;
const short = (sha) => sha.slice(0, 12);

function readJson(file) {
  try {
    return { value: JSON.parse(readFileSync(file, 'utf8')) };
  } catch (e) {
    return e.code === 'ENOENT' ? { missing: true } : { broken: true };
  }
}

// The installed user-scope copy and the GitHub repo it comes from, or {state, reason} when there is
// nothing to compare.
export function readInstalled(configDir) {
  const file = readJson(join(configDir, 'plugins', 'installed_plugins.json'));
  if (file.broken) return { state: 'unknown', reason: 'cannot read installed_plugins.json' };
  const entries = file.value?.plugins?.[PLUGIN_ID];
  if (!Array.isArray(entries) || !entries.length) return { state: 'not_installed' };
  const mine = entries.find((e) => e?.scope === 'user');
  if (!mine) return { state: 'unknown', reason: 'installed for one project only; update it there' };
  if (!SHA.test(mine.gitCommitSha)) return { state: 'unknown', reason: 'no commit recorded for the installed copy' };
  const source = readJson(join(configDir, 'plugins', 'known_marketplaces.json')).value?.[MARKETPLACE]?.source;
  if (source?.source !== 'github' || !REPO.test(source.repo)) return { state: 'unknown', reason: 'not installed from GitHub' };
  if (source.ref) return { state: 'unknown', reason: 'the marketplace is pinned to a branch or tag' };
  return { sha: mine.gitCommitSha.toLowerCase(), repo: source.repo };
}

// The short error to show for a failed `claude` run.
export function failureText(err, stdout, stderr) {
  if (err.killed) return `claude timed out after ${STEP_TIMEOUT_MS / 1000} s`;
  const all = `${stdout}\n${stderr}`;
  const mark = all.indexOf('✘');
  const lines = String(stderr || stdout).trim().split('\n');
  const text = mark >= 0 ? all.slice(mark) : lines[lines.length - 1] || err.message;
  const clean = scrub(text)
    .replace(/\/\/[^/\s@]+@/g, '//')
    .replaceAll(homedir(), '~')
    .replace(/\s+/g, ' ')
    .trim();
  return clean.length > 200 ? clean.slice(0, 199) + '…' : clean;
}

function isUnder(path, root) {
  try {
    return realpathSync(path).startsWith(realpathSync(root) + sep);
  } catch {
    return false;
  }
}

// gh: as for the PR poller. claude: () => path or null. boardDir: where this board's code is.
export function createPluginCheck({ config, now = Date.now, env = process.env, gh, claude = () => findClaude({ env }), boardDir = HERE } = {}) {
  const configDir = env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
  const off = () => env.FLEET_GITHUB === 'off' || config?.github?.enabled === false;
  const { cmd, args: ghPrefix } = ghCommand(config, gh);
  let checked = null; // {sha, repo, at, latest?, error?}
  let checking = null;
  let updating = false;
  let lastError = null;
  let updated = null; // {sha, restartBoard}

  function headOf(repo) {
    const [, owner, name] = REPO.exec(repo);
    const query = `query { repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) { defaultBranchRef { target { oid } } } }`;
    return new Promise((resolve, reject) => {
      execFile(cmd, [...ghPrefix, 'api', 'graphql', '--hostname', 'github.com', '-f', `query=${query}`], { env, timeout: 30000 }, (err, stdout, stderr) => {
        if (err?.code === 'ENOENT') return reject(new Error('gh is not installed or not on PATH'));
        if (err) return reject(new Error(shortMessage(stderr || err.message).replaceAll(homedir(), '~')));
        let oid = null;
        try {
          oid = JSON.parse(stdout)?.data?.repository?.defaultBranchRef?.target?.oid;
        } catch {
          // not JSON: handled below
        }
        if (SHA.test(oid)) resolve(oid.toLowerCase());
        else reject(new Error('GitHub returned no commit'));
      });
    });
  }

  // Cached; asked again when old, or when the installed copy changed since.
  function check(installed, force = false) {
    const fresh =
      checked && checked.sha === installed.sha && checked.repo === installed.repo && now() - checked.at < (checked.error ? RETRY_MS : CHECK_MS);
    if (fresh && !force) return Promise.resolve(checked);
    checking ??= headOf(installed.repo)
      .then(
        (latest) => ({ latest }),
        (e) => ({ error: e.message }),
      )
      .then((r) => {
        checked = { ...r, sha: installed.sha, repo: installed.repo, at: now() };
        checking = null;
        return checked;
      });
    return checking;
  }

  async function status() {
    const installed = readInstalled(configDir);
    if (!installed.sha) return updating ? { state: 'updating' } : installed;
    const base = { installed: short(installed.sha) };
    if (updating) return { state: 'updating', ...base };
    const done = updated?.sha === installed.sha ? { updated: true, restartBoard: updated.restartBoard } : {};
    if (off()) return { state: 'off', ...base };
    const head = await check(installed);
    if (head.error) return { state: 'unknown', ...base, ...done, reason: head.error };
    const current = head.latest === installed.sha;
    if (current) lastError = null;
    return {
      state: current ? 'current' : 'outdated',
      ...base,
      latest: short(head.latest),
      ...done,
      ...(lastError ? { error: lastError } : {}),
    };
  }

  function run(bin, args) {
    return new Promise((resolve, reject) => {
      // cwd: the home folder, so no project's settings apply to the update
      const options = { cwd: homedir(), env: { ...env, FLEET_CHILD: '1' }, timeout: STEP_TIMEOUT_MS, killSignal: 'SIGKILL', maxBuffer: 4 * 1024 * 1024 };
      const child = execFile(bin, args, options, (err, stdout, stderr) => {
        if (!err) return resolve();
        reject(new Error(err.code === 'ENOENT' ? 'claude not found; set FLEET_CLAUDE' : failureText(err, stdout, stderr)));
      });
      child.stdin?.end();
    });
  }

  async function apply(before) {
    const bin = claude();
    if (!bin) throw new Error('claude not found; set FLEET_CLAUDE');
    // only update after a successful refresh: with a stale marketplace it says "already latest"
    for (const args of STEPS) await run(bin, args);
    const after = readInstalled(configDir);
    if (!after.sha) throw new Error(after.reason ?? 'the plugin is not installed any more');
    const head = await check(after, true);
    // "already at the latest version" also exits 0, so look at what is really installed
    if (after.sha === before.sha && after.sha !== head.latest) throw new Error('Claude Code kept the old copy');
    updated = { sha: after.sha, restartBoard: isUnder(boardDir, join(configDir, 'plugins', 'cache')) };
  }

  return {
    status,
    // Resolves {ok, refused?, error?}; refused: nothing was run. One update at a time.
    async update() {
      if (updating) return { ok: false, refused: true, error: 'an update is already running' };
      if (off()) return { ok: false, refused: true, error: 'the plugin check is off' };
      const before = readInstalled(configDir);
      if (!before.sha) return { ok: false, refused: true, error: before.reason ?? 'the plugin is not installed' };
      updating = true;
      lastError = null;
      try {
        await apply(before);
        return { ok: true };
      } catch (e) {
        lastError = e.message;
        return { ok: false, error: e.message };
      } finally {
        updating = false;
      }
    },
  };
}
