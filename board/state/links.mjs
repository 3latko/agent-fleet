// PR ↔ session/run linking: pure `linkPrs(prs, {work, journals, events, now})`, no I/O.
//
// Input:  prs      summarize() output (key, repo, number, url, headRef, trailers[])
//         work     buildWork() output {groups, counts}
//         journals [[runId, journalEvents[]]]   (journal lines: kind, ts ISO, sessionId, prUrl, prUrls, repo, branch, worktree)
//         events   FleetEvents, oldest first (prompt / tool.* data: prompt, command, pr_create, git_push, pr_urls, description)
//         now      epoch ms (or Date)
// Output: {byPr, bySession, byRun}
//   byPr[pr.key]       [{sessionId|null, runId|null, agentId|null, rule, strength, ts}]  strongest first, then newest;
//                      at most one link per (sessionId, runId) pair. ts is epoch ms.
//   bySession[id]      [{key, rule, strength}]   best link per PR, strongest first
//   byRun[runId]       [{key, rule, strength}]
// A run link ({sessionId:null, runId}) is repeated for each session of that run (journal delegation sessionId or
// session.runIds) with the same rule and strength.
//
// Everything is untrusted input: bad shapes are skipped, nothing throws.

import { eventPrUrls } from '../../lib/normalize.mjs';
import { isRunId } from '../../lib/runid.mjs';

export const RULES = [
  { id: 'trailer', strength: 10, title: 'Agent-Run commit trailer' },
  { id: 'branch', strength: 9, title: 'Head branch agent/run-<id>' },
  { id: 'journal_url', strength: 8, title: 'PR URL in the run journal' },
  { id: 'prompt_url', strength: 7, title: 'PR URL in a prompt' },
  { id: 'prompt_ref', strength: 6, title: 'owner/repo#n in a prompt' },
  { id: 'pr_create', strength: 5, title: 'gh pr create printed the URL' },
  { id: 'gh_command', strength: 4, title: 'gh pr command naming the PR' },
  { id: 'git_push', strength: 3, title: 'git push of the head branch' },
  { id: 'agent_description', strength: 2, title: 'Agent call description names the PR' },
  { id: 'worktree', strength: 1, title: 'Worktree or branch name contains the head branch' },
];
const S = Object.fromEntries(RULES.map((r) => [r.id, r.strength]));

