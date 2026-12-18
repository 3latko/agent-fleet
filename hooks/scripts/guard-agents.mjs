#!/usr/bin/env node
// PreToolUse guard for Bash, applied only to the fleet's agents (PLAN D3, §4.8).
// Fails open on any internal error (D14); denies only when a rule clearly matches.
import { readFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { basename, join, resolve, isAbsolute } from 'node:path';
import { homedir } from 'node:os';
import { splitCommands } from '../../lib/shell-split.mjs';
import { normalize } from '../../lib/shell-normalize.mjs';
import { isMain } from './entry.mjs';
import { loadPolicy, DEFAULT_POLICY, isProtected } from '../../lib/policy.mjs';
import { runDir } from '../../lib/paths.mjs';
import { isRunId } from '../../lib/runid.mjs';

export const AGENTS = {
  'agent-fleet:pr-reviewer': 'reviewer',
  'agent-fleet:pr-fixer': 'fixer',
  'agent-fleet:git-operator': 'operator',
  'agent-fleet:implementor': 'implementor',
};

const MENTIONS = /\bpush\b|\bgh\s+(?:api|pr)\b/;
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
  let i = 1;
  const globalWithValue = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--super-prefix', '--config-env']);
  for (; i < argv.length; i++) {
    const t = argv[i];
    if (t === '-C') {
      const p = argv[++i];
      if (p !== undefined && !hasVar(p)) dir = isAbsolute(p) ? p : resolve(dir, p);
    } else if (globalWithValue.has(t)) {
      i++;
    } else if (t.startsWith('-')) {
      // flag without value (--no-pager, -p, --git-dir=…)
    } else {
      break;
    }
  }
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

// Returns a deny reason or null. `allowedDst(branch)` says if the destination is fine.
function checkPush(role, args, dir) {
  const p = parsePush(args);
  if (p.force) return 'Force pushes are not allowed. Add a new commit and push normally.';
  if (p.del) return 'Deleting a remote branch is not allowed.';
  if (p.tags) return 'Pushing tags is not allowed.';
  if (p.bulk) return 'Pushing all branches (--all, --mirror, --prune) is not allowed. Push the one branch.';
  const refspecs = p.positional.slice(1);
  if (refspecs.length === 0) {
    return role === 'fixer'
      ? 'Name the branch: git push origin HEAD:<PR head branch>.'
      : 'Name the branch: git push -u origin <agent/run-… branch>.';
  }
  const head = currentBranch(dir);
  const policy = policyFor(dir) ?? DEFAULT_POLICY;
  const dsts = [];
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
    if (role === 'fixer') {
      if (!head) return 'The worktree is not on a branch, so the PR head branch can\'t be checked.';
      if (dst !== head) return `The fixer pushes only the PR head branch ("${head}"), not "${dst}".`;
      if (src !== 'HEAD' && src !== head) return 'Push HEAD or the head branch.';
    } else {
      if (!/^agent\/run-./.test(dst)) return `Only agent/run-* branches may be pushed, not "${dst}".`;
      if (src === 'HEAD' && head && head !== dst) return 'HEAD is not the branch you are pushing to.';
    }
    dsts.push(dst);
  }
  if (role === 'operator') {
    const mode = policy.push;
    if (mode === 'ask') {
      for (const dst of dsts) {
        const base = dst.replace(/^agent\/run-/, '');
        const candidates = [base, base.replace(/-t\d+$/, '')].filter(isRunId);
        const ok = candidates.some((id) => existsSync(join(runDir(id), 'push-approved')));
        if (!ok) {
          return `Push mode is "ask" and ${candidates[candidates.length - 1] ?? base} has no push-approved record. Don't push; report "committed, not pushed (push mode ask)".`;
        }
      }
    }
  }
  return null;
}

