import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, openSync, closeSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../config.mjs';
import { isRunId } from '../runid.mjs';
import { runDir } from '../paths.mjs';

export const summary = 'wait for a pull request\'s CI checks (exit 0 pass, 1 fail, 2 pending, 3 error)';

const USAGE = 'usage: fleet ci-wait <pr> [--repo o/r] [--run id] [--max-minutes 9] [--fail-fast]';
const APPEAR_TRIES = 3;
const APPEAR_GAP_SEC = 30;
const KILL_GRACE_SEC = 5;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function parseArgs(args) {
  const o = { pr: null, repo: null, run: null, maxMinutes: 9, failFast: false, help: false };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--help' || a === '-h') o.help = true;
    else if (a === '--fail-fast') o.failFast = true;
    else if (a === '--repo' || a === '--run' || a === '--max-minutes') {
      const v = args[++i];
      if (v === undefined) throw new Error(`${a} needs a value`);
      if (a === '--repo') o.repo = v;
      else if (a === '--run') o.run = v;
      else {
        o.maxMinutes = Number(v);
        if (!Number.isFinite(o.maxMinutes) || o.maxMinutes < 0) throw new Error('--max-minutes must be a number');
      }
    } else if (a.startsWith('-')) throw new Error(`unknown flag ${a}`);
    else if (o.pr === null) o.pr = a;
    else throw new Error(`unexpected argument ${a}`);
  }
  return o;
}

function waitScale() {
  const raw = process.env.FLEET_WAIT_SEC;
  if (raw === undefined || raw === '') return 1;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : 1;
}

// Returns an array of checks, or null when gh itself failed (error holds why).
function queryChecks(gh, o) {
  const args = ['pr', 'checks', o.pr, '--json', 'name,bucket,link', ...(o.repo ? ['--repo', o.repo] : [])];
  const r = spawnSync(gh, args, { encoding: 'utf8', timeout: 30000 });
  if (r.error) return { error: r.error };
  const out = (r.stdout || '').trim();
  if (out) {
    try {
      const list = JSON.parse(out);
      if (Array.isArray(list)) return { checks: list };
    } catch {
      // fall through to the error below
    }
  }
  // gh exits non-zero with "no checks reported" while none exist yet.
  if (/no checks reported/i.test(r.stderr || '')) return { checks: [] };
  return { error: new Error((r.stderr || 'gh pr checks failed').trim().split('\n')[0]) };
}

function classify(checks) {
  const failed = checks.filter((c) => c.bucket === 'fail' || c.bucket === 'cancel');
  const pending = checks.filter((c) => c.bucket === 'pending');
  const passed = checks.length - failed.length - pending.length;
  const result = failed.length ? 'fail' : pending.length ? 'pending' : 'pass';
  return { result, passed, failed, pending };
}

function watch(gh, o, logFile, maxMs, graceMs) {
  return new Promise((resolve) => {
    const args = ['pr', 'checks', o.pr, '--watch', '--interval', '60', ...(o.failFast ? ['--fail-fast'] : []), ...(o.repo ? ['--repo', o.repo] : [])];
    const fd = openSync(logFile, 'w');
    let child;
    try {
      child = spawn(gh, args, { stdio: ['ignore', fd, fd] });
    } catch (e) {
      closeSync(fd);
      resolve({ error: e });
      return;
    }
    let timedOut = false;
    let closed = false;
    let killTimer = null;
    const killChild = () => {
      if (!closed) child.kill('SIGKILL');
    };
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      killTimer = setTimeout(killChild, graceMs);
    }, maxMs);
    const onSignal = (sig) => {
      killChild();
      process.removeListener(sig, onSignal);
      process.kill(process.pid, sig);
    };
    const onSigterm = () => onSignal('SIGTERM');
    const onSigint = () => onSignal('SIGINT');
    process.on('SIGTERM', onSigterm);
    process.on('SIGINT', onSigint);
    process.on('exit', killChild);
    const cleanup = () => {
      closed = true;
      clearTimeout(timer);
      clearTimeout(killTimer);
      process.removeListener('SIGTERM', onSigterm);
      process.removeListener('SIGINT', onSigint);
      process.removeListener('exit', killChild);
    };
    child.on('error', (e) => {
      cleanup();
      closeSync(fd);
      resolve({ error: e });
    });
    child.on('close', () => {
      cleanup();
      closeSync(fd);
      resolve({ timedOut });
    });
  });
}

