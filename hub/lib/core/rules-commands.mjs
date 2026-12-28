/**
 * rules-commands.mjs — the team rules, roles switched on and off, laws, the goal and what holds it.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { LEVELS, entryReflect, isExampleRule, isNoRule, promoteCandidates, reflectDigest, ruleId, ruleKey, sameRule } from '../reflect.mjs';
import { signTaskEvent } from '../keys.mjs';
import { checkHold, holdsSummary, applyResults, HOLD_LIMITS } from '../holds.mjs';
import { HUB, JOURNAL_NODE, PROJ, TASK_EVENTS, now, parseTs, slugify } from '../base/env.mjs';
import { assertProse, requireAuthor } from '../base/guard.mjs';
import { appendHistory, atomicWrite, readText, withLock } from '../base/fs.mjs';
import { canonProject, cardPath, liveHeading, projectSlugSet, readCard, sectionBody } from './cards-read.mjs';
import { goalClosure, goalsOf, lawRuler, projectGoal, projectLaws, roleOffState, roleRegistry } from './rules-read.mjs';
import { appendTaskEvent, reflectEntries, sinceToMs } from './journal-read.mjs';
import { cardTrace, journalAppend } from './journal-write.mjs';
import { loadTasks, rebuildTaskCache, stampAfter } from './tasks-store.mjs';
import { TRIVIAL_ACCEPT, acceptBashOnly, acceptBashOnlyWhy, acceptMuteTail, acceptMuteWhy } from './tasks-fields.mjs';
import { cutTo } from './tasks-review-state.mjs';
import { runTaskUpdate } from './tasks-update.mjs';
import { eligibleOpen } from './views-next.mjs';
import { resolveTaskRef } from './report-report.mjs';
import { cardBaseFor, editSection, rotateCardOverflow } from './cards-edit.mjs';
import { runResourceSet } from './graph-resources.mjs';
import { assertPersonalPathAllowed } from '../base/personal.mjs';

export function runRoleOff(a = {}) {
  const author = requireAuthor(a.by, 'by');
  // slugify('') is a default name, not nothing: the empty argument is caught before it
  if (!String(a.role || '').trim()) throw new Error('role required: the role to switch off');
  if (!String(a.heir || '').trim()) throw new Error('--heir required: the role that takes its open tasks and anything addressed to it');
  const role = slugify(a.role), heir = slugify(a.heir);
  if (heir === role) throw new Error('the heir must be another role');
  const why = String(a.why || '').trim();
  if (!why) throw new Error('--why required: the owner\'s word that switched it off');
  if (/[\r\n]/.test(why)) throw new Error('--why: one line');
  const reg = roleRegistry();
  const h = reg.get(heir);
  if (!h) throw new Error(`no role "${heir}" on record: the heir must be a declared role (hub resource list --type role)`);
  if (h.status === 'off') throw new Error(`the heir ${heir} is itself switched off`);
  const keep = new Set((a.keep || []).map(String));
  const since = now();
  runResourceSet({ slug: role, type: 'role', status: 'off', attrs: { off_since: since, heir: `[[${heir}]]`, off_why: why }, by: author });
  const moved = [], kept = [];
  for (const t of loadTasks().tasks) {
    if (t.status !== 'open' || !t.assignee || slugify(t.assignee) !== role) continue;
    if (keep.has(String(t.id))) { kept.push(t.id); continue; }
    runTaskUpdate({ id: t.id, assignee: heir, by: author });
    moved.push(t.id);
  }
  journalAppend({ ts: now(), project: reg.get(role)?.project || 'general', agent: author, kind: 'note',
    text: `role ${role} switched off (${why}); heir ${heir}; ${moved.length} open task(s) handed over${kept.length ? ', ' + kept.length + ' kept' : ''}` });
  return { ok: true, role, heir, since, why, moved, kept };
}

export function runRoleOn(a = {}) {
  const author = requireAuthor(a.by, 'by');
  if (!String(a.role || '').trim()) throw new Error('role required: the role to switch on');
  const role = slugify(a.role);
  const off = roleOffState(role);
  if (!off || off.status !== 'off') throw new Error(`role ${role} is not switched off`);
  runResourceSet({ slug: role, status: 'live', attrs: { off_since: '', heir: '', off_why: '' }, by: author });
  journalAppend({ ts: now(), project: roleRegistry().get(role)?.project || 'general', agent: author, kind: 'note',
    text: `role ${role} switched on; its tasks stay with ${off.heir || 'whoever holds them'}` });
  return { ok: true, role, was: off };
}

/** The reflection digest of one project (reflect.mjs → reflectDigest), over a window. */
export function runReflect(a = {}) {
  if (!a.project || typeof a.project !== 'string') throw new Error('project required: hub reflect --project <project>');
  if (a.level != null && !LEVELS.includes(a.level)) throw new Error(`level "${a.level}" is not one of ${LEVELS.join(' | ')}`);
  const sinceMs = sinceToMs(a.since ?? '7d');
  const set = projectSlugSet(a.project);
  const entries = [];
  for (const e of reflectEntries(sinceMs)) if (set.has(e.project) && parseTs(e.ts).getTime() >= sinceMs) entries.push(e);
  entries.sort((x, y) => parseTs(x.ts) - parseTs(y.ts));
  return { project: canonProject(a.project), since: new Date(sinceMs).toISOString().slice(0, 16).replace('T', ' '),
    ...reflectDigest(entries, { level: a.level ?? null }) };
}

