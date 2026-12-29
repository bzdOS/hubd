/**
 * report-report.mjs — the structured report: a batch of prefixed lines fanned into the card, the tasks and the journal.
 */
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { checkReflect, isWaitingTurn, readReflect, renderReflect, splitReflect } from '../reflect.mjs';
import { DEFECT_LINES } from '../defect.mjs';
import { HUB, JOURNAL_NODE, PROJ, TASK_EVENTS, now, parseTs, slugify } from '../base/env.mjs';
import { assertKept } from '../base/personal.mjs';
import { assertProse, requireAuthor } from '../base/guard.mjs';
import { atomicWrite, withLock } from '../base/fs.mjs';
import { cardPath, handoffOf, liveHeading, projectSlugSet, readCard, renderHandoff, sectionBody } from './cards-read.mjs';
import { lawRuler, ownerRoles, roleRegistry, rulesConfig } from './rules-read.mjs';
import { appendTaskEvent, badRecordKind, cardStamp, daysSince, digestLag, journalSinceMs, lastJournalByProject, readCache, writeCache } from './journal-read.mjs';
import { cardLogAppend, cardTrace, journalAppend, journalAppendPrivate, reflectAppendLocal, touchPresenceIfOwner } from './journal-write.mjs';
import { loadTasks } from './tasks-store.mjs';
import { LEARNED_MAX, RESULT_REF_MAX } from './tasks-dossier.mjs';
import { runTaskAdd } from './tasks-commands.mjs';
import { runTaskUpdate } from './tasks-update.mjs';
import { cardBaseFor, cardLimits, editSection, parseNextStep, rotateCardOverflow } from './cards-edit.mjs';

/* ── Structured report ──
 * Agents recall the hub at session end and dump a BATCH. So `hub report` takes a
 * batch of prefix-tagged lines and deterministically (NO AI — pure prefix match)
 * fans them into the card's structured sections + task events, instead of one prose
 * blob. Multiplicity = more lines. Unprefixed lines degrade to a plain note (prose
 * still accepted). "What changed" (files/commits) is NOT typed — derive from git.
 * Section headings are English by default; an instance localises them with
 * HUB/report-sections.json (so the public code stays ASCII while a localised card
 * template routes correctly). */
const REPORT_PREFIX = {
  DECIDE: 'decide', DECISION: 'decide',
  FACT: 'fact', GOTCHA: 'fact', LEARNED: 'fact', LEARN: 'fact', DISCOVERY: 'fact',
  HYPO: 'hypo', HYPOTHESIS: 'hypo',
  COMM: 'comm', COMMS: 'comm', COMMUNICATION: 'comm', SHIPPED: 'comm',
  NEXT: 'next',
  DONE: 'done', CLOSED: 'done', CLOSE: 'done',
  TASK: 'task', TODO: 'task',
  NOTE: 'note',
  HANDOFF: 'handoff',
  VERDICT: 'verdict', ACCEPT: 'verdict', REJECT: 'verdict',
  TO: 'to',   // addressee: a role or "fleet" — the entry is still public, but readers filter
};
/* The DONE: form, said wherever a report's DONE went wrong. A line that reads as closing a task
 * and is not this form ("#471 DONE", "pine-471 done", "DONE #471") used to fall through to a
 * note: nothing closed and nothing said so, and a role sent it four times before it noticed. */
const DONE_FORM = 'Write "DONE: <id>[, <id>]" on a line of its own, each id as hub_task_list shows it ' +
  '("DONE: pine-471"), "#" optional, or the bare number when one task ends in it ("DONE: 471").';
