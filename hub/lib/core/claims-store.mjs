/**
 * claims-store.mjs — the claims on areas of a tree and the answer to "which project is this
 * folder": roots, markers, globs and their overlap.
 */
import fs from 'node:fs';
import path from 'node:path';
import { CLAIMS, PROJ, parseTs, slugify } from '../base/env.mjs';
import { atomicWrite, withLock, HubReadError, readObject } from '../base/fs.mjs';
import { cardPath } from './cards-read.mjs';

/* ── Claims ── */
export function loadClaims() {
  const db = readObject(CLAIMS, { claims: [] });
  if (!Array.isArray(db.claims)) throw new HubReadError(CLAIMS, 'no claims list');
  return db;
}

export function activeClaims(claims) {
  const nowMs = Date.now();
  return claims.filter(c => {
    const ttl = c.ttlMin ?? 240;
    if (ttl === 0) return false;
    return nowMs < parseTs(c.since).getTime() + ttl * 60000;
  });
}

/* ── Bootstrap: cwd → project (memory series #164) ──
 * An agent's working directory rarely matches its hubd project slug (custom
 * project names, harvested cards with no synced folder, mesh nodes where the
 * same project lives at a different absolute path per host). resolveContext()
 * answers "which project card is THIS checkout", so an agent can self-orient
 * with one call instead of a manual hub_get — most to least certain:
 *   1. a .hubd marker file (repo root or an ancestor, capped at the repo root)
 *      whose trimmed first line IS the slug — explicit, portable across hosts.
 *   2. a project card's own recorded `- path:` (written by hub_sync) equal to
 *      or an ancestor of the resolved root — a real prior sync, not a guess.
 *   3. the root folder's name, slugified, IF a card with that exact slug
 *      already exists — flagged guessed:true so a same-name coincidence is
 *      never silently trusted as fact.
 * Never searches for a marker above the nearest .git root — a marker belongs
 * to the repo it names, not to some ancestor directory shared by unrelated
 * checkouts (the same false-positive hazard resolveQueueRootInfo guards
 * against in lib/queue.mjs).
 */
const CONTEXT_WALK_MAX = 8;   // same depth cap as resolveQueueRootInfo (lib/queue.mjs)

function findGitRoot(startDir) {
  let d = startDir;
  for (let i = 0; i < CONTEXT_WALK_MAX; i++) {
    if (fs.existsSync(path.join(d, '.git'))) return d;
    const parent = path.dirname(d);
    if (parent === d) return null;
    d = parent;
  }
  return null;
}

function findHubdMarker(startDir) {
  let d = startDir;
  for (let i = 0; i < CONTEXT_WALK_MAX; i++) {
    const marker = path.join(d, '.hubd');
    try {
      if (fs.statSync(marker).isFile()) {
        const lines = fs.readFileSync(marker, 'utf8').split('\n').map(l => l.trim());
        const slug = lines[0];
        // Second line, optional: a project-local inventory script `hub whereami` runs after its own
        // report — project-specific registers stay in the project, not in the engine.
        if (slug) return { slug: slugify(slug), root: d, ...(lines[1] && !lines[1].startsWith('#') ? { inventory: lines[1] } : {}) };
      }
    } catch {}
    if (fs.existsSync(path.join(d, '.git'))) break;   // never search above the repo root
    const parent = path.dirname(d);
    if (parent === d) break;
    d = parent;
  }
  return null;
}

// Cards written by hub_sync carry `- path: <dir>` (see runSync below), and hub_card_set keeps
// the line; harvested cards do not, so this only ever matches a real prior sync, never a guess.
// One folder has two spellings when a symlink leads to it: on macOS /tmp is /private/tmp, and
// a shell's cwd says one where node's process.cwd() says the other. Locally both sides are
// compared as written and resolved; a remote resolve leaves the server's disk alone.
function findProjectByPath(root, { local = true } = {}) {
  let files;
  try { files = fs.readdirSync(PROJ).filter(f => f.endsWith('.md')); } catch { return null; }
  const real = (p) => { try { return fs.realpathSync(p); } catch { return p; } };
  const within = (r, p) => r === p || r.startsWith(p + path.sep);
  const roots = local ? [...new Set([root, real(root)])] : [root];
  for (const f of files) {
    let text; try { text = fs.readFileSync(path.join(PROJ, f), 'utf8'); } catch { continue; }
    const m = text.match(/^- path: (.+)$/m);
    if (!m) continue;
    const p = m[1].trim();
    if (roots.some(r => within(r, p)) || (local && roots.some(r => within(r, real(p))))) return f.replace(/\.md$/, '');
  }
  return null;
}