/** The candidates for a project's laws over a window (default 7 days), with the laws it has. */
export function runPromote(a = {}) {
  if (!a.project || typeof a.project !== 'string') throw new Error('project required: hub reflect --promote --project <project>');
  const sinceMs = sinceToMs(a.since ?? '7d');
  const set = projectSlugSet(a.project);
  const entries = [];
  for (const e of reflectEntries(sinceMs)) {
    const ms = set.has(e.project) ? parseTs(e.ts).getTime() : NaN;
    if (ms >= sinceMs) entries.push({ e, ms });
  }
  entries.sort((x, y) => x.ms - y.ms);
  const said = [], rejected = [];
  for (const { e, ms } of entries) {
    if (e.law && (e.law.verdict === 'rejected' || e.law.verdict === 'retired') && e.law.rule) { rejected.push({ rule: e.law.rule, ms, ts: e.ts }); continue; }
    const r = entryReflect(e);
    if (r && r.rule && !isNoRule(r.rule) && !isExampleRule(r.rule)) said.push({ rule: r.rule, role: e.agent || '?', ts: e.ts, ms });
  }
  const laws = projectLaws(a.project);
  return { project: canonProject(a.project), since: new Date(sinceMs).toISOString().slice(0, 16).replace('T', ' '),
    laws, candidates: promoteCandidates(said, { laws: laws.map(l => l.rule), rejected }) };
}

/** The head's verdict on one candidate, by its id: `accept` makes it a law of the project, `reject`
 *  takes it off the list. A project whose head is a role card is the head's to rule on (or a fleet
 *  role's, above the heads); with no head on record, whoever signs.
 *
 *  A head can also DICTATE a law: `rule` is the text itself, and nothing has to have grown it
 *  first. A candidate is a rule two roles said, so a project
 *  whose roles never reflected had no law to accept at all — and the head's own word was the only
 *  way to write one. The right is the same (the head's, or a fleet role's), the line in the card is
 *  the same, and the journal says the law was dictated, not grown. Saying it again is refused with
 *  the law that is already there, so the card holds one line per rule. */
