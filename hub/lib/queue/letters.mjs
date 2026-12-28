/**
 * letters.mjs — what people wrote into the projects' chats and nobody has answered yet.
 *
 * A project's chat is the queue named after it (queues/<project>.<node>.queue.md); an application on a
 * person's device appends to it with no hub server in between. A letter is a block by a person: an owner
 * role, or an id of the series a device's chat keeps, `<node>-chat-<N>`.
 *
 * Read is not answered. A letter is closed by what is said in the chat after it, or by a line of the
 * ack log, {answered: <id>}, that queue send writes for the letters its message answers and
 * `hub queue ack <project> <id> --no-answer` for one that needs none. A plain ack leaves it open.
 */
import fs from 'node:fs';
import path from 'node:path';
import { HUB, now, parseTs, slugify } from '../base/env.mjs';
import { appendWhole, readDir, readObject, readText, shareMode, withLock } from '../base/fs.mjs';
import { RESERVED_CARDS, cardPath } from '../core/cards-read.mjs';
import { resolveContext } from '../core/claims-store.mjs';
import { loadPresence, presenceAlive, presenceSnapshots } from '../core/presence-presence.mjs';
import { ownerRoles, projectHeadFor, roleOffState, roleRegistry } from '../core/rules-read.mjs';
import { answerer } from '../answerer.mjs';
import { acksPath, listShards, nodeName, pidAlive } from './files.mjs';
import { blocksIn, idOf, readAcks, writeAck } from './blocks.mjs';

const LETTER_DAYS = 14;          // an older one is no letter to hand out: hub queue status still counts it
const HERE_MIN = 15;             // a role that waited or read within this is here, heartbeat or none
const FACTS_MS = 30000;          // who is here, asked again by a waiter that polls every two seconds
const HAND_OUTS = 3;             // as for any block whose reader's session ended (wait.mjs)
const ms = (ts) => { const t = ts ? parseTs(ts).getTime() : NaN; return Number.isFinite(t) ? t : null; };

/** A queue named after a project: people write there, whatever else it is. */
export const hasChat = (name) => !!name && slugify(name) === name && !RESERVED_CARDS.has(name) && fs.existsSync(cardPath(name));
/** A queue that is a project's chat and nothing else: no live role of the same name reads it as its own. */
export function isProjectChat(name) {
  if (!hasChat(name)) return false;
  const reg = roleRegistry();
  return !reg.has(name) || !!roleOffState(name, reg);
}
export const isLetter = (b, owners = ownerRoles()) => b.id != null && (/-chat-\d+$/.test(String(b.id)) || owners.includes(b.from));

/* One file: its letters, when somebody else last wrote, and what the ack log closes. Read again only
 * when the file or its ack log changed. */
const files = new Map();
const sig = (file) => { try { const s = fs.statSync(file); return `${s.size}.${s.mtimeMs}`; } catch { return '-'; } };
function fileLetters(full, owners, nowMs) {
  const key = [sig(full), sig(acksPath(full)), owners.join()].join('|');
  const had = files.get(full);
  if (had && had.key === key) return had;
  const acks = readAcks(acksPath(full));
  const aside = new Set(acks.filter(a => a.aside != null).map(a => idOf(a.aside)));
  const blocks = blocksIn(readText(full) ?? '');
  const e = { key, acks, letters: blocks.filter(b => isLetter(b, owners) && nowMs - (ms(b.ts) ?? 0) < LETTER_DAYS * 86400000),
    said: Math.max(0, ...blocks.filter(b => !isLetter(b, owners) && !aside.has(b.id)).map(b => ms(b.ts) ?? 0)),
    answered: acks.filter(a => a.answered != null).map(a => idOf(a.answered)) };
  files.set(full, e);
  return e;
}