/* `local: false` is the HTTP transport. There the cwd is a path on the CALLER's machine, and walking
 * it here would walk the server's disk instead — reading any `.hubd` file it names and, through
 * claimsTouched, listing recently modified files under any directory a tenant cares to pass. So a
 * remote resolve uses only what the hub itself holds: recorded sync paths and card names. */
export function resolveContext(cwd, { local = true } = {}) {
  const start = path.resolve(String(cwd || ''));
  const root = (local && findGitRoot(start)) || start;

  const marker = local ? findHubdMarker(start) : null;
  if (marker) return { project: marker.slug, via: 'marker', root: marker.root, guessed: false, ...(marker.inventory ? { inventory: marker.inventory } : {}) };

  const byPath = findProjectByPath(root, { local });
  if (byPath) return { project: byPath, via: 'path', root, guessed: false };

  const guess = slugify(path.basename(root));
  if (fs.existsSync(cardPath(guess))) return { project: guess, via: 'guess', root, guessed: true };

  return { project: null, via: 'none', root, guessed: false,
    hint: `no project card matches "${guess}" — pass project explicitly, run hub_sync here, or create ${path.join(root, '.hubd')} containing the right slug` };
}

// Tool-facing wrapper: resolve + the digest/open-tasks/active-claims an agent
// actually wants, in one call. cwd is required and never defaulted to the
// hubd process's own process.cwd() — the server may be a long-lived daemon
// serving many agents in many directories, so only the CALLER can say where
// it is; defaulting here would silently answer for the wrong directory.
/* Who is working HERE — live heartbeats whose cwd sits under `root`, or resolves to `project`.
 * Shared by runContext (presenceHere) and runPresence (cwd/project filters) so the two answers
 * cannot disagree. A record without a cwd cannot be placed and is left out of a cwd question. */
export const underRoot = (cwd, root) => {
  if (!cwd || !root) return false;
  const c = path.resolve(String(cwd)), r = path.resolve(String(root));
  return c === r || c.startsWith(r.endsWith(path.sep) ? r : r + path.sep);
};

/* ── A claim's area as a glob ──
 * `area` was free text, and a claim was informational in the weakest sense: nothing told an agent
 * that the file it had just opened was somebody's declared zone. Two sessions edited one checkout
 * on 2026-09-11; one had claimed, the other did not know claims existed, and the conflict was
 * avoided by luck (task maple-79). So an area is READ as a path pattern when it can be —
 * `src/**\/*.ts`, `docs/{a,b}.md`, a bare directory — relative to the project root, and a path can
 * be asked about. Free text stays legal; it is simply `matchable:false`, and the claim says so.
 * `+` and `,` outside braces separate several patterns in one area. */
