import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ROOT, runHook, tempHome, tempRepo } from './helpers.mjs';
import { splitCommands } from '../lib/shell-split.mjs';

const SCRIPT = join(ROOT, 'hooks', 'scripts', 'guard-agents.mjs');
const SCOUT = 'agent-fleet:scout';
const REVIEWER = 'agent-fleet:reviewer';
const BUILDER = 'agent-fleet:builder';
const RUN = '20261217-1830-fix-login';

let home;
let mainRepoDir; // a main checkout on main, with two linked worktrees inside it
let prWt; // linked worktree on a PR head branch
let runWt; // linked worktree on the run branch
let userRepo; // somebody's own checkout on a feature branch

const git = (cwd, ...a) => execFileSync('git', a, { cwd, stdio: 'ignore' });

before(() => {
  home = tempHome();
  mainRepoDir = tempRepo();
  prWt = join(mainRepoDir, '.worktrees', 'pr-5');
  runWt = join(mainRepoDir, '.worktrees', RUN);
  git(mainRepoDir, 'worktree', 'add', '-q', '-b', 'feature/login', prWt);
  git(mainRepoDir, 'worktree', 'add', '-q', '-b', `agent/run-${RUN}`, runWt);
  userRepo = tempRepo();
  git(userRepo, 'checkout', '-q', '-b', 'feature/mine');
});

after(() => {
  for (const d of [mainRepoDir, userRepo]) rmSync(d, { recursive: true, force: true });
  home.cleanup();
});

const call = (agent, command, extra = {}) => {
  const { cwd, env, ...rest } = extra;
  const input = { session_id: 's', cwd: cwd ?? (agent === BUILDER ? runWt : ROOT), hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, ...rest };
  if (agent) {
    input.agent_id = 'a1';
    input.agent_type = agent;
  }
  return runHook(SCRIPT, input, { FLEET_HOME: home.dir, ...(env ?? {}) });
};

// Every denied()/allowed() call is its own subtest, so the report counts each command.
let cur;
const tc = (name, fn) => test(name, async (t) => { cur = t; await fn(); });
const denied = (agent, command, extra) => cur.test(`deny  ${agent ?? 'main'}: ${command}`, async () => {
  const r = await call(agent, command, extra);
  assert.equal(r.code, 0);
  assert.equal(r.json?.hookSpecificOutput?.permissionDecision, 'deny', `expected deny: ${command}\n${r.stdout}`);
  assert.equal(r.json.hookSpecificOutput.hookEventName, 'PreToolUse');
  assert.ok(r.json.hookSpecificOutput.permissionDecisionReason.length > 10);
});
const allowed = (agent, command, extra) => cur.test(`allow ${agent ?? 'main'}: ${command}`, async () => {
  const r = await call(agent, command, extra);
  assert.equal(r.code, 0);
  assert.equal(r.stdout, '', `expected allow: ${command}\n${r.stdout}`);
});

// ---- shell splitter ----

test('splitCommands: operators, quotes, substitutions, heredocs', () => {
  assert.deepEqual(splitCommands('a b && c; d | e || f\ng'), [['a', 'b'], ['c'], ['d'], ['e'], ['f'], ['g']]);
  assert.deepEqual(splitCommands(`echo "a && b" 'c; d'`), [['echo', 'a && b', 'c; d']]);
  assert.deepEqual(splitCommands('echo $(git push -f) x'), [['git', 'push', '-f'], ['echo', '$(…)', 'x']]);
  assert.deepEqual(splitCommands('echo `git push`'), [['git', 'push'], ['echo', '$(…)']]);
  assert.deepEqual(splitCommands('git commit -m "$(cat <<\'EOF\'\nit\'s a push\nEOF\n)"'), [['cat'], ['git', 'commit', '-m', '$(…)']]);
  assert.deepEqual(splitCommands('git push 2>&1'), [['git', 'push', '2>&1']]);
  assert.equal(splitCommands('echo "unterminated'), null);
  assert.equal(splitCommands('echo $(foo'), null);
});

