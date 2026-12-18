#!/usr/bin/env node
// Fake `gh` for ci-wait tests. Only `pr checks` is understood.
//   FAKE_GH_CHECKS      JSON array of {name, bucket, link} returned by `--json`
//   FAKE_GH_EMPTY_POLLS number of `--json` calls that report no checks first
//   FAKE_GH_STATE       counter file (needed with FAKE_GH_EMPTY_POLLS)
//   FAKE_GH_WATCH_HANG  `--watch` never exits (until killed)
//   FAKE_GH_PID_FILE    `--watch` writes its pid here
//   FAKE_GH_LOG         file that every call's argv is appended to
import { appendFileSync, readFileSync, writeFileSync, existsSync } from 'node:fs';

const args = process.argv.slice(2);
if (process.env.FAKE_GH_LOG) appendFileSync(process.env.FAKE_GH_LOG, JSON.stringify(args) + '\n');

if (args[0] !== 'pr' || args[1] !== 'checks') {
  process.stderr.write('fake-gh: unsupported command\n');
  process.exit(1);
}
const checks = JSON.parse(process.env.FAKE_GH_CHECKS || '[]');

if (args.includes('--watch')) {
  if (process.env.FAKE_GH_PID_FILE) writeFileSync(process.env.FAKE_GH_PID_FILE, String(process.pid));
  if (process.env.FAKE_GH_WATCH_HANG) setInterval(() => {}, 1000);
  else {
    process.stdout.write('watching\n');
    process.exit(0);
  }
} else {
  let empty = Number(process.env.FAKE_GH_EMPTY_POLLS || 0);
  if (empty > 0 && process.env.FAKE_GH_STATE) {
    const f = process.env.FAKE_GH_STATE;
    const n = existsSync(f) ? Number(readFileSync(f, 'utf8')) : 0;
    writeFileSync(f, String(n + 1));
    empty = n < empty ? 1 : 0;
  }
  if (empty || checks.length === 0) {
    process.stderr.write("no checks reported on the 'x' branch\n");
    process.exit(1);
  }
  process.stdout.write(JSON.stringify(checks));
  process.exit(checks.some((c) => c.bucket !== 'pass') ? 1 : 0);
}
