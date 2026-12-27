# agent-fleet

A Claude Code plugin with three helpers, five skills, guards that keep each helper inside its job,
a `fleet` CLI, and a local board. An optional output style makes the main chat hand whole tasks to
helpers.

**Status:** early. The code is covered by automated tests, but this version hasn't been used on real
work yet.

## Install

```
/plugin marketplace add 3latko/agent-fleet
/plugin install agent-fleet@agent-fleet
```

## Local development

```
claude --plugin-dir ~/Workspace/agent-fleet
```

Run the tests with `npm test` (Node 20 or newer, no dependencies).

## Two ways to work

By default the main chat does the work itself and starts a helper only when that pays off.

Choose the **Fleet orchestrator** output style to opt in to the other way: one long-running chat
that hands each whole task to one builder, keeps track of the runs, and stays free for your next
request. It doesn't read source files, diffs or test output, apart from the lines behind a PR
finding it is about to post. The plugin never sets the style for you.

## Helpers

Names are plugin-scoped: `agent-fleet:<name>`. Effort is the default; the skills pick `low`,
`medium` or `high` for each call, and a level you name always wins (Claude Code 2.1.292 or newer).
One builder or reviewer runs at a time unless you or the repo's policy says otherwise.

| Helper | Model | Effort | What it does |
|---|---|---|---|
| `agent-fleet:scout` | haiku | low | Finds and reads code, read-only, and returns `file:line` with a short answer. |
| `agent-fleet:builder` | sonnet | medium | Writes and tests code in a worktree: a whole task, one plan step, or a PR's review comments. |
| `agent-fleet:reviewer` | sonnet or opus | medium | Reviews one change in a fresh context, read-only, and returns findings. Posts nothing. |

## Skills

| Skill | When to use it | What it does |
|---|---|---|
| `/agent-fleet:ship` | Build, implement or fix something from a goal or an issue. | Makes a run and a worktree, asks for your approval when a plan is needed, commits, reviews large or risky changes, and opens a PR when the push mode allows. `resume <run-id>` continues a run. |
| `/agent-fleet:ask` | "Why", "where", "how does X work" questions. | Answers in chat with `file:line` references. Changes nothing. |
| `/agent-fleet:discuss` | "Should we", trade-offs, "which approach". | Shows 2 to 4 options and a recommendation, and records your pick. |
| `/agent-fleet:pr-review` | Review a PR or the open PRs. | One fresh reviewer per PR; the main chat checks the findings and posts one review with inline comments. |
| `/agent-fleet:pr-fix` | Fix the review comments on your PRs. | One PR is fixed in the main chat, several get one builder each. Answers every comment and re-requests review. |

## Guards

A `PreToolUse` hook (`hooks/scripts/guard-agents.mjs`) checks the whole of a Bash command,
including every part of `&&`, `;`, `|` and `$( )`, and a builder's file edits.

- `scout` and `reviewer`: read-only. No push, commit, merge or rebase; only `gh pr view|diff|checks|list`; `gh api` reads only.
- `builder` on a PR's head branch: pushes only that branch. No force push, delete, tags or merge. It may reply and re-request review.
- `builder` on a run branch: no `git push`, no raw `git commit`, no `gh pr` writes, no `fleet run pr` or `approve-push`. It commits with `fleet run commit`.
- `builder` in the main checkout: no file edits and no git commands that change state.
- The main chat, inside a fleet run only: no raw `git push`, no force push, delete, tags or push to a protected branch, no `gh pr merge`.
- Anyone else: nothing.

`fleet run pr` also checks the work before it pushes: no uncommitted changes, a clean merge into
the base, the policy's checks pass, no file outside the builder briefs' lists (only when the first
brief has a list; `--allow-file` lets one through), and the approval in `ask` mode.

## CLI

`bin/fleet <subcommand>`; `node bin/fleet <subcommand> --help` prints the usage.