// ---- who is guarded ----

tc('main chat outside a fleet run is never denied', async () => {
  for (const c of ['git push origin main', 'git push -f origin main', 'git push --delete origin x', 'gh pr merge 3', 'git reset --hard', 'fleet run pr x', 'echo "git push']) {
    await allowed(null, c, { cwd: userRepo });
    await allowed(null, c, { cwd: mainRepoDir });
  }
});

tc('main chat inside a fleet run: no raw push, no merge', async () => {
  for (const c of [
    'git push',
    `git push -u origin agent/run-${RUN}`,
    'git push -f origin HEAD',
    'git push origin --delete x',
    'git push --tags',
    'git push origin HEAD:main',
    'gh pr merge 3 --squash',
    'echo "git push',
  ]) await denied(null, c, { cwd: runWt });
  await denied(null, `git -C ${runWt} push origin HEAD`, { cwd: userRepo });
  await denied(null, `cd ${runWt} && git push`, { cwd: mainRepoDir });
  const branchOnly = tempRepo();
  git(branchOnly, 'checkout', '-q', '-b', `agent/run-${RUN}`);
  await denied(null, 'git push origin HEAD', { cwd: branchOnly });
  rmSync(branchOnly, { recursive: true, force: true });
  for (const c of ['git status', 'git commit -m x', 'fleet run pr x --check', 'fleet run approve-push x', 'gh pr view 3', `git -C ${userRepo} push origin HEAD`]) {
    await allowed(null, c, { cwd: runWt });
  }
});

tc('a non-fleet subagent is not guarded', async () => {
  await allowed('some-plugin:other', 'git push -f origin main', { cwd: runWt });
  await allowed('builder', 'git push -f origin main', { cwd: runWt });
});

tc('other tools are ignored', async () => {
  const r = await runHook(SCRIPT, { tool_name: 'Read', agent_type: REVIEWER, agent_id: 'a', tool_input: { command: 'git push' } });
  assert.equal(r.stdout, '');
});

tc('bad input fails open', async () => {
  const r = await runHook(SCRIPT, undefined);
  assert.equal(r.code, 0);
  assert.equal(r.stdout, '');
});

// ---- reviewer ----

tc('reviewer: allowed reads', async () => {
  for (const c of [
    'gh pr view 12 --json headRefOid,title',
    'gh pr diff 12',
    'gh pr checks 12',
    'gh pr list --state open',
    'gh api repos/o/r/pulls/12/comments',
    'gh api -X GET repos/o/r/pulls -f state=open',
    'gh api --method GET repos/o/r/pulls -F per_page=100',
    'gh api graphql -f query=\'query { viewer { login } }\'',
    'git diff main...HEAD && git log --oneline -5',
    'git status',
    'npm test 2>&1 | tail -20',
  ]) await allowed(REVIEWER, c);
});

tc('reviewer: git writes are denied', async () => {
  for (const c of ['git push origin HEAD', 'git commit -m x', 'git merge main', 'git rebase main', 'git cherry-pick abc']) {
    await denied(REVIEWER, c);
  }
});

tc('reviewer: git reset --hard only inside a linked worktree', async () => {
  await denied(REVIEWER, 'git reset --hard HEAD', { cwd: userRepo });
  const wt = join(home.dir, 'wt');
  git(userRepo, 'worktree', 'add', '-q', '--detach', wt);
  await allowed(REVIEWER, 'git reset --hard HEAD', { cwd: wt });
});

tc('reviewer: gh pr writes are denied', async () => {
  for (const c of ['gh pr merge 12', 'gh pr review 12 --approve', 'gh pr comment 12 -b hi', 'gh pr close 12', 'gh pr edit 12 --title x', 'gh pr ready 12']) {
    await denied(REVIEWER, c);
  }
});

