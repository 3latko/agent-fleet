# Personal Fleet — spec

> **The original spec, kept for reference.** `PLAN.md` wins where they differ. Since 2026-12-22 the
> plan has three helpers instead of the specialists, no tiers and no waves, and a leaner orchestrator chat (D24–D38).

A personal, company-free rebuild of a Claude Code "agent fleet": the main chat coordinates, specialist subagents do the work on cheaper models, and a local board shows every chat, its agents and your PRs.

Scope kept: **agents + skills**, **Work board** (sessions, agents, Needs you), **PRs board**.
Scope dropped: issue-tracker lanes, chat-app integrations, telemetry/incident/doc agents, cross-vendor review, update menu, editor sidebar grouping.

Ready-to-use files sit next to this spec:

```
personal-fleet/
  SPEC.md                    this file
  output-styles/orchestrator.md
  agents/   planner · task-splitter · implementor · git-operator · pr-reviewer · pr-fixer · visualizer
  skills/   ship · ask · discuss · pr-review
  guards/   pr-reviewer-guard.sh · pr-fixer-guard.sh
```

Paths use `~/.fleet/` for runtime data and `~/.fleet/bin/` for the CLIs. Rename freely.

---

## 1. Specialists

| Agent | Model | Job |
|---|---|---|
| `planner` | opus | Writes the plan and picks the tier for `ship` and `discuss`. |
| `task-splitter` | opus | Splits a plan into tasks and parallel waves. |
| `implementor` | sonnet | Makes every edit and runs the checks. |
| `git-operator` | haiku | Commit trailers, PR body, push and open the PR. |
| `pr-reviewer` | sonnet, or opus for a complicated PR | One review pass of a PR. |
| `pr-fixer` | sonnet | Answers review comments on a PR. |
| `visualizer` | sonnet (optional) | Diagrams and visual summaries. |

Skills: `ship`, `ask`, `discuss`, `pr-review`. Hooks: telemetry (feeds the board), decision log,
delegate guard with the `# direct` escape, run journal.

---

## 2. Architecture

```
PROMPT ─► MAIN CHAT (orchestrator output style)
            │  answers itself, or picks a skill / agent
            ▼
          WORKFLOW  ask · discuss · ship
            ▼
          AGENTS    each pinned to a model in frontmatter
            │
HOOKS ──────┴─► POST /api/events ─► BOARD (127.0.0.1:8790)
                                     Needs you · Work · PRs
```

### Design rules
- Strong model plans; reviews run on sonnet, or opus for complicated PRs; cheap models edit and commit.
- Code is never reviewed by the agent that wrote it; no agent approves its own work.
- One run = one worktree (`<repo>/.worktrees/<run-id>`) + one journal (`~/.fleet/runs/<run-id>/`). The main checkout is never edited during a run.
- Only the run branch leaves the machine. git-operator pushes and opens the PR without asking; never pushes protected branches/tags, never force-pushes, never comments.
- Decisions travel as stable ids (`D1`, `D2`): plan → tasks → implementor / pr-fixer briefs.
- CI waits cost no model turns (`ci-wait.mjs` in background).
- Builds are quiet; exit code is the verdict; log read only on failure, tail only.

### Enforcement
- **Delegate guard** (PreToolUse, main chat only): denies Edit/Write on code files and `git commit|push` in Bash. Allowed: `.md/.txt`, `~/.claude`, `~/.fleet`, `/tmp` outside a repo. Calls with `agent_id` set (subagents) always pass. `# direct` in a prompt sets a per-session flag file that lets the main chat do that turn. Gate behind `FLEET_GUARD=on`.
- **Agent guards** (`guards/*.sh`, wired in agent frontmatter `hooks.PreToolUse`):
  - reviewer: blocks push, merge, PR edits, conversation comments, GraphQL mutations, every `gh api` write except one `POST …/pulls/<n>/reviews`.
  - fixer: allows pushing the PR head branch only (no force/tags/delete/protected), replies to review comments and issue comments; blocks merge/close/edit/approve, releases, workflow runs, mutations.
  - Install: link into `~/.claude/hooks/`.

