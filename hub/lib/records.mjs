/* records.mjs — hub records: day records, streaks and milestones from the journal.
 * Read-only. Pure computation from journal entries and a clock/timezone; no writes. */
import { parseTs } from './base/env.mjs';
import { journalEntries } from './core/journal-read.mjs';

/* Local calendar day (YYYY-MM-DD) and hour (0-23) in the machine's timezone — not UTC. */
function localDay(ms) {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}
function localHour(ms) { return new Date(ms).getHours(); }

function dayAdd(day, n) {
  const [y, m, d] = day.split('-').map(Number);
  const t = new Date(y, m - 1, d, 12, 0, 0, 0); // noon local to survive DST edges
  t.setDate(t.getDate() + n);
  return localDay(t.getTime());
}

function entryMs(e) {
  const t = parseTs(e && e.ts).getTime();
  return Number.isFinite(t) ? t : null;
}

/* Bad kind names are refused at report admission and ignored in measures (never poison counts). */
export function badRecordKind(kind) {
  if (kind == null || kind === '') return null;
  const s = String(kind);
  if (/[\n\r<>]/.test(s)) return 'kind must not contain a newline or "<" / ">"';
  if (s.length > 24) return `kind is ${s.length} chars, 24 at most`;
  return null;
}
const countable = (e) => !badRecordKind(e && e.kind);
const kindOf = (e) => String((e && e.kind) || '');

/* Per-day measures from that day's entries. */
function dayMeasures(entries) {
  const agents = new Set();
  const byHour = new Map(); // hour -> Set(agent)
  let closed = 0, accepted = 0, decisions = 0, blocked = 0;
  for (const e of entries) {
    if (!countable(e)) continue;
    const ag = e.agent ? String(e.agent) : '';
    const ms = entryMs(e);
    if (ag) {
      agents.add(ag);
      if (ms != null) {
        const h = localHour(ms);
        let s = byHour.get(h); if (!s) { s = new Set(); byHour.set(h, s); }
        s.add(ag);
      }
    }
    const k = kindOf(e);
    if (k === 'done') closed++;
    else if (k === 'verdict' && e.verdict === 'accept') accepted++;
    else if (k === 'decision') decisions++;
    else if (k === 'blocked') blocked++;
  }
  let agentsHour = 0;
  for (const s of byHour.values()) if (s.size > agentsHour) agentsHour = s.size;
  return { agents: agents.size, agents_hour: agentsHour, closed, accepted, decisions, blocked };
}

function buildDays(entries, { project } = {}) {
  const byDay = new Map();
  const proj = project ? String(project) : null;
  for (const e of entries) {
    if (!e || !e.ts) continue;
    if (proj && e.project !== proj) continue;
    const ms = entryMs(e);
    if (ms == null) continue;
    const day = localDay(ms);
    let a = byDay.get(day); if (!a) { a = []; byDay.set(day, a); }
    a.push(e);
  }
  const days = [...byDay.keys()].sort();
  const measures = new Map();
  for (const d of days) measures.set(d, dayMeasures(byDay.get(d)));
  return { days, measures };
}

function zero() { return { agents: 0, agents_hour: 0, closed: 0, accepted: 0, decisions: 0, blocked: 0 }; }

function streakEnding(measures, endDay, pred) {
  let n = 0;
  let cur = endDay;
  for (let i = 0; i < 200000; i++) {
    const has = measures.has(cur);
    const m = measures.get(cur) || zero();
    if (!pred(m, has)) break;
    n++;
    cur = dayAdd(cur, -1);
  }
  return n;
}

function bestDay(measures, field) {
  let best = { value: 0, day: null };
  for (const [day, m] of measures) {
    const v = m[field] || 0;
    if (v > best.value || (v === best.value && best.day != null && day < best.day) || (v > 0 && best.day == null)) best = { value: v, day };
  }
  return best;
}
function rankOf(measures, field, value) {
  let greater = 0;
  for (const m of measures.values()) if ((m[field] || 0) > value) greater++;
  return greater + 1;
}

const DEFS = [
  { id: 'agents',      title: { en: 'Agents writing', ru: 'Agents writing' }, unit: 'agents', of: 'day' },
  { id: 'agents_hour', title: { en: 'Agents in one hour', ru: 'Agents in one hour' }, unit: 'agents', of: 'day' },
  { id: 'closed',      title: { en: 'Tasks closed', ru: 'Tasks closed' }, unit: 'tasks', of: 'day' },
  { id: 'accepted',    title: { en: 'Works accepted', ru: 'Works accepted' }, unit: 'works', of: 'day' },
  { id: 'decisions',   title: { en: 'Decisions', ru: 'Decisions' }, unit: 'decisions', of: 'day' },
  { id: 'closed_streak', title: { en: 'Days in a row with closed tasks', ru: 'Days in a row with closed tasks' }, unit: 'days', of: 'streak' },
  { id: 'no_blocked_streak', title: { en: 'Days in a row without blocked', ru: 'Days in a row without blocked' }, unit: 'days', of: 'streak' },
];

