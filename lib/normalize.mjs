import { scrub } from './scrub.mjs';

// Internal event types. Hook events map to the first group; the second group is
// posted by fleet itself (source "fleet") and passed through. Anything else is
// `unknown` (type is never null) with a scrubbed copy of the payload in data.raw.
export const TYPES = Object.freeze({
  SESSION_START: 'session.start',
  SESSION_END: 'session.end',
  PROMPT: 'prompt',
  STOP: 'stop',
  AGENT_START: 'agent.start',
  AGENT_STOP: 'agent.stop',
  TOOL_PRE: 'tool.pre',
  TOOL_POST: 'tool.post',
  TOOL_FAIL: 'tool.fail',
  NOTIFY: 'notify',
  QUESTION_OPEN: 'question.open',
  QUESTION_ANSWERED: 'question.answered',
  DECISION_RECORDED: 'decision.recorded',
  SESSION_MODE: 'session.mode',
  UNKNOWN: 'unknown',
});

const HOOK_TYPES = {
  SessionStart: TYPES.SESSION_START,
  SessionEnd: TYPES.SESSION_END,
  UserPromptSubmit: TYPES.PROMPT,
  Stop: TYPES.STOP,
  SubagentStart: TYPES.AGENT_START,
  SubagentStop: TYPES.AGENT_STOP,
  PreToolUse: TYPES.TOOL_PRE,
  PostToolUse: TYPES.TOOL_POST,
  PostToolUseFailure: TYPES.TOOL_FAIL,
  Notification: TYPES.NOTIFY,
};
const INTERNAL = new Set([
  TYPES.QUESTION_OPEN,
  TYPES.QUESTION_ANSWERED,
  TYPES.DECISION_RECORDED,
  TYPES.SESSION_MODE,
]);

export const LIMITS = Object.freeze({ prompt: 300, message: 500, command: 500, text: 500, prUrls: 10 });

const PR_URL = /https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/\d+/g;
const RUN_ID = /\b\d{8}-\d{4}-[a-z0-9]+(?:-[a-z0-9]+)*/;
const MAX_SLUG_TOTAL = 13 + 24;

const str = (v) => (typeof v === 'string' && v !== '' ? v : null);
const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});

function trunc(text, max) {
  if (typeof text !== 'string') return null;
  const clean = scrub(text);
  return clean.length > max ? clean.slice(0, max - 1) + '…' : clean;
}

function toIso(v, fallback) {
  if (typeof v === 'string' || typeof v === 'number') {
    const d = new Date(v);
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }
  return fallback;
}

// Plain-text view of a tool response (string, {stdout, stderr}, {content: [...]}).
function responseText(r) {
  if (r == null) return '';
  if (typeof r === 'string') return r;
  try {
    return JSON.stringify(r) ?? '';
  } catch {
    return '';
  }
}

function prUrls(...texts) {
  const seen = new Set();
  for (const t of texts) {
    if (typeof t !== 'string') continue;
    for (const m of t.matchAll(PR_URL)) {
      seen.add(m[0]);
      if (seen.size >= LIMITS.prUrls) return [...seen];
    }
  }
  return [...seen];
}

function runIdFrom(...texts) {
  for (const t of texts) {
    if (typeof t !== 'string') continue;
    const m = t.match(RUN_ID);
    if (m && m[0].length <= MAX_SLUG_TOTAL) return m[0];
  }
  return null;
}

