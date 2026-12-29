/**
 * journal-read.mjs — the journals and task logs as files: which there are, their entries merged
 * across nodes, the last word per project, and the one append of a task event.
 */
import fs from 'node:fs';
import path from 'node:path';
import { HUB, JOURNAL_NODE, READ_ONLY, TASK_EVENTS, VERSION, onBaseChange, parseTs } from '../base/env.mjs';
import { appendWhole, atomicWrite, coldDir, hubName, readDir, readJson, readText, rotateSegment, shareMode } from '../base/fs.mjs';
import { PERSONAL_DIR } from '../base/personal.mjs';
import { projectSlugSet } from './cards-read.mjs';
import { ensureGitignored, ensureLocalIgnores } from './env-checks.mjs';

let journalLastMemo = null;   // lastJournalByProject's index in this process; a new hub starts it over
onBaseChange(() => { journalLastMemo = null; });

/* ── Tasks (event-sourced) ──
 * Truth lives in append-only per-host logs tasks.<node>.events.jsonl (like the
 * journal): each machine appends only to its own file, so several machines
 * syncing one hub never collide on tasks. tasks.json is a GENERATED CACHE,
 * rebuilt by folding all event files; it is gitignored (runtime, never synced).
 * Events: {ts,node,ev:'add',id,t} · {ts,node,ev:'set',id,patch} · {ts,node,ev:'del',id}
 * · {ts,node,ev:'attempt',id,keyed:'origin',aid,a} · {ts,node,ev:'review',id,keyed:'origin',r}
 * (an external review: r.kind 'need' restates who must rule, 'verdict' is one ruling).
 * The fold is a deterministic reducer (order by ts,node,line) and resolves the
 * one residual hazard — two offline machines minting the same numeric id — by
 * keeping the first and remapping the later add to a fresh id.
 * APPEND-ONLY CONTRACT: these logs only grow. A migration/upgrade MUST append
 * set/backfill events — never rewrite a file or drop fields. The data is
 * intentionally richer than the engine schema (harvest captures fields the tools
 * don't yet surface); an unrecognized field is meaning, not cruft. `hub doctor`
 * flags a non-append-only rewrite. */
// TASK_EVENTS is defined per-base in setHubBase() above.

export function taskEventFiles() {
  return readDir(HUB).filter(f => /^tasks\..+\.events\.jsonl$/.test(f)).sort().map(f => path.join(HUB, f));
}

/* ── Repeated lines in an append-only log ──
 * A synced hub is a git repo, and the natural .gitattributes for append-only logs is
 * `merge=union`: keep both sides of a conflicting hunk instead of stopping to ask. For two
 * machines appending DIFFERENT lines that is exactly right, and it is why a mesh set up that way
 * never produces a sync conflict. What union does NOT do is deduplicate. A line present on both
 * sides survives twice — and the next merge sees the doubled file as one side of the next union,
 * so it compounds. On the hub this was found in, the journal held 27464 lines for 1919 distinct
 * entries, one task log held 5359 events for 519, and single lines appeared up to 33 times.
 *
 * Nothing detects that on its own. Git reports a clean merge, the file is still valid JSONL, every
 * line in it is a line somebody really did write, and append-only was never violated — the log
 * only grew, exactly as promised. Only the COUNTS are wrong, everywhere at once and all agreeing
 * with each other, which reads like corroboration. It is also what fed the 0.9.2 fold bug: union
 * made the replays, the fold minted a task per replay, and 427 tasks read as 1507.
 *
 * The fix belongs in the READER. Not the writer, and not the sync script: shrinking a log on disk
 * would trip the append-only guard in scripts/mesh-sync.sh on every other node, and the events
 * were never wrong — only the view built from them was. Byte-identical lines are indistinguishable
 * to every reader by construction, so keeping the first is lossless in the only sense available
 * here. The cost is real and small, and stating it is the point: two genuinely separate events
 * that serialize identically (same node, same minute, same text) now count once.
 *
 * Dedup is scoped per node log FAMILY — a node's live log plus the month archives journalAppend
 * rotates out — and never across nodes. A journal entry carries no node field, so the file name is
 * the only place that distinction lives; two nodes that happen to write the same line keep both.
 * `hub doctor` reports the inflation via logDuplication(), because serving a corrected number
 * while the files quietly keep the duplicates would be the same lie one level down. */
