// PRs section: renders #prs from /api/prs and the SSE `prs` event. Read-only: the buttons are
// deep links that open a chat; this page posts nothing to GitHub. DOM is built with textContent only.
import { APPS, APP_LABELS, getChatApp, setChatApp, loadChatApp, newChatUrl, openChatUrl, reviewPrompt, reviewAllPrompt, fixPrompt } from '/deeplinks.js';

const HINTS = {
  ok: '',
  logged_out: 'Run `gh auth login`',
  no_gh: 'Install the GitHub CLI',
  offline: 'No network; showing the last result',
  rate_limited: 'GitHub rate limit nearly used up; waiting for reset',
  error: 'GitHub request failed; retrying',
  off: 'GitHub polling is off',
};
const GROUPS = [['mine', 'Mine'], ['review', 'Review'], ['other', 'Other']];
const REVIEW_ALL = ['review.direct', 'review.rereview', 'review.team', 'review.bots'];
const MAX_REVIEW_ALL = 10;

const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined && text !== null) e.textContent = String(text);
  return e;
};
const add = (parent, ...kids) => {
  for (const k of kids) if (k) parent.append(k);
  return parent;
};
const ago = (iso, now = Date.now()) => {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  const s = Math.max(0, Math.floor((now - t) / 1000));
  if (s < 60) return 'just now';
  const m = Math.floor(s / 60);
  if (m < 60) return m + 'm ago';
  const h = Math.floor(m / 60);
  if (h < 48) return h + 'h ago';
  return Math.floor(h / 24) + 'd ago';
};
const safeGithub = (url) => typeof url === 'string' && url.startsWith('https://github.com/');
function ghLink(cls, url, text) {
  if (!safeGithub(url)) return el('span', cls, text);
  const a = el('a', cls, text);
  a.href = url;
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  return a;
}
function btn(label, href, cls = 'pr-btn') {
  const a = el('a', cls, label);
  if (href) a.href = href;
  else a.setAttribute('aria-disabled', 'true');
  return a;
}

