import { homedir } from 'node:os';
import { join } from 'node:path';
import { mkdirSync, chmodSync } from 'node:fs';

export const SECRET_FILE_MODE = 0o600;
export const DIR_MODE = 0o700;

export function fleetHome() {
  return process.env.FLEET_HOME || join(homedir(), '.agent-fleet');
}

export function runDir(id) {
  return join(fleetHome(), 'runs', id);
}

export function ensureDir(p, mode = DIR_MODE) {
  mkdirSync(p, { recursive: true, mode });
  try {
    chmodSync(p, mode);
  } catch {
    // best effort: the directory may belong to someone else
  }
  return p;
}
