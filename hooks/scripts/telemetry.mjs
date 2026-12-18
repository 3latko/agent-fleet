#!/usr/bin/env node
// Telemetry hook (PLAN D6, D13, D14; SPEC §5.1). Forwards the hook input to the board at
// $FLEET_URL/api/events. Silent: prints nothing, always exits 0, gives up after 1.5 s.
import { isMain } from './entry.mjs';

const TIMEOUT_MS = 1500;
const HARD_EXIT_MS = 1800;

export function isEnabled(env) {
  return Boolean(env.FLEET_URL) && env.FLEET_CHILD !== '1';
}

export function eventsUrl(env) {
  return `${String(env.FLEET_URL).replace(/\/+$/, '')}/api/events`;
}

export function buildBody(input, env, argvEvent) {
  const payload = { ...input };
  const parent = env.CLAUDE_CODE_SESSION_ID;
  if (parent && parent !== input.session_id) payload.parent_session = parent;
  if (env.CLAUDE_CODE_HOST_SESSION_ID) payload.host_session = env.CLAUDE_CODE_HOST_SESSION_ID;
  return { source: 'claude-code', event: input.hook_event_name || argvEvent || null, payload };
}

async function readStdin() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks).toString('utf8');
}

async function main() {
  const env = process.env;
  if (!isEnabled(env)) return;
  const timer = setTimeout(() => process.exit(0), HARD_EXIT_MS);
  timer.unref();
  let input;
  try {
    input = JSON.parse(await readStdin());
  } catch {
    return;
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) return;
  const ctl = new AbortController();
  const abort = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(eventsUrl(env), {
      method: 'POST',
      headers: { 'content-type': 'application/json', connection: 'close' },
      body: JSON.stringify(buildBody(input, env, process.argv[2])),
      signal: ctl.signal,
    });
    await res.body?.cancel();
  } catch {
    // fail open (D14)
  } finally {
    clearTimeout(abort);
  }
}

if (isMain(import.meta.url)) {
  main().then(
    () => process.exit(0),
    () => process.exit(0),
  );
}
