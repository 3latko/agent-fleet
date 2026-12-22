// Deep links that open a chat in the Claude desktop app, VS Code or Cursor. Pure builders plus the
// chosen app (localStorage and the board's chat-app.json). Nothing here touches the DOM on import.
export const APPS = ['desktop', 'vscode', 'cursor'];
export const APP_LABELS = { desktop: 'Desktop', vscode: 'VS Code', cursor: 'Cursor' };

const PR_URL = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/;
const HOST_SESSION = /^local_[0-9a-f-]+$/;
const enc = encodeURIComponent;
const SCHEMES = { vscode: 'vscode', cursor: 'cursor' };

export const isPrUrl = (u) => typeof u === 'string' && PR_URL.test(u);

export function newChatUrl(app, prompt, folder) {
  if (typeof prompt !== 'string' || !prompt) return null;
  if (SCHEMES[app]) return `${SCHEMES[app]}://anthropic.claude-code/open?prompt=${enc(prompt)}`;
  const f = typeof folder === 'string' && folder ? `&folder=${enc(folder)}` : '';
  return `claude://code/new?prompt=${enc(prompt)}${f}`;
}

export function openChatUrl(app, { hostSessionId, sessionId } = {}) {
  if (SCHEMES[app]) return typeof sessionId === 'string' && sessionId ? `${SCHEMES[app]}://anthropic.claude-code/open?session=${enc(sessionId)}` : null;
  return typeof hostSessionId === 'string' && HOST_SESSION.test(hostSessionId) ? `claude://claude.ai/epitaxy/${enc(hostSessionId)}` : null;
}

export const reviewPrompt = (url) => (isPrUrl(url) ? `Review ${url} with the agent-fleet:pr-reviewer agent.` : null);

export function reviewAllPrompt(urls) {
  const list = (Array.isArray(urls) ? urls : []).filter(isPrUrl);
  if (!list.length) return null;
  return `Review these ${list.length} PRs with the agent-fleet:pr-reviewer agent, one pr-reviewer per PR, all started in parallel in one message. Pick each PR's reviewer model (opus if complicated, else sonnet) and effort (low if trivial, high if risky, else medium) on that PR alone. PRs:\n${list.join('\n')}`;
}

export const fixPrompt = (url) => (isPrUrl(url) ? `Address the review findings and answer every comment on ${url} with the agent-fleet:pr-fixer agent.` : null);

const KEY = 'fleet.chatApp';

export function getChatApp() {
  try {
    const v = localStorage.getItem(KEY);
    return APPS.includes(v) ? v : 'desktop';
  } catch {
    return 'desktop';
  }
}

export function setChatApp(app) {
  if (!APPS.includes(app)) return Promise.resolve(false);
  try {
    localStorage.setItem(KEY, app);
  } catch {
    // storage may be blocked
  }
  return fetch('/api/chat-app', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ app }) })
    .then((r) => r.ok)
    .catch(() => false);
}

// Adopts the app saved on the board when this browser has no choice yet.
export async function loadChatApp() {
  try {
    if (localStorage.getItem(KEY)) return getChatApp();
    const r = await fetch('/api/chat-app');
    const { app } = await r.json();
    if (APPS.includes(app)) localStorage.setItem(KEY, app);
  } catch {
    // keep the default
  }
  return getChatApp();
}
