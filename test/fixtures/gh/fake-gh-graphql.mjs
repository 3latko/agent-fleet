#!/usr/bin/env node
// Fake `gh api graphql` that replays the JSON fixtures next to it. Not for ci-wait (see ../fake-gh.mjs).
// Env: FAKE_GH_MODE = logged_out | error | partial | fail_then_ok
//      FAKE_GH_STATE + FAKE_GH_FAILS (fail_then_ok: fail the first N calls, counted in the state file)
//      FAKE_GH_LOG (append each call's argv as one JSON line)
//      FAKE_GH_REMAINING / FAKE_GH_RESET_AT (override the rateLimit block)
import { readFileSync, appendFileSync, existsSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = dirname(fileURLToPath(import.meta.url));
const load = (f) => JSON.parse(readFileSync(join(dir, f), 'utf8'));
const argv = process.argv.slice(2);
if (process.env.FAKE_GH_LOG) appendFileSync(process.env.FAKE_GH_LOG, JSON.stringify(argv) + '\n');

const fail = (msg) => {
  process.stderr.write(msg + '\n');
  process.exit(1);
};

const mode = process.env.FAKE_GH_MODE || '';
if (mode === 'logged_out') fail('To get started with GitHub CLI, please run:  gh auth login');
if (mode === 'error') fail('gh: something unexpected broke');
if (mode === 'fail_then_ok') {
  const state = process.env.FAKE_GH_STATE;
  const n = existsSync(state) ? Number(readFileSync(state, 'utf8')) : 0;
  writeFileSync(state, String(n + 1));
  if (n < Number(process.env.FAKE_GH_FAILS || 1)) fail('gh: something unexpected broke');
}

if (argv[0] !== 'api' || argv[1] !== 'graphql' || argv[2] !== '-f' || !argv[3]?.startsWith('query=')) fail('fake gh: unexpected arguments');
const query = argv[3].slice('query='.length);
if (/\bmutation\b/.test(query)) fail('fake gh: mutations are not allowed');

const rateLimit = {
  remaining: Number(process.env.FAKE_GH_REMAINING ?? 4900),
  resetAt: process.env.FAKE_GH_RESET_AT || '2026-12-18T12:00:00Z',
  cost: 1,
};

function pick(file) {
  const nodes = load(file);
  const re = /(\w+): repository\(owner: "([^"]+)", name: "([^"]+)"\) \{ pullRequest\(number: (\d+)\)/g;
  const data = { rateLimit };
  const errors = [];
  let first = true;
  for (const [, alias, owner, name, number] of query.matchAll(re)) {
    const node = nodes.find((n) => n.repository.nameWithOwner === `${owner}/${name}` && n.number === Number(number));
    if (mode === 'partial' && first) {
      data[alias] = { pullRequest: null };
      errors.push({ type: 'NOT_FOUND', path: [alias, 'pullRequest'], message: `Could not resolve to a PullRequest with the number of ${number}.` });
    } else {
      data[alias] = { pullRequest: node || null };
    }
    first = false;
  }
  return { data, errors };
}

let body;
if (query.includes('search(')) {
  const s = load('search.json');
  body = { data: { ...s.data, rateLimit } };
} else if (query.includes('trailerCommits')) {
  body = pick('linked.json');
} else if (query.includes('pullRequest(')) {
  body = pick('details.json');
} else fail('fake gh: unknown query');

if (body.errors?.length) {
  process.stdout.write(JSON.stringify(body));
  fail(`gh: ${body.errors[0].message}`);
}
if (body.errors) delete body.errors;
process.stdout.write(JSON.stringify(body));
