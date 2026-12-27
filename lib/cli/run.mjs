import { existsSync, readdirSync, readFileSync, realpathSync, writeFileSync, chmodSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { appendEvent, readJournal } from '../journal.mjs';
import { fleetHome, runDir, ensureDir, SECRET_FILE_MODE } from '../paths.mjs';
import { makeRunId, isRunId, branchFor } from '../runid.mjs';
import { loadPolicy } from '../policy.mjs';
import { commit, publish } from '../publish.mjs';
import {
  git, mainRepo, defaultBranch, fetchBase, originBranch, commitCount, addWorktree, removeWorktree, ensureExclude, listWorktrees,
} from '../git.mjs';

export const summary = 'a run: new, sync, approve-push, list, status, commit, pr, cleanup';

const WORKFLOWS = ['ship', 'discuss'];
const USAGE = `usage: fleet run <subcommand> ...
  new "<goal>" [--repo <path>] [--issue ref] [--workflow ship|discuss] [--allow-stale]
  sync <run> [--allow-stale]
       (run before building: fetches the base, updates a branch with no commits of its own,
        brings back a missing worktree; --allow-stale: go on when the fetch fails, only if the user says so)
  approve-push <run>
  list
  status <run>
  commit <run> -m "<subject>" [--body-file <f>] [--no-checks] -- <file>...
  pr <run> --title "<t>" --body-file <f> [--allow-file <path>]... [--check]
       (--check: only the gate, pushes nothing; --allow-file: let a file outside the brief's list through)
  cleanup <run> [--keep-branch] [--force]
`;

// Flags that may be given more than once; their value is a list.
const REPEATABLE = new Set(['allow-file']);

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
    else if (a === '--allow-stale') flags['allow-stale'] = true;
    else if (a.startsWith('--') && a.length > 2) {
      const eq = a.indexOf('=');
      const name = eq > 0 ? a.slice(2, eq) : a.slice(2);
      const value = eq > 0 ? a.slice(eq + 1) : (args[++i] ?? '');
      if (REPEATABLE.has(name)) (flags[name] ??= []).push(value);
      else flags[name] = value;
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

const short = (repo, ref) => git(['rev-parse', '--short', ref], repo).stdout;
const refName = (ref) => ref.replace(/^refs\/(remotes|heads)\//, '');

// The base to build on, fetched now. A failed fetch stops the command unless --allow-stale;
// every way the base can be stale or partial is returned as a warning.
function latestBase(repo, name, allowStale) {
  const base = fetchBase(repo, name);
  if (base.error && !allowStale) {
    return {
      error: `cannot fetch ${name} from origin, so the latest ${name} is not known: ${base.error}\n` +
        'Fix the connection or the remote and run it again. Only if the user accepts a possibly stale base: --allow-stale.',
    };
  }
  if (!base.ref) return { error: `base branch '${name}' does not exist` };
  const warnings = [];
  if (!base.remote) warnings.push(`no origin remote: the base is the local ${name}, which may be out of date`);
  if (base.error) warnings.push(`fetch failed, ${refName(base.ref)} may be stale: ${base.error}`);
  const local = `refs/heads/${name}`;
  if (base.ref !== local) {
    const ahead = commitCount(repo, `${base.ref}..${local}`);
    if (ahead) warnings.push(`local ${name} has ${ahead} commit(s) that are not on origin/${name}; the run does not include them`);
  }
  return { ref: base.ref, warnings };
}

const baseLines = (repo, base) => [
  `base: ${refName(base.ref)} ${short(repo, base.ref)}`,
  ...base.warnings.map((w) => `WARNING: ${w}`),
];

async function newRun(pos, flags) {
  const goal = pos[0];
  if (!goal || !goal.trim()) return fail('new needs a goal');
  const workflow = flags.workflow ?? 'ship';
  if (!WORKFLOWS.includes(workflow)) return fail(`--workflow must be one of: ${WORKFLOWS.join(', ')}`);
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
  const name = loaded.policy.baseBranch || defaultBranch(repo);
  if (!name) return fail('cannot tell the base branch; set baseBranch in .claude/agent-fleet.json');
  // discuss changes no code, so it needs no fetch.
  const base = workflow === 'discuss' ? null : latestBase(repo, name, !!flags['allow-stale']);
  if (base?.error) return fail(base.error);

  const id = makeRunId(goal, new Date());
  const dir = runDir(id);
  if (existsSync(dir)) return fail(`run ${id} already exists; wait a minute or change the goal`);
  const isolated = !!base;
  const branch = isolated ? branchFor(id) : undefined;
  const worktree = isolated ? join(repo, '.worktrees', id) : undefined;

  ensureDir(dir);
  appendEvent(id, 'run_started', { goal, workflow, issue: flags.issue, repo, branch, worktree });
  if (isolated) {
    ensureExclude(repo, '.worktrees/');
    const wt = addWorktree(repo, worktree, branch, base.ref);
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
  lines.push(`policy: ${loaded.path ?? 'defaults'}`);
  if (base) lines.push(...baseLines(repo, base));
  process.stdout.write(lines.join('\n') + '\n');
  return 0;
}

// The sha of the last commit `fleet run commit` journaled for the run.
const lastCommit = (events) =>
  events
    .filter((e) => e.kind === 'step' && e.step === 'commit')
    .map((e) => /^[0-9a-f]{7,40}\b/.exec(e.note ?? '')?.[0])
    .filter(Boolean)
    .pop();

// True only for a linked worktree rooted at `path`. A plain folder under .worktrees/ belongs
// to the main checkout, so a command run in it would act there.
function isRunWorktree(repo, path) {
  const top = git(['rev-parse', '--show-toplevel'], path);
  if (top.code !== 0) return false;
  const real = realpathSync(path);
  return realpathSync(top.stdout) === real && real !== realpathSync(repo);
}

// Brings back a run's missing worktree from its branch. Returns { lines } or { error }.
function restoreWorktree(repo, id, events, worktree, baseRef) {
  const branch = branchFor(id);
  // A folder deleted by hand stays registered and blocks the add. This drops only that entry;
  // prune would drop every missing worktree's. With no entry it fails, which is fine.
  git(['worktree', 'remove', worktree], repo);
  const has = (ref) => git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], repo).code === 0;
  let args = ['worktree', 'add', worktree, branch];
  let note = `recreated the worktree from ${branch}`;
  if (!has(`refs/heads/${branch}`)) {
    const remote = originBranch(repo, branch);
    const error = remote.error ?? (remote.has ? fetchBase(repo, branch).error : null);
    if (error) return { error: `${branch} is gone locally and origin could not be checked, so nothing was recreated: ${error}` };
    if (remote.has) {
      const last = lastCommit(events);
      if (last && git(['merge-base', '--is-ancestor', last, `refs/remotes/origin/${branch}`], repo).code !== 0) {
        return { error: `origin/${branch} does not contain ${last}, the run's last commit. Nothing was recreated; find the commit (git reflog) first.` };
      }
      args = ['worktree', 'add', '--no-track', '-b', branch, worktree, `refs/remotes/origin/${branch}`];
      note = `recreated the worktree and ${branch} from origin/${branch}`;
    } else if (events.some((e) => e.kind === 'step' && e.step === 'commit')) {
      return { error: `${branch} is gone, locally and on origin, but the run committed to it. Nothing was recreated; find the commits (git reflog) first.` };
    } else {
      args = ['worktree', 'add', '--no-track', '-b', branch, worktree, baseRef];
      note = `WARNING: ${branch} was gone and had no recorded commits; recreated it from ${refName(baseRef)}`;
    }
  }
  const added = git(args, repo);
  if (added.code !== 0) return { error: `git worktree add failed: ${added.stderr}` };
  return { lines: [note] };
}

// Run before building. It only ever fast-forwards a branch with no commits of its own.
function sync(pos, flags) {
  const [id] = pos;
  const r = loadRun(id);
  if (r.error) return fail(r.error);
  const started = r.events.find((e) => e.kind === 'run_started');
  const { repo, worktree } = started ?? {};
  if (!repo || !existsSync(repo)) return fail(`the repository of ${id} is not known or is gone`);
  if (!worktree) return fail(`run ${id} has no worktree; it is not a build`);
  let name;
  try {
    name = loadPolicy(repo).policy.baseBranch || defaultBranch(repo);
  } catch (e) {
    return fail(e.message);
  }
  if (!name) return fail('cannot tell the base branch; set baseBranch in .claude/agent-fleet.json');
  const base = latestBase(repo, name, !!flags['allow-stale']);
  if (base.error) return fail(base.error);

  const lines = [`worktree: ${worktree}`, ...baseLines(repo, base)];
  if (!existsSync(worktree)) {
    const restored = restoreWorktree(repo, id, r.events, worktree, base.ref);
    if (restored.error) return fail(restored.error);
    lines.push(...restored.lines);
  }
  const branch = branchFor(id);
  if (!isRunWorktree(repo, worktree)) return fail(`${worktree} is not the run's worktree; nothing changed. Move it away and run sync again.`);
  const current = git(['symbolic-ref', '--quiet', '--short', 'HEAD'], worktree).stdout;
  if (current !== branch) return fail(`the worktree is on '${current || 'a detached HEAD'}', not on ${branch}`);

  const behind = commitCount(worktree, `HEAD..${base.ref}`);
  const own = commitCount(worktree, `${base.ref}..HEAD`);
  if (!behind) lines.push(`up to date with ${refName(base.ref)}`);
  else if (own) {
    lines.push(`WARNING: not updated: ${branch} lacks ${behind} commit(s) of ${refName(base.ref)} and has ${own} of its own. Nothing was rewritten; merging ${refName(base.ref)} is the user's choice.`);
  } else {
    const from = git(['rev-parse', 'HEAD'], worktree).stdout;
    const moved = git(['merge', '--ff-only', '--no-overwrite-ignore', '--no-autostash', '--quiet', base.ref], worktree);
    if (moved.code !== 0) return fail(`cannot fast-forward ${branch} to ${refName(base.ref)}, nothing changed: ${moved.stderr}`);
    const changed = git(['diff', '--name-only', `${from}..HEAD`], worktree).stdout.split('\n').filter(Boolean);
    lines.push(`updated: ${behind} new commit(s) on ${refName(base.ref)}. Check the plan still fits. Changed files (${changed.length}):`);
    lines.push(...changed.slice(0, 20).map((f) => `  ${f}`));
  }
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
    const title = goal.replace(/\s+/g, ' ').slice(0, 60);
    process.stdout.write(`${id} | ${title} | ${last} | ${prUrl(ev) ?? 'no PR'}\n`);
  }
  return 0;
}

function status(pos) {
  const [id] = pos;
  const r = loadRun(id);
  if (r.error) return fail(r.error);
  const ev = r.events;
  const ended = [...ev].reverse().find((e) => e.kind === 'run_ended');
  const out = [`run id: ${id}`, `state: ${ended ? `ended (${ended.outcome ?? ''})`.replace(' ()', '') : 'open'}`];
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
  if (sub === 'pr') return report(publish(id, { title: flags.title, body, checkOnly: !!flags.check, allowFiles: flags['allow-file'] }));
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
  let base = null;
  try {
    base = loadPolicy(repo).policy.baseBranch || defaultBranch(repo);
  } catch {
    // an unreadable policy only makes cleanup keep more
  }
  // A run starts from origin's base, which the local one may trail, so -d alone would keep it.
  const onBase = (b) => !!base && git(['merge-base', '--is-ancestor', `refs/heads/${b}`, `refs/remotes/origin/${base}`], repo).code === 0;
  for (const b of branches.filter(isMine)) {
    if (keepBranches.has(b)) continue;
    const pushed = git(['for-each-ref', `refs/remotes/*/${b}`], repo).stdout !== '';
    // -d refuses an unmerged branch and -D is used only when origin's base has every commit.
    if (flags['keep-branch'] || pushed || git(['branch', onBase(b) ? '-D' : '-d', b], repo).code !== 0) kept.push(b);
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
  if (sub === 'sync') return sync(rest, flags);
  if (sub === 'approve-push') return approvePush(rest);
  if (sub === 'list') return list();
  if (sub === 'status') return status(rest);
  if (sub === 'commit' || sub === 'pr') return write(sub, rest, flags, files);
  if (sub === 'cleanup') return cleanup(rest, flags);
  return fail(`unknown subcommand '${sub}'\n${USAGE.trimEnd()}`);
}