function milestonesOf(entries, { project } = {}) {
  const proj = project ? String(project) : null;
  const list = [];
  for (const e of entries) {
    if (!e || !e.ts) continue;
    if (proj && e.project !== proj) continue;
    const ms = entryMs(e);
    if (ms == null) continue;
    if (!countable(e)) continue;
    list.push({ e, ms, day: localDay(ms) });
  }
  list.sort((a, b) => a.ms - b.ms || String(a.e.ts || '').localeCompare(String(b.e.ts || '')));

  const thresholds = [];
  for (let p = 0; p <= 9; p++) {
    const base = Math.pow(10, p);
    for (const m of [1, 2, 5]) { const v = m * base; if (v >= 1) thresholds.push(v); }
  }
  thresholds.sort((a, b) => a - b);
  const nextTh = (n) => { for (const t of thresholds) if (n < t) return t; return null; };

  const out = [];
  let closedTotal = 0;
  const agentsSeen = new Set();
  let nextClosed = nextTh(0);
  let nextAgents = nextTh(0);
  for (const { e, day } of list) {
    const k = kindOf(e);
    if (k === 'done') {
      closedTotal++;
      while (nextClosed != null && closedTotal >= nextClosed) {
        out.push({ id: `closed_${nextClosed}`, title: { en: 'Tasks closed total', ru: 'Tasks closed total' }, value: nextClosed, unit: 'tasks', day, total: closedTotal });
        nextClosed = nextTh(nextClosed);
      }
    }
    const ag = e.agent ? String(e.agent) : '';
    if (ag && !agentsSeen.has(ag)) {
      agentsSeen.add(ag);
      const n = agentsSeen.size;
      while (nextAgents != null && n >= nextAgents) {
        out.push({ id: `agents_total_${nextAgents}`, title: { en: 'Different agents total', ru: 'Different agents total' }, value: nextAgents, unit: 'agents', day, total: n });
        nextAgents = nextTh(nextAgents);
      }
    }
  }
  const seen = new Set();
  return out.filter(m => { if (seen.has(m.id)) return false; seen.add(m.id); return true; });
}

function bestStreak(measures, days, pred) {
  let best = { value: 0, day: null };
  for (const d of days) {
    const v = streakEnding(measures, d, pred);
    if (v > best.value || (v === best.value && best.day != null && d < best.day) || (v > 0 && best.day == null)) best = { value: v, day: d };
  }
  return best;
}

export function computeRecords(entries, { day, project, nowMs } = {}) {
  const targetDay = day ? String(day) : localDay(nowMs == null ? Date.now() : nowMs);
  const { days, measures } = buildDays(entries, { project });
  const today = measures.get(targetDay) || zero();

  const items = DEFS.map(def => {
    if (def.of === 'streak') {
      const pred = def.id === 'closed_streak'
        ? (m) => (m.closed || 0) > 0
        : (m, has) => has && (m.blocked || 0) === 0;
      const value = streakEnding(measures, targetDay, pred);
      const best = bestStreak(measures, [...new Set([...days, targetDay])].sort(), pred);
      // rank: how many candidate end-days have strictly greater streak
      let greater = 0;
      const candidates = new Set([...days, targetDay]);
      for (const d of candidates) { if (streakEnding(measures, d, pred) > value) greater++; }
      const prevBest = bestStreak(measures, [...days].filter(d => d !== targetDay).sort(), pred);
      return {
        id: def.id, title: def.title, unit: def.unit, of: def.of,
        value,
        best: { value: best.value, day: best.day },
        rank: greater + 1,
        record: value > 0 && value > prevBest.value,
      };
    }
    const value = today[def.id] || 0;
    const best = bestDay(measures, def.id);
    const prevBest = bestDay(new Map([...measures].filter(([d]) => d !== targetDay)), def.id);
    return {
      id: def.id, title: def.title, unit: def.unit, of: def.of,
      value,
      best: { value: best.value, day: best.day },
      rank: rankOf(measures, def.id, value),
      record: value > 0 && value > prevBest.value,
    };
  });

  const milestones = milestonesOf(entries, { project });
  return { day: targetDay, measures: items, milestones };
}

export function runRecords(a = {}) {
  const day = a.day ? String(a.day) : undefined;
  const project = a.project ? String(a.project) : undefined;
  const nowMs = a.nowMs;
  const all = [...journalEntries()];
  return { ok: true, ...computeRecords(all, { day, project, nowMs }) };
}

export function formatRecordsHuman(r) {
  const lines = [];
  for (const m of r.measures) {
    const name = m.title.en;
    const best = m.best || { value: 0, day: null };
    if (m.record) {
      lines.push(`${name}: today ${m.value} ${m.unit} — record, previous ${best.value} (${best.day || '—'})`);
    } else if (best.value > 0) {
      lines.push(`${name}: today ${m.value} ${m.unit} — place ${m.rank}, best ${best.value} (${best.day || '—'})`);
    } else {
      lines.push(`${name}: today ${m.value} ${m.unit} — no record yet`);
    }
  }
  if (r.milestones && r.milestones.length) {
    lines.push(`milestones: ${r.milestones.map(x => `${x.title.en} ${x.value} (${x.day})`).join('; ')}`);
  }
  return lines.join('\n');
}
