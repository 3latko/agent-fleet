# Tiers, hard signals and escalation (for the `ship` skill)

Tiers only go up. A run never goes from T2 to T1.

## Tier table

| Tier | Use when | What runs |
|---|---|---|
| T0 | One line or one small edit, nothing to decide, at most 3 files, no hard signal | `agent-fleet:implementor` only. No planner, no gate. Then commit. |
| T1 | The what is clear, the how is not | Planner on `sonnet` (short plan) → approval gate → implementor → commit. |
| T2 | The what is unclear, or any hard signal | Interview (at most 5 questions) → planner on `opus` (full plan) → approval gate → task-splitter → implementors by wave → commit → `pr-review` on the PR. |
| T3 | Several PRs or several days of work | T2, plus `## Phases` in the plan. One run and one PR per phase, with a `handover.md` in the run folder between phases. |

How to choose:

1. Any hard signal below → at least T2.
2. Several PRs, several days, or work that must ship in separate steps → T3.
3. The goal is unclear, or two reasonable people would build it differently → T2.
4. The goal is clear but the approach needs reading the code first → T1.
5. A typo, a rename, a one-line fix, a copy change → T0.

When unsure between two tiers, take the higher one. The user can force a tier with `--tier <n>` (a number from 0 to 3).

## Effort

Pick `effort` for each Agent call by its own task, not by the run's tier. A level the user names
always wins. When unsure, use the default: higher effort costs more.

| Agent | Default | `low` when | `high` when |
|---|---|---|---|
| `agent-fleet:planner` | `medium` | The T1 plan covers one or two files | T3, or a hard signal |
| `agent-fleet:task-splitter` | `medium` | The plan already lists the tasks | Never |
| `agent-fleet:implementor` | `medium` | The edit is mechanical and its acceptance commands settle it (most of T0) | Its files touch a hard signal, the logic is tricky (concurrency, migrations), or a `medium` try failed |
| `agent-fleet:git-operator` | `low` | Always | Never |

Use `xhigh` or `max` only when the user asks for it.

## Hard signals (force T2 or higher)

- Money: prices, payments, refunds, invoices, totals.
- Auth: login, sessions, passwords, sign-in providers.
- Permissions: roles, access rules, security rules, who may see or change what.
- Tokens and secrets: API keys, certificates, credentials, anything read from a secret store.
- PII: names, emails, phone numbers, addresses, anything that identifies a person.
- Logging or analytics: what is logged, what is sent to an analytics service.
- Data or schema: database schema, migrations, stored data shapes, data deletion.
- API contracts: public endpoints, callables, response shapes other code or clients depend on.
- A repository the user does not own (a fork, a customer's repo, open source they don't maintain).
- Any path listed in the policy's `hardSignalPaths`.

## Escalation

An implementor returns `status: escalate` with `reason: decision | hard-signal | scope`. Its own
rules say when:

| Tier | The implementor escalates when |
|---|---|
| T0 | The change needs a decision, or touches a hard signal, or needs more than 3 files. |
| T1 | The change needs a decision the plan doesn't make, or a file outside `files`. |
| T2, T3 | The change needs a decision the plan doesn't make, a hard signal the plan doesn't cover, or a file outside `files`. |

What you do:

1. Don't commit anything. Keep the run id, the worktree and the partial diff as they are. Never
   `git reset` or delete the worktree.
2. Pick the new tier, higher than the current one:
   - from T0: `decision` → T1; `hard-signal` → T2; more than 3 files → T1 (T2 if it is many more).
   - from T1: `decision` or `scope` → T2 when it needs an interview or a split, otherwise stay
     at T1 and send the planner the question; `hard-signal` → T2.
   - from T2: `decision`, `hard-signal` or `scope` → stay at T2, send the planner the question and
     update the plan; go to T3 only when the work now needs several PRs.
3. Record it: `fleet journal tier <run-id> <n> --note "<reason>"` (`<n>` is 0 to 3). If it refuses (exit 1)
   because the tier is not higher, keep the current tier and carry on.
4. Start a fresh `agent-fleet:planner` (same run, same worktree). In the free text give: the
   escalation (`reason` and the question or file), the files in the partial diff, and ask: keep or
   discard the partial work, and update `plan.md` with the new decision (the next free `D<n>`).
   If it says discard, tell the user, then `git -C <worktree> restore .` only after the user agrees.
5. The approval gate applies again for any changed plan. After the user says yes, continue at the
   new tier's steps (T2 and up: task-splitter next, then implementors by wave).

A `decision` the user must make (not the planner) goes to the user as a question first, with the
options the implementor listed.
