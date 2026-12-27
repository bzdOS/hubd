/**
 * claims-commands.mjs — taking, checking and releasing a claim.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { CLAIMS, now, parseTs, slugify } from '../base/env.mjs';
import { requireAuthor } from '../base/guard.mjs';
import { atomicWrite, withLock } from '../base/fs.mjs';
import { activeClaims, areaPatterns, areasOverlap, loadClaims, relTo, resolveContext, taskClaimArea } from './claims-store.mjs';
import { loadTasks } from './tasks-store.mjs';
import { reviewHoldError } from './tasks-review-state.mjs';
import { taskDossier } from './tasks-dossier.mjs';
import { runTaskGet } from './tasks-commands.mjs';
import { pausedBy, standing } from './views-next.mjs';

/** Is `path` inside somebody's live claim? Pure read; exit-code semantics live in the CLI. */
export function runClaimCheck(a = {}) {
  const p = String(a.path || '').trim();
  if (!p) throw new Error('path required: the file you are about to edit');
  let project = a.project ? slugify(a.project) : null, root = a.root || null;
  if (!project && a.local === false) throw new Error('project required on a remote server: it cannot resolve a path on your machine');
  if ((!project || !root) && a.local !== false) {
    const ctx = resolveContext(path.isAbsolute(p) ? (fs.existsSync(p) && fs.statSync(p).isDirectory() ? p : path.dirname(p)) : process.cwd());
    project = project || ctx.project; root = root || ctx.root;
  }
  if (!project) return { path: p, project: null, free: true, holders: [], mine: [], unmatchable: [], hint: 'no project resolves for this path — pass project, or write a .hubd marker at the repo root' };
  const rel = relTo(root, p);
  const holders = [], mine = [], unmatchable = [];
  for (const c of activeClaims(loadClaims().claims).filter(c => slugify(c.project) === project)) {
    const pats = areaPatterns(c.area);
    const row = { agent: c.agent, area: c.area, since: c.since, ttlMin: c.ttlMin ?? 240, ...(c.note ? { note: c.note } : {}) };
    if (!pats) { unmatchable.push(row); continue; }
    if (pats.some(re => re.test(rel))) (a.agent && c.agent === a.agent ? mine : holders).push(row);
  }
  return { path: p, rel, project, root, free: holders.length === 0, holders, mine, unmatchable };
}

export function runClaim(a) {
  let taskId = null;
  if (a.task != null && a.task !== '') {
    taskId = a.task;
    const t = runTaskGet({ id: a.task }).task;
    if (t.status !== 'open') throw new Error(`task #${t.id} is ${t.status} — there is nothing to start`);
    const [pause] = pausedBy([t], standing(loadTasks().tasks));
    if (pause) throw Object.assign(new Error(`task #${t.id} is paused by #${pause.id}: ${pause.why}; nothing was claimed (hub task release ${pause.id} lifts it)`), { code: 'task-paused' });
    const hold = reviewHoldError(t, 'started');
    if (hold) throw hold;
    a = { ...a, project: a.project || t.project, area: taskClaimArea(t.id) };
  }
  // Name the fields actually missing: this error fired on 4 of 33 real hub_claim
  // calls, the worst rate of any tool, and listing all three told the caller
  // nothing about which one it had left out.
  const missing = ['project', 'area', 'agent'].filter(k => !a[k]);
  if (missing.length) throw new Error('missing required: ' + missing.join(', ') + ' (claim needs project, area, agent)');
  requireAuthor(a.agent, 'agent');   // a claim holder is an author: "claude" holds nothing anyone can tell apart
  const out = withLock(CLAIMS, () => {
    const db = loadClaims();
    db.claims = activeClaims(db.claims);
    const others = db.claims.filter(c => c.project === a.project && c.agent !== a.agent);
    const existing = others.find(c => c.area === a.area);
    const overlapping = existing ? [] : others.filter(c => areasOverlap(c.area, a.area));
    // `?? 240` as activeClaims reads it: a claim written without ttlMin made this NaN, and
    // toISOString() on an Invalid Date throws — the new claim was saved and the call still failed.
    const until = (c) => new Date(parseTs(c.since).getTime() + (c.ttlMin ?? 240) * 60000)
      .toISOString().slice(0, 16).replace('T', ' ');
    // exclusive: a live claim by another agent on the same area refuses this one, and nothing is
    // written. Checked under the lock, so of two agents racing for one task exactly one holds it.
    // A task's area names the task, whatever project the claim was filed under.
    if (a.exclusive) {
      const holder = db.claims.find(c => c.area === a.area && c.agent !== a.agent && (taskId != null || c.project === a.project));
      if (holder) return { ok: false, refused: true, holder: { agent: holder.agent, area: holder.area, until: until(holder) },
        error: `${a.area} is held by ${holder.agent} until ${until(holder)}; nothing was claimed` };
    }
    const ttlMin = a.ttlMin ?? 240;
    const claim = { id: crypto.randomUUID(), project: a.project, area: a.area, agent: a.agent, since: now(), ttlMin };
    if (a.note) claim.note = a.note;
    db.claims.push(claim);
    atomicWrite(CLAIMS, db);
    const matchable = areaPatterns(a.area) !== null;
    const result = { ok: true, claim, matchable,
      ...(matchable ? {} : { hint: 'this area is prose, so `hub claim check <path>` cannot match files against it — a glob like "src/**/*.ts" or "docs/{a,b}.md" would' }) };
    if (existing) result.warning = `area already claimed by ${existing.agent} until ${until(existing)}`;
    else if (overlapping.length) {
      result.overlaps = overlapping.map(c => ({ agent: c.agent, area: c.area, until: until(c) }));
      result.warning = 'area overlaps ' + result.overlaps.map(o => `${o.area}, claimed by ${o.agent} until ${o.until}`).join('; ');
    }
    return result;
  });
  if (taskId != null && out.ok) {
    try {
      const db = loadTasks();
      const t = db.tasks.find(x => String(x.id) === String(taskId));
      if (t) out.dossier = taskDossier(t, db);
    } catch {}
  }
  return out;
}

export function runRelease(a) {
  if (a.task != null && a.task !== '' && !a.id) {
    const t = runTaskGet({ id: a.task }).task;
    a = { ...a, project: t.project, area: taskClaimArea(t.id) };
  }
  return withLock(CLAIMS, () => {
    const db = loadClaims();
    const before = db.claims.length;
    if (a.id) {
      db.claims = db.claims.filter(c => c.id !== a.id);
    } else {
      db.claims = db.claims.filter(c => !(c.project === a.project && c.area === a.area && c.agent === a.agent));
    }
    atomicWrite(CLAIMS, db);
    return { ok: true, removed: before - db.claims.length };
  });
}
