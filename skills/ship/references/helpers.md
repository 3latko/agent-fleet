# Helpers

## The three

Set `model` and `effort` on every Agent call, with the plugin-scoped name.

| Helper | Model | Default effort | `low` when | `high` when |
|---|---|---|---|---|
| `agent-fleet:scout` | `haiku` | `low` | Always | Never; `medium` when it must explain how code works |
| `agent-fleet:builder` | `sonnet` | `medium` | The edit is mechanical and its acceptance commands settle it | Tricky logic (concurrency, migrations), a hard signal, or a `medium` try failed |
| `agent-fleet:reviewer` | `sonnet`, or `opus` (below) | `medium` | Docs only, or a small mechanical change | It touches a hard signal |

Reviewer model: `opus` when the change is large (about 300 changed lines or more), adds a lot of new logic, or touches a hard signal. Otherwise `sonnet`.

A level the user names always wins. `xhigh` and `max` only when the user asks. Never change this chat's own effort.

## Brief

The fields go first, one per line, then a blank line and the goal in plain words. Leave out a field that doesn't apply. Say what to do, with exact names and commands.

```
run id: <run-id>                      (leave out with no run)
run dir: ~/.agent-fleet/runs/<run-id>
repo: <main checkout>                 (scout only)
worktree: <absolute path>             (builder, reviewer)
branch: <branch>                      (builder)
files: <path>, <path>                 (builder: the only files it may change)
acceptance: <command> ; <command>     (builder: these decide whether it is done)
synced: stale base, user agreed       (builder: only after the user accepted --allow-stale and you ran sync with it)
decisions: D1 <text> | D2 <text>
policy: <path inside the worktree, or "defaults">   (reviewer only)
```

- A builder or reviewer brief never names the main checkout, or a policy path outside the worktree.
- `acceptance` is the policy's `checks`, or else the project's test command. If the policy file isn't committed, the worktree doesn't have it: put its `instructions` in the brief.
- `files`: leave it out when the builder plans the task itself. The run's first builder brief decides: without a `files` line, `fleet run pr` refuses no file and prints the changed ones, whatever later briefs say. With one, it allows only the files listed across the run's builder briefs, so a later brief lists its extra files.

A helper returns `status: done | plan-ready | escalate | blocked | failed` and at most 20 lines. Resume the same helper with SendMessage.

## How many

One builder or reviewer at a time, unless the user asks for parallel work or the policy file sets `parallel.maxAgents` higher. A scout doesn't count.

## Tries

A try fails when a helper returns `failed`, hits its turn limit, or its checks still fail. The second try changes something: a corrected brief, or one effort level up (never above `high` unasked). After the second failure, stop and tell the user what was tried. Resuming after `plan-ready` or review findings is not a new try.

## Hard signals

- Money: prices, payments, refunds, invoices, totals.
- Auth: login, sessions, passwords, sign-in providers.
- Permissions: roles, access rules, security rules, who may see or change what.
- Tokens and secrets: API keys, certificates, credentials, anything read from a secret store.
- PII: names, emails, phone numbers, addresses, anything that identifies a person.
- Logging or analytics: what is logged, what is sent to an analytics service.
- Data or schema: database schema, migrations, stored data shapes, data deletion.
- API contracts: public endpoints, callables, response shapes other code or clients depend on.
- CI and deploy workflows.
- A repository the user does not own (a fork, a customer's repo, open source they don't maintain).
- Any path listed in the policy's `hardSignalPaths`.
