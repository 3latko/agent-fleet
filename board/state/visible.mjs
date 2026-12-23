// What the page shows: sessions and agents quiet for `hideAfterMinutes` are marked `hidden`, and
// the page leaves them out until asked. A hidden session is sent only if it was active in the last 24 hours.
// Only the page's copy changes; PR linking, run details and costs keep the full tree.
import { DEFAULT_CONFIG } from '../../lib/config.mjs';

const KEEP = new Set(['running', 'waiting']);
const RECENT_MS = 24 * 60 * 60 * 1000;

export function hideAfterMs(config) {
  const m = config?.hideAfterMinutes;
  const minutes = Number.isFinite(m) && m >= 0 ? m : DEFAULT_CONFIG.hideAfterMinutes;
  return minutes * 60 * 1000; // 0 = never hide
}

export function visibleState(value, now, config) {
  const ms = hideAfterMs(config);
  if (!ms) return value;
  const shown = (o) => KEEP.has(o.status) || now - o.lastTs <= ms;
  const counts = { sessions: 0, running: 0, waiting: 0, stale: 0, idle: 0, done: 0, agents: 0, agentsRunning: 0, costTodayUsd: value.counts.costTodayUsd, hiddenSessions: 0 };
  const groups = [];
  for (const g of value.groups) {
    const sessions = [];
    for (const s of g.sessions) {
      const agents = s.agents.map((a) => ({ ...a, hidden: !shown(a) }));
      // a running or waiting agent keeps its session on the page
      if (!shown(s) && !agents.some((a) => KEEP.has(a.status))) {
        counts.hiddenSessions++;
        if (now - s.lastTs <= RECENT_MS) sessions.push({ ...s, hidden: true, agents: agents.map((a) => ({ ...a, hidden: true })) });
        continue;
      }
      counts.sessions++;
      counts[s.status]++;
      counts.agents += agents.filter((a) => !a.hidden).length;
      counts.agentsRunning += agents.filter((a) => a.status === 'running').length;
      sessions.push({ ...s, hidden: false, agents });
    }
    if (sessions.length) groups.push({ ...g, sessions });
  }
  return { ...value, groups, counts };
}
