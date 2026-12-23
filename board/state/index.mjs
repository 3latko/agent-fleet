// Board state: wraps `buildWork` with a real file reader, run-journal links and the live
// overlay (`claude agents --json`). `createState(...).get()` is cheap: it recomputes only when the
// store, a run journal or the live snapshot changed, or when 2 s passed (time-based statuses).
//
// get() → {groups, counts, links}
//   links:    {runs: {<runId>: {sessions: [sessionId], prUrl|null}}, sessions: {<sessionId>: [runId]}}
// runDetails(runId, {home, work}) → {runId, events, tree, decisions, agents} | null
import { readFileSync, readdirSync, statSync, existsSync, realpathSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { join, dirname, resolve, basename } from 'node:path';
import { buildWork } from './work.mjs';
import { isRunId } from '../../lib/runid.mjs';
import { findClaude } from '../../lib/claude-bin.mjs';

const RECOMPUTE_MS = 2000;
const CACHE_MAX = 300;

function cacheSet(map, key, val) {
  if (map.size >= CACHE_MAX && !map.has(key)) map.delete(map.keys().next().value);
  map.set(key, val);
}

export function parseJsonl(text) {
  const out = [];
  for (const l of String(text).split('\n')) {
    if (!l.trim()) continue;
    try {
      const v = JSON.parse(l);
      if (v && typeof v === 'object' && !Array.isArray(v)) out.push(v);
    } catch {
      // torn or foreign line
    }
  }
  return out;
}

function mainRepoOf(dir) {
  const dotgit = join(dir, '.git');
  let st;
  try {
    st = statSync(dotgit);
  } catch {
    return undefined;
  }
  if (st.isDirectory()) return dir;
  if (!st.isFile()) return undefined;
  try {
    const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotgit, 'utf8'));
    if (!m) return dir;
    const gitdir = resolve(dir, m[1].trim());
    let common = null;
    try {
      common = resolve(gitdir, readFileSync(join(gitdir, 'commondir'), 'utf8').trim());
    } catch {
      return dir; // a submodule: its own top folder
    }
    return basename(common) === '.git' ? dirname(common) : common;
  } catch {
    return dir;
  }
}

export function fsReader() {
  const lineCache = new Map();
  const repoCache = new Map();
  const real = (p) => {
    try {
      return realpathSync(p);
    } catch {
      return p;
    }
  };
  return {
    lines(path) {
      try {
        const st = statSync(path);
        const hit = lineCache.get(path);
        if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.lines;
        const lines = readFileSync(path, 'utf8').split('\n').filter((l) => l.trim());
        cacheSet(lineCache, path, { mtimeMs: st.mtimeMs, size: st.size, lines });
        return lines;
      } catch {
        return null;
      }
    },
    json(path) {
      try {
        return JSON.parse(readFileSync(path, 'utf8'));
      } catch {
        return null;
      }
    },
    repoOf(filePath) {
      try {
        if (typeof filePath !== 'string' || !filePath) return null;
        let start = filePath;
        try {
          if (!statSync(filePath).isDirectory()) start = dirname(filePath);
        } catch {
          start = dirname(filePath);
        }
        if (repoCache.has(start)) return repoCache.get(start);
        let found = null;
        for (let dir = start; ; dir = dirname(dir)) {
          const r = mainRepoOf(dir);
          if (r) {
            found = real(r);
            break;
          }
          if (dirname(dir) === dir) break;
        }
        cacheSet(repoCache, start, found);
        return found;
      } catch {
        return null;
      }
    },
  };
}

const lastOf = (list) => (Array.isArray(list) ? list.filter((u) => typeof u === 'string' && u).pop() : undefined);

function journalLinks(journals) {
  const runs = {};
  const sessions = {};
  const link = (runId, sid) => {
    runs[runId] ??= { sessions: [], prUrl: null };
    if (!sid) return;
    if (!runs[runId].sessions.includes(sid)) runs[runId].sessions.push(sid);
    sessions[sid] ??= [];
    if (!sessions[sid].includes(runId)) sessions[sid].push(runId);
  };
  for (const [runId, events] of journals) {
    link(runId);
    let pr = null;
    for (const e of events) {
      if ((e.kind === 'delegation' || e.kind === 'delegation_done') && typeof e.sessionId === 'string') link(runId, e.sessionId);
      if (e.kind === 'run_ended' && typeof e.prUrl === 'string' && e.prUrl) pr = e.prUrl;
      else if (e.kind === 'step' && typeof e.prUrl === 'string' && e.prUrl) pr = e.prUrl;
      else if (e.kind === 'delegation_done') pr = lastOf(e.prUrls) ?? pr;
    }
    runs[runId].prUrl = pr;
  }
  return { runs, sessions };
}

