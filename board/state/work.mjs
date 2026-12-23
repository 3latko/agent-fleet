// Work tree: pure `buildWork(events, {now, config, liveAgents, reader})` → `{groups, counts}`.
// No file or network access: transcripts, meta files and repo lookups go through `reader`
// (`lines(path)`, `json(path)`, `repoOf(filePath)`; each optional, may return null, never trusted).
//
// Output shape (all times are epoch ms numbers):
//   groups: [{cwd, name, lastTs, sessions: [Session]}]   last prompt first
//   Session: {id, hostSessionId, cwd, label, repos[], status, attention, live, startedAt, lastTs,
//             endedAt, model, prUrls[≤10], runIds[], lastMessage, cost{usd,unpriced[]},
//             context{tokens, turnUsd}, agents: [Agent]}   last prompt first
//   Agent:   {id, sessionId, label, type, model, status, toolUseId, runId, attention, startedAt,
//             lastTs, stoppedAt, lastMessage, cost{usd,unpriced[]}}   running and waiting first, latest start or resume first
//   counts:  {sessions, running, waiting, stale, idle, done, agents, agentsRunning, costTodayUsd}
//
// Session status (first rule that matches):
//   waiting  attention is set (notify of permission_prompt / agent_needs_input / elicitation_dialog /
//            elicitation_url_dialog, or a fresh live snapshot saying `waiting`), or an agent is waiting.
//            Attention is cleared by the next prompt, tool.pre/post/fail in the session, or stop.
//   done     session.end seen (a later prompt or session.start reopens the session). Agents still
//            running at that point become `stopped`.
//   running  turn open (a prompt after the last stop), unless quiet: when no event arrived for
//            `staleSeconds` the status is `stale`, except while an agent is running/waiting or a
//            Bash tool.pre is open (no post/fail with the same tool_use_id) for at most 12 minutes.
//   idle     everything else: turn closed, not ended (agents may still be running).
//
// Agent status (first rule that matches):
//   failed   the linked parent Agent call ended in tool.fail
//   done     agent.stop seen, or the parent Agent call has a tool.post (not for a background launch)
//   stopped  the session ended while it was still running
//   waiting  a notify attention event carrying this agentId, not yet cleared by that agent's tool events
//   stale    no event for `staleSeconds`, unless a Bash call inside the agent is open for at most 12 min
//   running  otherwise
//
// A resumed agent sends agent.start again under the same id: that reopens it, and an earlier stop or
// end of its parent call no longer counts.
//
// An agent with no type whose only event is agent.stop is left out.
//
// Parent link: the agent's `<agent_transcript_path minus .jsonl>.meta.json` `toolUseId` matched to an
// Agent tool.pre `tool_use_id`; else the oldest unused Agent call in the same session from 10 min
// before to 2 s after the agent's first event. Each call links at most one agent.

import { DEFAULT_CONFIG } from '../../lib/config.mjs';
import { eventPrUrls } from '../../lib/normalize.mjs';
import { usageFromTranscript, costUsd, turnCostUsd } from '../../lib/cost.mjs';

const ATTENTION = new Set([
  'permission_prompt',
  'agent_needs_input',
  'elicitation_dialog',
  'elicitation_url_dialog',
]);
const BASH_OPEN_MAX_MS = 12 * 60 * 1000;
const LIVE_MAX_AGE_MS = 60 * 1000;
const FALLBACK_BEFORE_MS = 10 * 60 * 1000;
const FALLBACK_AFTER_MS = 2000;
const PR_CAP = 10;
const ACTIVE = new Set(['running', 'waiting']);
// Claude Code also sends these as prompts (a helper finished, an app event, another agent's message); the user didn't write them.
const AUTO_PROMPT = /^\s*<[a-z-]+-(notification|event|message)\b/;

const str = (v) => (typeof v === 'string' && v ? v : null);
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function safe(fn, fallback = null) {
  try {
    const v = fn();
    return v === undefined ? fallback : v;
  } catch {
    return fallback;
  }
}

function tsOf(e) {
  const t = Date.parse(e.ts);
  return Number.isFinite(t) ? t : 0;
}

function normalizeLive(liveAgents, now) {
  if (!isObj(liveAgents) || !Array.isArray(liveAgents.items)) return new Map();
  let taken = liveAgents.takenAt;
  if (typeof taken === 'string') taken = Date.parse(taken);
  if (typeof taken !== 'number' || !Number.isFinite(taken)) return new Map();
  if (now - taken > LIVE_MAX_AGE_MS) return new Map();
  const m = new Map();
  for (const it of liveAgents.items) {
    if (isObj(it) && str(it.sessionId)) m.set(it.sessionId, it);
  }
  return m;
}

