/**
 * rules-read.mjs — what binds a role, read only: the rules config, the roles and who heads what,
 * the laws of a project and its goal.
 */
import fs from 'node:fs';
import path from 'node:path';
import { ruleId } from '../reflect.mjs';
import { HUB, RESOURCES, slugify, escRe } from '../base/env.mjs';
import { readDir, readList, readObject, readText } from '../base/fs.mjs';
import { MOVED_MARK, canonProject, extractLinks, parseFront, projectSlugSet, readCard, sectionBody, sectionHeadings } from './cards-read.mjs';

/* ── Rules: which of them are checks, and which are only wishes ──
 * A rule written as prose gets broken; a rule that is a check does not. That is the whole
 * finding behind this file — gates expired silently for weeks, and attention diverged from
 * what the cards declared by an order of magnitude, while both rules sat plainly written down.
 *
 * HUB/rules.json, one file, two sections:
 *   { "strict": { "<lintId>": true, ... },
 *     "laws":   { "<lintId or audit finding id>": { "text": "<the rule, verbatim>",
 *                                                   "since": "YYYY-MM-DD", "source": "AGENTS.md" } } }
 *
 * `strict` is OPT-IN and empty by default: hubd never starts refusing work because it was
 * upgraded. `laws` is what an incident QUOTES — the point of the audit is that the only
 * authority a person reliably accepts is their own past self, with a date on it. Without a
 * local law the finding still fires; it just cites the engine's own wording and says so. */
export function rulesConfig() {
  const o = readObject(path.join(HUB, 'rules.json'), {});
  const strict = (o.strict && typeof o.strict === 'object') ? o.strict : {};
  const laws = (o.laws && typeof o.laws === 'object') ? o.laws : {};
  // Which projects are money bets. DECLARED, never inferred: most cards in a real hub say
  // outright that they are not one ("not a money bet — craft"), and a gate-needs-a-date check
  // run over all of them produced 11 findings where the rule covers a handful. A check that
  // cries about things its rule does not cover is how a check stops being read.
  const money = Array.isArray(o.money) ? o.money.map(slugify) : [];
  return { strict, laws, money };
}

/** The law behind a finding: the owner's own words with the date they wrote them, if declared. */
export function lawFor(id, fallback) {
  const l = rulesConfig().laws[id];
  if (l && typeof l === 'object' && l.text) {
    return { text: String(l.text), since: l.since || null, source: l.source || null, declared: true };
  }
  return { text: fallback, since: null, source: null, declared: false };
}

// "Buttons" (task #159): which queue roles are HUMAN owners, not agents — the
// distinction that turns a plain queue-depth number into "N buttons waiting".
// A plain JSON array of role names in HUB/owner-roles.json (mirrors sectionsConfig's
// file-config pattern); default empty so an instance that hasn't configured it just
// gets no button rollup, not a guess at who "the owner" is.
export function ownerRoles() {
  return readList(path.join(HUB, 'owner-roles.json')).filter(r => typeof r === 'string' && r);
}

/* ── Roles: who works under whom ──
 *
 * The hub knew every role only by what it wrote — a presence record, a journal author, a queue
 * file — and never what the role IS: which project it serves, which head it answers to, which repo
 * that head accepts branches into. That lived in the fleet's own tooling, so every judgement about
 * a track (is this worker idle, whose branch is this, which rows belong on one board) had to be
 * made outside the hub, against a table the hub could not see.
 *
 * A role is a resource card of type `role`, because cards already travel the mesh one file per
 * slug and already carry typed links:
 *
 *   type: role          rank: head | worker | fleet (a fleet-level coordinator above the heads)
 *   project: <slug>     head: [[<head role>]]  (a worker's head)
 *   closes: head        a worker that hands its work in: `done` gives the task to its head, who closes it
 *   status: live | off  and any attribute the tooling needs (repo, base, plan, idle_min ...)
 *
 * The registry is whatever cards exist; an empty registry means "not declared", and every reader
 * treats it that way rather than calling every role unknown. */