/** The open letters of every project, or of one: Map(project -> letters, oldest first). */
export function openLetters(root, { project = null, nowMs = Date.now() } = {}) {
  const qdir = path.join(root, 'queues'), owners = ownerRoles(), byProject = new Map();
  for (const s of listShards(qdir)) {
    if (project && s.role !== project) continue;
    if (!byProject.has(s.role)) byProject.set(s.role, hasChat(s.role) ? [] : null);
    const list = byProject.get(s.role);
    if (list) list.push({ file: s.file, ...fileLetters(path.join(qdir, s.file), owners, nowMs) });
  }
  const out = new Map();
  for (const [name, list] of byProject) {
    if (!list || !list.some(f => f.letters.length)) continue;
    const said = Math.max(...list.map(f => f.said)), answered = new Set(list.flatMap(f => f.answered));
    // a clock of minutes: an answer in the letter's own minute is known by its line in the ack log only
    const open = list.flatMap(f => f.letters.filter(b => !answered.has(b.id) && (ms(b.ts) ?? 0) >= said)
      .map(b => ({ project: name, file: f.file, id: b.id, ts: b.ts, from: b.from, task: b.task, text: b.body.trim(), acks: f.acks })));
    if (open.length) out.set(name, open.sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0)));
  }
  return out;
}

/** duty.json: {role, handoffMin, projects: [the duty keeps to these, all when absent], leads: {project: role}}. */
export const dutyFile = () => path.join(HUB, 'duty.json');
export const dutyConfig = () => readObject(dutyFile(), {});
export const onDutyFor = (duty, project) => !Array.isArray(duty.projects) || duty.projects.includes(project);

/* When a role was last seen on this node or by another's roster: a heartbeat within its term, or a
 * wait on its queue going on now. */
function seenAt(root, role, rows, nowMs) {
  let at = null;
  for (const r of rows) if ((r.role === role || r.agent === role) && presenceAlive(r, nowMs)) at = Math.max(at ?? 0, ms(r.last_seen) ?? 0);
  const waiter = path.join(root, '.qstate', `${role}.waiter`);
  try {
    const w = JSON.parse(readText(waiter) ?? 'null');
    if (w && pidAlive(w.pid)) at = Math.max(at ?? 0, Date.parse(w.since) || 0);
  } catch { /* a marker caught half written: the next look reads it */ }
  if (at == null) {   // no heartbeat and no wait: what it was handed or acked lately says it is here
    for (const f of readDir(path.join(root, 'queues'))) {
      if (!f.endsWith('.acks') || !(f === `${role}.acks` || f.startsWith(role + '.'))) continue;
      for (const a of readAcks(path.join(root, 'queues', f)).slice(-20)) {
        const t = a.status === 'acked' || (a.status === 'delivered' && !a.to) ? ms(a.ts) : null;
        if (t != null && nowMs - t < HERE_MIN * 60000) at = Math.max(at ?? 0, t);
      }
    }
  }
  return at;
}

const facts = new Map();   // project -> { at, lead, sessions, duty }
function factsOf(root, project, nowMs) {
  const had = facts.get(root + '\n' + project);
  if (had && nowMs - had.at < FACTS_MS && nowMs >= had.at) return had;
  const duty = dutyConfig(), reg = roleRegistry(), rows = [...loadPresence(), ...presenceSnapshots().flatMap(s => s.agents)];
  const leadRole = (duty.leads || {})[project] || projectHeadFor(project).head;
  const seen = leadRole ? seenAt(root, leadRole, rows, nowMs) : null;
  const owners = ownerRoles();
  const sessions = rows.filter(r => r.cwd && presenceAlive(r, nowMs) && reg.get(slugify(r.role || r.agent))?.rank !== 'worker' &&
    !owners.includes(r.role || r.agent) && resolveContext(r.cwd).project === project)
    .map(r => ({ role: r.role || r.agent, seen: ms(r.last_seen) ?? 0 }));
  const e = { at: nowMs, duty: duty.role && onDutyFor(duty, project) && !roleOffState(duty.role, reg) ? duty : { ...duty, role: null }, sessions,
    lead: leadRole && !roleOffState(leadRole, reg) ? { role: leadRole, seen, here: seen != null } : null };
  facts.set(root + '\n' + project, e);
  return e;
}

