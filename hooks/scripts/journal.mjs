#!/usr/bin/env node
// Journal hook for the Agent tool (PLAN D3, §4.5). Logs delegations into the run journal when
// the brief carries a `run id:` line for an existing run. Never decides anything: prints
// nothing, and fails open on any error (D14).
import { readFileSync, existsSync } from 'node:fs';
import { isMain } from './entry.mjs';
import { appendEvent, readJournal } from '../../lib/journal.mjs';
import { runDir } from '../../lib/paths.mjs';
import { isRunId } from '../../lib/runid.mjs';

const PR_URL = /https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/g;

export function runIdFromBrief(prompt) {
  if (typeof prompt !== 'string') return null;
  const m = /^[ \t]*run id:[ \t]*(\S+)[ \t]*$/m.exec(prompt);
  if (!m || !isRunId(m[1]) || !existsSync(runDir(m[1]))) return null;
  return m[1];
}

// A tool response is a string, {content: [{text}]}, or {result|output|text}; flatten it to text.
export function responseText(r) {
  if (r == null) return '';
  if (typeof r === 'string') return r;
  if (Array.isArray(r)) return r.map(responseText).filter(Boolean).join('\n');
  if (typeof r === 'object') {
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

function onDone(input, runId, failed) {
  const events = readJournal(runId);
  // A background Agent call (run_in_background) returns from PostToolUse at launch, not at
  // completion, so there is no result to log yet; writing delegation_done here would be wrong.
  if (!failed && input.tool_input.run_in_background === true) return;
  const delegation = events.find((e) => e.kind === 'delegation' && e.toolUseId === input.tool_use_id);
  if (!delegation) return;
  if (events.some((e) => e.kind === 'delegation_done' && e.toolUseId === input.tool_use_id)) return;
  const result = failed ? String(input.error ?? '') : responseText(input.tool_response);
  const status = failed ? 'failed' : (/^[ \t]*status:[ \t]*(\w+)/m.exec(result)?.[1] ?? 'unknown');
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
      prUrls: [...new Set(result.match(PR_URL) ?? [])],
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
