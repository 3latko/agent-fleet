import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { tempHome, ROOT } from './helpers.mjs';
import { startBoard } from '../board/server.mjs';

const PUB = join(ROOT, 'board', 'public');

async function withBoard(fn) {
  const prev = process.env.FLEET_LIVE;
  process.env.FLEET_LIVE = 'off';
  process.env.FLEET_GITHUB ??= 'off';
  const home = tempHome();
  const board = await startBoard({ port: 0, home: home.dir });
  try {
    await fn(board);
  } finally {
    await board.close();
    home.cleanup();
    if (prev === undefined) delete process.env.FLEET_LIVE;
    else process.env.FLEET_LIVE = prev;
  }
}

test('serves index.html with the CSP, app.js and style.css', async () => {
  await withBoard(async (board) => {
    const res = await fetch(board.url + '/');
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /text\/html/);
    const html = await res.text();
    assert.match(html, /<meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self'/);
    const js = await fetch(board.url + '/app.js');
    assert.equal(js.status, 200);
    assert.match(js.headers.get('content-type'), /javascript/);
    const css = await fetch(board.url + '/style.css');
    assert.equal(css.status, 200);
    assert.match(css.headers.get('content-type'), /text\/css/);
  });
});

test('path traversal is not served', async () => {
  await withBoard(async (board) => {
    for (const p of ['/../package.json', '/%2e%2e/package.json']) {
      const res = await fetch(board.url + p);
      assert.notEqual(res.status, 200, p);
    }
  });
});

test('app.js is valid syntax', () => {
  const r = spawnSync(process.execPath, ['--check', join(PUB, 'app.js')]);
  assert.equal(r.status, 0, String(r.stderr));
});

test('index.html has no inline script bodies and no style attributes', () => {
  const html = readFileSync(join(PUB, 'index.html'), 'utf8');
  for (const m of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    assert.equal(m[2].trim(), '', 'inline script body');
    assert.match(m[1], /\bsrc=/);
  }
  assert.doesNotMatch(html, /\sstyle\s*=/i);
  assert.doesNotMatch(html, /\son[a-z]+\s*=/i);
});

test('app.js never writes HTML strings into the DOM', () => {
  const js = readFileSync(join(PUB, 'app.js'), 'utf8');
  assert.doesNotMatch(js, /innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
  assert.doesNotMatch(js, /https?:\/\/(?!github\.com\/)/);
});