export function runLaw(a = {}) {
  if (!['accept', 'reject'].includes(a.verdict)) throw new Error(`verdict "${a.verdict}" is not one of accept | reject`);
  const by = requireAuthor(a.by, 'by');
  const id = String(a.id ?? '').trim().toLowerCase();
  const dictated = String(a.rule ?? '').replace(/\s+/g, ' ').trim();
  if (!id && !dictated) throw new Error('id required: the candidate\'s id, as hub reflect --promote lists it — or rule, the text of a law the head dictates');
  if (id && dictated) throw new Error('id or rule, not both: a candidate is ruled on by its id, a law the head dictates by its own text');
  const project = canonProject(a.project);
  lawRuler(a.project, by);
  const reason = String(a.reason ?? '').replace(/\s+/g, ' ').trim();

  // The law the head dictates: the same line in the card, the same right, and a journal entry that
  // says where the rule came from — dictated, not grown out of a reflection.
  if (dictated) {
    if (a.verdict !== 'accept') throw new Error(`a law the head dictates is accepted, not rejected: ${dictated.slice(0, 120)}`);
    const already = projectLaws(project).find(l => sameRule(l.rule, dictated));
    if (already) throw new Error(`a law of ${project} already says: ${already.rule}`);
    const prevCard = readCard(project);
    const before = prevCard || cardBaseFor(project);
    const section = liveHeading(before, 'laws');
    fs.mkdirSync(PROJ, { recursive: true });
    const rot = rotateCardOverflow(editSection(before, section, `- ${now()} (${by}): ${dictated}`, 'append'), project, by);
    atomicWrite(cardPath(project), rot.text);
    const trace = cardTrace(prevCard, rot.text, [section], 'law', rot.moved);
    const src = String(a.provenance ?? '').trim();
    journalAppend({ ts: now(), project, agent: by, kind: 'decision',
      law: { verdict: 'accepted', rule: dictated, dictated: true },
      text: `law accepted (dictated): ${dictated.slice(0, 160)}${reason ? ' (' + reason + ')' : ''}${src ? ' · src: ' + src : ''}`,
      ...(trace ? { card: trace } : {}) });
    return { ok: true, project, verdict: 'accepted', rule: dictated, dictated: true, section, card: cardPath(project) };
  }

  const p = runPromote({ project: a.project, since: a.since });
  const c = p.candidates.find(x => x.id === id || x.variants.some(v => ruleId(v.rule) === id));
  if (!c) throw new Error(`no candidate ${id} for ${p.project} since ${p.since}; hub reflect --promote --project ${p.project} lists them`);
  const law = { verdict: a.verdict === 'accept' ? 'accepted' : 'rejected', id: c.id, rule: c.rule, count: c.count, roles: c.by, ...(reason ? { reason } : {}) };
  let section = null, trace = null;
  if (law.verdict === 'accepted') {
    const prevCard = readCard(p.project);
    const before = prevCard || cardBaseFor(p.project);
    section = liveHeading(before, 'laws');
    fs.mkdirSync(PROJ, { recursive: true });
    const rot = rotateCardOverflow(editSection(before, section, `- ${now()} (${by}): ${c.rule}`, 'append'), p.project, by);
    atomicWrite(cardPath(p.project), rot.text);
    trace = cardTrace(prevCard, rot.text, [section], 'law', rot.moved);
  }
  journalAppend({ ts: now(), project: p.project, agent: by, kind: 'decision', law,
    text: `${law.verdict === 'accepted' ? 'law accepted' : 'law candidate rejected'}: ${c.rule.slice(0, 160)}${reason ? ' (' + reason + ')' : ''}`,
    ...(trace ? { card: trace } : {}) });
  return { ok: true, project: p.project, verdict: law.verdict, id: c.id, rule: c.rule, count: c.count, ...(section ? { section, card: cardPath(p.project) } : {}) };
}

/* ── Retiring a law ──
 * Laws were only ever added: the section is never rotated, hub_context hands every law to every
 * role of the project, and one card reached 116 laws, 17 KB, read at the start of every session,
 * until 35 were moved out by hand. A law is retired by its head the way it was accepted: by its id
 * (hub reflect --laws --json lists them) or its text, with a reason. The line goes to the project's
 * history with the reason, the journal says so, and the rule is no candidate again until it is said
 * after the retirement, as a rejected one is. */