tc('reviewer: gh api writes are denied', async () => {
  for (const c of [
    'gh api -X POST repos/o/r/issues/1/comments',
    'gh api repos/o/r/pulls/1/comments -f body=hi',
    'gh api repos/o/r/pulls/1/comments -F body=hi',
    'gh api repos/o/r/pulls/1/reviews --input review.json',
    'gh api --method PATCH repos/o/r/pulls/1',
    'gh api --method=DELETE repos/o/r/issues/comments/1',
    'gh api -XPUT repos/o/r/pulls/1/merge',
    'gh api -fbody=hi repos/o/r/issues/1/comments',
    'gh api -H "X-HTTP-Method-Override: POST" repos/o/r/issues',
    'gh api -X $METHOD repos/o/r/issues',
  ]) await denied(REVIEWER, c);
});

tc('reviewer: graphql mutations and queryless graphql are denied', async () => {
  await denied(REVIEWER, 'gh api graphql -f query=\'mutation { addStar(input:{starrableId:"x"}) { clientMutationId } }\'');
  await denied(REVIEWER, 'gh api graphql --input m.json');
  await denied(REVIEWER, 'gh api graphql -F query=@missing.graphql');
  await denied(REVIEWER, 'gh api graphql');
  const f = join(home.dir, 'm.graphql');
  writeFileSync(f, 'mutation { x }');
  await denied(REVIEWER, `gh api graphql -F query=@${f}`);
  const q = join(home.dir, 'q.graphql');
  writeFileSync(q, 'query { viewer { login } }');
  await allowed(REVIEWER, `gh api graphql -F query=@${q}`);
});

tc('reviewer: release, workflow run and issue writes are denied', async () => {
  await denied(REVIEWER, 'gh release create v1');
  await denied(REVIEWER, 'gh workflow run ci.yml');
  await denied(REVIEWER, 'gh issue create -t x');
  await denied(REVIEWER, 'gh issue comment 3 -b x');
  await allowed(REVIEWER, 'gh issue view 3');
  await allowed(REVIEWER, 'gh release list');
});

tc('chained and nested commands are all checked', async () => {
  await denied(REVIEWER, 'git status && git push -f');
  await denied(BUILDER, 'git status && git push -f origin HEAD:feature/login', { cwd: prWt });
  await denied(REVIEWER, 'echo $(git push origin HEAD)');
  await denied(REVIEWER, 'echo `gh pr merge 3`');
  await denied(REVIEWER, 'true; gh pr merge 3');
  await denied(REVIEWER, 'cat x | gh pr merge 3');
  await denied(REVIEWER, 'bash -c "git push origin HEAD"');
  await denied(REVIEWER, 'env FOO=1 git push origin HEAD');
  await denied(REVIEWER, 'git -C /tmp/x push origin HEAD');
  await denied(REVIEWER, 'if true; then git push; fi');
});

tc('unreadable commands that mention push, gh api or gh pr are denied; others pass', async () => {
  await denied(REVIEWER, 'echo "git push');
  await denied(BUILDER, 'gh pr merge $(echo');
  await denied(BUILDER, 'gh api repos/o/r/issues/1/comments -f body="oops', { cwd: prWt });
  await allowed(REVIEWER, 'echo "unterminated');
});

tc('a heredoc that mentions push does not trigger a rule', async () => {
  await allowed(BUILDER, 'git commit -m "$(cat <<\'EOF\'\nfix: push handling\nEOF\n)"', { cwd: prWt });
});

// ---- scout ----

tc('scout: shares the read-only rules', async () => {
  for (const c of ['git push origin HEAD', 'git commit -m x', 'gh pr merge 1', 'gh api -X POST repos/o/r/issues/1/comments', 'fleet run commit r -m x -- a', 'fleet run approve-push r']) {
    await denied(SCOUT, c);
  }
  for (const c of ['git log --oneline -5', 'gh pr view 1', 'fleet run status r']) await allowed(SCOUT, c);
  await denied(REVIEWER, 'fleet run pr r --title t --body-file b');
  await denied(SCOUT, 'fleet run sync r');
  await denied(REVIEWER, 'fleet run sync r');
  await allowed(BUILDER, 'fleet run sync r');
  await denied(BUILDER, 'fleet run sync r --allow-stale');
  await denied(BUILDER, 'node /plugin/bin/fleet run new x --allow-stale=1');
  await denied(REVIEWER, 'node /plugin/bin/fleet run approve-push r');
});

