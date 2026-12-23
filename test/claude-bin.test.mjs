import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, chmodSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { findClaude } from '../lib/claude-bin.mjs';
import { startLiveOverlay } from '../board/state/index.mjs';

function program(file, body = '#!/bin/sh\n') {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, body);
  chmodSync(file, 0o755);
  return file;
}

function withDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'fleet-claude-'));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const APP = ['Library', 'Application Support', 'Claude'];
const BIN = ['claude.app', 'Contents', 'MacOS', 'claude'];

test('findClaude takes FLEET_CLAUDE, then the session path, then PATH, then the usual folders', () => {
  withDir((dir) => {
    const home = join(dir, 'home');
    const opts = (env) => ({ env, home, platform: 'linux', systemDirs: [join(dir, 'system')] });
    assert.equal(findClaude(opts({})), null);

    const system = program(join(dir, 'system', 'claude'));
    assert.equal(findClaude(opts({})), system);
    const local = program(join(home, '.local', 'bin', 'claude'));
    assert.equal(findClaude(opts({})), local);
    const onPath = program(join(dir, 'path', 'claude'));
    assert.equal(findClaude(opts({ PATH: join(dir, 'path') })), onPath);
    const session = program(join(dir, 'session', 'claude'));
    assert.equal(findClaude(opts({ PATH: join(dir, 'path'), CLAUDE_CODE_EXECPATH: session })), session);
    assert.equal(findClaude(opts({ PATH: join(dir, 'path'), CLAUDE_CODE_EXECPATH: join(dir, 'gone') })), onPath, 'a stale session path is skipped');
    assert.equal(findClaude(opts({ FLEET_CLAUDE: '/no/such/claude', CLAUDE_CODE_EXECPATH: session })), '/no/such/claude');
  });
});

test('findClaude finds the desktop app copy: newest verified version, then the fixed slots', () => {
  withDir((home) => {
    const opts = { env: {}, home, platform: 'darwin', systemDirs: [] };
    const older = program(join(home, ...APP, 'claude-code-fixed', 'a', ...BIN));
    const newer = program(join(home, ...APP, 'claude-code-fixed', 'b', ...BIN));
    utimesSync(older, new Date(1000), new Date(1000));
    assert.equal(findClaude(opts), newer);

    const version = (v, verified) => {
      const build = join(home, ...APP, 'claude-code', v, 'build');
      const bin = program(join(build, ...BIN));
      if (verified) writeFileSync(join(build, '.verified'), '');
      return bin;
    };
    version('2.1.9', true);
    const best = version('2.1.10', true);
    version('2.1.11', false);
    assert.equal(findClaude(opts), best);
    assert.equal(findClaude({ ...opts, platform: 'linux' }), null);
  });
});

test('the live overlay runs the claude that findClaude finds', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fleet-claude-'));
  const before = process.env.FLEET_CLAUDE;
  process.env.FLEET_CLAUDE = program(join(dir, 'claude'), `#!/bin/sh\necho '[{"sessionId":"s1","status":"idle"}]'\n`);
  let stop = () => {};
  try {
    const live = await new Promise((resolve) => {
      stop = startLiveOverlay({ now: () => 5, setLive: resolve });
    });
    assert.deepEqual(live, { takenAt: 5, items: [{ sessionId: 's1', name: null, status: 'idle' }] });
  } finally {
    stop();
    if (before === undefined) delete process.env.FLEET_CLAUDE;
    else process.env.FLEET_CLAUDE = before;
    rmSync(dir, { recursive: true, force: true });
  }
});
