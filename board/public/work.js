// Work section: sessions with their agents on one timeline, and the list of available agents.
// Renders from /api/state, /api/prs and /api/agents. DOM is built with textContent only.
import { getChatApp, openChatUrl } from './deeplinks.js';

const MIN_RANGE_MS = 15 * 60 * 1000;
const MAX_RANGE_MS = 12 * 60 * 60 * 1000;
const ACTIVE = new Set(['running', 'waiting']);
const BAD_MERGE = new Set(['blocked', 'conflicts', 'changes_requested']);
const STATUS_TEXT = { waiting: 'needs you' };

// ---------- pure helpers ----------
// The axis starts at the oldest open session, or the oldest of all when none is open.
export function timeRange(groups, now) {
  const all = (groups ?? []).flatMap((g) => g.sessions ?? []).filter((s) => Number.isFinite(s.startedAt));
  const open = all.filter((s) => s.status !== 'done');
  const starts = (open.length ? open : all).map((s) => s.startedAt);
  const oldest = starts.length ? Math.min(...starts) : now;
  return { start: Math.max(now - MAX_RANGE_MS, Math.min(oldest, now - MIN_RANGE_MS)), end: now };
}

// Percentages for the solid bar and, for something open but quiet, the hatched rest up to now.
export function barOf(o, range, now) {
  if (!Number.isFinite(o.startedAt)) return null;
  const span = range.end - range.start;
  const pct = (t) => Math.min(100, Math.max(0, ((t - range.start) / span) * 100));
  const closed = o.endedAt ?? o.stoppedAt ?? (o.status === 'done' || o.status === 'failed' || o.status === 'stopped' ? o.lastTs : null);
  const until = closed ?? (o.status === 'running' ? now : o.lastTs ?? now);
  if (until < range.start) return null;
  const left = pct(o.startedAt);
  const right = pct(until);
  return { left, width: right - left, quiet: closed ? 0 : 100 - right };
}

export const agentName = (type) => String(type || 'agent').replace(/^agent-fleet:/, '');
export const runName = (id) => String(id).replace(/^\d{8}-\d{4}-/, '');