export function roleRegistry() {
  const roles = new Map();
  let files = [];
  files = readDir(RESOURCES).filter(f => f.endsWith('.md'));
  for (const f of files) {
    const text = readText(path.join(RESOURCES, f)) ?? '';
    const attrs = {}; for (const p of parseFront(text)) attrs[p.key] = p.value;
    if (attrs.type !== 'role') continue;
    const name = f.replace(/\.md$/, '');
    const link = (v) => (extractLinks(v || '')[0] || (v ? slugify(v) : null));
    const idle = parseInt(attrs.idle_min, 10);
    roles.set(name, {
      role: name, rank: attrs.rank || 'worker', project: link(attrs.project), head: link(attrs.head),
      status: attrs.status || 'live', node: link(attrs.runs_on || attrs.node), idleMin: Number.isFinite(idle) ? idle : null,
      attrs,
    });
  }
  return roles;
}

/* ── A role switched off ──
 *
 * The owner switched a session off and the hub went on taking work for it: tasks were assigned to
 * the name, queue blocks were appended to its file, and a head handed an accepted merge to that
 * queue, where it sat unread (51 blocks) while the base stayed red for 40 minutes. A card with
 * status: off said the role was gone, and only a lint finding read it.
 *
 * So the switch is one move with a record: `hub role off <role> --heir <role> --why <the owner's
 * word>` writes status: off, off_since, heir and off_why on the role card (a card travels the mesh
 * like any other), and hands every open task of the role to the heir. While the card says off,
 * nothing may be addressed to the role: an assignee, a queue block, a head's order — each is
 * refused with the heir's name, the one place it should have gone. `hub role on` lifts the switch
 * and gives nothing back: the heir holds what it was handed.
 *
 * A card with status: retired (the resource vocabulary's word for a role replaced for good, its
 * successor in `replaced_by`) is a role gone the same way. Only `off` was read here, so a head
 * retired and replaced by another role went on taking blocks until its queue held fifty nobody read. */
export const ROLE_GONE = new Set(['off', 'retired']);
export function roleOffState(name, reg) {
  if (!name) return null;
  let r; try { r = (reg || roleRegistry()).get(slugify(name)); } catch { return null; }
  if (!r || !ROLE_GONE.has(r.status)) return null;
  const to = r.attrs.heir || r.attrs.replaced_by;
  const heir = to ? (extractLinks(to)[0] || slugify(String(to).split(/[\s—]/)[0])) : null;
  return { role: r.role, status: r.status, since: r.attrs.off_since || null, heir, why: r.attrs.off_why || null };
}

/** The names of every role switched off or retired. */
export function goneRoles(reg = roleRegistry()) {
  return new Set([...reg.values()].filter(r => ROLE_GONE.has(r.status)).map(r => r.role));
}

/** Throws when `name` is a role switched off. `what` says what was being addressed to it. */
export function refuseOffRole(name, what) {
  const off = roleOffState(name);
  if (!off) return;
  throw Object.assign(new Error(`role ${off.role} is ${off.status === 'retired' ? 'retired' : 'switched off'}${off.since ? ' since ' + off.since : ''}` +
    `${off.why ? ' (' + off.why + ')' : ''}: ${what} cannot go to it — address ${off.heir || 'a live role of its project'} instead`),
    { code: 'role-off', role: off.role, heir: off.heir });
}

/** A head and the roles that answer to it, from the registry. `off` workers are listed with
 *  their status: a switched-off worker is part of the track, not missing from it. */
export function headConf(head) {
  const roles = roleRegistry();
  const me = roles.get(slugify(head));
  if (!me) return null;
  const workers = [...roles.values()].filter(r => r.head === me.role).sort((x, y) => (x.role < y.role ? -1 : 1));
  return { ...me, workers };
}

/* ── A project's laws: the rules its roles keep proposing, accepted by its head ──
 * A reflection's rule is a proposal, and nobody turned proposals into rules: the hub-wide rules
 * file held one law while 36 hours wrote 949 reflections. hub reflect --promote lists
 * the candidates (reflect.mjs → promoteCandidates); the head accepts or rejects each by its id. An
 * accepted one is a line in the card's laws section, `- <when> (<head>): <rule>`, which hub_context
 * returns to every role of the project; a rejected one is a journal line, which keeps the rule
 * off the list until it is said again after it. */
export const LAWS_WARN_BYTES = 8 * 1024;
/* The ceiling a project's Laws are held to. 8 KB unless rules.json declares otherwise: a hub whose
 * laws are measured facts kept on purpose says so in laws['law-cost'] (threshold_kb, and
 * threshold_kb_dense for the projects in dense_projects), and a check that never read that entry
 * went red on every cycle over laws its owner had decided to keep. Returns the bytes and where
 * the number came from. */
