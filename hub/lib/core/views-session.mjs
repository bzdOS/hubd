/**
 * views-session.mjs — what a session is told at its start and on its return.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { HUB, PROJ, VERSION, now, parseTs, slugify } from '../base/env.mjs';
import { filterPersonalSlugs, isPersonalProject, personalHere } from '../base/personal.mjs';
import { requireAuthor } from '../base/guard.mjs';
import { atomicWrite, digestOf, readDir, readObject, readText, HubReadError } from '../base/fs.mjs';
import { gitBranch, sh } from '../base/git.mjs';
import { RESERVED_CARDS, cardHandoffs, projectSlugSet, readCard } from './cards-read.mjs';
import { projectLaws } from './rules-read.mjs';
import { activeClaims, claimsTouched, loadClaims, recentFiles, resolveContext, underRoot } from './claims-store.mjs';
import { ackEnvNotices, envChecks, shippedProtocol } from './env-checks.mjs';
import { cardStamp, collapseRepeats, daysSince, digestLag, journalSince, journalSinceMs, journalTail, lastJournalByProject } from './journal-read.mjs';
import { runPresence } from './presence-presence.mjs';
import { loadTasks } from './tasks-store.mjs';
import { runTaskList } from './tasks-commands.mjs';
import { byUrgency, claimedTaskIds, nobodysWork } from './views-next.mjs';
import { runReview } from './audit-review.mjs';
import { ensureProtocol } from './env-sync.mjs';
import { projectFilter } from './views-read.mjs';

export function presenceHere({ root = null, project = null, aliveOnly = true, local = true } = {}) {
  const slug = project ? slugify(project) : null;
  let list = runPresence({ aliveOnly, local }).agents;
  if (root) list = list.filter(r => underRoot(r.cwd, root));
  if (slug) list = list.filter(r => r.cwd && resolveContext(r.cwd, { local }).project === slug);
  return list.map(({ agent, role, status, task_id, cwd, last_seen, observedOn, alive }) =>
    ({ agent, role, status, task_id, cwd, last_seen, observedOn, alive }));
}

/* hub_context is the call the protocol says to make FIRST, and it was the one read that never
 * warned: it handed back a digest four months behind the project's own journal with no date and
 * no flag, while hub_status and hub_brief flagged the same card (task maple-78). The same
 * call said nothing about the other session editing the same checkout, which its caller then
 * found by file mtimes. So: the digest's age and the same stale verdict the other tools use,
 * a hint for the one-line fix when the project was only guessed, who else is heartbeating under
 * this root, and the last few journal lines — enough to resume from state after a compaction
 * without grepping the repository. */
/* ── Project memory: memory/<project>/*.md ──
 * A team keeps what it has learned about a project as notes in the hub directory, one fact or one
 * rule to a file, with an INDEX.md that lists them. The files are plain markdown with a frontmatter
 * block (name, description) and a body. The hub only READS them, and only when the directory is
 * there: a hub with no memory/ answers as it always did. Nothing here writes, renames or reorders
 * a note; the notes are the team's, the hub makes them findable (hub_recall) and says where they
 * are (hub_context). A note is a standing rule, not an observation, so it carries no date and is
 * never stale by age. */