---

## 3. Workflows

| Workflow | Trigger | Flow |
|---|---|---|
| `ask` | "why / where / how does X work" | Answer in chat; Explore for wide searches; cite `file:line`. No files. |
| `discuss` | "should we / trade-off / options" | planner in `mode: discuss` → 2–4 options + recommendation. Journal only. |
| `ship` | "build / implement / fix" + goal or issue | tier → (interview) → planner → **approve gate** → task-splitter → worktree → implementor(s) → git-operator (commit, push, PR) → summary → background CI wait (+ pr-reviewer at T2/T3) |

### Tiers (only go up)
| Tier | When | Runs |
|---|---|---|
| T0 | One line, nothing to decide | implementor only (no planner) |
| T1 | What clear, how not | short plan (planner on sonnet) → gate → implementor |
| T2 | What unclear, or a hard signal | ≤5-question interview → full plan → gate → split → waves → reviewer |
| T3 | Several PRs / days | T2 + `## Phases`; one run + PR per phase, `handover.md` between |

Hard signals (force ≥T2): money, auth, permissions, tokens, PII, logging/analytics, data/schema, API contracts, a repo you don't own.
Escalation: implementor returns `escalate` (T0: decision / hard signal / >3 files; T1: decision not in plan / file outside plan) → tier up, keep run id + worktree + partial diff, planner decides keep/discard.

### Parallel waves (T2/T3)
- task-splitter gives each task `wave`, explicit `files`, `depends-on`. Same-wave tasks never share a file. Hot files only in a final "Integrate and verify" task.
- `waves.mjs check` → errors (overlap, bad deps, globs) or `waves: ok (parallel)` + batches of ≤`maxAgents` (default 3, clamp 1–6).
- `waves.mjs worktrees <run> <w>` → one worktree + branch `agent/run-<id>-t<n>` per task.
- All implementors of a batch start in ONE message (parallel foreground Agent calls).
- `waves.mjs finish <run> <w>` → stray-file check, merge `impl-log-T<n>.md` parts.
- git-operator commits per task on sub-branch, cherry-picks into run branch in task order. One conflict-resolution attempt by one implementor.

### Review/fix loop
Reviewer model per PR: complicated (large, lots of new logic, or a hard-signal area) → opus; otherwise sonnet.
review → fix → one re-review → one final fix → stop, hand to a human. Bot comments after that are listed, not acted on.

---

## 4. Runtime CLIs (`~/.fleet/bin/`)

All Node, no deps, local files only. Agents treat a missing script as "skip and say so once".

| CLI | Purpose |
|---|---|
| `journal.mjs` | `start <run> --workflow <w> [--tier n] [--issue ref]` · `step <run> <step> running\|done\|failed\|waiting` · `needs-input <run> "<q>" [--agent a]` · `decision <run> D<n> "<text>"` · `tier <run> <n> --note` (refuses ≤ current) · `end <run> --outcome "<line>" [--pr url]` (also writes memory card) |
| `ci-wait.mjs` | `<pr> [--repo o/r] [--run id] [--max-minutes 9] [--fail-fast]`. Waits for checks to appear (3×30 s), then `gh pr checks --watch --interval 60` into a log, killed at max. Prints ≤6 lines. Exit 0 pass · 1 fail · 2 pending · 3 error. With `--run`, journals a `ci` event. |
| `waves.mjs` | `check <run>` · `worktrees <run> <w>` · `finish <run> <w> [T<n>]` |
| `recall.mjs` | `"<goal>" [--repo p] [--files a,b] [--exclude run] [--top 3]` → past run cards. Score = 0.55·keyword(IDF) + 0.20·repo + 0.15·files + 0.10·issue; min 0.15 without repo bonus; ≤3 cards, ≤1,500 chars each. |
| `memory-card.mjs` | `<run>` / `--all [--force]` → `~/.fleet/memory/<run>.md`: Summary (400 ch), Decisions (15), Files touched (40), Lessons (12, rule-derived: CI fail→pass, question→decision, review fixes, failed tasks), Outcome. ≤6,000 ch, secrets scrubbed. |
| `repo-map.mjs` | `ensure <repo>` → `~/.fleet/map/<owner>-<repo>/index.md` (modules from `package.json` workspaces, `Package.swift`, `settings.gradle`, else top folders; ≤250 lines; rebuilt on HEAD change) · `modules <repo> <files…>` · `check <repo>`. Shards `<module>.md` (≤60 lines) written by implementor: Where it wires, Gotchas. |
| `lock.mjs` (optional) | `run <name> --wait 5m -- <cmd>`; exit 75 busy, 74 lock error. For simulators/emulators. |

