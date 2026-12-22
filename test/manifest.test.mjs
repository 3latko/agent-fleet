import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT } from './helpers.mjs';

const readJson = (p) => JSON.parse(readFileSync(join(ROOT, p), 'utf8'));

function parseFrontmatter(text) {
  const lines = text.split('\n');
  if (lines[0].trim() !== '---') return null;
  const end = lines.indexOf('---', 1);
  if (end === -1) return null;
  const out = {};
  for (const line of lines.slice(1, end)) {
    const m = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (m) out[m[1]] = m[2].trim();
  }
  return out;
}

function listFiles() {
  const files = [];
  const agents = join(ROOT, 'agents');
  if (existsSync(agents)) {
    for (const f of readdirSync(agents)) if (f.endsWith('.md')) files.push({ kind: 'agent', path: join(agents, f) });
  }
  const skills = join(ROOT, 'skills');
  if (existsSync(skills)) {
    for (const d of readdirSync(skills)) {
      const p = join(skills, d, 'SKILL.md');
      if (existsSync(p) && statSync(p).isFile()) files.push({ kind: 'skill', path: p });
    }
  }
  const styles = join(ROOT, 'output-styles');
  if (existsSync(styles)) {
    for (const f of readdirSync(styles)) if (f.endsWith('.md')) files.push({ kind: 'style', path: join(styles, f) });
  }
  return files;
}

test('manifests parse and names match', () => {
  const plugin = readJson('.claude-plugin/plugin.json');
  const market = readJson('.claude-plugin/marketplace.json');
  assert.equal(plugin.name, 'agent-fleet');
  assert.equal(market.name, plugin.name);
  assert.equal(market.plugins[0].name, plugin.name);
});

test('agents, skills and output styles have name and description', () => {
  for (const { path } of listFiles()) {
    const fm = parseFrontmatter(readFileSync(path, 'utf8'));
    assert.ok(fm, `${path}: missing frontmatter`);
    assert.ok(fm.name, `${path}: missing name`);
    assert.ok(fm.description, `${path}: missing description`);
  }
});

test('agent model and effort are valid and agents avoid hooks, mcpServers, permissionMode', () => {
  for (const { kind, path } of listFiles()) {
    if (kind !== 'agent') continue;
    const fm = parseFrontmatter(readFileSync(path, 'utf8'));
    if (fm.model !== undefined) {
      assert.match(fm.model, /^(opus|sonnet|haiku|inherit)$/, `${path}: bad model`);
    }
    assert.match(fm.effort ?? '', /^(low|medium|high)$/, `${path}: needs a default effort`);
    for (const key of ['hooks', 'mcpServers', 'permissionMode']) {
      assert.equal(fm[key], undefined, `${path}: must not use ${key}`);
    }
  }
});

test('the agents are the three helpers of PLAN §4.9, each at most 3 KB', () => {
  const helpers = {
    scout: { model: 'haiku', effort: 'low', maxTurns: '25' },
    builder: { model: 'sonnet', effort: 'medium', maxTurns: '80' },
    reviewer: { model: 'sonnet', effort: 'medium', maxTurns: '50' },
  };
  const dir = join(ROOT, 'agents');
  assert.deepEqual(readdirSync(dir).sort(), Object.keys(helpers).map((n) => `${n}.md`).sort());
  for (const [name, expected] of Object.entries(helpers)) {
    const path = join(dir, `${name}.md`);
    const fm = parseFrontmatter(readFileSync(path, 'utf8'));
    assert.equal(fm.name, name, `${path}: bad name`);
    for (const [key, value] of Object.entries(expected)) assert.equal(fm[key], value, `${path}: bad ${key}`);
    assert.ok(statSync(path).size <= 3072, `${path}: over 3 KB`);
  }
});
