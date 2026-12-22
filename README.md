# agent-fleet

A Claude Code plugin. The main chat can act as an orchestrator that hands work to specialist
agents on cheaper models. It adds skills, guards that keep each agent inside its job, a `fleet`
CLI, and a local board.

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

## Opt in

Choose the **Fleet orchestrator** output style to opt in. The plugin never sets it for you.

## Agents

Names are plugin-scoped: `agent-fleet:<name>`. Effort is the default; the skills pick `low`,
`medium` or `high` for each call, and a level you name always wins (Claude Code 2.1.292 or newer).
These seven are about to become three helpers (milestone M9 in `docs/TASKS.md`).

| Agent | Model | Effort | What it does |
|---|---|---|---|
| `agent-fleet:planner` | opus (sonnet at T1) | medium | Writes `plan.md`, or lays out options for a decision. Never edits code. |
| `agent-fleet:task-splitter` | opus | medium | Splits an approved plan into tasks and waves (`tasks.md`). |
| `agent-fleet:implementor` | sonnet | medium | Writes the code and tests for one task, in one worktree, on its own files only. |
| `agent-fleet:git-operator` | haiku | low | Commits with trailers, then pushes the run branch and opens the PR when allowed. |
| `agent-fleet:pr-reviewer` | sonnet or opus | medium | Reviews one PR in a fresh context and returns findings. Posts nothing. |
| `agent-fleet:pr-fixer` | sonnet | medium | Fixes the review comments on one PR, replies, pushes to its head branch, re-requests review. |
| `agent-fleet:visualizer` | sonnet | low | Draws a diagram or one-page visual into `~/fleet-visuals/`. |

## Skills

| Skill | When to use it | What it does |
|---|---|---|
| `/agent-fleet:ship` | Build, implement or fix something from a goal or an issue. | Picks a tier, plans, waits for your approval, runs implementors in worktrees, commits, and opens a PR when the push mode allows. |
| `/agent-fleet:ask` | "Why", "where", "how does X work" questions. | Answers in chat with `file:line` references. Changes nothing. |
| `/agent-fleet:discuss` | "Should we", trade-offs, "which approach". | Shows 2 to 4 options and a recommendation, and records your pick. |
| `/agent-fleet:pr-review` | Review a PR or the open PRs. | One fresh reviewer per PR; you check the findings and post one review with inline comments. |
| `/agent-fleet:pr-fix` | Fix the review comments on your PRs. | One fixer per PR, in parallel; replies to every comment and re-requests review. |

## Guards

A `PreToolUse` hook on Bash (`hooks/scripts/guard-agents.mjs`) checks the whole command, including
every part of `&&`, `;`, `|` and `$( )`. It acts only on the agents below and ignores everyone else.

- `pr-reviewer`: read-only. No push, commit, merge or rebase; only `gh pr view|diff|checks|list`; `gh api` reads only.
- `pr-fixer`: pushes only to the PR head branch. No force push, delete, tags or merge. Replies and re-requests review only.
- `git-operator`: pushes only `agent/run-*`. No protected branch, force push, delete or tags. No merge, review or comment. In `ask` mode it needs the `push-approved` record.
- `implementor`: no `git push`, no `git commit`, no `gh pr` writes.

The main-chat guard (`hooks/scripts/guard-delegate.mjs`) is off unless `FLEET_GUARD=on`. With it on, the main
chat can't edit code inside a git repo or run `git commit`/`git push`; delegate to an agent instead. Start a prompt
with `# direct` (on its first non-empty line) to allow it for that turn. Agents are never blocked by it.

## CLI

`bin/fleet <subcommand>`; `node bin/fleet <subcommand> --help` prints the usage.

- `fleet run new "<goal>" [--repo <path>] [--tier 0-3] [--issue <ref>] [--workflow ship|discuss]`: make a run, its worktree and its branch.
- `fleet run approve-push <run>`: record that the user approved the push (`ask` mode).
- `fleet run status <run>`: state, tier, PR, push approval and the last steps.
- `fleet run cleanup <run> [--keep-branch]`: remove the run's worktrees; keep a pushed or unmerged branch.
- `fleet journal start <run> --workflow <w> [--tier n] [--issue ref]`: open a run's journal.
- `fleet journal step <run> <step> running|done|failed|waiting [--note t]`: record a step.
- `fleet journal needs-input <run> "<question>" [--agent a]`: record a question for the user.
- `fleet journal decision <run> D<n> "<text>"`: record a decision.
- `fleet journal tier <run> <n> [--note t]`: raise the tier (refuses a tier at or below the current one).
- `fleet journal end <run> --outcome "<line>" [--pr url]`: close the run.
- `fleet ci-wait <pr> [--repo o/r] [--run id] [--max-minutes 9] [--fail-fast]`: wait for CI. Exit 0 pass, 1 fail, 2 pending at the maximum, 3 error.
- `fleet doctor`: check Node, config, `gh`, policy and the board.
- `fleet board [--port n]`: start the local board on `127.0.0.1` (default port 8790).

`journal` accepts `--caused-by <seq>` on every subcommand. A subcommand that is not built yet exits 127.

## Environment variables

| Variable | Meaning |
|---|---|
| `FLEET_HOME` | Data directory. Default `~/.agent-fleet`. |
| `FLEET_URL` | Board URL. Without it the hooks stay quiet. |
| `FLEET_GUARD` | `on` turns on the main-chat delegate guard. Put `# direct` in a prompt to lift it for that turn. |
| `FLEET_GITHUB` | `off` stops the board polling GitHub (`npm test` sets it). |
| `FLEET_LIVE` | `off` skips the board's `claude agents --json` overlay (tests set it). |
| `FLEET_CHILD` | `1` silences the telemetry hook, for child `claude -p` processes you start yourself. |
| `FLEET_GH` | Test override: the `gh` binary that `fleet ci-wait` runs. |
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
