# Repo policy

A repository adjusts the fleet with one file: `.claude/agent-fleet.json`. The file is optional.
Without it, the defaults below apply. The user config (`~/.agent-fleet/config.json`) does not
change any of these settings.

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
  "parallel": { "maxAgents": 1 }
}
```

## Keys

| Key | Default | Meaning |
|---|---|---|
| `push` | `"auto"` | `auto`: `fleet run pr` pushes the run branch and opens the PR. `ask`: it refuses until you have asked for the push (see "Push mode"). |
| `baseBranch` | `null` | Branch that runs start from and PRs target. `null` means the remote's default branch. |
| `protectedBranches` | `["main", "master"]` | Branches the fleet never pushes to. A list here replaces the default. |
| `reviewers.default` | `[]` | GitHub logins to request on a PR the fleet opens or updates. The author is left out. |
| `reviewers.byAuthor` | `{}` | Login to a list of reviewers. When that login wrote the PR, these reviewers are requested instead of `reviewers.default`. |
| `commit.style` | `"conventional"` | `conventional`: `fleet run commit` requires a Conventional Commit subject, `type(scope): subject`. Any other value turns that check off. |
| `commit.subjectPattern` | `null` | An extra regular expression the subject must match, for example a task ID. `null` means none. |
| `checks` | `[]` | Commands that must exit 0. `fleet run commit` runs them before a commit, and `fleet run pr` before a push unless they already passed on that commit. Empty: the main chat or the builder works out the project's own test command, and `fleet run` says `no checks ran`. |
| `rules` | `["AGENTS.md", "CLAUDE.md"]` | Files that hold the repo's rules. Claude Code already loads `CLAUDE.md` and what it imports, so a helper reads only the ones it wasn't given. |
| `instructions` | `null` | Repo-relative path of a Markdown file with extra rules for the fleet, for the `builder` and the `reviewer`. |
| `hotFiles` | `[]` | No longer used. Still accepted, so an existing policy file keeps working. |
| `hardSignalPaths` | `[]` | Paths that count as a hard signal: a change there needs a plan, your yes, and a review by an `opus` `reviewer`. |
| `parallel.maxAgents` | `1` | Most `builder` or `reviewer` helpers running at once. A `scout` doesn't count. You can also ask for parallel work. |

## Push mode

Whatever the mode, the fleet never pushes to a protected branch, never pushes a tag, never
force pushes, never deletes a remote branch and never merges a PR. `fleet run pr` pushes only
`agent/run-<run-id>`; a `builder` fixing a PR's review comments pushes only that PR's own branch.

- `auto`: after the commit, and the review when one is needed, the main chat runs `fleet run pr`,
  which checks the work, pushes `agent/run-<run-id>` and opens the PR.
- `ask`: the run stops after the commit. To push, say `/agent-fleet:ship --pr`, or ask for a PR
  in words ("open a PR", "push it"). If you haven't, the main chat asks once: "Push and open
  the PR?". On a yes it records `fleet run approve-push <run-id>`. `fleet run pr` refuses to
  push while that record is missing.

## Example 1: no file (a personal repo)

Create nothing. The defaults apply: `push: auto`, protected `main` and `master`, no reviewers, no
checks, rules `AGENTS.md` and `CLAUDE.md`, one `builder` or `reviewer` at a time.

## Example 2: a team repo

A team repo where the fleet must not push without being asked, `main` and `release` are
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
