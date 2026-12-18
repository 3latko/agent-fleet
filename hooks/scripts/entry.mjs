// True when a hook script is the process entry point. Compares real paths: a symlinked plugin
// directory makes process.argv[1] the link while import.meta.url is the real file, and a plain
// comparison would then skip main() and silently turn the guard off. Falls back to true.
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export function isMain(metaUrl) {
  try {
    if (!process.argv[1]) return false;
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(metaUrl));
  } catch {
    return true;
  }
}
