# agent-fleet: build plan

`docs/SPEC.md` describes the system. This file holds the decisions that change or settle the spec,
the contracts every part must follow, and the milestones. `docs/TASKS.md` splits the milestones into
tasks that a Sonnet builder can do one at a time.

**Rule for builders:** when this file and `SPEC.md` disagree, this file wins. When a task and this
file disagree, this file wins. Then add a line about it to `docs/BUILD-LOG.md`.

---

## 1. Goal

One public Claude Code plugin, `3latko/agent-fleet`, that works in every repository:

- the main chat can act as an **orchestrator** (opt-in output style) that hands work to specialist
  agents on cheaper models;
- skills `ship`, `ask`, `discuss`, `pr-review`, `pr-fix`;
- guards that keep each agent inside its job;
- a `fleet` CLI for run journals, CI waits, waves, recall, and the repo map;
- a local board (Work, PRs) at `127.0.0.1:8790`.

A repository adjusts the fleet with a small **policy file**. Without one, the defaults apply. A
team repo gets its policy file in its own PR (milestone M8).

## 2. Decisions

The IDs stay fixed. Tasks and briefs refer to them.

| ID | Decision |
|---|---|
| D1 | Repo `3latko/agent-fleet`, public, MIT. The marketplace and the plugin are both named `agent-fleet`, and both live in the same repo (`marketplace.json` source `"./"`). Install: `/plugin marketplace add 3latko/agent-fleet`, then `/plugin install agent-fleet@agent-fleet`. To develop locally: `claude --plugin-dir ~/Workspace/agent-fleet`. |
| D2 | The orchestrator is the output style **"Fleet orchestrator"**, with `keep-coding-instructions: true`. It is opt-in: each person picks it. The plugin never sets `outputStyle` or `agent` for anyone. Subagents can't start subagents, so orchestration has to happen in the main chat. |
| D3 | **Guards live in the plugin's `hooks/hooks.json`, not in agent frontmatter.** Claude Code ignores `hooks`, `mcpServers` and `permissionMode` in plugin agents. Each guard reads `agent_type` from the hook input and acts only on its own agent. A plugin agent's type is plugin-scoped, for example `agent-fleet:pr-reviewer`. The guards need no symlinks. (Changes SPEC §2 "Agent guards" and §7.) |
| D4 | **One CLI, `bin/fleet`**, with subcommands (`fleet journal …`, `fleet ci-wait …`). A plugin's `bin/` is on the Bash tool's PATH while the plugin is enabled, so no `~/.fleet/bin` symlinks are needed. (Changes SPEC §4 and §7.) |
| D5 | Runtime data lives in **`~/.agent-fleet/`**, or in `$FLEET_HOME` when that is set; tests always set it. The user config is `~/.agent-fleet/config.json` (SPEC §6, same keys). |
| D6 | **Node ≥ 20, ES modules, no npm dependencies** (built-ins only). Tests use `node --test`. Hooks run as `node "${CLAUDE_PLUGIN_ROOT}/hooks/scripts/<name>.mjs"`. |
| D7 | The repo policy file is **`.claude/agent-fleet.json`**, plus an optional prose file it names (`instructions`). The schema is in §4.3. Repo policy wins over user config for push mode, reviewers, protected branches, commit style and checks. Without the file, the defaults apply. |
| D8 | **Push mode.** `auto` (the default): git-operator pushes the run branch and opens the PR. `ask`: the run stops after committing, and pushes only once the user has asked in this session (`/ship --pr`, or words like "open a PR"). The orchestrator then records `fleet run approve-push <run>`, and the git-operator guard refuses the push if that record is missing. Every mode: only `agent/run-*` branches, never a protected branch, a tag, a force push or a branch delete. |
| D9 | Worktrees go in `<repo>/.worktrees/<run-id>`. `fleet run new` adds `.worktrees/` to that repo's `.git/info/exclude`, so the user's global git config is never changed. The main checkout is never edited during a run. |
| D10 | **The review flow follows the proven `review-prs` skill.** One fresh `pr-reviewer` per PR, in a detached worktree. The reviewer **only returns findings and posts nothing**. The main chat checks every finding against the code, sets severities, and posts one review. Severity markers 🔴 High · 🟠 Medium · 🟡 Low · 🔵 Nit. Verdict: nothing left → APPROVE "No issues found."; only 🟡/🔵 → APPROVE with a follow-up checklist; any 🔴/🟠 → COMMENT. Never REQUEST_CHANGES. COMMENT instead of APPROVE when CI is failing or pending, when the change couldn't be verified, or on your own PR. Replace your own earlier comments rather than adding new ones. Every finding is an inline comment. (Changes SPEC §2: there the reviewer posts its own review.) |
| D11 | Reviewer model: `opus` when the PR is large (≳300 changed lines), adds a lot of new logic, or touches a hard-signal area (SPEC §3 list, plus the policy's `hardSignalPaths`). Otherwise `sonnet`. The orchestrator sets `model` on the Agent call. |
| D12 | **A new skill, `pr-fix`.** One `pr-fixer` per PR, all started in parallel. The fixer answers every review comment, pushes only to the PR's head branch, and re-requests the reviews it addressed (`POST …/requested_reviewers`). The review/fix loop stops after the limits in SPEC §3. |
| D13 | **Quiet for anyone who doesn't opt in.** Telemetry hooks exit at once when `FLEET_URL` is unset. The delegate guard runs only when `FLEET_GUARD=on`. The agent guards act only on fleet agents. A teammate who installs the plugin and does nothing else gets the agents and skills, and their sessions behave as before. |
| D14 | **Hooks fail open, except the parts of a guard that deny.** A hook that crashes, can't parse its input or can't find a file exits 0 with no output. A guard denies only when a rule clearly matches. |
| D15 | The board binds `127.0.0.1` only. It only *reads* from GitHub (GraphQL queries). Its buttons open chats through deep links. The page posts nothing to GitHub. |
| D16 | Commit subject: Conventional Commits (`type(scope): subject`), unless the policy's `commit.subjectPattern` asks for more, such as a task ID. Trailers as in SPEC §4 go after a blank line, with one `Co-Authored-By`. |
| D17 | Run ID: `YYYYMMDD-HHMM-<slug>`, where the slug is lowercase a–z, 0–9 and `-`, at most 24 characters, from the goal. Example: `20261217-1830-fix-login-redirect`. Branch `agent/run-<run-id>`; per-task sub-branches `agent/run-<run-id>-t<n>`. |
| D18 | Skills are invoked as `/agent-fleet:ship` etc. The orchestrator style also picks them from plain words (SPEC §3 triggers). |
| D19 | The spec's ready-made agent and skill files don't exist. Builders write them from SPEC.md, this plan, and the `review-prs` source named in the tasks. |
| D20 | Out of scope for v1: model-hint dialog, team scan (in the backlog, after M4), `lock` (in the backlog), a LaunchAgent. |
| D21 | **No Needs you section** (SPEC §5.3), decided by the user on 2026-12-17. No questions store, no answer or decision hooks, no board cards: questions are answered in the chat, and decisions are recorded with `fleet journal decision`. M5 is skipped; the tasks are backlog item TB6. |
| D22 | **No Opus review per milestone**, decided by the user on 2026-12-18, starting with M3. The coordinator checks each task by hand; one review of the whole plugin may run as the last step, after every milestone is built. M0–M2 were reviewed before this. |
| D23 | **No cost watch or handover** (cost-watch and handover hooks, SPEC §6 `costWatch` gate and handover keys), decided by the user on 2026-12-18. No context warnings in the chat, no idle gate, no handover notes from `claude -p`, no `/api/sessions/:id/handover`. The board shows no context warnings either: the context badge and its bands are removed, and the `costWatch` config block is gone. The board's cost badge stays, and the drawer still shows the context size and per-turn cost as plain text. M7 is skipped; T70 is backlog item TB7. |

**Open, with a proposed default:**

- **O1 — push mode for the team repo.** Proposed: `ask`, which matches that repo's rule that
  agents push only when asked. Settled in M8.
- **O2 — publishing the spec.** Settled by the user on 2026-12-18: SPEC §1 was rewritten as a
  plain list of the specialists before the first push.

---

## 3. Repository layout

```
agent-fleet/
  .claude-plugin/plugin.json       name, version, description, author, license, repository
  .claude-plugin/marketplace.json  {"name":"agent-fleet","owner":{…},"plugins":[{"name":"agent-fleet","source":"./"}]}
  output-styles/orchestrator.md
  agents/      planner · task-splitter · implementor · git-operator · pr-reviewer · pr-fixer · visualizer (.md)
  skills/      ship · ask · discuss · pr-review · pr-fix (each <name>/SKILL.md, optional references/)
  hooks/hooks.json
  hooks/scripts/  guard-agents · guard-delegate · route · journal · telemetry · cost-watch (.mjs)
  bin/fleet                        #!/usr/bin/env node — dispatches to lib/cli/<sub>.mjs
  lib/         paths · config · policy · scrub · runid · journal · gh · … (.mjs)
  lib/cli/     journal · run · ci-wait · waves · recall · memory-card · repo-map · board · doctor (.mjs)
  board/       server.mjs · state/ · public/ (index.html, app.js, style.css)
  test/        *.test.mjs · fixtures/
  docs/        SPEC.md · PLAN.md · TASKS.md · POLICY.md · BUILD-LOG.md
  package.json {"type":"module","engines":{"node":">=20"},"scripts":{"test":"node --test test/*.test.mjs","board":"node bin/fleet board"}}
  README.md · LICENSE · .gitignore
```

---

## 4. Contracts

Every part of the build must follow these exactly. Agents, skills, CLIs and the board are written by
different builders, and these formats are what lets the parts work together.

### 4.1 Delegation brief (orchestrator → any agent)

Plain text. The fields go first, one per line, then free text:

```
run id: <run-id>                      (left out for an ad-hoc call with no run)
run dir: ~/.agent-fleet/runs/<run-id>
repo: <absolute path of the main checkout>
worktree: <absolute path>             (where the agent works; never the main checkout)
branch: agent/run-<run-id>[-t<n>]
tier: T0|T1|T2|T3
task: T<n> <title>                    (implementor only)
decisions: D1 <text> | D2 <text> …    (only those that apply)
files: <path>, <path>                 (allowed files; implementor, task-splitter)
policy: <absolute path of .claude/agent-fleet.json, or "defaults">
push: approved | not-approved         (git-operator only)

<goal and instructions>
```

The journal hook recognizes a run by the `run id:` line (SPEC §4 `delegation`).

### 4.2 Agent result (any agent → orchestrator)

The first line is the status. Then the sections the agent's own file asks for:

```
status: done | escalate | blocked | failed
reason: <one line>                    (required unless status is done)
```

- `escalate` (implementor only): `reason: decision | hard-signal | scope`, plus the question or
  file that triggered it (SPEC §3 "Escalation").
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
  "parallel": { "maxAgents": 3 }
}
```

- `baseBranch` null → the remote's default branch.
- `reviewers.byAuthor`: login → reviewers to request instead, when that login wrote the PR.
- `checks`: commands that must exit 0 before a commit. Empty → the implementor works out the
  project's own test command.
- `rules`: files every agent reads first, if they exist.
- `instructions`: repo-relative path of a Markdown file with extra rules for the fleet.
- `lib/policy.mjs` finds the file by walking up from the cwd to the git top level. For a worktree
  it uses the main repo (`git rev-parse --git-common-dir`). It fills in defaults for missing keys
  and rejects unknown keys with a clear error.

`docs/POLICY.md` documents this, with two examples: no file (personal repo) and a team
repo (`push: ask`, protected `main` and `release`, two reviewers who review each other, checks
lint, typecheck and test, `instructions: .claude/agent-fleet.md`).

### 4.4 Run folder `~/.agent-fleet/runs/<run-id>/`

The files are as in SPEC §4. These formats are fixed:

**`plan.md`**
```
# <goal>
Tier: T<n>
## Decisions
D1: <text>
D2: <text>
## Approach
## Files
## Tests
## Risks
## Phases            (T3 only: "### Phase 1: <title>" …)
```

**`tasks.md`** (parsed by `fleet waves`; keep it exactly in this shape)
```
### T1: <title>
- wave: 1
- files: src/a.ts, src/b.ts
- depends-on: none | T2, T3
- decisions: D1, D2
- acceptance: <command> ; <command>
- notes: <free text, one line>
```
`files` lists exact repo-relative paths, never globs. The last wave may hold one task titled
`Integrate and verify`; it is the only task that may list `hotFiles`.

**`impl-log-T<n>.md`** (`impl-log.md` when there are no tasks)
```
## T<n>: <title> — <status>
### Changes
- <path>: <what changed>
### Commands
- `<cmd>` → exit <code>
### Deviations
### Open questions
```

**`push-approved`**: an empty file written by `fleet run approve-push <run-id>`. The git-operator
guard checks for it when push mode is `ask`.

### 4.5 Journal line (`journal.jsonl`)

`{"v":1,"seq":<int>,"ts":"<ISO>","runId":"…","kind":"…","causedBy":<seq|null>, …}`. The kinds and
fields are in SPEC §4. `seq` is assigned under a lock file (`journal.lock`, created with `O_EXCL`,
retried for 2 s, and broken when older than 10 s). Everything written is scrubbed first (§4.7).

`fleet run new` writes `run_started` (with `repo`, `branch`, `worktree`), so the journal hook
never does in the normal flow. The hook instead puts `sessionId` and `cwd` on every `delegation`
and `delegation_done` event; the board (M3) links a run to its sessions from those. Only a run
without a journal (made by hand) gets its `run_started` from the hook.

### 4.6 `fleet` CLI

Output is short, and the exit codes are as listed. Every subcommand supports `--help`.

| Command | Does | Exit |
|---|---|---|
| `fleet run new "<goal>" [--repo <path>] [--tier 0-3] [--issue ref] [--workflow ship|discuss]` | Make a run ID (D17) and the run folder, write the first journal line (same as `fleet journal start`), then create the branch `agent/run-<id>` from the base and its worktree (D9). Print `run id`, `run dir`, `repo`, `worktree`, `branch`, `tier` (with `--tier`), `policy`, one per line, in brief format. `--workflow discuss` makes no branch or worktree and prints `worktree: none`. | 0 / 1 |
| `fleet run approve-push <run>` | Write `push-approved`, and journal a `step push approved`. | 0 |
| `fleet run status <run>` | Print the last steps, the tier and the PR URL. | 0 |
| `fleet run cleanup <run> [--keep-branch]` | Remove the run's worktrees. Keep the branch if it was pushed. | 0 |
| `fleet journal start\|step\|needs-input\|decision\|tier\|end …` | As in SPEC §4. `tier` refuses a tier ≤ the current one (exit 1). `end` also writes the memory card once M6 exists, and skips that quietly before then. | 0 / 1 |
| `fleet ci-wait <pr> [--repo o/r] [--run id] [--max-minutes 9] [--fail-fast]` | SPEC §4. | 0 pass · 1 fail · 2 pending · 3 error |
| `fleet waves check\|worktrees\|finish …` | SPEC §3 "Parallel waves" (M6). | 0 / 1 |
| `fleet recall …` · `fleet memory-card …` · `fleet repo-map …` | SPEC §4 (M6). | 0 |
| `fleet board [--port n]` | Start the board in the foreground (M3). | — |
| `fleet doctor` | Check Node ≥ 20, `gh` installed and logged in, `FLEET_URL` set (a note, not an error), config and policy parsing, and that the board answers if `FLEET_URL` is set. One line per check: `ok`, `warn` or `fail`. | 0 when nothing fails |

A skill that calls a subcommand that isn't built yet gets `fleet: '<sub>' is not available yet` and
exit 127. Skills treat that as "skip and say so once" (SPEC §4).

### 4.7 Scrubbing

`lib/scrub.mjs` exports `scrub(text) → text`. It replaces GitHub tokens (`gh[pousr]_…`,
`github_pat_…`), AWS keys (`AKIA…`), `Bearer <token>`, `-----BEGIN … PRIVATE KEY-----` blocks,
`password=…`/`passwd`/`secret=…`/`token=…` values, and `sk-…`/`sk-ant-…` keys with `[REDACTED]`.
Used by the journal, memory cards, telemetry and briefs/results files (0600).

### 4.8 Guard rules (`hooks/scripts/guard-agents.mjs`, PreToolUse on Bash)

The guard reads `agent_type` and acts only when it is one of these plugin-scoped names. It
evaluates the **whole** command string, including every part of `&&`, `;`, `|` and `$( )`.

| Agent | Denies |
|---|---|
| `agent-fleet:pr-reviewer` | Any `git push`, `git commit`, `git merge`, `git rebase`, `git reset --hard` outside its worktree; any `gh pr` subcommand except `view`, `diff`, `checks`, `list`; any `gh api` call with `-X`/`--method` other than GET, or with `-f`/`-F`/`--input` (those make it a POST), except `gh api graphql` with a query and no `mutation`; `gh release`, `gh workflow run`, `gh issue` writes. |
| `agent-fleet:pr-fixer` | A push that is a force push (`-f`, `--force`, `--force-with-lease`, a `+` refspec), deletes (`--delete`, `:branch`), pushes tags (`--tags`, `refs/tags`), or targets anything other than the PR's head branch or a protected branch; `gh pr merge\|close\|ready\|edit` (except `--add-reviewer`), `gh pr review --approve`; GraphQL mutations; `gh release`, `gh workflow run`. Allows `gh api` POST to `…/pulls/<n>/comments/<id>/replies`, `…/issues/<n>/comments`, `…/pulls/<n>/requested_reviewers`. |
| `agent-fleet:git-operator` | Force push, delete, tags, a push of any branch that doesn't match `agent/run-*`, a push to a protected branch, and — when the repo's push mode is `ask` — a push of `agent/run-<id>` while `~/.agent-fleet/runs/<id>/push-approved` is missing. `gh pr merge`, `gh pr review`, any comment command. |
| `agent-fleet:implementor` | `git push`, `gh pr` writes, `git commit` (git-operator commits). |
| anyone else | nothing (exit 0, no output) |

To deny, the guard prints the `hookSpecificOutput` JSON with `permissionDecision: "deny"` and a
`permissionDecisionReason` that says what to do instead.

The **delegate guard** (`guard-delegate.mjs`, SPEC §2 Enforcement) runs only when `FLEET_GUARD=on`
and there is no `agent_id`. It honors the `# direct` flag file written by `route.mjs`
(`$FLEET_HOME/direct/<session_id>`, cleared at Stop).

