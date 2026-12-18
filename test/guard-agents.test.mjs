import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT, runHook, tempHome, tempRepo } from './helpers.mjs';
import { splitCommands } from '../lib/shell-split.mjs';

const SCRIPT = join(ROOT, 'hooks', 'scripts', 'guard-agents.mjs');
const REVIEWER = 'agent-fleet:pr-reviewer';
const FIXER = 'agent-fleet:pr-fixer';
const OPERATOR = 'agent-fleet:git-operator';
const IMPL = 'agent-fleet:implementor';
const RUN = '20261217-1830-fix-login';

let home;
let fixerRepo;
let opRepo;
let askRepo;
let askHome;

const git = (cwd, ...a) => execFileSync('git', a, { cwd, stdio: 'ignore' });

before(() => {
  home = tempHome();
  fixerRepo = tempRepo();
  git(fixerRepo, 'checkout', '-q', '-b', 'feature/login');
  opRepo = tempRepo();
  git(opRepo, 'checkout', '-q', '-b', `agent/run-${RUN}`);
  askRepo = tempRepo();
  git(askRepo, 'checkout', '-q', '-b', `agent/run-${RUN}`);
  mkdirSync(join(askRepo, '.claude'));
  writeFileSync(join(askRepo, '.claude', 'agent-fleet.json'), JSON.stringify({ push: 'ask' }));
  askHome = join(home.dir, 'ask');
});

after(() => {
  for (const d of [fixerRepo, opRepo, askRepo]) rmSync(d, { recursive: true, force: true });
  home.cleanup();
});

const call = (agent, command, extra = {}) => {
  const { cwd, env, ...rest } = extra;
  const input = { session_id: 's', cwd: cwd ?? ROOT, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, ...rest };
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

tc('main chat (no agent_type) is not guarded', async () => {
  await allowed(null, 'git push -f origin main');
});

tc('a non-fleet agent is not guarded', async () => {
  await allowed('some-plugin:other', 'git push -f origin main');
  await allowed('pr-reviewer', 'git push -f origin main');
});

tc('non-Bash tools are ignored', async () => {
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
  await denied(REVIEWER, 'git reset --hard HEAD', { cwd: fixerRepo });
  const wt = join(home.dir, 'wt');
  git(fixerRepo, 'worktree', 'add', '-q', '--detach', wt);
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
  await denied(FIXER, 'git status && git push -f origin HEAD:feature/login', { cwd: fixerRepo });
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
  await denied(IMPL, 'gh pr merge $(echo');
  await denied(FIXER, 'gh api repos/o/r/issues/1/comments -f body="oops');
  await allowed(REVIEWER, 'echo "unterminated');
});

tc('a heredoc that mentions push does not trigger a rule', async () => {
  await allowed(OPERATOR, 'git commit -m "$(cat <<\'EOF\'\nfix: push handling\nEOF\n)"', { cwd: opRepo });
});

// ---- fixer ----

tc('fixer: pushes to the head branch are allowed', async () => {
  for (const c of [
    'git push origin HEAD:feature/login',
    'git push origin feature/login',
    'git push origin HEAD',
    'git push -u origin feature/login',
    'git push origin refs/heads/feature/login',
    'git -C . push origin HEAD:feature/login',
  ]) await allowed(FIXER, c, { cwd: fixerRepo });
});

tc('fixer: unsafe pushes are denied', async () => {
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
  ]) await denied(FIXER, c, { cwd: fixerRepo });
});

tc('fixer: a protected head branch cannot be pushed', async () => {
  await denied(FIXER, 'git push origin HEAD:main', { cwd: tempRepoOnMain() });
  await denied(FIXER, 'git push origin main', { cwd: tempRepoOnMain() });
});

function tempRepoOnMain() {
  return opRepoMain ?? (opRepoMain = tempRepo());
}
let opRepoMain;

tc('fixer: pr and api rules', async () => {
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
  ]) await allowed(FIXER, c, { cwd: fixerRepo });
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
  ]) await denied(FIXER, c, { cwd: fixerRepo });
});

// ---- git-operator ----

