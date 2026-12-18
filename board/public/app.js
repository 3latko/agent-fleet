// Applied before first paint: this script loads in <head> without defer.
(function () {
  const SECTIONS = ['work', 'prs'];
  const only = new URLSearchParams(location.search).get('only');
  let hidden = [];
  try { hidden = JSON.parse(localStorage.getItem('fleet.hidden') || '[]'); } catch { hidden = []; }
  if (!Array.isArray(hidden)) hidden = [];
  if (SECTIONS.includes(only)) hidden = SECTIONS.filter((s) => s !== only);
  for (const s of SECTIONS) document.documentElement.classList.toggle('hide-' + s, hidden.includes(s));
})();

document.addEventListener('DOMContentLoaded', () => {
  const SECTIONS = [['work', 'Work'], ['prs', 'PRs']];
  const ONLY = new URLSearchParams(location.search).get('only');
  const $ = (id) => document.getElementById(id);
  const el = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined && text !== null) e.textContent = String(text);
    return e;
  };

  let state = null;
  let bootId = null;
  let sel = null; // {kind: 'session'|'agent', id}
  const runCache = new Map(); // runId -> {key, data, error}
  const textCache = new Map(); // url -> text
  const openText = new Set(); // urls whose <pre> is shown

  // ---------- formatting ----------
  const fmtDur = (ms) => {
    if (!Number.isFinite(ms) || ms < 0) return '';
    const s = Math.floor(ms / 1000);
    if (s < 60) return s + 's';
    const m = Math.floor(s / 60);
    if (m < 60) return m + 'm';
    return Math.floor(m / 60) + 'h ' + String(m % 60).padStart(2, '0') + 'm';
  };
  const elapsed = (o) => (o.startedAt ? fmtDur((o.endedAt ?? o.stoppedAt ?? Date.now()) - o.startedAt) : '');
  const fmtTime = (ts) => (ts ? new Date(ts).toLocaleString() : '—');
  const fmtUsd = (n) => '$' + (Number(n) || 0).toFixed(2);
  const fmtTok = (n) => (n >= 1000 ? Math.round(n / 1000) + 'k' : String(n));
  const shortModel = (m) => {
    if (!m) return '';
    const hit = /(opus|sonnet|haiku|fable)/i.exec(m);
    return hit ? hit[1].toLowerCase() : String(m).slice(0, 12);
  };
  const baseName = (p) => String(p || '').split('/').filter(Boolean).pop() || p || '';

  // ---------- small builders ----------
  const statusBadge = (status) => el('span', 'badge st-' + String(status || 'idle').replace(/[^a-z]/g, ''), status || 'idle');
  const costBadge = (c) => (c && c.usd > 0 ? el('span', 'badge cost-b', fmtUsd(c.usd)) : null);
  function prLink(url) {
    if (typeof url !== 'string' || !url.startsWith('https://github.com/')) return null;
    const a = el('a', 'badge chip', url.replace('https://github.com/', '').replace('/pull/', '#'));
    a.href = url;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.title = url;
    return a;
  }
  function tierChips(sessionId) {
    const out = [];
    for (const runId of state?.links?.sessions?.[sessionId] ?? []) {
      const t = state.runTiers?.[runId];
      if (t !== undefined && t !== null) {
        const tier = typeof t === 'object' ? t.tier : t;
        const c = el('span', 'badge tier', 'T' + String(tier).replace(/^T/i, ''));
        c.title = 'run ' + runId;
        out.push(c);
      }
    }
    return out;
  }
  const add = (parent, ...kids) => { for (const k of kids) if (k) parent.append(k); return parent; };

  // ---------- header ----------
  function renderHeader() {
    const c = state?.counts ?? {};
    const box = $('counts');
    box.replaceChildren();
    for (const [k, label] of [['running', 'running'], ['waiting', 'waiting'], ['stale', 'stale'], ['idle', 'idle'], ['done', 'done']]) {
      const s = el('span', 'cnt');
      s.append(statusBadge(k));
      s.append(' ' + (c[k] ?? 0));
      s.title = (c[k] ?? 0) + ' ' + label + ' sessions';
      box.append(s);
    }
    const ag = el('span', 'cnt', (c.agents ?? 0) + ' agents · ' + (c.agentsRunning ?? 0) + ' running');
    ag.title = (c.agents ?? 0) + ' agents in total';
    box.append(ag);
    $('cost').textContent = 'today ' + fmtUsd(c.costTodayUsd);
  }

  function setConn(kind) {
    const e = $('conn');
    e.className = 'conn conn-' + kind;
    e.title = kind;
    $('conn-text').textContent = kind;
  }

  // ---------- menu ----------
  function hiddenSections() {
    try { const v = JSON.parse(localStorage.getItem('fleet.hidden') || '[]'); return Array.isArray(v) ? v : []; } catch { return []; }
  }
  function renderMenu() {
    const menu = $('menu');
    menu.replaceChildren();
    const hid = ONLY ? SECTIONS.map(([k]) => k).filter((k) => k !== ONLY) : hiddenSections();
    for (const [key, label] of SECTIONS) {
      const b = el('button', null, label);
      b.type = 'button';
      b.setAttribute('aria-pressed', hid.includes(key) ? 'false' : 'true');
      b.title = (hid.includes(key) ? 'Show ' : 'Hide ') + label;
      b.addEventListener('click', () => {
        const cur = hiddenSections();
        const next = cur.includes(key) ? cur.filter((x) => x !== key) : [...cur, key];
        try { localStorage.setItem('fleet.hidden', JSON.stringify(next)); } catch { /* storage may be off */ }
        for (const [k] of SECTIONS) document.documentElement.classList.toggle('hide-' + k, !ONLY && next.includes(k));
        if (ONLY) location.search = '';
        else renderMenu();
      });
      menu.append(b);
    }
  }

  // ---------- work tree ----------
  function row(kind, obj, cls) {
    const r = el('button', 'row ' + kind + (obj.status === 'done' ? ' done' : '') + (cls ? ' ' + cls : ''));
    r.type = 'button';
    r.dataset.kind = kind;
    r.dataset.id = obj.id;
    if (sel && sel.kind === kind && sel.id === obj.id) r.classList.add('selected');
    r.addEventListener('click', () => { sel = { kind, id: obj.id }; renderAll(); focusDrawer(); });
    return r;
  }
  function sessionRow(s) {
    const r = row('session', s);
    r.append(el('span', 'label', s.label || 'session ' + String(s.id).slice(0, 8)));
    const m = el('span', 'meta');
    add(m, statusBadge(s.status));
    if (s.attention) { const a = el('span', 'attn', '‼'); a.title = 'needs attention'; a.setAttribute('aria-label', 'needs attention'); m.append(a); }
    for (const t of tierChips(s.id)) m.append(t);
    add(m, costBadge(s.cost));
    m.append(el('span', 'model', shortModel(s.model)));
    m.append(el('span', 'time num', elapsed(s)));
    r.append(m);
    return r;
  }
  function agentRow(a) {
    const r = row('agent', a);
    r.append(el('span', 'label', '↳ ' + (a.label || a.type || a.id)));
    const m = el('span', 'meta');
    add(m, statusBadge(a.status));
    if (a.attention) { const x = el('span', 'attn', '‼'); x.title = 'needs attention'; m.append(x); }
    add(m, costBadge(a.cost));
    m.append(el('span', 'model', shortModel(a.model)));
    m.append(el('span', 'time num', elapsed(a)));
    r.append(m);
    return r;
  }
  function prRow(url) {
    const link = prLink(url);
    if (!link) return null;
    const r = el('div', 'row pr');
    r.append(el('span', 'label', 'PR'));
    const m = el('span', 'meta');
    m.append(link);
    r.append(m);
    return r;
  }
  function renderWork() {
    const box = $('work');
    const groups = state?.groups ?? [];
    box.replaceChildren();
    if (!groups.length) {
      box.append(el('p', 'empty', "No sessions yet. Set FLEET_URL in ~/.claude/settings.json env to this board's address, then start a Claude Code session."));
      return;
    }
    for (const g of groups) {
      const gEl = el('div', 'group');
      const head = el('div', 'group-head', g.name || baseName(g.cwd));
      head.title = g.cwd || '';
      head.append(el('span', 'path mono', g.cwd || ''));
      gEl.append(head);
      for (const s of g.sessions ?? []) {
        gEl.append(sessionRow(s));
        for (const a of s.agents ?? []) gEl.append(agentRow(a));
        for (const u of s.prUrls ?? []) add(gEl, prRow(u));
      }
      box.append(gEl);
    }
  }

  // ---------- drawer ----------
  function findSel() {
    if (!sel || !state) return null;
    for (const g of state.groups ?? []) {
      for (const s of g.sessions ?? []) {
        if (sel.kind === 'session' && s.id === sel.id) return { session: s };
        for (const a of s.agents ?? []) if (sel.kind === 'agent' && a.id === sel.id) return { session: s, agent: a };
      }
    }
    return null;
  }
  const kv = (dl, k, v) => {
    if (v === null || v === undefined || v === '') return;
    dl.append(el('dt', null, k));
    const dd = el('dd');
    if (v instanceof Node) dd.append(v); else dd.textContent = String(v);
    dl.append(dd);
  };
  const section = (parent, title) => { parent.append(el('h4', null, title)); };

  function closeDrawer() { sel = null; renderAll(); }
  function focusDrawer() { const c = $('drawer').querySelector('.close'); if (c) c.focus(); }

  async function loadRun(runId, key) {
    const cached = runCache.get(runId);
    if (cached && cached.key === key) return;
    runCache.set(runId, { key, data: cached?.data ?? null, error: null, loading: true });
    try {
      const res = await fetch('/api/runs/' + encodeURIComponent(runId));
      if (!res.ok) throw new Error('HTTP ' + res.status);
      runCache.set(runId, { key, data: await res.json(), error: null });
    } catch (e) {
      runCache.set(runId, { key, data: cached?.data ?? null, error: String(e.message || e) });
    }
    renderDrawer();
  }
  async function loadText(url) {
    openText.add(url);
    if (!textCache.has(url)) {
      textCache.set(url, 'loading…');
      renderDrawer();
      try {
        const res = await fetch(url);
        textCache.set(url, res.ok ? await res.text() : 'HTTP ' + res.status);
      } catch (e) {
        textCache.set(url, 'error: ' + (e.message || e));
      }
    }
    renderDrawer();
  }

  function textButton(parent, label, url) {
    const b = el('button', 'btn', label);
    b.type = 'button';
    b.addEventListener('click', () => {
      if (openText.has(url)) { openText.delete(url); renderDrawer(); } else loadText(url);
    });
    parent.append(b);
  }
  function textBlock(parent, url) {
    if (openText.has(url)) parent.append(el('pre', 'text', textCache.get(url) ?? ''));
  }
  function agentTexts(parent, runId, ra) {
    const holder = el('div');
    const bar = el('div', 'run-agent');
    bar.append(statusBadge(ra.status), el('span', null, ra.description || ra.agent || '(agent)'));
    if (ra.costUsd > 0) bar.append(el('span', 'badge cost-b', fmtUsd(ra.costUsd)));
    const base = '/api/runs/' + encodeURIComponent(runId) + '/text/';
    const urls = [];
    if (ra.hasBrief) { const u = base + 'brief/' + ra.seq; textButton(bar, 'BRIEF', u); urls.push(u); }
    if (ra.hasResult) { const u = base + 'result/' + ra.resultSeq; textButton(bar, 'RESULT', u); urls.push(u); }
    holder.append(bar);
    for (const u of urls) textBlock(holder, u);
    parent.append(holder);
  }
  function treeList(nodes) {
    const ul = el('ul', 'tree');
    for (const n of nodes ?? []) {
      const li = el('li');
      li.append(el('span', 'seq', '#' + n.seq + ' '), el('span', 'kind', n.kind), ' — ' + (n.summary ?? ''));
      if (n.children?.length) li.append(treeList(n.children));
      ul.append(li);
    }
    return ul;
  }
  function runBlock(parent, runId, onlyToolUseId) {
    const box = el('div', 'run');
    box.append(el('div', 'run-head', 'RUN ' + runId));
    const c = runCache.get(runId);
    if (!c) { box.append(el('p', 'hint', 'loading…')); parent.append(box); return; }
    if (c.error) box.append(el('p', 'hint', 'error: ' + c.error));
    const d = c.data;
    if (d) {
      const agents = (d.agents ?? []).filter((a) => !onlyToolUseId || a.toolUseId === onlyToolUseId);
      if (!onlyToolUseId) {
        if (d.tiers?.length) {
          section(box, 'Tier history');
          const ul = el('ul', 'tree');
          for (const t of d.tiers) ul.append(el('li', null, 'T' + t.tier + ' · ' + fmtTime(t.ts) + (t.note ? ' — ' + t.note : '')));
          box.append(ul);
        }
        if (d.decisions?.length) {
          section(box, 'Decisions');
          const ul = el('ul', 'tree');
          for (const x of d.decisions) ul.append(el('li', null, x));
          box.append(ul);
        }
        if (d.tree?.length) { section(box, 'Events'); box.append(treeList(d.tree)); }
      }
      if (agents.length) {
        section(box, 'Agents');
        for (const a of agents) agentTexts(box, runId, a);
      }
    }
    parent.append(box);
  }

  function renderDrawer() {
    const dr = $('drawer');
    const hit = findSel();
    if (!hit) {
      if (sel) sel = null;
      dr.hidden = true;
      dr.replaceChildren();
      return;
    }
    const top = dr.scrollTop;
    dr.hidden = false;
    dr.replaceChildren();
    const { session: s, agent: a } = hit;
    const obj = a || s;
    const h = el('h3');
    h.append(statusBadge(obj.status), el('span', 'label', obj.label || obj.id));
    const close = el('button', 'close', '✕');
    close.type = 'button';
    close.title = 'Close (Esc)';
    close.setAttribute('aria-label', 'Close details');
    close.addEventListener('click', closeDrawer);
    h.append(close);
    dr.append(h);

    const dl = el('dl', 'kv');
    if (a) {
      kv(dl, 'Type', a.type);
      kv(dl, 'Model', a.model);
      kv(dl, 'Session', s.label || s.id);
      kv(dl, 'Started', fmtTime(a.startedAt));
      kv(dl, 'Stopped', a.stoppedAt ? fmtTime(a.stoppedAt) : null);
      kv(dl, 'Elapsed', elapsed(a));
      kv(dl, 'Last activity', fmtTime(a.lastTs));
      kv(dl, 'Cost', a.cost?.usd ? fmtUsd(a.cost.usd) : null);
      if (a.cost?.unpriced?.length) kv(dl, 'Unpriced', a.cost.unpriced.join(', '));
      kv(dl, 'Id', a.id);
    } else {
      kv(dl, 'Started', fmtTime(s.startedAt));
      kv(dl, 'Active time', elapsed(s));
      kv(dl, 'Last activity', fmtTime(s.lastTs));
      kv(dl, 'Ended', s.endedAt ? fmtTime(s.endedAt) : null);
      kv(dl, 'Model', s.model);
      if (s.context?.tokens) kv(dl, 'Context', fmtTok(s.context.tokens) + ' tokens · ' + fmtUsd(s.context.turnUsd) + ' per turn');
      kv(dl, 'Agents started', (s.agents ?? []).length);
      kv(dl, 'Id', s.id);
    }
    dr.append(dl);

    if (!a) {
      section(dr, 'Cost');
      const cd = el('dl', 'kv');
      kv(cd, 'Total', fmtUsd(s.cost?.usd));
      if (s.cost?.unpriced?.length) kv(cd, 'Unpriced models', s.cost.unpriced.join(', '));
      for (const x of s.agents ?? []) kv(cd, x.label || x.id, fmtUsd(x.cost?.usd));
      dr.append(cd);
    }
    if (obj.lastMessage) { section(dr, 'Last message'); dr.append(el('div', 'msg', obj.lastMessage)); }
    if (!a) {
      if (s.repos?.length) {
        section(dr, 'Repos');
        const c = el('div', 'chips');
        for (const r of s.repos) c.append(el('span', 'badge chip', baseName(r)));
        dr.append(c);
      }
      const links = (s.prUrls ?? []).map(prLink).filter(Boolean);
      if (links.length) { section(dr, 'PRs'); dr.append(add(el('div', 'chips'), ...links)); }
    }

    const runIds = state?.links?.sessions?.[s.id] ?? s.runIds ?? [];
    const wanted = a ? (a.runId ? [a.runId] : runIds) : runIds;
    if (wanted.length) {
      section(dr, a ? 'Brief & result' : 'Runs');
      for (const runId of wanted) {
        runBlock(dr, runId, a ? a.toolUseId : null);
        loadRun(runId, s.lastTs + ':' + (s.agents ?? []).length);
      }
    }
    dr.scrollTop = top;
  }

  // ---------- render ----------
  function renderAll() {
    const y = window.scrollY;
    renderHeader();
    renderWork();
    renderDrawer();
    window.scrollTo(0, y);
  }
  function setState(s) {
    state = s;
    renderAll();
  }

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && sel) closeDrawer();
  });

  // ---------- live ----------
  function connect() {
    const es = new EventSource('/api/stream');
    es.addEventListener('open', () => setConn('live'));
    es.addEventListener('error', () => setConn(es.readyState === EventSource.CLOSED ? 'offline' : 'reconnecting'));
    es.addEventListener('boot', (e) => {
      try {
        const id = JSON.parse(e.data).bootId;
        if (bootId && id !== bootId) { location.reload(); return; }
        bootId = id;
        setConn('live');
      } catch { /* ignore malformed */ }
    });
    es.addEventListener('state', (e) => { try { setState(JSON.parse(e.data)); } catch { /* ignore */ } });
    import('/prs.js').then((m) => m.init({ getState: () => state, es })).catch(() => {});
  }

  renderMenu();
  renderHeader();
  renderWork();
  fetch('/api/state').then((r) => r.json()).then((s) => { if (!state) setState(s); }).catch(() => setConn('offline'));
  connect();
  setInterval(() => { if (state) renderAll(); }, 10000);
});
