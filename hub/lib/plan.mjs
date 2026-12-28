/**
 * plan.mjs — the place of every ready task in the plan: how far it is from a goal, what comes
 * before what, and whether it is being done, stands in somebody's queue, or is free to take.
 *
 * "Ready" said one thing about three. A task written on a session with sixty others before it read
 * as work under way, a role with nothing to do saw a list it was not on, and the order was whatever
 * importance somebody had typed. The one count is here; hub plan, hub agenda and hub now read it.
 *
 * Pure: tasks, goals, claims and dates come in, nothing is read and no clock is asked.
 */
import { parseTs } from './base/env.mjs';

const RANK = { high: 3, med: 2, normal: 1 };
const open = (t) => t && t.status === 'open';
const needsOf = (t) => [...new Set((Array.isArray(t.depends_on) ? t.depends_on : []).map(String))].filter(d => d !== String(t.id));

/* ── The way to a goal ──
 * `steps` of a task: how many open tasks its longest chain to the goal still has, the task and the
 * goal among them. The task with the most steps is the one that holds the goal the longest, so it
 * goes first; a short side branch can wait and the goal is no later for it.
 * `goals` is what goalsOf returns: project -> { goal, closure }. A task that several goals wait on
 * keeps its longest way, whatever project it is filed in. Members of a loop have no longest chain:
 * they are on the way with 0 steps, and the plan names the loop. */
export function waysToGoals(tasks, goals) {
  const byId = new Map(tasks.map(t => [String(t.id), t]));
  const ways = new Map();
  for (const { goal, closure } of goals.values()) {
    const needs = new Map([...closure].map(id => [id, needsOf(byId.get(id)).filter(d => closure.has(d))]));
    const waiting = new Map([...closure].map(id => [id, 0]));   // how many tasks that need it have no steps yet
    for (const list of needs.values()) for (const d of list) waiting.set(d, waiting.get(d) + 1);
    const steps = new Map(), line = [];
    if (closure.has(String(goal)) && !waiting.get(String(goal))) { steps.set(String(goal), 1); line.push(String(goal)); }
    for (let i = 0; i < line.length; i++) {
      for (const d of needs.get(line[i])) {
        steps.set(d, Math.max(steps.get(d) || 0, steps.get(line[i]) + 1));
        waiting.set(d, waiting.get(d) - 1);
        if (!waiting.get(d)) line.push(d);
      }
    }
    const counted = new Set(line);
    for (const id of closure) {
      const way = { goal, steps: counted.has(id) ? steps.get(id) : 0 };
      if (!ways.has(id) || ways.get(id).steps < way.steps) ways.set(id, way);
    }
  }
  return ways;
}

/** What comes first: overdue; the way to a goal, the longest chain before the others; due within
 *  three days; importance; age; the id, so that the same tasks give the same order on every node. */
export function planOrder({ ways, today, today3 }) {
  const dueBy = (t, day) => (t.deadline && t.deadline <= day ? 1 : 0);
  const late = (t) => (t.deadline && t.deadline < today ? 1 : 0);
  const steps = (t) => (ways.has(String(t.id)) ? ways.get(String(t.id)).steps + 1 : 0);
  const born = (t) => { const ms = t.created ? parseTs(t.created).getTime() : NaN; return Number.isFinite(ms) ? ms : Infinity; };
  const keys = new Map();   // a sort asks for a key many times over
  const keyOf = (t) => keys.get(t) || keys.set(t, [late(t), steps(t), dueBy(t, today3), RANK[t.importance] || 1, -born(t)]).get(t);
  return (x, y) => {
    const a = keyOf(x), b = keyOf(y);
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return b[i] > a[i] ? 1 : -1;
    return String(x.id) < String(y.id) ? -1 : 1;
  };
}

/* ── Doing, queued, free ──
 * `ready` is every ready task of the hub, not of one project: a session's queue is one, whatever
 * projects its tasks are in. `claims`: task id -> the agent with a live claim on it.
 *   doing   somebody has started it (`by`);
 *   queued  it is on a role that has not (`role`), with `ahead` tasks before it: those it has
 *           started and those the order puts first; 0 is the role's next one;
 *   free    nobody is on it: the first with free hands takes it. */
export function placeReady(ready, { claims, order }) {
  const places = new Map(), queues = new Map();
  for (const t of ready) {
    const by = claims.get(String(t.id));
    if (by) places.set(String(t.id), { state: 'doing', by });
    else if (!t.assignee) places.set(String(t.id), { state: 'free' });
    if (t.assignee) (queues.get(t.assignee) || queues.set(t.assignee, []).get(t.assignee)).push(t);
  }
  for (const [role, list] of queues) {
    const waiting = list.filter(t => !places.has(String(t.id))).sort(order);
    const started = list.length - waiting.length;
    waiting.forEach((t, i) => places.set(String(t.id), { state: 'queued', role, ahead: started + i }));
  }
  return places;
}

/* ── Loops ──
 * A list of what stands in a loop or behind one says that something is wrong, not which edge to cut.
 * `stuck` are the ids no order can place; the loops among them come back as they go round. */
export function loopsIn(tasks, stuck) {
  const inside = new Set(stuck.map(String));
  const needs = new Map(tasks.filter(t => open(t) && inside.has(String(t.id))).map(t => [String(t.id), needsOf(t).filter(d => inside.has(d))]));
  const seen = new Set(), loops = [];
  for (const start of needs.keys()) {
    const path = [], at = new Map();
    let id = start;
    while (id != null && !seen.has(id) && !at.has(id)) {
      at.set(id, path.length);
      path.push(id);
      id = (needs.get(id) || [])[0];
    }
    if (id != null && at.has(id)) loops.push(path.slice(at.get(id)));
    for (const p of path) seen.add(p);
  }
  return loops;
}
