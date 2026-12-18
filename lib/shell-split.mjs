// Splits a shell command line into simple commands (argv token lists).
// Good enough for the agent guards, not a full shell parser. Returns null when the
// text can't be read (unterminated quote or substitution).

export const SUBSTITUTION = '$(…)';

export function splitCommands(cmd) {
  if (typeof cmd !== 'string') return null;
  const n = cmd.length;
  let i = 0;
  const out = [];

  function readHeredocDelimiter() {
    while (cmd[i] === ' ' || cmd[i] === '\t') i++;
    let delim = '';
    while (i < n && !/[\s;&|<>()]/.test(cmd[i])) {
      const c = cmd[i];
      if (c === "'" || c === '"') {
        const end = cmd.indexOf(c, i + 1);
        if (end < 0) throw new Error('unterminated');
        delim += cmd.slice(i + 1, end);
        i = end + 1;
      } else if (c === '\\') {
        delim += cmd[i + 1] ?? '';
        i += 2;
      } else {
        delim += c;
        i++;
      }
    }
    return delim;
  }

  function skipHeredocBody(delim, stripTabs) {
    for (;;) {
      if (i >= n) return;
      let end = cmd.indexOf('\n', i);
      if (end < 0) end = n;
      let line = cmd.slice(i, end);
      i = Math.min(end + 1, n);
      if (stripTabs) line = line.replace(/^\t+/, '');
      if (line === delim) return;
    }
  }

  // Reads inside "…" after the opening quote; returns the literal text.
  function readDouble() {
    let text = '';
    for (;;) {
      if (i >= n) throw new Error('unterminated');
      const c = cmd[i];
      if (c === '"') {
        i++;
        return text;
      }
      if (c === '\\') {
        const next = cmd[i + 1];
        if (next === undefined) throw new Error('unterminated');
        if ('$`"\\\n'.includes(next)) {
          if (next !== '\n') text += next;
        } else {
          text += c + next;
        }
        i += 2;
      } else if (c === '$' && cmd[i + 1] === '(') {
        i += 2;
        seq(true);
        text += SUBSTITUTION;
      } else if (c === '`') {
        text += backtick();
      } else {
        text += c;
        i++;
      }
    }
  }

  function backtick() {
    let j = i + 1;
    let inner = '';
    for (;;) {
      if (j >= n) throw new Error('unterminated');
      if (cmd[j] === '\\' && j + 1 < n) {
        inner += cmd[j + 1] === '`' ? '`' : cmd[j] + cmd[j + 1];
        j += 2;
        continue;
      }
      if (cmd[j] === '`') break;
      inner += cmd[j];
      j++;
    }
    i = j + 1;
    const sub = splitCommands(inner);
    if (sub === null) throw new Error('unreadable');
    out.push(...sub);
    return SUBSTITUTION;
  }

  function seq(inSub) {
    let words = [];
    let cur = null;
    const pending = [];
    const pushWord = () => {
      if (cur !== null) words.push(cur);
      cur = null;
    };
    const endCmd = () => {
      pushWord();
      if (words.length) out.push(words);
      words = [];
    };
    while (i < n) {
      const c = cmd[i];
      if (c === '\\') {
        if (cmd[i + 1] === '\n') {
          i += 2;
        } else {
          cur = (cur ?? '') + (cmd[i + 1] ?? '');
          i += 2;
        }
      } else if (c === "'") {
        const end = cmd.indexOf("'", i + 1);
        if (end < 0) throw new Error('unterminated');
        cur = (cur ?? '') + cmd.slice(i + 1, end);
        i = end + 1;
      } else if (c === '"') {
        i++;
        cur = (cur ?? '') + readDouble();
      } else if (c === '$' && cmd[i + 1] === '(') {
        i += 2;
        seq(true);
        cur = (cur ?? '') + SUBSTITUTION;
      } else if (c === '`') {
        cur = (cur ?? '') + backtick();
      } else if (c === ' ' || c === '\t' || c === '\r') {
        pushWord();
        i++;
      } else if (c === '\n') {
        endCmd();
        i++;
        while (pending.length) {
          const p = pending.shift();
          skipHeredocBody(p.delim, p.stripTabs);
        }
      } else if (c === ';' || c === '|') {
        endCmd();
        i++;
      } else if (c === '&') {
        if (cur !== null && /[<>]$/.test(cur)) {
          cur += c; // 2>&1, &>
          i++;
        } else if (cur === null && cmd[i - 1] === '>') {
          cur = c;
          i++;
        } else {
          endCmd();
          i++;
        }
      } else if (c === '(') {
        endCmd();
        i++;
      } else if (c === ')') {
        endCmd();
        i++;
        if (inSub) return;
      } else if (c === '<' && cmd[i + 1] === '<' && cmd[i + 2] !== '<') {
        i += 2;
        let stripTabs = false;
        if (cmd[i] === '-') {
          stripTabs = true;
          i++;
        }
        pending.push({ delim: readHeredocDelimiter(), stripTabs });
      } else if (c === '#' && cur === null) {
        while (i < n && cmd[i] !== '\n') i++;
      } else {
        cur = (cur ?? '') + c;
        i++;
      }
    }
    if (inSub) throw new Error('unterminated');
    endCmd();
  }

  try {
    seq(false);
  } catch {
    return null;
  }
  return out;
}
