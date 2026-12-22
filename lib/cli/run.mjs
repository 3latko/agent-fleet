import { existsSync, readdirSync, readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { appendEvent, readJournal } from '../journal.mjs';
import { fleetHome, runDir, ensureDir, SECRET_FILE_MODE } from '../paths.mjs';
import { makeRunId, isRunId, branchFor } from '../runid.mjs';
import { loadPolicy } from '../policy.mjs';
import { commit, publish } from '../publish.mjs';
import { git, mainRepo, defaultBranch, addWorktree, removeWorktree, ensureExclude, listWorktrees } from '../git.mjs';

export const summary = 'a run: new, approve-push, list, status, commit, pr, cleanup';

const WORKFLOWS = ['ship', 'discuss'];
const USAGE = `usage: fleet run <subcommand> ...
  new "<goal>" [--repo <path>] [--tier n] [--issue ref] [--workflow ship|discuss]
  approve-push <run>
  list
  status <run>
  commit <run> -m "<subject>" [--body-file <f>] [--no-checks] -- <file>...
  pr <run> --title "<t>" --body-file <f>    (--check: only the gate, pushes nothing)
  cleanup <run> [--keep-branch] [--force]
`;

function parse(args) {
  const pos = [];
  const flags = {};
  let files = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--') {
      files = args.slice(i + 1);
      break;
    }
    if (a === '--help') flags.help = true;
    else if (a === '-m') flags.m = args[++i] ?? '';
    else if (a === '--no-checks') flags['no-checks'] = true;
    else if (a === '--check') flags.check = true;
    else if (a === '--keep-branch') flags['keep-branch'] = true;
    else if (a === '--force') flags.force = true;
    else if (a.startsWith('--') && a.length > 2) {
      const eq = a.indexOf('=');
      if (eq > 0) flags[a.slice(2, eq)] = a.slice(eq + 1);
      else flags[a.slice(2)] = args[++i] ?? '';
    } else pos.push(a);
  }
  return { pos, flags, files };
}

function fail(msg) {
  process.stderr.write(`fleet run: ${msg}\n`);
  return 1;
}

function loadRun(id) {
  if (!isRunId(id)) return { error: `'${id ?? ''}' is not a run id` };
  if (!existsSync(runDir(id))) return { error: `no such run: ${id}` };
  return { events: readJournal(id) };
}

async function newRun(pos, flags) {
  const goal = pos[0];
  if (!goal || !goal.trim()) return fail('new needs a goal');
  const workflow = flags.workflow ?? 'ship';
  if (!WORKFLOWS.includes(workflow)) return fail(`--workflow must be one of: ${WORKFLOWS.join(', ')}`);
  let tier;
  if (flags.tier !== undefined) {
    if (!/^[0-3]$/.test(flags.tier)) return fail('--tier must be 0, 1, 2 or 3');
    tier = Number(flags.tier);
  }
  const start = resolve(flags.repo ?? process.cwd());
  if (!existsSync(start)) return fail(`no such folder: ${start}`);
  const repo = mainRepo(start);
  if (!repo) return fail(`not a git repository: ${start}`);

  let loaded;
  try {
    loaded = loadPolicy(repo);
  } catch (e) {
    return fail(e.message);
  }
  const base = loaded.policy.baseBranch || defaultBranch(repo);
  if (!base) return fail('cannot tell the base branch; set baseBranch in .claude/agent-fleet.json');
  if (git(['rev-parse', '--verify', '--quiet', `${base}^{commit}`], repo).code !== 0) {
    return fail(`base branch '${base}' does not exist`);
  }

  const id = makeRunId(goal, new Date());
  const dir = runDir(id);
  if (existsSync(dir)) return fail(`run ${id} already exists; wait a minute or change the goal`);
  const isolated = workflow !== 'discuss';
  const branch = isolated ? branchFor(id) : undefined;
  const worktree = isolated ? join(repo, '.worktrees', id) : undefined;

  ensureDir(dir);
  appendEvent(id, 'run_started', { goal, workflow, tier, issue: flags.issue, repo, branch, worktree });
  if (isolated) {
    ensureExclude(repo, '.worktrees/');
    const wt = addWorktree(repo, worktree, branch, base);
    if (wt.code !== 0) {
      appendEvent(id, 'run_ended', { outcome: `worktree failed: ${wt.stderr.split('\n')[0]}` });
      return fail(`git worktree add failed: ${wt.stderr}`);
    }
  }

  const lines = [
    `run id: ${id}`,
    `run dir: ${dir}`,
    `repo: ${repo}`,
    `worktree: ${worktree ?? 'none'}`,
    `branch: ${branch ?? 'none'}`,
  ];
  if (tier !== undefined) lines.push(`tier: T${tier}`);
  lines.push(`policy: ${loaded.path ?? 'defaults'}`);
  process.stdout.write(lines.join('\n') + '\n');
  return 0;
}

function approvePush(pos) {
  const [id] = pos;
  const r = loadRun(id);
  if (r.error) return fail(r.error);
  const file = join(runDir(id), 'push-approved');
  writeFileSync(file, '', { mode: SECRET_FILE_MODE });
  chmodSync(file, SECRET_FILE_MODE);
  const workflow = [...r.events].reverse().find((e) => e.workflow)?.workflow;
  appendEvent(id, 'step', { workflow, step: 'push', status: 'done', note: 'approved' });
  process.stdout.write(`push approved for ${id}\n`);
  return 0;
}

function currentTier(events) {
  let t = null;
  for (const e of events) if ((e.kind === 'tier' || e.kind === 'run_started') && Number.isInteger(e.tier)) t = e.tier;
  return t;
}