function costOf(lines, prices) {
  const usage = usageFromTranscript(Array.isArray(lines) ? lines : []);
  const c = costUsd(usage, prices);
  return { usage, cost: { usd: c.usd, unpriced: c.unpriced } };
}

function mergeCost(a, b) {
  return { usd: a.usd + b.usd, unpriced: [...new Set([...a.unpriced, ...b.unpriced])] };
}

function openBash(map, now) {
  // map: tool_use_id → ts of an unmatched Bash tool.pre
  for (const ts of map.values()) if (now - ts <= BASH_OPEN_MAX_MS) return true;
  return false;
}

function lastAssistantModel(lines) {
  const list = Array.isArray(lines) ? lines : [];
  for (let i = list.length - 1; i >= 0; i--) {
    let e = list[i];
    if (typeof e === 'string') e = safe(() => JSON.parse(e));
    if (isObj(e) && e.type === 'assistant' && isObj(e.message) && str(e.message.model)) return e.message.model;
  }
  return null;
}

function titlesFrom(lines) {
  let custom = null;
  let ai = null;
  for (const raw of Array.isArray(lines) ? lines : []) {
    const e = typeof raw === 'string' ? safe(() => JSON.parse(raw)) : raw;
    if (!isObj(e)) continue;
    if (e.type === 'custom-title') custom = str(e.customTitle) || str(e.title) || custom;
    else if (e.type === 'ai-title') ai = str(e.aiTitle) || str(e.title) || ai;
  }
  return { custom, ai };
}

function newAgent(id, sessionId) {
  return {
    id,
    sessionId,
    events: [],
    firstTs: Infinity,
    lastTs: 0,
    startTs: 0,
    type: null,
    model: null,
    transcriptPath: null,
    stopped: false,
    stoppedAt: null,
    lastMessage: null,
    attention: false,
    openBash: new Map(),
  };
}

