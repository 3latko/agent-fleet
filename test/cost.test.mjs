import { test } from 'node:test';
import assert from 'node:assert/strict';
import { usageFromTranscript, costUsd, turnCostUsd, DEFAULT_PRICES } from '../lib/cost.mjs';

const asst = (id, model, u) => ({ type: 'assistant', message: { id, model, usage: u } });
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} !~ ${b}`);

test('usage: duplicate message ids are counted once, last usage wins', () => {
  const r = usageFromTranscript([
    JSON.stringify(asst('m1', 'claude-opus-4', { input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 100, cache_creation_input_tokens: 5 })),
    JSON.stringify(asst('m1', 'claude-opus-4', { input_tokens: 10, output_tokens: 7, cache_read_input_tokens: 100, cache_creation_input_tokens: 5 })),
    asst('m2', 'claude-opus-4', { input_tokens: 2, output_tokens: 3, cache_read_input_tokens: 200, cache_creation_input_tokens: 0 }),
  ]);
  assert.deepEqual(r.byModel['claude-opus-4'], { input: 12, output: 10, cacheRead: 300, cacheWrite: 5 });
  assert.deepEqual(r.total, { input: 12, output: 10, cacheRead: 300, cacheWrite: 5 });
  assert.equal(r.lastContextTokens, 2 + 200 + 0);
  assert.equal(r.lastModel, 'claude-opus-4');
});

test('usage: several models, non-assistant lines ignored', () => {
  const r = usageFromTranscript([
    { type: 'user', message: { content: 'hi' } },
    asst('a', 'claude-sonnet-4', { input_tokens: 1, output_tokens: 2 }),
    asst('b', 'claude-haiku-4', { input_tokens: 3, output_tokens: 4 }),
    asst('c', 'claude-sonnet-4', { input_tokens: 5, output_tokens: 6 }),
  ]);
  assert.deepEqual(Object.keys(r.byModel).sort(), ['claude-haiku-4', 'claude-sonnet-4']);
  assert.equal(r.byModel['claude-sonnet-4'].input, 6);
  assert.equal(r.total.output, 12);
  assert.equal(r.lastModel, 'claude-sonnet-4');
});

test('usage: missing cache fields count as zero; empty input', () => {
  const r = usageFromTranscript([asst('a', 'm', { input_tokens: 4, output_tokens: 1 })]);
  assert.deepEqual(r.byModel.m, { input: 4, output: 1, cacheRead: 0, cacheWrite: 0 });
  assert.equal(r.lastContextTokens, 4);
  const e = usageFromTranscript([]);
  assert.deepEqual(e.byModel, {});
  assert.equal(e.lastContextTokens, 0);
  assert.equal(e.lastModel, null);
});

test('usage: bad lines are skipped', () => {
  const r = usageFromTranscript(['not json', '', '{"type":', null, 'null', JSON.stringify(asst('a', 'm', { input_tokens: 1, output_tokens: 1 }))]);
  assert.equal(r.total.input, 1);
});

test('cost: default prices', () => {
  assert.deepEqual(DEFAULT_PRICES.opus, { input: 5, output: 25 });
  const u = { byModel: { 'claude-opus-4': { input: 1e6, output: 1e6, cacheRead: 1e6, cacheWrite: 1e6 } } };
  const r = costUsd(u);
  near(r.usd, 5 + 25 + 0.5 + 6.25);
  near(r.byModel['claude-opus-4'], r.usd);
  assert.deepEqual(r.unpriced, []);
  near(costUsd({ byModel: { 'claude-sonnet-5': { input: 1e6 } } }).usd, 3);
  near(costUsd({ byModel: { 'claude-haiku-5': { output: 1e6 } } }).usd, 5);
  near(costUsd({ byModel: { 'claude-fable-5': { input: 1e6 } } }).usd, 10);
});

test('cost: config override, full and partial', () => {
  const u = { byModel: { 'claude-opus-4': { input: 1e6, output: 1e6, cacheRead: 1e6, cacheWrite: 1e6 } } };
  const full = costUsd(u, { opus: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 } });
  near(full.usd, 10);
  const partial = costUsd(u, { opus: { output: 100 } });
  near(partial.usd, 5 + 100 + 0.5 + 6.25);
  const inputOnly = costUsd(u, { opus: { input: 10 } });
  near(inputOnly.usd, 10 + 25 + 1 + 12.5);
  const byId = costUsd(u, { 'claude-opus-4': { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, opus: { input: 99, output: 99 } });
  near(byId.usd, 0);
});

test('cost: unknown model goes to unpriced and costs 0', () => {
  const r = costUsd({ byModel: { 'gpt-x': { input: 1e6 }, 'claude-sonnet-4': { input: 1e6 } } });
  assert.deepEqual(r.unpriced, ['gpt-x']);
  near(r.usd, 3);
  assert.equal(r.byModel['gpt-x'], 0);
  const custom = costUsd({ byModel: { 'gpt-x': { input: 1e6 } } }, { 'gpt-x': { input: 2, output: 4 } });
  assert.deepEqual(custom.unpriced, []);
  near(custom.usd, 2);
});

test('cost: family matching for dated and [1m] ids', () => {
  for (const id of ['claude-opus-4-20250514', 'claude-opus-4-1[1m]', 'opus', 'claude-3-opus-latest']) {
    near(costUsd({ byModel: { [id]: { input: 1e6 } } }).usd, 5);
  }
  near(costUsd({ byModel: { 'claude-sonnet-4-5-20250929[1m]': { output: 1e6 } } }).usd, 15);
});

test('turnCostUsd: tokens times cache-read price', () => {
  near(turnCostUsd(1e6, 'claude-opus-4'), 0.5);
  near(turnCostUsd(200000, 'claude-sonnet-4[1m]'), 0.06);
  near(turnCostUsd(1e6, 'claude-opus-4', { opus: { cacheRead: 2 } }), 2);
  assert.equal(turnCostUsd(1e6, 'mystery'), 0);
});
