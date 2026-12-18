import { openSync, closeSync, writeSync, appendFileSync, readFileSync, writeFileSync, chmodSync, statSync, unlinkSync, renameSync, linkSync, existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { runDir, ensureDir, SECRET_FILE_MODE } from './paths.mjs';
import { scrub } from './scrub.mjs';
import { isRunId } from './runid.mjs';

export const LARGE_TEXT = 2000;
const LOCK_WAIT_MS = 2000;
const LOCK_STALE_MS = 10000;
const CORE = new Set(['v', 'seq', 'ts', 'runId', 'kind', 'causedBy']);

export function journalPath(runId) {
  return join(runDir(runId), 'journal.jsonl');
}

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// The lock file holds its owner's random token. A stale lock is broken by
// renaming it to a unique name (only one breaker wins the rename) and release
// only unlinks a lock that still holds our token.
export function withLock(dir, fn) {
  const lock = join(dir, 'journal.lock');
  const token = randomBytes(12).toString('hex');
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      const fd = openSync(lock, 'wx', SECRET_FILE_MODE);
      writeSync(fd, token);
      closeSync(fd);
      break;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      breakIfStale(lock, token);
      if (Date.now() > deadline) throw new Error(`journal lock busy: ${lock}`);
      sleep(5 + Math.floor(Math.random() * 10));
    }
  }
  try {
    return fn();
  } finally {
    try {
      if (readFileSync(lock, 'utf8') === token) unlinkSync(lock);
    } catch {
      // already gone
    }
  }
}

function breakIfStale(lock, token) {
  const moved = `${lock}.break-${token}`;
  try {
    if (Date.now() - statSync(lock).mtimeMs <= LOCK_STALE_MS) return;
    renameSync(lock, moved);
  } catch {
    return; // someone else released or broke it
  }
  try {
    // The lock may have been replaced by a live one between stat and rename: put it back.
    if (Date.now() - statSync(moved).mtimeMs <= LOCK_STALE_MS) {
      try {
        linkSync(moved, lock);
      } catch {
        // a newer lock already exists
      }
    }
  } catch {
    // gone
  }
  try {
    unlinkSync(moved);
  } catch {
    // gone
  }
}

function scrubDeep(v) {
  if (typeof v === 'string') return scrub(v);
  if (Array.isArray(v)) return v.map(scrubDeep);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, scrubDeep(x)]));
  return v;
}

function parseLines(text) {
  const out = [];
  for (const l of text.split('\n')) {
    if (!l.trim()) continue;
    try {
      out.push(JSON.parse(l));
    } catch {
      // skip a torn or foreign line
    }
  }
  return out;
}

export function readJournal(runId) {
  const p = journalPath(runId);
  if (!existsSync(p)) return [];
  return parseLines(readFileSync(p, 'utf8'));
}

function lastSeq(path) {
  if (!existsSync(path)) return 0;
  const events = parseLines(readFileSync(path, 'utf8'));
  return events.reduce((m, e) => (Number.isInteger(e.seq) && e.seq > m ? e.seq : m), 0);
}

function writeLarge(dir, seq, kind, key, text) {
  const sub = key === 'brief' ? 'briefs' : 'results';
  ensureDir(join(dir, sub));
  const file = join(dir, sub, `${seq}-${kind}-${key}.txt`);
  writeFileSync(file, text, { mode: SECRET_FILE_MODE });
  chmodSync(file, SECRET_FILE_MODE);
  return file;
}

// Returns the written event. Text fields over LARGE_TEXT chars move to a 0600
// file and the event keeps `<field>File` with the path instead.
export function appendEvent(runId, kind, fields = {}, { causedBy = null } = {}) {
  if (!isRunId(runId)) throw new Error(`invalid run id: ${runId}`);
  const dir = ensureDir(runDir(runId));
  const path = journalPath(runId);
  const clean = scrubDeep(fields);
  return withLock(dir, () => {
    const seq = lastSeq(path) + 1;
    const extra = {};
    for (const [k, v] of Object.entries(clean)) {
      if (CORE.has(k) || v === undefined) continue;
      if (typeof v === 'string' && v.length > LARGE_TEXT) extra[`${k}File`] = writeLarge(dir, seq, kind, k, v);
      else extra[k] = v;
    }
    const event = { v: 1, seq, ts: new Date().toISOString(), runId, kind, causedBy, ...extra };
    appendFileSync(path, JSON.stringify(event) + '\n', { mode: SECRET_FILE_MODE });
    return event;
  });
}