// ---------- builders ----------
const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined && text !== null) e.textContent = String(text);
  return e;
};
const add = (parent, ...kids) => {
  for (const k of kids) if (k) parent.append(k);
  return parent;
};
const cls = (s) => String(s || 'idle').replace(/[^a-z_]/g, '');
const clock = (t) => new Date(t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

export const statusBadge = (status) => el('span', 'badge st-' + cls(status), STATUS_TEXT[status] ?? (status || 'idle'));

const COLLAPSED = 'fleet.collapsed';
function readCollapsed() {
  try {
    const v = JSON.parse(localStorage.getItem(COLLAPSED) || '[]');
    return new Set(Array.isArray(v) ? v : []);
  } catch {
    return new Set();
  }
}
function toggleCollapsed(id) {
  const set = readCollapsed();
  if (!set.delete(id)) set.add(id);
  try {
    localStorage.setItem(COLLAPSED, JSON.stringify([...set].slice(-200)));
  } catch {
    // storage may be blocked
  }
}

function prLine(url, prs) {
  if (typeof url !== 'string' || !url.startsWith('https://github.com/')) return null;
  const [, repo, n] = /\/([^/]+)\/pull\/(\d+)/.exec(url) ?? [];
  const line = el('span', 'w-pr');
  const a = el('a', 'w-pr-link', repo ? `${repo} #${n}` : url);
  a.href = url;
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  a.title = url;
  add(line, el('span', 'w-kind', 'PR'), a);
  const pr = prs.find((p) => p.url === url);
  if (pr?.mergeStatus) add(line, el('span', BAD_MERGE.has(pr.mergeStatus) ? 'w-bad' : 'w-muted', pr.mergeStatus.replace(/_/g, ' ')));
  if (pr?.checks?.failing > 0) add(line, el('span', 'w-muted', `· CI ${pr.checks.failing} failing`));
  return line;
}
function runChip(id) {
  const c = el('span', 'chip-run', runName(id));
  c.title = 'Run ' + id;
  return c;
}

function bar(o, range, now) {
  const track = el('div', 'w-bar st-' + cls(o.status));
  track.title = clock(o.startedAt) + ' to ' + (o.endedAt || o.stoppedAt ? clock(o.endedAt ?? o.stoppedAt) : 'now');
  const b = barOf(o, range, now);
  if (!b) return track;
  const solid = el('i', 'w-solid');
  solid.style.left = b.left + '%';
  solid.style.width = b.width + '%';
  track.append(solid);
  if (b.quiet > 0) {
    const q = el('i', 'w-quiet');
    q.style.left = 100 - b.quiet + '%';
    q.style.width = b.quiet + '%';
    track.append(q);
  }
  return track;
}

function row(kind, o, title, ctx) {
  const r = el('div', `w-row ${kind}`);
  if (ctx.sel?.kind === kind && ctx.sel.id === o.id) r.classList.add('selected');
  r.addEventListener('click', (e) => { if (!e.target.closest('a, .w-toggle')) ctx.onSelect(kind, o.id); });
  const fold = el('div', 'w-fold');
  const name = el('div', 'w-name');
  const open = el('button', 'w-title', title);
  open.type = 'button';
  open.dataset.focus = `${kind}:${o.id}`;
  open.title = title;
  add(name, el('i', 'dot st-' + cls(o.status)), open);
  add(r, fold, name);
  add(r, el('div', 'w-cost', o.cost?.usd > 0 ? ctx.fmtUsd(o.cost.usd) : ''));
  const model = el('div', 'w-model', String(o.model || '').replace(/-\d{8}$/, ''));
  model.title = o.model || '';
  add(r, model, add(el('div', 'w-status'), statusBadge(o.status)), bar(o, ctx.range, ctx.now), el('div', 'w-time', ctx.elapsed(o)));
  return { r, fold, name };
}

function sessionRow(s, ctx, collapsed) {
  const { r, fold, name } = row('session', s, s.label || 'session ' + String(s.id).slice(0, 8), ctx);
  const agents = s.agents ?? [];
  if (agents.length) {
    const b = el('button', 'w-toggle', collapsed ? '▸' : '▾');
    b.type = 'button';
    b.dataset.focus = 'fold:' + s.id;
    b.setAttribute('aria-expanded', String(!collapsed));
    b.setAttribute('aria-label', (collapsed ? 'Show' : 'Hide') + ' agents');
    b.addEventListener('click', () => { toggleCollapsed(s.id); ctx.rerender(); });
    fold.append(b);
  }
  const running = agents.filter((a) => ACTIVE.has(a.status)).length;
  const failed = agents.filter((a) => a.status === 'failed').length;
  const parts = ['Claude Code'];
  if (running) parts.push(running + ' running');
  if (agents.length - running - failed) parts.push(agents.length - running - failed + ' finished');
  if (failed) parts.push(failed + ' failed');
  add(name, el('div', 'w-sub', parts.join(' · ')));
  const runs = ctx.state.links?.sessions?.[s.id] ?? s.runIds ?? [];
  const chips = [...runs.map(runChip), ...(s.prUrls ?? []).map((u) => prLine(u, ctx.prs))].filter(Boolean);
  if (chips.length) add(name, add(el('div', 'w-chips'), ...chips));
  const chat = el('div', 'w-chat');
  const href = openChatUrl(getChatApp(), { hostSessionId: s.hostSessionId, sessionId: s.id });
  if (href) {
    const a = el('a', null, 'Open chat');
    a.href = href;
    chat.append(a);
  }
  r.append(chat);
  return r;
}

function agentRow(a, ctx, last) {
  const type = agentName(a.type);
  const { r, name } = row('agent', a, type, ctx);
  if (last) r.classList.add('last');
  if (a.label && a.label !== a.type) add(name, el('div', 'w-sub', a.label));
  if (a.runId) add(name, add(el('div', 'w-chips'), runChip(a.runId)));
  r.append(el('div', 'w-chat'));
  return r;
}

function headRow(range) {
  const h = el('div', 'w-row w-head');
  const axis = el('div', 'w-axis');
  add(axis, el('span', null, clock(range.start)), el('span', null, clock((range.start + range.end) / 2)), el('span', null, 'now'));
  return add(h, el('div'), el('div', null, 'Session / agent'), el('div', 'w-cost', 'Cost'), el('div', 'w-model', 'Model'), el('div', null, 'Status'), axis, el('div', 'w-time', 'Time'), el('div'));
}

// ctx: {state, prs, sel, now, elapsed, fmtUsd, onSelect(kind, id), rerender()}
export function renderWork(box, ctx) {
  const groups = ctx.state?.groups ?? [];
  if (!groups.length) {
    box.replaceChildren(el('p', 'empty', "No sessions yet. Set FLEET_URL in ~/.claude/settings.json env to this board's address, then start a Claude Code session."));
    return;
  }
  const focused = box.contains(document.activeElement) ? document.activeElement.dataset.focus : null;
  const range = timeRange(groups, ctx.now);
  const c = { ...ctx, range };
  const collapsed = readCollapsed();
  const out = [headRow(range)];
  for (const g of groups) {
    const sessions = g.sessions ?? [];
    const head = el('div', 'w-group', g.name || '(unknown)');
    head.title = g.cwd || '';
    add(head, el('span', 'w-sub', `Claude Code · ${sessions.filter((s) => ACTIVE.has(s.status)).length} active`));
    out.push(head);
    for (const s of sessions) {
      const folded = collapsed.has(s.id);
      out.push(sessionRow(s, c, folded));
      const agents = folded ? [] : s.agents ?? [];
      agents.forEach((a, i) => out.push(agentRow(a, c, i === agents.length - 1)));
    }
  }
  box.replaceChildren(...out);
  if (focused) [...box.querySelectorAll('[data-focus]')].find((e) => e.dataset.focus === focused)?.focus({ preventScroll: true });
}

export function renderAgents(box, agents) {
  if (!agents.length) {
    box.replaceChildren(el('p', 'empty', 'No agent files found.'));
    return;
  }
  const head = add(el('div', 'a-row w-head'), el('div', null, 'Agent'), el('div', null, 'Model'), el('div', null, 'Effort'), el('div', null, 'What it is for'));
  const rows = agents.map((a) =>
    add(el('div', 'a-row'), el('div', 'a-name', a.name), add(el('div', 'a-model', a.model ?? 'same as chat'), a.modelNote && el('div', 'a-note', a.modelNote)), add(el('div'), el('span', 'badge effort', a.effort ?? 'same as chat')), el('div', 'a-for', a.description)));
  box.replaceChildren(head, ...rows);
}
