// Plugin routes: is the installed copy behind GitHub, and the button that updates it.
import { sendJson } from './server.mjs';
import { jsonBody } from './routes-prs.mjs';
import { createPluginCheck } from './plugin.mjs';

// The update runs a program, so only the board's own page may ask. The server has already checked
// Host, so Origin must be that same host; browsers send Origin on every POST.
function sameOrigin(req) {
  const host = String(req.headers.host || '').toLowerCase();
  const site = req.headers['sec-fetch-site'];
  return String(req.headers.origin || '').toLowerCase() === `http://${host}` && (site === undefined || site === 'same-origin');
}

export function registerPlugin(ctx) {
  const { addRoute, config, now } = ctx;
  const plugin = createPluginCheck({ config, now });

  addRoute('GET', '/api/plugin', async (req, res) => sendJson(res, 200, await plugin.status()));

  addRoute('POST', '/api/plugin/update', async (req, res) => {
    if (!sameOrigin(req)) return sendJson(res, 403, { ok: false, error: 'forbidden origin' });
    if (!(await jsonBody(req, res))) return; // the body itself is ignored
    const result = await plugin.update();
    if (result.refused) return sendJson(res, 409, { ok: false, error: result.error });
    sendJson(res, result.ok ? 200 : 502, { ok: result.ok, ...(result.error ? { error: result.error } : {}), plugin: await plugin.status() });
  });
}
