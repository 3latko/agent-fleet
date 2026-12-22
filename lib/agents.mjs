// The plugin's own helpers, read from the frontmatter of agents/*.md.
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const AGENTS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'agents');

// When the skills pick another model than the file's default (skills/ship/references/helpers.md).
const MODEL_NOTES = { reviewer: 'opus for large or risky changes' };

// → [{name, description, model|null, modelNote|null, effort|null}] sorted by name; files without a name are skipped.
export function listAgents(dir = AGENTS_DIR) {
  let files;
  try {
    files = readdirSync(dir).filter((f) => f.endsWith('.md')).sort();
  } catch {
    return [];
  }
  const out = [];
  for (const f of files) {
    let text;
    try {
      text = readFileSync(join(dir, f), 'utf8');
    } catch {
      continue;
    }
    const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? '';
    const field = (k) => new RegExp(`^${k}:[ \\t]*(.+)$`, 'm').exec(front)?.[1].trim() || null;
    const name = field('name');
    if (name) out.push({ name, description: field('description') ?? '', model: field('model'), modelNote: MODEL_NOTES[name] ?? null, effort: field('effort') });
  }
  return out;
}
