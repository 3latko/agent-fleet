# agent-fleet: build plan

`docs/SPEC.md` describes the system. This file holds the decisions that change or settle the spec,
the contracts every part must follow, and the milestones. `docs/TASKS.md` splits the milestones into
tasks that can be done one at a time.

**Status (2026-12-22):** M0–M4 built a fleet of seven specialists. D24–D39 replace it with one main
chat and three helpers. §3 and §4 describe that target. The code still has the seven agents until
milestone M9 is done.

**Rule for builders:** when this file and `SPEC.md` disagree, this file wins. When a task and this
file disagree, this file wins. Then add a line about it to `docs/BUILD-LOG.md`.

---

## 1. Goal

One public Claude Code plugin, `3latko/agent-fleet`, that works in every repository. It is built for
one person on a small Claude plan, so **cost comes first and code quality second**:

- two ways to work: **direct** (a chat does one task itself and starts a helper only when that pays
  off, D25) and the **orchestrator chat** (one long-running chat that hands whole tasks to helpers,
  opt-in, D33);
- three helpers: `scout` (find and read), `builder` (bulky, checkable work), `reviewer` (one
  independent check at the end);
- skills `ship`, `ask`, `discuss`, `pr-review`, `pr-fix`;
- hard limits in code: guards, and `fleet` commands for commits, pushes and pull requests;
- a `fleet` CLI for run folders, journals and CI waits;
- a local board (Work, PRs, Agents) at `127.0.0.1:8790`, which uses no model tokens.

A repository adjusts the fleet with a small **policy file**. Without one, the defaults apply. A
team repo gets its policy file in its own PR (milestone M8).

## 2. Decisions

The IDs stay fixed. Tasks and briefs refer to them.

