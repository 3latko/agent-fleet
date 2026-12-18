#!/usr/bin/env node
// UserPromptSubmit / Stop hook: a prompt whose first non-empty line starts with "# direct" lets the main chat edit
// code itself for that turn (PLAN §4.8). Writes $FLEET_HOME/direct/<session_id>; Stop removes it.
// Prints nothing; fails open (D14).
import { readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { isMain } from './entry.mjs';
import { fleetHome, ensureDir } from '../../lib/paths.mjs';

export function directFlag(sessionId) {
  if (typeof sessionId !== 'string' || !/^[A-Za-z0-9_-]+$/.test(sessionId)) return null;
  return join(fleetHome(), 'direct', sessionId);
}

// Only the first non-empty line counts, so a pasted "# directions" heading can't set the flag.
export function isDirectPrompt(prompt) {
  if (typeof prompt !== 'string') return false;
  const first = prompt.split(/\r?\n/).find((l) => l.trim() !== '');
  return first !== undefined && /^\s*#\s*direct\b/.test(first);
}

function main() {
  let input;
  try {
    input = JSON.parse(readFileSync(0, 'utf8'));
  } catch {
    return;
  }
  const flag = directFlag(input?.session_id);
  if (!flag) return;
  if (input.hook_event_name === 'UserPromptSubmit') {
    if (isDirectPrompt(input.prompt)) {
      ensureDir(join(fleetHome(), 'direct'));
      writeFileSync(flag, '');
    }
  } else if (input.hook_event_name === 'Stop') {
    rmSync(flag, { force: true });
  }
}

if (isMain(import.meta.url)) {
  try {
    main();
  } catch {
    // fail open (D14)
  }
}
