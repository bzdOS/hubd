/**\n * tasks-review-state.mjs — where a task stands with the projects next to it: who must review, the verdicts given, the hold.\n */
import crypto from 'node:crypto';
import { now, slugify } from '../base/env.mjs';
import { buildGraph, canonProject, projectSlugSet } from './cards-read.mjs';
import { isOwnerRole, namesWord, roleRegistry } from './rules-read.mjs';

/* ── Cross-project review ──
 *
 * A task written in one project from a paraphrase touched an existing component of another, whose
 * head never saw it: two weeks of duplicate, then inverted, work. The hub cannot know what a task
 * means, but it can see what the task NAMES and what the graph says about it, and it can refuse to
 * let work start on a task another project has not looked at.
 *
 * Adjacency is computed by the hub, never declared by the author (an author who knew the task
 * touched another project would have asked its head). A task of project A is adjacent to project
 * B (B other than A) when
 *   (a) one of its `resources` is a card whose `part_of` chain reaches B — a resource of ANY
 *       type: a crate, a protocol, a CLI, a host; or
 *   (b) A's project card has a `depends_on` edge to B, or B's to A, AND the task text names B (or
 *       an alias of B) or a resource that is part of B, as a whole word.
 * A name in the text with no edge between the projects is not adjacency: the word alone is too
 * cheap to hold work on. Pure and deterministic: no model, no network.
 *
 * The record is the task's `review`: who must rule (`need`, the task's own project first), what
 * made each other project adjacent (`touches`), when the round began, and the verdicts. It is
 * built from task events — the `add` carries the first record, `review` events carry the rest — so
 * it is append-only, survives a rebuilt cache and merges between nodes like every task event.
 * A verdict is bound to a hash of the text and resources it ruled on: change either and every
 * verdict is stale, kept in the history and counting for nothing. Until each involved project has
 * a current `agree` the task cannot be started or closed (an owner role may still close it).
 * A hub with no role cards has no heads to ask and behaves as before; so does a task whose author
 * is an owner role: it gets the record and is not held. */
export const REVIEW_TEXT_MAX = 2000;
const REVIEW_DEPTH = 4;   // a component of a component of a project: part_of chains are short

/** What a verdict is bound to: the task's text and resources as they stand. */
export function reviewHash(t) {
  const res = (Array.isArray(t && t.resources) ? t.resources : []).map(String).sort().join(',');
  return crypto.createHash('sha256').update(String((t && t.text) || '') + '\u0000' + res).digest('hex').slice(0, 16);
}

/** The graph facts adjacency reads, taken once so a lint over every open task builds them once. */
export function adjacencyContext() {
  const graph = buildGraph();
  const isProject = (s) => !!(graph.nodes[s] && graph.nodes[s].kind === 'project');
  const partOf = new Map();
  const deps = [];
  for (const e of graph.edges) {
    if (e.rel === 'part_of') { if (!partOf.has(e.from)) partOf.set(e.from, []); partOf.get(e.from).push(e.to); }
    else if (e.rel === 'depends_on' && isProject(e.from)) {
      const to = isProject(e.to) ? e.to : (isProject(canonProject(e.to)) ? canonProject(e.to) : null);
      if (to) deps.push([canonProject(e.from), canonProject(to)]);
    }
  }
  const owners = new Map();        // resource slug -> projects its part_of chain reaches
  const members = new Map();       // project -> resource slugs part of it
  for (const slug of Object.keys(graph.nodes)) {
    if (isProject(slug)) continue;
    const found = new Set(), seen = new Set([slug]);
    let frontier = [slug];
    for (let d = 0; d < REVIEW_DEPTH && frontier.length; d++) {
      const next = [];
      for (const s of frontier) for (const to of partOf.get(s) || []) {
        if (seen.has(to)) continue;
        seen.add(to);
        if (isProject(to)) found.add(canonProject(to));
        else if (isProject(canonProject(to))) found.add(canonProject(to));
        else next.push(to);       // another resource: its own part_of goes on
      }
      frontier = next;
    }
    if (found.size) {
      owners.set(slug, found);
      for (const p of found) { if (!members.has(p)) members.set(p, []); members.get(p).push(slug); }
    }
  }
  return { owners, members, deps };
}

/** Which projects a task touches. `spec` is `{project, text, resources}`; the answer is
 *  `{project, need, touches}` where `need` is empty when the task is adjacent to nothing, else the
 *  task's own project followed by each other project, and `touches[B]` says why B is in. */
export function taskAdjacency(spec, ctx = adjacencyContext()) {
  const A = canonProject(spec.project);
  const touches = {};
  const note = (b, why) => {
    if (!b || b === A) return;
    const list = touches[b] || (touches[b] = []);
    if (!list.includes(why)) list.push(why);
  };
  for (const r of (Array.isArray(spec.resources) ? spec.resources : []).map(slugify))
    for (const b of ctx.owners.get(r) || []) note(b, `its resource ${r} is part of ${b}`);
  const text = String(spec.text || '');
  const near = new Map();   // neighbour project -> how the two are tied
  for (const [from, to] of ctx.deps) {
    if (from === A && to !== A) near.set(to, `${A} depends on ${to}`);
    else if (to === A && from !== A && !near.has(from)) near.set(from, `${from} depends on ${A}`);
  }
  for (const [b, tie] of near) {
    const names = new Set(projectSlugSet(b));
    for (const r of ctx.members.get(b) || []) names.add(r);
    const hit = [...names].filter(n => namesWord(text, n)).sort((x, y) => y.length - x.length)[0];
    if (hit) note(b, hit === b ? `its text names ${b} (${tie})` : `its text names ${hit}, part of ${b} (${tie})`);
  }
  const bs = Object.keys(touches).sort();
  return { project: A, need: bs.length ? [A, ...bs] : [], touches: Object.fromEntries(bs.map(b => [b, touches[b]])) };
}