### Run journal (`~/.fleet/runs/<id>/journal.jsonl`)
One JSON per line: `{v, seq, ts, runId, kind, …, causedBy}`. `seq` assigned under a lock. `causedBy` = parent `seq` → render as tree.

| kind | writer | fields |
|---|---|---|
| `step` | journal.mjs | workflow, step, status, note?, tier? |
| `run_started` | journal-hook (first delegation) | workflow, sessionId, cwd, skill sha |
| `delegation` | journal-hook (PreToolUse Agent, brief contains `run id:` and run folder exists) | agent, model, effort, description, toolUseId, brief / briefFile |
| `delegation_done` | journal-hook (SubagentStop / failure) | toolUseId, agentId, status, result / resultFile, prUrls |
| `needs_input` · `decision` · `tier` · `ci` · `run_ended` | journal.mjs / ci-wait | as named |

Briefs/results scrubbed for tokens (GitHub, AWS, `Bearer`, private keys, `password=`); >2,000 chars → 0600 file in `briefs/` or `results/`.

Run folder also holds: `interview.md`, `plan.md`, `tasks.md`, `worktrees.json`, `impl-log.md`, `impl-log-T<n>.md`, `pr-body.md`, `logs/`, `phases.md`, `handover.md`.

### Commit trailers
`Agent-Run: <run-id>` · `Agent: <agent>` · `Model: <model id>` · `Task: T<n>` · one `Co-Authored-By`. Branch: `agent/run-<run-id>[-t<n>]`. These two are how the board links PRs to runs exactly.

---

## 5. Board

One Node process, built-ins only, `127.0.0.1:<port>` (default 8790). Plain JS page. Open it in the desktop app's Browser pane or a tab.

### 5.1 Ingestion
Plugin `hooks.json` runs `telemetry-hook.mjs <Event>` on: SessionStart, SessionEnd, UserPromptSubmit, Stop, SubagentStart, SubagentStop, PreToolUse, PostToolUse, PostToolUseFailure, Notification.