function expandBraces(s) {
  const m = s.match(/\{([^{}]*)\}/);
  if (!m) return [s];
  const out = [];
  for (const alt of m[1].split(',')) out.push(...expandBraces(s.slice(0, m.index) + alt + s.slice(m.index + m[0].length)));
  return out;
}
function globToRe(g) {
  let re = '';
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === '*') {
      if (g[i + 1] === '*') { i++; if (g[i + 1] === '/') { i++; re += '(?:.*/)?'; } else re += '.*'; }
      else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  // A pattern with no glob characters names a file or a directory: itself, or anything under it.
  const plain = !/[*?[{]/.test(g);
  return new RegExp('^' + re + (plain ? '(?:/.*)?' : '') + '$');
}
/** The globs a claim area stands for, braces expanded, or null when the area is prose. */
function areaGlobs(area) {
  const a = String(area || '').trim();
  if (!a) return null;
  const tokens = a.split(/\s*\+\s*|,(?![^{]*\})\s*/).map(t => t.trim()).filter(Boolean);
  if (!tokens.length || tokens.some(t => /\s/.test(t))) return null;
  const globs = [];
  for (const t of tokens) for (const alt of expandBraces(t)) globs.push(alt.replace(/^\.\//, '').replace(/\/+$/, ''));
  return globs;
}
/** RegExps for a claim area, or null when the area is prose that no path can match. */
export function areaPatterns(area) {
  const globs = areaGlobs(area);
  return globs && globs.map(globToRe);
}
/* Do two claim areas cover a file in common? `src/**` and `src/cart.ts` do, and a claim warned
 * only when the areas were the same string, so the second session took the file inside the
 * first one's glob with no word said. Each side's globs are tried against the other's patterns,
 * as written and with every wildcard filled in by a name, which settles the cases claims are
 * made of: a directory and a file in it, a glob and a path under it, two globs where one holds
 * the other. Two globs that only meet somewhere in the middle can still slip past; this is a
 * warning, and a missed one costs what it cost before. Prose overlaps only itself. */
export function areasOverlap(x, y) {
  if (String(x || '').trim() === String(y || '').trim()) return true;
  const gx = areaGlobs(x), gy = areaGlobs(y);
  if (!gx || !gy) return false;
  const filled = (g) => g.replace(/\*\*|\*|\?/g, 'x');
  const hits = (globs, pats) => globs.some(g => pats.some(re => re.test(g) || re.test(filled(g))));
  return hits(gx, gy.map(globToRe)) || hits(gy, gx.map(globToRe));
}
export const relTo = (root, p) => {
  const abs = path.isAbsolute(p) ? path.normalize(p) : p;
  if (root && path.isAbsolute(abs)) {
    const r = path.resolve(root);
    if (abs === r) return '.';
    if (abs.startsWith(r + path.sep)) return abs.slice(r.length + 1).split(path.sep).join('/');
  }
  return String(p).replace(/^\.\//, '');
};
/* Files under `root` modified in the last `minutes`, relative, bounded — this runs inside
 * hub_context, so a monorepo must not turn "where am I" into a filesystem census. */
export function recentFiles(root, minutes, { cap = 3000, maxDepth = 8 } = {}) {
  const out = [];
  const since = Date.now() - minutes * 60000;
  const skip = new Set(['.git', 'node_modules', '.hubd', 'target', 'dist', 'build', '.venv', '__pycache__']);
  let seen = 0;
  const walk = (dir, depth) => {
    if (depth > maxDepth || seen > cap) return;
    let ents = [];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const d of ents) {
      if (seen++ > cap) return;
      if (d.name.startsWith('.') && d.isDirectory()) continue;
      if (skip.has(d.name)) continue;
      const full = path.join(dir, d.name);
      if (d.isDirectory()) walk(full, depth + 1);
      else { try { if (fs.statSync(full).mtimeMs >= since) out.push(relTo(root, full)); } catch {} }
    }
  };
  walk(path.resolve(root), 0);
  return { files: out, capped: seen > cap };
}
/** Live claims (optionally not the caller's own) whose area covers a file modified recently. */
export function claimsTouched({ root, project, agent = null, minutes = 30 } = {}) {
  if (!root || !project) return { touched: [], recentFiles: 0, capped: false };
  const { files, capped } = recentFiles(root, minutes);
  const touched = [];
  for (const c of activeClaims(loadClaims().claims).filter(c => slugify(c.project) === slugify(project) && c.agent !== agent)) {
    const pats = areaPatterns(c.area);
    if (!pats) continue;
    const hit = files.filter(f => pats.some(re => re.test(f)));
    if (hit.length) touched.push({ agent: c.agent, area: c.area, since: c.since, files: hit.slice(0, 5), more: Math.max(0, hit.length - 5) });
  }
  return { touched, recentFiles: files.length, capped, minutes };
}

/** A claim on a task is a claim whose area is `task:<id>` — the "started" mark of a role's work
 *  queue (see roleWork in queue.mjs). */
export const taskClaimArea = (id) => 'task:' + String(id);

/** Drop every claim on task `id`, whoever holds it; returns how many went. */
export function releaseTaskClaims(id) {
  const area = taskClaimArea(id);
  if (!fs.existsSync(CLAIMS)) return 0;
  return withLock(CLAIMS, () => {
    const db = loadClaims();
    const before = db.claims.length;
    db.claims = db.claims.filter(c => c.area !== area);
    if (db.claims.length === before) return 0;
    atomicWrite(CLAIMS, db);
    return before - db.claims.length;
  });
}
