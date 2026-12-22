
// USD per million tokens, keyed by model family: the API list prices of the current models (Opus
// and Sonnet 5.5/5.6, Haiku 5.5, Fable 5.2), checked 2026-12-22. An older model needs its own entry
// in config `prices`, keyed by model id. cacheReadFactor is a share of the input price.
// longPromptFactor multiplies every price of a request whose prompt is over LONG_PROMPT_TOKENS.
export const DEFAULT_PRICES = {
  opus: { input: 4, output: 20, cacheReadFactor: 0.05 },
  sonnet: { input: 2, output: 10, cacheReadFactor: 0.05 },
  haiku: { input: 0.1, output: 0.5, cacheReadFactor: 0.1, longPromptFactor: 5 },
  fable: { input: 8, output: 40, cacheReadFactor: 0.025 },
};

const FAMILIES = Object.keys(DEFAULT_PRICES);
const CACHE_READ_FACTOR = 0.1;
const CACHE_WRITE_FACTOR = 1.25;
const CACHE_WRITE_1H_FACTOR = 2;
const LONG_PROMPT_TOKENS = 100_000;

const emptyUsage = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 });
const promptTokens = (u) => u.input + u.cacheRead + u.cacheWrite;
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

// lines: transcript JSONL lines (strings or parsed objects). One API message can span several
// lines with the same message.id and repeated usage: count each id once, keeping the last.
// cacheWrite holds every cache write; cacheWrite1h is the part of it kept for one hour.
// longByModel is the part of byModel that came from requests with a long prompt.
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
      cacheWrite1h: num(u.cache_creation?.ephemeral_1h_input_tokens),
    };
    const key = m.id ? `id:${m.id}` : `anon:${anon++}`;
    const rec = { model: m.model || 'unknown', usage };
    messages.set(key, rec);
    last = rec;
  }
  const byModel = {};
  const longByModel = {};
  const total = emptyUsage();
  for (const { model, usage } of messages.values()) {
    const slot = (byModel[model] ||= emptyUsage());
    const long = promptTokens(usage) > LONG_PROMPT_TOKENS ? (longByModel[model] ||= emptyUsage()) : null;
    for (const k of Object.keys(total)) {
      slot[k] += usage[k];
      if (long) long[k] += usage[k];
      total[k] += usage[k];
    }
  }
  return {
    byModel,
    longByModel,
    total,
    lastContextTokens: last ? promptTokens(last.usage) : 0,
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
  const { input, output, cacheReadFactor = CACHE_READ_FACTOR, longPromptFactor = 1 } = merged;
  const or = (v, fallback) => (typeof v === 'number' ? v : fallback);
  return {
    input,
    output,
    cacheRead: or(merged.cacheRead, input * cacheReadFactor),
    cacheWrite: or(merged.cacheWrite, input * CACHE_WRITE_FACTOR),
    // A config that sets only cacheWrite means it for every cache write.
    cacheWrite1h: or(merged.cacheWrite1h, or(merged.cacheWrite, input * CACHE_WRITE_1H_FACTOR)),
    longPromptFactor,
  };
}

function priceOf(u, r) {
  const write1h = num(u.cacheWrite1h);
  return (
    (num(u.input) * r.input +
      num(u.output) * r.output +
      num(u.cacheRead) * r.cacheRead +
      (num(u.cacheWrite) - write1h) * r.cacheWrite +
      write1h * r.cacheWrite1h) /
    1e6
  );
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
    const long = usage?.longByModel?.[model];
    const cost = priceOf(u, r) + (long ? priceOf(long, r) * (r.longPromptFactor - 1) : 0);
    byModel[model] = cost;
    usd += cost;
  }
  return { usd, byModel, unpriced };
}

// Cost of resending `tokens` of context for one turn, at the cache-read price. Unknown model: 0.
export function turnCostUsd(tokens, model, prices = {}) {
  const r = rateFor(model, prices);
  if (!r) return 0;
  const factor = num(tokens) > LONG_PROMPT_TOKENS ? r.longPromptFactor : 1;
  return (num(tokens) * r.cacheRead * factor) / 1e6;
}

