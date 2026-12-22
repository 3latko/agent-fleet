// `fleet results` (PLAN §4.6, D36): a summary of the results log, per helper, model and effort.
import { readFileSync } from 'node:fs';
import { resultsPath } from '../results.mjs';

export const summary = 'how the helpers did: count, first-try passes, median cost and minutes';

const USAGE = 'usage: fleet results [--days 30]';
const DAY_MS = 86_400_000;

// The last line per agent id: a resumed helper writes its totals again. Broken lines are skipped.
export function latestLines(text) {
  const latest = new Map();
  let anon = 0;
  for (const raw of text.split('\n')) {
    let line;
    try {
      line = JSON.parse(raw);
    } catch {
      continue;
    }
    if (!line || typeof line !== 'object' || typeof line.agent !== 'string') continue;
    latest.set(line.agentId ?? `anon:${anon++}`, line);
  }
  return [...latest.values()];
}

function median(values) {
  const v = values.filter((x) => typeof x === 'number' && Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return null;
  const mid = Math.floor(v.length / 2);
  return v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2;
}

export function table(lines) {
  const groups = new Map();
  for (const l of lines) {
    const key = [l.agent, l.model ?? '-', l.effort ?? '-'].map(String);
    const id = JSON.stringify(key);
    if (!groups.has(id)) groups.set(id, { key, lines: [] });
    groups.get(id).lines.push(l);
  }
  const rows = [['helper', 'model', 'effort', 'count', 'first try', 'cost', 'minutes']];
  for (const id of [...groups.keys()].sort()) {
    const { key, lines: group } = groups.get(id);
    const known = group.filter((l) => typeof l.passedFirstTime === 'boolean');
    const passed = known.filter((l) => l.passedFirstTime).length;
    const cost = median(group.map((l) => l.costUsd));
    const minutes = median(group.map((l) => l.minutes));
    rows.push([
      ...key,
      String(group.length),
      known.length ? `${Math.round((100 * passed) / known.length)}% (${passed}/${known.length})` : '-',
      cost === null ? '-' : `$${cost.toFixed(2)}`,
      minutes === null ? '-' : minutes.toFixed(1),
    ]);
  }
  const widths = rows[0].map((_, i) => Math.max(...rows.map((r) => r[i].length)));
  return rows.map((r) => r.map((c, i) => c.padEnd(widths[i])).join('  ').trimEnd()).join('\n');
}

export async function main(args) {
  let days = 30;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--help' || args[i] === '-h') {
      process.stdout.write(`${USAGE}\n`);
      return 0;
    }
    days = args[i] === '--days' ? Number(args[++i] || NaN) : NaN;
    if (!(days > 0)) {
      process.stderr.write(`${USAGE}\n`);
      return 1;
    }
  }
  let text = '';
  try {
    text = readFileSync(resultsPath(), 'utf8');
  } catch (e) {
    if (e.code !== 'ENOENT') {
      process.stderr.write(`fleet results: cannot read ${resultsPath()}: ${e.code}\n`);
      return 1;
    }
  }
  const since = Date.now() - days * DAY_MS;
  const lines = latestLines(text).filter((l) => Date.parse(l.ts) >= since);
  process.stdout.write(`${lines.length ? table(lines) : `no results in the last ${days} days`}\n`);
  return 0;
}