export function runLawRetire(a = {}) {
  const by = requireAuthor(a.by, 'by');
  const want = String(a.law ?? '').replace(/\s+/g, ' ').trim();
  if (!want) throw new Error('law required: its id as hub reflect --laws --json lists it, or its text');
  const reason = String(a.reason ?? '').replace(/\s+/g, ' ').trim();
  if (!reason) throw new Error('reason required: why the law is retired (it is kept with the law in the project\'s history)');
  if (!a.project || typeof a.project !== 'string') throw new Error('project required');
  const project = canonProject(a.project);
  lawRuler(a.project, by);
  const card = readCard(project);
  const section = card ? liveHeading(card, 'laws') : null;
  const body = card ? sectionBody(card, section) : null;
  if (body == null) throw new Error(`${project} has no laws`);
  const laws = projectLaws(project);
  const id = want.toLowerCase();
  let hit = laws.filter(l => l.id === id);
  if (!hit.length) hit = laws.filter(l => ruleKey(l.rule) === ruleKey(want));
  if (!hit.length) hit = laws.filter(l => sameRule(l.rule, want));
  if (!hit.length) throw new Error(`no law of ${project} is "${want.slice(0, 120)}"; hub reflect --laws --project ${project} --json lists them with their ids`);
  if (hit.length > 1) throw new Error(`"${want.slice(0, 80)}" matches ${hit.length} laws of ${project}; name one by its id: ` + hit.map(l => `${l.id} ${l.rule.slice(0, 60)}`).join('; '));
  const law = hit[0];
  const lines = body.split('\n');
  const at = lines.findIndex(l => l === law.line);
  if (at === -1) throw new Error(`the law's line moved while it was read; run it again`);
  lines.splice(at, 1);
  const next = editSection(card, section, lines.join('\n').replace(/^\n+|\s+$/g, ''), 'set');
  atomicWrite(cardPath(project), next);
  const hist = appendHistory(project, `\n---\n### law retired ${now()} by ${by}: ${reason}\n${law.line}\n`);
  const trace = cardTrace(card, next, [section], 'law', []);
  journalAppend({ ts: now(), project, agent: by, kind: 'decision',
    law: { verdict: 'retired', id: law.id, rule: law.rule, reason },
    text: `law retired: ${law.rule.slice(0, 160)} (${reason})`, ...(trace ? { card: trace } : {}) });
  return { ok: true, project, verdict: 'retired', id: law.id, rule: law.rule, reason, history: hist, left: laws.length - 1 };
}

