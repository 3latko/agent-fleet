// Commits and pull requests for a run (PLAN D16, D28, D34). Code enforces the limits here: only
// named files are staged, the policy's checks run first, only agent/run-<id> is pushed, never
// with force. Every function returns { ok, lines } so the CLI only prints.
import { spawnSync } from 'node:child_process';
import { chmodSync, closeSync, existsSync, lstatSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { appendEvent, readJournal } from './journal.mjs';
import { runDir, SECRET_FILE_MODE } from './paths.mjs';
import { branchFor } from './runid.mjs';
import { loadPolicy, reviewersFor, isProtected } from './policy.mjs';
import { git, defaultBranch } from './git.mjs';
import { loadConfig } from './config.mjs';
import { scrub } from './scrub.mjs';

const TAIL_LINES = 40;
const LINE_MAX = 500;
const SUBJECT = /^(feat|fix|refactor|test|docs|chore|perf|build|ci|style|revert)(\([^()]+\))?!?: \S/;
const SECRET_FILE = /(^|\/)(\.env(\.(?!example$|sample$|template$)[^/]+)?|id_(rsa|ed25519|ecdsa)|[^/]+\.(pem|p12|pfx|key))$/i;
const TEST_DIR = /(^|\/)(tests?|__tests__|specs?)\//i;
const TEST_NAME = /((\.|_|-)(test|spec)\.[^/.]+$)|(Tests?\.(swift|java|kt|cs)$)|((^|\/)test_[^/]+\.py$)/;

const stop = (...lines) => ({ ok: false, lines });
const tail = (text) =>
  text.replace(/\n+$/, '').split('\n').slice(-TAIL_LINES).map((l) => scrub(l.slice(0, LINE_MAX)));
const nul = (text) => text.split('\0').filter(Boolean);
const isTestFile = (p) => TEST_DIR.test(p) || TEST_NAME.test(p);

// The run's worktree and policy. It must still be on the run's own branch.
function openRun(id) {
  const events = readJournal(id);
  const started = events.find((e) => e.kind === 'run_started');
  const worktree = started?.worktree;
  if (!worktree || !existsSync(worktree)) return { error: `run ${id} has no worktree` };
  const branch = branchFor(id);
  const current = git(['symbolic-ref', '--quiet', '--short', 'HEAD'], worktree).stdout;
  if (current !== branch) return { error: `the worktree is on '${current || 'a detached HEAD'}', not on ${branch}` };
  let policy;
  try {
    policy = loadPolicy(worktree).policy;
  } catch (e) {
    return { error: e.message };
  }
  const workflow = started.workflow;
  return { id, events, worktree: realpathSync(worktree), branch, policy, workflow };
}

const head = (run) => git(['rev-parse', 'HEAD'], run.worktree).stdout;
const dirty = (run) => git(['status', '--porcelain', '--untracked-files=normal'], run.worktree).stdout;

// Runs the policy checks in order and stops at the first failure. Every run is journaled.
function runChecks(run, at) {
  const dir = mkdtempSync(join(tmpdir(), 'fleet-check-'));
  try {
    for (const [i, command] of run.policy.checks.entries()) {
      const log = join(dir, `${i}.log`);
      const fd = openSync(log, 'w', SECRET_FILE_MODE);
      const started = Date.now();
      const r = spawnSync(command, { cwd: run.worktree, shell: true, stdio: ['ignore', fd, fd] });
      closeSync(fd);
      const ok = r.status === 0;
      const exitCode = r.status ?? r.signal;
      appendEvent(run.id, 'check', { workflow: run.workflow, at, command, ok, exitCode, ms: Date.now() - started });
      if (!ok) return stop(`check failed (${exitCode}): ${command}`, ...tail(readFileSync(log, 'utf8')));
    }
    return { ok: true, lines: [] };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const checksFile = (id) => join(runDir(id), 'checks.json');

// Written only for a clean worktree, so it describes exactly that commit (PLAN §4.4).
function recordChecks(run) {
  if (!run.policy.checks.length || dirty(run)) return;
  const record = { commit: head(run), ok: true, checks: run.policy.checks, at: new Date().toISOString() };
  writeFileSync(checksFile(run.id), JSON.stringify(record) + '\n', { mode: SECRET_FILE_MODE });
  chmodSync(checksFile(run.id), SECRET_FILE_MODE);
}

function alreadyPassed(run) {
  try {
    const r = JSON.parse(readFileSync(checksFile(run.id), 'utf8'));
    return r.ok === true && r.commit === head(run) && JSON.stringify(r.checks) === JSON.stringify(run.policy.checks);
  } catch {
    return false;
  }
}

// A path inside the worktree as git wants it, or null. The parent is resolved, so a symlinked
// folder cannot lead outside.
function inside(worktree, path, from) {
  let dir = resolve(from, path);
  const rest = [];
  do {
    rest.unshift(basename(dir));
    dir = dirname(dir);
  } while (!existsSync(dir));
  const rel = relative(worktree, join(realpathSync(dir), ...rest));
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
  return rel.split(sep).join('/');
}

// Relative paths are read from where the command was called, when that is inside the worktree.
function callerDir(run) {
  const cwd = realpathSync(process.cwd());
  return cwd === run.worktree || cwd.startsWith(run.worktree + sep) ? cwd : run.worktree;
}

function namedFiles(run, files) {
  const from = callerDir(run);
  const out = [];
  for (const f of files) {
    const rel = inside(run.worktree, f, from);
    if (rel === null) return { error: `outside the worktree: ${f}` };
    if (SECRET_FILE.test(rel)) return { error: `looks like a secret, not committed: ${rel}` };
    const abs = join(run.worktree, rel);
    const stat = lstatSync(abs, { throwIfNoEntry: false });
    if (stat?.isDirectory()) return { error: `name files, not folders: ${f}` };
    if (!stat) {
      const tracked = nul(git(['--literal-pathspecs', 'ls-files', '-z', '--', rel], run.worktree).stdout);
      const staged = nul(git(['--literal-pathspecs', 'diff', '--cached', '--name-only', '--no-renames', '-z', '--', rel], run.worktree).stdout);
      if (![...tracked, ...staged].includes(rel)) return { error: `no such file: ${f}` };
    }
    out.push(rel);
  }
  return { files: [...new Set(out)] };
}

const isBuilder = (e) => e.kind === 'delegation' && /(^|:)builder$/.test(e.agent ?? '');

// Trailers as in SPEC §4, all in the last paragraph, with exactly one Co-Authored-By.
function message(run, subject, body) {
  const kept = [];
  let coAuthor = null;
  for (const line of body.split('\n')) {
    if (/^co-authored-by:/i.test(line)) coAuthor ??= line;
    else if (!/^(agent-run|agent|model):/i.test(line)) kept.push(line);
  }
  const builder = [...run.events].reverse().find(isBuilder);
  const trailers = [`Agent-Run: ${run.id}`, `Agent: ${builder ? 'builder' : 'main'}`];
  if (builder?.model) trailers.push(`Model: ${builder.model}`);
  trailers.push(coAuthor ?? 'Co-Authored-By: Claude <noreply@anthropic.com>');
  return [subject, kept.join('\n').trim(), trailers.join('\n')].filter(Boolean).join('\n\n') + '\n';
}

function subjectProblem(policy, subject) {
  if (!subject?.trim() || subject.includes('\n')) return 'the subject must be one line';
  if (policy.commit.style === 'conventional' && !SUBJECT.test(subject)) {
    return 'the subject must be a Conventional Commit: type(scope): subject';
  }
  const pattern = policy.commit.subjectPattern;
  if (!pattern) return null;
  try {
    return new RegExp(pattern).test(subject) ? null : `the subject must match ${pattern}`;
  } catch {
    return `commit.subjectPattern is not a valid regular expression: ${pattern}`;
  }
}

export function commit(id, { subject, body = '', files, noChecks = false }) {
  const run = openRun(id);
  if (run.error) return stop(run.error);
  if (noChecks && run.policy.checks.length) return stop('--no-checks is refused: the policy lists checks');
  const problem = subjectProblem(run.policy, subject);
  if (problem) return stop(problem);
  if (!files.length) return stop('name the files to commit after --');
  const named = namedFiles(run, files);
  if (named.error) return stop(named.error);

  if (!noChecks) {
    const checked = runChecks(run, 'commit');
    if (!checked.ok) return checked;
  }

  const specs = named.files;
  // A file that is already staged as deleted is unknown to `add`, so add only what it can find.
  const addable = specs.filter(
    (f) => lstatSync(join(run.worktree, f), { throwIfNoEntry: false }) || git(['--literal-pathspecs', 'ls-files', '--', f], run.worktree).stdout,
  );
  if (addable.length) {
    const added = git(['--literal-pathspecs', 'add', '-A', '--', ...addable], run.worktree);
    if (added.code !== 0) return stop(`git add failed: ${added.stderr}`);
  }
  if (git(['--literal-pathspecs', 'diff', '--cached', '--quiet', '--', ...specs], run.worktree).code === 0) {
    return stop('nothing to commit in the named files');
  }
  const dir = mkdtempSync(join(tmpdir(), 'fleet-msg-'));
  try {
    const file = join(dir, 'message');
    writeFileSync(file, scrub(message(run, subject, body)), { mode: SECRET_FILE_MODE });
    // With paths, git commits only those, even if something else was staged before.
    const done = git(['--literal-pathspecs', 'commit', '-q', '-F', file, '--', ...specs], run.worktree);
    if (done.code !== 0) return stop('git commit failed', ...tail(`${done.stdout}\n${done.stderr}`.trim()));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  if (!noChecks) recordChecks(run);
  const sha = head(run).slice(0, 7);
  appendEvent(id, 'step', { workflow: run.workflow, step: 'commit', status: 'done', note: `${sha} ${subject}` });
  const lines = [`committed ${sha}: ${subject}`];
  if (!run.policy.checks.length) lines.push('no checks ran');
  const left = dirty(run);
  if (left) lines.push('left uncommitted:', ...left.split('\n').slice(0, 10));
  return { ok: true, lines };
}

// The base as the remote has it, when there is a remote; otherwise the local branch.
function baseRef(run) {
  const name = run.policy.baseBranch || defaultBranch(run.worktree);
  if (!name) return { error: 'cannot tell the base branch; set baseBranch in .claude/agent-fleet.json' };
  git(['fetch', '--quiet', 'origin', name], run.worktree);
  for (const ref of [`refs/remotes/origin/${name}`, `refs/heads/${name}`]) {
    if (git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], run.worktree).code === 0) return { name, ref };
  }
  return { error: `base branch '${name}' does not exist` };
}

// The paths on a brief's `files:` line, relative to the worktree.
function filesLine(run, brief) {
  const line = /^[ \t]*files:[ \t]*(.+)$/m.exec(brief)?.[1] ?? '';
  const out = [];
  for (const raw of line.split(',')) {
    let p = raw.trim();
    for (const root of [run.worktree, join('.worktrees', run.id)]) {
      const at = p.indexOf(root + '/');
      if (at >= 0) p = p.slice(at + root.length + 1);
    }
    p = p.replace(/^\.\//, '').replace(/\/+$/, '');
    if (p) out.push(p);
  }
  return out;
}

// The run's first builder brief decides (D34): without a file list, no file is refused (null).
// With one, the lists of all builder briefs add up. A brief that cannot be read is skipped.
function briefFiles(run) {
  const lists = [];
  for (const e of run.events.filter(isBuilder)) {
    let brief = e.brief;
    try {
      if (!brief && e.briefFile) brief = readFileSync(e.briefFile, 'utf8');
    } catch {
      continue;
    }
    lists.push(filesLine(run, brief ?? ''));
  }
  return lists[0]?.length ? lists.flat() : null;
}

// Files let through with --allow-file, now or on an earlier call of this run.
const journaledAllowed = (events) => events.filter((e) => e.kind === 'step' && e.step === 'allow-file' && e.file).map((e) => e.file);

// Checks the --allow-file paths and journals each. Returns all allowed files of the run.
function allowFiles(run, paths) {
  const added = [];
  for (const p of paths) {
    const rel = p && inside(run.worktree, p, callerDir(run));
    if (!rel) return { error: `--allow-file: outside the worktree: ${p || '(empty)'}` };
    if (lstatSync(join(run.worktree, rel), { throwIfNoEntry: false })?.isDirectory()) {
      return { error: `--allow-file: name a file, not a folder: ${p}` };
    }
    added.push(rel);
  }
  for (const file of added) {
    appendEvent(run.id, 'step', { workflow: run.workflow, step: 'allow-file', status: 'done', note: file, file });
  }
  return { files: [...new Set([...journaledAllowed(run.events), ...added])] };
}

// Existing test files that were deleted or lost lines (D34). A pure rename of a test is fine.
function weakenedTests(run, base) {
  const out = git(['diff', '--numstat', '-M', '-z', `${base}...HEAD`], run.worktree).stdout.split('\0');
  const found = [];
  for (let i = 0; i < out.length; i++) {
    if (!out[i]) continue;
    const [added, removed, path] = out[i].split('\t');
    const from = path || out[++i];
    const to = path || out[++i];
    if (!isTestFile(from)) continue;
    const existed = git(['cat-file', '-e', `${base}:${from}`], run.worktree).code === 0;
    if (!existed) continue;
    const binary = added === '-';
    const gone = git(['cat-file', '-e', `HEAD:${to}`], run.worktree).code !== 0;
    if (gone || !isTestFile(to)) found.push(`${from} (deleted or moved out of the tests)`);
    else if (binary) found.push(`${from} (binary file changed)`);
    else if (Number(removed) > 0) found.push(`${from} (lost ${removed} line(s))`);
  }
  return found;
}

// D34: a script checks the work before every PR.
function gate(run, allowedExtra) {
  if (dirty(run)) return stop('gate: the worktree has uncommitted changes', ...dirty(run).split('\n').slice(0, 10));
  const base = baseRef(run);
  if (base.error) return stop(base.error);
  const count = git(['rev-list', '--count', `${base.ref}..HEAD`], run.worktree);
  if (count.code !== 0 || count.stdout === '0') return stop(`gate: the branch has no commits on top of ${base.name}`);
  const merge = git(['merge-tree', '--write-tree', '--name-only', '--no-messages', base.ref, 'HEAD'], run.worktree);
  if (merge.code === 1) return stop(`gate: conflicts with ${base.name}`, ...merge.stdout.split('\n').slice(1, 11));
  if (merge.code !== 0) return stop(`gate: cannot test the merge with ${base.name}: ${merge.stderr}`);

  const changed = nul(git(['diff', '--name-only', '--no-renames', '-z', `${base.ref}...HEAD`], run.worktree).stdout);
  const allowed = briefFiles(run);
  const lines = [];
  if (allowed) {
    const extra = changed.filter((f) => !allowedExtra.includes(f) && !allowed.some((a) => f === a || f.startsWith(`${a}/`)));
    if (extra.length) return stop("gate: changed files outside the builder brief's files", ...extra.slice(0, 20));
  } else {
    lines.push('no file list in a builder brief; changed files:', ...changed.map((f) => `  ${f}`));
  }

  if (allowedExtra.length) lines.push(`allowed with --allow-file: ${allowedExtra.join(', ')}`);

  if (!run.policy.checks.length) lines.push('no checks ran');
  else if (alreadyPassed(run)) lines.push('checks already passed on this commit');
  else {
    const checked = runChecks(run, 'pr');
    if (!checked.ok) return checked;
    if (dirty(run)) return stop('gate: the checks changed files in the worktree', ...dirty(run).split('\n').slice(0, 10));
    recordChecks(run);
    lines.push('checks passed');
  }

  const weakened = weakenedTests(run, base.ref);
  if (weakened.length) lines.push('test files that lost lines:', ...weakened.map((w) => `  ${w}`));
  return { ok: true, lines, base: base.name, weakened, allowed: allowedExtra };
}

function ghPath() {
  if (process.env.FLEET_GH) return process.env.FLEET_GH;
  try {
    return loadConfig().github?.ghPath || 'gh';
  } catch {
    return 'gh';
  }
}

function gh(run, args) {
  const r = spawnSync(ghPath(), args, { cwd: run.worktree, encoding: 'utf8', timeout: 60000 });
  if (r.error) return { code: 127, stdout: '', stderr: r.error.message };
  return { code: r.status ?? 1, stdout: (r.stdout ?? '').trim(), stderr: (r.stderr ?? '').trim() };
}

function prBody(run, body, result) {
  const parts = [body.trim()];
  if (result.weakened.length) {
    parts.push(['## Test files that lost lines', ...result.weakened.map((w) => `- ${w}`)].join('\n'));
  }
  if (result.allowed.length) {
    parts.push(['## Files let through with --allow-file', ...result.allowed.map((f) => `- \`${f}\``)].join('\n'));
  }
  const checks = run.policy.checks.map((c) => `- \`${c}\` passed`);
  parts.push(['## Checks', ...(checks.length ? checks : ['no checks ran'])].join('\n'));
  parts.push(`Run id: ${run.id}`);
  return scrub(parts.filter(Boolean).join('\n\n') + '\n');
}

// Opens the PR, or updates the open one for this branch.
function openPr(run, base, title, bodyFile) {
  const found = gh(run, ['pr', 'list', '--head', run.branch, '--state', 'open', '--json', 'url']);
  if (found.code !== 0) return stop(`gh pr list failed: ${found.stderr}`);
  let existing;
  try {
    existing = JSON.parse(found.stdout)[0]?.url;
  } catch {
    return stop('gh pr list returned no JSON');
  }
  const author = gh(run, ['api', 'user', '--jq', '.login']);
  const login = author.code === 0 ? author.stdout : null;
  const reviewers = reviewersFor(run.policy, login).filter((r) => r !== login).join(',');
  const lines = [];

  if (existing) {
    const edit = gh(run, ['pr', 'edit', existing, '--title', title, '--body-file', bodyFile]);
    if (edit.code !== 0) lines.push(`title and body not updated: ${edit.stderr.split('\n')[0]}`);
    if (reviewers && gh(run, ['pr', 'edit', existing, '--add-reviewer', reviewers]).code !== 0) {
      lines.push(`reviewers not requested: ${reviewers}`);
    }
    return { ok: true, url: existing, lines, updated: true };
  }

  const create = ['pr', 'create', '--base', base, '--head', run.branch, '--title', title, '--body-file', bodyFile];
  let made = gh(run, reviewers ? [...create, '--reviewer', reviewers] : create);
  if (made.code !== 0 && reviewers && /review/i.test(made.stderr)) {
    lines.push(`reviewers not requested: ${reviewers}`);
    made = gh(run, create);
  }
  const url = made.stdout.split('\n').reverse().find((l) => /^https?:\/\/\S+$/.test(l.trim()))?.trim();
  if (made.code !== 0 || !url) return stop(`gh pr create failed: ${made.stderr || made.stdout}`, ...lines);
  return { ok: true, url, lines, updated: false };
}

export function publish(id, { title, body, checkOnly = false, allowFiles: paths = [] }) {
  const run = openRun(id);
  if (run.error) return stop(run.error);
  if (!checkOnly && (!title?.trim() || body === undefined)) return stop('pr needs --title and --body-file');

  const allowed = allowFiles(run, paths);
  if (allowed.error) return stop(allowed.error);
  const result = gate(run, allowed.files);
  if (!result.ok) return result;
  if (checkOnly) return { ok: true, lines: [...result.lines, 'gate passed; nothing pushed'] };

  if (run.policy.push === 'ask' && !existsSync(join(runDir(id), 'push-approved'))) {
    return stop(`not pushed: push mode is ask and there is no approval (fleet run approve-push ${id}, only after the user asked)`);
  }
  if (isProtected(run.policy, run.branch) || run.branch === result.base) {
    return stop(`not pushed: ${run.branch} is protected`);
  }

  const ref = `refs/heads/${run.branch}`;
  const pushed = git(['push', '--no-follow-tags', '-u', 'origin', `${ref}:${ref}`], run.worktree);
  if (pushed.code !== 0) return stop('push failed (never forced):', ...tail(pushed.stderr));
  appendEvent(id, 'step', { workflow: run.workflow, step: 'push', status: 'done' });

  const bodyFile = join(runDir(id), 'pr-body.md');
  writeFileSync(bodyFile, prBody(run, body, result), { mode: SECRET_FILE_MODE });
  const pr = openPr(run, result.base, title, bodyFile);
  if (!pr.ok) return stop(...result.lines, 'pushed, but the PR was not opened', ...pr.lines);
  appendEvent(id, 'step', { workflow: run.workflow, step: 'pr', status: 'done', prUrl: pr.url });
  return { ok: true, lines: [...result.lines, ...pr.lines, `${pr.updated ? 'updated' : 'opened'}: ${pr.url}`] };
}
