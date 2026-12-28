/**
 * duty-list.mjs — the duty list: what the duty role should look at, as pure data.
 *
 * Pure: (tasks, letters, time) -> rows of three kinds. No hub reads, no clock reads.
 * The caller passes time (ms or ISO/string). Age is from the first letter or the last
 * movement and is not reset on forward (duty.md): a row carries its age so the caller
 * can show it, and ordering uses it.
 *
 * Kinds (duty.md):
 *   mail       — a letter with no answer
 *   unowned    — a task with no one to do it
 *   stuck      — a ready task with no movement for 3 days
 *   needs-links — a task whose dependencies were not reviewed (or the text changed after)
 *
 * Order: owner letters -> tasks that hold the most others -> rest by age.
 * Per pass the caller limits (default 10). Each row carries ready commands for outcomes.
 */
import { textMark } from './prep.mjs';

const DAY = 86400000;
const STUCK_DAYS = 3;

const ms = (v) => {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  const t = Date.parse(String(v ?? ''));
  return Number.isFinite(t) ? t : NaN;
};

const ageMs = (since, now) => {
  const a = ms(since), b = ms(now);
  return Number.isFinite(a) && Number.isFinite(b) && b >= a ? b - a : NaN;
};

const ageDays = (since, now) => {
  const a = ageMs(since, now);
  return Number.isFinite(a) ? Math.floor(a / DAY) : null;
};

const fmtAge = (since, now) => {
  const a = ageMs(since, now);
  if (!Number.isFinite(a)) return null;
  const d = Math.floor(a / DAY);
  if (d > 0) return d + 'd';
  const h = Math.floor(a / 3600000);
  if (h > 0) return h + 'h';
  return Math.max(0, Math.floor(a / 60000)) + 'm';
};

const open = (t) => t && t.status === 'open';
const idOf = (t) => String(t?.id ?? '');
const textOf = (t) => String(t?.text || '').replace(/\s+/g, ' ').trim();

const lastMovedAt = (t) => t?.lastMoved || t?.updated || t?.created || null;

const blockersOpen = (t, byId) => (Array.isArray(t?.depends_on) ? t.depends_on : [])
  .map(d => byId.get(String(d)))
  .filter(x => x && x.status === 'open');

const ready = (t, byId) => open(t) && !t?.pausedBy && !t?.review?.held && !t?.waits && blockersOpen(t, byId).length === 0;

const holdsCount = (tasks) => {
  const n = new Map();
  for (const t of tasks || []) {
    if (!open(t)) continue;
    for (const d of (Array.isArray(t.depends_on) ? t.depends_on : [])) {
      const k = String(d);
      n.set(k, (n.get(k) || 0) + 1);
    }
  }
  return n;
};

function linksReviewed(t) {
  const l = t && t.links;
  if (!l || typeof l !== 'object') return false;
  const mark = typeof l.mark === 'string' ? l.mark : null;
  if (!mark) return false;
  return mark === textMark(t.text);
}

function mailRows(letters, now) {
  const out = [];
  for (const m of Array.isArray(letters) ? letters : []) {
    if (!m || m.answered) continue;
    const from = m.from || m.sender || null;
    const owner = !!(m.owner || (from && String(from).toLowerCase() === 'owner'));
    const since = m.firstTs || m.first_ts || m.ts || m.at || null;
    const role = m.role || m.queue || m.to || null;
    const subject = String(m.subject || m.text || '').replace(/\s+/g, ' ').trim().slice(0, 120);
    out.push({
      kind: 'mail',
      owner,
      role,
      from,
      since,
      age: fmtAge(since, now),
      ageMs: ageMs(since, now),
      subject,
      id: m.id || null,
      task: m.task || null,
      holds: 0,
      outcomes: [
        role ? `hub queue send ${role} "<answer>" --from <you>` : null,
        role && m.id ? `hub queue forward ${m.id} ${role} --from <you>` : null,
      ].filter(Boolean),
    });
  }
  return out;
}

