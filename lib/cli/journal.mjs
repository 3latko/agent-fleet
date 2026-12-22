import { existsSync } from 'node:fs';
import { appendEvent, readJournal } from '../journal.mjs';
import { runDir } from '../paths.mjs';
import { isRunId } from '../runid.mjs';

export const summary = 'write run journal events: start, step, needs-input, decision, end';

const USAGE = `usage: fleet journal <subcommand> <run-id> ...
  start <run> --workflow <w> [--issue ref]
  step <run> <step> running|done|failed|waiting [--note t] [--workflow w]
  needs-input <run> "<question>" [--agent a]
  decision <run> D<n> "<text>"
  end <run> --outcome "<line>" [--pr url]
All subcommands accept --caused-by <seq>.
`;

const STATUSES = ['running', 'done', 'failed', 'waiting'];

function parse(args) {
  const pos = [];
  const flags = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith('--') && a.length > 2) {
      const eq = a.indexOf('=');
      if (eq > 0) flags[a.slice(2, eq)] = a.slice(eq + 1);
      else if (a === '--help') flags.help = true;
      else flags[a.slice(2)] = args[++i] ?? '';
    } else pos.push(a);
  }
  return { pos, flags };
}

function fail(msg) {
  process.stderr.write(`fleet journal: ${msg}\n`);
  return 1;
}

function toSeq(s) {
  if (!/^\d+$/.test(String(s))) return null;
  return Number(s);
}

export async function main(args) {
  const { pos, flags } = parse(args);
  const [sub, runId, ...rest] = pos;
  if (flags.help || !sub || sub === 'help') {
    process.stdout.write(USAGE);
    return flags.help || sub === 'help' ? 0 : 1;
  }
  if (!['start', 'step', 'needs-input', 'decision', 'end'].includes(sub)) {
    return fail(`unknown subcommand '${sub}'\n${USAGE.trimEnd()}`);
  }
  if (!isRunId(runId)) return fail(`'${runId ?? ''}' is not a run id`);
  if (sub !== 'start' && !existsSync(runDir(runId))) return fail(`no such run: ${runId}`);

  let causedBy = null;
  if (flags['caused-by'] !== undefined) {
    causedBy = toSeq(flags['caused-by']);
    if (causedBy === null) return fail('--caused-by needs a sequence number');
  }
  const events = readJournal(runId);
  const log = (kind, fields) => {
    const e = appendEvent(runId, kind, fields, { causedBy });
    process.stdout.write(`${kind} #${e.seq}\n`);
    return e;
  };

  if (sub === 'start') {
    if (!flags.workflow) return fail('start needs --workflow');
    log('run_started', { workflow: flags.workflow, issue: flags.issue });
    return 0;
  }

  if (sub === 'step') {
    const [step, status] = rest;
    if (!step || !STATUSES.includes(status)) return fail(`step needs <step> and a status: ${STATUSES.join('|')}`);
    const workflow = flags.workflow ?? [...events].reverse().find((e) => e.workflow)?.workflow;
    log('step', { workflow, step, status, note: flags.note });
    return 0;
  }

  if (sub === 'needs-input') {
    if (!rest[0]) return fail('needs-input needs a question');
    log('needs_input', { question: rest[0], agent: flags.agent });
    return 0;
  }

  if (sub === 'decision') {
    const [id, text] = rest;
    if (!/^D\d+$/.test(id ?? '') || !text) return fail('decision needs D<n> and a text');
    log('decision', { id, text });
    return 0;
  }

  // end
  if (!flags.outcome) return fail('end needs --outcome');
  log('run_ended', { outcome: flags.outcome, prUrl: flags.pr });
  return 0;
}
