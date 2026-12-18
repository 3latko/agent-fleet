// Strips env assignments, wrappers and shell keywords from one parsed command (argv).
// Returns {argv, inner, exec}: `inner` is a string to re-parse (bash -c, eval) and `exec` is an
// argv to re-check (find -exec). Shared by the agent guard and the main-chat guard.
import { basename } from 'node:path';

const RESERVED = new Set(['if', 'then', 'else', 'elif', 'do', 'while', 'until', '{', '}', '!', 'fi', 'done']);
const WRAPPERS = new Set(['env', 'command', 'builtin', 'exec', 'sudo', 'nohup', 'time', 'nice', 'timeout']);
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash']);
const ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/;

// `extended` adds the wrappers that run another command and the flags that take a value.
// guard-agents keeps the base behavior; guard-delegate turns it on.
const EXTRA_WRAPPERS = new Set(['coproc', 'xargs']);
const VALUE_FLAGS = new Set(['-u', '-g', '-U', '-C', '-D', '-R', '-T', '-h', '-p', '-I', '-n', '-P', '-d', '-s', '-L', '-E', '-a']);
const FIND_EXEC = new Set(['-exec', '-execdir', '-ok', '-okdir']);

export function normalize(argv, { extended = false } = {}) {
  let a = [...argv];
  for (let guard = 0; guard < 20 && a.length; guard++) {
    const w = a[0];
    const prog = basename(w);
    if (RESERVED.has(w) || ASSIGN.test(w)) {
      a.shift();
    } else if (WRAPPERS.has(prog) || (extended && EXTRA_WRAPPERS.has(prog))) {
      a.shift();
      while (a.length && (a[0].startsWith('-') || ASSIGN.test(a[0]) || /^\d+[smhd]?$/.test(a[0]))) {
        const f = a.shift();
        if (extended && VALUE_FLAGS.has(f) && a.length && !/^\d+[smhd]?$/.test(a[0])) a.shift();
      }
    } else {
      break;
    }
  }
  if (!a.length) return { argv: a, inner: null, exec: null };
  const prog = basename(a[0]);
  if (SHELLS.has(prog)) {
    const k = a.findIndex((t, idx) => idx > 0 && /^-[a-zA-Z]*c[a-zA-Z]*$/.test(t));
    if (k > 0) {
      let j = k + 1;
      if (extended && a[j] === '--') j++;
      if (a[j] !== undefined) return { argv: a, inner: a[j], exec: null };
    }
  }
  if (prog === 'eval') return { argv: a, inner: a.slice(1).join(' '), exec: null };
  if (extended && prog === 'find') {
    const k = a.findIndex((t) => FIND_EXEC.has(t));
    if (k > 0) {
      const rest = a.slice(k + 1);
      const end = rest.findIndex((t) => t === ';' || t === '\\;' || t === '+');
      return { argv: a, inner: null, exec: end < 0 ? rest : rest.slice(0, end) };
    }
  }
  return { argv: a, inner: null, exec: null };
}