/* What the dedup keeps of a line: its length and two independent 32-bit hashes, not the line. The
 * set held every line of every journal, 78 MB of strings on a fleet hub, for as long as a read
 * lasted. Two different lines of one node agree on all three about once in 2^64. */
function lineKey(line) {
  let a = 0x811c9dc5, b = 5381;
  for (let i = 0; i < line.length; i++) {
    const c = line.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193);
    b = (Math.imul(b, 33) + c) | 0;
  }
  return line.length.toString(36) + '.' + (a >>> 0).toString(36) + '.' + (b >>> 0).toString(36);
}
/* `beforeMs`: a line whose leading "ts" is older than this is passed over unparsed. A reader with a
 * window filters by entry anyway, and parsing every line of a month only to drop it was most of the
 * cost of a brief. A line whose ts cannot be read there is parsed, as before. */
const LEAD_TS_RE = /^\{"ts":"([^"]{10,25})"/;
export function* readLogEntries(files, nodeOf, beforeMs = -Infinity) {
  const seen = new Map();                       // node family -> keys of the lines already yielded
  for (const f of files) {
    const node = nodeOf(path.basename(f));
    let dup = seen.get(node);
    if (!dup) seen.set(node, dup = new Set());
    const raw = readText(f);
    if (raw === null) continue;
    let idx = 0;
    for (const l of raw.split('\n')) {
      const line = l.trim();
      if (!line) continue;
      if (beforeMs > -Infinity) {
        const m = LEAD_TS_RE.exec(line);
        if (m) { const t = parseTs(m[1]).getTime(); if (t < beforeMs) continue; }
      }
      const key = lineKey(line);
      if (dup.has(key)) continue;
      dup.add(key);
      let e;
      try { e = JSON.parse(line); } catch { continue; }
      yield { e, node, idx: idx++ };
    }
  }
}

/* journal.<node>.jsonl, and the month archives rotated out of it as
 * journal.<node>-<YYYY-MM>[.<n>].jsonl — all one node. */
export const journalNodeOf = (base) => {
  const m = hubName(base).match(/^journal\.(.+)\.jsonl$/);
  if (!m) return '';                                    // legacy single-file journal.jsonl
  return m[1].replace(/-\d{4}-\d{2}(\.\d+)?$/, '');
};
export const taskEventNodeOf = (base) => ((base.match(/^tasks\.(.+)\.events\.jsonl$/) || [])[1] || 'node').replace(/-\d{4}-\d{2}(\.\d+)?$/, '');
/** This node's task event files: its segments (see rotateSegment) and the live log. */
export const ownTaskEventFiles = () => taskEventFiles().filter(f => taskEventNodeOf(path.basename(f)) === JOURNAL_NODE);
/** One event onto this node's task log, the log moved aside first once it is a full segment.
 *  Called under the TASK_EVENTS lock, as every writer of the log is. */
export function appendTaskEvent(ev) {
  rotateSegment(TASK_EVENTS, (ym, n) => path.join(HUB, `tasks.${JOURNAL_NODE}-${ym}${n > 1 ? '.' + n : ''}.events.jsonl`));
  appendWhole(TASK_EVENTS, JSON.stringify(ev) + '\n');
  shareMode(TASK_EVENTS);
}

/* ── Journal ── */
/** The logs named by `re`: the common ones, then those of personal projects (base/personal.mjs). */
const logFiles = (re) => [HUB, path.join(HUB, PERSONAL_DIR)].flatMap(dir => readDir(dir).filter(f => re.test(f)).sort().map(f => path.join(dir, f)));
/** The journal: the segments moved to cold (cold.mjs) first, they are the oldest. */
export const journalFiles = () => {
  const re = /^journal.*\.jsonl$/;
  return [...readDir(coldDir()).filter(f => re.test(f)).sort().map(f => path.join(coldDir(), f)), ...logFiles(re)];
};