export function runGoal(a = {}) {
  if (!a.project || typeof a.project !== 'string') throw new Error('project required: hub goal <project> <task-id> --by <head>');
  const project = canonProject(a.project);
  if (a.task == null && !a.clear) {
    const id = projectGoal(project);
    const tasks = loadTasks().tasks;
    const t = id ? tasks.find(x => String(x.id) === String(id)) : null;
    const closure = id ? goalClosure(tasks, id) : new Set();
    const { list, offHeld } = eligibleOpen(tasks, { project });
    const onWay = (l) => l.filter(x => closure.has(String(x.id))).map(x => x.id);
    const off = onWay(offHeld);
    return { project, goal: id, text: t ? t.text : null, status: t ? t.status : null, open: closure.size,
      ready: onWay(list), ...(off.length ? { off } : {}) };
  }
  const by = requireAuthor(a.by, 'by');
  lawRuler(a.project, by);
  let id = null;
  if (!a.clear) {
    const ref = resolveTaskRef(String(a.task).replace(/^#/, ''), loadTasks().tasks, {});
    if (!ref.known) throw new Error(`no task #${a.task}: a goal is a task the hub holds (an epic, as a rule)`);
    id = ref.id;
  }
  const prevCard = readCard(project);
  const before = prevCard || cardBaseFor(project);
  const section = liveHeading(before, 'goal');
  fs.mkdirSync(PROJ, { recursive: true });
  const next = editSection(before, section, id ? `#${id} (set ${now()} by ${by})` : '(none)', 'set');
  atomicWrite(cardPath(project), next);
  const trace = cardTrace(prevCard, next, [section], 'goal', []);
  journalAppend({ ts: now(), project, agent: by, kind: 'decision', goal: id,
    text: id ? `goal of ${project}: #${id}${a.reason ? ' (' + String(a.reason).trim() + ')' : ''}` : `goal of ${project} cleared`, ...(trace ? { card: trace } : {}) });
  return { ok: true, project, goal: id };
}

const OPERATOR_SCAFFOLD = [
  '## Rhythm',
  '',
  '<when the work actually happens; strong days and dead days>',
  '',
  '## Interface',
  '',
  '<how to talk to this human: framing that works, batching, one question or several>',
  '',
  '## Boundaries',
  '',
  '<what is never collected or structured. Agents READ this section and never edit it.>',
  '',
].join('\n');

export function runOperatorGet() {
  assertPersonalPathAllowed(HUB, 'owner/operator.md');
  assertPersonalPathAllowed(HUB, 'projects/operator.md');
  const card = readCard('operator');
  if (card) return { exists: true, card, path: cardPath('operator') };
  return { exists: false, card: null, path: cardPath('operator'),
    hint: 'no operator card yet. Create it with hub_card_set({project:"operator", digest:"<who this is in the system>", by:"..."}) — ' +
      'then fill Rhythm / Interface / Boundaries with hub_section_add. Boundaries is the owner\'s section: agents read it, never edit it.',
    scaffold: OPERATOR_SCAFFOLD };
}

/** The constitution, and the one shape an amendment may take. `teamRoot` is passed IN by the
 *  caller (the CLI and the server both resolve it) — core has no business walking directories. */
export function rulesFilePath(teamRoot) {
  const candidates = [path.join(HUB, 'AGENTS.md')];
  if (teamRoot && teamRoot !== HUB) candidates.push(path.join(teamRoot, 'AGENTS.md'));
  for (const p of candidates) { try { if (fs.existsSync(p)) return p; } catch {} }
  return null;
}

export function runRules(a = {}) {
  const file = rulesFilePath(a.teamRoot) || path.join(HUB, 'AGENTS.md');
  const text = readText(file) ?? '';
  if (!a.append) {
    return { file, exists: !!text, text: text || null,
      ...(text ? {} : { hint: 'no AGENTS.md in this hub — run hub init, or write the team rules there. hubd mechanics live in the generated HUBD.md; AGENTS.md is for the rules YOU set.' }) };
  }
  const by = requireAuthor(a.by, 'by');
  const line = String(a.append).trim();
  if (!line) throw new Error('append: nothing to add');
  const HEAD = '## Amendments';
  // Appended, never edited in place: an amendment that rewrites an existing rule destroys the
  // record of what the rule USED to say, which is exactly what an incident needs to quote.
  const body = `- ${now()} (${by}): ${line}`;
  const next = text.includes(HEAD)
    ? editSection(text, 'Amendments', body, 'append')
    : (text.replace(/\s*$/, '') + `\n\n${HEAD}\n\n${body}\n`);
  atomicWrite(file, next);
  journalAppend({ ts: now(), project: 'general', agent: by, kind: 'decision', text: 'rules amended: ' + line.slice(0, 120) });
  return { ok: true, file, appended: body };
}

/* One task by id — the counterpart hub_resource_get always had and tasks did not. Without it,
 * knowing a number but not its project meant guessing project × status combinations against
 * hub_task_list (three wasted calls, in the session that filed this). Returns the dependency
 * edges in BOTH directions, since "what is this waiting on / what waits on it" is the question
 * that follows every lookup of a single task. */
/* ── holds: what must be true for a project's goal (holds.mjs) ──────────────────────────────
 * The holds live on the goal task, so they travel with it between nodes as its other fields do
 * and are gone from view when the goal moves to another task. Numbers are never reused: a hold
 * taken off the list is marked dropped and keeps its number, so "hold 7" means one statement
 * for as long as the goal lives. */
function goalTaskOf(projectName) {
  const project = canonProject(projectName);
  const id = projectGoal(project);
  if (!id) throw new Error(`${project} has no goal: holds are what must be true for the goal, so set it first (hub goal ${project} <task-id> --by <head>)`);
  const db = loadTasks();
  const t = db.tasks.find(x => String(x.id) === String(id));
  if (!t) throw new Error(`the goal of ${project} is #${id}, and the hub holds no such task`);
  return { project, t };
}
const holdsOf = (t) => Array.isArray(t.holds) ? t.holds : [];
function writeHolds(t, holds, author) {
  const origin = t._origin || { node: JOURNAL_NODE, id: t.id };
  appendTaskEvent(signTaskEvent({ ts: stampAfter(t), node: origin.node, ev: 'set', id: origin.id, keyed: 'origin', patch: { holds } }, author));
  rebuildTaskCache();
}

/** The holds of a project's goal, the gap first. Read-only. */
export function runHolds(a = {}) {
  if (!a.project || typeof a.project !== 'string') throw new Error('project required: hub holds <project>');
  const { project, t } = goalTaskOf(a.project);
  const s = holdsSummary(holdsOf(t));
  return { project, goal: t.id, text: t.text, total: s.total, counts: s.counts, gap: s.gap, rows: s.rows,
    how: 'A reading is the writer\'s own statement: it waits for the words of the one who decides (said). UNCHECKED is a risk nobody looks at: give it a check, or have it accepted. ' +
      'hub holds run <project> runs the machine checks whose folder is on this node.' };
}

/** Write one hold: a new one (no `n`), a change to one (`n`), or its removal from the list
 *  (`drop` with a reason). The head's, or a fleet role's, as the goal itself is. */
export function runHoldSet(a = {}) {
  if (!a.project || typeof a.project !== 'string') throw new Error('project required');
  const author = requireAuthor(a.by, 'by');
  return withLock(TASK_EVENTS, () => {
    const { project, t } = goalTaskOf(a.project);
    lawRuler(project, author, 'the holds of the goal');
    const holds = holdsOf(t).map(h => ({ ...h }));
    const n = a.n == null || a.n === '' ? null : Number(a.n);
    const prev = n == null ? null : holds.find(h => h.n === n);
    if (n != null && !prev) throw new Error(`no hold ${a.n} on the goal #${t.id} of ${project} (hub holds ${project})`);
    if (prev && prev.dropped) throw new Error(`hold ${n} was dropped ${prev.dropped.ts} by ${prev.dropped.by}: ${prev.dropped.why}. A dropped hold stays dropped; write the statement as a new one.`);
    if (a.drop != null && a.drop !== false) {
      if (!prev) throw new Error('drop: n required: the number of the hold to take off the list');
      const why = String(a.drop === true ? '' : a.drop).replace(/\s+/g, ' ').trim();
      if (!why) throw new Error('drop: the reason required: a statement that had to be true stops being required for a reason, and the list keeps it');
      prev.dropped = { by: author, ts: now(), why };
      writeHolds(t, holds, author);
      journalAppend({ ts: now(), project, agent: author, kind: 'decision', text: `hold ${n} of the goal #${t.id} dropped: ${cutTo(prev.text, 100)} (${cutTo(why, 120)})` });
      return { ok: true, project, goal: t.id, n, dropped: true };
    }
    const shape = checkHold(a, prev, HOLD_LIMITS);
    assertProse(shape.text, 'hold');
    if (shape.kind === 'machine') {
      if (/[\r\n]/.test(String(a.check ?? ''))) throw new Error('hold: check is one line (it runs with sh -c)');
      if (TRIVIAL_ACCEPT.test(shape.check)) throw new Error(`hold: check "${shape.check}" cannot fail, so it shows nothing; name the command that fails when the statement stops being true`);
      const tail = acceptMuteTail(shape.check);
      if (tail) throw new Error(`hold: check: ${acceptMuteWhy(tail)}`);
      const bashOnly = acceptBashOnly(shape.check);
      if (bashOnly) throw new Error(`hold: check: ${acceptBashOnlyWhy(bashOnly)}`);
    }
    let rec;
    if (prev) {
      // a new way to check it, or a new command, makes the last result evidence of nothing
      const sameCheck = prev.kind === shape.kind && prev.check === shape.check && prev.dir === shape.dir;
      for (const k of ['text', 'said', 'kind', 'check', 'dir', 'human', 'unchecked']) delete prev[k];
      Object.assign(prev, shape, { by: author, ts: now() });
      if (!sameCheck) delete prev.last;
      rec = prev;
    } else {
      const live = holds.filter(h => !h.dropped).length;
      if (live >= HOLD_LIMITS.holds) throw new Error(`the goal #${t.id} has ${live} holds, ${HOLD_LIMITS.holds} at most: this is the top level of what must be true; the detail belongs to the tasks and their checks`);
      const same = holds.find(h => !h.dropped && h.text.toLowerCase() === shape.text.toLowerCase());
      if (same) throw new Error(`hold ${same.n} already says this; change it with n: ${same.n}`);
      rec = { n: holds.reduce((m, h) => Math.max(m, h.n), 0) + 1, ...shape, by: author, ts: now() };
      holds.push(rec);
    }
    writeHolds(t, holds, author);
    journalAppend({ ts: now(), project, agent: author, kind: 'decision',
      text: `hold ${rec.n} of the goal #${t.id} ${prev ? 'changed' : 'added'} [${rec.said ? rec.kind : 'reading, ' + rec.kind}]: ${cutTo(rec.text, 140)}` });
    return { ok: true, project, goal: t.id, hold: rec, added: !prev };
  });
}

/** Run the machine checks of a goal's holds whose folder is on this node, and write what
 *  flipped. A check whose folder is not here is left to the node that has it. Nothing is
 *  written when nothing changed, so it can run from a timer. */
/** Exit code of a machine check that says "not measurable now": skipped, the last result stays. */
export const HOLD_NOT_NOW = 75;
export function runHoldsRun(a = {}) {
  if (!a.project || typeof a.project !== 'string') throw new Error('project required: hub holds run <project>');
  const author = requireAuthor(a.by, 'by');
  const timeoutS = Math.max(1, Math.min(600, Number(a.timeout) || 120));
  const { project, t } = goalTaskOf(a.project);
  const only = a.n == null || a.n === '' ? null : Number(a.n);
  const results = [], skipped = [];
  for (const h of holdsOf(t)) {
    if (h.dropped || h.kind !== 'machine' || (only != null && h.n !== only)) continue;
    let isDir = false; try { isDir = fs.statSync(h.dir).isDirectory(); } catch {}
    if (!isDir) { skipped.push({ n: h.n, why: `no ${h.dir} on ${JOURNAL_NODE}` }); continue; }
    const r = spawnSync('/bin/sh', ['-c', h.check], { cwd: h.dir, timeout: timeoutS * 1000, killSignal: 'SIGKILL', stdio: 'ignore' });
    // exit 75 (EX_TEMPFAIL): the check cannot measure now (the evidence it reads is being rewritten,
    // e.g. a build run in progress) — no verdict, the hold keeps its last result. A failure read off
    // half-written evidence used to flip holds red for the length of every run, then back.
    if (r.status === HOLD_NOT_NOW) { skipped.push({ n: h.n, why: 'the check cannot measure now (exit 75), last result kept' }); continue; }
    results.push({ n: h.n, ok: r.status === 0, ...(r.error && r.error.code === 'ETIMEDOUT' ? { timedOut: true } : {}) });
  }
  if (a.dry) return { project, goal: t.id, results, skipped, flipped: [], dry: true };
  return withLock(TASK_EVENTS, () => {
    const cur = goalTaskOf(a.project).t;
    if (String(cur.id) !== String(t.id)) return { project, goal: cur.id, results: [], skipped, flipped: [], moved: true };
    const { holds, flipped } = applyResults(holdsOf(cur), results, { ts: now(), node: JOURNAL_NODE });
    if (flipped.length) {
      writeHolds(cur, holds, author);
      for (const f of flipped) {
        const h = holds.find(x => x.n === f.n);
        journalAppend({ ts: now(), project, agent: author, kind: 'note',
          text: `hold ${f.n} of the goal #${cur.id} ${f.ok ? 'holds' : 'DOES NOT HOLD'}${f.timedOut ? ` (the check ran over ${timeoutS}s and was killed: a slow check or a queue, not a measured failure)` : ''}${f.was == null ? ' (first run)' : ''}: ${cutTo(h.text, 120)} · ${cutTo(h.check, 80)}` });
      }
    }
    return { project, goal: cur.id, results, skipped, flipped };
  });
}
/** The same for every project that has a goal with a machine hold: one line for a timer. */
export function runHoldsRunAll(a = {}) {
  const out = [];
  for (const [project, g] of goalsOf(loadTasks().tasks)) {
    const t = loadTasks().tasks.find(x => String(x.id) === String(g.goal));
    if (!t || !holdsOf(t).some(h => !h.dropped && h.kind === 'machine')) continue;
    out.push(runHoldsRun({ ...a, project, n: null }));
  }
  return { projects: out };
}