// The last PR the journal knows: the run's end, else `fleet run pr`, else a helper's result.
function prUrl(events) {
  const lastUrl = (list) => (Array.isArray(list) ? list.filter((u) => typeof u === 'string' && u).pop() : undefined);
  const rev = [...events].reverse();
  return (
    rev.find((e) => e.kind === 'run_ended' && e.prUrl)?.prUrl ??
    rev.find((e) => e.kind === 'step' && e.prUrl)?.prUrl ??
    rev.map((e) => (e.kind === 'delegation_done' ? lastUrl(e.prUrls) : undefined)).find(Boolean)
  );
}

function list() {
  let ids = [];
  try {
    ids = readdirSync(join(fleetHome(), 'runs')).filter(isRunId).sort().reverse();
  } catch {
    // no runs yet
  }
  for (const id of ids) {
    const ev = readJournal(id);
    if (!ev.length || ev.some((e) => e.kind === 'run_ended')) continue;
    const goal = ev.find((e) => e.kind === 'run_started')?.goal ?? id.slice(14);
    const step = [...ev].reverse().find((e) => e.kind === 'step');
    const last = step ? `${step.step} ${step.status}` : 'no steps';
    const short = goal.replace(/\s+/g, ' ').slice(0, 60);
    process.stdout.write(`${id} | ${short} | ${last} | ${prUrl(ev) ?? 'no PR'}\n`);
  }
  return 0;
}

function status(pos) {
  const [id] = pos;
  const r = loadRun(id);
  if (r.error) return fail(r.error);
  const ev = r.events;
  const tier = currentTier(ev);
  const ended = [...ev].reverse().find((e) => e.kind === 'run_ended');
  const out = [`run id: ${id}`, `state: ${ended ? `ended (${ended.outcome ?? ''})`.replace(' ()', '') : 'open'}`];
  out.push(`tier: ${tier === null ? 'unknown' : `T${tier}`}`);
  out.push(`pr: ${prUrl(ev) ?? 'none'}`);
  out.push(`push approved: ${existsSync(join(runDir(id), 'push-approved')) ? 'yes' : 'no'}`);
  const steps = ev.filter((e) => e.kind === 'step').slice(-5);
  for (const s of steps) out.push(`step: ${s.step} ${s.status}${s.note ? ` (${s.note})` : ''}`);
  process.stdout.write(out.join('\n') + '\n');
  return 0;
}

function report(result) {
  const text = result.lines.join('\n') + '\n';
  if (result.ok) process.stdout.write(text);
  else process.stderr.write(`fleet run: ${text}`);
  return result.ok ? 0 : 1;
}

// commit and pr: the run must exist, and --body-file is read from where the command was called.
function write(sub, pos, flags, files) {
  const [id] = pos;
  const r = loadRun(id);
  if (r.error) return fail(r.error);
  let body;
  if (flags['body-file'] !== undefined) {
    try {
      body = readFileSync(resolve(flags['body-file']), 'utf8');
    } catch {
      return fail(`cannot read ${flags['body-file']}`);
    }
  }
  if (sub === 'pr') return report(publish(id, { title: flags.title, body, checkOnly: !!flags.check }));
  if (pos.length > 1) return fail('name files after --');
  return report(commit(id, { subject: flags.m, body, files, noChecks: !!flags['no-checks'] }));
}

function cleanup(pos, flags) {
  const [id] = pos;
  const r = loadRun(id);
  if (r.error) return fail(r.error);
  const started = r.events.find((e) => e.kind === 'run_started');
  const repo = started?.repo && existsSync(started.repo) ? started.repo : null;
  if (!repo) return fail(`the repository of ${id} is not known or is gone`);
  const mine = branchFor(id);
  const sub = new RegExp(`^${mine.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-t\\d+$`);
  const isMine = (b) => b === mine || sub.test(b ?? '');
  const removed = [];
  const keptWorktrees = [];
  for (const wt of listWorktrees(repo)) {
    if (!isMine(wt.branch)) continue;
    if (removeWorktree(repo, wt.path, { force: !!flags.force }).code === 0) removed.push(wt.path);
    else keptWorktrees.push(wt);
  }
  git(['worktree', 'prune'], repo);
  const keepBranches = new Set(keptWorktrees.map((w) => w.branch));
  const branches = git(['for-each-ref', '--format=%(refname:short)', 'refs/heads/agent/'], repo).stdout.split('\n');
  const kept = [];
  for (const b of branches.filter(isMine)) {
    if (keepBranches.has(b)) continue;
    const pushed = git(['for-each-ref', `refs/remotes/*/${b}`], repo).stdout !== '';
    // -d refuses an unmerged branch, so unpushed work is never lost here.
    if (flags['keep-branch'] || pushed || git(['branch', '-d', b], repo).code !== 0) kept.push(b);
  }
  process.stdout.write(`removed ${removed.length} worktree(s)\n`);
  for (const w of keptWorktrees) process.stdout.write(`kept worktree (uncommitted changes): ${w.path}\n`);
  if (kept.length) process.stdout.write(`kept branch: ${kept.join(', ')}\n`);
  return 0;
}

export async function main(args) {
  const { pos, flags, files } = parse(args);
  const [sub, ...rest] = pos;
  if (flags.help || sub === 'help' || !sub) {
    process.stdout.write(USAGE);
    return flags.help || sub === 'help' ? 0 : 1;
  }
  if (sub === 'new') return newRun(rest, flags);
  if (sub === 'approve-push') return approvePush(rest);
  if (sub === 'list') return list();
  if (sub === 'status') return status(rest);
  if (sub === 'commit' || sub === 'pr') return write(sub, rest, flags, files);
  if (sub === 'cleanup') return cleanup(rest, flags);
  return fail(`unknown subcommand '${sub}'\n${USAGE.trimEnd()}`);
}
