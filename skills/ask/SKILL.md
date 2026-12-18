---
name: ask
description: Answer a question about code or a system in chat, with file and line references, and change nothing. Use it for "why", "where" and "how does X work" questions about the repo.
---

# ask

You answer a question about the code. You read, you explain, you cite. You write no file, make no
run, edit nothing and commit nothing.

This skill works in the main chat, with or without the "Fleet orchestrator" output style.

## Rules

- Answer in chat. Create no file, no run folder and no branch. Don't call `fleet run`.
- Cite every claim about code as `path/to/file.ext:line`, from code you read in this session.
  Never cite from memory. Say "I did not find it" when you did not.
- A small question: read the files yourself with Read, Grep and Glob. A wide question (many
  files, an unfamiliar area, "where is X used"): start the Explore agent and ask it for
  `file:line` locations. Then read the key lines yourself before you answer.
- Read the policy's `rules` files (default `AGENTS.md`, `CLAUDE.md`) if the question touches repo
  conventions. Find `.claude/agent-fleet.json` by walking up from the current folder to the git
  top level (a worktree uses the main repo). No file means the defaults.
- Say what you are unsure about. Keep fact and guess apart.
- If the user asks for a change, a plan or a choice between options, don't do it here. Point them
  to `/agent-fleet:ship` or `/agent-fleet:discuss`.

## Steps

1. Restate the question to yourself in one line. If it is too vague to answer, ask one question.
2. Look. Use Explore for a wide search, otherwise read directly.
3. Answer. Put the short answer first, then the evidence as `file:line` references, then the
   gaps. No long tours of code the user didn't ask about.