// ---- builder on a PR head branch ----

tc('builder on a PR branch: pushes to the head branch are allowed', async () => {
  for (const c of [
    'git push origin HEAD:feature/login',
    'git push origin feature/login',
    'git push origin HEAD',
    'git push -u origin feature/login',
    'git push origin refs/heads/feature/login',
    'git -C . push origin HEAD:feature/login',
    'git commit -m x',
  ]) await allowed(BUILDER, c, { cwd: prWt });
});

tc('builder on a PR branch: unsafe pushes are denied', async () => {
  for (const c of [
    'git push',
    'git push origin',
    'git push -f origin HEAD:feature/login',
    'git push --force origin feature/login',
    'git push --force-with-lease origin feature/login',
    'git push origin +feature/login',
    'git push origin +HEAD:feature/login',
    'git push -fu origin feature/login',
    'git push origin --delete feature/login',
    'git push origin :feature/login',
    'git push --tags',
    'git push origin refs/tags/v1',
    'git push origin tag v1',
    'git push origin HEAD:other-branch',
    'git push origin HEAD:main',
    'git push origin main',
    'git push origin HEAD:refs/heads/master',
    'git push --all origin',
    'git push origin $BRANCH',
    'git push origin "$(git branch --show-current)"',
    'git push origin feature/login other',
  ]) await denied(BUILDER, c, { cwd: prWt });
});

tc('builder: a protected, detached or unreadable branch gets the stricter rules', async () => {
  const onMain = join(home.dir, 'on-main');
  const own = tempRepo();
  git(own, 'checkout', '-q', '-b', 'other');
  git(own, 'worktree', 'add', '-q', onMain, 'main');
  await denied(BUILDER, 'git push origin HEAD:main', { cwd: onMain });
  await denied(BUILDER, 'git push origin main', { cwd: onMain });
  git(onMain, 'checkout', '-q', '--detach');
  await denied(BUILDER, 'git push origin HEAD:x', { cwd: onMain });
  await denied(BUILDER, 'gh pr comment 1 -b x', { cwd: join(home.dir, 'nowhere') });
  await denied(BUILDER, 'gh pr comment 1 -b x', { cwd: mainRepoDir });
  await denied(BUILDER, 'git push origin HEAD', { cwd: userRepo });
  rmSync(own, { recursive: true, force: true });
});

tc('builder on a PR branch: pr and api rules', async () => {
  for (const c of [
    'gh pr view 5',
    'gh pr edit 5 --add-reviewer alice',
    'gh pr edit 5 --add-reviewer=alice',
    'gh api repos/o/r/pulls/5/comments/77/replies -f body="Fixed in abc: done"',
    'gh api repos/{owner}/{repo}/pulls/5/comments/77/replies -f body=x',
    'gh api repos/o/r/issues/5/comments -f body=x',
    'gh api repos/o/r/pulls/5/requested_reviewers -f \'reviewers[]=alice\'',
    'gh api repos/o/r/pulls/5/requested_reviewers --method POST -f \'reviewers[]=alice\'',
    'gh api repos/o/r/pulls/5/comments',
    'gh api graphql -f query=\'query { viewer { login } }\'',
  ]) await allowed(BUILDER, c, { cwd: prWt });
  for (const c of [
    'gh pr merge 5',
    'gh pr close 5',
    'gh pr ready 5',
    'gh pr edit 5 --title x',
    'gh pr edit 5 --add-reviewer a --body x',
    'gh pr review 5 --approve',
    'gh pr review 5 -a',
    'gh api graphql -f query=\'mutation { resolveReviewThread(input:{threadId:"x"}) { thread { id } } }\'',
    'gh api repos/o/r/pulls/5/merge -X PUT',
    'gh api repos/o/r/pulls/5 -X PATCH -f state=closed',
    'gh api repos/o/r/issues/5/comments -X DELETE',
    'gh api repos/o/r/pulls/5/requested_reviewers -X DELETE -f \'reviewers[]=a\'',
    'gh api repos/o/r/pulls/5/reviews -f event=APPROVE',
    'gh api repos/o/r/git/refs -f ref=refs/heads/x',
    'gh release create v1',
    'gh workflow run ci.yml',
  ]) await denied(BUILDER, c, { cwd: prWt });
});