export function lawsLimit(project) {
  const lc = rulesConfig().laws['law-cost'];
  const kb = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : null);
  if (lc && typeof lc === 'object') {
    const dense = Array.isArray(lc.dense_projects) && lc.dense_projects.map(slugify).includes(slugify(project));
    if (dense && kb(lc.threshold_kb_dense)) return { bytes: kb(lc.threshold_kb_dense) * 1024, source: "rules.json laws['law-cost'].threshold_kb_dense (a dense project)" };
    if (kb(lc.threshold_kb)) return { bytes: kb(lc.threshold_kb) * 1024, source: "rules.json laws['law-cost'].threshold_kb" };
  }
  return { bytes: LAWS_WARN_BYTES, source: 'the default' };
}
export function projectLaws(project) {
  const card = readCard(canonProject(project));
  const body = card ? sectionHeadings('laws').map(h => sectionBody(card, h)).find(b => b != null) : null;
  const laws = [];
  for (const l of String(body ?? '').split('\n')) {
    const item = /^\s*[-*+]\s+(.+?)\s*$/.exec(l);
    if (!item || l.startsWith(MOVED_MARK)) continue;
    const m = /^(\d{4}-\d{2}-\d{2}(?: \d{2}:\d{2})?) \(([^)]+)\): (.+)$/.exec(item[1]);
    if (m) { laws.push({ id: ruleId(m[3]), rule: m[3], since: m[1], by: m[2], line: l }); continue; }
    // A line an older `hub section add laws` wrote carries a date and no head: the date is not part
    // of the rule, and hub_context handed it back as one — the rule every role reads said
    // "2026-11-15 06:11: keep the build log beside the package".
    const d = /^(\d{4}-\d{2}-\d{2}(?: \d{2}:\d{2})?): (.+)$/.exec(item[1]);
    const rule = d ? d[2] : item[1];
    laws.push({ id: ruleId(rule), rule, ...(d ? { since: d[1] } : {}), line: l });
  }
  return laws;
}

/* Who rules on a project's laws: its live head (a head switched off has handed the project over, so
 * its successor rules, not it), or a fleet role above the heads; with no head on record, whoever signs. */
/** What the name alone allows: { ok, heads, me, error }. The one place of the rule; lawRuler throws its
 *  `error`, authorize (keys.mjs) goes on to the owner's grant. */
export function rulingRight(projectName, by, what = 'a law') {
  const project = canonProject(projectName);
  const set = projectSlugSet(projectName);
  const reg = roleRegistry();
  const heads = [...reg.values()].filter(r => r.rank === 'head' && r.status !== 'off' && set.has(r.project)).map(r => r.role);
  const me = reg.get(slugify(by)) || null;
  if (!heads.length || heads.includes(me?.role) || me?.rank === 'fleet') return { ok: true, heads, me, error: null };
  return { ok: false, heads, me,
    error: `${what} of ${project} is its head's to rule on (${heads.join(', ')}) or a fleet role's; ${by} is ${me ? 'of rank ' + me.rank : 'no role on record'}` };
}
export function lawRuler(projectName, by, what = 'a law') {
  const right = rulingRight(projectName, by, what);
  if (!right.ok) throw new Error(right.error);
}

/* ── A project's goal ──
 * A project had no goal the hub could read. With 126 open tasks, nearly all high, hub now handed a
 * worker the oldest high one and hub plan named a chain that led nowhere near the track's tag, while
 * the epic the track was for waited on nine open tasks neither of them named first; the lead session
 * stood five hours at night beside an open blocker of the goal, and a supervisor patched the gap with
 * a private hook. A goal is one task id (an epic as a rule) in the card's Goal section, set by the
 * head under the same right as a law. Its open dependencies, followed all the way down, are the
 * work toward it, and hub now hands that work out first. */
