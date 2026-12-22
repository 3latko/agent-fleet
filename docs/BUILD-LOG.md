# Build log

One line per finished task, in this format:

`YYYY-MM-DD T<id> <done|blocked> — <one line>`

2026-12-17 T01 done — scaffold, manifests, test helpers; test script narrowed to test/*.test.mjs (coordinator)
2026-12-17 T14 done — pr-reviewer (read-only, returns findings) and pr-fixer (head-branch push, replies, re-requests)
2026-12-17 T02 done — paths, config, policy (rejects unknown nested keys), scrub, runid (UTC time)
2026-12-17 T11 done — planner (plan/discuss) and task-splitter (waves check capped at 5 tries)
2026-12-17 T10 done — Fleet orchestrator output style (159 lines)
2026-12-17 T12 done — implementor (escalation per tier, impl log, never commits)
2026-12-17 T13 done — git-operator (stages impl-log paths only, D8 push rule, Agent trailer names the writing agent)
2026-12-17 T03 done — bin/fleet dispatcher (lib/cli/<sub>.mjs exports main, summary) and fleet doctor; board check uses /api/health (coordinator)
2026-12-17 T16 done — ship skill (hard approval gate, D8 push, fallback when fleet run is missing) + references/tiers.md
2026-12-17 T18 done — pr-review (generic port of review-prs) and pr-fix; open: round tracking across sessions (review)
2026-12-17 T15 done — visualizer (self-contained files in ~/fleet-visuals)
2026-12-17 T17 done — ask and discuss skills
2026-12-17 T04 done — docs/POLICY.md, every policy key documented
2026-12-17 T19 done — guard-agents (whitelist for gh pr, strict gh api writes, push-approved check), shell-split; 196 cases; to verify live: plugin-scoped agent_type names
2026-12-17 T1Z done — README agents/skills/guards/policy; cross-check: no mismatches, no guard conflicts; claude CLI not on PATH, plugin validate not run
2026-12-17 M1 review (opus) — style, ship, guards read and spot-checked; open for live try-out: plugin-scoped agent_type names, skill invocation, pr-fix round tracking across sessions
2026-12-17 M5 skipped — Needs you section dropped (D21); T50–T52 moved to backlog TB6; T36 menu and T41 needsFor trimmed
2026-12-18 T20 done — journal store (O_EXCL lock, deep scrub, >2,000-char fields to 0600 files as `<field>File`) and `fleet journal` start/step/needs-input/decision/tier/end; `end` calls memory-card `main([runId])` if present (M6 to confirm)
2026-12-18 T22 done — `fleet ci-wait <pr> [--repo] [--run] [--max-minutes 9] [--fail-fast]`, exit 0/1/2/3, ≤6 lines; FLEET_WAIT_SEC is a multiplier; `--run` journaling not covered by a test (T2Z)
2026-12-18 T23 done — journal hook on PreToolUse/PostToolUse/PostToolUseFailure for Agent (run_started once, delegation, delegation_done by toolUseId with prUrls); SubagentStop not used (no reliable tool_use_id); camelCase fields as in SPEC
2026-12-18 T21 done — fleet run new/approve-push/status/cleanup + lib/git.mjs; smoke run in a temp repo ok; for T2Z: skill must pass --tier as 0-3 (not T2), new prints repo/tier/policy lines too, base-branch fallback wording
2026-12-18 T24 done — route.mjs (# direct flag per session, cleared on Stop) and guard-delegate (FLEET_GUARD=on only; denies main-chat edits to non-.md/.txt files in a git repo and git commit/push in any part of a command, incl. sh -c); spot-checked
2026-12-18 T2Z done — ship/discuss/tiers/orchestrator prompts match the built CLI (run new prints repo/tier/policy too, --tier is 0-3, base-branch order, journal/ci-wait/cleanup details, 127 fallbacks marked secondary); README CLI and env sections; ci-wait --run journal test (262 tests); dry run below
```
$ fleet run new "test goal" --tier 1
run id: 20261218-0241-test-goal
run dir: <tmp>/home/runs/20261218-0241-test-goal
repo: <tmp>/repo
worktree: <tmp>/repo/.worktrees/20261218-0241-test-goal
branch: agent/run-20261218-0241-test-goal
tier: T1
policy: defaults
$ fleet journal step <id> implement running
step #2
$ fleet run status <id>
run id: 20261218-0241-test-goal
state: open
tier: T1
pr: none
push approved: no
step: implement running
$ fleet run cleanup <id>
removed 1 worktree(s)
```
2026-12-18 M2 review (opus) — 2 high (cleanup prefix match deleted another run's worktree; hooks silent under a symlinked path), 6 medium, 8 low/nit. All fixed by 3 Sonnet fixers with regression tests: exact sub-branch match, no --force by default (`cleanup --force`), submodule-safe mainRepo, discuss makes no worktree, status PR URL; scrubber covers *_TOKEN=/*_PASSWORD=/JSON keys/Authorization; run-id validation in ci-wait and appendEvent; gh watch child killed; token-based stale-lock break; hooks/scripts/entry.mjs realpath check; lib/shell-normalize.mjs shared by both guards (+xargs, find -exec, coproc, env -u, sudo -u, bash -c --); `# direct` on the first line only; sessionId+cwd on delegation events (PLAN §4.5). 284 tests, 3 clean runs; both highs re-checked by hand. Open for live try-out: Agent tool name is `Agent`, plugin-scoped agent_type, tool_response.agentId. Accepted: git aliases and `$GIT push` not caught; background Agent ends not journaled.
2026-12-18 T31 done — telemetry hook posts `{source:"claude-code", event, payload}` (raw hook input + parent_session/host_session) to $FLEET_URL/api/events; 1.5 s abort, 1.8 s hard exit, silent, exit 0; returns before reading stdin when FLEET_URL unset or FLEET_CHILD=1; event may be null (board must drop it); not yet in hooks.json (T32)
2026-12-18 T35 done — lib/cost.mjs: usageFromTranscript (per model, message id counted once, lastContextTokens), costUsd with DEFAULT_PRICES per MTok by family (cache read 0.1×, write 1.25× input; config `prices` {input, output, cacheRead?, cacheWrite?} by id or family overrides), turnCostUsd, contextBand; spot-checked an opus transcript by hand ($0.1563)
2026-12-18 T30 done — lib/normalize.mjs: normalize({source, event, payload}, {now}) → FleetEvent {ts ISO, type, sessionId, agentId, parentId, agentType, model, cwd, hostSessionId, data}; TYPES session.start/end, prompt, stop, agent.start/stop, tool.pre/post/fail, notify, internal question.*/decision.recorded/session.mode, unknown (raw scrubbed payload; T32 should drop it); 12 fixtures in test/fixtures/hook-inputs; spot-checked Agent, Bash+PR URL, SubagentStop, scrubbing; 321 tests
2026-12-18 D22 — no Opus review per milestone from M3 on (user); tasks are checked by hand; one review of everything may run last
2026-12-18 T32 done — board/server.mjs startBoard (127.0.0.1, Host check 403, JSON-only POST 415, 4 MB cap 413, drops unknown/no-session events, optional routes.mjs register(ctx), static board/public), board/store.mjs (events.ndjson 0600, rotates at 50 MB to events.1.ndjson and clears memory), `fleet board [--port]`, telemetry in hooks.json for all 10 events; tried by hand: hook → board → store, 403/415, port in use exit 1; 336 tests
2026-12-18 T33 done — board/state/work.mjs buildWork(events, {now, config, liveAgents, reader}) → {groups, counts}: labels, repos via reader.repoOf, session/agent status rules (top comment), meta toolUseId link then −10 min/+2 s fallback, cost and context per session/agent, costTodayUsd; also cost from T35 (not listed in T33, needed by T34/T36); coordinator fix: normalize adds data.background (run_in_background) so a background Agent call's tool.post does not mark its agent done (+2 tests, 361)
2026-12-18 T34 done — board/state/index.mjs (fsReader with mtime cache and worktree-aware repoOf, createState get() → {groups, counts, links, runTiers}, live overlay `claude agents --json` every 15 s with FLEET_CHILD=1, kept last snapshot on failure, FLEET_LIVE=off for tests, runDetails tree/tiers/decisions/agents) and board/routes.mjs (/api/state, SSE boot/state/prs ≤1 per 500 ms trailing, ping 25 s, /api/runs/:id, text/brief|result/:seq realpath-confined); tried on a live board: stream, run tree, tiers 1→2, 3,000-char brief, links prUrl; `claude agents --json` shape unconfirmed (no claude on PATH here); 368 tests
2026-12-18 T36 done — board/public index.html/app.js/style.css (plain JS, CSP meta, DOM via textContent only, pre-paint section hide, SSE with boot reload, 10 s re-render, container-query narrow layout, light/dark) + test/board-ui.test.mjs (static serving, CSP, no innerHTML; extra file, allowed for this task); coordinator fix: header counts wrap on one line at narrow widths, "3 agents · 1 running"; checked in the Browser pane with demo events (invented data): 3-agent tree, tier chip, cost/context badges, PR row, HTML in a prompt shown as text, drawer with RUN tree/tiers/decisions/BRIEF/RESULT, 440 px layout, live update without reload, reload after a board restart, light mode; screenshots docs/img/m3-work.jpg, docs/img/m3-drawer.jpg; 373 tests
2026-12-18 M3 done — no Opus review (D22). Open for a live session: `claude agents --json` output shape, Notification payloads inside subagents (agent_id?), subagent meta.json `toolUseId`, transcript title line shapes (custom-title/ai-title), Bash exit-code field name
![M3 Work tree](img/m3-work.jpg) ![M3 drawer](img/m3-drawer.jpg)
2026-12-18 T40 done — board/github/queries.mjs (SEARCH_QUERY, detailsQuery/linkedQuery ≤10 aliases, shared PrFields fragment incl. reviewThreads, names validated, queries only) and poll.mjs createPoller({config, home, now, gh, linkedUrls, onUpdate, sleep}) → start/stop/pollOnce/refresh (≤1 per 30 s)/current; result {status, me, fetchedAt, rateLimit, prs, error?}; prs.json 0600 atomic; backoff nextDelay 90/180/360/900 s; rate limit <50 waits for reset; statuses ok/logged_out/offline/rate_limited/no_gh/error/off; fake gh + 13 fixture PRs; one real read-only poll of the user's account: status ok, 4 PRs, query accepted by GitHub
2026-12-18 T41 done — board/github/summarize.mjs summarize/sectionFor/SECTIONS/isBot/ciOf/mergeStatusOf/parseTrailers (merge ladder with unresolved_threads before ready, reviewDecision wins, own review excluded from chips, author excluded from reviewers, trailers from the last paragraph only); coordinator fix: my own merged/closed (linked) PRs fold to review.folded instead of mine.waiting (+1 test); T40 fixtures sort into the expected sections
2026-12-18 T42 done — board/state/links.mjs linkPrs(prs, {work, journals, events, now}) → {byPr, bySession, byRun} with RULES trailer 10 … worktree 1 (run links spread to the run's sessions), linkedPrUrls (window of `days`), recentFleetSession (live or ≤15 min, agent type ending pr-reviewer/pr-fixer); checked by hand: branch and trailer links with a valid run id, prompt_url; T40 fixture run ids (r-20261217-aaaa, 20261217-bbbb) are not D17 ids and never link, fine for the poller tests; 451 tests
2026-12-18 T43 done — board/routes-prs.mjs (poller wired with linkedPrUrls, /api/prs payload {status, me, fetchedAt, rateLimit, error, prs+links/openChat/folder, sections+count, feed, chatApp}, refresh 429 throttle, feed read/clear, /api/chat-app, JSON-only POSTs, SSE prs ≤1/s), board/github/feed.mjs (silent first poll, review/request/rerequest/new_commits items, ≤100, feed.json 0600, osascript banners with text in argv only), board/public/prs.js + deeplinks.js (sections, chips, Review / Review all / Fix findings / Open chat deep links with agent-fleet: names); small edits in routes.mjs, state/index.mjs (journals()), app.js (one import line), index.html, style.css. Coordinator fixes: polling no longer turns off with FLEET_LIVE=off; `npm test` sets FLEET_GITHUB=off instead and gh-poll.test clears it (it only runs the fake gh); test/board-state.test.mjs SSE test updated because M4 replaced the M3 `prs` placeholder it asserted (now checks status off and a prs array). Checked in the Browser pane on the fake gh: 12 PRs in 11 sections, deep-link prompts, GitHub links noopener, refresh throttle, 440 px layout; one real read-only run against the user's account: status ok, 4 PRs. Screenshot docs/img/m4-prs.jpg; 466 tests
2026-12-18 M4 done — no Opus review (D22). Open for a live session: the desktop deep link `claude://code/new?prompt=…&folder=…` opening a chat, `Open chat` via `claude://claude.ai/epitaxy/<hostSessionId>`, folder detection for PR repos (null when no local session touched the repo)
![M4 PRs](img/m4-prs.jpg)
2026-12-18 M7 skipped — cost watch and handover dropped (D23, user); T70 moved to backlog TB7; board cost/context badges from M3 stay
2026-12-18 D23 widened (user: no context warnings at all) — removed the board's context badge and its bands, `contextBand` in lib/cost.mjs, the `costWatch` config block and the band CSS; the drawer keeps context tokens and per-turn cost as plain text; band tests dropped with the feature
2026-12-18 O2 settled (user) — SPEC §1 rewritten as a plain list of the specialists; iOSKonf details made generic in PLAN, POLICY and TASKS (M8 detail moved to the untracked docs/local/); .impeccable/ and docs/local/ gitignored; first push to 3latko/agent-fleet
2026-12-22 Prices — `lib/cost.mjs` now has the current list prices (it overstated Opus, Sonnet, Haiku and Fable), the lower cache-read share, the one-hour cache-write price, and Haiku's price for prompts over 100K tokens
2026-12-22 Effort (D26, user) — a default `effort` in all 7 agent files; the skills pick a level per call; the journal records `model` and `effort`. Not yet seen in a live session
2026-12-22 Plan rewritten for a smaller fleet (D24–D33, user): 3 helpers instead of 7 specialists, no tiers, a lean long-running orchestrator chat (D33), M6 skipped (backlog TB8), new milestone M9. No M9 code yet
2026-12-22 D34–D38 added (user), from comparing the plan with another orchestrator setup: a script gate before every PR, workers kept out of the main checkout, a results log (new task T95), turn limits with two tries, one helper at a time by default. Plan only, no code yet
2026-12-22 T90 done — lib/publish.mjs + `fleet run commit|pr|list`; 12 new tests, 479 pass; fake gh only, no real GitHub PR yet. Settled here: `run_started` now stores `goal` (for `list`); trailers `Agent: worker|main` and `Model` come from the journal's delegation event, no `Task`; subjects must be Conventional Commits while `commit.style` says so, besides `subjectPattern`; `commit` refuses folders and secret-looking files (.env, keys), carried over from git-operator; each check is journaled as kind `check`; the PR URL is a `step` `pr` event with `prUrl`, which the board does not read yet (it still links by branch and trailers) — for T94
2026-12-22 T91 done — guard-agents covers scout, reviewer, worker and the main chat in a run; delegate guard and route hook deleted; 533 tests pass, not tried in a live session. Settled here: a worker gets the PR-branch rules only in a linked worktree on an unprotected, non-run branch, anything else is strict; the main-chat rules look at the folder each command runs in (not at refspec names). Until T92 the old agent files are unguarded. For T93: a worker can't push a fleet PR's `agent/run-*` branch in pr-fix, so the main chat publishes with `fleet run pr`; README still describes the delegate guard. A comment in lib/shell-normalize.mjs still names guard-delegate