export function createState({ store, config, home, now = Date.now, reader = fsReader(), liveSource } = {}) {
  const journalCache = new Map(); // path → {mtimeMs, size, events}
  let live = null;
  let liveVersion = 0;
  let cached = null;
  let cachedAt = 0;
  let cachedKey = '';
  const liveListeners = new Set();

  function readJournals() {
    const root = join(home, 'runs');
    let names = [];
    try {
      names = readdirSync(root);
    } catch {
      return { sig: '', journals: [] };
    }
    const journals = [];
    const sigs = [];
    for (const name of names.sort()) {
      if (!isRunId(name)) continue;
      const path = join(root, name, 'journal.jsonl');
      try {
        const st = statSync(path);
        sigs.push(`${name}:${st.mtimeMs}:${st.size}`);
        let hit = journalCache.get(path);
        if (!hit || hit.mtimeMs !== st.mtimeMs || hit.size !== st.size) {
          hit = { mtimeMs: st.mtimeMs, size: st.size, events: parseJsonl(readFileSync(path, 'utf8')) };
          cacheSet(journalCache, path, hit);
        }
        journals.push([name, hit.events]);
      } catch {
        // no journal in this folder
      }
    }
    return { sig: sigs.join('|'), journals };
  }

  function get() {
    const events = store.events();
    const t = now();
    const { sig, journals } = readJournals();
    const key = `${events.length}:${events.length ? events[events.length - 1]?.ts : ''}:${liveVersion}:${sig}`;
    const lastEv = events[events.length - 1];
    if (cached && key === cachedKey && cached.lastEv === lastEv && t - cachedAt < RECOMPUTE_MS) return cached.value;
    const work = buildWork(events, { now: t, config, liveAgents: live ?? [], reader });
    const { runs, sessions } = journalLinks(journals);
    for (const g of work.groups) {
      for (const s of g.sessions) {
        for (const runId of s.runIds ?? []) {
          runs[runId] ??= { sessions: [], prUrl: null };
          if (!runs[runId].sessions.includes(s.id)) runs[runId].sessions.push(s.id);
          sessions[s.id] ??= [];
          if (!sessions[s.id].includes(runId)) sessions[s.id].push(runId);
        }
      }
    }
    const value = { groups: work.groups, counts: work.counts, links: { runs, sessions } };
    cached = { value, lastEv };
    cachedKey = key;
    cachedAt = t;
    return value;
  }

  return {
    get,
    work: () => {
      const v = get();
      return { groups: v.groups, counts: v.counts };
    },
    setLive(snapshot) {
      live = snapshot;
      liveVersion++;
      for (const fn of [...liveListeners]) {
        try {
          fn();
        } catch {
          // ignore
        }
      }
    },
    getLive: () => live,
    journals: () => readJournals().journals,
    onLive(fn) {
      liveListeners.add(fn);
      return () => liveListeners.delete(fn);
    },
    now,
    liveSource,
  };
}

// ---- live overlay ----

export function parseAgentsJson(text, takenAt) {
  let v;
  try {
    v = JSON.parse(String(text));
  } catch {
    return null;
  }
  const list = Array.isArray(v) ? v : Array.isArray(v?.agents) ? v.agents : Array.isArray(v?.sessions) ? v.sessions : Array.isArray(v?.items) ? v.items : null;
  if (!list) return null;
  const items = [];
  for (const it of list) {
    if (!it || typeof it !== 'object') continue;
    const sessionId = it.sessionId ?? it.session_id;
    if (typeof sessionId !== 'string' || !sessionId) continue;
    items.push({
      sessionId,
      name: typeof it.name === 'string' ? it.name : null,
      status: typeof it.status === 'string' ? it.status : null,
    });
  }
  return { takenAt, items };
}

function claudeAgentsSource(now) {
  return () =>
    new Promise((resolveSrc, reject) => {
      const claude = findClaude();
      if (!claude) return reject(Object.assign(new Error('claude not found'), { code: 'ENOENT' }));
      execFile(
        claude,
        ['agents', '--json'],
        { timeout: 5000, maxBuffer: 4 * 1024 * 1024, env: { ...process.env, FLEET_CHILD: '1' } },
        (err, stdout) => {
          if (err) return reject(err);
          const snap = parseAgentsJson(stdout, now());
          if (!snap) return reject(new Error('not JSON'));
          resolveSrc(snap);
        },
      );
    });
}

export function startLiveOverlay(state, { intervalMs = 15000, source } = {}) {
  const src = source ?? state.liveSource ?? claudeAgentsSource(state.now);
  let stopped = false;
  let warned = false;
  let running = false;
  async function tick() {
    if (stopped || running) return;
    running = true;
    try {
      const snap = await src();
      if (!stopped && snap && typeof snap === 'object' && Array.isArray(snap.items)) {
        state.setLive({ takenAt: snap.takenAt ?? state.now(), items: snap.items });
      }
    } catch (e) {
      if (!warned) {
        warned = true;
        process.stderr.write(`fleet board: live overlay unavailable (${e?.code ?? e?.message ?? 'error'})\n`);
      }
    } finally {
      running = false;
    }
  }
  tick();
  const timer = setInterval(tick, intervalMs);
  timer.unref?.();
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}

// ---- run details ----

const clip = (s, n = 120) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

