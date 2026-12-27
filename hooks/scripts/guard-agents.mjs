#!/usr/bin/env node
// PreToolUse guard for the fleet's three helpers, and for the main chat inside a fleet run
// (PLAN D3, D28, D35, §4.8). Fails open on any internal error (D14); denies only when a rule
// clearly matches.
import { readFileSync, existsSync, lstatSync, realpathSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { basename, dirname, join, resolve, isAbsolute, sep } from 'node:path';
import { homedir } from 'node:os';
import { splitCommands } from '../../lib/shell-split.mjs';
import { normalize } from '../../lib/shell-normalize.mjs';
import { isMain } from './entry.mjs';
import { loadPolicy, DEFAULT_POLICY, isProtected } from '../../lib/policy.mjs';
import { fleetHome } from '../../lib/paths.mjs';
import { isRunId } from '../../lib/runid.mjs';

export const AGENTS = {
  'agent-fleet:scout': 'scout',
  'agent-fleet:reviewer': 'reviewer',
  'agent-fleet:builder': 'builder',
};

const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const RUN_BRANCH = /^agent\/run-./;
// What makes a command that can't be parsed worth denying, per caller.
const MENTIONS = /\bpush\b|\bgh\s+(?:api|pr)\b|\bfleet\s+run\s+(?:pr|approve-push)\b/;
const MAIN_MENTIONS = /\bpush\b|\bgh\s+pr\s+merge\b/;
const STATE_MENTIONS = /\bgit\b[^;&|]*\b(?:reset|checkout|switch|restore|clean|stash|commit|merge|rebase|pull)\b/;
const hasVar = (s) => /[$`*?[]/.test(s);

function tryGit(cwd, args) {
  try {
    return execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
  } catch {
    return null;
  }
}

// ---- git ----

function parseGit(argv, cwd) {
  let dir = cwd;
  let workTree = null;
  let gitDir = null;
  let i = 1;
  const globalWithValue = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--super-prefix', '--config-env']);
  for (; i < argv.length; i++) {
    const t = argv[i];
    if (t === '-C') {
      const p = argv[++i];
      if (p !== undefined && !hasVar(p)) dir = isAbsolute(p) ? p : resolve(dir, p);
    } else if (t === '--work-tree') {
      workTree = argv[++i];
    } else if (t === '--git-dir') {
      gitDir = argv[++i];
    } else if (t.startsWith('--work-tree=')) {
      workTree = t.slice('--work-tree='.length);
    } else if (t.startsWith('--git-dir=')) {
      gitDir = t.slice('--git-dir='.length);
    } else if (globalWithValue.has(t)) {
      i++;
    } else if (t.startsWith('-')) {
      // flag without value (--no-pager, -p, --git-dir=…)
    } else {
      break;
    }
  }
  const target = workTree ?? (gitDir && basename(gitDir) === '.git' ? dirname(gitDir) : null);
  if (target && !hasVar(target)) dir = resolve(dir, target);
  return { sub: argv[i], args: argv.slice(i + 1), dir };
}

function parsePush(args) {
  const r = { force: false, del: false, tags: false, bulk: false, positional: [] };
  const valueLong = new Set(['--repo', '--push-option', '--receive-pack', '--exec']);
  for (let i = 0; i < args.length; i++) {
    const t = args[i];
    if (t === '--') {
      r.positional.push(...args.slice(i + 1));
      break;
    }
    if (t.startsWith('--')) {
      const name = t.split('=')[0];
      if (['--force', '--force-with-lease', '--force-if-includes'].includes(name)) r.force = true;
      else if (name === '--delete') r.del = true;
      else if (name === '--tags' || name === '--follow-tags') r.tags = true;
      else if (['--mirror', '--all', '--prune', '--branches'].includes(name)) r.bulk = true;
      else if (valueLong.has(name) && !t.includes('=')) i++;
    } else if (t.startsWith('-') && t.length > 1) {
      for (let k = 1; k < t.length; k++) {
        const ch = t[k];
        if (ch === 'f') r.force = true;
        else if (ch === 'd') r.del = true;
        else if (ch === 'o') {
          if (k === t.length - 1) i++;
          break;
        }
      }
    } else {
      r.positional.push(t);
    }
  }
  return r;
}

function currentBranch(dir) {
  const b = tryGit(dir, ['rev-parse', '--abbrev-ref', 'HEAD']);
  return b && b !== 'HEAD' ? b : null;
}

function policyFor(dir) {
  try {
    return loadPolicy(dir).policy;
  } catch {
    return null;
  }
}

// The nearest checkout of `path`: true when its .git is a folder, so it is the main one (D35).
function inMainCheckout(path) {
  let dir = resolve(path);
  // Start at the nearest folder that exists: the path may be a file, or not written yet.
  while (!statSync(dir, { throwIfNoEntry: false })?.isDirectory() && dirname(dir) !== dir) dir = dirname(dir);
  try {
    dir = realpathSync(dir);
  } catch {
    return false;
  }
  for (;;) {
    const dot = lstatSync(join(dir, '.git'), { throwIfNoEntry: false });
    if (dot) return dot.isDirectory();
    if (dirname(dir) === dir) return false;
    dir = dirname(dir);
  }
}

// Which rules a builder gets in `dir`. Only a linked worktree on an unprotected branch that is
// not a run branch counts as a PR head branch; anything else gets the stricter set.
function builderRules(dir) {
  const branch = currentBranch(dir);
  if (!branch || RUN_BRANCH.test(branch) || inMainCheckout(dir)) return 'run';
  return isProtected(policyFor(dir) ?? DEFAULT_POLICY, branch) ? 'run' : 'pr';
}

const inRunWorktree = (dir) => {
  const parts = resolve(dir).split(sep);
  const at = parts.indexOf('.worktrees');
  return at >= 0 && isRunId(parts[at + 1]);
};

// The main chat is guarded only inside a fleet run (D28).
const inFleetRun = (dir) => inRunWorktree(dir) || RUN_BRANCH.test(currentBranch(dir) ?? '');

// A builder's push from a PR head branch. Returns a deny reason or null.
function checkPush(args, dir) {
  const p = parsePush(args);
  if (p.force) return 'Force pushes are not allowed. Add a new commit and push normally.';
  if (p.del) return 'Deleting a remote branch is not allowed.';
  if (p.tags) return 'Pushing tags is not allowed.';
  if (p.bulk) return 'Pushing all branches (--all, --mirror, --prune) is not allowed. Push the one branch.';
  const refspecs = p.positional.slice(1);
  if (refspecs.length === 0) return 'Name the branch: git push origin HEAD:<PR head branch>.';
  const head = currentBranch(dir);
  const policy = policyFor(dir) ?? DEFAULT_POLICY;
  for (const raw of refspecs) {
    if (hasVar(raw)) return 'Write the branch name out literally; the guard can\'t check a variable or substitution.';
    if (raw === 'tag') return 'Pushing tags is not allowed.';
    if (raw.startsWith('+')) return 'A refspec starting with + is a force push. Not allowed.';
    if (/(^|[:/])refs\/tags\//.test(raw) || raw.startsWith('refs/tags/')) return 'Pushing tags is not allowed.';
    let src = raw;
    let dst = raw;
    if (raw.includes(':')) {
      const k = raw.indexOf(':');
      src = raw.slice(0, k);
      dst = raw.slice(k + 1);
      if (src === '') return 'Deleting a remote branch (:branch) is not allowed.';
      if (dst === '') return 'Name the destination branch.';
    }
    dst = dst.replace(/^refs\/heads\//, '');
    src = src.replace(/^refs\/heads\//, '');
    if (src === 'HEAD') {
      if (dst === 'HEAD') dst = head ?? 'HEAD';
    } else if (src !== dst) {
      return 'Push the checked-out branch (HEAD:<branch> or <branch>), not another source.';
    }
    if (dst === 'HEAD') return 'Detached HEAD: check out the branch first.';
    if (isProtected(policy, dst)) return `Pushing to the protected branch "${dst}" is not allowed.`;
    if (!head) return 'The worktree is not on a branch, so the PR head branch can\'t be checked.';
    if (dst !== head) return `A builder pushes only the PR head branch ("${head}"), not "${dst}".`;
    if (src !== 'HEAD' && src !== head) return 'Push HEAD or the head branch.';
  }
  return null;
}

const STATE_CHANGING = new Set(['reset', 'checkout', 'switch', 'restore', 'clean', 'stash', 'commit', 'merge', 'rebase', 'pull', 'cherry-pick', 'revert', 'am', 'apply', 'add', 'rm', 'mv', 'update-ref', 'read-tree', 'checkout-index']);
const deletesBranch = (args) => args.some((t) => /^(--delete|-[a-zA-Z]*[dD][a-zA-Z]*)$/.test(t));
const createsTag = (args) => args.some((t) => !t.startsWith('-') || !['-l', '--list'].includes(t));

function changesState(sub, args) {
  if (sub === 'stash') return !['list', 'show'].includes(args[0]);
  if (sub === 'clean') return !args.some((t) => t === '--dry-run' || /^-[a-zA-Z]*n[a-zA-Z]*$/.test(t));
  if (sub === 'apply') return !args.some((t) => ['--check', '--stat', '--numstat', '--summary'].includes(t));
  if (sub === 'branch') return deletesBranch(args) || args.some((t) => /^(-[mMfcC]|--move|--copy|--force)$/.test(t));
  return STATE_CHANGING.has(sub);
}

const MAIN_CHECKOUT = 'A builder never changes the main checkout. Work in the worktree your brief names (git -C <worktree> …).';

function checkGit(who, argv, cwd) {
  const { sub, args, dir } = parseGit(argv, cwd);
  if (!sub) return null;
  if (who === 'main') {
    return sub === 'push' && inFleetRun(dir)
      ? 'In a fleet run, push with fleet run pr <run>, which checks the work first. Never force, delete or push tags or a protected branch.'
      : null;
  }
  if (who !== 'builder') {
    if (sub === 'push') return `The ${who} is read-only: no git push.`;
    if (['commit', 'merge', 'rebase', 'cherry-pick', 'revert', 'am'].includes(sub)) return `The ${who} is read-only: no git ${sub}.`;
    if (sub === 'reset' && args.includes('--hard')) {
      const gd = tryGit(dir, ['rev-parse', '--path-format=absolute', '--git-dir']);
      const cd = tryGit(dir, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
      if (!gd || !cd || gd === cd) return 'git reset --hard is allowed only inside the review worktree.';
    }
    return null;
  }
  if (changesState(sub, args) && inMainCheckout(dir)) return MAIN_CHECKOUT;
  const rules = builderRules(dir);
  if (rules === 'pr') return sub === 'push' ? checkPush(args, dir) : null;
  if (sub === 'push') return 'A builder on a run branch never pushes. Return your result; the main chat publishes with fleet run pr.';
  if (sub === 'commit') return 'Commit with fleet run commit <run> -m "<subject>" -- <files>, which runs the checks.';
  if (sub === 'merge') return 'A builder on a run branch never merges.';
  if (sub === 'tag' && createsTag(args)) return 'A builder never creates tags.';
  if (sub === 'branch' && deletesBranch(args)) return 'A builder never deletes branches.';
  return null;
}

// ---- gh ----

function parseApi(args, dir) {
  const r = { endpoint: null, method: null, fields: [], hasInput: false, inputFile: null, headersOverride: false };
  const valueFlags = new Set(['-X', '--method', '-H', '--header', '-f', '--raw-field', '-F', '--field', '--input', '-q', '--jq', '-t', '--template', '--hostname', '--cache', '-p', '--preview']);
  const addField = (kind, v) => {
    const k = v.indexOf('=');
    r.fields.push({ key: k < 0 ? v : v.slice(0, k), value: k < 0 ? '' : v.slice(k + 1), typed: kind === 'F' });
  };
  const apply = (flag, val) => {
    if (flag === '-X' || flag === '--method') r.method = String(val).toUpperCase();
    else if (flag === '-f' || flag === '--raw-field') addField('f', val);
    else if (flag === '-F' || flag === '--field') addField('F', val);
    else if (flag === '--input') {
      r.hasInput = true;
      r.inputFile = val;
    } else if (flag === '-H' || flag === '--header') {
      if (/x-http-method-override/i.test(val)) r.headersOverride = true;
    }
  };
  for (let i = 0; i < args.length; i++) {
    const t = args[i];
    if (t.startsWith('--')) {
      const eq = t.indexOf('=');
      const name = eq < 0 ? t : t.slice(0, eq);
      if (valueFlags.has(name)) {
        if (eq >= 0) apply(name, t.slice(eq + 1));
        else apply(name, args[++i] ?? '');
      }
    } else if (t.startsWith('-') && t.length > 1) {
      for (let k = 1; k < t.length; k++) {
        const flag = '-' + t[k];
        if (valueFlags.has(flag)) {
          const rest = t.slice(k + 1).replace(/^=/, '');
          apply(flag, rest !== '' ? rest : (args[++i] ?? ''));
          break;
        }
      }
    } else if (r.endpoint === null) {
      r.endpoint = t;
    }
  }
  r.dir = dir;
  return r;
}

const readFileMaybe = (p, dir) => {
  try {
    return readFileSync(isAbsolute(p) ? p : resolve(dir, p), 'utf8');
  } catch {
    return null;
  }
};

// Classifies a `gh api` call: {write, graphql, mutation, hasQuery, unreadable}
function classifyApi(a) {
  const endpoint = (a.endpoint ?? '').replace(/^\/+/, '').split('?')[0];
  const graphql = endpoint === 'graphql';
  const hasBodyFlags = a.fields.length > 0 || a.hasInput;
  const method = a.method;
  const unknownMethod = method !== null && hasVar(method);
  let write;
  if (a.headersOverride || unknownMethod) write = true;
  else if (method) write = method !== 'GET' && !(graphql && method === 'POST');
  else write = hasBodyFlags && !graphql;
  if (method === 'GET' && !graphql) write = false;
  const info = { write, graphql, endpoint, mutation: false, hasQuery: false, unreadable: false };
  if (graphql) {
    const texts = [];
    for (const f of a.fields) {
      let v = f.value;
      if (f.key === 'query') {
        info.hasQuery = true;
        if (f.typed && v.startsWith('@')) {
          const content = readFileMaybe(v.slice(1), a.dir);
          if (content === null) info.unreadable = true;
          else v = content;
        }
      }
      texts.push(v);
    }
    if (a.hasInput) {
      const content = a.inputFile === '-' ? null : readFileMaybe(a.inputFile, a.dir);
      if (content === null) info.unreadable = true;
      else {
        texts.push(content);
        if (/"query"/.test(content)) info.hasQuery = true;
      }
    }
    if (texts.some((t) => /\bmutation\b/i.test(t))) info.mutation = true;
  }
  return info;
}

const POST_ENDPOINTS = [
  /^repos\/[^/]+\/[^/]+\/pulls\/NUM\/comments\/NUM\/replies$/,
  /^repos\/[^/]+\/[^/]+\/issues\/NUM\/comments$/,
  /^repos\/[^/]+\/[^/]+\/pulls\/NUM\/requested_reviewers$/,
];
const NUM = '(?:\\d+|\\{[a-z_]+\\}|\\$\\{?\\w+\\}?)';
const builderEndpointOk = (ep) => POST_ENDPOINTS.some((re) => new RegExp(re.source.replaceAll('NUM', NUM)).test(ep));

// `role` is 'readonly', 'pr' (a builder on a PR head branch) or 'run' (a builder on a run branch).
function checkApi(role, args, dir) {
  const a = parseApi(args, dir);
  const c = classifyApi(a);
  if (c.graphql) {
    if (c.mutation) return 'GraphQL mutations are not allowed.';
    if (c.unreadable) return 'Couldn\'t read the GraphQL query file, so it can\'t be checked for a mutation. Pass the query with -f query=… instead.';
    if (!c.hasQuery && (role === 'readonly' || a.fields.length || a.hasInput)) {
      return 'Pass the GraphQL query with -f query=…';
    }
    if (a.method && !['POST', 'GET'].includes(a.method)) return 'Unsupported method for GraphQL.';
    return null;
  }
  if (!c.write) return null;
  if (role === 'readonly') {
    return 'Only reads are allowed with gh api (GET). -X/--method other than GET, -f/-F/--input make it a write. Return findings to the main chat instead.';
  }
  if (role === 'pr') {
    if (a.method && a.method !== 'POST') return 'A builder may only POST, to reply and to re-request review.';
    if (a.headersOverride || !builderEndpointOk(c.endpoint)) {
      return 'A builder may POST only to pulls/<n>/comments/<id>/replies, issues/<n>/comments and pulls/<n>/requested_reviewers.';
    }
    return null;
  }
  return 'A builder on a run branch does not write to GitHub.';
}

function checkPr(role, args) {
  const sub = args.find((t) => !t.startsWith('-'));
  const rest = args.slice(args.indexOf(sub) + 1);
  const READ = ['view', 'diff', 'checks', 'list', 'status'];
  if (sub === undefined) return null;
  if (READ.includes(sub)) return null;
  if (role === 'readonly') return `Only gh pr view, diff, checks and list are allowed, not "${sub}".`;
  if (role === 'run') return `A builder on a run branch never changes pull requests ("gh pr ${sub}").`;
  if (['comment', 'checkout'].includes(sub)) return null;
  if (sub === 'review') {
    return rest.some((t) => t === '--approve' || /^-[a-zA-Z]*a[a-zA-Z]*$/.test(t))
      ? 'A builder never approves a pull request.'
      : null;
  }
  if (sub === 'edit') {
    const flags = rest.filter((t) => t.startsWith('-')).map((t) => t.split('=')[0]);
    if (flags.length && flags.every((f) => f === '--add-reviewer')) return null;
    return 'A builder may run gh pr edit only with --add-reviewer.';
  }
  return `A builder never runs "gh pr ${sub}".`;
}

function checkGh(who, argv, cwd) {
  let i = 1;
  while (i < argv.length && argv[i].startsWith('-')) {
    i += ['-R', '--repo', '--hostname'].includes(argv[i]) ? 2 : 1;
  }
  const group = argv[i];
  const args = argv.slice(i + 1);
  if (!group) return null;
  const verb = args.find((t) => !t.startsWith('-'));
  if (who === 'main') {
    return group === 'pr' && verb === 'merge' && inFleetRun(cwd) ? 'The fleet never merges a pull request. The user does that.' : null;
  }
  const role = who === 'builder' ? builderRules(cwd) : 'readonly';
  if (group === 'pr') return checkPr(role, args);
  if (group === 'api') return checkApi(role, args, cwd);
  if (group === 'release') return ['list', 'view'].includes(verb) || verb === undefined ? null : 'gh release writes are not allowed.';
  if (group === 'workflow') return ['run', 'enable', 'disable'].includes(verb) ? 'gh workflow run/enable/disable is not allowed.' : null;
  if (group === 'issue') {
    return verb === undefined || ['list', 'view', 'status'].includes(verb) ? null : 'gh issue writes are not allowed.';
  }
  if (group === 'repo' && ['delete', 'create', 'edit', 'rename', 'archive', 'unarchive'].includes(verb)) return `gh repo ${verb} is not allowed.`;
  if (['secret', 'variable', 'ssh-key', 'gpg-key'].includes(group) && ['set', 'delete', 'add', 'remove'].includes(verb)) return `gh ${group} ${verb} is not allowed.`;
  if (group === 'run' && ['rerun', 'cancel', 'delete'].includes(verb)) return `gh run ${verb} is not allowed.`;
  if (group === 'auth' && ['login', 'logout', 'refresh', 'setup-git'].includes(verb)) return `gh auth ${verb} is not allowed.`;
  return null;
}

// Publishing belongs to the main chat; only a builder commits through the CLI.
function checkFleet(who, args) {
  const [group, sub] = args.filter((t) => !t.startsWith('-'));
  if (who === 'main' || group !== 'run') return null;
  if (args.some((t) => t.startsWith('--allow-stale'))) return 'Only the user can accept a stale base: return blocked and say the fetch failed.';
  if (sub === 'pr' || sub === 'approve-push') return `Only the main chat runs fleet run ${sub}.`;
  if ((sub === 'commit' || sub === 'sync') && who !== 'builder') return `The ${who} is read-only: no fleet run ${sub}.`;
  return null;
}

// ---- driver ----

function evaluateCommand(who, argv, state, depth) {
  const { argv: a, inner, exec } = normalize(argv, { extended: true });
  if (!a.length || depth > 3) return null;
  if (inner !== null) return evaluateText(who, inner, state, depth + 1);
  if (exec) return evaluateCommand(who, exec, state, depth + 1);
  const prog = basename(a[0]);
  if (prog === 'cd' || prog === 'pushd') {
    const p = a[1];
    if (p && !hasVar(p) && !p.startsWith('~') && p !== '-') state.cwd = isAbsolute(p) ? p : resolve(state.cwd, p);
    else if (p && p.startsWith('~')) state.cwd = p === '~' ? homedir() : resolve(homedir(), p.slice(2));
    return null;
  }
  if (prog === 'git') return checkGit(who, a, state.cwd);
  if (prog === 'gh') return checkGh(who, a, state.cwd);
  if (prog === 'fleet') return checkFleet(who, a.slice(1));
  if (prog === 'node' && basename(a[1] ?? '') === 'fleet') return checkFleet(who, a.slice(2));
  return null;
}

const UNREADABLE = 'Couldn\'t read this command; split it into simple commands.';

function unreadable(who, text, cwd) {
  if (who === 'main') return MAIN_MENTIONS.test(text) && inFleetRun(cwd) ? UNREADABLE : null;
  if (MENTIONS.test(text)) return UNREADABLE;
  return who === 'builder' && STATE_MENTIONS.test(text) && inMainCheckout(cwd) ? UNREADABLE : null;
}

function evaluateText(who, command, state, depth) {
  const cmds = splitCommands(command);
  if (cmds === null) return unreadable(who, command, state.cwd);
  for (const c of cmds) {
    const r = evaluateCommand(who, c, state, depth);
    if (r) return r;
  }
  return null;
}

// `who` is 'main' or a helper's name. Returns a deny reason or null.
export function evaluate(who, toolName, toolInput, cwd) {
  const state = { cwd: resolve(cwd || process.cwd()) };
  if (toolName === 'Bash') {
    return typeof toolInput?.command === 'string' ? evaluateText(who, toolInput.command, state, 0) : null;
  }
  const file = toolInput?.file_path ?? toolInput?.notebook_path;
  if (who !== 'builder' || !EDIT_TOOLS.has(toolName) || typeof file !== 'string' || !file) return null;
  const path = resolve(state.cwd, file);
  // The run folder is outside every checkout, even when the home folder is a repository.
  if (path.startsWith(resolve(fleetHome()) + sep)) return null;
  return inMainCheckout(path) ? MAIN_CHECKOUT : null;
}

// A helper by its agent type, the main chat when there is no agent id, otherwise nobody.
const caller = (input) => AGENTS[input?.agent_type] ?? (input && !input.agent_id ? 'main' : null);

function main() {
  let input;
  try {
    input = JSON.parse(readFileSync(0, 'utf8'));
  } catch {
    return;
  }
  const who = caller(input);
  if (!who) return;
  let reason;
  try {
    reason = evaluate(who, input.tool_name, input.tool_input, input.cwd);
  } catch {
    return;
  }
  if (!reason) return;
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: `agent-fleet guard (${who}): ${reason}`,
      },
    }),
  );
}

if (isMain(import.meta.url)) {
  try {
    main();
  } catch {
    // fail open (D14)
  }
}
