import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { statSync, readFileSync, writeFileSync, utimesSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tempHome, runCli, ROOT } from './helpers.mjs';
import { appendEvent, readJournal, journalPath, withLock } from '../lib/journal.mjs';

const RUN = '20260101-1200-demo';
let home;
beforeEach(() => {
  home = tempHome();
});
afterEach(() => home.cleanup());

test('appendEvent numbers events, links causedBy and keeps the core fields', () => {
  const a = appendEvent(RUN, 'step', { step: 'plan', status: 'done', seq: 99, kind: 'x' });
  const b = appendEvent(RUN, 'decision', { id: 'D1' }, { causedBy: a.seq });
  assert.equal(a.seq, 1);
  assert.equal(b.seq, 2);
  const events = readJournal(RUN);
  assert.equal(events.length, 2);
  assert.equal(events[0].kind, 'step');
  assert.equal(events[0].v, 1);
  assert.equal(events[0].runId, RUN);
  assert.equal(events[0].causedBy, null);
  assert.equal(events[1].causedBy, 1);
  assert.equal(statSync(journalPath(RUN)).mode & 0o777, 0o600);
});

test('readJournal returns [] for an unknown run', () => {
  assert.deepEqual(readJournal('20260101-1200-none'), []);
});

test('20 concurrent appends from child processes give seq 1..20 with no gaps', async () => {
  const script = `
    import { appendEvent } from ${JSON.stringify(join(ROOT, 'lib', 'journal.mjs'))};
    appendEvent(${JSON.stringify(RUN)}, 'step', { step: 's' + process.argv[1], status: 'done' });
  `;
  const runs = Array.from(
    { length: 20 },
    (_, i) =>
      new Promise((resolve, reject) => {
        const c = spawn(process.execPath, ['--input-type=module', '-e', script, String(i)], {
          env: { ...process.env, FLEET_HOME: home.dir },
          stdio: ['ignore', 'ignore', 'pipe'],
        });
        let err = '';
        c.stderr.on('data', (d) => (err += d));
        c.on('close', (code) => (code === 0 ? resolve() : reject(new Error(err))));
      }),
  );
  await Promise.all(runs);
  const seqs = readJournal(RUN).map((e) => e.seq);
  assert.deepEqual(seqs, Array.from({ length: 20 }, (_, i) => i + 1));
});

test('a stale lock older than 10 s is broken', async () => {
  const { utimesSync, writeFileSync } = await import('node:fs');
  appendEvent(RUN, 'step', { step: 'a', status: 'done' });
  const lock = join(home.dir, 'runs', RUN, 'journal.lock');
  writeFileSync(lock, '');
  const old = new Date(Date.now() - 60000);
  utimesSync(lock, old, old);
  assert.equal(appendEvent(RUN, 'step', { step: 'b', status: 'done' }).seq, 2);
});

test('secrets are scrubbed before they are written', () => {
  appendEvent(RUN, 'decision', { text: 'use token=abc12345secret and ghp_abcdefghij1234567890', nested: { k: 'password: hunter2' } });
  const raw = readFileSync(journalPath(RUN), 'utf8');
  assert.ok(!raw.includes('abc12345secret'));
  assert.ok(!raw.includes('ghp_abcdefghij'));
  assert.ok(!raw.includes('hunter2'));
  assert.ok(raw.includes('[REDACTED]'));
});

test('text over 2,000 chars goes to a 0600 file and the event keeps the path', () => {
  const big = 'x'.repeat(2001);
  const e = appendEvent(RUN, 'delegation', { agent: 'implementor', brief: big, result: big, small: 'y'.repeat(2000) });
  assert.equal(e.brief, undefined);
  assert.equal(e.result, undefined);
  assert.equal(e.small.length, 2000);
  assert.ok(e.briefFile.includes(join(RUN, 'briefs')));
  assert.ok(e.resultFile.includes(join(RUN, 'results')));
  for (const f of [e.briefFile, e.resultFile]) {
    assert.equal(statSync(f).mode & 0o777, 0o600);
    assert.equal(readFileSync(f, 'utf8'), big);
  }
});

test('large text is scrubbed in the file too', () => {
  const e = appendEvent(RUN, 'delegation', { brief: 'token=topsecretvalue ' + 'x'.repeat(2500) });
  assert.ok(!readFileSync(e.briefFile, 'utf8').includes('topsecretvalue'));
});

const env = () => ({ FLEET_HOME: home.dir });