function checkGit(role, argv, cwd) {
  const { sub, args, dir } = parseGit(argv, cwd);
  if (!sub) return null;
  if (sub === 'push') {
    if (role === 'reviewer') return 'The reviewer is read-only: no git push.';
    if (role === 'implementor') return 'The implementor never pushes. The git-operator does.';
    return checkPush(role, args, dir);
  }
  if (role === 'reviewer') {
    if (['commit', 'merge', 'rebase', 'cherry-pick', 'revert', 'am'].includes(sub)) {
      return `The reviewer is read-only: no git ${sub}.`;
    }
    if (sub === 'reset' && args.includes('--hard')) {
      const gd = tryGit(dir, ['rev-parse', '--path-format=absolute', '--git-dir']);
      const cd = tryGit(dir, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
      if (!gd || !cd || gd === cd) return 'git reset --hard is allowed only inside the review worktree.';
    }
  }
  if (role === 'implementor') {
    if (sub === 'commit') return 'The implementor never commits. The git-operator does.';
    if (sub === 'merge') return 'The implementor never merges.';
    if (sub === 'tag' && args.some((t) => !t.startsWith('-') || !['-l', '--list'].includes(t))) {
      return 'The implementor never creates tags.';
    }
  }
  if (role === 'operator' && sub === 'branch' && args.some((t) => /^(-d|-D|--delete|-[a-zA-Z]*[dD][a-zA-Z]*)$/.test(t))) {
    return 'The git-operator never deletes branches.';
  }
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
const fixerEndpointOk = (ep) => POST_ENDPOINTS.some((re) => new RegExp(re.source.replaceAll('NUM', NUM)).test(ep));

function checkApi(role, args, dir) {
  const a = parseApi(args, dir);
  const c = classifyApi(a);
  if (c.graphql) {
    if (c.mutation) return 'GraphQL mutations are not allowed.';
    if (c.unreadable) return 'Couldn\'t read the GraphQL query file, so it can\'t be checked for a mutation. Pass the query with -f query=… instead.';
    if (!c.hasQuery && (role === 'reviewer' || a.fields.length || a.hasInput)) {
      return 'Pass the GraphQL query with -f query=…';
    }
    if (a.method && !['POST', 'GET'].includes(a.method)) return 'Unsupported method for GraphQL.';
    return null;
  }
  if (!c.write) return null;
  if (role === 'reviewer') {
    return 'The reviewer may only read with gh api (GET). -X/--method other than GET, -f/-F/--input make it a write. Return findings to the orchestrator instead.';
  }
  if (role === 'fixer') {
    if (a.method && a.method !== 'POST') return 'The fixer may only POST to reply and re-request review.';
    if (a.headersOverride || !fixerEndpointOk(c.endpoint)) {
      return 'The fixer may POST only to pulls/<n>/comments/<id>/replies, issues/<n>/comments and pulls/<n>/requested_reviewers.';
    }
    return null;
  }
  if (role === 'operator') return 'The git-operator opens the PR with gh pr create and does not write through gh api (no comments or reviews).';
  if (role === 'implementor') return 'The implementor does not write to GitHub.';
  return null;
}

function checkPr(role, args) {
  const sub = args.find((t) => !t.startsWith('-'));
  const rest = args.slice(args.indexOf(sub) + 1);
  const READ = ['view', 'diff', 'checks', 'list', 'status'];
  if (sub === undefined) return null;
  if (READ.includes(sub)) return null;
  if (role === 'reviewer') {
    return `The reviewer may only run gh pr view, diff, checks and list, not "${sub}".`;
  }
  if (role === 'implementor') return `The implementor never changes pull requests ("gh pr ${sub}").`;
  if (role === 'operator') {
    if (['create', 'edit', 'checkout'].includes(sub)) return null;
    return `The git-operator never runs "gh pr ${sub}" (no merge, review, comment or close).`;
  }
  if (role === 'fixer') {
    if (['comment', 'checkout'].includes(sub)) return null;
    if (sub === 'review') {
      return rest.some((t) => t === '--approve' || /^-[a-zA-Z]*a[a-zA-Z]*$/.test(t))
        ? 'The fixer never approves a pull request.'
        : null;
    }
    if (sub === 'edit') {
      const flags = rest.filter((t) => t.startsWith('-')).map((t) => t.split('=')[0]);
      if (flags.length && flags.every((f) => f === '--add-reviewer')) return null;
      return 'The fixer may run gh pr edit only with --add-reviewer.';
    }
    return `The fixer never runs "gh pr ${sub}".`;
  }
  return null;
}

function checkGh(role, argv, cwd) {
  let i = 1;
  while (i < argv.length && argv[i].startsWith('-')) {
    i += ['-R', '--repo', '--hostname'].includes(argv[i]) ? 2 : 1;
  }
  const group = argv[i];
  const args = argv.slice(i + 1);
  if (!group) return null;
  const verb = args.find((t) => !t.startsWith('-'));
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

// ---- driver ----

function evaluateCommand(role, argv, state, depth) {
  const { argv: a, inner } = normalize(argv);
  if (!a.length) return null;
  if (inner !== null && depth < 3) {
    const sub = splitCommands(inner);
    if (sub === null) return MENTIONS.test(inner) ? UNREADABLE : null;
    for (const c of sub) {
      const r = evaluateCommand(role, c, state, depth + 1);
      if (r) return r;
    }
    return null;
  }
  const prog = basename(a[0]);
  if (prog === 'cd') {
    const p = a[1];
    if (p && !hasVar(p) && !p.startsWith('~') && p !== '-') state.cwd = isAbsolute(p) ? p : resolve(state.cwd, p);
    else if (p && p.startsWith('~')) state.cwd = p === '~' ? homedir() : resolve(homedir(), p.slice(2));
    return null;
  }
  if (prog === 'git') return checkGit(role, a, state.cwd);
  if (prog === 'gh') return checkGh(role, a, state.cwd);
  return null;
}

const UNREADABLE = 'Couldn\'t read this command; split it into simple commands.';

export function evaluate(agentType, command, cwd) {
  const role = AGENTS[agentType];
  if (!role || typeof command !== 'string') return null;
  const cmds = splitCommands(command);
  if (cmds === null) return MENTIONS.test(command) ? UNREADABLE : null;
  const state = { cwd: resolve(cwd || process.cwd()) };
  for (const c of cmds) {
    const r = evaluateCommand(role, c, state, 0);
    if (r) return r;
  }
  return null;
}

function main() {
  let input;
  try {
    input = JSON.parse(readFileSync(0, 'utf8'));
  } catch {
    return;
  }
  if (input?.tool_name !== 'Bash' || !AGENTS[input.agent_type]) return;
  let reason;
  try {
    reason = evaluate(input.agent_type, input.tool_input?.command, input.cwd);
  } catch {
    return;
  }
  if (!reason) return;
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: `agent-fleet guard (${AGENTS[input.agent_type]}): ${reason}`,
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
