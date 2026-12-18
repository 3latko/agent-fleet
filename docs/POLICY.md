# Repo policy

A repository adjusts the fleet with one file: `.claude/agent-fleet.json`. The file is optional.
Without it, the defaults below apply. Repo policy wins over the user config
(`~/.agent-fleet/config.json`) for push mode, reviewers, protected branches, commit style and
checks.

## How the file is found

1. Start at the current folder and walk up to the git top level. The first
   `.claude/agent-fleet.json` found is used.
2. In a linked worktree, the main repo's file is used (`git rev-parse --git-common-dir`). The
   policy is the same for every worktree of a repo.
3. Outside a git repo, only the current folder and its parents are checked.
4. No file: the defaults apply.

## Validation

- The file must be one JSON object.
- Missing keys take their default. Nested objects merge key by key. Arrays replace the default
  whole.
- An unknown top-level key is an error, for example `"pushMode"`.
- An unknown key inside `reviewers`, `commit` or `parallel` is an error, for example
  `"reviewers.owners"`.
- `reviewers`, `commit` and `parallel` must be objects.
- `push` must be `"auto"` or `"ask"`.
- Invalid JSON is an error that names the file.

The error message names the file and the key. Fix the file; the fleet does not guess.

## Defaults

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

## Keys

| Key | Default | Meaning |
|---|---|---|
| `push` | `"auto"` | `auto`: the git-operator pushes the run branch and opens the PR. `ask`: the run stops after the commit and pushes only once you ask (see "Push mode"). |
| `baseBranch` | `null` | Branch that runs start from and PRs target. `null` means the remote's default branch. |
| `protectedBranches` | `["main", "master"]` | Branches no agent ever pushes to. |
| `reviewers.default` | `[]` | GitHub logins to request on a PR the fleet opens. |
| `reviewers.byAuthor` | `{}` | Login to a list of reviewers. When that login wrote the PR, these reviewers are requested instead of `reviewers.default`. |
| `commit.style` | `"conventional"` | Commit subject style: Conventional Commits, `type(scope): subject`. |
| `commit.subjectPattern` | `null` | An optional extra rule for the subject, for example a task ID. `null` means none. |
| `checks` | `[]` | Commands that must exit 0 before a commit. Empty: the implementor works out the project's own test command. |
| `rules` | `["AGENTS.md", "CLAUDE.md"]` | Files every agent reads first, if they exist. |
| `instructions` | `null` | Repo-relative path of a Markdown file with extra rules for the fleet. Every agent reads it after `rules`. |
| `hotFiles` | `[]` | Files that many tasks would touch, such as a lockfile or a route table. Only the last task of a run (`Integrate and verify`) may change them. |
| `hardSignalPaths` | `[]` | Paths that count as a hard signal: a change there forces tier T2 or higher and gets an `opus` reviewer. |
| `parallel.maxAgents` | `3` | Most agents started in one batch. |

## Push mode

Whatever the mode, only `agent/run-*` branches leave the machine. Never a protected branch, a tag,
a force push or a branch delete. The fleet never merges a PR.

- `auto`: after the commit, the git-operator pushes `agent/run-<run-id>` and opens the PR.
- `ask`: the run stops after the commit. To push, say `/agent-fleet:ship --pr`, or ask for a PR
  in words ("open a PR", "push it"). If you haven't, the orchestrator asks once: "Push and open
  the PR?". On a yes it records `fleet run approve-push <run-id>`. The git-operator guard refuses
  the push while that record is missing.

## Example 1: no file (a personal repo)

Create nothing. The defaults apply: `push: auto`, protected `main` and `master`, no reviewers, no
checks, rules `AGENTS.md` and `CLAUDE.md`, up to 3 agents per batch.

## Example 2: a team repo

A team repo where agents must not push without being asked, `main` and `release` are
protected, and two people review each other's PRs.

```json
{
  "push": "ask",
  "protectedBranches": ["main", "release"],
  "reviewers": {
    "default": ["alice-example"],
    "byAuthor": { "alice-example": ["bob-example"] }
  },
  "checks": ["npm run lint", "npm run typecheck", "npm test"],
  "instructions": ".claude/agent-fleet.md"
}
```

`.claude/agent-fleet.md` holds the extra rules for the fleet in prose. The keys left out
(`baseBranch`, `commit`, `rules`, `hotFiles`, `hardSignalPaths`, `parallel`) keep their defaults.
