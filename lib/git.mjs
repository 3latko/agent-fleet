import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, appendFileSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

export function git(args, cwd) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (r.error) return { code: 127, stdout: '', stderr: r.error.message };
  return { code: r.status ?? 1, stdout: (r.stdout ?? '').trim(), stderr: (r.stderr ?? '').trim() };
}

// The main checkout, also when cwd is inside a linked worktree or a submodule. null outside a repo.
export function mainRepo(cwd) {
  const top = git(['rev-parse', '--show-toplevel'], cwd);
  if (top.code !== 0 || !top.stdout) return null;
  const dirs = git(['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir'], cwd);
  const [gitDir, common] = dirs.stdout.split('\n');
  if (dirs.code !== 0 || gitDir === common) return top.stdout;
  // Linked worktree: the first entry of the list is the main checkout.
  const list = git(['worktree', 'list', '--porcelain'], cwd);
  const first = list.stdout.split('\n').find((l) => l.startsWith('worktree '))?.slice('worktree '.length);
  if (!first) return null;
  // A submodule lists its git dir (<super>/.git/modules/x) instead; its checkout is core.worktree.
  if (!existsSync(join(first, '.git'))) {
    const wt = git(['config', '--get', 'core.worktree'], common);
    if (wt.code === 0 && wt.stdout) return resolve(common, wt.stdout);
  }
  return first;
}

function hasRef(repo, ref) {
  return git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], repo).code === 0;
}

export function defaultBranch(repo) {
  const head = git(['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'], repo);
  if (head.code === 0 && head.stdout.startsWith('origin/')) return head.stdout.slice('origin/'.length);
  for (const name of ['main', 'master']) if (hasRef(repo, `refs/heads/${name}`)) return name;
  const cur = git(['symbolic-ref', '--quiet', '--short', 'HEAD'], repo);
  return cur.code === 0 && cur.stdout ? cur.stdout : null;
}

export function addWorktree(repo, path, branch, base) {
  mkdirSync(dirname(path), { recursive: true });
  return git(['worktree', 'add', '-b', branch, path, base], repo);
}

// Without force git refuses a worktree that has uncommitted or untracked changes.
export function removeWorktree(repo, path, { force = false } = {}) {
  return git(['worktree', 'remove', ...(force ? ['--force'] : []), path], repo);
}

// Lists worktrees as { path, branch } (branch without refs/heads/).
export function listWorktrees(repo) {
  const r = git(['worktree', 'list', '--porcelain'], repo);
  if (r.code !== 0) return [];
  const out = [];
  let cur = null;
  for (const line of r.stdout.split('\n')) {
    if (line.startsWith('worktree ')) out.push((cur = { path: line.slice(9), branch: null }));
    else if (line.startsWith('branch ') && cur) cur.branch = line.slice(7).replace(/^refs\/heads\//, '');
  }
  return out;
}

// Idempotent. Uses the repo's own info/exclude, never the user's global config.
export function ensureExclude(repo, pattern) {
  const p = git(['rev-parse', '--path-format=absolute', '--git-path', 'info/exclude'], repo);
  if (p.code !== 0) return false;
  const file = resolve(repo, p.stdout);
  mkdirSync(dirname(file), { recursive: true });
  const text = existsSync(file) ? readFileSync(file, 'utf8') : '';
  if (text.split('\n').some((l) => l.trim() === pattern)) return false;
  appendFileSync(file, (text === '' || text.endsWith('\n') ? '' : '\n') + pattern + '\n');
  return true;
}
