import { readFileSync, existsSync } from 'node:fs';
import { join, dirname, resolve, isAbsolute } from 'node:path';
import { execFileSync } from 'node:child_process';
import { deepMerge } from './config.mjs';

export const POLICY_FILE = join('.claude', 'agent-fleet.json');

export const DEFAULT_POLICY = {
  push: 'auto',
  baseBranch: null,
  protectedBranches: ['main', 'master'],
  reviewers: { default: [], byAuthor: {} },
  commit: { style: 'conventional', subjectPattern: null },
  checks: [],
  rules: ['AGENTS.md', 'CLAUDE.md'],
  instructions: null,
  hotFiles: [],
  hardSignalPaths: [],
  parallel: { maxAgents: 3 },
};

const NESTED_KEYS = {
  reviewers: ['default', 'byAuthor'],
  commit: ['style', 'subjectPattern'],
  parallel: ['maxAgents'],
};

const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function git(cwd, args) {
  try {
    return execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'ignore'] })
      .toString()
      .trim();
  } catch {
    return null;
  }
}

function validate(raw, file) {
  if (!isPlain(raw)) throw new Error(`invalid policy in ${file}: expected a JSON object`);
  for (const key of Object.keys(raw)) {
    if (!(key in DEFAULT_POLICY)) throw new Error(`unknown key "${key}" in ${file}`);
    if (NESTED_KEYS[key] && raw[key] !== undefined) {
      if (!isPlain(raw[key])) throw new Error(`"${key}" in ${file} must be an object`);
      for (const sub of Object.keys(raw[key])) {
        if (!NESTED_KEYS[key].includes(sub)) {
          throw new Error(`unknown key "${key}.${sub}" in ${file}`);
        }
      }
    }
  }
  if (raw.push !== undefined && !['auto', 'ask'].includes(raw.push)) {
    throw new Error(`"push" in ${file} must be "auto" or "ask"`);
  }
}

// Directory where the policy is looked up, walking up to `stop`.
function findFile(start, stop) {
  let dir = resolve(start);
  for (;;) {
    const candidate = join(dir, POLICY_FILE);
    if (existsSync(candidate)) return candidate;
    if (dir === stop || dirname(dir) === dir) return null;
    dir = dirname(dir);
  }
}

export function loadPolicy(cwd = process.cwd()) {
  const top = git(cwd, ['rev-parse', '--show-toplevel']);
  let start = cwd;
  let stop = top;
  if (top) {
    const common = git(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
    if (common) {
      const mainRoot = dirname(common);
      if (resolve(mainRoot) !== resolve(top)) {
        // linked worktree: the policy of the main repo applies
        start = mainRoot;
        stop = mainRoot;
      }
    }
  }
  const path = findFile(start, stop ?? undefined);
  if (!path) return { policy: structuredClone(DEFAULT_POLICY), path: null };
  let raw;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (e) {
    throw new Error(`invalid JSON in ${path}: ${e.message}`);
  }
  validate(raw, path);
  return { policy: deepMerge(structuredClone(DEFAULT_POLICY), raw), path };
}

export function reviewersFor(policy, authorLogin) {
  const by = policy.reviewers?.byAuthor ?? {};
  if (authorLogin && Object.hasOwn(by, authorLogin)) return [...by[authorLogin]];
  return [...(policy.reviewers?.default ?? [])];
}

export function isProtected(policy, branch) {
  return (policy.protectedBranches ?? []).includes(branch);
}

export function resolveInstructions(policy, root) {
  if (!policy.instructions) return null;
  return isAbsolute(policy.instructions) ? policy.instructions : join(root, policy.instructions);
}