/** Who answers in a project's chat now. `me`: names the caller goes by, so here by asking; `inProject`: it works in the project's folder. */
export function projectAnswerer(root, project, { me = [], inProject = false, letters = null, nowMs = Date.now() } = {}) {
  const f = factsOf(root, project, nowMs);
  const open = letters ?? openLetters(root, { project, nowMs }).get(project) ?? [];
  const lead = f.lead && me.includes(f.lead.role) ? { ...f.lead, seen: nowMs, here: true } : f.lead;
  const sessions = inProject && me.length ? [{ role: me[0], seen: nowMs }, ...f.sessions.filter(s => s.role !== me[0])] : f.sessions;
  return answerer({ lead, sessions, duty: f.duty, since: open.length ? ms(open[0].ts) : null, nowMs });
}

/** The open letters this reader is to see: it answers in that chat, now or before the letter was handed on.
 *  `me`: the names it goes by; `project`: the one whose folder it works in, if any. */
export function lettersFor(root, me, { project = null, nowMs = Date.now() } = {}) {
  if (!me.length) return [];
  const out = [];
  for (const [name, letters] of openLetters(root, { nowMs })) {
    const who = projectAnswerer(root, name, { me, inProject: project === name, letters, nowMs });
    if (who.readers.some(r => me.includes(r))) out.push(...letters);
  }
  return out;
}

/* One hand-out per role: a "delivered" line with `to`. Again only when the session that took it is gone. */
function due(l, role, gone) {
  const mine = l.acks.filter(a => a.status === 'delivered' && a.to === role && idOf(a.id) === l.id);
  return !mine.length || (mine.length < HAND_OUTS && !!mine.at(-1).holder && mine.at(-1).node === nodeName() && gone(mine.at(-1).holder));
}
/** What a wait of `role` hands out: each letter whole, under its header, with how it is answered. */
export function takeLetters(root, role, { holder = null, gone = () => false, nowMs = Date.now() } = {}) {
  const parts = [];
  for (const l of lettersFor(root, [role], { nowMs })) {
    if (l.project === role || !due(l, role, gone)) continue;
    const af = acksPath(path.join(root, 'queues', l.file));
    const took = withLock(af, () => {
      if (!due({ ...l, acks: readAcks(af) }, role, gone)) return false;   // another wait of the role was first
      writeAck(af, l.id, 'delivered', { to: role, ...(holder ? { holder } : {}), node: nodeName() });
      return true;
    });
    if (took) parts.push(`## ${l.ts} · from ${l.from} · id ${l.id}${l.task ? ` · task #${l.task}` : ''}\n` +
      `(chat of ${l.project}: a person waits for an answer. Answer there: hub queue send ${l.project} "..." --from ${role}; ` +
      `it needs none: hub queue ack ${l.project} ${l.id} --no-answer)\n${l.text}\n`);
  }
  return parts;
}

function note(root, file, line) {
  const af = acksPath(path.join(root, 'queues', file));
  appendWhole(af, JSON.stringify(line) + '\n'); shareMode(af);
}
/** The message `by` just wrote into the chat answers the letters open there; returns their ids. */
export function answerLetters(root, project, by) {
  const open = openLetters(root, { project }).get(project) ?? [];
  for (const l of open) note(root, l.file, { answered: l.id, by, ts: now() });
  return open.map(l => l.id);
}
/** A block in the chat that answers nobody (a question of a task): the letters before it stay open. */
export const markAside = (root, file, id) => note(root, path.basename(file), { aside: id, ts: now() });
/** Is `id` a letter of this chat that nobody has answered? */
export const letterOpen = (root, project, id) => (openLetters(root, { project }).get(project) ?? []).some(x => x.id === idOf(id));
/** `hub queue ack <project> <id> --no-answer`: the letter needs no answer. */
export function closeLetter(root, project, id, by) {
  const l = (openLetters(root, { project }).get(project) ?? []).find(x => x.id === idOf(id));
  if (!l) return false;
  note(root, l.file, { answered: l.id, by, ts: now(), none: true });
  return true;
}