// ---- builder on a run branch: what the git-operator used to do is refused ----

tc('builder on a run branch: no push of any kind', async () => {
  for (const c of [
    `git push -u origin agent/run-${RUN}`,
    'git push origin main',
    'git push origin HEAD:main',
    'git push origin feature/login',
    `git push -f origin agent/run-${RUN}`,
    `git push --force-with-lease origin agent/run-${RUN}`,
    `git push origin +agent/run-${RUN}`,
    `git push origin --delete agent/run-${RUN}`,
    `git push origin :agent/run-${RUN}`,
    `git push --tags origin agent/run-${RUN}`,
    'git push origin refs/tags/v1',
    'git push',
    'git branch -D agent/run-old',
    'git branch --delete agent/run-old',
  ]) await denied(BUILDER, c);
  await denied(BUILDER, `git -C ${runWt} push origin HEAD`, { cwd: prWt });
});

tc('builder on a run branch: no merge, review, comment or publishing', async () => {
  for (const c of [
    'gh pr merge 3',
    'gh pr review 3 --approve',
    'gh pr comment 3 -b x',
    'gh pr close 3',
    'gh issue comment 3 -b x',
    'gh api repos/o/r/issues/3/comments -f body=x',
    'gh api graphql -f query=\'mutation { x }\'',
    'fleet run pr r --title t --body-file b',
    'fleet run approve-push r',
    'xargs fleet run approve-push',
  ]) await denied(BUILDER, c);
});

// ---- builder on a run branch: the implementor's rules ----

tc('builder on a run branch: commit, push and gh pr writes are denied', async () => {
  for (const c of [
    'git commit -m x',
    `git -C ${runWt} commit -am x`,
    'git push origin agent/run-x',
    'git merge main',
    'git tag v1',
    'gh pr create --title x',
    'gh pr merge 1',
    'gh pr comment 1 -b x',
    'gh api -X POST repos/o/r/issues/1/comments',
  ]) await denied(BUILDER, c);
});

tc('builder on a run branch: normal work is allowed', async () => {
  for (const c of [
    'git status --short',
    'git diff --stat',
    'git add src/a.js',
    'git tag --list',
    'npm test > out.log 2>&1; echo $?',
    'fleet run commit r -m "fix: x" -- src/a.js',
    'node --test test/x.test.mjs',
    'gh pr view 1',
    'gh api repos/o/r/pulls/1',
  ]) await allowed(BUILDER, c);
});

test('builder on a run branch: keyword and eval wrappers are still seen through', async () => {
  for (const c of ['{ git push origin x; }', 'if true; then git push origin x; fi', '! git push origin x', 'bash -lc "git push origin x"', 'eval "git push origin x"']) {
    const r = await runHook(SCRIPT, { tool_name: 'Bash', agent_type: BUILDER, agent_id: 'a', cwd: runWt, tool_input: { command: c } });
    assert.equal(r.json?.hookSpecificOutput?.permissionDecision, 'deny', c);
  }
});

// ---- builder and the main checkout (D35) ----