const GH_PR_CREATE = /(?:^|[\s;&|(])gh\s+pr\s+create\b/;
const GIT_PUSH = /(?:^|[\s;&|(])git(?:\s+-[^\s]+(?:\s+[^\s-][^\s]*)?)*\s+push\b/;

const PR_COMMAND = /(?:^|[\n;&|(]\s*)(?:gh\s+pr\s|(?:\S*\/)?fleet\s+(?:run\s+(?:pr|status)|ci-wait)\b)/;
const PR_TOOL = /^(?:Agent|SubagentHandback)$|^mcp__.*(?:pull_request|[_-]pr(?:_|$))/;

// The PRs an event ties to its session. A prompt or a reply naming one counts. Tool output counts
// only from a command or tool that works with PRs: reading a file that mentions one does not.
export function eventPrUrls(type, data) {
  const urls = Array.isArray(data?.pr_urls) ? data.pr_urls : [];
  if (type !== TYPES.TOOL_POST && type !== TYPES.TOOL_FAIL) return urls;
  const about = data.pr_create === true || data.git_push === true || PR_TOOL.test(data.tool_name ?? '') || PR_COMMAND.test(data.command ?? '');
  return about ? urls : [];
}

function exitCodeOf(input, resp) {
  const r = obj(resp);
  for (const k of ['exit_code', 'exitCode', 'returncode']) {
    if (Number.isInteger(r[k])) return r[k];
  }
  const m = typeof input.error === 'string' && input.error.match(/exit code:?\s*(-?\d+)/i);
  return m ? Number(m[1]) : null;
}

function sanitize(v, depth = 0) {
  if (typeof v === 'string') return trunc(v, LIMITS.text);
  if (v == null || typeof v === 'number' || typeof v === 'boolean') return v ?? null;
  if (depth >= 4) return null;
  if (Array.isArray(v)) return v.slice(0, 20).map((x) => sanitize(x, depth + 1));
  if (typeof v === 'object') {
    return Object.fromEntries(Object.entries(v).slice(0, 40).map(([k, x]) => [k, sanitize(x, depth + 1)]));
  }
  return null;
}

function hookData(type, p) {
  const ti = obj(p.tool_input);
  const resp = p.tool_response;
  const isTool = type === TYPES.TOOL_PRE || type === TYPES.TOOL_POST || type === TYPES.TOOL_FAIL;
  const fullCommand = typeof ti.command === 'string' ? ti.command : null;
  const outText = type === TYPES.TOOL_POST ? responseText(resp) : typeof p.error === 'string' ? p.error : '';
  const isAgentCall = isTool && p.tool_name === 'Agent';
  const lastMsg = typeof p.last_assistant_message === 'string' ? p.last_assistant_message : null;

  const data = {
    prompt: trunc(p.prompt, LIMITS.prompt),
    last_assistant_message: trunc(lastMsg, LIMITS.message),
    transcript_path: str(p.transcript_path),
    agent_transcript_path: str(p.agent_transcript_path),
    tool_name: isTool ? str(p.tool_name) : null,
    tool_use_id: str(p.tool_use_id),
    command: trunc(fullCommand, LIMITS.command),
    file_path: str(ti.file_path) ?? str(ti.notebook_path),
    description: isAgentCall ? trunc(ti.description, LIMITS.prompt) : null,
    subagent_type: isAgentCall ? str(ti.subagent_type) : null,
    background: isAgentCall ? ti.run_in_background === true || obj(resp).isAsync === true || obj(resp).status === 'async_launched' : null,
    run_id: isAgentCall ? runIdFrom(ti.prompt, ti.description) : runIdFrom(p.prompt),
    notification_type: str(p.notification_type),
    message: trunc(p.message, LIMITS.message),
    pr_create: fullCommand !== null && GH_PR_CREATE.test(fullCommand),
    git_push: fullCommand !== null && GIT_PUSH.test(fullCommand),
    pr_urls: prUrls(outText, lastMsg, p.prompt),
  };

  if (type === TYPES.TOOL_POST || type === TYPES.TOOL_FAIL) {
    const exit = exitCodeOf(p, resp);
    data.exit_code = exit;
    data.failed = type === TYPES.TOOL_FAIL || (exit !== null && exit !== 0);
    if (type === TYPES.TOOL_FAIL) data.error = trunc(p.error, LIMITS.message);
  }
  return data;
}

/**
 * @returns {{ts:string,type:string,sessionId:?string,agentId:?string,parentId:?string,
 *   agentType:?string,model:?string,cwd:?string,hostSessionId:?string,data:object}}
 */
export function normalize(input, opts) {
  const { source, event, payload } = obj(input);
  const now = obj(opts).now;
  const p = obj(payload);
  const fallback = new Date(typeof now === 'function' ? now() : (now ?? Date.now()));
  const ts = toIso(p.timestamp ?? p.ts, Number.isNaN(fallback.getTime()) ? new Date().toISOString() : fallback.toISOString());

  let type = HOOK_TYPES[event] ?? (INTERNAL.has(event) ? event : TYPES.UNKNOWN);
  let data;
  try {
    if (INTERNAL.has(type)) data = sanitize(p.data ?? p) ?? {};
    else if (type === TYPES.UNKNOWN) data = { event: str(event), source: str(source), raw: sanitize(p) };
    else data = hookData(type, p);
  } catch {
    data = {};
  }
  if (INTERNAL.has(type) && (data === null || typeof data !== 'object')) data = {};

  return {
    ts,
    type,
    sessionId: str(p.session_id),
    agentId: str(p.agent_id),
    parentId: str(p.parent_session),
    agentType: str(p.agent_type),
    model: str(p.model),
    cwd: str(p.cwd),
    hostSessionId: str(p.host_session),
    data,
  };
}