async function journal(runId, fields) {
  try {
    const mod = await import('../journal.mjs');
    mod.appendEvent(runId, 'ci', fields, {});
  } catch (e) {
    const missing = e.code === 'ERR_MODULE_NOT_FOUND' && String(e.message).includes('journal.mjs');
    process.stdout.write(`warning: not journaled (${missing ? 'journal not available yet' : e.message})\n`);
  }
}

export async function main(args) {
  let o;
  try {
    o = parseArgs(args);
  } catch (e) {
    process.stderr.write(`fleet ci-wait: ${e.message}\n${USAGE}\n`);
    return 3;
  }
  if (o.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  if (!o.pr) {
    process.stderr.write(`fleet ci-wait: missing <pr>\n${USAGE}\n`);
    return 3;
  }

  if (o.run && (!isRunId(o.run) || !existsSync(runDir(o.run)))) {
    process.stdout.write(`ci-wait: error: no such run ${o.run}\n`);
    return 3;
  }

  let config = {};
  try {
    config = loadConfig();
  } catch {
    // an unreadable config falls back to `gh` on PATH
  }
  const gh = process.env.FLEET_GH || config.github?.ghPath || 'gh';
  const scale = waitScale();
  const label = `PR ${o.pr}${o.repo ? ` (${o.repo})` : ''}`;

  const finish = async (code, lines, fields) => {
    process.stdout.write(lines.slice(0, 6).join('\n') + '\n');
    if (o.run && fields) await journal(o.run, { pr: o.pr, repo: o.repo, ...fields });
    return code;
  };

  // Wait for checks to appear.
  let checks = [];
  for (let i = 0; i < APPEAR_TRIES; i++) {
    const q = queryChecks(gh, o);
    if (q.error) {
      const msg = q.error.code === 'ENOENT' ? `gh not found (${gh}); install the GitHub CLI` : q.error.message;
      return finish(3, [`ci-wait: error: ${msg}`], { result: 'error', note: msg });
    }
    checks = q.checks;
    if (checks.length) break;
    if (i < APPEAR_TRIES - 1) await sleep(APPEAR_GAP_SEC * 1000 * scale);
  }
  if (!checks.length) {
    const msg = `no checks appeared on ${label} after ${APPEAR_TRIES} tries`;
    return finish(3, [`ci-wait: error: ${msg}`], { result: 'error', note: msg });
  }

  // Watch into a log, killed at the maximum.
  const logFile = join(mkdtempSync(join(tmpdir(), 'fleet-ci-')), 'watch.log');
  const w = await watch(gh, o, logFile, o.maxMinutes * 60 * 1000 * scale, KILL_GRACE_SEC * 1000 * scale);
  if (w.error) {
    return finish(3, [`ci-wait: error: ${w.error.message}`], { result: 'error', note: w.error.message });
  }

  const q = queryChecks(gh, o);
  if (q.error) return finish(3, [`ci-wait: error: ${q.error.message}`], { result: 'error', note: q.error.message });
  const c = classify(q.checks);
  const fields = {
    result: c.result,
    passed: c.passed,
    failed: c.failed.map((x) => x.name),
    pending: c.pending.map((x) => x.name),
  };
  const lines = [`ci-wait: ${c.result} for ${label}: ${c.passed} passed, ${c.failed.length} failed, ${c.pending.length} pending`];
  for (const f of c.failed.slice(0, 3)) lines.push(`failed: ${f.name}${f.link ? ` ${f.link}` : ''}`);
  if (c.failed.length > 3) lines.push(`... and ${c.failed.length - 3} more failed`);
  if (c.result === 'pending') {
    lines.push(`still pending after ${o.maxMinutes} min: ${c.pending.slice(0, 3).map((x) => x.name).join(', ')}`);
  }
  if (c.result !== 'pass') lines.push(`log: ${logFile}`);
  return finish(c.result === 'pass' ? 0 : c.result === 'fail' ? 1 : 2, lines, fields);
}
