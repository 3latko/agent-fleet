import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { writeFileSync, symlinkSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { tempHome, runCli, ROOT } from './helpers.mjs';

let home;
beforeEach(() => {
  home = tempHome();
});
afterEach(() => home.cleanup());

const cfg = (obj) => writeFileSync(join(home.dir, 'config.json'), JSON.stringify(obj));
const missingGh = { github: { ghPath: '/nonexistent/gh' } };
const env = () => ({ FLEET_HOME: home.dir, FLEET_URL: '' });

test('unknown subcommand exits 127', async () => {
  const r = await runCli(['nope'], env());
  assert.equal(r.code, 127);
  assert.match(r.stderr, /fleet: 'nope' is not available yet/);
});

test('missing subcommand exits 127; path-like names are refused', async () => {
  assert.equal((await runCli([], env())).code, 127);
  assert.equal((await runCli(['../test/helpers'], env())).code, 127);
});

test('--help lists doctor', async () => {
  const r = await runCli(['--help'], env());
  assert.equal(r.code, 0);
  assert.match(r.stdout, /doctor/);
});

test('doctor: missing gh fails, one line per check', async () => {
  cfg(missingGh);
  const r = await runCli(['doctor'], env());
  assert.equal(r.code, 1);
  assert.match(r.stdout, /^fail {2}gh:/m);
  assert.match(r.stdout, /^ok {4}node:/m);
  assert.match(r.stdout, /^warn {2}FLEET_URL:/m);
  assert.equal(r.stdout.trim().split('\n').length, 6);
});

test('doctor: a fake logged-in gh passes, exit 0', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fleet-gh-'));
  const gh = join(dir, 'gh');
  writeFileSync(gh, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  cfg({ github: { ghPath: gh } });
  const r = await runCli(['doctor'], env());
  rmSync(dir, { recursive: true, force: true });
  assert.equal(r.code, 0);
  assert.match(r.stdout, /^ok {4}gh:/m);
});

test('doctor: invalid config.json fails and names the file', async () => {
  writeFileSync(join(home.dir, 'config.json'), '{nope');
  const r = await runCli(['doctor'], env());
  assert.equal(r.code, 1);
  assert.match(r.stdout, /^fail {2}config:.*config\.json/m);
});

test('doctor: board check against a live and a dead URL', async () => {
  cfg(missingGh);
  const srv = createServer((req, res) => res.end('{}'));
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${srv.address().port}`;
  let r = await runCli(['doctor'], { ...env(), FLEET_URL: url });
  assert.match(r.stdout, /^ok {4}board:.*answers/m);
  assert.match(r.stdout, /^ok {4}FLEET_URL:/m);
  await new Promise((res) => srv.close(res));
  r = await runCli(['doctor'], { ...env(), FLEET_URL: url });
  assert.match(r.stdout, /^fail {2}board:/m);
});

test('works through a symlink from another cwd', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fleet-link-'));
  const link = join(dir, 'fleet');
  symlinkSync(join(ROOT, 'bin', 'fleet'), link);
  const { spawnSync } = await import('node:child_process');
  const r = spawnSync(process.execPath, [link, 'nope'], { cwd: dir, encoding: 'utf8' });
  rmSync(dir, { recursive: true, force: true });
  assert.equal(r.status, 127);
  assert.match(r.stderr, /not available yet/);
});