const DAY_MS = 86400000;
const MIN_REF = 6;
const URL_RE = /https?:\/\/([^/\s"'<>()]+)\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)/gi;
const REF_RE = /(?<![\w.-])([\w.-]+\/[\w.-]+)#(\d+)(?!\d)/g;
const BRANCH_RE = /^agent\/run-(.+?)(?:-t\d+)?$/;

const str = (v) => (typeof v === 'string' && v ? v : null);
const arr = (v) => (Array.isArray(v) ? v : []);
const obj = (v) => (v !== null && typeof v === 'object' && !Array.isArray(v) ? v : {});
const lc = (s) => String(s).toLowerCase();
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const base = (p) => str(p)?.replace(/\/+$/, '').split('/').pop() ?? null;

function ms(v, fallback = 0) {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (v instanceof Date) return v.getTime() || fallback;
  if (typeof v === 'string') {
    const t = Date.parse(v);
    if (Number.isFinite(t)) return t;
  }
  return fallback;
}

// 'host/owner/repo#n', lower-cased. Trailing slash, `#…` and `/files` after the number do not matter.
function urlKeys(text) {
  const out = [];
  if (typeof text !== 'string') return out;
  for (const m of text.matchAll(URL_RE)) out.push(lc(`${m[1]}/${m[2]}/${m[3]}#${m[4]}`));
  return out;
}
const urlKey = (u) => urlKeys(u)[0] ?? null;

function refKeys(text) {
  const out = [];
  if (typeof text !== 'string') return out;
  for (const m of text.matchAll(REF_RE)) out.push(lc(`${m[1]}#${m[2]}`));
  return out;
}

function prIdent(pr) {
  const p = obj(pr);
  const key = str(p.key);
  const m = key && /^([^/]+)\/(.+)#(\d+)$/.exec(key);
  const repo = str(p.repo) ?? (m ? m[2] : null);
  const number = Number.isInteger(p.number) ? p.number : m ? Number(m[3]) : null;
  if (!key || !repo || number === null) return null;
  const host = lc(str(p.host) ?? (m ? m[1] : 'github.com'));
  const repoLc = lc(repo);
  return {
    key,
    repoLc,
    name: repoLc.split('/').pop(),
    number,
    refKey: `${repoLc}#${number}`,
    urlKey: urlKey(p.url) ?? `${host}/${repoLc}#${number}`,
    headRef: str(p.headRef),
    trailers: arr(p.trailers),
  };
}

function makeStore() {
  const best = new Map(); // `${key}\0${sessionId}\0${runId}` → link
  return {
    add(key, link) {
      const k = `${key}\0${link.sessionId ?? ''}\0${link.runId ?? ''}`;
      const cur = best.get(k);
      if (!cur || link.strength > cur.strength || (link.strength === cur.strength && link.ts > cur.ts)) {
        best.set(k, { key, ...link });
      }
    },
    links: () => [...best.values()],
  };
}

const byStrength = (a, b) => b.strength - a.strength || b.ts - a.ts;

export function linkPrs(prs, opts) {
  const out = { byPr: {}, bySession: {}, byRun: {} };
  try {
    const { work, journals, events, now } = obj(opts);
    return link(arr(prs), obj(work), arr(journals), arr(events), ms(now, Date.now()), out);
  } catch {
    return out;
  }
}

function link(prs, work, journals, events, now, out) {
  const idents = prs.map(prIdent).filter(Boolean);
  const store = makeStore();

  const sessions = new Map();
  for (const g of arr(work.groups)) {
    for (const s of arr(obj(g).sessions)) if (str(obj(s).id)) sessions.set(s.id, s);
  }
  const runSessions = new Map(); // runId → Set(sessionId)
  const addRunSession = (runId, sid) => {
    if (!isRunId(runId) || !str(sid)) return;
    if (!runSessions.has(runId)) runSessions.set(runId, new Set());
    runSessions.get(runId).add(sid);
  };
  for (const s of sessions.values()) for (const r of arr(s.runIds)) addRunSession(r, s.id);

  // Journals: urls per run, plus run_started facts.
  const runUrls = new Map(); // urlKey → [{runId, ts}]
  const runFacts = []; // {runId, ts, texts[]}
  for (const entry of journals) {
    const [runId, evs] = Array.isArray(entry) ? entry : [];
    if (!isRunId(runId)) continue;
    for (const e of arr(evs)) {
      const j = obj(e);
      const ts = ms(j.ts);
      if (str(j.sessionId) && (j.kind === 'delegation' || j.kind === 'delegation_done')) addRunSession(runId, j.sessionId);
      if (j.kind === 'run_ended' || j.kind === 'delegation_done') {
        const urls = [j.prUrl, ...arr(j.prUrls)];
        for (const u of urls) {
          const k = urlKey(u);
          if (!k) continue;
          if (!runUrls.has(k)) runUrls.set(k, []);
          runUrls.get(k).push({ runId, ts });
        }
      }
      if (j.kind === 'run_started') runFacts.push({ runId, ts, texts: [j.worktree, j.branch].filter(str).map(lc) });
    }
  }

  // Events indexed by what they can match.
  const sessionCwd = (e) => str(sessions.get(e.sessionId)?.cwd) ?? str(e.cwd);
  const evs = events.map(obj).filter((e) => str(e.sessionId) && obj(e.data) === e.data);
  const addSession = (key, e, rule) =>
    store.add(key, { sessionId: e.sessionId, runId: null, agentId: str(e.agentId), rule, strength: S[rule], ts: ms(e.ts) });

  // Run-scoped rules first (collected, spread below).
  const runLinks = []; // {key, runId, rule, ts}
  for (const p of idents) {
    for (const t of p.trailers) {
      const r = obj(t).agentRun;
      if (isRunId(r)) runLinks.push({ key: p.key, runId: r, rule: 'trailer', ts: now });
    }
    const bm = p.headRef && BRANCH_RE.exec(p.headRef);
    if (bm && isRunId(bm[1])) runLinks.push({ key: p.key, runId: bm[1], rule: 'branch', ts: now });
    for (const hit of runUrls.get(p.urlKey) ?? []) runLinks.push({ key: p.key, runId: hit.runId, rule: 'journal_url', ts: hit.ts });
    if (p.headRef && p.headRef.length >= MIN_REF) {
      const variants = [lc(p.headRef), lc(p.headRef).replaceAll('/', '-')];
      for (const f of runFacts) {
        if (f.texts.some((t) => variants.some((v) => t.includes(v)))) {
          runLinks.push({ key: p.key, runId: f.runId, rule: 'worktree', ts: f.ts });
        }
      }
    }
  }

  // Session-scoped rules.
  for (const e of evs) {
    const d = obj(e.data);
    const type = e.type;
    const cmd = str(d.command);
    for (const p of idents) {
      if (type === 'prompt' && str(d.prompt)) {
        if (urlKeys(d.prompt).includes(p.urlKey)) addSession(p.key, e, 'prompt_url');
        else if (refKeys(d.prompt).includes(p.refKey)) addSession(p.key, e, 'prompt_ref');
      }
      if (type === 'tool.post' && d.pr_create === true && arr(d.pr_urls).some((u) => urlKey(u) === p.urlKey)) {
        addSession(p.key, e, 'pr_create');
      }
      if (cmd && /(?:^|[\s;&|(])gh\s+pr\s+[\w-]+/.test(cmd) && namesPr(cmd, p, base(sessionCwd(e)) ?? base(e.cwd))) {
        addSession(p.key, e, 'gh_command');
      }
      if (cmd && d.git_push === true && p.headRef && new RegExp(`(?<![\\w./-])${esc(p.headRef)}(?![\\w.-])`).test(cmd)) {
        addSession(p.key, e, 'git_push');
      }
      if (type === 'tool.pre' && d.tool_name === 'Agent' && str(d.description)) {
        const text = d.description;
        const inCwdRepo = base(sessionCwd(e)) && lc(base(sessionCwd(e))) === p.name;
        if (
          urlKeys(text).includes(p.urlKey) ||
          refKeys(text).includes(p.refKey) ||
          (inCwdRepo && new RegExp(`(?<![\\w&])#${p.number}(?!\\d)`).test(text))
        ) {
          addSession(p.key, e, 'agent_description');
        }
      }
    }
  }
  for (const p of idents) {
    if (!p.headRef || p.headRef.length < MIN_REF) continue;
    const variants = [lc(p.headRef), lc(p.headRef).replaceAll('/', '-')];
    for (const s of sessions.values()) {
      const cwd = str(s.cwd) && lc(s.cwd);
      if (cwd && variants.some((v) => cwd.includes(v))) {
        store.add(p.key, { sessionId: s.id, runId: null, agentId: null, rule: 'worktree', strength: S.worktree, ts: ms(s.lastTs) });
      }
    }
  }

  // Spread run links to the run's sessions.
  for (const l of runLinks) {
    store.add(l.key, { sessionId: null, runId: l.runId, agentId: null, rule: l.rule, strength: S[l.rule], ts: l.ts });
    for (const sid of runSessions.get(l.runId) ?? []) {
      const agent = arr(sessions.get(sid)?.agents).find((a) => obj(a).runId === l.runId);
      store.add(l.key, { sessionId: sid, runId: l.runId, agentId: str(agent?.id), rule: l.rule, strength: S[l.rule], ts: l.ts });
    }
  }

  for (const p of idents) out.byPr[p.key] = [];
  for (const l of store.links().sort(byStrength)) {
    const { key, ...rest } = l;
    out.byPr[key].push(rest);
  }
  const fold = (index, id, key, rule, strength) => {
    if (!id) return;
    const list = (index[id] ??= []);
    const cur = list.find((x) => x.key === key);
    if (!cur) list.push({ key, rule, strength });
    else if (strength > cur.strength) Object.assign(cur, { rule, strength });
  };
  for (const [key, links] of Object.entries(out.byPr)) {
    for (const l of links) {
      fold(out.bySession, l.sessionId, key, l.rule, l.strength);
      fold(out.byRun, l.runId, key, l.rule, l.strength);
    }
  }
  for (const index of [out.bySession, out.byRun]) for (const list of Object.values(index)) list.sort((a, b) => b.strength - a.strength);
  return out;
}

// Does a `gh pr <verb>` command name this PR?
function namesPr(cmd, p, cwdBase) {
  if (urlKeys(cmd).includes(p.urlKey)) return true;
  const tokens = cmd.split(/[\s;&|()'"]+/).filter(Boolean);
  const hasNumber = tokens.some((t) => t === String(p.number) || t === `#${p.number}`);
  if (!hasNumber) return false;
  const repoFlag = /(?:--repo[=\s]+|(?:^|\s)-R[=\s]*)["']?(\S+?)["']?(?=$|[\s;&|)])/.exec(cmd);
  if (repoFlag) {
    const r = lc(repoFlag[1]).replace(/^https?:\/\//, '');
    return r === p.repoLc || r.endsWith(`/${p.repoLc}`);
  }
  return !!cwdBase && lc(cwdBase) === p.name;
}

// GitHub PR URLs an agent or session touched in the last `days` days, newest first.
export function linkedPrUrls(opts) {
  const { journals, events, now, days = 7 } = obj(opts);
  const t = ms(now, Date.now());
  const since = t - (Number.isFinite(days) ? days : 7) * DAY_MS;
  const seen = new Map(); // key → {url, ts}
  const note = (text, ts) => {
    if (!(ts >= since && ts <= t + DAY_MS)) return;
    for (const m of String(text ?? '').matchAll(URL_RE)) {
      if (lc(m[1]) !== 'github.com') continue;
      const k = lc(`${m[2]}/${m[3]}#${m[4]}`);
      const url = `https://github.com/${m[2]}/${m[3]}/pull/${m[4]}`;
      const cur = seen.get(k);
      if (!cur || ts > cur.ts) seen.set(k, { url, ts });
    }
  };
  try {
    for (const entry of arr(journals)) {
      for (const e of arr(Array.isArray(entry) ? entry[1] : null)) {
        const j = obj(e);
        const ts = ms(j.ts, NaN);
        for (const u of [j.prUrl, ...arr(j.prUrls)]) note(u, ts);
      }
    }
    for (const e of arr(events)) {
      const ev = obj(e);
      const d = obj(ev.data);
      const ts = ms(ev.ts, NaN);
      for (const u of eventPrUrls(ev.type, d)) note(u, ts);
      if (ev.type === 'prompt') note(d.prompt, ts);
    }
  } catch {
    /* garbage in, partial out */
  }
  return [...seen.values()].sort((a, b) => b.ts - a.ts).map((x) => x.url);
}

// Newest linked session that is live or recent and runs a fleet reviewer or builder, else null.
export function recentFleetSession(links, work, opts) {
  try {
    const { now, minutes = 15, types = ['agent-fleet:reviewer', 'agent-fleet:builder'] } = obj(opts);
    const t = ms(now, Date.now());
    const window = minutes * 60000;
    const sessions = new Map();
    for (const g of arr(obj(work).groups)) for (const s of arr(obj(g).sessions)) if (str(obj(s).id)) sessions.set(s.id, s);
    const isType = (ty) => typeof ty === 'string' && arr(types).some((x) => ty === x || ty.endsWith(`:${x}`));
    let best = null;
    for (const l of arr(links)) {
      const s = sessions.get(obj(l).sessionId);
      if (!s) continue;
      const lastTs = ms(s.lastTs);
      if (!(s.live === true || t - lastTs <= window)) continue;
      const agents = arr(s.agents).filter((a) => isType(obj(a).type));
      if (!agents.length) continue;
      if (best && lastTs <= best.lastTs) continue;
      const agent = agents.reduce((a, b) => (ms(b.lastTs) >= ms(a.lastTs) ? b : a));
      best = { sessionId: s.id, hostSessionId: s.hostSessionId ?? null, agentType: agent.type, lastTs };
    }
    return best;
  } catch {
    return null;
  }
}