export function init({ getState, es } = {}) {
  const root = document.getElementById('prs');
  if (!root) return;
  let data = null;
  let refreshNote = '';
  let feedOpen = false;
  const opened = new Set();

  const post = (path, body) =>
    fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) });

  function chip(cls, text, title) {
    const c = el('span', 'chip pr-chip ' + cls, text);
    if (title) c.title = title;
    return c;
  }

  function prButtons(pr, app) {
    const out = [];
    const isMine = pr.myRole === 'author';
    const chat = pr.openChat ? openChatUrl(app, pr.openChat) : null;
    const wantsReview = !isMine && (pr.needsMyReview || (String(pr.section).startsWith('review.') && !pr.isDraft));
    const wantsFix = isMine && !pr.isDraft && ((pr.reviewers ?? []).length > 0 || pr.mergeStatus === 'changes_requested');
    if (wantsReview) {
      out.push(chat ? btn('Open chat', chat, 'pr-btn open') : btn('Review', newChatUrl(app, reviewPrompt(pr.url), pr.folder)));
    } else if (wantsFix) {
      out.push(chat ? btn('Open chat', chat, 'pr-btn open') : btn('Fix findings', newChatUrl(app, fixPrompt(pr.url), pr.folder)));
    }
    return out;
  }

  function prRow(pr, app, now) {
    const row = el('div', 'pr-row');
    const main = el('div', 'pr-main');
    add(main, ghLink('pr-ref mono', pr.url, `${pr.repo}#${pr.number}`), ghLink('pr-title', pr.url, pr.title || '(no title)'));
    const who = el('span', 'pr-author', pr.author?.login ?? 'unknown');
    if (pr.author?.bot) add(who, el('span', 'chip pr-chip bot', 'bot'));
    add(main, who);

    const meta = el('div', 'pr-meta');
    const c = pr.checks ?? {};
    const ciTitle = `${c.failing ?? 0} failing · ${c.pending ?? 0} pending · ${c.passed ?? 0} passed`;
    add(meta, chip('ci-' + String(pr.ciStatus || 'none'), 'CI ' + (pr.ciStatus || 'none'), ciTitle));
    add(meta, chip('merge-' + String(pr.mergeStatus || 'pending').replace(/[^a-z_]/g, ''), String(pr.mergeStatus || 'pending').replace(/_/g, ' ')));
    for (const r of pr.reviewers ?? []) add(meta, chip('rv-' + String(r.state || '').toLowerCase().replace(/[^a-z_]/g, ''), `${r.login}: ${String(r.state || '').toLowerCase().replace(/_/g, ' ')}`));
    if (pr.isRereviewRequested) add(meta, chip('mark', 're-review'));
    else if (pr.newCommitsSinceMyReview) add(meta, chip('mark', 'new commits'));
    if (pr.isEpic) add(meta, chip('mark epic', 'epic'));
    add(meta, el('span', 'pr-size mono', `+${pr.size?.additions ?? 0} \u2212${pr.size?.deletions ?? 0}`));
    add(meta, el('span', 'pr-time', ago(pr.updatedAt, now)));
    for (const b of prButtons(pr, app)) add(meta, b);
    return add(row, main, meta);
  }

  function groupBlock(gid, title, data, app, now) {
    const sections = data.sections.filter((s) => s.group === gid && s.count > 0);
    if (!sections.length) return null;
    const box = el('div', 'group pr-group');
    const head = el('div', 'group-head', title);
    if (gid === 'review') {
      const urls = data.prs.filter((p) => REVIEW_ALL.includes(p.section) && !p.isDraft).map((p) => p.url).slice(0, MAX_REVIEW_ALL);
      if (urls.length >= 2) add(head, btn(`Review all (${urls.length})`, newChatUrl(app, reviewAllPrompt(urls), null), 'pr-btn review-all'));
    }
    add(box, head);
    for (const s of sections) {
      const prs = data.prs.filter((p) => p.section === s.id);
      const label = `${s.title} (${s.count})`;
      let body;
      if (s.folded) {
        body = el('details', 'pr-section');
        body.open = opened.has(s.id);
        body.addEventListener('toggle', () => (body.open ? opened.add(s.id) : opened.delete(s.id)));
        add(body, el('summary', 'pr-section-head', label));
      } else {
        body = el('div', 'pr-section');
        add(body, el('div', 'pr-section-head', label));
      }
      if (s.dim) body.classList.add('dim');
      for (const pr of prs) add(body, prRow(pr, app, now));
      add(box, body);
    }
    return box;
  }

  function feedPanel(d) {
    const items = d.feed ?? [];
    const unread = items.filter((i) => !i.read).length;
    const box = el('details', 'pr-feed');
    box.open = feedOpen;
    box.addEventListener('toggle', () => { feedOpen = box.open; });
    add(box, el('summary', 'pr-feed-head', `Feed${unread ? ` (${unread} new)` : ''}`));
    if (!items.length) return add(box, el('p', 'hint small', 'Nothing yet.'));
    const bar = el('div', 'pr-feed-bar');
    const readAll = el('button', 'pr-btn', 'Mark all read');
    readAll.type = 'button';
    readAll.addEventListener('click', () => post('/api/prs/feed/read', { all: true }).then(reload));
    const clear = el('button', 'pr-btn', 'Clear');
    clear.type = 'button';
    clear.addEventListener('click', () => post('/api/prs/feed/clear', {}).then(reload));
    add(bar, readAll, clear);
    add(box, bar);
    const list = el('ul', 'pr-feed-list');
    for (const i of items) {
      const li = el('li', i.read ? 'read' : 'unread');
      const text = { review: 'reviewed', request: 'asked for your review', rerequest: 'asked for a re-review', new_commits: 'pushed new commits' }[i.kind] ?? i.kind;
      add(li, el('span', 'pr-feed-text', `${i.actor ?? 'Someone'} ${text}: `), ghLink('pr-feed-link', i.url, `${i.key} ${i.title ?? ''}`.trim()), el('span', 'pr-time', ' ' + ago(new Date(i.ts).toISOString())));
      add(list, li);
    }
    return add(box, list);
  }

  function header(d, app) {
    const bar = el('div', 'pr-status');
    const status = d.status ?? 'ok';
    add(bar, chip('st-' + status, status.replace(/_/g, ' ')));
    if (HINTS[status]) add(bar, el('span', 'hint small', HINTS[status]));
    if (d.error && status !== 'off') add(bar, el('span', 'hint small', d.error));
    add(bar, el('span', 'hint small', d.fetchedAt ? 'fetched ' + ago(d.fetchedAt) : 'waiting for the first fetch'));
    if (d.rateLimit?.remaining !== undefined) add(bar, el('span', 'hint small', `rate limit ${d.rateLimit.remaining} left`));
    const refresh = el('button', 'pr-btn', 'Refresh');
    refresh.type = 'button';
    refresh.addEventListener('click', async () => {
      try {
        const r = await post('/api/prs/refresh', {});
        const body = await r.json().catch(() => ({}));
        refreshNote = r.status === 429 ? `try again in ${body.retryInSec}s` : r.status === 409 ? 'polling is off' : '';
      } catch {
        refreshNote = 'refresh failed';
      }
      render();
    });
    add(bar, refresh);
    if (refreshNote) add(bar, el('span', 'hint small', refreshNote));
    const pick = el('select', 'pr-app');
    pick.setAttribute('aria-label', 'Open chats in');
    for (const a of APPS) {
      const o = el('option', null, APP_LABELS[a]);
      o.value = a;
      o.selected = a === app;
      add(pick, o);
    }
    pick.addEventListener('change', () => { setChatApp(pick.value); render(); });
    add(bar, el('label', 'hint small', 'Chat in '), pick);
    return bar;
  }

  function render() {
    if (!data) return;
    const app = getChatApp();
    const now = Date.now();
    root.replaceChildren();
    add(root, header(data, app), feedPanel(data));
    const blocks = GROUPS.map(([id, title]) => groupBlock(id, title, data, app, now)).filter(Boolean);
    if (!blocks.length) {
      add(root, el('p', 'hint', data.status === 'ok' && data.fetchedAt ? 'No open PRs.' : ''));
    }
    for (const b of blocks) add(root, b);
  }

  function reload() {
    return fetch('/api/prs').then((r) => r.json()).then((d) => { data = d; render(); }).catch(() => {});
  }

  loadChatApp().then(() => { render(); });
  es?.addEventListener('prs', (e) => {
    try { data = JSON.parse(e.data); render(); } catch { /* ignore malformed */ }
  });
  reload();
  setInterval(() => { if (!root.contains(document.activeElement)) render(); }, 10000);
}
