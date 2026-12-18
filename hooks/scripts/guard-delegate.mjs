#!/usr/bin/env node
// PreToolUse guard for the main chat (PLAN §4.8, last paragraph): with FLEET_GUARD=on it
// denies code edits inside a git repo and `git commit`/`git push`, so the work goes to an agent.
// Skipped for subagents (agent_id) and for turns flagged by "# direct". Fails open (D14).
import { readFileSync, existsSync } from 'node:fs';
import { basename, dirname, extname, join, resolve, isAbsolute, sep } from 'node:path';
import { homedir } from 'node:os';
import { splitCommands } from '../../lib/shell-split.mjs';
import { normalize } from '../../lib/shell-normalize.mjs';
import { isMain } from './entry.mjs';
import { fleetHome } from '../../lib/paths.mjs';
import { directFlag } from './route.mjs';

const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const DOC_EXT = new Set(['.md', '.txt']);
const GIT_OPT_WITH_ARG = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path']);

const REASON =
  'agent-fleet delegate guard: the main chat does not edit code or commit/push itself. ' +
  'Delegate it to an agent, or start your prompt with `# direct` to do it directly this turn.';

const inside = (p, dir) => p === dir || p.startsWith(dir + sep);

function inGitRepo(file) {
  let d = dirname(file);
  for (;;) {
    if (existsSync(join(d, '.git'))) return true;
    const up = dirname(d);
    if (up === d) return false;
    d = up;
  }
}

function editDenied(input) {
  const raw = input.tool_input?.file_path ?? input.tool_input?.notebook_path;
  if (typeof raw !== 'string' || !raw) return false;
  const file = isAbsolute(raw) ? resolve(raw) : resolve(input.cwd || process.cwd(), raw);
  if (DOC_EXT.has(extname(file).toLowerCase())) return false;
  if (inside(file, join(homedir(), '.claude')) || inside(file, resolve(fleetHome()))) return false;
  return inGitRepo(file);
}

// True when argv (after env assignments, wrappers and shell keywords) is
// `git [global opts] commit|push`, including inside bash -c, eval and find -exec.
function isGitWrite(argv, depth = 0) {
  const { argv: a, inner, exec } = normalize(argv, { extended: true });
  if (!a.length || depth > 3) return false;
  if (inner !== null) return bashDenied(inner, depth + 1);
  if (exec) return isGitWrite(exec, depth + 1);
  if (basename(a[0]) !== 'git') return false;
  for (let i = 1; i < a.length; i++) {
    const t = a[i];
    if (GIT_OPT_WITH_ARG.has(t)) i++;
    else if (t.startsWith('-')) continue;
    else return t === 'commit' || t === 'push';
  }
  return false;
}

function bashDenied(command, depth = 0) {
  if (typeof command !== 'string') return false;
  const cmds = splitCommands(command);
  if (cmds === null) return /\bgit\b[^;&|]*\b(commit|push)\b/.test(command);
  return cmds.some((c) => isGitWrite(c, depth));
}

function decide(input) {
  if (process.env.FLEET_GUARD !== 'on' || input.agent_id) return false;
  const flag = directFlag(input.session_id);
  if (flag && existsSync(flag)) return false;
  if (EDIT_TOOLS.has(input.tool_name)) return editDenied(input);
  if (input.tool_name === 'Bash') return bashDenied(input.tool_input?.command);
  return false;
}

function main() {
  let input;
  try {
    input = JSON.parse(readFileSync(0, 'utf8'));
  } catch {
    return;
  }
  let deny;
  try {
    deny = decide(input ?? {});
  } catch {
    return;
  }
  if (!deny) return;
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: REASON,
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