- Reads stdin, POSTs `{source, event, payload}` to `$FLEET_URL/api/events`, 1.5 s timeout, prints nothing, always exit 0. Set `FLEET_URL` in `~/.claude/settings.json` `env` (not shell rc — the app doesn't read it).
- Adds `parent_session` (`CLAUDE_CODE_SESSION_ID` when different) and `host_session` (`CLAUDE_CODE_HOST_SESSION_ID`, `local_<uuid>`, for desktop deep links).
- `FLEET_CHILD=1` silences hooks in background `claude -p` children.

Normalize to `FleetEvent {ts, type, sessionId, agentId, parentId, agentType, model, cwd, hostSessionId?, data}`:
- `data`: prompt (300 ch), last_assistant_message (500), transcript paths, tool_name, tool_use_id, command (500), file_path, Agent `description` / `subagent_type` / `run_id`, notification_type, failure facts (`failed`, `exit_code`), flags from the full command (`pr_create`, `git_push`), `pr_urls` (≤10, from output / last message / prompt).
- Internal types through the same endpoint: `question.open|answered`, `decision.recorded`, `session.mode`.

Store: append-only `~/.fleet/events.ndjson`, replayed on start, rotated at 50 MB.

### 5.2 Work section
Tree rebuilt from all events on each change: **group → session → agents → PR rows**.

**Session**
- Label: live name (`claude agents --json`) → transcript `custom-title` (/rename) → `ai-title` → first prompt (80 ch) → `session <id8>`.
- Repo: from edited file paths walked up to `.git` (worktree → main repo), not from cwd.
- Group: one per cwd. Groups and sessions sort by the user's last prompt, newest first, so work in progress moves nothing. Agents: running and waiting first, then the rest; latest start or resume first in each part. A resumed agent (a second `agent.start`) is running again.
- Status: `done` (ended, no running agents) · `waiting` (open question or attention) · `running` (turn open; `stale` if quiet) · `idle` (agents still live) · `done`.
- Attention: `notify` with `permission_prompt`, `agent_needs_input`, `elicitation_dialog`, `elicitation_url_dialog`. Cleared by next prompt / tool call / Stop.
- Live overlay: every 15 s `claude agents --json` (`{sessionId, name, status}`); ignore snapshots >60 s; live `waiting` adds attention.

**Agent rows**
- Keyed by `agentId`; parent link via subagent `agent-<id>.meta.json` `toolUseId` ↔ Agent `tool.pre` `tool_use_id`; fallback: oldest unused Agent call from −10 min to +2 s.
- Model: event → agent frontmatter → transcript.
- Status: `running` · `waiting` · `stale` (no event for 180 s, unless a child is busy or a Bash call is open ≤12 min) · `done` · `failed` · `stopped`.
- Label = Agent call `description` (waves use `W<w> T<n>: <title>`).

**Row extras**
- Cost: transcript token usage × price table → USD estimate; per-day total in header.
- Context badge: last main-chat tokens, per-turn cost (tokens × cache-read price); band 1 ≥300k, band 2 ≥500k → "Fresh chat" (handover) + "Copy /compact".
- Tier chip `T0`–`T3` from the run journal.
- PR child rows (see 5.4 linking).

**Details drawer** (click a row)
- Session: started, active time, context, cost block, agents started, last message, repo chips, DECISIONS (`~/.fleet/decisions/<sid>.md`).
- RUN block per run id: journal as causal tree, tier history, plan `D<n>` lines, cost per agent.
- Agent: BRIEF and RESULT (from journal / `briefs/`, `results/`).

### 5.3 Needs you
Count = open questions + attention + PR needs.

1. **Questions** (answer-hook):
   - PreToolUse `AskUserQuestion` → choice/text card. Answer returns `permissionDecision: "allow"` with `updatedInput.answers`.
   - Stop where last message ends with `?` or contains `NEEDS-INPUT:` → text card. Answer returns `{decision: "block", reason: "User replied from the board: …"}`.
   - PermissionRequest for `git push` / `gh pr create` → Allow/Deny card.
2. **Attention** → "in the app" + Open chat link (not answerable on board).
3. **PR needs** (5.4).

Answer modes per session (default `editor`):
- `editor`: card read-only, hook returns at once, Claude asks normally. Auto-closes on the session's next tool.post / prompt / end. Button "Answer here instead".
- `dashboard`: hook long-polls `GET /api/questions/:id/wait` (≤540 s) and returns the board's answer. Button "Answer in Claude instead" cancels.

Plan approval has no hook today; to show it, have `ship` Step 2 call `journal.mjs needs-input` and render open `needs_input` without a later step as a card.

### 5.4 PRs section
**Fetch** via `gh api graphql` (queries only), every 90 s:
1. Light search (open PRs, first 50 each): `author:@me`, `review-requested:@me`, `reviewed-by:@me -author:@me`, `involves:@me`; plus `viewer.login`, `rateLimit`.
2. Details in batches of 10: number, title, url, isDraft, state, head/base ref + oid, `mergeable`, `mergeStateStatus`, `reviewDecision`, size, labels, `reviewRequests` (User/Team/Bot), `reviews(last:50)`, `commits(last:1).statusCheckRollup.contexts(first:100)`.
3. Team scan every 5 min (optional): your teams' repos (≤25), open PRs not yours, `ReviewRequested` timeline → live team requests.
4. Linked PRs: PRs an agent touched in last 7 days, with `commits(last:50)` messages for trailers.

Backoff 90 s → 3 → 6 → 15 min. Rate limit <300: skip team scan; <50: wait for reset. `POST /api/prs/refresh` ≤ once / 30 s. Status: `ok · logged_out · offline · rate_limited · no_gh · error`. Store `~/.fleet/prs.json` (0600).

**Model** (`summarize`): key `host/owner/repo#n`, title, url, author `{login, bot}`, labels, `isEpic` ("do not merge"), head ref/sha, `ciStatus` + `checks {failing, pending, passed}`, `mergeStatus`, reviewers (humans, effective state), `requested {me, teams, users}`, `myRole` (author / reviewer / involved), `myReviewState`, `needsMyReview`, `isRereviewRequested`, `newCommitsSinceMyReview`, `trailers [{oid, agentRun, agent, model}]`, `section`.

**CI**: latest CheckRun per name; `failure|timed_out|startup_failure` = failing; not completed = pending; truncated list = pending.

**Merge status** (first match): merged/closed → `conflicts` (dirty) → draft (`blocked` if CI fails / `behind` / `draft`) → `changes_requested` → `behind` → CI failing `blocked` → clean: `ready` if approved else `needs_approval` → blocked/unstable mapping → `pending`. `reviewDecision` overrides per-reviewer rule. Your own review counts toward merge status (reviewer agent posts as you) but not reviewer chips.
**Improvement:** add `reviewThreads(first:100){isResolved}` and treat unresolved threads as not-ready (the original ignores them).

**Sections**
- Mine: Changes requested · CI failing · Conflicts · Ready to merge · Waiting for review (dim) · Drafts (folded).
- Review: Direct to you · Re-review · Team · From bots · Team stale (folded; >14 days or conflicts) · Do-not-merge · Folded.
- Other: Reviewed · Involved.

**People-only rule** for Needs you: on my PRs → human changes-requested, or ready to merge. On others' → direct request or re-request to me (bot authors included). Never team-only requests, drafts, do-not-merge, CI state, or bot reviews. Item id includes head sha → "Hide until it changes" lasts until a new push. Feed + optional macOS banner (`osascript`): new human reviews on mine, new direct requests/re-requests, new commits since my review. First poll silent.

**Bots**: `__typename Bot`, login ending `[bot]`, null author, or `github.ignoreLogins`.

**Buttons** open a new chat via deep link; the page posts nothing:
- Review → `Review <url> with the pr-reviewer agent.`
- Review all (N) → `Review these N PRs with the pr-reviewer agent, one pr-reviewer per PR, all started in parallel in one message. Pick each PR's reviewer model (opus if complicated, else sonnet) and effort (low if trivial, high if risky, else medium) on that PR alone. PRs:\n<urls>`
- Fix findings (my non-draft PR with others' review) → `Address the review findings and answer every comment on <url> with the pr-fixer agent.`
- A live/recent (15 min) linked reviewer/fixer session turns the button into "Open chat".

**Linking PR ↔ session/run** (strongest first): `Agent-Run:` trailer · head branch `agent/run-<id>` · PR URL in run journal · PR URL in prompt · repo+number in prompt · URL printed after `gh pr create` · `gh pr …` command · `git push` of head branch · Agent description naming the PR · worktree/branch name.

### 5.5 Deep links
- Desktop app new chat: `claude://code/new?prompt=<enc>&folder=<cwd>`
- Desktop app existing chat: `claude://claude.ai/epitaxy/<hostSessionId>`
- VS Code / Cursor: `vscode://anthropic.claude-code/open?prompt=…` or `?session=<uuid>` (same with `cursor://`).
Chosen app stored in localStorage + `~/.fleet/chat-app.json`.

### 5.6 UI
- Live updates: SSE `/api/stream` → `boot` (reload on new boot id), `state` (full state, ≤1 per 500 ms per client), `prs`. Client re-renders every 10 s for elapsed times.
- Sections menu (Needs · Work · PRs) with show/hide in localStorage, applied before first paint; `?only=work|prs`.
- Narrow layout via container queries (drop timeline → model column → two-line rows → stacked; drawer full width <700 px). Works in the desktop Browser pane.

### 5.7 Endpoints
| Method | Path | Purpose |
|---|---|---|
| POST | `/api/events` | hook ingest |
| GET | `/api/state` | tree `{groups, counts, links, runTiers}` |
| GET | `/api/stream` | SSE |
| GET/POST | `/api/questions`, `/:id/wait`, `/:id/answer\|cancel\|dismiss\|restore` | Needs you |
| GET/POST | `/api/sessions/:id/mode` · `/decisions` · `/handover` | per session |
| GET | `/api/runs/:id`, `/api/runs/:id/text/:brief\|result/:seq` | RUN / BRIEF |
| GET | `/api/prs` | `{status, prs, sections, needs, feed, me}` |
| POST | `/api/prs/refresh` · `/feed/read\|clear` · `/needs/dismiss\|restore` | PR actions |
| GET | `/api/plugin` | `{state, installed, latest, reason?, error?, updated?, restartBoard?}`; state: current, outdated, updating, not_installed, off, unknown |
| POST | `/api/plugin/update` | updates the installed plugin; same-origin only, the body is ignored |
| GET | `/api/health`, `/api/config` | misc |

---

## 6. Config and env

`~/.fleet/config.json`:
```json
{
  "port": 8790,
  "staleSeconds": 180,
  "hideAfterMinutes": 30,
  "defaultAnswerMode": "editor",
  "github": { "enabled": true, "hosts": ["github.com"], "pollSeconds": 90,
              "teamScanMinutes": 5, "maxTeamRepos": 25, "staleDays": 14,
              "orgs": [], "ignoreLogins": [], "ghPath": null, "linkedDays": 7, "notify": false },
  "parallel": { "enabled": true, "maxAgents": 3, "maxAgentsByRepo": {}, "hotFiles": [] },
  "prices": {},
  "budget": { "runUsd": null, "sessionUsd": null, "notify": false },
  "costWatch": { "enabled": true, "softTokens": 300000, "strongTokens": 500000,
                 "idleGateMinutes": 55, "gateMinTokens": 100000, "gate": true,
                 "handover": true, "handoverModel": "haiku", "handoverMaxAgeHours": 24 }
}
```
Env: `FLEET_URL` (required for hooks) · `FLEET_GUARD=on` · `FLEET_CHILD=1` · `FLEET_GITHUB=off` · `FLEET_WAIT_SEC`.

---

## 7. Install shape

- Plugin repo: `.claude-plugin/plugin.json` (`"hooks": "./hooks/hooks.json"`), `skills/`, `output-styles/`, `hooks/`, `scripts/`, `board/`, `lib/`.
- Agents and guards: symlink `agents/*.md` → `~/.claude/agents/`, `guards/*.sh` → `~/.claude/hooks/` (a `link-agents.sh`).
- CLIs: symlink `scripts/{journal,ci-wait,waves,recall,memory-card,repo-map,lock}.mjs` → `~/.fleet/bin/`.
- Global git ignore: `.worktrees/`.
- Board: `npm run board`; optional LaunchAgent to start at login.
- Output style: select "Fleet orchestrator".

## 8. Build order

1. Agents + skills + orchestrator style + guards (works with zero code).
2. `journal.mjs`, `ci-wait.mjs`, journal-hook, delegate-guard + route-hook.
3. Board: ingest + store + Work tree + SSE.
4. PRs poller + sections + buttons + linking.
5. Needs you + answer-hook (editor mode first, dashboard second).
6. `waves.mjs`, `recall.mjs` / memory cards, `repo-map.mjs`.
7. Cost watch + handover; optional model hint.
