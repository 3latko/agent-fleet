// Board API: state, SSE stream, run details and on-demand brief/result text.
import { readFileSync, realpathSync } from 'node:fs';
import { join, resolve, sep, isAbsolute } from 'node:path';
import { sendJson } from './server.mjs';
import { createState, startLiveOverlay, runDetails, runDir, parseJsonl } from './state/index.mjs';
import { isRunId } from '../lib/runid.mjs';
import { listAgents } from '../lib/agents.mjs';
import { registerPrs } from './routes-prs.mjs';
import { registerPlugin } from './routes-plugin.mjs';
import { visibleState } from './state/visible.mjs';

export const SSE_MIN_GAP_MS = 500;
export const PING_MS = 25000;
let clients = 0;
const stops = [];

export const sseClients = () => clients;
export function stopAll() {
  while (stops.length) stops.pop()();
}

function textOf(home, runId, seq, key) {
  const dir = runDir(home, runId);
  let lines;
  try {
    lines = parseJsonl(readFileSync(join(dir, 'journal.jsonl'), 'utf8'));
  } catch {
    return { status: 404 };
  }
  const line = lines.find((e) => e.seq === seq);
  if (!line) return { status: 404 };
  let src = line;
  if (line[key] === undefined && line[`${key}File`] === undefined && line.kind === 'delegation' && key === 'result' && line.toolUseId) {
    src = lines.findLast((e) => e.kind === 'delegation_done' && e.toolUseId === line.toolUseId) ?? line;
  }
  if (typeof src[key] === 'string') return { status: 200, text: src[key] };
  const file = src[`${key}File`];
  if (typeof file !== 'string' || !file) return { status: 404 };
  try {
    const root = realpathSync(dir);
    const real = realpathSync(isAbsolute(file) ? file : resolve(dir, file));
    if (!real.startsWith(root + sep)) return { status: 403 };
    return { status: 200, text: readFileSync(real, 'utf8') };
  } catch (e) {
    // a path that cannot be resolved may still be an escape attempt: only a plain miss is a 404
    const lexical = resolve(dir, file);
    if (!lexical.startsWith(resolve(dir) + sep)) return { status: 403 };
    return { status: 404 };
  }
}

export async function register(ctx) {
  const { addRoute, store, subscribe, bootId, config, home, now } = ctx;
  const state = createState({ store, config, home, now });
  if (process.env.FLEET_LIVE !== 'off') stops.push(startLiveOverlay(state));
  const prs = registerPrs(ctx, state);
  stops.push(prs.stop);
  registerPlugin(ctx);

  const shownState = () => visibleState(state.get(), now(), config);
  const rowIds = (v) => v.groups.flatMap((g) => g.sessions.flatMap((s) => [s, ...s.agents].map((r) => (r.hidden ? '-' : '') + r.id))).join();

  addRoute('GET', '/api/state', (req, res) => sendJson(res, 200, shownState()));
  addRoute('GET', '/api/agents', (req, res) => sendJson(res, 200, { agents: listAgents() }));

  addRoute('GET', '/api/stream', (req, res) => {
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    clients++;
    let lastSent = now();
    let timer = null;
    let sentRows = '';
    const push = (value) => {
      sentRows = rowIds(value);
      send('state', value);
    };
    const sendState = () => {
      timer = null;
      lastSent = now();
      try {
        push(shownState());
      } catch {
        // a broken state build must not kill the stream
      }
    };
    const onChange = () => {
      if (timer) return;
      const wait = SSE_MIN_GAP_MS - (now() - lastSent);
      if (wait <= 0) sendState();
      else timer = setTimeout(sendState, wait);
    };
    send('boot', { bootId });
    push(shownState());
    send('prs', prs.payload());
    const unsub = subscribe(onChange);
    const unlive = state.onLive(onChange);
    const unprs = prs.attach(send);
    // rows also age out while nothing happens, so look again on every ping
    const ping = setInterval(() => {
      res.write(': ping\n\n');
      try {
        const value = shownState();
        if (rowIds(value) !== sentRows) push(value);
      } catch {
        // a broken state build must not kill the stream
      }
    }, PING_MS);
    let closed = false;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      clients--;
      unsub();
      unlive();
      unprs();
      clearInterval(ping);
      if (timer) clearTimeout(timer);
    };
    req.on('close', cleanup);
    res.on('close', cleanup);
  });

  addRoute('GET', /^\/api\/runs\/([^/]+)\/text\/(brief|result)\/(\d+)$/, (req, res, url, m) => {
    const id = decodeURIComponent(m[1]);
    if (!isRunId(id)) return sendJson(res, 400, { ok: false, error: 'bad run id' });
    const r = textOf(home, id, Number(m[3]), m[2]);
    if (r.status !== 200) return sendJson(res, r.status, { ok: false, error: r.status === 403 ? 'forbidden' : 'not found' });
    res.writeHead(200, {
      'content-type': 'text/plain; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    });
    res.end(r.text);
  });

  addRoute('GET', /^\/api\/runs\/([^/]+)$/, (req, res, url, m) => {
    let id;
    try {
      id = decodeURIComponent(m[1]);
    } catch {
      return sendJson(res, 400, { ok: false, error: 'bad run id' });
    }
    if (!isRunId(id)) return sendJson(res, 400, { ok: false, error: 'bad run id' });
    const d = runDetails(id, { home, work: state.work() });
    if (!d) return sendJson(res, 404, { ok: false, error: 'not found' });
    sendJson(res, 200, d);
  });
}
