#!/usr/bin/env node
// SubagentStop hook (PLAN D36, §4.10): appends the helper's line to the results log. Prints
// nothing and fails open on any error (D14).
import { readFileSync } from 'node:fs';
import { isMain } from './entry.mjs';
import { recordStop } from '../../lib/results.mjs';

async function main() {
  await recordStop(JSON.parse(readFileSync(0, 'utf8')));
}

if (isMain(import.meta.url)) {
  main().catch(() => {
    // fail open (D14)
  });
}