test('cli: start, step, needs-input, decision, end write the expected events', async () => {
  let r = await runCli(['journal', 'start', RUN, '--workflow', 'ship', '--tier', '1', '--issue', 'o/r#4'], env());
  assert.equal(r.code, 0, r.stderr);
  r = await runCli(['journal', 'step', RUN, 'plan', 'running', '--note', 'go'], env());
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, 'step #2\n');
  r = await runCli(['journal', 'needs-input', RUN, 'which db?', '--agent', 'planner'], env());
  assert.equal(r.code, 0);
  r = await runCli(['journal', 'decision', RUN, 'D1', 'use sqlite', '--caused-by', '3'], env());
  assert.equal(r.code, 0);
  r = await runCli(['journal', 'end', RUN, '--outcome', 'merged', '--pr', 'https://github.com/o/r/pull/1'], env());
  assert.equal(r.code, 0, r.stderr);
  const ev = readJournal(RUN);
  assert.deepEqual(ev.map((e) => e.kind), ['run_started', 'step', 'needs_input', 'decision', 'run_ended']);
  assert.equal(ev[0].tier, 1);
  assert.equal(ev[1].workflow, 'ship');
  assert.equal(ev[1].status, 'running');
  assert.equal(ev[3].causedBy, 3);
  assert.equal(ev[4].prUrl, 'https://github.com/o/r/pull/1');
});

test('cli: tier refuses a tier at or below the current one', async () => {
  await runCli(['journal', 'start', RUN, '--workflow', 'ship', '--tier', '1'], env());
  for (const t of ['1', '0']) {
    const r = await runCli(['journal', 'tier', RUN, t, '--note', 'x'], env());
    assert.equal(r.code, 1);
    assert.match(r.stderr, /not above the current tier 1/);
  }
  let r = await runCli(['journal', 'tier', RUN, '2', '--note', 'harder'], env());
  assert.equal(r.code, 0, r.stderr);
  r = await runCli(['journal', 'tier', RUN, '2'], env());
  assert.equal(r.code, 1);
  assert.equal(readJournal(RUN).filter((e) => e.kind === 'tier').length, 1);
});

test('cli: bad input exits 1; --help exits 0', async () => {
  let r = await runCli(['journal', 'step', 'nonsense', 'a', 'done'], env());
  assert.equal(r.code, 1);
  r = await runCli(['journal', 'step', RUN, 'a', 'done'], env());
  assert.equal(r.code, 1);
  assert.match(r.stderr, /no such run/);
  await runCli(['journal', 'start', RUN, '--workflow', 'ship'], env());
  r = await runCli(['journal', 'step', RUN, 'a', 'bogus'], env());
  assert.equal(r.code, 1);
  r = await runCli(['journal', '--help'], env());
  assert.equal(r.code, 0);
  assert.match(r.stdout, /usage: fleet journal/);
});

test('appendEvent rejects an invalid run id and writes nothing', () => {
  for (const bad of ['../../escaped', 'r-test', '', undefined]) {
    assert.throws(() => appendEvent(bad, 'step', { step: 'a' }), /invalid run id/);
  }
  assert.equal(existsSync(join(home.dir, 'runs')), false);
});

test('a stale lock (11 s old) is broken and seq stays gap-free', () => {
  appendEvent(RUN, 'step', { step: 'a', status: 'done' });
  const lock = join(home.dir, 'runs', RUN, 'journal.lock');
  writeFileSync(lock, 'dead-holder');
  const old = new Date(Date.now() - 11000);
  utimesSync(lock, old, old);
  appendEvent(RUN, 'step', { step: 'b', status: 'done' });
  appendEvent(RUN, 'step', { step: 'c', status: 'done' });
  assert.deepEqual(readJournal(RUN).map((e) => e.seq), [1, 2, 3]);
  assert.equal(existsSync(lock), false);
  assert.deepEqual(readdirSync(join(home.dir, 'runs', RUN)).filter((f) => f.includes('.break-')), []);
});

test('release does not remove a lock another holder now owns', () => {
  appendEvent(RUN, 'step', { step: 'a', status: 'done' });
  const dir = join(home.dir, 'runs', RUN);
  const lock = join(dir, 'journal.lock');
  withLock(dir, () => {
    writeFileSync(lock, 'someone-elses-token'); // our lock was broken and re-taken
  });
  assert.equal(readFileSync(lock, 'utf8'), 'someone-elses-token');
});