const edit = (tool, file, cwd = mainRepoDir, agent = BUILDER) =>
  runHook(SCRIPT, { tool_name: tool, agent_type: agent, agent_id: 'a', cwd, tool_input: { file_path: file } }, { FLEET_HOME: home.dir });
const isDeny = (r) => r.json?.hookSpecificOutput?.permissionDecision === 'deny';

test('builder: no Edit or Write in the main checkout, both allowed in a linked worktree inside it', async () => {
  for (const tool of ['Edit', 'Write', 'MultiEdit']) {
    assert.ok(isDeny(await edit(tool, join(mainRepoDir, 'README.md'))), tool);
    assert.ok(isDeny(await edit(tool, 'new/deep/file.js')), tool);
    assert.equal((await edit(tool, join(runWt, 'README.md'))).stdout, '', tool);
    assert.equal((await edit(tool, join(prWt, 'new/file.js'))).stdout, '', tool);
  }
  const link = join(runWt, 'link');
  symlinkSync(mainRepoDir, link);
  assert.ok(isDeny(await edit('Write', join(link, 'x.js'), runWt)));
  rmSync(link);
  assert.equal((await edit('Write', join(home.dir, 'runs', RUN, 'log.md'))).stdout, '');
  assert.equal((await edit('Write', join(tmpdir(), 'loose.txt'))).stdout, '');
});

test('only a builder is kept from editing the main checkout', async () => {
  const file = join(mainRepoDir, 'README.md');
  assert.equal((await edit('Edit', file, mainRepoDir, 'some:other')).stdout, '');
  const r = await runHook(SCRIPT, { tool_name: 'Edit', cwd: runWt, tool_input: { file_path: file } });
  assert.equal(r.stdout, '');
});

tc('builder: no state-changing git in the main checkout', async () => {
  const cwd = mainRepoDir;
  for (const c of [
    'git reset --hard',
    'git checkout -- .',
    'git switch -c x',
    'git restore README.md',
    'git clean -fd',
    'git stash',
    'git commit -m x',
    'git merge x',
    'git rebase x',
    'git pull',
    'git add -A',
    'bash -c "git reset --hard"',
    'git reset --hard "oops',
  ]) await denied(BUILDER, c, { cwd });
  await denied(BUILDER, `cd ${mainRepoDir} && git reset --hard`);
  await denied(BUILDER, `git -C ${mainRepoDir} reset --hard`);
  await denied(BUILDER, `git --git-dir ${mainRepoDir}/.git --work-tree ${mainRepoDir} checkout .`);
  for (const c of ['git status', 'git log --oneline', 'git diff', 'git stash list', 'git clean -n', 'git fetch origin', 'git branch --list']) {
    await allowed(BUILDER, c, { cwd });
  }
  await allowed(BUILDER, 'git reset --hard', { cwd: runWt });
  await allowed(BUILDER, `cd ${runWt} && git reset --hard`, { cwd });
  await allowed(BUILDER, `git -C ${prWt} reset --hard`, { cwd });
});

// ---- wiring ----

test('hooks.json runs the guard on Bash and on edits, and the delegate guard is gone', () => {
  const text = readFileSync(join(ROOT, 'hooks', 'hooks.json'), 'utf8');
  const pre = JSON.parse(text).hooks.PreToolUse.filter((g) => g.hooks[0].command.includes('guard-agents.mjs'));
  assert.deepEqual(pre.map((g) => g.matcher), ['Bash', 'Edit|Write|MultiEdit|NotebookEdit']);
  assert.doesNotMatch(text, /guard-delegate|route\.mjs/);
});

test('the guard runs through a symlinked plugin directory', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fleet-link-'));
  const link = join(dir, 'plugin');
  symlinkSync(ROOT, link);
  try {
    const r = await runHook(join(link, 'hooks', 'scripts', 'guard-agents.mjs'), { tool_name: 'Bash', agent_type: BUILDER, agent_id: 'a', cwd: runWt, tool_input: { command: 'git push' } });
    assert.ok(isDeny(r));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
