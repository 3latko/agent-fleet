// Feed of PR events worth a look: a human reviewed my PR, someone asked me to review, a re-request,
// or new commits since my review. Kept in <home>/feed.json (0600) next to the last snapshot, so
// the same event is never added twice and the first update ever is silent.
import { execFile } from 'node:child_process';
import { readFileSync, writeFileSync, renameSync, chmodSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { SECRET_FILE_MODE } from '../../lib/paths.mjs';

export const MAX_ITEMS = 100;
export const MAX_BANNERS = 3;
const BANNER_TITLE = 'Agent Fleet';
const arr = (x) => (Array.isArray(x) ? x : []);

function snapOf(pr) {
  const reviewers = {};
  for (const r of arr(pr.reviewers)) if (r?.login) reviewers[r.login] = r.state ?? '';
  return {
    headSha: pr.headSha ?? null,
    reviewers,
    requestedMe: !!pr.requested?.me,
    rereq: !!pr.isRereviewRequested,
    newCommits: !!pr.newCommitsSinceMyReview,
  };
}

function bannerText(item) {
  const what = { review: 'reviewed', request: 'asked for your review of', rerequest: 'asked for a re-review of', new_commits: 'pushed new commits to' }[item.kind];
  const who = item.actor || 'Someone';
  return item.kind === 'review' ? `${who} reviewed ${item.key}` : `${who} ${what} ${item.key}`;
}

// exec(cmd, args): injectable for tests. platform: forces the darwin check in tests.
export function createFeed({ home, now = Date.now, notify = false, exec, platform = process.platform } = {}) {
  const file = join(home, 'feed.json');
  const run = exec ?? ((cmd, args) => execFile(cmd, args, { timeout: 5000 }, () => {}));
  let data = { snapshot: null, items: [] };
  try {
    const stored = JSON.parse(readFileSync(file, 'utf8'));
    if (stored && typeof stored === 'object') {
      data = { snapshot: stored.snapshot && typeof stored.snapshot === 'object' ? stored.snapshot : null, items: arr(stored.items) };
    }
  } catch {
    // no feed yet
  }

  function save() {
    const tmp = `${file}.${process.pid}.tmp`;
    try {
      mkdirSync(home, { recursive: true, mode: 0o700 });
      writeFileSync(tmp, JSON.stringify(data), { mode: SECRET_FILE_MODE });
      chmodSync(tmp, SECRET_FILE_MODE);
      renameSync(tmp, file);
    } catch {
      rmSync(tmp, { force: true });
    }
  }

  function banners(items) {
    if (!notify || platform !== 'darwin' || !items.length) return;
    const show = (text) => {
      try {
        // The text goes in argv, never into the script, so a PR title cannot inject AppleScript.
        run('osascript', ['-e', 'on run argv', '-e', 'display notification (item 1 of argv) with title (item 2 of argv)', '-e', 'end run', '--', text, BANNER_TITLE]);
      } catch {
        // a banner is best effort
      }
    };
    for (const item of items.slice(0, MAX_BANNERS)) show(bannerText(item));
    if (items.length > MAX_BANNERS) show(`and ${items.length - MAX_BANNERS} more`);
  }

  return {
    // prs: summarized PRs. Returns the items this update added (newest first).
    update(prs) {
      const next = {};
      const found = [];
      const ts = now();
      const add = (kind, pr, actor, extra) =>
        found.push({ id: `${pr.key}|${kind}|${extra}`, ts, kind, key: pr.key, url: pr.url, title: pr.title, actor: actor ?? null, read: false });
      for (const pr of arr(prs)) {
        if (!pr?.key) continue;
        const cur = snapOf(pr);
        next[pr.key] = cur;
        if (!data.snapshot) continue;
        const prev = data.snapshot[pr.key];
        const author = pr.author?.login;
        if (pr.myRole === 'author' && prev) {
          for (const r of arr(pr.reviewers)) {
            if (r?.login && prev.reviewers[r.login] !== r.state) add('review', pr, r.login, `${r.login}:${r.state}:${pr.headSha}`);
          }
        }
        if (pr.myRole !== 'author' && !pr.isDraft) {
          if (pr.isRereviewRequested) {
            if (!prev?.rereq) add('rerequest', pr, author, pr.headSha);
          } else if (pr.requested?.me && !prev?.requestedMe) {
            add('request', pr, author, pr.headSha);
          }
          if (cur.newCommits && (!prev?.newCommits || prev.headSha !== cur.headSha)) add('new_commits', pr, author, pr.headSha);
        }
      }
      const known = new Set(data.items.map((i) => i.id));
      const fresh = [];
      for (const item of found) {
        if (known.has(item.id)) continue;
        known.add(item.id);
        fresh.push(item);
      }
      const silent = !data.snapshot;
      data = { snapshot: next, items: [...fresh, ...data.items].slice(0, MAX_ITEMS) };
      save();
      if (!silent) banners(fresh);
      return fresh;
    },
    list: () => data.items.map((i) => ({ ...i })),
    markRead(ids) {
      const all = ids === 'all';
      const set = new Set(arr(ids));
      for (const i of data.items) if (all || set.has(i.id)) i.read = true;
      save();
    },
    clear() {
      data.items = [];
      save();
    },
  };
}