- `fleet run new "<goal>" [--repo <path>] [--issue <ref>] [--workflow ship|discuss] [--allow-stale]`: fetch the base branch from `origin`, then make a run, its worktree and its branch from it. A failed fetch stops it; `--allow-stale` goes on with the last fetched copy. Without an `origin` remote it uses the local branch and warns.
- `fleet run sync <run> [--allow-stale]`: run before building. It fetches the base, fast-forwards a run branch that has no commits of its own, and brings back a missing worktree. It never rewrites commits.
- `fleet run list`: the runs that haven't ended.
- `fleet run commit <run> -m "<subject>" [--body-file <f>] -- <file>...`: run the checks and commit the named files.
- `fleet run pr <run> --title "<t>" --body-file <f> [--allow-file <path>]... [--check]`: check the work, push the run branch and open or update the PR. `--allow-file` (repeatable) lets a file outside the brief's list through; it is journaled and named in the PR body.
- `fleet run approve-push <run>`: record that the user approved the push (`ask` mode).
- `fleet run status <run>`: state, PR, push approval and the last steps.
- `fleet run cleanup <run> [--keep-branch]`: remove the run's worktrees; keep a pushed or unmerged branch.
- `fleet journal start <run> --workflow <w> [--issue ref]`: open a run's journal.
- `fleet journal step <run> <step> running|done|failed|waiting [--note t]`: record a step.
- `fleet journal needs-input <run> "<question>" [--agent a]`: record a question for the user.
- `fleet journal decision <run> D<n> "<text>"`: record a decision.
- `fleet journal end <run> --outcome "<line>" [--pr url]`: close the run.
- `fleet results [--days 30]`: per helper, model and effort: how many, the share whose first commit checks passed, median cost and median minutes.
- `fleet ci-wait <pr> [--repo o/r] [--run id] [--max-minutes 9] [--fail-fast]`: wait for CI. Exit 0 pass, 1 fail, 2 pending at the maximum, 3 error.
- `fleet doctor`: check Node, config, `gh`, policy and the board.
- `fleet board [--port n]`: start the local board on `127.0.0.1` (default port 8790).

`journal` accepts `--caused-by <seq>` on every subcommand. A subcommand that is not built yet exits 127.

## Board settings

The board reads `~/.agent-fleet/config.json` when it starts, so restart it after a change.
Sessions and agents with no activity for `hideAfterMinutes` (default 30) drop off the page; ones
that are running or need you stay, and costs and run journals keep everything. `0` never hides.
**Show last 24 hours** brings back everything hidden that was active in that time, and the
arrow on a session opens all of its subagents.

```json
{ "hideAfterMinutes": 30 }
```

## Results log

When a fleet helper with a run id stops, a hook adds one line to `~/.agent-fleet/results.jsonl`
(mode 0600): run, helper, model, effort, minutes, turns, cost, status and how its checks went. It
holds no brief, code or prompt text, and uses no model tokens. A resumed helper adds a new line
with its totals so far; `fleet results` counts the last one.

## Environment variables

| Variable | Meaning |
|---|---|
| `FLEET_HOME` | Data directory. Default `~/.agent-fleet`. |
| `FLEET_URL` | Board URL. Without it the hooks stay quiet. |
| `FLEET_GITHUB` | `off` stops the board polling GitHub and checking for a newer plugin (`npm test` sets it). |
| `FLEET_CLAUDE` | The `claude` program the board runs. Default: looked up on `PATH`, in common folders and in the desktop app. |
| `FLEET_LIVE` | `off` skips the board's `claude agents --json` overlay (tests set it). |
| `FLEET_CHILD` | `1` silences the telemetry hook, for child `claude -p` processes you start yourself. |
| `FLEET_GH` | Test override: the `gh` binary that `fleet` runs. |
| `FLEET_WAIT_SEC` | Test override: a multiplier for the `fleet ci-wait` waits (`0` skips them). |

## Policy

A repo can adjust the fleet with `.claude/agent-fleet.json`. See `docs/POLICY.md`.

## Board

A local page that shows your Claude Code sessions, their agents, cost, context size and run
journals. It is optional; without `FLEET_URL` nothing is sent anywhere.

1. Start it: `fleet board` (or `node bin/fleet board`). Leave it running.
2. Add `"FLEET_URL": "http://127.0.0.1:8790"` to the `env` block of `~/.claude/settings.json`.
   The desktop app doesn't read your shell profile, so set it there.
3. Start a new Claude Code session, then open `http://127.0.0.1:8790` in a browser or the
   desktop app's Browser pane.

It binds `127.0.0.1` only, refuses other `Host` headers, and keeps events in
`~/.agent-fleet/events.ndjson` (secrets scrubbed, rotated at 50 MB). `?only=work` or
`?only=prs` shows one section.

The PRs section polls GitHub through `gh api graphql` (queries only) every 90 s: your PRs, review
requests, PRs you reviewed or are involved in, and PRs an agent touched in the last 7 days. It
sorts them into sections, links them to the sessions and runs behind them, and keeps a small feed
of new reviews, requests and pushes (`github.notify: true` in the config adds macOS banners). Its
Review, Review all and Fix findings buttons open a new chat with the prompt filled in (desktop app,
VS Code or Cursor); the page never writes to GitHub. `FLEET_GITHUB=off` turns polling off.

The header also says whether the installed plugin is behind the default branch on GitHub (asked
through `gh`, at most once an hour). The plugin has no version number, so every new commit counts.
**Update plugin** runs `claude plugin marketplace update agent-fleet` and then
`claude plugin update agent-fleet@agent-fleet --scope user`. Afterwards start a new chat, since
running ones keep the old copy. Restart the board too if you started it from the installed plugin.
