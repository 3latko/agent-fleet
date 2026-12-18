
// USD per million tokens, keyed by model family. Placeholders: config `prices` overrides them.
export const DEFAULT_PRICES = {
  opus: { input: 5, output: 25 },
  sonnet: { input: 3, output: 15 },
  haiku: { input: 1, output: 5 },
  fable: { input: 10, output: 50 },
};

const FAMILIES = Object.keys(DEFAULT_PRICES);
const CACHE_READ_FACTOR = 0.1;
const CACHE_WRITE_FACTOR = 1.25;

const emptyUsage = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

// lines: transcript JSONL lines (strings or parsed objects). One API message can span several
// lines with the same message.id and repeated usage: count each id once, keeping the last.
export function usageFromTranscript(lines) {
  const messages = new Map(); // key -> {model, usage}
  let anon = 0;
  let last = null;
  for (const raw of lines || []) {
    let entry = raw;
    if (typeof raw === 'string') {
      try {
        entry = JSON.parse(raw);
      } catch {
        continue;
      }
    }
    if (!entry || entry.type !== 'assistant') continue;
    const m = entry.message;
    if (!m || typeof m !== 'object' || !m.usage || typeof m.usage !== 'object') continue;
    const u = m.usage;
    const usage = {
      input: num(u.input_tokens),
      output: num(u.output_tokens),
      cacheRead: num(u.cache_read_input_tokens),
      cacheWrite: num(u.cache_creation_input_tokens),
    };
    const key = m.id ? `id:${m.id}` : `anon:${anon++}`;
    const rec = { model: m.model || 'unknown', usage };
    messages.set(key, rec);
    last = rec;
  }
  const byModel = {};
  const total = emptyUsage();
  for (const { model, usage } of messages.values()) {
    const slot = (byModel[model] ||= emptyUsage());
    for (const k of Object.keys(total)) {
      slot[k] += usage[k];
      total[k] += usage[k];
    }
  }
  return {
    byModel,
    total,
    lastContextTokens: last ? last.usage.input + last.usage.cacheRead + last.usage.cacheWrite : 0,
    lastModel: last ? last.model : null,
  };
}

const stripModel = (model) => String(model || '').replace(/\[[^\]]*\]/g, '').trim();
const familyOf = (model) => {
  const s = stripModel(model).toLowerCase();
  return FAMILIES.find((f) => s.includes(f)) || null;
};

// Resolve a rate card for a model: config entry (model id, then family) over the family default.
// Returns null when the model is unknown to both.
function rateFor(model, prices) {
  const id = stripModel(model);
  const fam = familyOf(id);
  const cfg = prices || {};
  const over = cfg[model] || cfg[id] || (fam && cfg[fam]) || null;
  const base = (fam && DEFAULT_PRICES[fam]) || null;
  if (!over && !base) return null;
  const merged = { ...(base || {}), ...(over || {}) };
  if (typeof merged.input !== 'number' || typeof merged.output !== 'number') return null;
  return {
    input: merged.input,
    output: merged.output,
    cacheRead: typeof merged.cacheRead === 'number' ? merged.cacheRead : merged.input * CACHE_READ_FACTOR,
    cacheWrite: typeof merged.cacheWrite === 'number' ? merged.cacheWrite : merged.input * CACHE_WRITE_FACTOR,
  };
}

// usage: the result of usageFromTranscript (or just its byModel map).
export function costUsd(usage, prices = {}) {
  const byModelUsage = usage && usage.byModel ? usage.byModel : usage || {};
  const byModel = {};
  const unpriced = [];
  let usd = 0;
  for (const [model, u] of Object.entries(byModelUsage)) {
    const r = rateFor(model, prices);
    if (!r) {
      unpriced.push(model);
      byModel[model] = 0;
      continue;
    }
    const cost =
      (num(u.input) * r.input +
        num(u.output) * r.output +
        num(u.cacheRead) * r.cacheRead +
        num(u.cacheWrite) * r.cacheWrite) /
      1e6;
    byModel[model] = cost;
    usd += cost;
  }
  return { usd, byModel, unpriced };
}

// Cost of resending `tokens` of context for one turn, at the cache-read price. Unknown model: 0.
export function turnCostUsd(tokens, model, prices = {}) {
  const r = rateFor(model, prices);
  return r ? (num(tokens) * r.cacheRead) / 1e6 : 0;
}

