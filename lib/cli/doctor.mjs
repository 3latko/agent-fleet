import { spawnSync } from 'node:child_process';
import { loadConfig } from '../config.mjs';
import { loadPolicy } from '../policy.mjs';

export const summary = 'check Node, gh, config, policy and the board';

const line = (status, name, note) => `${status.padEnd(4)}  ${name}: ${note}`;

function checkNode() {
  const major = Number(process.versions.node.split('.')[0]);
  return major >= 20
    ? ['ok', 'node', `v${process.versions.node}`]
    : ['fail', 'node', `v${process.versions.node}, need 20 or newer`];
}

function checkGh(config) {
  const gh = config.github?.ghPath || 'gh';
  const r = spawnSync(gh, ['auth', 'status'], { timeout: 5000, encoding: 'utf8' });
  if (r.error) {
    if (r.error.code === 'ENOENT') return ['fail', 'gh', `not found (${gh}); install the GitHub CLI`];
    if (r.error.code === 'ETIMEDOUT') return ['fail', 'gh', '`gh auth status` timed out after 5 s'];
    return ['fail', 'gh', r.error.message];
  }
  return r.status === 0
    ? ['ok', 'gh', 'installed and logged in']
    : ['fail', 'gh', 'not logged in; run `gh auth login`'];
}

function checkUrl() {
  return process.env.FLEET_URL
    ? ['ok', 'FLEET_URL', process.env.FLEET_URL]
    : ['warn', 'FLEET_URL', 'not set (note: the board and telemetry are off; fine if you did not opt in)'];
}

async function checkBoard() {
  const url = process.env.FLEET_URL;
  if (!url) return ['ok', 'board', 'skipped (FLEET_URL not set)'];
  try {
    const res = await fetch(new URL('/api/health', url), { signal: AbortSignal.timeout(3000) });
    return res.ok
      ? ['ok', 'board', `answers at ${url}`]
      : ['fail', 'board', `${url} answered HTTP ${res.status}`];
  } catch (e) {
    return ['fail', 'board', `no answer from ${url}: ${e.cause?.code ?? e.message}`];
  }
}

export async function main() {
  let config = null;
  const results = [checkNode()];
  try {
    config = loadConfig();
    results.push(['ok', 'config', 'parses']);
  } catch (e) {
    results.push(['fail', 'config', e.message]);
  }
  results.push(checkGh(config ?? {}));
  results.push(checkUrl());
  try {
    const { path } = loadPolicy(process.cwd());
    results.push(['ok', 'policy', path ? `parses (${path})` : 'none found, defaults apply']);
  } catch (e) {
    results.push(['fail', 'policy', e.message]);
  }
  results.push(await checkBoard());
  for (const r of results) console.log(line(...r));
  return results.some((r) => r[0] === 'fail') ? 1 : 0;
}
