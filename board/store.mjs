import { appendFileSync, readFileSync, renameSync, statSync, chmodSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fleetHome, ensureDir, SECRET_FILE_MODE } from '../lib/paths.mjs';

export const DEFAULT_MAX_BYTES = 50 * 1024 * 1024;

export function defaultEventsFile() {
  return join(fleetHome(), 'events.ndjson');
}

// Append-only NDJSON store with an in-memory list (oldest first). On rotation the current file
// becomes events.1.ndjson (an older one is replaced) and the in-memory list is cleared: only
// the new file's events are kept in memory, and a restart replays only events.ndjson.
export function createStore({ file = defaultEventsFile(), maxBytes = DEFAULT_MAX_BYTES } = {}) {
  let list = [];
  let size = 0;

  function size0() {
    try {
      return statSync(file).size;
    } catch {
      return 0;
    }
  }

  return {
    file,
    replay() {
      list = [];
      let text = '';
      try {
        text = readFileSync(file, 'utf8');
      } catch {
        size = 0;
        return 0;
      }
      size = Buffer.byteLength(text);
      for (const line of text.split('\n')) {
        if (!line.trim()) continue;
        try {
          const ev = JSON.parse(line);
          if (ev && typeof ev === 'object' && !Array.isArray(ev)) list.push(ev);
        } catch {
          // skip a bad or half-written line
        }
      }
      return list.length;
    },
    append(event) {
      const line = JSON.stringify(event) + '\n';
      const bytes = Buffer.byteLength(line);
      ensureDir(dirname(file));
      if (size === 0) size = size0();
      if (size > 0 && size + bytes > maxBytes && existsSync(file)) {
        renameSync(file, join(dirname(file), 'events.1.ndjson'));
        size = 0;
        list = [];
      }
      appendFileSync(file, line, { mode: SECRET_FILE_MODE });
      try {
        chmodSync(file, SECRET_FILE_MODE);
      } catch {
        // best effort
      }
      size += bytes;
      list.push(event);
    },
    events() {
      return list;
    },
  };
}
