const MAX_SLUG = 24;
const STAMP = 'YYYYMMDD-HHMM-';
const pad = (n) => String(n).padStart(2, '0');

export function slugify(goal) {
  const slug = String(goal ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+/, '')
    .slice(0, MAX_SLUG)
    .replace(/-+$/, '');
  return slug || 'run';
}

// Times are UTC so IDs do not depend on the machine's time zone.
export function makeRunId(goal, now) {
  const d = now instanceof Date ? now : new Date(now);
  const stamp =
    `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}` +
    `-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}`;
  return `${stamp}-${slugify(goal)}`;
}

export function isRunId(s) {
  return typeof s === 'string' && /^\d{8}-\d{4}-[a-z0-9]+(?:-[a-z0-9]+)*$/.test(s) && s.length <= STAMP.length + MAX_SLUG;
}

export function branchFor(id, taskN) {
  return `agent/run-${id}` + (taskN === undefined || taskN === null ? '' : `-t${taskN}`);
}
