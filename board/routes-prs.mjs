// PR routes: /api/prs, refresh, feed actions, chat-app. The board only reads from GitHub (D15).
import { readFileSync, writeFileSync, renameSync, chmodSync, mkdirSync, rmSync } from 'node:fs';
import { basename, join } from 'node:path';
import { sendJson, readBody } from './server.mjs';
import { SECRET_FILE_MODE } from '../lib/paths.mjs';
import { createPoller } from './github/poll.mjs';
import { summarize, SECTIONS } from './github/summarize.mjs';
import { createFeed } from './github/feed.mjs';
import { linkPrs, linkedPrUrls, recentFleetSession } from './state/links.mjs';

export const MAX_POST_BYTES = 64 * 1024;
export const CHAT_APPS = ['desktop', 'vscode', 'cursor'];
export const PUSH_MIN_GAP_MS = 1000;

function readChatApp(home) {
  try {
    const { app } = JSON.parse(readFileSync(join(home, 'chat-app.json'), 'utf8'));
    return CHAT_APPS.includes(app) ? app : 'desktop';
  } catch {
    return 'desktop';
  }
}

function writeChatApp(home, app) {
  const file = join(home, 'chat-app.json');
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    mkdirSync(home, { recursive: true, mode: 0o700 });
    writeFileSync(tmp, JSON.stringify({ app }), { mode: SECRET_FILE_MODE });
    chmodSync(tmp, SECRET_FILE_MODE);
    renameSync(tmp, file);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

// A JSON body from a POST: null once the reply (415, 413 or 400) has been sent.
export async function jsonBody(req, res) {
  const ct = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  if (ct !== 'application/json') return void sendJson(res, 415, { ok: false, error: 'content-type must be application/json' });
  const body = await readBody(req, MAX_POST_BYTES);
  if (body.tooLarge) return void sendJson(res, 413, { ok: false, error: 'body too large' });
  try {
    const v = JSON.parse(body.text);
    if (v && typeof v === 'object' && !Array.isArray(v)) return v;
  } catch {
    // falls through
  }
  sendJson(res, 400, { ok: false, error: 'expected a JSON object' });
  return null;
}

export function registerPrs(ctx, state) {
  const { addRoute, store, config, home, now } = ctx;
  const feed = createFeed({ home, now, notify: config?.github?.notify === true });
  // `npm test` sets FLEET_GITHUB=off, so no test reaches the real GitHub.
  const off = process.env.FLEET_GITHUB === 'off' || config?.github?.enabled === false;
  const pollConfig = off ? { ...config, github: { ...config?.github, enabled: false } } : config;
  const listeners = new Set();
  let version = 0; // bumps when the feed or chat app changes
  let summarized = { result: null, prs: [] };
  let cache = null;

  const summarize_ = (result) => {
    if (summarized.result !== result) {
      const t = now();
      summarized = { result, prs: (result.prs ?? []).map((n) => summarize(n, { me: result.me, config, now: t })) };
    }
    return summarized.prs;
  };

  const poller = createPoller({
    config: pollConfig,
    home,
    now,
    linkedUrls: () =>
      linkedPrUrls({ work: state.work(), journals: state.journals(), events: store.events(), now: now(), days: config?.github?.linkedDays ?? 7 }),
    onUpdate: (result) => {
      try {
        feed.update(summarize_(result));
      } catch {
        // a feed failure must not stop the board
      }
      version++;
      for (const fn of [...listeners]) fn();
    },
  });

  function folderFor(pr, links, work) {
    const sessions = new Map();
    for (const g of work.groups ?? []) for (const s of g.sessions ?? []) sessions.set(s.id, s);
    for (const l of links) {
      const cwd = l.sessionId ? sessions.get(l.sessionId)?.cwd : null;
      if (cwd) return cwd;
    }
    const name = String(pr.repo).split('/').pop();
    for (const s of sessions.values()) {
      const hit = (s.repos ?? []).find((p) => typeof p === 'string' && basename(p) === name);
      if (hit) return hit;
    }
    return null;
  }

  function build(result, work) {
    const prs = summarize_(result);
    const t = now();
    const journals = state.journals();
    const links = linkPrs(prs, { work, journals, events: store.events(), now: t });
    const counts = {};
    const out = prs.map((pr) => {
      counts[pr.section] = (counts[pr.section] ?? 0) + 1;
      const mine = links.byPr[pr.key] ?? [];
      return { ...pr, links: mine, openChat: recentFleetSession(mine, work, { now: t }), folder: folderFor(pr, mine, work) };
    });
    return {
      status: result.status,
      me: result.me ?? null,
      fetchedAt: result.fetchedAt ?? null,
      rateLimit: result.rateLimit ?? null,
      error: result.error ?? null,
      prs: out,
      sections: SECTIONS.map((s) => ({ ...s, count: counts[s.id] ?? 0 })),
      feed: feed.list(),
      chatApp: readChatApp(home),
    };
  }

  // Rebuilt only when the poll result, the work state, the feed or the clock minute changed.
  function payload() {
    const result = poller.current();
    const full = state.get();
    const key = [version, Math.floor(now() / 60000)];
    if (cache && cache.result === result && cache.full === full && cache.key[0] === key[0] && cache.key[1] === key[1]) return cache.value;
    const value = build(result, state.work());
    cache = { result, full, key, value };
    return value;
  }

  addRoute('GET', '/api/prs', (req, res) => sendJson(res, 200, payload()));

  addRoute('POST', '/api/prs/refresh', async (req, res) => {
    if (!(await jsonBody(req, res))) return;
    const r = poller.refresh();
    if (r.ok) return sendJson(res, 200, { ok: true });
    if (r.reason === 'off') return sendJson(res, 409, { ok: false, reason: 'off' });
    sendJson(res, 429, { ok: false, retryInSec: r.retryInSec });
  });

  addRoute('POST', '/api/prs/feed/read', async (req, res) => {
    const body = await jsonBody(req, res);
    if (!body) return;
    if (body.all === true) feed.markRead('all');
    else if (Array.isArray(body.ids) && body.ids.length <= 200 && body.ids.every((i) => typeof i === 'string')) feed.markRead(body.ids);
    else return sendJson(res, 400, { ok: false, error: 'expected {ids:[...]} or {all:true}' });
    version++;
    sendJson(res, 200, { ok: true });
  });

  addRoute('POST', '/api/prs/feed/clear', async (req, res) => {
    if (!(await jsonBody(req, res))) return;
    feed.clear();
    version++;
    sendJson(res, 200, { ok: true });
  });

  addRoute('GET', '/api/chat-app', (req, res) => sendJson(res, 200, { app: readChatApp(home) }));
  addRoute('POST', '/api/chat-app', async (req, res) => {
    const body = await jsonBody(req, res);
    if (!body) return;
    if (!CHAT_APPS.includes(body.app)) return sendJson(res, 400, { ok: false, error: 'app must be desktop, vscode or cursor' });
    try {
      writeChatApp(home, body.app);
    } catch {
      return sendJson(res, 500, { ok: false, error: 'could not save' });
    }
    version++;
    sendJson(res, 200, { ok: true, app: body.app });
  });

  if (!off) poller.start();

  return {
    payload,
    stop: () => poller.stop(),
    // Pushes a `prs` event to one SSE client on each poller update, at most once a second.
    attach(send) {
      let last = now();
      let timer = null;
      const push = () => {
        timer = null;
        last = now();
        try {
          send('prs', payload());
        } catch {
          // a broken payload must not kill the stream
        }
      };
      const onUpdate = () => {
        if (timer) return;
        const wait = PUSH_MIN_GAP_MS - (now() - last);
        if (wait <= 0) push();
        else {
          timer = setTimeout(push, wait);
          timer.unref?.();
        }
      };
      listeners.add(onUpdate);
      return () => {
        listeners.delete(onUpdate);
        if (timer) clearTimeout(timer);
      };
    },
  };
}
