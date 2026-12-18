import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { existsSync, statSync, readFileSync } from 'node:fs';
import { dirname, join, resolve, sep, extname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { normalize, TYPES } from '../lib/normalize.mjs';
import { loadConfig } from '../lib/config.mjs';
import { fleetHome } from '../lib/paths.mjs';
import { createStore } from './store.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
export const MAX_BODY = 4 * 1024 * 1024;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
};

export function sendJson(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(text);
}

// Reads the request body up to `max` bytes. Resolves {tooLarge:true} past the cap.
export function readBody(req, max = MAX_BODY) {
  return new Promise((resolveBody, reject) => {
    const chunks = [];
    let total = 0;
    let over = false;
    req.on('data', (c) => {
      if (over) return;
      total += c.length;
      if (total > max) {
        over = true;
        chunks.length = 0;
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolveBody(over ? { tooLarge: true } : { text: Buffer.concat(chunks).toString('utf8') }));
    req.on('error', reject);
  });
}

function stripSecrets(v) {
  if (Array.isArray(v)) return v.map(stripSecrets);
  if (v && typeof v === 'object') {
    return Object.fromEntries(
      Object.entries(v)
        .filter(([k]) => !/token|secret|password/i.test(k))
        .map(([k, x]) => [k, stripSecrets(x)]),
    );
  }
  return v;
}

function serveStatic(publicDir, urlPath, res) {
  let rel;
  try {
    rel = decodeURIComponent(urlPath);
  } catch {
    return false;
  }
  if (rel.includes('\0') || rel.split(/[\\/]/).includes('..')) {
    sendJson(res, 403, { ok: false, error: 'forbidden' });
    return true;
  }
  if (rel === '/' || rel === '') rel = '/index.html';
  const root = resolve(publicDir);
  const full = resolve(root, '.' + rel);
  if (full !== root && !full.startsWith(root + sep)) {
    sendJson(res, 403, { ok: false, error: 'forbidden' });
    return true;
  }
  let st;
  try {
    st = statSync(full);
  } catch {
    return false;
  }
  if (!st.isFile()) return false;
  res.writeHead(200, {
    'content-type': MIME[extname(full).toLowerCase()] || 'application/octet-stream',
    'cache-control': 'no-store',
  });
  res.end(readFileSync(full));
  return true;
}

export async function startBoard({ port, host = '127.0.0.1', home, now, config, maxBytes } = {}) {
  const cfg = config ?? loadConfig();
  const listenPort = port ?? cfg.port;
  const clock = typeof now === 'function' ? now : () => Date.now();
  const bootId = randomBytes(8).toString('hex');
  const startedAt = new Date(clock()).toISOString();
  const homeDir = home ?? fleetHome();
  const store = createStore({ file: join(homeDir, 'events.ndjson'), ...(maxBytes ? { maxBytes } : {}) });
  store.replay();

  const subscribers = new Set();
  const subscribe = (fn) => {
    subscribers.add(fn);
    return () => subscribers.delete(fn);
  };
  const notify = (ev) => {
    for (const fn of [...subscribers]) {
      try {
        fn(ev);
      } catch {
        // a bad subscriber must not break ingest
      }
    }
  };

  const routes = [];
  const addRoute = (method, path, handler) => routes.push({ method: method.toUpperCase(), path, handler });

  addRoute('POST', '/api/events', async (req, res) => {
    const ct = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (ct !== 'application/json') return sendJson(res, 415, { ok: false, error: 'content-type must be application/json' });
    const body = await readBody(req);
    if (body.tooLarge) return sendJson(res, 413, { ok: false, error: 'body too large' });
    let input;
    try {
      input = JSON.parse(body.text);
    } catch {
      return sendJson(res, 400, { ok: false, error: 'invalid JSON' });
    }
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      return sendJson(res, 400, { ok: false, error: 'expected a JSON object' });
    }
    let ev;
    try {
      ev = normalize(input, { now: clock });
    } catch {
      return sendJson(res, 202, { ok: true, dropped: true });
    }
    if (!ev || ev.type === TYPES.UNKNOWN || !ev.sessionId) return sendJson(res, 202, { ok: true, dropped: true });
    store.append(ev);
    notify(ev);
    sendJson(res, 202, { ok: true });
  });
  addRoute('GET', '/api/health', (req, res) =>
    sendJson(res, 200, { ok: true, bootId, events: store.events().length, startedAt }),
  );
  addRoute('GET', '/api/config', (req, res) => sendJson(res, 200, stripSecrets(cfg)));

  const ctx = { addRoute, store, subscribe, bootId, config: cfg, home: homeDir, now: clock };
  const routesFile = join(HERE, 'routes.mjs');
  if (existsSync(routesFile)) {
    const mod = await import(pathToFileURL(routesFile).href);
    if (typeof mod.register === 'function') await mod.register(ctx);
  }
  const publicDir = join(HERE, 'public');

  const server = http.createServer(async (req, res) => {
    try {
      const hostHeader = String(req.headers.host || '').toLowerCase();
      const actual = server.address().port;
      if (hostHeader !== `127.0.0.1:${actual}` && hostHeader !== `localhost:${actual}`) {
        return sendJson(res, 403, { ok: false, error: 'forbidden host' });
      }
      const url = new URL(req.url, 'http://127.0.0.1');
      const method = req.method.toUpperCase();
      for (const r of routes) {
        if (r.method !== method) continue;
        const m = typeof r.path === 'string' ? (r.path === url.pathname ? [] : null) : url.pathname.match(r.path);
        if (!m) continue;
        req.params = m;
        req.url_ = url;
        return await r.handler(req, res, url, m);
      }
      if (method === 'GET' && existsSync(publicDir) && serveStatic(publicDir, url.pathname, res)) return;
      sendJson(res, 404, { ok: false, error: 'not found' });
    } catch {
      if (!res.headersSent) sendJson(res, 500, { ok: false, error: 'internal error' });
      else res.end();
    }
  });
  server.on('clientError', (e, socket) => socket.destroy());

  await new Promise((resolveListen, reject) => {
    server.once('error', reject);
    server.listen(listenPort, host, () => {
      server.off('error', reject);
      resolveListen();
    });
  });
  const actualPort = server.address().port;

  return {
    url: `http://127.0.0.1:${actualPort}`,
    port: actualPort,
    bootId,
    store,
    subscribe,
    close: () =>
      new Promise((resolveClose) => {
        server.close(() => resolveClose());
        server.closeAllConnections?.();
      }),
  };
}
