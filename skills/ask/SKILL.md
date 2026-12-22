---
name: ask
description: Answer a question about code or a system in chat, with file and line references, and change nothing. Use it for "why", "where" and "how does X work" questions about the repo.
---

# ask

Answer a question about the code. Change nothing: no files, no run, no branch, no commit.

## Look

- Read the files yourself.
- For a wide search (many files, an unfamiliar area, "where is X used"), start `agent-fleet:scout` (`model: haiku`, `effort: low`; `medium` when it must explain how code works). Brief: a `repo:` line with the main checkout, then the question. Then read the key lines yourself.
- With the "Fleet orchestrator" output style on, leave the reading to the scout.
- Read the repo's rules files (the policy's `rules`, default `AGENTS.md` and `CLAUDE.md`) if the question touches conventions.

If the question is too vague to answer, ask one question back.

## Answer

The short answer first. Then the evidence as `path/to/file.ext:line`, only from lines you or the scout read in this session. Then what you are unsure of. Say "I did not find it" when you did not.

If the user wants a change or a choice between options, point them to `/agent-fleet:ship` or `/agent-fleet:discuss`.
