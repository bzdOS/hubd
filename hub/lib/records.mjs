/* records.mjs — hub records: day records, streaks and milestones from the journal and the tasks.
 * The computation is pure (journal entries and a clock/timezone); the one write is publishRecords, the
 * day's line of beaten records. */
import { JOURNAL_NODE, now, parseTs } from './base/env.mjs';
import { badRecordKind, journalEntries } from './core/journal-read.mjs';
import { journalAppend } from './core/journal-write.mjs';
import { loadTasks } from './core/tasks-store.mjs';

/* The journal kind of a published record line. Such a line is the hub speaking about itself: it is
 * counted by no measure, or publishing would add a day's agent and could set the next record. */
export const RECORDS_KIND = 'records';
/* Peer nodes' last lines of a day arrive with the next syncs; the day is read once they had the hour. */
const SETTLE_MS = 60 * 60 * 1000;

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

const countable = (e) => !badRecordKind(e && e.kind);
const kindOf = (e) => String((e && e.kind) || '');

/* Per-day measures from that day's entries and the tasks closed on it. A report of kind "done" is a word about
 * a turn, several to a task, and closes nothing: tasks are counted from the tasks. */
function buildDays(entries, { project, tasks = [] } = {}) {
  const closings = tasks.filter(t => t && t.status === 'done' && t.done).map(t => ({ ts: t.done, project: t.project, closes: true }));
  const proj = project ? String(project) : null;
  const byDay = new Map(); // day -> measure accumulators
  const milestoneEvents = []; // countable entries in scan order, for milestone walk
  for (const e of [...entries, ...closings]) {
    if (!e || !e.ts || kindOf(e) === RECORDS_KIND) continue;
    if (proj && e.project !== proj) continue;
    const ms = entryMs(e);
    if (ms == null) continue;
    const day = localDay(ms);
    let m = byDay.get(day);
    if (!m) { m = { agents: new Set(), byHour: new Map(), closed: 0, accepted: 0, decisions: 0, blocked: 0 }; byDay.set(day, m); }
    if (!countable(e)) continue;
    const ag = e.agent ? String(e.agent) : '';
    if (ag) {
      m.agents.add(ag);
      const h = localHour(ms);
      let s = m.byHour.get(h); if (!s) { s = new Set(); m.byHour.set(h, s); }
      s.add(ag);
    }
    const k = kindOf(e);
    if (e.closes) m.closed++;
    else if (k === 'verdict' && e.verdict === 'accept') m.accepted++;
    else if (k === 'decision') m.decisions++;
    else if (k === 'blocked') m.blocked++;
    milestoneEvents.push({ ms, day, closes: !!e.closes, agent: ag, ts: e.ts || '' });
  }
  const days = [...byDay.keys()].sort();
  const measures = new Map();
  for (const d of days) {
    const m = byDay.get(d);
    let agentsHour = 0;
    for (const s of m.byHour.values()) if (s.size > agentsHour) agentsHour = s.size;
    measures.set(d, { agents: m.agents.size, agents_hour: agentsHour, closed: m.closed, accepted: m.accepted, decisions: m.decisions, blocked: m.blocked });
  }
  return { days, measures, milestoneEvents };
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
  { id: 'agents',      title: { en: 'Agents writing', ru: '\u0410\u0433\u0435\u043D\u0442\u043E\u0432 \u043F\u0438\u0441\u0430\u043B\u043E' }, unit: 'agents', of: 'day' },
  { id: 'agents_hour', title: { en: 'Agents in one hour', ru: '\u0410\u0433\u0435\u043D\u0442\u043E\u0432 \u0437\u0430 \u0447\u0430\u0441' }, unit: 'agents', of: 'day' },
  { id: 'closed',      title: { en: 'Tasks closed', ru: '\u0417\u0430\u0434\u0430\u0447 \u0437\u0430\u043A\u0440\u044B\u0442\u043E' }, unit: 'tasks', of: 'day' },
  { id: 'accepted',    title: { en: 'Works accepted', ru: '\u0420\u0430\u0431\u043E\u0442 \u043F\u0440\u0438\u043D\u044F\u0442\u043E' }, unit: 'works', of: 'day' },
  { id: 'decisions',   title: { en: 'Decisions', ru: '\u0420\u0435\u0448\u0435\u043D\u0438\u0439' }, unit: 'decisions', of: 'day' },
  { id: 'closed_streak', title: { en: 'Days in a row with closed tasks', ru: '\u0414\u043D\u0435\u0439 \u043F\u043E\u0434\u0440\u044F\u0434 \u0441 \u0437\u0430\u043A\u0440\u044B\u0442\u044B\u043C\u0438 \u0437\u0430\u0434\u0430\u0447\u0430\u043C\u0438' }, unit: 'days', of: 'streak' },
  { id: 'no_blocked_streak', title: { en: 'Days in a row without blocked', ru: '\u0414\u043D\u0435\u0439 \u043F\u043E\u0434\u0440\u044F\u0434 \u0431\u0435\u0437 \u0431\u043B\u043E\u043A\u0438\u0440\u043E\u0432\u043E\u043A' }, unit: 'days', of: 'streak' },
];