// The id comes first ("#471 DONE") or after a capital DONE with no colon ("DONE #471"). A bare
// number counts only alone after DONE, since "3 done, 2 left" is prose, and "phase-2 done" is
// prose too: a name-N is an id only when some task's id has the same name before its number.
const DONE_MISSHAPEN = [/^(#\d+|[a-z][a-z0-9-]*-\d+)\s*[:=—–-]*\s*done\b/i, /^DONE\s*[=>—–-]*\s*(#\d+\b|[a-z][a-z0-9-]*-\d+\b|\d+(?=\s*(?:,|$)))/];
const nodeOf = (id) => String(id).replace(/-\d+$/, '');
function misshapenDone(line, tasks) {
  for (const re of DONE_MISSHAPEN) {
    const m = re.exec(line);
    if (m && (!/[a-z]/i.test(m[1]) || tasks().some(t => nodeOf(t.id) === nodeOf(m[1]).toLowerCase()))) return true;
  }
  return false;
}
/* A task as a reference writes it: "#" dropped, and a bare number that is no task's id read as
 * <node>-N when the reference came with a node (a queue block's, whose sender filed the task
 * there), else as the one task whose id ends in -N, since roles leave the node's prefix out. Of
 * several, those of the project; still several, it resolves to none and names them. A DONE: line,
 * a VERDICT: line, a queue header and the stats read a reference by this one rule. */
const refIndexes = new WeakMap();
/* The stats resolve one reference per order and per touched task of the whole ledger: a scan of
 * every task for each took half of a seven-second read. The index is rebuilt when tasks were added. */
function refIndex(tasks) {
  let x = refIndexes.get(tasks);
  if (x && x.size === tasks.length) return x;
  x = { size: tasks.length, ids: new Set(), byNumber: new Map() };
  for (const t of tasks) {
    const id = String(t.id), m = /-(\d+)$/.exec(id);
    x.ids.add(id);
    if (m) (x.byNumber.get(m[1]) || (x.byNumber.set(m[1], []), x.byNumber.get(m[1]))).push(t);
  }
  refIndexes.set(tasks, x);
  return x;
}
export function resolveTaskRef(raw, tasks, { project, node } = {}) {
  const id = String(raw).trim().replace(/^#/, '').trim();   // "DONE: #a, #b" hands over " #b"
  const { ids, byNumber } = refIndex(tasks);
  if (ids.has(id)) return { id, known: true };
  if (!/^\d+$/.test(id)) return { id, known: false };
  if (node && ids.has(`${node}-${id}`)) return { id: `${node}-${id}`, known: true };
  let hits = byNumber.get(id) || [];
  if (hits.length > 1 && hits.some(t => t.project === project)) hits = hits.filter(t => t.project === project);
  if (hits.length === 1) return { id: String(hits[0].id), known: true };
  return hits.length ? { id, known: false, ambiguous: hits.map(t => String(t.id)) } : { id, known: false };
}
const resolveDoneId = (raw, tasks, project) => resolveTaskRef(raw, tasks, { project });

/* VERDICT: a head's word on a piece of work, and the one place the stats read an outcome from.
 * The decisions heads wrote before it are free text: a third of them named a task, and none said
 * whose work it judged. So the line has a form, and a line not in it is refused, not filed. */
const VERDICT_FORM = 'Write "VERDICT: accept|reject #<task> [of=<agent>] [ref=<sha>] [branch=<name>] — why" on a line of its own ' +
  '("VERDICT: reject #pine-471 of=pine-dev — the test still fails"); ACCEPT: and REJECT: take the same rest ("ACCEPT: #pine-471 — merged"). ' +
  'A verdict on a commit no task names says which: "VERDICT: accept ref=<sha> branch=task/x — why". ' +
  'What a measurement showed is no verdict: file it as "FACT: …".';
const TASK_TOKEN = /^(#\S+|[a-z][a-z0-9_-]*-\d+|\d+)$/i;
function parseVerdictLine(word, rest) {
  let verdict = word, toks = String(rest).trim().split(/\s+/).filter(Boolean);
  if (!verdict) {
    const w = (toks[0] || '').toLowerCase().replace(/[:,;]$/, '');
    if (w !== 'accept' && w !== 'reject') return { error: 'it does not start with accept or reject' };
    verdict = w; toks = toks.slice(1);
  }
  const out = { verdict, task: null, of: null, ref: null, branch: null };
  let i = 0;
  for (; i < toks.length; i++) {
    const t = toks[i].replace(/[,;:.]+$/, '');
    const kv = /^(of|ref|branch)=(\S+)$/i.exec(t);
    if (kv) { out[kv[1].toLowerCase()] = kv[2]; continue; }
    if (!TASK_TOKEN.test(t)) break;
    if (out.task) return { error: 'it names two tasks; one verdict is one task, one line each' };
    out.task = t.replace(/^#/, '');
  }
  /* A gate that lets a commit through asks the hub "did a head accept this commit" (hub log --kind
   * verdict --ref): the commit is the piece of work, and a task is not always there to name it. */
  if (!out.task && !out.ref) return { error: 'it names no task and no commit (ref=<sha>)' };
  if (out.ref && !/^[0-9a-f]{7,40}$/i.test(out.ref)) return { error: `ref=${out.ref} is not a commit id (7 to 40 hex digits)` };
  out.why = toks.slice(i).join(' ').replace(/^[—–\-|:]+\s*/, '').trim();
  return out;
}
/* Whose work a verdict without of= judged: the agent of the task's last close, as the journal
 * holds it. A task the hub never saw closed has none, and the reader matches the verdict to the
 * attempt it follows. */
function lastCloser(t) {
  if (!t || !t.done) return null;
  let who = null;
  for (const e of journalSinceMs(parseTs(t.done).getTime() - 5 * 60000).slice().reverse()) {
    if (e.kind === 'done' && String(e.text || '').startsWith('#' + t.id + ' ')) who = e.agent || who;
  }
  return who;
}

/* How a report reaches a role's queue. lib/queue.mjs imports this module, so it registers the
 * transport here rather than being imported (see runAudit for the same cycle). */
let reportDelivery = null;
export function setReportDelivery(fn) { reportDelivery = fn; }
/* How a report that closed a task answers the blocks its author was sent about it (ackRepliedBlocks
 * in lib/queue.mjs), registered the same way and for the same reason. */
let reportReplyAck = null;
export function setReportReplyAck(fn) { reportReplyAck = fn; }
/* START_REPORT_OPEN_BLOCKS
 * The blocks of its own queue the author was handed in the last day and has not acked, named in the
 * answer to its report (lib/queue.mjs registers the count, as above). A report is where a worker
 * believes the order is finished: one role did the same order in four turns, each report taken with
 * "ok", and never acked the block, so its loop gave the order out again; one turn tried an ack
 * without an id, one a tool that does not exist. The answer names the ids and the call. */
let reportOpenBlocks = null;
export function setReportOpenBlocks(fn) { reportOpenBlocks = fn; }
function withOpenBlocks(summary, by) {
  let ids = []; try { ids = reportOpenBlocks ? reportOpenBlocks(by) : []; } catch {}
  if (ids.length) {
    summary.openBlocks = ids;
    summary.openBlocksNote = `a report does not close an order: ${ids.length} block(s) of your queue are still open. ` +
      `Each one you have carried out: hub_queue_ack({role: "${by}", ids: ${JSON.stringify(ids)}}), or hub queue ack ${by} ${ids.join(' ')}. ` +
      `Leave out the ones not carried out: they come back. One that must wait for a time: hub queue defer ${by} <id> --until <time>.`;
  }
  return summary;
}
/* END_REPORT_OPEN_BLOCKS */

/* START_REPORT_LINE_ONCE
 * A card line is written once. The whole-report guard below takes back only a report sent again
 * word for word; a writer that resends its report with one line added (16.12: a worker's DONE: was
 * refused as not its task, it sent the report again with a note) wrote every DECIDE:/FACT:/COMM:
 * line a second time, and the journal held the decision twice. So a line whose text is in its live
 * section already, the minute it was written aside, is not appended again and its decision is not
 * journaled again; the response counts it as `repeated`. */
const DATED_LINE = /^- \d{4}-\d\d-\d\d \d\d:\d\d: /;
const undatedLine = (l) => String(l).trimEnd().replace(DATED_LINE, '- ');
function cardHoldsLine(text, heading, line) {
  const want = undatedLine(line);
  return (sectionBody(text, heading) || '').split('\n').some(l => undatedLine(l) === want);
}
/* END_REPORT_LINE_ONCE */

/* START_REPORT_REPEAT
 * The same report sent again is the report already filed: a model in a tool loop sent one
 * report five times in 90 seconds (five identical "done" lines in the journal),
 * and a writer that took a slow reply for a lost one does the same. The whole report — project,
 * author, kind, addressee, privacy, text, reflection — is the key; the same key within
 * REPORT_REPEAT_MS answers with the time it was filed and writes nothing, so a retry is safe and
 * the journal holds the report once. Anything different files as before, and so does a repeat of a
 * report the hub took only in part (no queue reached, a DONE: refused). The keys are kept in
 * <hub>/.cache (this machine's, never synced): a role that reports through the CLI is a new process
 * each time, and a day of one fleet held ten such repeats while the keys were kept in memory. */
export const REPORT_REPEAT_MS = 10 * 60000;
const FILED = 'reports-filed.json';
function filedReports() {
  const all = readCache(FILED) || {};
  return Object.fromEntries(Object.entries(all).filter(([, r]) => r && Date.now() - r.ms < REPORT_REPEAT_MS));
}
function reportRepeatKey(a, slug, by) {
  return createHash('sha256').update([slug, String(by).toLowerCase(), a.kind || 'note', a.private ? 'private' : '', String(a.to || ''),
    String(a.text || '').trim(), a.reflect != null ? JSON.stringify(a.reflect) : '', String(a.task || '')].join('\u0000')).digest('hex').slice(0, 24);
}
/* END_REPORT_REPEAT */

export function runReport(a) {
  const project = a.project || 'general';
  const slug = slugify(project);
  const by = requireAuthor(a.by ?? a.agent, 'by');
  assertKept(HUB, `projects/${slug}.md`);
  const kindBad = badRecordKind(a.kind || 'note');
  if (kindBad) throw new Error(`report: bad kind ${JSON.stringify(String(a.kind))}: ${kindBad} (use a short word like note, done, blocked)`);
  assertProse(a.text, 'report');
  const repeatKey = reportRepeatKey(a, slug, by);
  const filed = filedReports()[repeatKey];
  if (filed) {
    return withOpenBlocks({ ok: true, project: slug, repeat: filed.ts,
      repeatNote: `this exact report was filed ${filed.ts} and is not written again; send what changed, or nothing.` }, by);
  }
  // Checked before anything is written: a refused reflection must not leave half a report behind.
  const rf = a.reflect != null ? checkReflect(a.reflect) : null;
  if (rf) {
    // Both at once is what a role does when its order asks for the block and the tool offers the
    // field (a head, 20.12 23:03): refusing it cost the report. The field is the checked one and
    // is what the journal renders, so the block is dropped from the text and the report goes in.
    const sp = splitReflect(a.text);
    if (sp.reflect) a = { ...a, text: sp.body };
    if (isWaitingTurn(a.text)) throw new Error('reflect: a turn that only waits for a dispatch takes no reflection; send the waiting line alone');
    assertProse(renderReflect(rf), 'reflect');
  }
  const b = { decide: [], fact: [], hypo: [], comm: [], next: [], done: [], task: [], note: [], handoff: [], verdict: [], to: [] };
  // An explicit `NOTE:` is a deliberate aside; an unprefixed line is prose that just happened.
  // Only the second kind is what the strict check below is about, so they cannot share a flag.
  let explicitNote = false, allTasks = null;
  const knownTasks = () => (allTasks ||= loadTasks().tasks);
  /* The lesson a reflection binds to a task, as the field or as the text's REFLECT block, is checked
   * here too, before anything is written: refused after the card and the journal were written, the
   * writer took the report for lost and sent it again, and the journal held it twice. */
  const textReflect = rf ? null : readReflect(a.text);
  const taskRetro = rf ? ((rf.task || rf.learned) ? rf : null) : ((textReflect && (textReflect.task || textReflect.learned)) ? textReflect : null);
  let retroTask = null;
  if (taskRetro) {
    if (!taskRetro.task) throw new Error('reflect: learned/result_ref requires task (the task id this lesson is about)');
    if (!taskRetro.learned) throw new Error('reflect: task is set but learned is required (one line: what was learned about the task)');
    if (String(taskRetro.learned).length > LEARNED_MAX) throw new Error(`reflect: learned is ${String(taskRetro.learned).length} chars, ${LEARNED_MAX} at most`);
    if (taskRetro.result_ref && String(taskRetro.result_ref).length > RESULT_REF_MAX) throw new Error(`reflect: result_ref is ${String(taskRetro.result_ref).length} chars, ${RESULT_REF_MAX} at most`);
    const rtask = resolveTaskRef(taskRetro.task, knownTasks(), { project: slug });
    if (rtask.ambiguous) throw new Error(`reflect: task #${taskRetro.task} is ${rtask.ambiguous.join(', ')}; name one of them whole.`);
    if (!rtask.known) throw new Error(`reflect: no task #${taskRetro.task}. A lesson must name a task the hub holds.`);
    retroTask = rtask.id;
  }
  for (const raw of String(a.text || '').split('\n')) {
    const ln = raw.replace(/\s+$/, '');
    if (!ln.trim()) continue;
    const m = ln.match(/^\s*([A-Za-z]+)\s*:\s*(.*)$/);
    const tag = m ? REPORT_PREFIX[m[1].toUpperCase()] : null;
    if (tag === 'verdict') b.verdict.push({ word: m[1].toUpperCase() === 'VERDICT' ? null : m[1].toLowerCase(), rest: m[2].trim(), line: ln.trim() });
    else if (tag) { if (tag === 'note') explicitNote = true; b[tag].push(m[2].trim()); }
    else if (misshapenDone(ln.trim(), knownTasks))
      throw new Error(`report: "${ln.trim().slice(0, 60)}" reads as closing a task, but it is not the DONE: form and would close nothing. ${DONE_FORM}`);
    else b.note.push(ln.trim());
  }
  // Opt-in (rules.json → strict.rejectNoteOnlyReport): a report made of nothing but prose is
  // almost always coordination wearing a report's clothes — "I'm on it" belongs in a claim, and
  // a session that files prose leaves the card exactly as uninformative as it found it. Off by
  // default, because refusing a write is the harshest thing this engine can do and an upgrade
  // must never start doing it uninvited.
  const noteOnly = b.note.length && !explicitNote && !rf && !b.decide.length && !b.fact.length && !b.hypo.length &&
    !b.comm.length && !b.next.length && !b.done.length && !b.task.length && !b.handoff.length && !b.verdict.length && !b.to.length;
  if (noteOnly && rulesConfig().strict.rejectNoteOnlyReport) {
    throw new Error('strict: this report is prose only. Use a prefix so it lands somewhere a later reader will find it — ' +
      'DECIDE: / FACT: / COMM: / NEXT: / DONE: / TASK: / HANDOFF: / VERDICT: — or, if you are just saying you started, hub claim instead. ' +
      '(rules.json → strict.rejectNoteOnlyReport; NOTE: <text> still works for a real aside.)');
  }
  /* A private report is local by definition, and every structured prefix writes into a card that
   * IS mesh-synced — so accepting both would quietly publish the thing the caller asked to keep on
   * this machine. Refuse the combination instead of silently dropping half of it. */
  if (a.private && (b.decide.length || b.fact.length || b.hypo.length || b.comm.length || b.next.length || b.done.length || b.task.length || b.handoff.length || b.verdict.length)) {
    throw new Error('private: only prose lines can be private. DECIDE:/FACT:/HYPO:/COMM:/NEXT:/HANDOFF: write into the project card and VERDICT: into the shared journal, and both are mesh-synced — ' +
      'that would publish what you asked to keep local. Send the private part as its own report, and the shareable part as a normal one.');
  }
  /* HANDOFF: replaces the author's own "## Handoff <agent>" section, so the whole of it must fit
   * the section cap: rotation would move the first lines of the handoff it is writing into history.
   * Refused before anything is written, as a refused reflection is. */
  const handoffLines = b.handoff.filter(Boolean);
  const handoffBody = handoffLines.length ? renderHandoff(handoffLines) : null;
  if (handoffBody && Buffer.byteLength(handoffBody, 'utf8') > cardLimits().sectionBytes) {
    throw new Error(`HANDOFF: ${Buffer.byteLength(handoffBody, 'utf8')} bytes, over this hub's section limit of ${cardLimits().sectionBytes} ` +
      '(<hub>/limits.json → card.sectionBytes). A handoff is where the work stands and the next step, not the record of how it got there: ' +
      'send the findings as FACT:/DECIDE: lines in the same report and keep the handoff to what a successor needs first.');
  }
  /* VERDICT: lines are read whole before anything is written: a verdict on no task, or on a task
   * this hub cannot name, is refused with the report, as a handoff over the cap is. */
  const verdicts = b.verdict.map(({ word, rest, line }) => {
    const v = parseVerdictLine(word, rest);
    if (v.error) throw new Error(`report: "${line.slice(0, 80)}" is not a verdict: ${v.error}. ${VERDICT_FORM}`);
    /* A verdict is a head's word (14.12: a worker wrote ACCEPT on its own commit and a gate that took
     * the journal's word let it into the main branch): a project with a live head on record takes it
     * from that head or a fleet role, as a law. */
    if (!v.task) { lawRuler(slug, by, 'a verdict'); return { ...v, ref: v.ref.toLowerCase(), project: slug, of: v.of || null }; }
    const r = resolveTaskRef(v.task, knownTasks(), { project: slug });
    if (r.ambiguous) throw new Error(`report: "${line.slice(0, 80)}": #${v.task} is ${r.ambiguous.join(', ')}; name one of them whole.`);
    if (!r.known) throw new Error(`report: "${line.slice(0, 80)}": no task #${v.task}. A verdict judges a task the hub holds; hub_task_list shows the ids.`);
    const t = knownTasks().find(x => String(x.id) === r.id);
    lawRuler(t.project || slug, by, 'a verdict');
    return { ...v, task: r.id, project: t.project || slug, of: v.of || lastCloser(t) };
  });
  const summary = { ok: true, project: slug, decisions: 0, facts: 0, hypos: 0, comms: 0, next: false, done: [], doneAlready: [], doneMissed: [], tasks: [], note: false, handoff: false };
  let trace = null;
  if (b.decide.length || b.fact.length || b.hypo.length || b.comm.length || b.next.length || handoffBody) {
    const prevCard = readCard(project);
    let text = prevCard || cardBaseFor(project);
    const written = [], decisions = [];
    const add = (key, line) => {
      const h = liveHeading(text, key);
      if (cardHoldsLine(text, h, line)) { summary.repeated = (summary.repeated || 0) + 1; return false; }
      text = editSection(text, h, line, 'append'); written.push(h); return true;
    };
    /* A worker does not decide for the project while it has a live head. On 20.12 three identical
     * worker decision lines in two minutes rotated the head's decisions out of the card, and on
     * another project three decisions of a worker stood there until the head wrote "confirmed". The
     * line is not lost and the report is not refused (its facts would go with it): it lands in the
     * facts as a proposal the head reads, is not journaled as a decision, and the response says so. */
    const reg0 = roleRegistry();
    const me0 = reg0.get(slugify(by || ''));
    const projSet = projectSlugSet(project);
    const liveHeads = [...reg0.values()].filter(r => r.rank === 'head' && !['off', 'retired'].includes(r.status) && projSet.has(r.project)).map(r => r.role);
    const proposer = me0?.rank === 'worker' && liveHeads.length > 0;
    for (const d of b.decide) {
      // Split on the FIRST "|" only: a destructuring of split('|') kept two parts and silently
      // dropped the rest, so "a | because b | and c" lost "and c" from the card AND the journal.
      const cut = d.indexOf('|');
      const what = (cut === -1 ? d : d.slice(0, cut)).trim();
      const why = cut === -1 ? '' : d.slice(cut + 1).trim();
      if (proposer) {
        if (add('facts', `- proposed decision (${by}, not taken — the decision is ${liveHeads.join(', ')}'s): ${what}${why ? ' — ' + why : ''}`)) {
          summary.facts++;
          summary.decisionsProposed = (summary.decisionsProposed || 0) + 1;
          summary.decisionsAreHeads = liveHeads;
        }
        continue;
      }
      if (!add('decisions', `- ${now()}: ${what}${why ? ' — ' + why : ''}`)) continue;
      summary.decisions++;
      decisions.push({ ts: now(), project: slug, agent: by, kind: 'decision', text: what + (why ? ' — ' + why : '') });
    }
    for (const f of b.fact) if (add('facts', `- fact: ${f}`)) summary.facts++;
    for (const h of b.hypo) if (add('facts', `- hypothesis: ${h}`)) summary.hypos++;
    for (const c of b.comm) if (add('communication', `- ${now()}: ${c}`)) summary.comms++;
    if (b.next.length) {
      /* NEXT: replaces the section by design — "one concrete physical step". What it used to do as
       * well was replace it SILENTLY: a side session's one-line NEXT: wiped a step the owner had
       * written, the response said {next: true}, and the old text survived only in a journal
       * nobody reads for that. So the step carries its author and time, the previous step stays
       * as one dated `prev` line (one, not a history — the journal holds that), the response
       * says what was replaced, and a step set by an owner role is not replaced by anyone else
       * without force. */
      const prev = parseNextStep(sectionBody(text, liveHeading(text, 'next')));
      const owners = new Set(ownerRoles());
      /* A worker does not steer the project. Its NEXT: over a step a head, a fleet role or an owner
       * set used to replace it: on 17.12 two workers' one-line NEXT: wiped their head's step within
       * an hour, the head's plan survived only as `prev`, and the next turn worked from the worker's
       * guess. The step stays; the worker's line goes on the card as a proposal the head reads, the
       * report goes through (its facts are not lost to a refusal), and the response says so. force
       * does not lift it: a worker has no business overruling its head. */
      const reg = roleRegistry();
      const rankOf = (who) => (owners.has(who) ? 'owner' : reg.get(slugify(who || ''))?.rank);
      if (prev && prev.by && rankOf(by) === 'worker' && ['head', 'fleet', 'owner'].includes(rankOf(prev.by))) {
        for (const n of b.next) if (add('facts', `- proposed next (${by}, not applied — the step is ${prev.by}'s): ${n}`)) summary.facts++;
        summary.nextKept = { text: prev.text, by: prev.by, at: prev.at };
      } else if (prev && prev.by && owners.has(prev.by) && !owners.has(by) && !a.force) {
        throw new Error(`NEXT: refused — the current next step was set by owner role "${prev.by}"${prev.at ? ' on ' + prev.at : ''}: "${prev.text}". ` +
          'Pass force:true (CLI: --force) to replace it, and say why in a DECIDE: line.');
      }
      if (!summary.nextKept) {
        const lines = b.next.map(n => `- ${n} — set ${now()} by ${by}`);
        if (prev) lines.push(`- prev (${prev.at || 'undated'}${prev.by ? ', by ' + prev.by : ''}): ${prev.text}`);
        const nh = liveHeading(text, 'next');
        text = editSection(text, nh, lines.join('\n'), 'set');
        written.push(nh);
        summary.next = true;
        if (prev) summary.nextReplaced = { text: prev.text, by: prev.by, at: prev.at };
      }
    }
    if (handoffBody) {
      const hh = 'Handoff ' + by;
      const prev = handoffOf(hh, sectionBody(text, hh));
      text = editSection(text, hh, handoffBody, 'set');
      written.push(hh);
      summary.handoff = hh;
      if (prev && prev.at) summary.handoffReplaced = prev.at;
    }
    if (summary.repeated) summary.repeatedNote = `${summary.repeated} line(s) of this report are on the card already and were not written again; send only what is new.`;
    if (written.length) {
      fs.mkdirSync(PROJ, { recursive: true });
      // The cap is applied HERE, on the write that grows the card, because a card that is allowed to
      // grow on one node arrives over-sized on every other one.
      const rot = rotateCardOverflow(text, slug, by);
      if (rot.moved.length) summary.rotated = rot.moved;
      atomicWrite(cardPath(project), rot.text);
      /* The write's trace rides on an entry this report files anyway: its last decision, else its
       * note (below), and only a report with neither files a `card` entry for it. The decisions are
       * journaled after the write, not as they are read, so a NEXT: refused above leaves no decision
       * in the journal that never reached the card. */
      trace = cardTrace(prevCard, rot.text, written, 'report', rot.moved);
      if (decisions.length) { decisions[decisions.length - 1].card = trace; trace = null; }
      for (const e of decisions) journalAppend(e);
    }
  }
  const doneTasks = b.done.length ? knownTasks() : [];
  // A DONE: line closes on the ground the rest of the report gives: its facts, decisions, notes.
  const reportGround = splitReflect(String(a.text || '')).body.split('\n').filter(l => l.trim() && !/^\s*(DONE|TASK|NEXT|TO)\s*:/i.test(l))
    .map(l => l.replace(/^\s*[A-Za-z]+\s*:\s*/, m => REPORT_PREFIX[m.replace(/[\s:]/g, '').toUpperCase()] ? '' : m).trim()).join('; ');
  for (const list of b.done) for (const part of list.split(',')) {
    // id may be a bare number OR a node-scoped string (task #194); resolveDoneId reads "#" and a node left out
    const { id, ambiguous } = resolveDoneId(part, doneTasks, slug);
    if (ambiguous) { summary.doneMissed.push(id); (summary.doneAmbiguous ||= []).push({ id, tasks: ambiguous }); continue; }
    // A typo'd id used to vanish silently — the task stayed open and nothing said so.
    // DONE closes without per-task confirmation, so a miss must be loud: it goes in
    // the summary (doneMissed) for the caller to see and recheck.
    // Three outcomes, three lists: closed by this report, already closed by someone else
    // (no-op — see runTaskUpdate), and no such id. Folding the middle one into `done` would
    // report work this session did not do.
    if (id) {
      try {
        const r = runTaskUpdate({ id, status: 'done', by, why: reportGround });
        if (r.handedIn) (summary.handedIn ||= []).push({ id, to: r.handedIn });
        else (r.noop === 'already-done' ? summary.doneAlready : summary.done).push(id);
        if (r.released) summary.released = (summary.released || 0) + r.released;
        if (r.claimsKept) summary.claimsKept = r.claimsKept;
      } catch (e) {
        if (e.notYours) (summary.doneNotYours ||= []).push({ id, assignee: e.notYours });
        else if (e.code === 'defect-ground') (summary.doneDefectBare ||= []).push({ id, missing: e.defectMissing });
        else if (/needs a ground/.test(e.message)) (summary.doneNoGround ||= []).push(id);
        else summary.doneMissed.push(id);
      }
    }
  }
  if (summary.doneMissed.length) summary.doneForm = DONE_FORM;
  if (summary.doneNotYours) summary.doneNotYoursNote = `not closed: ${summary.doneNotYours.map(x => `#${x.id} is ${x.assignee}'s`).join(', ')} — a task assigned to another role is closed by that role; naming it in your report is enough.`;
  if (summary.doneDefectBare) summary.doneDefectNote = `not closed: ${summary.doneDefectBare.map(x => `#${x.id} is a defect and the report lacks ${x.missing.join(', ')}`).join('; ')} — add the lines ${DEFECT_LINES} to the report.`;
  if (summary.doneNoGround) summary.doneGround = `not closed: ${summary.doneNoGround.join(', ')} — a DONE: line closes on the ground the report gives; add a FACT: line with what was checked and what it showed.`;
  /* A DONE: is the last word a role says about a task, so it answers the blocks the role was sent
   * about it, as a send about the task does (ackRepliedBlocks): without it the block stayed unacked,
   * the role's loop took the turn for undone and ordered the closed task again. Only a task this
   * report closed or handed in, or one that was closed already, counts: a DONE: the hub refused (not yours, no
   * ground, a defect without its lines) is no answer, and a report without DONE: acks nothing. A
   * failed ack never fails the report. */
  const answered = [...summary.done, ...summary.doneAlready, ...(summary.handedIn || []).map(x => x.id)];
  if (reportReplyAck && answered.length) {
    const acked = [];
    for (const id of new Set(answered.map(String))) { try { acked.push(...reportReplyAck(by, id)); } catch {} }
    if (acked.length) summary.repliedAcked = acked;
  }
  /* START_REPORT_TASK_NAMES_EXISTING
   * A TASK: line opens a task. One whose text opens with the id of a task the hub already holds is
   * a word about that task (a handover, a status), not new work: filed as a task it was a stub its
   * own author closed a minute later ("created by my own TASK: prefix"). It is not opened; the
   * summary names the task it points at and the lines that say something about a task. */
  const taskIds = b.task.length ? new Set(knownTasks().map(t => String(t.id))) : null;
  for (const t of b.task) {
    const head = String(t).trim().split(' ')[0].split('#').join('').split(':')[0].split(',')[0];
    if (head.includes('-') && taskIds.has(head)) { (summary.taskNamesExisting ||= []).push(head); continue; }
    try { summary.tasks.push(runTaskAdd({ project: slug, text: t, by }).task.id); } catch {}
  }
  if (summary.taskNamesExisting) summary.taskNamesExistingNote = `no task opened: the TASK: line opens with ${summary.taskNamesExisting.map(x => '#' + x).join(', ')}, a task the hub already holds — TASK: opens new work; say what was done on a task with FACT: or close it with DONE: #id.`;
  /* END_REPORT_TASK_NAMES_EXISTING */
  /* A verdict is its own entry, filed under the task's project: the stats read the outcome of an
   * attempt from it, and nothing else about the task changes. Its text opens with the word in
   * capitals, the form the Summary and the board read a head's verdict by. */
  for (const v of verdicts) {
    const text = `${v.verdict.toUpperCase()}${v.task ? ' #' + v.task : ''}${v.of ? ' of=' + v.of : ''}${v.ref ? ' ref=' + v.ref : ''}` +
      `${v.branch ? ' branch=' + v.branch : ''}${v.why ? ' — ' + v.why : ''}`;
    journalAppend({ ts: now(), project: v.project, agent: by, kind: 'verdict', ...(v.task ? { task: v.task } : {}), verdict: v.verdict,
      ...(v.of ? { of: v.of } : {}), ...(v.ref ? { ref: v.ref } : {}), ...(v.branch ? { branch: v.branch } : {}), text });
    (summary.verdicts ||= []).push({ task: v.task ?? null, verdict: v.verdict, of: v.of || null, ...(v.ref ? { ref: v.ref } : {}), ...(v.branch ? { branch: v.branch } : {}) });
  }
  /* The handoff's journal entry is its history: the card keeps only the latest one. */
  if (handoffBody) {
    const to = b.to.length ? b.to.join(',') : (a.to || undefined);
    const entry = { ts: now(), project: slug, agent: by, kind: 'handoff', text: handoffLines.join(' · ') };
    if (to) entry.to = to;
    if (trace) { entry.card = trace; trace = null; }
    journalAppend(entry);
  }
  /* A reflection field rides on the report's own entry, and its block is written into the text as
   * well: the field is what a digest counts, the text what the head's order and every grep read. */
  if (b.note.length || rf) {
    const to = b.to.length ? b.to.join(',') : (a.to || undefined);
    // The reflection, as a field or as a block ending the text, goes to this machine's reflections;
    // the rest of the note goes to the journal as before (task 387).
    const split = rf ? { body: b.note.join('\n'), reflect: renderReflect(rf) } : splitReflect(b.note.join('\n'));
    const shared = split.body.split('\n').filter(l => l.trim());
    if (split.reflect) {
      reflectAppendLocal({ ts: now(), project: slug, agent: by, kind: 'reflect', of: a.kind || 'note', text: split.reflect,
        ...(rf ? { reflect: rf } : {}), ...(a.task ? { task: a.task } : {}) });
      summary.reflectLocal = true;
    }
    if (shared.length || !split.reflect) {
      const entry = { ts: now(), project: slug, agent: by, kind: a.kind || 'note', text: shared.join(' · ') };
      if (to) entry.to = to;
      if (trace) { entry.card = trace; trace = null; }
      if (a.private) { journalAppendPrivate(entry); summary.private = true; }
      else journalAppend(entry);
    }
    summary.note = true;
  }
  if (trace) {
    const tags = [['FACT', b.fact], ['HYPO', b.hypo], ['COMM', b.comm], ['NEXT', b.next]].filter(([, l]) => l.length)
      .map(([t, l]) => l.length > 1 ? `${t} ×${l.length}` : t).join(' · ');
    const first = [...b.fact, ...b.hypo, ...b.comm, ...b.next][0];
    // addressed to someone it is a message, and stays in the journal with its addressee (task 383)
    const to = b.to.length ? b.to.join(',') : (a.to || undefined);
    (to ? journalAppend : cardLogAppend)({ ts: now(), project: slug, agent: by, kind: 'card', card: trace, ...(to ? { to } : {}), text: `card reported: ${tags} — ${first.slice(0, 100)}` });
  }
  /* The writer hears at once what a digest would make of its reflection: a block off the list is
   * still filed (a refusal would lose the report), and the reply says what was off. */
  if (rf) summary.reflect = { level: rf.level, source: 'field' };
  else if (textReflect) summary.reflect = { level: textReflect.level, source: 'text', ...(textReflect.problems.length ? { problems: textReflect.problems } : {}) };
  // Task learning loop (step 1, A): a reflection bound to a task with a lesson becomes a retro event.
  if (retroTask) {
    const tObj = knownTasks().find(x => String(x.id) === retroTask);
    const origin = tObj._origin || { node: JOURNAL_NODE, id: tObj.id };
    const rec = {
      by, trigger: (summary.done && summary.done.map(String).includes(String(retroTask))) ? 'close' : 'turn',
      result: rf ? rf.result : (taskRetro.result || null),
      learned: String(taskRetro.learned).trim(),
      outcome_class: (rf ? rf.obstacle : (taskRetro.obstacle || 'none')) || 'none',
      ...(taskRetro.result_ref ? { result_ref: String(taskRetro.result_ref).trim() } : {}),
    };
    // Same append-only path/order as attempt: append the origin-keyed event line, then shareMode.
    // No cache rebuild here (keeps task cache/mtimes untouched; dossier reads fold on next claim).
    withLock(TASK_EVENTS, () => appendTaskEvent({ ts: now(), node: origin.node, ev: 'retro', id: origin.id, keyed: 'origin', r: rec }));
    reflectAppendLocal({ ts: now(), project: tObj.project || slug, agent: by, kind: 'retro', task: retroTask, text: `lesson #${retroTask}: ${rec.learned}` });
    summary.retro = { task: retroTask, by, trigger: rec.trigger };
  }
  /* A report addressed to someone (to, or TO: lines) reaches that role's queue (task 383). It was
   * written to the card and the journal with the addressee on it, and no reader takes either: a
   * head's question that held up a live step sat there unread. */
  const toList = (b.to.length ? b.to.join(',') : String(a.to || '')).split(/[,\s]+/).map(x => x.trim()).filter(Boolean);
  /* A head's `blocked` report with no addressee goes to the role above it — the `head:` of its role
   * card (task 383, second half). A head filed "escalating to the orchestrator" as a journal line
   * and held its track for an hour and a half: the journal has no reader that acts, and the only
   * catch was a sensor guessing an escalation from the words. The kind says it waits on someone;
   * the role card says who. A worker's report is not routed: its head's sensor reads the journal
   * by author. With no `head:` on the card the reply says the report reached no queue. */
  if (!toList.length && !a.private && a.kind === 'blocked') {
    const me = roleRegistry().get(String(by).toLowerCase());
    if (me && me.rank === 'head') {
      if (me.head) { toList.push(me.head); summary.routedBlocked = me.head; }
      else summary.undeliveredNote = `a blocked report from a head reached no queue: the role card of ${by} names no head: above it, ` +
        'and the journal has no reader that acts — name the addressee with to, or set head: on the role card.';
    }
  }
  if (toList.length && !a.private) {
    const body = [...b.comm, ...b.handoff, ...b.note];
    const lines = body.length ? body : String(a.text || '').split('\n').filter(l => l.trim() && !/^\s*TO\s*:/i.test(l));
    const text = `report by ${by} on ${slug} (journal ${now()}):\n` + lines.join('\n');
    for (const to of new Set(toList)) {
      if (/^(fleet|all|everyone)$/i.test(to)) continue;   // a public addressee: every reader filters the journal for it
      const r = reportDelivery ? reportDelivery(to, text, { from: by, task: a.task }) : { ok: false, why: 'no queue transport in this process' };
      if (r.ok) (summary.delivered ||= []).push({ to: r.role, ...(r.role !== to ? { asGiven: to } : {}) });
      else (summary.undelivered ||= []).push({ to, why: r.why });
    }
    if (summary.undelivered) summary.undeliveredNote = `not delivered: ${summary.undelivered.map(x => `${x.to} (${x.why})`).join('; ')} — ` +
      'the lines are in the card and the journal, which no reader takes; send it with hub_queue_send to a role with a queue.';
  }
  // A report whose every line missed (a DONE: that matched nothing) writes nowhere, so the choke
  // point inside journalAppend misses it — and filing one is unmistakably somebody acting.
  touchPresenceIfOwner(by);
  /* The digest's age, said at the one moment the caller has fresh facts in hand. hub_status and
   * hub_brief flag a stale digest, but nobody calls them while reporting; hub_report is the call
   * every session makes with the facts that would fix it (task maple-81). Measured AFTER the
   * write, so a report that just moved the journal on counts against the digest it left behind. */
  const cardNow = readCard(project);
  if (cardNow) {
    const { at: touched, by: touchedBy } = cardStamp(cardNow);
    if (touched) {
      const staleDays = a.staleDays ?? 7;
      summary.digestAgeDays = daysSince(touched);
      const lag = digestLag(touched, lastJournalByProject()[slug], staleDays);
      if (lag) {
        summary.digestStale = lag;
        summary.hint = `digest is ${summary.digestAgeDays} day(s) old and ${lag.daysBehind} day(s) behind this project's journal — ` +
          `last set ${touched}${touchedBy ? ' by ' + touchedBy : ''}. Fix the lines that went stale with hub_card_set({replace:[{from,to}]}) ` +
          `(\`hub card ${slug} --replace "<old>" --with "<new>"\`), or rewrite it with digest.`;
      }
    }
  }
  /* Only a report the hub took whole is "already filed": one that reached no queue or had a DONE:
   * refused may be sent again once the cause is fixed, and must then file. */
  const partly = summary.undelivered || summary.undeliveredNote || summary.doneMissed.length || summary.doneNotYours ||
    summary.doneDefectBare || summary.doneNoGround;
  if (!partly) writeCache(FILED, { ...filedReports(), [repeatKey]: { ms: Date.now(), ts: now() } });
  return withOpenBlocks(summary, by);
}
