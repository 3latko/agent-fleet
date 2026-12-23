// The header's plugin line: quiet when up to date, a button when the installed copy is behind GitHub.
export const CHECK_MS = 5 * 60 * 1000;
export const BUSY_MS = 5000;

const AFTER = 'Plugin updated. Start a new chat; running chats keep the old copy.';

// What to show for a /api/plugin reply: {text?, error?, button?, busy?, title?}
export function pluginView(s) {
  const after = s?.updated ? AFTER + (s.restartBoard ? ' Restart the board.' : '') : null;
  switch (s?.state) {
    case 'current':
      return { text: after ?? 'plugin up to date', title: 'commit ' + s.installed };
    case 'outdated':
      return {
        button: s.error ? 'Retry update' : 'Update plugin',
        error: s.error ? 'Update failed: ' + s.error : null,
        title: 'installed ' + s.installed + ', latest ' + s.latest,
      };
    case 'updating':
      return { button: 'Updating…', busy: true };
    case 'not_installed':
      return { text: 'plugin not installed' };
    case 'off':
      return { text: 'plugin check off' };
    case 'unknown':
      return { text: after ?? 'plugin not checked: ' + s.reason };
    default:
      return {};
  }
}

export function init(box) {
  let last = null;
  let timer = null;
  let posting = false;

  function draw(s) {
    last = s;
    const v = pluginView(s);
    const part = (tag, cls, text) => {
      const e = document.createElement(tag);
      e.className = cls;
      e.textContent = text;
      return e;
    };
    const parts = [];
    if (v.text) parts.push(part('span', '', v.text));
    if (v.error) parts.push(part('span', 'plugin-error', v.error));
    if (v.button) {
      const b = part('button', '', v.button);
      b.type = 'button';
      b.disabled = !!v.busy;
      b.addEventListener('click', update);
      parts.push(b);
    }
    box.replaceChildren(...parts);
    box.title = v.title ?? '';
  }

  function later() {
    clearTimeout(timer);
    timer = setTimeout(load, last?.state === 'updating' ? BUSY_MS : CHECK_MS);
  }

  async function load() {
    try {
      const res = await fetch('/api/plugin');
      const s = res.ok ? await res.json() : null;
      if (posting) return;
      if (s) draw(s);
    } catch {
      // the board is away; the header already says so
    }
    later();
  }

  // The POST answers only when the update is over.
  async function update() {
    const before = last;
    posting = true;
    clearTimeout(timer);
    draw({ state: 'updating' });
    let failed = 'the board did not answer';
    let next = null;
    try {
      const res = await fetch('/api/plugin/update', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      const body = await res.json();
      next = body.plugin ?? null;
      // 409: nothing was started (say another tab got there first), so just look again
      failed = body.ok || res.status === 409 ? null : body.error;
    } catch {
      // keeps the message above
    }
    posting = false;
    // a failure can leave a state without the button (say GitHub is away): keep the error in view
    if (failed && next?.state !== 'outdated') next = { ...before, error: failed };
    if (next) draw(next);
    if (next) later();
    else load();
  }

  load();
}