function summarize(e) {
  switch (e.kind) {
    case 'run_started':
      return clip(`run started${e.workflow ? `: ${e.workflow}` : ''}`);
    case 'step':
      return clip(`${e.step ?? 'step'} ${e.status ?? ''}${e.note ? ` – ${e.note}` : ''}`);
    case 'delegation':
      return clip(`${e.agent ?? 'agent'}: ${e.description ?? ''}`);
    case 'delegation_done':
      return clip(`${e.agent ?? 'agent'} ${e.status ?? 'done'}`);
    case 'needs_input':
      return clip(`needs input: ${e.question ?? ''}`);
    case 'decision':
      return clip(`${e.id ?? 'decision'}: ${e.text ?? ''}`);
    case 'ci':
      return clip(`ci ${e.result ?? ''}${e.note ? ` – ${e.note}` : ''}`);
    case 'run_ended':
      return clip(`run ended: ${e.outcome ?? ''}`);
    default:
      return clip(e.kind ?? 'event');
  }
}

// Only these event kinds and fields reach the API. Old journals hold retired ones, which are
// left out; an event caused by a left-out one moves up to its parent.
const SHOWN_KINDS = new Set(['run_started', 'step', 'delegation', 'delegation_done', 'needs_input', 'decision', 'check', 'ci', 'run_ended']);
const SHOWN_FIELDS = new Set([
  'v', 'seq', 'ts', 'runId', 'kind', 'causedBy', 'workflow', 'step', 'status', 'note', 'file', 'goal', 'issue', 'repo',
  'branch', 'worktree', 'sessionId', 'cwd', 'agent', 'model', 'effort', 'description', 'toolUseId', 'agentId', 'prUrls',
  'prUrl', 'outcome', 'question', 'id', 'text', 'at', 'command', 'ok', 'exitCode', 'ms', 'pr', 'passed', 'failed',
  'pending',
]);

export function runDir(home, runId) {
  return join(home, 'runs', runId);
}

export function runDetails(runId, { home, work } = {}) {
  if (!isRunId(runId) || !home) return null;
  const dir = runDir(home, runId);
  const jpath = join(dir, 'journal.jsonl');
  if (!existsSync(jpath)) return null;
  let lines;
  try {
    lines = parseJsonl(readFileSync(jpath, 'utf8'));
  } catch {
    return null;
  }
  lines = lines.filter((e) => Number.isInteger(e.seq));
  const leftOut = new Map(lines.filter((e) => !SHOWN_KINDS.has(e.kind)).map((e) => [e.seq, e.causedBy]));
  const shownParent = (seq) => {
    let at = seq;
    while (leftOut.has(at)) {
      const up = leftOut.get(at);
      if (!(up < at)) return null;
      at = up;
    }
    return at ?? null;
  };
  lines = lines.filter((e) => SHOWN_KINDS.has(e.kind)).map((e) => ({ ...e, causedBy: shownParent(e.causedBy) }));

  const events = lines.map((e) => {
    const out = {};
    for (const [k, v] of Object.entries(e)) {
      if (!SHOWN_FIELDS.has(k)) continue;
      out[k] = v;
    }
    if (e.brief !== undefined || e.briefFile !== undefined) out.hasBrief = true;
    if (e.result !== undefined || e.resultFile !== undefined) out.hasResult = true;
    return out;
  });

  const nodes = new Map();
  for (const e of lines) nodes.set(e.seq, { seq: e.seq, kind: e.kind, ts: e.ts, summary: summarize(e), children: [] });
  const tree = [];
  for (const e of lines) {
    const node = nodes.get(e.seq);
    const parent = Number.isInteger(e.causedBy) && e.causedBy < e.seq ? nodes.get(e.causedBy) : null;
    (parent ? parent.children : tree).push(node);
  }

  const decisions = [];
  try {
    for (const l of readFileSync(join(dir, 'plan.md'), 'utf8').split('\n')) {
      if (/^\s*[-*]?\s*\**D\d+\b/.test(l)) decisions.push(l.trim());
    }
  } catch {
    // no plan.md
  }
  for (const e of lines) if (e.kind === 'decision') decisions.push(`${e.id ?? 'D?'}: ${e.text ?? ''}`.trim());

  const agentRows = new Map();
  for (const g of work?.groups ?? []) for (const s of g.sessions ?? []) for (const a of s.agents ?? []) if (a.toolUseId) agentRows.set(a.toolUseId, a);
  const done = new Map();
  for (const e of lines) if (e.kind === 'delegation_done' && e.toolUseId) done.set(e.toolUseId, e);
  const agents = lines
    .filter((e) => e.kind === 'delegation')
    .map((e) => {
      const row = agentRows.get(e.toolUseId);
      const d = done.get(e.toolUseId);
      return {
        seq: e.seq,
        agent: e.agent ?? null,
        description: e.description ?? null,
        toolUseId: e.toolUseId ?? null,
        status: row?.status ?? d?.status ?? null,
        costUsd: row?.cost?.usd ?? null,
        hasBrief: e.brief !== undefined || e.briefFile !== undefined,
        hasResult: !!d && (d.result !== undefined || d.resultFile !== undefined),
        resultSeq: d ? d.seq : null,
      };
    });

  return { runId, events, tree, decisions, agents };
}
