// The results log (PLAN D36, §4.10): one line per fleet helper that stops, and the
// delegation_done of a background helper (§4.5). The line holds numbers and names only: no
// brief, code, prompt or result text. Nothing is guessed: what can't be found is null.
import { appendFileSync, chmodSync, createReadStream, existsSync, openSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { loadConfig } from './config.mjs';
import { costUsd, usageFromTranscript } from './cost.mjs';
import { appendEvent, readJournal } from './journal.mjs';
import { fleetHome, runDir, SECRET_FILE_MODE } from './paths.mjs';
import { isRunId } from './runid.mjs';
import { scrub } from './scrub.mjs';

const PR_URL = /https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/g;
const STATUSES = new Set(['done', 'plan-ready', 'escalate', 'blocked', 'failed']);
const REMINDER = /<system-reminder\b[^>]*>[\s\S]*?<\/system-reminder\b[^>]*>/g;
const HANDBACK = 'SubagentHandback';
const PREFIX = 'agent-fleet:';

export function resultsPath() {
  return join(fleetHome(), 'results.jsonl');
}

export function runIdFromBrief(prompt) {
  if (typeof prompt !== 'string') return null;
  const m = /^[ \t]*run id:[ \t]*(\S+)[ \t]*$/m.exec(prompt);
  if (!m || !isRunId(m[1]) || !existsSync(runDir(m[1]))) return null;
  return m[1];
}

export const statusOf = (report) => /^[ \t]*status:[ \t]*([\w-]+)/m.exec(report ?? '')?.[1] ?? null;
export const prUrlsOf = (report) => [...new Set(String(report ?? '').match(PR_URL) ?? [])];
export const bareAgentId = (id) => (typeof id === 'string' && id ? id.replace(/^agent-/, '') : null);

const textOf = (content) => {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n');
};

// A message someone sent to the helper: not a tool result, not a harness note.
function promptText(entry) {
  if (entry.type !== 'user' || entry.isMeta) return '';
  const content = entry.message?.content;
  if (Array.isArray(content) && content.some((b) => b?.type === 'tool_result')) return '';
  return textOf(content).replace(REMINDER, '').trim();
}

// Reads the transcript line by line and keeps only what the log needs. Returns null when the
// brief names no existing run, or there is no assistant message. Unreadable lines are skipped.
export async function readTranscript(path) {
  // openSync throws on a missing file; a stream would report it too late.
  const input = createReadStream(path, { fd: openSync(path, 'r'), encoding: 'utf8' });
  const lines = createInterface({ input, crlfDelay: Infinity });
  let failure = null;
  input.on('error', (e) => (failure = e));
  let runId = null;
  let first = null;
  let last = null;
  let handback = null;
  let text = null;
  let textId = null;
  let model = null;
  const assistant = [];
  for await (const line of lines) {
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (!entry || typeof entry !== 'object') continue;
    const at = Date.parse(entry.timestamp);
    if (Number.isFinite(at)) {
      first = first === null ? at : Math.min(first, at);
      last = last === null ? at : Math.max(last, at);
    }
    const prompt = promptText(entry);
    if (prompt) {
      // The brief comes before the first answer. A later message is a resume, which makes an
      // earlier handback stale.
      if (!assistant.length) runId ??= runIdFromBrief(prompt);
      else handback = null;
    }
    const m = entry.type === 'assistant' ? entry.message : null;
    if (!m || typeof m !== 'object') continue;
    if (!runId) {
      input.destroy(); // the brief has no run: stop reading
      return null;
    }
    if (m.model === '<synthetic>') continue; // a note from the harness, not a model turn
    assistant.push({ type: 'assistant', message: { id: m.id, model: m.model, usage: m.usage } });
    if (typeof m.model === 'string') model = m.model;
    for (const block of Array.isArray(m.content) ? m.content : []) {
      if (block?.type !== 'tool_use') continue;
      // Work after a handback means the helper was resumed.
      handback = block.name === HANDBACK && typeof block.input?.message === 'string' ? block.input.message : null;
    }
    const said = textOf(m.content);
    if (said) {
      text = textId && m.id === textId ? `${text}\n${said}` : said;
      textId = m.id ?? null;
    }
  }
  if (failure) throw failure;
  if (!runId || !assistant.length) return null;
  const turns = new Set(assistant.map((e, i) => e.message.id ?? `anon:${i}`)).size;
  return { runId, first, last, handback, text, model, assistant, turns };
}

function readMeta(transcriptPath) {
  try {
    const meta = JSON.parse(readFileSync(transcriptPath.replace(/\.jsonl$/, '.meta.json'), 'utf8'));
    return meta && typeof meta === 'object' ? meta : {};
  } catch {
    return {};
  }
}

// By the Agent call's id (from the meta file), else the agent id, else the run and agent name
// when exactly one such call has no agent id recorded.
export function findDelegation(events, { toolUseId, agentId, agent }) {
  const calls = events.filter((e) => e.kind === 'delegation');
  const byCall = (id) => calls.find((e) => e.toolUseId === id);
  if (typeof toolUseId === 'string' && byCall(toolUseId)) return byCall(toolUseId);
  const named = events.filter((e) => e.kind !== 'delegation' && bareAgentId(e.agentId));
  if (agentId) {
    const hit = named.find((e) => bareAgentId(e.agentId) === agentId && byCall(e.toolUseId));
    if (hit) return byCall(hit.toolUseId);
  }
  const taken = new Set(named.map((e) => e.toolUseId));
  const open = calls.filter((e) => e.agent === agent && !taken.has(e.toolUseId));
  return open.length === 1 ? open[0] : null;
}

// The runs of `fleet run commit` between two times. One commit call journals one `check` event
// per command and stops at the first failure, with nothing that names the call. So a run of
// checks ends at a failed check, at the commit's `step` event, or when a command comes round
// again (a call that passed its checks and then committed nothing).
export function checkRuns(events, from, to) {
  if (from === null || to === null) return { checkRuns: null, passedFirstTime: null };
  const runs = [];
  let open = null;
  for (const e of events) {
    if (e.kind === 'step' && e.step === 'commit') open = null;
    if (e.kind !== 'check' || e.at !== 'commit') continue;
    const at = Date.parse(e.ts);
    if (!(at >= from && at <= to)) continue;
    const command = e.command ?? e.commandFile;
    if (!open || open.commands.has(command)) {
      open = { commands: new Set(), ok: true };
      runs.push(open);
    }
    open.commands.add(command);
    if (e.ok !== true) {
      open.ok = false;
      open = null;
    }
  }
  return runs.length ? { checkRuns: runs.length, passedFirstTime: runs[0].ok } : { checkRuns: null, passedFirstTime: null };
}

function costOf(assistant) {
  try {
    const usage = usageFromTranscript(assistant);
    if (!Object.keys(usage.byModel).length) return null;
    const cost = costUsd(usage, loadConfig().prices);
    return cost.unpriced.length ? null : Math.round(cost.usd * 1e6) / 1e6;
  } catch {
    return null; // a broken config: the user's prices are unknown
  }
}

function reportOf(event) {
  if (typeof event.result === 'string') return event.result;
  try {
    return event.resultFile ? readFileSync(event.resultFile, 'utf8') : '';
  } catch {
    return '';
  }
}

// A background helper (the journal hook noted its launch) gets its delegation_done here. A
// foreground one gets it from PostToolUse, after this hook, so it is only added to once the
// helper was resumed and says something new.
function journalDone(runId, delegation, { input, agentId, report }) {
  const events = readJournal(runId);
  const { toolUseId } = delegation;
  const earlier = events.filter((e) => e.kind === 'delegation_done' && e.toolUseId === toolUseId);
  const launched = events.some((e) => e.kind === 'agent_launched' && e.toolUseId === toolUseId);
  if (!launched && !earlier.length) return;
  const status = statusOf(report) ?? 'unknown';
  const previous = earlier.at(-1);
  if (previous && previous.status === status && reportOf(previous) === scrub(report)) return;
  appendEvent(
    runId,
    'delegation_done',
    {
      sessionId: delegation.sessionId ?? input.session_id,
      cwd: delegation.cwd ?? input.cwd,
      toolUseId,
      agentId: agentId ?? undefined,
      status,
      result: report || undefined,
      prUrls: prUrlsOf(report),
    },
    { causedBy: delegation.seq },
  );
}

// input: the SubagentStop hook input. Returns the line written, or null.
export async function recordStop(input) {
  const type = input?.agent_type;
  const path = input?.agent_transcript_path;
  if (typeof type !== 'string' || !type.startsWith(PREFIX) || typeof path !== 'string') return null;
  const t = await readTranscript(path);
  if (!t) return null;
  const meta = readMeta(path);
  const agentId = bareAgentId(input.agent_id);
  const delegation = findDelegation(readJournal(t.runId), { toolUseId: meta.toolUseId, agentId, agent: type });
  const report = t.handback ?? (input.last_assistant_message || t.text || '');
  const agent = type.slice(PREFIX.length);
  const status = statusOf(report);
  const checks = agent === 'builder' ? checkRuns(readJournal(t.runId), t.first, t.last) : { checkRuns: null, passedFirstTime: null };
  const line = {
    v: 1,
    ts: new Date().toISOString(),
    runId: t.runId,
    agentId,
    agent,
    model: t.model,
    effort: delegation?.effort ?? meta.effort ?? null,
    minutes: t.first === null ? null : Math.round((t.last - t.first) / 6000) / 10,
    turns: t.turns,
    costUsd: costOf(t.assistant),
    status: STATUSES.has(status) ? status : null,
    ...checks,
  };
  const file = resultsPath();
  appendFileSync(file, scrub(JSON.stringify(line)) + '\n', { mode: SECRET_FILE_MODE });
  chmodSync(file, SECRET_FILE_MODE);
  if (delegation) journalDone(t.runId, delegation, { input, agentId, report });
  return line;
}