/** The record a new or edited task gets, or null: no role cards, or no adjacency. */
export function reviewRecordFor(spec, author, reg = roleRegistry()) {
  if (!reg.size) return null;
  const adj = taskAdjacency(spec);
  if (!adj.need.length) return null;
  return { need: adj.need, touches: adj.touches, exempt: isOwnerRole(author), at: now(), verdicts: [] };
}

/** The review of a task as it stands: who still has to rule, who ruled what on the text as it is
 *  now, and the verdicts that no longer count. Null for a task with no review. Pure. */
export function reviewState(t) {
  const r = t && t.review;
  if (!r || !Array.isArray(r.need) || !r.need.length) return null;
  const hash = reviewHash(t);
  const projects = {};
  for (const p of r.need) projects[p] = { project: p, status: 'pending', verdict: null };
  const stale = [];
  for (const v of r.verdicts || []) {
    const p = projects[v.project];
    if (!p || v.hash !== hash) { stale.push(v); continue; }
    p.verdict = v; p.status = v.verdict;         // the latest ruling of a project is its ruling
  }
  const waiting = r.need.filter(p => projects[p].status !== 'agree');
  const open = t.status !== 'done';
  return { need: r.need, touches: r.touches || {}, exempt: !!r.exempt, at: r.at || null, hash, projects, stale, waiting,
    held: open && !r.exempt && waiting.length > 0 };
}
/** Held back from work until the projects it touches have ruled. */
export const isReviewHeld = (t) => { const s = reviewState(t); return !!(s && s.held); };

/** Who may rule for a project: its heads and its workers, not switched off. */
export function reviewRulers(project, reg = roleRegistry()) {
  const set = projectSlugSet(project);
  const here = [...reg.values()].filter(r => r.status !== 'off' && set.has(r.project));
  const names = (rank) => here.filter(r => r.rank === rank).map(r => r.role).sort();
  return { project: canonProject(project), heads: names('head'), workers: names('worker') };
}

const reviewCommand = (id, project, rul) => rul.heads.length
  ? `hub task review ${id} agree|object "<what the analysis showed>"${rul.workers.length ? ` --worker ${rul.workers[0]}` : ''} --by ${rul.heads[0]}`
  : `hub task review ${id} agree|object "<text>" --project ${project} --by <an owner role>`;

/** One line per project still to rule: who, and the exact command. */
export function reviewWaitLines(t, st, reg) {
  return st.waiting.map(p => {
    const pr = st.projects[p], rul = reviewRulers(p, reg);
    if (pr.status === 'object') return `${p} objected (${pr.verdict.by}: "${cutTo(pr.verdict.text, 160)}") — the author amends the task (text or resources) and the review starts again, or ${p}'s head rules agree after talking it through`;
    if (!rul.heads.length) return `${p} has no live head: only an owner role can rule for it — ${reviewCommand(t.id, p, rul)}`;
    return `${p}: head ${rul.heads.join(' or ')} must rule${rul.workers.length ? `, on an analysis by a worker of ${p} (${rul.workers.join(', ')})` : ' (no live worker there: the head rules alone)'} — ${reviewCommand(t.id, p, rul)}`;
  });
}

/** The refusal for a task that is held, or null. `what` is the act refused: "started", "closed". */
export function reviewHoldError(t, what, reg = roleRegistry()) {
  const st = reviewState(t);
  if (!st || !st.held) return null;
  return Object.assign(new Error(
    `task #${t.id} is held for cross-project review and cannot be ${what}: it touches ${Object.keys(st.touches).join(', ')}, and ` +
    `${st.waiting.join(', ')} ${st.waiting.length > 1 ? 'have' : 'has'} not agreed. ` + reviewWaitLines(t, st, reg).join('; ') + '.'),
    { code: 'review-hold', waiting: st.waiting });
}

/** The review as `hub task get` shows it. */
export function reviewView(t, reg = roleRegistry()) {
  const st = reviewState(t);
  if (!st) return null;
  return {
    held: st.held, exempt: st.exempt, since: st.at, hash: st.hash,
    ...(st.exempt ? { note: 'authored by an owner role: recorded, not held' } : {}),
    projects: st.need.map(p => {
      const pr = st.projects[p], rul = reviewRulers(p, reg), v = pr.verdict;
      return { project: p, status: pr.status, heads: rul.heads, workers: rul.workers,
        ...(st.touches[p] ? { touches: st.touches[p] } : {}),
        ...(v ? { by: v.by, worker: v.worker || null, ...(v.workerless ? { workerless: true } : {}), ...(v.owner ? { owner: true } : {}), at: v.ts, text: v.text } : {}),
        ...(pr.status !== 'agree' && st.held ? { command: reviewCommand(t.id, p, rul) } : {}) };
    }),
    ...(st.stale.length ? { stale: st.stale.map(v => ({ project: v.project, verdict: v.verdict, by: v.by, at: v.ts, text: v.text, note: 'ruled on an earlier text or resources' })) } : {}),
  };
}
export function cutTo(s, n) { s = String(s || ''); return s.length > n ? s.slice(0, n - 1) + '…' : s; }
