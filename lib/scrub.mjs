const R = '[REDACTED]';

const PATTERNS = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, R],
  [/github_pat_[A-Za-z0-9_]{10,}/g, R],
  [/\bgh[pousr]_[A-Za-z0-9]{10,}/g, R],
  [/\bAKIA[0-9A-Z]{16}\b/g, R],
  [/\bBearer\s+[A-Za-z0-9._~+\/=-]{8,}/g, `Bearer ${R}`],
  [/(\bauthorization["']?\s*[:=]\s*)((?:Bearer|Basic)\s+)?[^\s"',;]+/gi, (_m, a, scheme) => `${a}${scheme ?? ''}${R}`],
  // The keyword may sit inside a longer name (GITHUB_TOKEN, DB_PASSWORD) and be
  // followed by a closing quote (JSON); prose without a separator is left alone.
  [/([A-Za-z0-9_]*(?:password|passwd|secret|token|api[_-]?key)[A-Za-z0-9_]*["']?)(\s*[=:]\s*)(?:"[^"\n]*"|'[^'\n]*'|[^\s"',;&}]+)/gi, `$1$2${R}`],
  [/\bsk-(?:ant-)?[A-Za-z0-9_-]{16,}/g, R],
];

export function scrub(text) {
  if (typeof text !== 'string') return text;
  let out = text;
  for (const [re, rep] of PATTERNS) out = out.replace(re, rep);
  return out;
}
