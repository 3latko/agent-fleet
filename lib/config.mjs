import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fleetHome } from './paths.mjs';

export const DEFAULT_CONFIG = {
  port: 8790,
  staleSeconds: 180,
  defaultAnswerMode: 'editor',
  github: {
    enabled: true,
    hosts: ['github.com'],
    pollSeconds: 90,
    teamScanMinutes: 5,
    maxTeamRepos: 25,
    staleDays: 14,
    orgs: [],
    ignoreLogins: [],
    ghPath: null,
    linkedDays: 7,
    notify: false,
  },
  parallel: { enabled: true, maxAgents: 3, maxAgentsByRepo: {}, hotFiles: [] },
  prices: {},
  budget: { runUsd: null, sessionUsd: null, notify: false },
};

const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

export function deepMerge(base, over) {
  if (!isPlain(base) || !isPlain(over)) return over === undefined ? base : over;
  const out = { ...base };
  for (const [k, v] of Object.entries(over)) {
    out[k] = isPlain(v) && isPlain(base[k]) ? deepMerge(base[k], v) : v;
  }
  return out;
}

export function configPath() {
  return join(fleetHome(), 'config.json');
}

export function loadConfig() {
  const file = configPath();
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return structuredClone(DEFAULT_CONFIG);
    throw new Error(`cannot read ${file}: ${e.message}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    throw new Error(`invalid JSON in ${file}: ${e.message}`);
  }
  if (!isPlain(parsed)) throw new Error(`invalid config in ${file}: expected a JSON object`);
  return deepMerge(structuredClone(DEFAULT_CONFIG), parsed);
}