/* Reflections, lessons and proposed rules stay on the machine that wrote them (task 387). In the
 * shared journal they were a third of a day's 2000 entries, read by every node and every
 * whatsnew, and what they are for is a role's own loop and its head's digest (hub reflect, the
 * law candidates, recall), which read them here. Gitignored, never mesh-synced, and not a journal
 * file, so whatsnew, brief and the cards do not see them. */
/* What is wrong with the kind of a report, or null. Refused when one is filed; hub records does not count an older one. */
export function badRecordKind(kind) {
  if (kind == null || kind === '') return null;
  const s = String(kind);
  if (/[\n\r<>]/.test(s)) return 'kind must not contain a newline or "<" / ">"';
  if (s.length > 24) return `kind is ${s.length} chars, 24 at most`;
  return null;
}

export const reflectLocalFile = () => path.join(HUB, 'reflect.local.jsonl');
/** The journal's entries and this machine's reflections, since `sinceMs`: what reflection readers read. */
export function* reflectEntries(sinceMs = -Infinity) {
  yield* journalEntries(sinceMs);
  yield* reflectLocalEntries(sinceMs);
}
/** This machine's reflections alone. */
export function* reflectLocalEntries(sinceMs = -Infinity) {
  const text = readText(reflectLocalFile()) ?? '';
  for (const l of text.split('\n')) {
    if (!l) continue;
    let e; try { e = JSON.parse(l); } catch { continue; }
    if (parseTs(e.ts).getTime() >= sinceMs) yield e;
  }
}

/* The card log: what each write did to a card (cardTrace), one file per node, mesh-synced like the
 * journal and NOT a journal file (task 387). As journal entries, card patches and sections were a
 * tenth of a day's entries, read by every whatsnew and brief while saying nothing a reader acts
 * on; the trace still answers "did my write land" (hub log shows it). A handoff, a decision or a
 * report's own entry keeps its trace on itself. */
export const cardLogFile = () => path.join(HUB, `cards.${JOURNAL_NODE}.jsonl`);
/** The card log's entries, of one project or all, since `sinceMs`, oldest first. */
export function cardLogEntries(project = null, { sinceMs = -Infinity, agent = null } = {}) {
  const files = logFiles(/^cards\..+\.jsonl$/);
  const set = project ? projectSlugSet(project) : null;
  const out = [];
  for (const f of files) {
    const text = readText(f) ?? '';
    for (const l of text.split('\n')) {
      if (!l) continue;
      let e; try { e = JSON.parse(l); } catch { continue; }
      if ((!set || set.has(e.project)) && (!agent || e.agent === agent) && parseTs(e.ts).getTime() >= sinceMs) out.push(e);
    }
  }
  return out.sort((x, y) => (x.ts < y.ts ? -1 : x.ts > y.ts ? 1 : 0));
}

/* A month archive is rotated out of the live log DURING its month (journalAppend names it by the
 * month it was cut in), so nothing in it is newer than that month's end. A reader with a cutoff
 * after that never needs to open it: the board asked for seven days every 30 seconds and read and
 * parsed every archive since the hub began, then threw all but a week away. The live log and any
 * file not named like an archive can hold anything, so they are always read. */
export function journalFileEndMs(base) {
  const m = /^journal\..+-(\d{4})-(\d{2})(?:\.\d+)?\.jsonl$/.exec(hubName(base));
  return m ? Date.UTC(+m[1], +m[2], 1) : Infinity;    // month m[2] is 1-based: as an index, the next month
}
/** Every journal entry, each node's repeated lines dropped (see readLogEntries), in file order.
 *  With `sinceMs`, month archives that end before it are not read (see journalFileEndMs); the
 *  caller still filters by entry, since the files that are read hold older lines too. */