---

## 5. Milestones

Each milestone ends in something usable. There is no Opus review between milestones (D22).

| M | Delivers | Usable after it |
|---|---|---|
| M0 | Scaffold: manifests, `package.json`, `lib/paths·config·policy·scrub·runid`, `bin/fleet` with `doctor`, the test harness, `docs/POLICY.md` | `claude --plugin-dir` loads an empty plugin; `fleet doctor` runs |
| M1 | Orchestrator style, the 7 agents, 5 skills, agent guards | The whole fleet works through chat, with no board (SPEC build order 1) |
| M2 | `fleet run`, `fleet journal`, `fleet ci-wait`, journal hook, delegate guard + route hook | Runs are journaled; CI waits cost no model turns (SPEC build order 2) |
| M3 | Board: ingest, store, normalize, Work tree, SSE, UI, cost | You can watch sessions and agents (SPEC 3) |
| M4 | PRs: poller, summarize, sections, linking, buttons, deep links, feed | The PR board (SPEC 4) |
| M5 | ~~Needs you~~: skipped (D21) | — |
| M6 | `fleet waves`, recall + memory cards, repo map | Parallel waves; learning from past runs (SPEC 6) |
| M7 | ~~Cost watch + handover~~: skipped (D23) | — |
| M8 | Team overlay PR in a private team repo | Teammates can opt in |

M8 can start right after M2. M3–M6 are personal tooling and don't block teammates.

## 6. How the build runs

- A Sonnet builder takes one task from `docs/TASKS.md` in a fresh context, reads only what the task
  names, and does that task and nothing more.
- Tasks in the same wave touch no common files, so they can run in parallel. The waves are listed
  in TASKS.md.
- A task is done when its acceptance commands pass and `npm test` passes. Then its checkbox in
  TASKS.md becomes `[x]`, and one line goes into `docs/BUILD-LOG.md`:
  `YYYY-MM-DD T<id> <done|blocked> — <one line>`.
- A builder never pushes, never publishes, and commits only when told to.
- After each task, the coordinator checks the result by hand (runs the tests, tries the command)
  before ticking it. There is no Opus review per milestone; one review of everything may run as the
  last step, once all milestones are built (D22). You try each milestone in a real session
  before the next one starts.