export function projectGoal(project) {
  const card = readCard(canonProject(project));
  const body = card ? sectionHeadings('goal').map(h => sectionBody(card, h)).find(b => b != null) : null;
  const m = /#?([A-Za-z][\w-]*-\d+|\d+)\b/.exec(String(body ?? ''));
  return m ? m[1] : null;
}
/** The open tasks the goal waits on, all the way down, and the goal itself while it is open. */
export function goalClosure(tasks, goalId) {
  const byId = new Map(tasks.map(t => [String(t.id), t]));
  const out = new Set();
  const stack = [String(goalId)];
  while (stack.length) {
    const id = stack.pop();
    const t = byId.get(id);
    if (!t || t.status !== 'open' || out.has(id)) continue;
    out.add(id);
    for (const d of Array.isArray(t.depends_on) ? t.depends_on : []) stack.push(String(d));
  }
  return out;
}
/** For each project of `tasks` that has a goal: the goal and its closure. */
export function goalsOf(tasks) {
  const goals = new Map();
  for (const p of new Set(tasks.map(t => t.project).filter(Boolean))) {
    const g = projectGoal(p);
    if (g) goals.set(p, { goal: g, closure: goalClosure(tasks, g) });
  }
  return goals;
}
export const onGoal = (goals) => (t) => { const g = goals.get(t.project); return g && g.closure.has(String(t.id)) ? g.goal : null; };

/* The text of a task is its requirement. A role marking its progress replaced it three times in an
 * evening — an acceptance for end-to-end encryption among them — and a rule in AGENTS.md against it
 * did not stop the tool. Replacing the text is its author's, its project's head's, the owner's, or
 * a fleet-rank role's (it closes any task too); anyone else may add to the end, the old text kept whole as the start. Progress goes in a report
 * or an attempt on the task. A hub with no role cards is left as it was. */
export const sameAuthor = (x, y) => {
  const a = String(x || ''), b = String(y || '');
  if (!a || !b) return false;
  const sfx = (long, short) => long.startsWith(short + '-') && /^[0-9a-z]{4}$/.test(long.slice(short.length + 1));
  return a === b || sfx(a, b) || sfx(b, a);
};

/* A project's task with nobody on it is nobody's. A head's sensor wakes it for the tasks on the head
 * or filed by it, so a blocker filed without an assignee sat a night unseen, and an owner's asks sat
 * two days. A task of a project with one live head (a role card of rank head, not switched off) is
 * the head's until the head hands it on. Several live heads, or none: nobody is guessed, and the
 * caller is told. A hub with no role cards at all is a hub without heads, and is told nothing. */
export function projectHeadFor(projectName) {
  const reg = roleRegistry();
  if (!reg.size) return { head: null, warning: null };
  const set = projectSlugSet(projectName);
  const all = [...reg.values()].filter(r => r.rank === 'head' && r.status !== 'off' && set.has(r.project));
  const project = canonProject(projectName);
  // A head on standby is the reserve: it takes the lead only once the leading head goes quiet. With
  // a leading head (status live) and a reserve, the task is the leading head's; a reserve woken for
  // it coded the same change the leader's coder did, and two branches with one fix landed a minute apart.
  // Leading is said, not assumed: a card with no status (an alias a head once signed with) reads
  // as live by default, and two such cards next to the one real leading head left a project with
  // four "live" heads and every unassigned task nobody's.
  const leading = all.filter(r => r.attrs && r.attrs.status === 'live');
  const heads = (all.length > 1 && leading.length === 1 ? leading : all).map(r => r.role);
  const sb = all.filter(r => r.attrs && r.attrs.status === 'standby').length, bare = all.length - 1 - sb;
  const reserve = all.length > 1 && leading.length === 1
    ? `, the leading head of ${project} (${[sb ? `${sb} on standby` : '', bare ? `${bare} with no status on its card` : ''].filter(Boolean).join(', ')})` : `, the head of ${project}`;
  if (heads.length === 1) return { head: heads[0], warning: `assigned to ${heads[0]}${reserve}: a task of a project is never nobody's` };
  if (heads.length > 1) return { head: null, warning: `${project} has ${heads.length} live heads (${heads.join(', ')}): name the assignee, nobody holds this task` };
  return { head: null, warning: `${project} has no live head: nobody holds this task, give it an assignee` };
}

export const isOwnerRole = (who) => ownerRoles().some(o => sameAuthor(who, o));
/** `name` as a whole word of `text`: a hyphen or an underscore joins words, so `ledger-head` does not name `ledger`. */
export const namesWord = (text, name) => !!name && new RegExp(`(?<![\\w-])${escRe(name)}(?![\\w-])`, 'i').test(String(text || ''));
const normTag = (x) => String(x).trim().toLowerCase().replace(/^#/, '');
export const tagList = (v) => (Array.isArray(v) ? v : typeof v === 'string' ? v.split(',') : []).map(normTag).filter(Boolean);
