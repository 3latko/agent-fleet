#!/usr/bin/env node
// Journal hook for the Agent tool (PLAN D3, §4.5). Logs delegations into the run journal when
// the brief carries a `run id:` line for an existing run. Never decides anything: prints
// nothing, and fails open on any error (D14).
import { readFileSync } from 'node:fs';
import { isMain } from './entry.mjs';
import { appendEvent, readJournal } from '../../lib/journal.mjs';
import { bareAgentId, prUrlsOf, runIdFromBrief, statusOf } from '../../lib/results.mjs';

export { runIdFromBrief };

// A tool response is a string, {handbackReport: {text}}, {content: [{text}]}, or
// {result|output|text}; flatten it to text.
export function responseText(r) {
  if (r == null) return '';
  if (typeof r === 'string') return r;
  if (Array.isArray(r)) return r.map(responseText).filter(Boolean).join('\n');
  if (typeof r === 'object') {
    // A helper that reported with SubagentHandback: `content` then holds only a pointer to it.
    if (typeof r.handbackReport?.text === 'string') return r.handbackReport.text;
    if (r.content !== undefined) return responseText(r.content);
    for (const k of ['text', 'result', 'output']) if (typeof r[k] === 'string') return r[k];
  }
  return '';
}

function onPre(input, runId) {
  const events = readJournal(runId);
  if (!events.some((e) => e.kind === 'run_started')) {
    appendEvent(runId, 'run_started', { sessionId: input.session_id, cwd: input.cwd });
  }
  const ti = input.tool_input;
  appendEvent(runId, 'delegation', {
    sessionId: input.session_id,
    cwd: input.cwd,
    agent: ti.subagent_type,
    model: ti.model,
    effort: ti.effort,
    description: ti.description,
    toolUseId: input.tool_use_id,
    brief: ti.prompt,
  });
}

// A background launch: PostToolUse comes back at once, with or without run_in_background in
// the input.
function isAsyncLaunch(input) {
  const r = input.tool_response;
  return input.tool_input.run_in_background === true || r?.isAsync === true || r?.status === 'async_launched';
}

// Kept for the SubagentStop hook, which writes this helper's delegation_done. Readers that
// don't know the kind skip it.
function onLaunch(input, runId, events, delegation) {
  const { toolUseId } = delegation;
  if (events.some((e) => e.kind === 'agent_launched' && e.toolUseId === toolUseId)) return;
  const agentId = bareAgentId(input.tool_response?.agentId ?? input.tool_response?.agent_id) ?? undefined;
  appendEvent(
    runId,
    'agent_launched',
    { sessionId: input.session_id, cwd: input.cwd, toolUseId, agentId },
    { causedBy: delegation.seq },
  );
}

function onDone(input, runId, failed) {
  const events = readJournal(runId);
  const delegation = events.find((e) => e.kind === 'delegation' && e.toolUseId === input.tool_use_id);
  if (!delegation) return;
  // At launch there is no result yet, so no delegation_done.
  if (!failed && isAsyncLaunch(input)) return onLaunch(input, runId, events, delegation);
  if (events.some((e) => e.kind === 'delegation_done' && e.toolUseId === input.tool_use_id)) return;
  const result = failed ? String(input.error ?? '') : responseText(input.tool_response);
  const status = failed ? 'failed' : (statusOf(result) ?? 'unknown');
  appendEvent(
    runId,
    'delegation_done',
    {
      sessionId: input.session_id,
      cwd: input.cwd,
      toolUseId: input.tool_use_id,
      agentId: input.agent_id ?? input.tool_response?.agentId ?? input.tool_response?.agent_id,
      status,
      result: result || undefined,
      prUrls: prUrlsOf(result),
    },
    { causedBy: delegation.seq },
  );
}

function main() {
  let input;
  try {
    input = JSON.parse(readFileSync(0, 'utf8'));
  } catch {
    return;
  }
  if (input?.tool_name !== 'Agent' || typeof input.tool_use_id !== 'string') return;
  if (!input.tool_input || typeof input.tool_input !== 'object') return;
  const runId = runIdFromBrief(input.tool_input.prompt);
  if (!runId) return;
  const event = input.hook_event_name;
  if (event === 'PreToolUse') onPre(input, runId);
  else if (event === 'PostToolUse') onDone(input, runId, false);
  else if (event === 'PostToolUseFailure') onDone(input, runId, true);
}

if (isMain(import.meta.url)) {
  try {
    main();
  } catch {
    // fail open (D14)
  }
}