tc('operator: pushing agent/run-* in auto mode is allowed', async () => {
  await allowed(OPERATOR, `git push -u origin agent/run-${RUN}`, { cwd: opRepo });
  await allowed(OPERATOR, `git -C ${opRepo} push -u origin agent/run-${RUN}`);
  await allowed(OPERATOR, `git push origin HEAD:agent/run-${RUN}`, { cwd: opRepo });
  await allowed(OPERATOR, `git push origin agent/run-${RUN}-t2`, { cwd: opRepo });
  await allowed(OPERATOR, 'gh pr create --base main --head agent/run-x --title t --body-file b.md', { cwd: opRepo });
  await allowed(OPERATOR, 'gh api user --jq .login', { cwd: opRepo });
  await allowed(OPERATOR, 'gh pr view agent/run-x --json url --jq .url', { cwd: opRepo });
  await allowed(OPERATOR, 'git commit -m "x" -m "y"', { cwd: opRepo });
});

tc('operator: unsafe pushes are denied', async () => {
  for (const c of [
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
    `git push origin HEAD:agent/run-other`,
    'git branch -D agent/run-old',
    'git branch --delete agent/run-old',
  ]) await denied(OPERATOR, c, { cwd: opRepo });
});

tc('operator: gh merge, review and comments are denied', async () => {
  for (const c of [
    'gh pr merge 3',
    'gh pr review 3 --approve',
    'gh pr comment 3 -b x',
    'gh pr close 3',
    'gh issue comment 3 -b x',
    'gh api repos/o/r/issues/3/comments -f body=x',
    'gh api graphql -f query=\'mutation { x }\'',
  ]) await denied(OPERATOR, c, { cwd: opRepo });
});

tc('operator: ask mode needs the push-approved record', async () => {
  const cmd = `git push -u origin agent/run-${RUN}`;
  const env = { FLEET_HOME: askHome };
  await denied(OPERATOR, cmd, { cwd: askRepo, env });
  mkdirSync(join(askHome, 'runs', RUN), { recursive: true });
  await denied(OPERATOR, cmd, { cwd: askRepo, env });
  writeFileSync(join(askHome, 'runs', RUN, 'push-approved'), '');
  await allowed(OPERATOR, cmd, { cwd: askRepo, env });
  await denied(OPERATOR, `git push origin agent/run-${RUN}-x-nonexistent`, { cwd: askRepo, env });
});

tc('operator: a broken policy file fails open (D14)', async () => {
  const repo = tempRepo();
  git(repo, 'checkout', '-q', '-b', `agent/run-${RUN}`);
  mkdirSync(join(repo, '.claude'));
  writeFileSync(join(repo, '.claude', 'agent-fleet.json'), '{ nope');
  await allowed(OPERATOR, `git push -u origin agent/run-${RUN}`, { cwd: repo });
  rmSync(repo, { recursive: true, force: true });
});

// ---- implementor ----

tc('implementor: commit, push and gh pr writes are denied', async () => {
  for (const c of [
    'git commit -m x',
    'git -C wt commit -am x',
    'git push origin agent/run-x',
    'git merge main',
    'git tag v1',
    'gh pr create --title x',
    'gh pr merge 1',
    'gh pr comment 1 -b x',
    'gh api -X POST repos/o/r/issues/1/comments',
  ]) await denied(IMPL, c);
});

tc('implementor: normal work is allowed', async () => {
  for (const c of [
    'git status --short',
    'git diff --stat',
    'git add src/a.js',
    'git tag --list',
    'npm test > out.log 2>&1; echo $?',
    'node --test test/x.test.mjs',
    'gh pr view 1',
    'gh api repos/o/r/pulls/1',
  ]) await allowed(IMPL, c);
});

test('implementor: keyword and eval wrappers are still seen through', async () => {
  for (const c of ['{ git push origin x; }', 'if true; then git push origin x; fi', '! git push origin x', 'bash -lc "git push origin x"', 'eval "git push origin x"']) {
    const r = await runHook(SCRIPT, { tool_name: 'Bash', agent_type: IMPL, cwd: process.cwd(), tool_input: { command: c } });
    assert.equal(r.json?.hookSpecificOutput?.permissionDecision, 'deny', c);
  }
});