export function* journalEntries(sinceMs = -Infinity) {
  const files = journalFiles().filter(f => journalFileEndMs(path.basename(f)) > sinceMs);
  for (const { e } of readLogEntries(files, journalNodeOf, sinceMs)) yield e;
}

/* A card's last touch: the `- synced:` line hub sync writes or the `- set:` line card-set writes,
 * with its author when the line names one. */
const CARD_STAMP_RE = /- (?:synced|set): (\d{4}-\d{2}-\d{2}(?: \d{2}:\d{2})?)(?: by ([^\n]+))?/;
export function cardStamp(text) {
  const m = CARD_STAMP_RE.exec(text || '');
  return { at: m ? m[1] : null, by: m && m[2] ? m[2].trim() || null : null };
}
/** Whole days from `ts` to now, never negative. */
export const daysSince = (ts, nowMs = Date.now()) => Math.max(0, Math.floor((nowMs - parseTs(ts).getTime()) / 86400000));

/* The last `n` entries, of one project or all. `sinceMs`, `agent` and `to` narrow them first: a
 * window skips the journal files that end before it, and `to` is a role among the comma-joined
 * addressees of an entry. n = Infinity keeps every entry that passes. */
/* A commit as a reference matches by prefix either way: a gate holds the full id, a head may write seven digits. */
export const refMatches = (have, want) => {
  const a = String(have || '').toLowerCase(), b = String(want || '').toLowerCase();
  return a.length >= 7 && b.length >= 7 && (a.startsWith(b) || b.startsWith(a));
};
export function journalTail(project, n = 12, { sinceMs = null, agent = null, to = null, kind = null, verdict = null, ref = null } = {}) {
  const all = [...journalEntries(sinceMs ?? -Infinity)];
  all.sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0)); // merge multiple per-host files by time
  // Alias-aware: entries written under a project's OLD slug belong to the same project, and a
  // reader asking about either name wants both halves of the trail.
  const set = project ? projectSlugSet(project) : null;
  const filtered = all.filter(e => (!set || set.has(e.project)) && (!agent || e.agent === agent) &&
    (!to || String(e.to ?? '').split(',').map(x => x.trim()).includes(to)) &&
    (!kind || e.kind === kind) && (!verdict || e.verdict === verdict) && (!ref || refMatches(e.ref, ref)) &&
    (sinceMs == null || parseTs(e.ts).getTime() >= sinceMs));
  return n === Infinity ? filtered : filtered.slice(-n);
}

/* Newest journal timestamp per project, in ONE pass over the merged journal.
 * The freshness contract a card owes its reader is not "was it touched lately" but
 * "does it still describe what the project has been doing": a card can be days old and
 * perfectly true on a quiet project, while a busy one goes wrong within a day. So the
 * signal is the GAP between the card's last touch and the project's last journal entry
 * (one card here sat 33 days behind its own journal). Compared through parseTs, not as strings —
 * the journal carries both "YYYY-MM-DD HH:MM" and ISO stamps, and ' ' sorts before 'T'. */
/* Kinds the TRACKER writes about its own records, as opposed to anything a session reported.
 * They are excluded from the freshness signal, and that exclusion is load-bearing: filing an
 * incident is itself a journal entry for that project, so `hub audit` moved every project's
 * journal forward and then, on its next run, reported those same projects as having cards that
 * trail their journal — an incident generated by the act of filing an incident. A weekly pass
 * would have grown its own backlog forever, through a route the keyed dedup does not cover.
 * A card is behind when WORK it does not reflect has happened, not when the tracker took notes.
 * `card` is the record of a card write that had no entry of its own to ride on (see cardTrace):
 * the write is the work, and its record moving the journal on would put the card behind itself. */
const BOOKKEEPING_KINDS = new Set(['task', 'audit', 'card', 'reaction']);