function milestonesOf(milestoneEvents) {
  const list = [...milestoneEvents].sort((a, b) => a.ms - b.ms || String(a.ts).localeCompare(String(b.ts)));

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
  for (const e of list) {
    if (e.closes) {
      closedTotal++;
      while (nextClosed != null && closedTotal >= nextClosed) {
        out.push({ id: `closed_${nextClosed}`, title: { en: 'Tasks closed total', ru: '\u0417\u0430\u043A\u0440\u044B\u0442\u043E \u0437\u0430\u0434\u0430\u0447 \u0432\u0441\u0435\u0433\u043E' }, value: nextClosed, unit: 'tasks', day: e.day, total: closedTotal });
        nextClosed = nextTh(nextClosed);
      }
    }
    const ag = e.agent;
    if (ag && !agentsSeen.has(ag)) {
      agentsSeen.add(ag);
      const n = agentsSeen.size;
      while (nextAgents != null && n >= nextAgents) {
        out.push({ id: `agents_total_${nextAgents}`, title: { en: 'Different agents total', ru: '\u0420\u0430\u0437\u043D\u044B\u0445 \u0430\u0433\u0435\u043D\u0442\u043E\u0432 \u0432\u0441\u0435\u0433\u043E' }, value: nextAgents, unit: 'agents', day: e.day, total: n });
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

/* `record`: more than on any day before; `previous`: the best of those days. A later day may have beaten it
 * since: `best`, `rank`. */
export function computeRecords(entries, { day, project, nowMs, tasks } = {}) {
  const targetDay = day ? String(day) : localDay(nowMs == null ? Date.now() : nowMs);
  const { days, measures, milestoneEvents } = buildDays(entries, { project, tasks });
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
      const prevBest = bestStreak(measures, days.filter(d => d < targetDay), pred);
      return {
        id: def.id, title: def.title, unit: def.unit, of: def.of,
        value,
        best: { value: best.value, day: best.day },
        previous: { value: prevBest.value, day: prevBest.day },
        rank: greater + 1,
        record: value > 0 && value > prevBest.value,
      };
    }
    const value = today[def.id] || 0;
    const best = bestDay(measures, def.id);
    const prevBest = bestDay(new Map([...measures].filter(([d]) => d < targetDay)), def.id);
    return {
      id: def.id, title: def.title, unit: def.unit, of: def.of,
      value,
      best: { value: best.value, day: best.day },
      previous: { value: prevBest.value, day: prevBest.day },
      rank: rankOf(measures, def.id, value),
      record: value > 0 && value > prevBest.value,
    };
  });

  const milestones = milestonesOf(milestoneEvents);
  return { day: targetDay, measures: items, milestones };
}

export function runRecords(a = {}) {
  const day = a.day ? String(a.day) : undefined;
  const project = a.project ? String(a.project) : undefined;
  const nowMs = a.nowMs;
  const all = [...journalEntries()];
  return { ok: true, ...computeRecords(all, { day, project, nowMs, tasks: loadTasks().tasks }) };
}

function recordsText(day, fresh) {
  const said = fresh.map(m => `${m.title.en.toLowerCase()} ${m.value} (before: ${m.previous.value}, ${m.previous.day})`);
  return `${fresh.length > 1 ? 'Records' : 'Record'} of ${day}: ${said.join('; ')}`;
}

/* One journal line about the last completed day: the measures that beat an earlier day's best (a first
 * value beats nothing), each (day, measure) once, whichever node asked before. Writes nothing when there
 * is none. */
export function publishRecords({ nowMs } = {}) {
  const day = dayAdd(localDay((nowMs == null ? Date.now() : nowMs) - SETTLE_MS), -1);
  const all = [...journalEntries()];
  const { measures } = computeRecords(all, { day, tasks: loadTasks().tasks });
  const told = new Set(all.filter(e => e && e.kind === RECORDS_KIND && e.day === day && Array.isArray(e.records))
    .flatMap(e => e.records.map(x => x && x.id)));
  const fresh = measures.filter(m => m.record && m.previous.day && !told.has(m.id));
  if (!fresh.length) return { day, entry: null };
  const entry = {
    ts: now(), project: 'general', agent: `records@${JOURNAL_NODE}`, kind: RECORDS_KIND,
    text: recordsText(day, fresh), day,
    records: fresh.map(m => ({ id: m.id, value: m.value, previous: m.previous.value, previousDay: m.previous.day })),
  };
  journalAppend(entry);
  return { day, entry };
}

export function formatRecordsHuman(r) {
  const lines = [r.day];
  for (const m of r.measures) {
    const name = m.title.en;
    const best = m.best || { value: 0, day: null };
    const prev = m.previous || { value: 0, day: null };
    if (m.record) {
      lines.push(`${name}: ${m.value} ${m.unit} — record, ${prev.day ? `before it ${prev.value} (${prev.day})` : 'the first'}`);
    } else if (best.value > 0) {
      lines.push(`${name}: ${m.value} ${m.unit} — place ${m.rank}, best ${best.value} (${best.day || '—'})`);
    } else {
      lines.push(`${name}: ${m.value} ${m.unit} — no record yet`);
    }
  }
  if (r.milestones && r.milestones.length) {
    lines.push(`milestones: ${r.milestones.map(x => `${x.title.en} ${x.value} (${x.day})`).join('; ')}`);
  }
  return lines.join('\n');
}