export const MEMORY_INDEX = 'INDEX.md';
const MEMORY_NOTE_MAX = 65536;       // bytes of one note that recall reads; the rest is not indexed
function memoryDirs(only = null) {
  let names = [];
  names = readDir(path.join(HUB, 'memory'), { withFileTypes: true }).filter(d => d.isDirectory() && !d.name.startsWith('.'));
  return names.map(d => d.name).sort().filter(n => !only || only.has(slugify(n)))
    .map(n => ({ project: n, dir: path.join(HUB, 'memory', n) }));
}
function memoryFiles(dir) {
  return readDir(dir, { withFileTypes: true })
    .filter(f => f.isFile() && f.name.endsWith('.md') && f.name !== MEMORY_INDEX).map(f => f.name).sort();
}
/** A note split into its frontmatter `description` and its body. A file with no frontmatter is all body. */
export function parseMemoryNote(text) {
  const t = String(text || '').replace(/^\uFEFF/, '');
  const m = t.match(/^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/);
  if (!m) return { name: '', description: '', body: t.trim() };
  const field = (k) => {
    const l = m[1].split(/\r?\n/).find(x => new RegExp('^' + k + ':').test(x));
    return l ? l.replace(/^[^:]*:\s*/, '').trim().replace(/^(["'])(.*)\1$/, '$2') : '';
  };
  return { name: field('name'), description: field('description'), body: t.slice(m[0].length).trim() };
}
/** Every note of the hub's memory/ (of the projects in `only`, a Set of slugs, when given), read. */
export function memoryNotes(only = null) {
  const out = [];
  for (const { project, dir } of memoryDirs(only)) {
    for (const f of memoryFiles(dir)) {
      const file = path.join(dir, f);
      let raw; try {
        const fd = fs.openSync(file, 'r');
        try { const buf = Buffer.alloc(MEMORY_NOTE_MAX); raw = buf.subarray(0, fs.readSync(fd, buf, 0, MEMORY_NOTE_MAX, 0)).toString('utf8'); } finally { fs.closeSync(fd); }
      } catch (e) { if (e.code === 'ENOENT') continue; throw new HubReadError(file, e.code || String(e)); }
      out.push({ project, file, ...parseMemoryNote(raw) });
    }
  }
  return out;
}
/** Where a project's memory is, or null when it has none: `{dir, index, notes}`, `index` null when the
 *  directory has no INDEX.md, `notes` the count of the notes (the index is not one). An alias finds it. */
export function projectMemory(project) {
  const set = projectSlugSet(project);
  const found = memoryDirs(set)[0];
  if (!found) return null;
  const idx = path.join(found.dir, MEMORY_INDEX);
  return { dir: found.dir, index: fs.existsSync(idx) ? idx : null, notes: memoryFiles(found.dir).length };
}

export function runContext(a) {
  const cwd = a && a.cwd;
  if (!cwd) throw new Error("cwd required — pass the CALLING agent's own absolute working directory (the hubd process's cwd is not reliable)");
  const local = a.local !== false;
  const ctx = resolveContext(cwd, { local });
  if (ctx.guessed) ctx.hint = `guessed from the folder name — write ${path.join(ctx.root, '.hubd')} with one line "${ctx.project}" to make it certain`;
  if (!ctx.project) return { ...ctx, digest: null, laws: [], openTasks: [], activeClaims: [], journalTail: [], handoffs: [], presenceHere: presenceHere({ root: ctx.root }) };
  const card = readCard(ctx.project);
  const digest = card ? (digestOf(card) || '').slice(0, 300) : null;
  const { at: digestSetAt, by: digestSetBy } = cardStamp(card);
  const digestAgeDays = digestSetAt ? daysSince(digestSetAt) : null;
  const digestStale = digestLag(digestSetAt, lastJournalByProject()[ctx.project], a.staleDays ?? 7);
  const claimsDb = loadClaims();
  /* The order is by how often a field changes, the steadiest first. A model that keeps the prompt
   * it has read reuses it up to the first byte that differs, and this answer opens every session:
   * a field that changes on every call (who is here, files touched) placed first made the whole
   * answer new each time. Days old and stale change daily, tasks and claims hourly, the journal
   * with every report, presence and files touched on every call. */
  return {
    ...ctx,
    digest, digestSetAt, digestSetBy,
    // The rules this project's head accepted (runLaw): every role of it works by them.
    laws: projectLaws(ctx.project).map(l => l.rule),
    // the team's notes on this project, when the hub directory keeps any (memory/<project>/)
    ...(projectMemory(ctx.project) ? { memory: projectMemory(ctx.project) } : {}),
    digestAgeDays,
    ...(digestStale ? { digestStale } : {}),
    openTasks: runTaskList({ project: ctx.project, status: 'open' }).tasks,
    activeClaims: activeClaims(claimsDb.claims).filter(c => c.project === ctx.project),
    journalTail: journalTail(ctx.project, a.journalTail ?? 5),
    // Where each agent's work stands, with its age in hours: the caller's own whole, the others cut.
    handoffs: contextHandoffs(card, a.agent, a.handoffs ?? 6, a.handoffText ?? 600),
    presenceHere: presenceHere({ root: ctx.root, project: null }),
    // "You are already editing somebody's zone": live claims (not the caller's, when it says who
    // it is) whose glob covers a file changed in this checkout in the last half hour. Needs the
    // checkout's own disk, so a remote transport says it did not look rather than answering "none".
    claimsTouched: local
      ? claimsTouched({ root: ctx.root, project: ctx.project, agent: a.agent || null, minutes: a.recentMinutes ?? 30 })
      : { touched: [], recentFiles: 0, capped: false, minutes: a.recentMinutes ?? 30,
          note: 'not checked: this server cannot see your checkout — run `hub claim check <path>` locally' },
  };
}

/* The caller's own handoff first and whole, since resuming from it is what a session start is
 * for; then the newest `n` of the others, each cut to `chars` with `cut` saying how long the whole
 * is (`hub card show <slug> --section "Handoff <agent>"` reads it). */
function contextHandoffs(card, agent, n, chars) {
  const me = String(agent || '').trim().toLowerCase();
  const all = card ? cardHandoffs(card) : [];
  const mine = (h) => me && h.agent.toLowerCase() === me;
  return [...all.filter(mine).map(h => ({ ...h, own: true })),
    ...all.filter(h => !mine(h)).slice(0, Math.max(0, n))
      .map(h => h.text.length > chars ? { ...h, text: h.text.slice(0, chars), cut: h.text.length } : h)];
}

/* "Where am I" for a shell: hub_context plus the git-side inventory an agent otherwise rebuilds
 * by hand after a compaction — and gets wrong. The findings live in commit subjects (a session
 * re-discovered one committed under a subject that named it); "does this already exist" lives in
 * the untracked list (a script sat there while a second one was written); another session in the
 * same tree shows first in fresh mtimes. Read-only, no network, bounded: git calls carry the
 * 8-second cap `sh` always had, the walk the cap recentFiles has. A project's own registers are
 * not the engine's business — the second line of the `.hubd` marker names a local script, and it
 * runs last, with its output capped (task maple-74). */
export function runWhereAmI(a = {}) {
  const cwd = a.cwd || process.cwd();
  const ctx = runContext({ cwd, agent: a.agent, staleDays: a.staleDays, journalTail: a.journalTail ?? 8, recentMinutes: a.recentMinutes ?? 30 });
  const root = ctx.root;
  const out = { ...ctx, git: null, localInventory: null };
  if (root && fs.existsSync(path.join(root, '.git'))) {
    const firstLine = (f) => {
      try { return (fs.readFileSync(path.join(root, f), 'utf8').split('\n').find(l => l.trim()) || '').trim().slice(0, 100); } catch { return ''; }
    };
    const untracked = sh('git status --porcelain', root).split('\n').filter(l => l.startsWith('?? ')).map(l => l.slice(3).trim())
      .slice(0, 30).map(f => ({ file: f, firstLine: f.endsWith('/') ? '(directory)' : firstLine(f) }));
    const stat = sh('git diff --stat', root).split('\n').filter(Boolean);
    out.git = {
      branch: gitBranch(root),
      commits: sh(`git log --format='%h %s' -n ${Math.max(1, parseInt(a.commits ?? 8, 10) || 8)}`, root).split('\n').filter(Boolean),
      dirty: stat.length ? stat[stat.length - 1].trim() : 'clean',
      dirtyFiles: stat.slice(0, -1).map(l => l.trim()).slice(0, 20),
      untracked,
      recent: recentFiles(root, a.recentMinutes ?? 30).files.slice(0, 20),
    };
  }
  if (ctx.inventory && root) {
    const script = path.isAbsolute(ctx.inventory) ? ctx.inventory : path.join(root, ctx.inventory);
    if (fs.existsSync(script)) {
      let text = '';
      // No shell: the path comes from a file in the repository, and JSON-style double quotes do not
      // stop a shell from expanding $(...) or backticks inside them. The bound only stops a script
      // that hangs: 5 s killed a one-line echo on a loaded machine, so it is 30 s.
      try { text = execFileSync(script, [], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000 }); }
      catch (e) { text = String((e && e.stdout) || '') + (e && e.stderr ? '\n[stderr] ' + String(e.stderr).slice(0, 500) : '') + (e && e.killed ? '\n[inventory script exceeded 30 s and was stopped]' : ''); }
      out.localInventory = { script: ctx.inventory, output: String(text).slice(0, 4000), truncated: String(text).length > 4000 };
    } else out.localInventory = { script: ctx.inventory, missing: true };
  }
  return out;
}

export function runBrief(a = {}) {
  const hours = a.hours ?? 48;
  const staleDays = a.staleDays ?? 7;
  const nowMs = Date.now();
  const todayPlus3 = new Date(nowMs + 3 * 86400000).toISOString().slice(0, 10);

  const db = loadTasks();
  const tasksOpen = db.tasks.filter(t => t.status === 'open' && !(isPersonalProject(HUB, t.project) && !personalHere(HUB))).sort(byUrgency(todayPlus3));

  const journalRecent = collapseRepeats(journalSince(hours));

  const staleCards = [];
  // Two different silences, deliberately reported apart: staleCards = nobody touched this
  // card in N days (it may still be true — the project could be dormant); staleDigests =
  // the project kept WORKING and its card did not follow, which is the one that misleads.
  const staleDigests = [];
  const lastJournal = lastJournalByProject();
  for (const f of readDir(PROJ).filter(f => f.endsWith('.md') && !RESERVED_CARDS.has(f.replace(/\.md$/, '')))) {
    const project = f.replace('.md', '');
    if (isPersonalProject(HUB, project) && !personalHere(HUB)) continue;
    const c = readText(path.join(PROJ, f)) ?? '';
    const synced = cardStamp(c).at;   // card-set cards go stale too
    if (synced) {
      const daysAgo = daysSince(synced, nowMs);
      if (daysAgo >= staleDays) staleCards.push({ project, synced, daysAgo });
      const lag = digestLag(synced, lastJournal[project], staleDays);
      if (lag) staleDigests.push({ project, synced, ...lag });
    }
  }
  staleDigests.sort((x, y) => y.daysBehind - x.daysBehind);

  const claimsDb = loadClaims();
  return {
    tasksOpen, journalRecent, staleCards, staleDigests, activeClaims: activeClaims(claimsDb.claims),
    // work nobody holds, apart from the list where it sat unseen: see nobodysWork
    ...briefNobody(nobodysWork(db.tasks, { nowMs, claimed: claimedTaskIds() })),
    // The audit rides here rather than waiting to be called — see runReview. `queues` arrives from
    // the caller (index.mjs/cli.mjs already compute the rows for the queue section).
    review: runReview({ queues: a.queues, limit: a.reviewLimit, local: a.local }),
    generated: now(),
  };
}

/** The most lines of unheld work a brief lists. Past it the brief gives counts, and hub_agenda the list. */
const BRIEF_NOBODY_MAX = 20;
function briefNobody({ unowned, deadlocks, offRoles }) {
  const over = unowned.length + deadlocks.length > BRIEF_NOBODY_MAX;
  return {
    unowned: over ? [] : unowned, deadlocks: over ? [] : deadlocks,
    ...(over ? { nobodyCounts: { unowned: unowned.length, noAssignee: unowned.filter(t => !t.assignee).length, deadlocks: deadlocks.length } } : {}),
    ...(offRoles.length ? { offRoles } : {}),
  };
}

/* ── Onboarding / what's-new ── */

// One-time orientation for an agent that has never worked with this hub before.
// Reuses the shipped protocol.md — the same source ensureProtocol() materializes
// into HUBD.md — so there is exactly one copy of "how hubd works" to keep in
// sync, never a duplicate onboarding text that quietly drifts from it.
/* mode "short" (default): the channel table, the author rule, the session ritual and the list of
 * everything else — under 600 words. The full manual is ~4000 words and the protocol says to call
 * this FIRST, so an agent re-orienting after a compaction "just in case" paid the most expensive
 * call of its day for text it had already read (task maple-83). Cut from the same file, not
 * a second copy that would drift: the table is the first table under "## Channels", the author rule
 * is its own "###", the ritual its own "##". mode "full" is the whole document, as before. */
function protocolSlice(body, heading, { firstBlockOnly = false } = {}) {
  const lines = body.split('\n');
  const start = lines.findIndex(l => l.trim() === heading.trim());
  if (start === -1) return '';
  const level = heading.match(/^#+/)[0].length;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    const m = lines[i].match(/^(#+) /);
    if (m && m[1].length <= level) { end = i; break; }
  }
  let sec = lines.slice(start, end);
  if (firstBlockOnly) {
    // heading, blank, then the first table plus the paragraph right after it
    const out = [sec[0], ''];
    let i = 1; while (i < sec.length && !sec[i].trim()) i++;
    while (i < sec.length && sec[i].startsWith('|')) out.push(sec[i++]);
    out.push('');
    while (i < sec.length && !sec[i].trim()) i++;
    while (i < sec.length && sec[i].trim()) out.push(sec[i++]);
    sec = out;
  }
  return sec.join('\n').replace(/\s+$/, '');
}
export function runOnboarding(a = {}) {
  ensureProtocol();
  const body = shippedProtocol();
  if (body == null) return { ok: false, error: 'protocol.md not found in this hubd install' };
  const mode = String(a.mode || 'short');
  if (mode === 'full') return { ok: true, version: VERSION, mode, protocol: body };
  if (mode !== 'short') throw new Error(`mode: "${mode}" is not "short" or "full"`);
  const sections = body.split('\n').filter(l => /^## /.test(l)).map(l => l.replace(/^## /, ''));
  const channels = protocolSlice(body, body.split('\n').find(l => /^## Channels/.test(l)) || '## Channels', { firstBlockOnly: true });
  const author = protocolSlice(body, '### Say who you are — every write needs an author');
  const ritual = protocolSlice(body, '## Session ritual');
  const recovering = protocolSlice(body, '## Recovering after compaction').split('\n').slice(0, 4).join('\n') +
    '\n(five steps — full manual)';
  const short = [
    '# How to work with this hub — the short version',
    '',
    channels, '', author, '', ritual, '', recovering,
    '',
    '## The rest of the manual — mode:"full", or HUBD.md',
    '',
    ...sections.map(s => '- ' + s),
  ].join('\n');
  return { ok: true, version: VERSION, mode, protocol: short, sections,
    hint: 'This is the short orientation (channels, author rule, ritual, recovery). Everything else is one call away: hub_onboarding({mode:"full"}) — or read HUBD.md in the hub, it is the same text.' };
}

const checkinsFile = () => path.join(HUB, '.checkins.json');
function readCheckins() { return readObject(checkinsFile(), {}); }
function writeCheckins(obj) { try { atomicWrite(checkinsFile(), JSON.stringify(obj, null, 1)); } catch {} }

// Personalized "what did I miss" — delta since THIS agent's own last
// hub_whatsnew call, backed by journalSince(). A never-seen agent has no prior
// checkpoint to diff against, so its first call falls back to a plain window
// (default 24h). Per-agent checkpoints live in .checkins.json (gitignored by
// ensureProtocol since 0.9.15 — it was tracked in a real hub before that,
// per-node like .qstate/ — never mesh-synced, so it never merge-conflicts).
// Checkpoints store full-precision ISO (not now()'s minute-granularity, used
// for human-facing journal entries) — two hub_whatsnew calls in the same
// minute would otherwise both floor to the same instant and re-deliver the
// same entry, since journal timestamps are minute-granular too.
export function runWhatsNew(a = {}) {
  const author = requireAuthor(a.agent, 'agent');
  const fallbackHours = a.hours || 24;
  const checkins = readCheckins();
  // Key the checkpoint on the SESSION, not on the author label. The label names the
  // function being performed ("dev", then "reviewer"), and several functions travel
  // one trajectory — so keying on it means that reporting under a new label loses the
  // checkpoint, falls back to the 24h window and re-delivers everything already seen.
  // The session id is supplied by the transport, which knows its own process; when it
  // is absent (CLI, unknown client) the author is the key and nothing changes.
  const key = a.session || author;
  const lastSeen = checkins[key] || null;
  // No artificial minimum window: two calls seconds apart should see near-zero
  // new entries, not get padded back out to a 36s+ floor that re-delivers what
  // the previous call already returned. Only guard against negative (clock
  // skew) making the cutoff run ahead of now.
  const nowMs = Date.now();
  const hoursBack = (iso) => Math.max((nowMs - parseTs(iso).getTime()) / 3600000, 0);
  /* since: "checkpoint" (default) | "session" | an ISO time.
   * The checkpoint answers "what did I miss since my last call" — right after a night away and
   * useless right after a context compaction, which is the way a fleet session actually returns:
   * the same session, the same checkpoint, and everything it wrote itself lies BEFORE it. The
   * server's own instruction sent returning agents here and they got zero on their own topic
   * (task maple-84). "session" starts at the earliest of this key's first check-in and the
   * author's first journal line today — heartbeats keep no history, so that is the honest
   * approximation of "since this session began". */
  const sinceArg = String(a.since || 'checkpoint').trim();
  const firstKey = 'first:' + key;
  if (!checkins[firstKey]) checkins[firstKey] = new Date(nowMs).toISOString();
  let hours, sinceMode = 'checkpoint', sinceAt = lastSeen;
  if (sinceArg === 'session') {
    sinceMode = 'session';
    const today = new Date(nowMs).toISOString().slice(0, 10);
    const firstToday = journalSince(hoursBack(today + 'T00:00:00Z')).filter(e => e.agent === author).map(e => e.ts).sort()[0] || null;
    const starts = [checkins[firstKey], firstToday].filter(Boolean).map(t => parseTs(t).getTime());
    sinceAt = new Date(Math.min(...starts)).toISOString();
    hours = hoursBack(sinceAt);
  } else if (sinceArg !== 'checkpoint') {
    if (!Number.isFinite(parseTs(sinceArg).getTime())) throw new Error(`since: "${sinceArg}" is not "checkpoint", "session" or an ISO time`);
    sinceMode = 'time'; sinceAt = sinceArg; hours = hoursBack(sinceArg);
  } else {
    hours = lastSeen ? hoursBack(lastSeen) : fallbackHours;
  }
  // `project` narrows the delta to the projects named; an agent sitting in one project got six
  // entries from three others and none from its own (task maple-77).
  const only = projectFilter(a.project);
  const raw = sinceMode === 'checkpoint' ? journalSince(hours) : journalSinceMs(parseTs(sinceAt).getTime());
  const entries = collapseRepeats(raw.filter(e => !only || only.has(slugify(String(e.project || '')))));
  checkins[key] = new Date(nowMs).toISOString();
  writeCheckins(checkins);
  // A fresh checkpoint and an empty delta is the compaction signature, not "nothing happened".
  const compactionHint = sinceMode === 'checkpoint' && lastSeen && hours < 1 && entries.length === 0
    ? `your checkpoint is ${Math.round(hours * 60)} min old and nothing is new since it — if you are resuming after a context compaction, ` +
      `call again with since:"session" for everything this session wrote, or read the card: hub_context({cwd}) / hub log <slug>`
    : undefined;
  // "What did I miss" is the right place for "and what does this environment need":
  // it is the tool a returning agent calls, and the protocol tells it to. Acknowledged
  // per session, so a protocol change is announced once and not on every check-in —
  // and the OTHER session on this host still hears it.
  // Over HTTP there is no session (the server's own would be every caller's), so the agent is.
  const envKey = a.session || (a.transport === 'http' ? 'agent:' + author : null);
  const env = envChecks({ session: envKey, transport: a.transport });
  ackEnvNotices(envKey);
  return {
    agent: author, since: sinceAt, sinceMode, firstCheckin: !lastSeen,
    ...(only ? { project: [...only] } : {}),
    windowHours: Math.round(hours * 10) / 10,
    newEntries: entries.length,
    entries: entries.slice(0, 50),
    ...(compactionHint ? { hint: compactionHint } : {}),
    ...(env.items.length ? { environment: env.items, environmentTotal: env.total } : {}),
    // Same passenger as in runBrief: an agent that returns to work sees what the hub's own rules
    // say is wrong, without anyone having to remember to ask (see runReview).
    review: runReview({ queues: a.queues, limit: a.reviewLimit, local: a.local }),
  };
}