/** A file of <hub>/.cache: what this machine worked out and can work out again. null: none. */
export const readCache = (name) => readJson(path.join(HUB, '.cache', name), null);
export function writeCache(name, value) {
  if (READ_ONLY) return;
  try {
    if (!ensureLocalIgnores()) ensureGitignored('.cache/');
    const cdir = path.join(HUB, '.cache');
    if (!fs.existsSync(cdir)) {
      fs.mkdirSync(cdir, { recursive: true });
      // a hub shared by a group (the fleet's) is written by several users: so is its cache
      if (fs.statSync(HUB).mode & 0o020) fs.chmodSync(cdir, fs.statSync(cdir).mode | 0o070);
    }
    atomicWrite(path.join(cdir, name), JSON.stringify(value));
  } catch {}
}

/* Each project's last journal entry. This read every journal line there is, 78 MB on a fleet hub,
 * on every hub_report, hub_context and hub_brief, and more than once in a brief: one MCP server
 * held 1.1 GB after its first calls. The answer is a maximum, so it is kept per FILE: the month
 * archives never change, and a file is read again only when its size or mtime moved. Repeated lines
 * (readLogEntries) cannot change a maximum, so no dedup is needed here. Kept in this process and in
 * <hub>/.cache/journal-last.json (node-local, never synced), stamped with the version that wrote it. */
const JOURNAL_LAST = 'journal-last.json';
const JOURNAL_LAST_FORMAT = 3;      // what a file's entry holds: bump it when that changes
const later = (a, b) => !a || parseTs(a).getTime() < parseTs(b).getTime();
function lastByProjectOf(f) {
  const last = {}, decision = {};
  let write = null;                              // the file's newest entry of any kind
  const raw = readText(f);
  if (raw === null) return { last, decision, write };
  for (const l of raw.split('\n')) {
    const m = LEAD_TS_RE.exec(l);
    if (m && later(write, m[1])) write = m[1];
    if (m ? !l.includes('"project"') : !l.trim()) continue;   // a line without a leading ts is parsed for it
    let e; try { e = JSON.parse(l); } catch { continue; }
    if (!e || !e.ts) continue;
    if (!m && later(write, e.ts)) write = e.ts;
    if (!e.project) continue;
    if (e.kind === 'decision' && later(decision[e.project], e.ts)) decision[e.project] = e.ts;
    if (!BOOKKEEPING_KINDS.has(e.kind) && later(last[e.project], e.ts)) last[e.project] = e.ts;
  }
  return { last, decision, write };
}
/** Per journal file, { size, mtimeMs, last, decision }: kept up to date, read again only on change. */
function journalLastIndex() {
  if (!journalLastMemo) {
    const disk = readCache(JOURNAL_LAST);
    journalLastMemo = { files: disk && disk.version === VERSION && disk.format === JOURNAL_LAST_FORMAT && disk.files && typeof disk.files === 'object' ? disk.files : {} };
  }
  const files = {}; let changed = false;
  for (const f of journalFiles()) {
    const base = path.basename(f);
    let st; try { st = fs.statSync(f); } catch { continue; }
    const had = journalLastMemo.files[base];
    if (had && had.size === st.size && had.mtimeMs === st.mtimeMs) { files[base] = had; continue; }
    files[base] = { size: st.size, mtimeMs: st.mtimeMs, ...lastByProjectOf(f) };
    changed = true;
  }
  if (Object.keys(journalLastMemo.files).some(b => !files[b])) changed = true;
  journalLastMemo.files = files;
  if (changed) writeCache(JOURNAL_LAST, { version: VERSION, format: JOURNAL_LAST_FORMAT, files });
  return files;
}
function mergeLast(field) {
  const out = {};
  for (const x of Object.values(journalLastIndex()))
    for (const [p, ts] of Object.entries(x[field] || {})) if (later(out[p], ts)) out[p] = ts;
  return out;
}
export function lastJournalByProject() { return mergeLast('last'); }
/** Each project's last `decision` entry, from the same index. */
export function lastDecisionByProject() { return mergeLast('decision'); }
/** Each node's newest journal entry of any kind, from the same index: { node: ts }. */
export function lastWriteByNode() {
  const out = {};
  for (const [base, x] of Object.entries(journalLastIndex())) {
    const node = journalNodeOf(base) || 'legacy';
    if (x.write && later(out[node], x.write)) out[node] = x.write;
  }
  return out;
}