export function buildWork(events, opts = {}) {
  const { now = Date.now(), liveAgents = [], reader = {} } = opts || {};
  const config = { ...DEFAULT_CONFIG, ...(isObj(opts && opts.config) ? opts.config : {}) };
  const staleMs = (Number.isFinite(config.staleSeconds) ? config.staleSeconds : DEFAULT_CONFIG.staleSeconds) * 1000;
  const prices = isObj(config.prices) ? config.prices : {};
  const rd = {
    lines: (p) => safe(() => (reader && reader.lines ? reader.lines(p) : null)),
    json: (p) => safe(() => (reader && reader.json ? reader.json(p) : null)),
    repoOf: (p) => safe(() => (reader && reader.repoOf ? reader.repoOf(p) : null)),
  };
  const live = normalizeLive(liveAgents, now);

  const evs = (Array.isArray(events) ? events : [])
    .filter((e) => isObj(e) && str(e.sessionId))
    .map((e, i) => ({ e, t: tsOf(e), i }))
    .sort((a, b) => a.t - b.t || a.i - b.i);

  const sessions = new Map();
  for (const { e, t } of evs) {
    let s = sessions.get(e.sessionId);
    if (!s) {
      s = {
        id: e.sessionId,
        hostSessionId: null,
        cwd: null,
        firstTs: t,
        lastTs: t,
        lastPromptTs: null,
        startedAt: null,
        endedAt: null,
        ended: false,
        turnOpen: false,
        attention: false,
        model: null,
        transcriptPath: null,
        firstPrompt: null,
        lastMessage: null,
        prUrls: [],
        runIds: [],
        filePaths: [],
        calls: [],
        agents: new Map(),
        openBash: new Map(),
        failed: new Set(),
        posted: new Set(),
      };
      sessions.set(s.id, s);
    }
    s.lastTs = Math.max(s.lastTs, t);
    s.firstTs = Math.min(s.firstTs, t);
    const data = isObj(e.data) ? e.data : {};
    if (str(e.hostSessionId)) s.hostSessionId = e.hostSessionId;
    if (str(e.cwd) && !s.cwd) s.cwd = e.cwd;
    const agentId = str(e.agentId);
    if (str(e.model) && !agentId) s.model = e.model;
    if (!agentId && str(data.transcript_path)) s.transcriptPath = data.transcript_path;
    else if (agentId && str(data.transcript_path) && !s.transcriptPath) s.transcriptPath = data.transcript_path;
    for (const u of eventPrUrls(e.type, data)) if (str(u) && !s.prUrls.includes(u)) s.prUrls.push(u);
    if (str(data.run_id) && !s.runIds.includes(data.run_id)) s.runIds.push(data.run_id);
    if (str(data.file_path) && !s.filePaths.includes(data.file_path)) s.filePaths.push(data.file_path);

    let a = null;
    if (agentId) {
      a = s.agents.get(agentId);
      if (!a) {
        a = newAgent(agentId, s.id);
        s.agents.set(agentId, a);
      }
      a.events.push(e);
      a.firstTs = Math.min(a.firstTs, t);
      a.lastTs = Math.max(a.lastTs, t);
      if (str(e.agentType)) a.type = e.agentType;
      if (str(e.model)) a.model = e.model;
      if (str(data.agent_transcript_path)) a.transcriptPath = data.agent_transcript_path;
    }

    const toolId = str(data.tool_use_id);
    const isBash = data.tool_name === 'Bash';
    switch (e.type) {
      case 'session.start':
        s.ended = false;
        s.endedAt = null;
        if (s.startedAt === null) s.startedAt = t;
        break;
      case 'session.end':
        s.ended = true;
        s.endedAt = t;
        break;
      case 'prompt':
        s.ended = false;
        s.turnOpen = true;
        if (!AUTO_PROMPT.test(str(data.prompt) || '')) s.lastPromptTs = t;
        s.attention = false;
        if (!s.firstPrompt && str(data.prompt)) s.firstPrompt = data.prompt;
        break;
      case 'stop':
        s.turnOpen = false;
        s.attention = false;
        if (str(data.last_assistant_message)) s.lastMessage = data.last_assistant_message;
        break;
      case 'agent.start':
        if (a) {
          a.startTs = t;
          a.stopped = false;
          a.stoppedAt = null;
        }
        break;
      case 'agent.stop':
        if (a) {
          a.stopped = true;
          a.stoppedAt = t;
          a.attention = false;
          if (str(data.last_assistant_message)) a.lastMessage = data.last_assistant_message;
        }
        break;
      case 'tool.pre':
        s.attention = false;
        if (a) a.attention = false;
        if (isBash && toolId) (a ? a.openBash : s.openBash).set(toolId, t);
        if (!agentId && data.tool_name === 'Agent') {
          s.calls.push({
            toolUseId: toolId,
            description: str(data.description),
            subagentType: str(data.subagent_type),
            runId: str(data.run_id),
            background: data.background === true,
            ts: t,
            used: false,
            ended: null,
            endedTs: 0,
          });
        }
        break;
      case 'tool.post':
      case 'tool.fail':
        s.attention = false;
        if (a) a.attention = false;
        if (toolId) {
          s.openBash.delete(toolId);
          if (a) a.openBash.delete(toolId);
          const c = !agentId ? s.calls.find((x) => x.toolUseId === toolId) : null;
          // A background Agent call returns at launch, so its tool.post doesn't mean the agent is done.
          if (c && (e.type === 'tool.fail' || !(c.background || data.background === true))) {
            c.ended = e.type === 'tool.fail' ? 'fail' : 'post';
            c.endedTs = t;
          }
        }
        break;
      case 'notify':
        if (ATTENTION.has(data.notification_type)) {
          if (a) a.attention = true;
          s.attention = true;
        }
        break;
      case 'session.mode':
        break;
      default:
        break;
    }
    if (a && e.type === 'agent.start' && !a.stopped) a.attention = false;
  }

  const sessionRows = [];
  for (const s of sessions.values()) {
    sessionRows.push(buildSession(s));
  }

  function buildSession(s) {
    const liveInfo = live.get(s.id) || null;
    const liveWaiting = !!(liveInfo && liveInfo.status === 'waiting');

    // Claude Code's own background calls (the next-message suggestion, the compaction summary) send
    // only a SubagentStop with no agent type. They aren't helpers, so they get no row or link.
    const helper = (a) => a.type || a.events.some((e) => e.type !== 'agent.stop');
    // Parent links: meta first, then time fallback.
    const agentList = [...s.agents.values()].filter(helper).sort((x, y) => x.firstTs - y.firstTs);
    const links = new Map(); // agentId → call
    for (const a of agentList) {
      if (!a.transcriptPath) continue;
      const meta = rd.json(a.transcriptPath.replace(/\.jsonl$/, '.meta.json'));
      const id = isObj(meta) ? str(meta.toolUseId) : null;
      if (!id) continue;
      const call = s.calls.find((c) => c.toolUseId === id && !c.used);
      if (call) {
        call.used = true;
        links.set(a.id, call);
      }
    }
    for (const a of agentList) {
      if (links.has(a.id)) continue;
      const call = s.calls.find(
        (c) => !c.used && c.ts >= a.firstTs - FALLBACK_BEFORE_MS && c.ts <= a.firstTs + FALLBACK_AFTER_MS,
      );
      if (call) {
        call.used = true;
        links.set(a.id, call);
      }
    }

    const mainLines = s.transcriptPath ? rd.lines(s.transcriptPath) : null;
    const main = costOf(mainLines, prices);
    let cost = main.cost;

    const agents = agentList.map((a) => {
      const call = links.get(a.id) || null;
      const ended = call && call.endedTs >= a.startTs ? call.ended : null;
      let status;
      if (ended === 'fail') status = 'failed';
      else if (a.stopped || ended === 'post') status = 'done';
      else if (s.ended) status = 'stopped';
      else if (a.attention) status = 'waiting';
      else if (now - a.lastTs > staleMs && !openBash(a.openBash, now)) status = 'stale';
      else status = 'running';
      const aLines = a.transcriptPath ? rd.lines(a.transcriptPath) : null;
      const ac = costOf(aLines, prices);
      cost = mergeCost(cost, ac.cost);
      return {
        id: a.id,
        sessionId: s.id,
        label: (call && call.description) || a.type || (call && call.subagentType) || `agent ${a.id.slice(0, 8)}`,
        type: a.type || (call && call.subagentType) || null,
        model: a.model || lastAssistantModel(aLines) || null,
        status,
        toolUseId: call ? call.toolUseId : null,
        runId: call ? call.runId : null,
        attention: status === 'waiting',
        startedAt: Number.isFinite(a.firstTs) ? a.firstTs : null,
        lastTs: a.lastTs,
        stoppedAt: a.stoppedAt,
        lastMessage: a.lastMessage,
        cost: ac.cost,
      };
    });

    const ranAt = (row) => s.agents.get(row.id).startTs || s.agents.get(row.id).firstTs;
    agents.sort((x, y) => ACTIVE.has(y.status) - ACTIVE.has(x.status) || ranAt(y) - ranAt(x));

    for (const c of s.calls) {
      if (c.runId && !s.runIds.includes(c.runId)) s.runIds.push(c.runId);
    }

    const t = titlesFrom(mainLines);
    const label =
      (liveInfo && str(liveInfo.name)) ||
      t.custom ||
      t.ai ||
      (s.firstPrompt ? s.firstPrompt.replace(/\s+/g, ' ').trim().slice(0, 80) : null) ||
      `session ${s.id.slice(0, 8)}`;

    const repos = [];
    for (const p of s.filePaths) {
      const r = str(rd.repoOf(p));
      if (r && !repos.includes(r)) repos.push(r);
    }

    const anyWaiting = agents.some((a) => a.status === 'waiting');
    const attention = s.attention || liveWaiting || anyWaiting;
    const agentsBusy = agents.some((a) => a.status === 'running' || a.status === 'waiting');
    const quiet = now - s.lastTs > staleMs;
    let status;
    if (attention && !s.ended) status = 'waiting';
    else if (s.ended) status = 'done';
    else if (s.turnOpen) {
      status = quiet && !agentsBusy && !openBash(s.openBash, now) ? 'stale' : 'running';
    } else status = 'idle';

    const tokens = main.usage.lastContextTokens;
    const model = s.model || main.usage.lastModel || null;
    return {
      id: s.id,
      hostSessionId: s.hostSessionId,
      cwd: s.cwd,
      label,
      repos,
      status,
      attention,
      live: !!liveInfo,
      startedAt: s.startedAt ?? s.firstTs,
      lastTs: s.lastTs,
      endedAt: s.endedAt,
      model,
      prUrls: s.prUrls.slice(0, PR_CAP),
      runIds: s.runIds,
      lastMessage: s.lastMessage,
      cost,
      context: {
        tokens,
        turnUsd: turnCostUsd(tokens, model || main.usage.lastModel, prices),
      },
      agents,
    };
  }

  const byCwd = new Map();
  for (const row of sessionRows) {
    const key = row.cwd || '';
    if (!byCwd.has(key)) {
      byCwd.set(key, { cwd: row.cwd, name: row.cwd ? row.cwd.split('/').filter(Boolean).pop() || row.cwd : '(unknown)', lastTs: 0, sessions: [] });
    }
    const g = byCwd.get(key);
    g.sessions.push(row);
    g.lastTs = Math.max(g.lastTs, row.lastTs);
  }
  // Ordered by the user's last prompt, not the last event, so rows don't jump while sessions work.
  const orderTs = (row) => sessions.get(row.id).lastPromptTs ?? sessions.get(row.id).firstTs;
  const newest = (a, b) => orderTs(b) - orderTs(a);
  for (const g of byCwd.values()) g.sessions.sort(newest);
  const groups = [...byCwd.values()].sort((a, b) => newest(a.sessions[0], b.sessions[0]));

  const counts = {
    sessions: 0, running: 0, waiting: 0, stale: 0, idle: 0, done: 0,
    agents: 0, agentsRunning: 0, costTodayUsd: 0,
  };
  const today = new Date(now).toDateString();
  for (const row of sessionRows) {
    counts.sessions++;
    counts[row.status]++;
    counts.agents += row.agents.length;
    counts.agentsRunning += row.agents.filter((a) => a.status === 'running').length;
    if (new Date(row.lastTs).toDateString() === today) counts.costTodayUsd += row.cost.usd;
  }
  return { groups, counts };
}