| ID | Decision |
|---|---|
| D1 | Repo `3latko/agent-fleet`, public, MIT. The marketplace and the plugin are both named `agent-fleet`, and both live in the same repo (`marketplace.json` source `"./"`). Install: `/plugin marketplace add 3latko/agent-fleet`, then `/plugin install agent-fleet@agent-fleet`. To develop locally: `claude --plugin-dir ~/Workspace/agent-fleet`. |
| D2 | **Changed by D33:** the style stays, but hands out whole tasks instead of steps. The orchestrator is the output style **"Fleet orchestrator"**, with `keep-coding-instructions: true`. It is opt-in: each person picks it. The plugin never sets `outputStyle` or `agent` for anyone. (Claude Code now lets a subagent start its own subagents. The fleet doesn't use that: helpers get no Agent tool, so their cost stays visible in one place.) |
| D3 | **Agent names changed by D24, main chat added by D28.** **Guards live in the plugin's `hooks/hooks.json`, not in agent frontmatter.** Claude Code ignores `hooks`, `mcpServers` and `permissionMode` in plugin agents. Each guard reads `agent_type` from the hook input and acts only on its own agent. A plugin agent's type is plugin-scoped, for example `agent-fleet:pr-reviewer`. The guards need no symlinks. (Changes SPEC §2 "Agent guards" and §7.) |
| D4 | **One CLI, `bin/fleet`**, with subcommands (`fleet journal …`, `fleet ci-wait …`). A plugin's `bin/` is on the Bash tool's PATH while the plugin is enabled, so no `~/.fleet/bin` symlinks are needed. (Changes SPEC §4 and §7.) |
| D5 | Runtime data lives in **`~/.agent-fleet/`**, or in `$FLEET_HOME` when that is set; tests always set it. The user config is `~/.agent-fleet/config.json` (SPEC §6, same keys). |
| D6 | **Node ≥ 20, ES modules, no npm dependencies** (built-ins only). Tests use `node --test`. Hooks run as `node "${CLAUDE_PLUGIN_ROOT}/hooks/scripts/<name>.mjs"`. |
| D7 | The repo policy file is **`.claude/agent-fleet.json`**, plus an optional prose file it names (`instructions`). The schema is in §4.3. Repo policy wins over user config for push mode, reviewers, protected branches, commit style and checks. Without the file, the defaults apply. |
| D8 | **The `fleet` commands of D28 push, not git-operator.** **Push mode.** `auto` (the default): git-operator pushes the run branch and opens the PR. `ask`: the run stops after committing, and pushes only once the user has asked in this session (`/ship --pr`, or words like "open a PR"). The orchestrator then records `fleet run approve-push <run>`, and the git-operator guard refuses the push if that record is missing. Every mode: only `agent/run-*` branches, never a protected branch, a tag, a force push or a branch delete. |
| D9 | Worktrees go in `<repo>/.worktrees/<run-id>`. `fleet run new` adds `.worktrees/` to that repo's `.git/info/exclude`, so the user's global git config is never changed. The main checkout is never edited during a run. |
| D10 | **Changed by D24:** the agent is `reviewer`. **The review flow follows the proven `review-prs` skill.** One fresh `pr-reviewer` per PR, in a detached worktree. The reviewer **only returns findings and posts nothing**. The main chat checks every finding against the code, sets severities, and posts one review. Severity markers 🔴 High · 🟠 Medium · 🟡 Low · 🔵 Nit. Verdict: nothing left → APPROVE "No issues found."; only 🟡/🔵 → APPROVE with a follow-up checklist; any 🔴/🟠 → COMMENT. Never REQUEST_CHANGES. COMMENT instead of APPROVE when CI is failing or pending, when the change couldn't be verified, or on your own PR. Replace your own earlier comments rather than adding new ones. Every finding is an inline comment. (Changes SPEC §2: there the reviewer posts its own review.) |
| D11 | **Effort added by D26.** Reviewer model: `opus` when the PR is large (≳300 changed lines), adds a lot of new logic, or touches a hard-signal area (SPEC §3 list, plus the policy's `hardSignalPaths`). Otherwise `sonnet`. The orchestrator sets `model` on the Agent call. |
| D12 | **Changed by D24, D25 and D38:** the agent is `builder`, one PR alone is fixed in the main chat, and several run one after another by default. **A new skill, `pr-fix`.** One `pr-fixer` per PR, all started in parallel. The fixer answers every review comment, pushes only to the PR's head branch, and re-requests the reviews it addressed (`POST …/requested_reviewers`). The review/fix loop stops after the limits in SPEC §3. |
| D13 | **Changed by D28 and D29:** no delegate guard; the main-chat guard acts only on fleet runs. **Quiet for anyone who doesn't opt in.** Telemetry hooks exit at once when `FLEET_URL` is unset. The delegate guard runs only when `FLEET_GUARD=on`. The agent guards act only on fleet agents. A teammate who installs the plugin and does nothing else gets the agents and skills, and their sessions behave as before. |
| D14 | **Hooks fail open, except the parts of a guard that deny.** A hook that crashes, can't parse its input or can't find a file exits 0 with no output. A guard denies only when a rule clearly matches. |
| D15 | The board binds `127.0.0.1` only. It only *reads* from GitHub (GraphQL queries). Its buttons open chats through deep links. The page posts nothing to GitHub. |
| D16 | Commit subject: Conventional Commits (`type(scope): subject`), unless the policy's `commit.subjectPattern` asks for more, such as a task ID. Trailers as in SPEC §4 go after a blank line, with one `Co-Authored-By`. |
| D17 | **Per-task sub-branches dropped (D30).** Run ID: `YYYYMMDD-HHMM-<slug>`, where the slug is lowercase a–z, 0–9 and `-`, at most 24 characters, from the goal. Example: `20261217-1830-fix-login-redirect`. Branch `agent/run-<run-id>`; per-task sub-branches `agent/run-<run-id>-t<n>`. |
| D18 | Skills are invoked as `/agent-fleet:ship` etc. Claude also picks them from plain words, through each skill's description. |
| D19 | The spec's ready-made agent and skill files don't exist. Builders write them from SPEC.md, this plan, and the `review-prs` source named in the tasks. |
| D20 | Out of scope for v1: model-hint dialog, team scan (in the backlog, after M4), `lock` (in the backlog), a LaunchAgent. |
| D21 | **No Needs you section** (SPEC §5.3), decided by the user on 2026-12-17. No questions store, no answer or decision hooks, no board cards: questions are answered in the chat, and decisions are recorded with `fleet journal decision`. M5 is skipped; the tasks are backlog item TB6. |
| D22 | **No Opus review per milestone**, decided by the user on 2026-12-18, starting with M3. The coordinator checks each task by hand; one review of the whole plugin may run as the last step, after every milestone is built. M0–M2 were reviewed before this. |
| D23 | **No cost watch or handover** (cost-watch and handover hooks, SPEC §6 `costWatch` gate and handover keys), decided by the user on 2026-12-18. No context warnings in the chat, no idle gate, no handover notes from `claude -p`, no `/api/sessions/:id/handover`. The board shows no context warnings either: the context badge and its bands are removed, and the `costWatch` config block is gone. The board's cost badge stays, and the drawer still shows the context size and per-turn cost as plain text. M7 is skipped; T70 is backlog item TB7. |
| D24 | **Three helpers instead of seven specialists**, decided by the user on 2026-12-22. `planner`, `task-splitter`, `git-operator` and `visualizer` go: the main chat plans, and `fleet` commands commit and push. `implementor` and `pr-fixer` merge into `builder`. `pr-reviewer` becomes `reviewer`. (`builder` was called `worker` until T92; renamed by the user.) `scout` is new. The split is by context, not by role: a helper owns a whole task, never one step of it. Why: in the session that built M0–M4 the coordinating chat was about 60% of the cost, each helper paid to load its context again, and the model that writes a plan should also carry it out. |
| D25 | **In a direct chat, the main chat does the work unless a helper clearly pays off** (the orchestrator chat follows D33). `scout`: the answer needs a wide search or a lot of reading, and only the conclusion matters. `builder`: the brief is complete, **and** a command can check the result, **and** the work is bulky; or `pr-fix` has two or more PRs. `reviewer`: once, at the end, when D27 asks for it. How many run at once: D38. A few small edits never go to a helper. |
| D26 | **Effort is set per agent and picked per call**, decided by the user on 2026-12-22. Every agent file has a default `effort`; the skill passes `effort` on the Agent call when the task needs another level (§4.9). `xhigh` and `max` only when the user asks. A level the user names always wins. The skills never change the main chat's own effort: the user does that with `/effort` (suggested: `low` for small fixes, `medium` for normal work). Needs Claude Code 2.1.292 or newer for the per-call level; an older version uses the default. `CLAUDE_CODE_EFFORT_LEVEL`, when set, overrides all of it. |
| D27 | **One `ship` flow, no tiers.** Two questions replace T0–T3. *Does it need a plan?* Yes when the approach is unclear, the work needs several commits, or it touches a hard signal: write `plan.md`, show it, and wait for the user's yes. *Does it need a review?* Yes for a hard signal, about 300 changed lines or more, or a lot of new logic: one fresh `reviewer`, fix what holds, one re-review only if a 🔴 or 🟠 was fixed, then stop. Otherwise whoever wrote the change reads its own diff once. Tests for the change run once after the last edit. |
| D28 | **Commits and pushes go through `fleet` commands, and code enforces the limits.** `fleet run commit` runs the policy's checks, stages the named files and adds the trailers. `fleet run pr` checks the push mode and approval, pushes only `agent/run-*`, and opens the PR. A main-chat guard covers fleet runs only (cwd in `.worktrees/<run-id>`, or a branch `agent/run-*`): there it denies a raw `git push` and the other rules in §4.8. Outside a fleet run it does nothing, so a teammate's session is untouched. |
| D29 | **No delegate guard and no `# direct`.** `FLEET_GUARD` and the route hook go: a hard block on edits forces a helper for a one-line fix, which costs more than the fix. The orchestrator style (D33) says what to hand over instead. Opting in means using a skill or picking the style. |
| D30 | **M6 is skipped** (waves, recall, repo map), decided with D24. Parallel waves use up a small plan's limit faster, and recall and the repo map have no proven need. Backlog item TB8. |
| D31 | **Unattended mode**, only when the user says to work unattended. It takes the cautious option, writes the question and the choice to `questions.md` in the run folder, and carries on. It never approves a push, and it stops at the plan when a hard signal is involved. |
| D32 | **The state is in files, not in the chat.** `plan.md` and `log.md` in the run folder are enough for any chat to continue with `/agent-fleet:ship resume <run-id>`, and `fleet run list` shows the open runs. A direct chat does one task. The orchestrator chat can be compacted or replaced at any time without losing work. There are still no context warnings (D23). |
| D33 | **One long-running orchestrator chat, opt-in**, decided by the user on 2026-12-22. It is the output style "Fleet orchestrator" (at most 3 KB; each person picks it, D2). It talks with the user, starts the fleet's helpers in the background, keeps track of the runs, and stays free for the next request. What keeps it cheap, since every turn resends the whole chat: (1) **One task, one `builder`**: the builder reads, plans, edits, tests and commits in its own context. (2) **The chat stays small**: it doesn't read source files, diffs or test output; a helper returns at most 20 lines, and the detail goes in the run folder. (3) **Approval without a second agent**: when D27 needs a plan, the builder writes `plan.md` and returns; after the user's yes the same builder is resumed, so its reading isn't paid for twice. Review findings go back to that builder too. (4) **Small things stay here**: a question it can already answer, or an edit of a few lines in a known file. (5) One builder at a time by default (D38), each in its own worktree. It alone opens PRs (`fleet run pr`) and asks the user. The style never sets a model or effort for the chat. In this chat `pr-fix` hands even a single PR to a builder (over D12), and before a PR finding is posted the chat reads the lines it cites (D10). |
| D34 | **A script checks the work before every PR; a helper's word is not enough**, decided by the user on 2026-12-22 (D34–D38 all are). `fleet run pr` refuses when: the worktree has uncommitted changes, the branch has no commits or doesn't merge cleanly into the base, a policy check doesn't pass on the final commit, or a file outside the builder brief's `files` changed. It flags, in its output and in the PR body, every existing test file that was deleted or lost lines, and it says "no checks ran" when the policy lists none. Checks that already passed on that exact commit are not run again. A failure prints only the last 40 lines, because the model pays to read them. **Changed on 2026-12-22 (T93):** the run's first builder brief decides about `files`. If it has none (the builder plans itself), no file is refused and the changed files are printed. If it has a list, later briefs add to it, and the main chat can let one more file through with `--allow-file <path>`, which is journaled and named in the PR body. |
| D35 | **A builder never touches the main checkout.** Its brief names only its worktree, not the main checkout or a path to the policy (the `fleet` commands find that). A helper starts in the session's folder, which is usually the main checkout, so the guard backs this up: it denies a builder's file edits and state-changing git commands there. Why: another fleet's builder went to the main checkout named in its brief and reset it, and unsaved work was lost. |
| D36 | **A results log**, so model and effort choices follow evidence: one line per helper in `~/.agent-fleet/results.jsonl` (§4.10), written by a hook, with no model tokens. `fleet results` prints a summary when someone asks. The skills never read it by themselves. §4.9 changes only when the log gives a reason. |
| D37 | **Helpers have a limit, and two failed tries come back to the user.** Each helper has a `maxTurns` (§4.9), set generously at first and tuned from the results log, because a helper cut off just before the end costs extra to resume. Claude Code has no time limit per helper, so turns are the limit. A try fails when the builder returns `failed`, reaches `maxTurns`, or its checks still fail. The second try must change something: a corrected brief, or one effort level up (never above `high` unasked). After the second failure, stop and tell the user what was tried. Resuming after `plan-ready` or review findings is not a new try. |
| D38 | **One builder or reviewer at a time by default** (`parallel.maxAgents` is 1, was 3). The total cost is the same, but it is spread out, so a small plan reaches its 5-hour limit later. Several PRs still get one fresh helper each, one after another. The user can ask for parallel work, and a repo's policy can raise the number. A `scout` doesn't count. |
| D39 | **`pr-fix` on a PR the fleet opened** (head `agent/run-<id>`), settled in T92. The builder may not push that branch, so it commits with `fleet run commit` and returns draft replies; the main chat publishes with `fleet run pr`, posts the replies and re-requests the review. Both commands need the run's worktree at its original path. `ship` therefore cleans up only once the PR is merged or closed, and when the worktree is gone `pr-fix` makes it again at that path from `origin/agent/run-<id>`. With no run folder on this machine, `pr-fix` reports the PR and leaves it alone. In `ask` mode, asking for `pr-fix` on that PR is the approval to push it. A policy file that isn't committed is invisible in a worktree, so the main chat puts its `checks` and `instructions` in the brief. |
| D40 | **Board look and an Agents section**, asked for by the user on 2026-12-22. Work is one table: a row per session with its agents under it on a connecting line, and columns for cost, model, status, a timeline bar and time. A session folds, and `Open chat` opens it in the chosen app. The Agents section at the bottom lists each file in `agents/` with its model, effort and description, from `GET /api/agents`. D23 still holds: no context badge. |
| D41 | **Inactive rows drop off the board**, asked for by the user on 2026-12-23. A session or agent with no event for `hideAfterMinutes` (default 30, `0` never) is left out of the page and its header counts. Running and waiting ones stay. Only the page's copy is trimmed (`board/state/visible.mjs`): PR linking, run details and today's cost use everything. The page can bring hidden rows back: the last 24 hours' (not the calendar day, which is empty just after midnight), or all agents of one session. |
| D42 | **Which PR addresses count**, fixed on 2026-12-23 after a made-up one from a test file showed on a session. A prompt or reply naming a PR counts. Tool output counts only from a command or tool that works with PRs (`git push`, `gh pr`, `fleet run pr` or `status`, `fleet ci-wait`, a PR connector, a helper's report). |
| D43 | **Rows keep their place on the board**, asked for by the user on 2026-12-23. Folders and sessions sort by the user's last prompt, close to Claude Code's sidebar (by folder, last updated). Tool activity and automatic prompts move nothing. Running and waiting subagents come first in their session, then the rest, latest start or resume first in each part. |
| D44 | **The plugin has no version number**, decided by the user on 2026-12-23. `plugin.json` and the marketplace entry leave `version` out, so Claude Code uses the commit as the version and every commit on main is an update. With a fixed version, `claude plugin update` said "already at the latest version" and kept the old copy. A test keeps it out. The board shows when the installed commit differs from the head of the repo's default branch, any commit counting, and its button runs `claude plugin marketplace update` then `claude plugin update`. It is the only thing on the page that changes what is installed, so it takes nothing from the request and answers only the board's own origin. |
| D45 | **A build starts from the latest base in its own worktree**, asked for by the user on 2026-12-27. `fleet run new` fetches `origin/<base>` and branches from it, not from the local branch. `fleet run sync`, run after the plan's yes and on resume, fetches again, fast-forwards a run branch with no commits of its own, and brings back a missing worktree. A branch with commits is reported as behind and left alone. A failed fetch stops both unless `--allow-stale`; with no `origin` remote the local branch is used with a warning. |

**Open, with a proposed default:**

- **O1 — push mode for the team repo.** Proposed: `ask`, which matches that repo's rule that
  agents push only when asked. Settled in M8.
- **O2 — publishing the spec.** Settled by the user on 2026-12-18: SPEC §1 was rewritten as a
  plain list of the specialists before the first push.

---

## 3. Repository layout

```
agent-fleet/
  .claude-plugin/plugin.json       name, description, author, license, repository (no version, D44)
  .claude-plugin/marketplace.json  {"name":"agent-fleet","owner":{…},"plugins":[{"name":"agent-fleet","source":"./"}]}
  output-styles/orchestrator.md
  agents/      scout · builder · reviewer (.md)
  skills/      ship · ask · discuss · pr-review · pr-fix (each <name>/SKILL.md, optional references/)
  hooks/hooks.json
  hooks/scripts/  guard-agents · journal · telemetry · entry (.mjs)
  bin/fleet                        #!/usr/bin/env node — dispatches to lib/cli/<sub>.mjs
  lib/         paths · config · policy · scrub · runid · journal · git · cost · … (.mjs)
  lib/cli/     journal · run · ci-wait · board · doctor (.mjs)
  board/       server.mjs · state/ · github/ · public/ (index.html, app.js, work.js, prs.js, plugin.js, deeplinks.js, style.css)
  test/        *.test.mjs · fixtures/
  docs/        SPEC.md · PLAN.md · TASKS.md · POLICY.md · BUILD-LOG.md
  package.json {"type":"module","engines":{"node":">=20"},"scripts":{"test":"node --test test/*.test.mjs","board":"node bin/fleet board"}}
  README.md · LICENSE · .gitignore
```

---

## 4. Contracts

Every part of the build must follow these exactly. Agents, skills, CLIs and the board are written by
different builders, and these formats are what lets the parts work together.

### 4.1 Delegation brief (main chat → helper)

Plain text. The fields go first, one per line, then free text. Leave out a field that doesn't apply.

```
run id: <run-id>                      (left out for an ad-hoc call with no run)
run dir: ~/.agent-fleet/runs/<run-id>
repo: <absolute path of the main checkout>   (scout only, D35)
worktree: <absolute path>             (builder, reviewer; never the main checkout)
branch: <branch>                      (builder)
files: <path>, <path>                 (builder: the only files it may change; left out when it plans
                                       the task itself)
acceptance: <command> ; <command>     (builder: these decide whether it is done)
decisions: D1 <text> | D2 <text> …    (only those that apply)
policy: <path inside the worktree, or "defaults">   (reviewer only)

<goal and instructions>
```

Say what to do, with exact names and commands. Don't list mistakes to avoid. `model` and `effort` are parameters of the Agent call, not brief fields (§4.9).

The journal hook recognizes a run by the `run id:` line (SPEC §4 `delegation`).

### 4.2 Helper result (helper → main chat)

The first line is the status. Then the sections the agent's own file asks for:

```
status: done | plan-ready | escalate | blocked | failed
reason: <one line>                    (required unless status is done)
```

- `escalate` (builder only): `reason: decision | hard-signal | scope`, plus the question or file that
  triggered it. The main chat answers it, asks the user, or (direct chat) takes the work over.
- `plan-ready` (builder only): `plan.md` is written and needs the user's yes. Resume the same builder
  with the answer.
- At most 20 lines. Anything longer goes in `log.md`, with its path in the result.
- `blocked`: the agent needs something it can't get (access, a human answer).
- `failed`: it tried and the change doesn't work; say what was run.

### 4.3 Repo policy `.claude/agent-fleet.json`

```json
{
  "push": "auto",
  "baseBranch": null,
  "protectedBranches": ["main", "master"],
  "reviewers": { "default": [], "byAuthor": {} },
  "commit": { "style": "conventional", "subjectPattern": null },
  "checks": [],
  "rules": ["AGENTS.md", "CLAUDE.md"],
  "instructions": null,
  "hotFiles": [],
  "hardSignalPaths": [],
  "parallel": { "maxAgents": 1 }
}
```

- `baseBranch` null → the remote's default branch.
- `reviewers.byAuthor`: login → reviewers to request instead, when that login wrote the PR.
- `checks`: commands that must exit 0 before a commit (`fleet run commit` runs them). Empty → the
  main chat works out the project's own test command.
- `rules`: files that hold the repo's rules. Claude Code already loads `CLAUDE.md` and what it
  imports, so a helper reads only the ones it wasn't given.
- `hotFiles`: no longer used (waves, D30). Still accepted, so an existing policy file keeps working.
- `instructions`: repo-relative path of a Markdown file with extra rules for the fleet.
- `lib/policy.mjs` finds the file by walking up from the cwd to the git top level. For a worktree
  it uses the main repo (`git rev-parse --git-common-dir`). It fills in defaults for missing keys
  and rejects unknown keys with a clear error.

`docs/POLICY.md` documents this, with two examples: no file (personal repo) and a team
repo (`push: ask`, protected `main` and `release`, two reviewers who review each other, checks
lint, typecheck and test, `instructions: .claude/agent-fleet.md`).

### 4.4 Run folder `~/.agent-fleet/runs/<run-id>/`

The files are as in SPEC §4, minus those of waves and memory cards (D30). These formats are fixed:

**`plan.md`** (only when D27 asks for a plan)
```
# <goal>
## Decisions
D1: <text>
## Steps             (one per commit: "1. <what> — files — check command")
## Risks
```

**`log.md`**: one line per finished step, `<step> <done|blocked> — <commit> — <what is left>`. With
`plan.md` it is all a fresh chat needs to resume (D32).

**`questions.md`** (unattended mode only, D31): the question, the option taken, and why it is the
cautious one.

**`checks.json`**: written by `fleet run commit` and `fleet run pr`:
`{"commit":"<sha>","ok":true,"checks":["<cmd>"],"at":"<ISO>"}`. It is written only when the worktree
is clean, so it describes exactly that commit.

**`push-approved`**: an empty file written by `fleet run approve-push <run-id>`, only after the user
asked for the push in this session. `fleet run pr` and the guard check for it when push mode is `ask`.

### 4.5 Journal line (`journal.jsonl`)

`{"v":1,"seq":<int>,"ts":"<ISO>","runId":"…","kind":"…","causedBy":<seq|null>, …}`. The kinds and
fields are in SPEC §4. `seq` is assigned under a lock file (`journal.lock`, created with `O_EXCL`,
retried for 2 s, and broken when older than 10 s). Everything written is scrubbed first (§4.7).

`fleet run new` writes `run_started` (with `repo`, `branch`, `worktree`), so the journal hook
never does in the normal flow. The hook instead puts `sessionId` and `cwd` on every `delegation`
and `delegation_done` event; the board (M3) links a run to its sessions from those. Only a run
without a journal (made by hand) gets its `run_started` from the hook.

A background helper gets an `agent_launched` event at launch (with its agent id) and its
`delegation_done` from the `SubagentStop` hook. A resumed helper with a new result gets another
`delegation_done`; readers use the last one.

### 4.6 `fleet` CLI

Output is short, and the exit codes are as listed. Every subcommand supports `--help`.

| Command | Does | Exit |
|---|---|---|
| `fleet run new "<goal>" [--repo <path>] [--issue ref] [--workflow ship|discuss]` | Make a run ID (D17) and the run folder, write the first journal line (same as `fleet journal start`), then create the branch `agent/run-<id>` from the fetched base (D45) and its worktree (D9). Print `run id`, `run dir`, `repo`, `worktree`, `branch`, `policy`, one per line, in brief format. `--workflow discuss` makes no branch or worktree and prints `worktree: none`. | 0 / 1 |
| `fleet run sync <run> [--allow-stale]` | Fetch the base, fast-forward a run branch with no commits of its own, bring back a missing worktree (D45). | 0 / 1 |
| `fleet run approve-push <run>` | Write `push-approved`, and journal a `step push approved`. | 0 |
| `fleet run list` | One line per run that hasn't ended: id, goal, last step, PR. | 0 |
| `fleet run status <run>` | Print the last steps and the PR URL. | 0 |
| `fleet run commit <run> -m "<subject>" [--body-file <f>] -- <file>…` | Run the policy's `checks`, check the subject against the policy, stage only the named files, commit in the run worktree with the trailers (D16). `--no-checks` is refused when the policy lists checks. | 0 / 1 |
| `fleet run pr <run> --title "<t>" --body-file <f> [--allow-file <path>]…` | The gate of D34 first, then: refuse without approval in `ask` mode, or when the branch isn't `agent/run-<id>`. Push without force, open the PR against the base branch, request the policy's reviewers, journal it, print the URL. A second call checks again and pushes new commits to the open PR. `--check` runs only the gate and pushes nothing. | 0 / 1 |
| `fleet results [--days 30]` | Per helper, model and effort: how many, the share that passed the first time, median cost, median minutes (D36). | 0 |
| `fleet run cleanup <run> [--keep-branch]` | Remove the run's worktrees. Keep the branch if it was pushed. | 0 |
| `fleet journal start\|step\|needs-input\|decision\|end …` | As in SPEC §4. | 0 / 1 |
| `fleet ci-wait <pr> [--repo o/r] [--run id] [--max-minutes 9] [--fail-fast]` | SPEC §4. | 0 pass · 1 fail · 2 pending · 3 error |
| `fleet board [--port n]` | Start the board in the foreground (M3). | — |
| `fleet doctor` | Check Node ≥ 20, `gh` installed and logged in, `FLEET_URL` set (a note, not an error), config and policy parsing, and that the board answers if `FLEET_URL` is set. One line per check: `ok`, `warn` or `fail`. | 0 when nothing fails |

A skill that calls a subcommand that isn't built yet gets `fleet: '<sub>' is not available yet` and
exit 127. Skills treat that as "skip and say so once" (SPEC §4).

### 4.7 Scrubbing

`lib/scrub.mjs` exports `scrub(text) → text`. It replaces GitHub tokens (`gh[pousr]_…`,
`github_pat_…`), AWS keys (`AKIA…`), `Bearer <token>`, `-----BEGIN … PRIVATE KEY-----` blocks,
`password=…`/`passwd`/`secret=…`/`token=…` values, and `sk-…`/`sk-ant-…` keys with `[REDACTED]`.
Used by the journal, telemetry and briefs/results files (0600).

### 4.8 Guard rules (`hooks/scripts/guard-agents.mjs`, PreToolUse on Bash, Edit and Write)

The guard evaluates the **whole** command string, including every part of `&&`, `;`, `|` and `$( )`.

| Who | Denies |
|---|---|
| `agent-fleet:scout` | Every git and `gh` write: the reviewer's list below. It has no Edit or Write tool. |
| `agent-fleet:reviewer` | Any `git push`, `git commit`, `git merge`, `git rebase`, `git reset --hard` outside its worktree; any `gh pr` subcommand except `view`, `diff`, `checks`, `list`; any `gh api` call with `-X`/`--method` other than GET, or with `-f`/`-F`/`--input` (those make it a POST), except `gh api graphql` with a query and no `mutation`; `gh release`, `gh workflow run`, `gh issue` writes. |
| `agent-fleet:builder` on a PR head branch (`pr-fix`) | A push that is a force push (`-f`, `--force`, `--force-with-lease`, a `+` refspec), deletes (`--delete`, `:branch`), pushes tags, or targets anything other than the PR's head branch; `gh pr merge\|close\|ready\|edit` (except `--add-reviewer`), `gh pr review --approve`; GraphQL mutations; `gh release`, `gh workflow run`. Allows `gh api` POST to `…/pulls/<n>/comments/<id>/replies`, `…/issues/<n>/comments`, `…/pulls/<n>/requested_reviewers`. |
| `agent-fleet:builder` on a run branch (`ship`) | `git push`, raw `git commit`, `gh pr` writes, `fleet run pr` and `fleet run approve-push`. It commits with `fleet run commit`, which runs the checks. |
| `agent-fleet:builder` in the main checkout (the nearest `.git` is a folder, not a file; D35) | Edit and Write, and every git command that changes state (`reset`, `checkout`, `switch`, `restore`, `clean`, `stash`, `commit`, `merge`, `rebase`, `pull`). Reading is allowed. The hook also matches Edit and Write for this row. |
| The main chat, inside a fleet run only (D28) | A raw `git push` (use `fleet run pr`); force push, delete, tags, a push to a protected branch; `gh pr merge`. |
| anyone else | nothing (exit 0, no output) |

To deny, the guard prints the `hookSpecificOutput` JSON with `permissionDecision: "deny"` and a
`permissionDecisionReason` that says what to do instead.

### 4.9 Helpers: model, effort, limits

| Helper | Model | Default effort | `low` when | `high` when | Tools |
|---|---|---|---|---|---|
| `scout` | `haiku` | `low` | Always | Never; use `medium` when it must explain how code works | Read, Grep, Glob, Bash. `omitClaudeMd: true`, `maxTurns: 25` |
| `builder` | `sonnet` | `medium` | The edit is mechanical and its acceptance commands settle it | Tricky logic (concurrency, migrations), a hard signal, or a `medium` try failed | Read, Edit, Write, Grep, Glob, Bash. `maxTurns: 80` |
| `reviewer` | `sonnet`; `opus` by D11 | `medium` | Docs only, or a small mechanical change | The PR touches a hard signal | Read, Grep, Glob, Bash. `maxTurns: 50` |

A hard signal is one of the areas in the `ship` skill's references (money, auth, permissions,
tokens, personal data, logging, stored data, API contracts, CI), or a path in `hardSignalPaths`.
The journal records the `model` and `effort` of every call that has a run id. The `maxTurns` values
are first guesses (D37).

### 4.10 Results log `~/.agent-fleet/results.jsonl`

One line each time a fleet helper with a run id stops. A resumed helper writes a new line with its
totals so far, so readers keep the last line per `agentId`:

`{"v":1,"ts":"<ISO>","runId":"…","agentId":"…","agent":"builder","model":"…","effort":"medium","minutes":12.4,"turns":31,"costUsd":0.31,"status":"done","checkRuns":1,"passedFirstTime":true}`

- Cost, turns and model come from the helper's transcript (`lib/cost.mjs`); `effort` from the
  journal's `delegation` event; `checkRuns` and `passedFirstTime` from the check results that
  `fleet run commit` journals (null when no check ran).
- No brief, no code and no prompt text. File mode 0600. The hook fails open (D14).

---

## 5. Milestones

Each milestone ends in something usable. There is no Opus review between milestones (D22).

| M | Delivers | Usable after it |
|---|---|---|
| M0 | Scaffold: manifests, `package.json`, `lib/paths·config·policy·scrub·runid`, `bin/fleet` with `doctor`, the test harness, `docs/POLICY.md` | `claude --plugin-dir` loads an empty plugin; `fleet doctor` runs |
| M1 | Orchestrator style, the 7 agents, 5 skills, agent guards (reworked by M9) | The whole fleet works through chat, with no board (SPEC build order 1) |
| M2 | `fleet run`, `fleet journal`, `fleet ci-wait`, journal hook, delegate guard + route hook | Runs are journaled; CI waits cost no model turns (SPEC build order 2) |
| M3 | Board: ingest, store, normalize, Work tree, SSE, UI, cost | You can watch sessions and agents (SPEC 3) |
| M4 | PRs: poller, summarize, sections, linking, buttons, deep links, feed | The PR board (SPEC 4) |
| M5 | ~~Needs you~~: skipped (D21) | — |
| M6 | ~~Waves, recall, repo map~~: skipped (D30) | — |
| M7 | ~~Cost watch + handover~~: skipped (D23) | — |
| M8 | Team overlay PR in a private team repo | Teammates can opt in |
| M9 | The smaller fleet: 3 helpers, one `ship` flow, `fleet run commit` and `pr`, a lean orchestrator chat, and script checks before every PR (D24–D39) | The fleet to use from here on; compared with the old one on a real task |

M9 comes next. M8 waits for it, so teammates never set up the old agents.

## 6. How the build runs

- Helpers build the T tasks, one at a time in their own worktree, the way the fleet itself works
  (user, 2026-12-22); the main chat briefs them and checks the result. A task marked `by: builder` goes to a Sonnet builder in a
  fresh context (`medium` effort) that reads only what the task names. A task marked `by: main chat`
  is done directly, one task per chat.
- A task is done when its acceptance commands pass and `npm test` passes. Then its checkbox in
  TASKS.md becomes `[x]`, and one line goes into `docs/BUILD-LOG.md`:
  `YYYY-MM-DD T<id> <done|blocked> — <one line>`.
- A builder never pushes, never publishes, and commits only when told to.
- After each task, the coordinator checks the result by hand (runs the tests, tries the command)
  before ticking it. There is no Opus review per milestone; one review of everything may run as the
  last step, once all milestones are built (D22). You try each milestone in a real session
  before the next one starts.
