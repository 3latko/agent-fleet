// GitHub poller: reads PRs through `gh api graphql` (queries only) and keeps <home>/prs.json.
import { execFile } from 'node:child_process';
import { readFileSync, writeFileSync, renameSync, chmodSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { SECRET_FILE_MODE } from '../../lib/paths.mjs';
import { SEARCH_QUERY, detailsQuery, linkedQuery, MAX_BATCH } from './queries.mjs';

const HOST = 'github.com';
const REFRESH_MIN_MS = 30_000;
const RATE_LOW = 50;
const RATE_GRACE_MS = 5000;
const URL_RE = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/(\d+)(?:[/?#].*)?$/;

// Delay after `failures` consecutive failures: poll, 2x, 4x, then 10x (90 s → 3 → 6 → 15 min), staying at the cap.
export function nextDelay(failures, config = {}) {
  const base = (config.github?.pollSeconds ?? 90) * 1000;
  if (!failures) return base;
  return base * [1, 2, 4, 10][Math.min(failures - 1, 3)];
}

export function parsePrUrl(url) {
  const m = URL_RE.exec(String(url || ''));
  return m ? { owner: m[1], name: m[2], number: Number(m[3]) } : null;
}

const keyOf = (r) => `${r.owner}/${r.name}#${r.number}`;

// The `gh` to run, as {cmd, args}: the given one, else FLEET_GH, then config.github.ghPath, then `gh`.
export function ghCommand(config, gh) {
  const spec = gh ?? process.env.FLEET_GH ?? config?.github?.ghPath ?? 'gh';
  return typeof spec === 'string' ? { cmd: spec, args: [] } : { cmd: spec.cmd, args: spec.args ?? [] };
}

class GhError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function shortMessage(text) {
  const line = String(text || '').trim().split('\n')[0] || 'gh failed';
  return line
    .replace(/\b(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]+/g, '[redacted]')
    .replace(/\b[A-Fa-f0-9]{40}\b/g, '[redacted]')
    .replace(/(token|authorization:?)\s+\S+/gi, '$1 [redacted]')
    .slice(0, 200);
}

function classify(text, code) {
  if (/auth login|not logged in|authentication|HTTP 401/i.test(text)) return 'logged_out';
  if (/ENOTFOUND|ECONNREFUSED|ETIMEDOUT|could not resolve host/i.test(`${text} ${code || ''}`)) return 'offline';
  if (/RATE_LIMITED|rate limit/i.test(text)) return 'rate_limited';
  return 'error';
}

function loadJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function abortableSleep() {
  let timer = null;
  let wake = null;
  return {
    sleep: (ms) =>
      new Promise((resolve) => {
        wake = resolve;
        timer = setTimeout(resolve, ms);
        timer.unref?.();
      }),
    cancel() {
      clearTimeout(timer);
      wake?.();
    },
  };
}

/**
 * gh: a binary path (string) or `{cmd, args}`, where args go before `api graphql ...`
 *     (tests pass `{cmd: process.execPath, args: [fakeScript]}`). Default: FLEET_GH, then
 *     config.github.ghPath, then `gh`.
 * linkedUrls: () => string[] of PR URLs an agent touched in the last github.linkedDays days.
 * onUpdate(result) runs after every poll. sleep(ms) is injectable for tests.
 * Result: {status, me, fetchedAt (ISO), rateLimit, prs: [node + host], error?}
 * status: ok | logged_out | offline | rate_limited | no_gh | error | off
 */
export function createPoller({ config, home, now = Date.now, gh, linkedUrls = () => [], onUpdate = () => {}, sleep } = {}) {
  const github = config?.github ?? {};
  const disabled = process.env.FLEET_GITHUB === 'off' || github.enabled === false;
  const { cmd, args: ghPrefix } = ghCommand(config, gh);
  const file = join(home, 'prs.json');
  const timers = sleep ? null : abortableSleep();
  const wait = sleep ?? timers.sleep;

  let last = disabled ? { status: 'off', prs: [] } : null;
  let failures = 0;
  let waitMs = nextDelay(0, config);
  let running = false;
  let inflight = null;
  let lastRefreshAt = -Infinity;

  function runGh(query) {
    return new Promise((resolve, reject) => {
      execFile(cmd, [...ghPrefix, 'api', 'graphql', '-f', `query=${query}`], { timeout: 30000, maxBuffer: 20 * 1024 * 1024 }, (err, stdout, stderr) => {
        if (err?.code === 'ENOENT') return reject(new GhError('no_gh', 'gh is not installed or not on PATH'));
        let body = null;
        try {
          body = JSON.parse(stdout);
        } catch {
          // not JSON: handled below
        }
        const errors = body?.errors;
        if (body?.data && !errors?.some((e) => e.type === 'RATE_LIMITED')) return resolve(body.data); // partial errors keep their data
        if (errors?.length) {
          const text = errors.map((e) => `${e.type || ''} ${e.message || ''}`).join('; ');
          return reject(new GhError(classify(text), shortMessage(text)));
        }
        if (err) {
          const text = `${stderr || ''} ${err.message || ''}`;
          return reject(new GhError(classify(text, err.code), shortMessage(stderr || err.message)));
        }
        reject(new GhError('error', 'gh returned no data'));
      });
    });
  }

  async function fetchBatches(refs, build) {
    const nodes = [];
    let rateLimit = null;
    for (let i = 0; i < refs.length; i += MAX_BATCH) {
      const data = await runGh(build(refs.slice(i, i + MAX_BATCH)));
      rateLimit = data.rateLimit ?? rateLimit;
      for (const [alias, v] of Object.entries(data)) {
        if (/^r\d+$/.test(alias) && v?.pullRequest) nodes.push({ ...v.pullRequest, host: HOST });
      }
    }
    return { nodes, rateLimit };
  }

  async function poll() {
    const search = await runGh(SEARCH_QUERY);
    let rateLimit = search.rateLimit ?? null;
    const me = search.viewer?.login ?? null;
    const found = new Map();
    for (const alias of ['mine', 'requested', 'reviewed', 'involves']) {
      for (const n of search[alias]?.nodes ?? []) {
        const ref = parsePrUrl(n?.url);
        if (ref) found.set(keyOf(ref), ref);
      }
    }
    if (rateLimit && rateLimit.remaining < RATE_LOW) return { me, rateLimit, prs: null };

    const linked = new Map();
    for (const u of linkedUrls() ?? []) {
      const ref = parsePrUrl(u);
      if (ref) linked.set(keyOf(ref), ref);
    }
    const plain = [...found].filter(([k]) => !linked.has(k)).map(([, r]) => r);
    const withTrailers = [...linked.values()];

    const a = await fetchBatches(plain, detailsQuery);
    const b = await fetchBatches(withTrailers, linkedQuery);
    rateLimit = b.rateLimit ?? a.rateLimit ?? rateLimit;
    return { me, rateLimit, prs: [...a.nodes, ...b.nodes] };
  }

  function persist(result) {
    try {
      mkdirSync(home, { recursive: true, mode: 0o700 });
      const tmp = `${file}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(result), { mode: SECRET_FILE_MODE });
      chmodSync(tmp, SECRET_FILE_MODE);
      renameSync(tmp, file);
    } catch (e) {
      rmSync(`${file}.${process.pid}.tmp`, { force: true });
      return e;
    }
    return null;
  }

  async function cycle() {
    const fetchedAt = new Date(now()).toISOString();
    const prev = last ?? { prs: [] };
    let result;
    try {
      const r = await poll();
      const low = r.rateLimit && r.rateLimit.remaining < RATE_LOW;
      if (low) {
        const resetMs = Date.parse(r.rateLimit.resetAt) + RATE_GRACE_MS - now();
        waitMs = Math.max(resetMs, 1000);
        result = { ...prev, status: 'rate_limited', me: r.me ?? prev.me ?? null, rateLimit: r.rateLimit, prs: r.prs ?? prev.prs ?? [], fetchedAt };
        if (!r.prs) result.error = 'rate limit nearly used up; waiting for reset';
      } else {
        failures = 0;
        waitMs = nextDelay(0, config);
        result = { status: 'ok', me: r.me, fetchedAt, rateLimit: r.rateLimit, prs: r.prs };
      }
    } catch (e) {
      failures += 1;
      waitMs = nextDelay(failures, config);
      const status = e instanceof GhError ? e.status : 'error';
      result = { ...prev, prs: prev.prs ?? [], status, error: e instanceof GhError ? e.message : shortMessage(e?.message), fetchedAt };
    }
    last = result;
    persist(result);
    try {
      onUpdate(result);
    } catch {
      // a broken listener must not stop the poller
    }
    return result;
  }

  function pollOnce() {
    if (disabled) return Promise.resolve(last);
    inflight ??= cycle().finally(() => {
      inflight = null;
    });
    return inflight;
  }

  return {
    pollOnce,
    current: () => last ?? { status: 'ok', prs: [], fetchedAt: null },
    // Starts a poll unless one ran for a refresh in the last 30 s. `done` resolves with the result.
    refresh() {
      if (disabled) return { ok: false, reason: 'off' };
      const wait = lastRefreshAt + REFRESH_MIN_MS - now();
      if (wait > 0) return { ok: false, retryInSec: Math.ceil(wait / 1000) };
      lastRefreshAt = now();
      return { ok: true, done: pollOnce() };
    },
    start() {
      if (disabled || running) return;
      running = true;
      const stored = loadJson(file);
      if (stored && Array.isArray(stored.prs)) last = stored;
      (async () => {
        while (running) {
          await pollOnce();
          if (!running) break;
          await wait(waitMs);
        }
      })();
    },
    stop() {
      running = false;
      timers?.cancel();
    },
  };
}