function taskRows(tasks, now) {
  const list = Array.isArray(tasks) ? tasks : [];
  const byId = new Map(list.map(t => [idOf(t), t]));
  const holds = holdsCount(list);
  const out = [];

  for (const t of list) {
    if (!open(t)) continue;
    const tid = idOf(t);
    const base = {
      id: tid,
      project: t.project || null,
      assignee: t.assignee || null,
      text: textOf(t).slice(0, 120),
      holds: holds.get(tid) || 0,
    };

    const assigneeOff = !!t.assigneeOff;
    const noAssignee = !t.assignee || !String(t.assignee).trim();
    if (noAssignee || assigneeOff) {
      const since = lastMovedAt(t);
      out.push({
        ...base,
        kind: 'unowned',
        reason: noAssignee ? 'no assignee' : 'assignee off',
        since,
        age: fmtAge(since, now),
        ageMs: ageMs(since, now),
        outcomes: [
          `hub task update ${tid} --assignee <role> --by <you>`,
          `hub queue send <project-head> "assign #${tid}" --from <you> --task ${tid}`,
        ],
      });
    }

    const since = lastMovedAt(t);
    const days = ageDays(since, now);
    if (ready(t, byId) && days != null && days >= STUCK_DAYS) {
      out.push({
        ...base,
        kind: 'stuck',
        reason: `ready, no movement ${days}d`,
        since,
        age: fmtAge(since, now),
        ageMs: ageMs(since, now),
        outcomes: [
          `hub task update ${tid} --status done --why "<what was checked>" --by <you>`,
          `hub task update ${tid} --needs <ids> --by <you>`,
          `hub queue send ${t.assignee || '<role>'} "status of #${tid}?" --from <you> --task ${tid}`,
          `hub queue send <project-head> "return #${tid}" --from <you> --task ${tid}`,
        ],
      });
    }

    if (!linksReviewed(t)) {
      out.push({
        ...base,
        kind: 'needs-links',
        reason: t.links ? 'text changed after links review' : 'links not reviewed',
        since: lastMovedAt(t),
        age: fmtAge(since, now),
        ageMs: ageMs(since, now),
        outcomes: [
          `hub task linked ${tid} --by <you>`,
          `hub task update ${tid} --needs <ids> --by <you>`,
        ],
      });
    }
  }
  return out;
}

function cmpRows(a, b) {
  // owner letters first
  const am = a.kind === 'mail', bm = b.kind === 'mail';
  if (am !== bm) return am ? -1 : 1;
  if (am && bm) {
    if (!!a.owner !== !!b.owner) return a.owner ? -1 : 1;
    return (b.ageMs || 0) - (a.ageMs || 0);
  }
  // tasks that hold most others
  if ((b.holds || 0) !== (a.holds || 0)) return (b.holds || 0) - (a.holds || 0);
  // rest by age (older first; unknown age last)
  const aa = Number.isFinite(a.ageMs) ? a.ageMs : -1;
  const ba = Number.isFinite(b.ageMs) ? b.ageMs : -1;
  if (ba !== aa) return ba - aa;
  return String(a.id || '').localeCompare(String(b.id || ''));
}

/**
 * Build the duty list.
 * @param {object[]} tasks   task objects (open/done). May carry lastMoved/assigneeOff.
 * @param {object[]} letters letters with no answer; empty array placeholder is fine.
 * @param {number|string|Date} time  now
 * @param {object} [opts]
 * @param {number} [opts.limit=10]
 * @returns {{ rows: object[], total: number, counts: object, oldestAge: string|null, now: string|null }}
 */
export function dutyList(tasks, letters, time, opts = {}) {
  const now = Number.isFinite(ms(time)) ? ms(time) : Date.now();
  const rows = [...mailRows(letters, now), ...taskRows(tasks, now)].sort(cmpRows);
  const limit = Math.max(1, parseInt(opts.limit, 10) || 10);
  const counts = { mail: 0, unowned: 0, stuck: 0, needsLinks: 0 };
  for (const r of rows) {
    if (r.kind === 'mail') counts.mail++;
    else if (r.kind === 'unowned') counts.unowned++;
    else if (r.kind === 'stuck') counts.stuck++;
    else if (r.kind === 'needs-links') counts.needsLinks++;
  }
  const oldest = rows.reduce((m, r) => (Number.isFinite(r.ageMs) && r.ageMs > m ? r.ageMs : m), -1);
  const oldestAge = oldest >= 0 ? fmtAge(now - oldest, now) : null;
  return {
    now: new Date(now).toISOString(),
    total: rows.length,
    oldestAge,
    counts,
    rows: rows.slice(0, limit),
  };
}