/** How far a card's digest trails its project's own journal, or null if it doesn't. */
export function digestLag(cardTouchedAt, lastJournalAt, staleDays) {
  if (!cardTouchedAt || cardTouchedAt === '?' || !lastJournalAt) return null;
  const behind = Math.floor((parseTs(lastJournalAt).getTime() - parseTs(cardTouchedAt).getTime()) / 86400000);
  return behind >= staleDays ? { daysBehind: behind, lastJournal: lastJournalAt } : null;
}

/* Identical entries — same kind, project, author and text — folded into the newest one with
 * `times` and `firstTs`. Four of six lines in one hub_whatsnew were bookkeeping, two of them the
 * same "resource set" twice (task maple-83); an agent's context is the budget this spends.
 * Lossless for a reader: nothing distinguishes the copies but their timestamps, and both are
 * kept. Entries stay newest-first, exactly as journalSince returns them. Two card writes with the
 * same text are not copies when they left the card at different sizes, so the size is in the key. */
export function collapseRepeats(entries) {
  const seen = new Map();
  const out = [];
  for (const e of entries) {
    const k = [e.kind, e.project, e.agent, e.text, e.card ? e.card.bytes : ''].join('\u0000');
    const cur = seen.get(k);
    if (cur) { cur.times = (cur.times || 1) + 1; cur.firstTs = e.ts; continue; }
    const copy = { ...e };
    seen.set(k, copy);
    out.push(copy);
  }
  return out;
}

export function journalSince(hours) { return journalSinceMs(Date.now() - hours * 3600000); }

/** Monthly journal entry counts for the sparkline chart.
 *  Returns [{month: "2026-01", label: "Jan", count: 42}, ...] sorted chronologically. */
export function sparklineData() {
  const months = new Map();
  for (const e of journalEntries()) {
    if (!e.ts) continue;
    const m = e.ts.slice(0, 7); // YYYY-MM
    months.set(m, (months.get(m) || 0) + 1);
  }
  const labels = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  const out = [...months.entries()]
    .map(([month, count]) => ({ month, label: labels[parseInt(month.slice(5,7),10)-1] || month, count }))
    .sort((a, b) => a.month < b.month ? -1 : a.month > b.month ? 1 : 0);
  return out;
}
/* Entries at or after an absolute instant. Callers that hold an instant use this rather than
 * converting to hours and back: the round trip through floating point can land a hair past the
 * instant and drop the entry written in that very minute. */
export function journalSinceMs(cutoff) {
  const all = [];
  for (const e of journalEntries(cutoff)) {
    if (parseTs(e.ts).getTime() >= cutoff) all.push(e);
  }
  all.sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0)); // merge per-host files by time
  return all.reverse(); // newest first
}

/** `since` for a reader: a duration back from now (`7d`, `12h`, `30m`) or a time (`2026-10-01`,
 *  `2026-10-01 14:00`, ISO). Anything else is an error, never a silent "everything". */
export function sinceToMs(since, nowMs = Date.now()) {
  const s = String(since).trim();
  const d = /^(\d+)([dhm])$/.exec(s);
  if (d) return nowMs - d[1] * { d: 86400000, h: 3600000, m: 60000 }[d[2]];
  const t = /^\d{4}-\d{2}-\d{2}([ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?([zZ]|[+-]\d\d:?\d\d)?)?$/.test(s) ? parseTs(s).getTime() : NaN;
  if (Number.isNaN(t)) throw new Error(`since: "${s}" is neither a duration (7d, 12h, 30m) nor a time (2026-10-01, 2026-10-01 14:00)`);
  return t;
}
