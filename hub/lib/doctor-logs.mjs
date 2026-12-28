// doctor-logs.mjs — what hub doctor counts in the logs and in the hub's repository: duplicate and malformed lines,
// writers of another version, writes the sync does not carry, and how far this node is from the others.
import fs from 'node:fs';
import path from 'node:path';
import { HUB, VERSION } from './base/env.mjs';
import { hubGit } from './base/git.mjs';
import { writerVersions, cmpVersion } from './core/tasks-store.mjs';
import { journalFiles, taskEventFiles, journalNodeOf, taskEventNodeOf } from './core/journal-read.mjs';

/** Raw vs distinct line counts per node log family — exactly what readLogEntries drops, so the
 *  dedup is visible instead of merely applied. Empty when the logs are clean. */
export function logDuplication() {
  const groups = [];
  for (const [kind, files, nodeOf] of [['tasks', taskEventFiles(), taskEventNodeOf],
                                       ['journal', journalFiles(), journalNodeOf]]) {
    const byNode = new Map();
    for (const f of files) {
      const node = nodeOf(path.basename(f));
      let g = byNode.get(node);
      if (!g) byNode.set(node, g = { kind, node, files: [], lines: 0, seen: new Set() });
      g.files.push(path.basename(f));
      try {
        for (const l of fs.readFileSync(f, 'utf8').split('\n')) {
          const line = l.trim();
          if (!line) continue;
          g.lines++; g.seen.add(line);
        }
      } catch {}
    }
    for (const g of byNode.values()) {
      if (g.lines <= g.seen.size) continue;
      groups.push({ kind: g.kind, node: g.node, files: g.files, lines: g.lines, distinct: g.seen.size, duplicate: g.lines - g.seen.size });
    }
  }
  return groups.sort((a, b) => b.duplicate - a.duplicate);
}

/** What `hub doctor` says about the journal: raw lines on disk vs entries a reader actually sees.
 *  The two diverge when a mesh merge duplicated lines, so reporting only one of them would hide
 *  either the bloat or the correction. Counts distinct-per-node, exactly as readLogEntries does. */
/* `malformedRecent` exists because of a rule this tool states about itself and then broke: a
 * warning that can never be cleared is one a reader learns to skip, which costs more than the
 * warning is worth. Two malformed lines — a stray plain-text line and a write torn mid-key — sat
 * in one node's journal, and there is no legitimate repair: editing them would rewrite an
 * append-only file and trip the sync guard on every peer. So doctor was set to nag about them
 * forever, in the same release whose own comment forbids exactly that.
 *
 * The distinction that matters is not "is it malformed" but "is it STILL HAPPENING". A torn write
 * at the tail of a live log means a writer is failing now and someone should look. The same line
 * with a hundred good entries appended after it is history: the writer plainly recovered, readers
 * already drop the line, and nothing can be done. Recent ones warn; old ones are stated and left.
 *
 * The measure is HOW MANY GOOD ENTRIES FOLLOW IT, not how far back it sits in the file. A line
 * count cannot tell the difference: the first version of this counted a fixed window of trailing
 * lines, which called two June-era lines at the head of a 58-line log "happening NOW" simply
 * because the whole file fitted inside the window. Entries-after is scale-free. */
export const MALFORMED_SETTLED_AFTER = 20;

export function journalCounts() {
  const files = journalFiles();
  const seen = new Map();
  let lines = 0, entries = 0, malformed = 0, malformedRecent = 0;
  for (const f of files) {
    const base = path.basename(f);
    const node = journalNodeOf(base);
    // A month-archive is closed history — journalAppend only ever renames INTO one.
    const archived = /-\d{4}-\d{2}(\.\d+)?\.jsonl$/.test(base);
    let dup = seen.get(node);
    if (!dup) seen.set(node, dup = new Set());
    try {
      const all = fs.readFileSync(f, 'utf8').split('\n');
      // Good entries following each position, so "did the writer recover after this" is answerable
      // without a second pass per malformed line.
      const goodAfter = new Array(all.length + 1).fill(0);
      for (let i = all.length - 1; i >= 0; i--) {
        let ok = false;
        const t = all[i].trim();
        if (t) { try { JSON.parse(t); ok = true; } catch {} }
        goodAfter[i] = goodAfter[i + 1] + (ok ? 1 : 0);
      }
      for (let i = 0; i < all.length; i++) {
        const line = all[i].trim();
        if (!line) continue;
        lines++;
        if (dup.has(line)) continue;
        dup.add(line);
        try { JSON.parse(line); entries++; }
        catch {
          malformed++;
          if (!archived && goodAfter[i + 1] < MALFORMED_SETTLED_AFTER) malformedRecent++;
        }
      }
    } catch {}
  }
  let distinct = 0;
  for (const s of seen.values()) distinct += s.size;
  return { files: files.length, lines, entries, malformed, malformedRecent, duplicate: lines - distinct };
}

/** Nodes whose newest stamped journal entry came from a hubd other than the one installed here.
 *  `ahead` matters more than `behind`: it means THIS copy is the stale one, and a stale reader is
 *  exactly the reader that cannot be relied on to notice anything else. */
export function versionSkew() {
  const nodes = writerVersions();
  const stamped = nodes.filter(g => g.last);
  const pick = (g) => ({ node: g.node, v: g.last, at: g.lastAt });
  return {
    installed: VERSION,
    nodes,
    stamped: stamped.length,
    behind: stamped.filter(g => cmpVersion(g.last, VERSION) < 0).map(pick),
    ahead: stamped.filter(g => cmpVersion(g.last, VERSION) > 0).map(pick),
    concurrent: nodes.filter(g => g.concurrent.length > 1)
      .map(g => ({ node: g.node, versions: g.concurrent, by: g.concurrentBy })),
  };
}

/* ── Is the mesh actually syncing? ──
 *
 * The incident this exists for: one node's sync had been failing every 60 seconds for **228
 * commits** of the other nodes' history. Its launchd job ran, wrote a line to a log file, exited
 * non-zero, and was restarted a minute later to fail identically. Nothing else in hubd looked at
 * that log, so `hub status`, `hub brief` and `hub doctor` all reported a healthy hub the whole
 * time — a hub they were reading from a copy that had stopped receiving anyone else's work.
 *
 * A sync loop that keeps retrying is indistinguishable from a working one unless somebody counts
 * the commits. So doctor counts them, from git rather than from the log: the log says whatever the
 * script chose to say, and in this case the script's own diagnosis was wrong. */
export const LEFT_MIN = 10;
/** Commit hooks in the hub's repo, and tracked files changed over LEFT_MIN minutes ago that are still
 *  not committed: a sync runs every minute, so such a file is one the sync does not carry. */
export function localWritesLeft() {
  const out = { hooks: [], files: [] };
  if (!fs.existsSync(path.join(HUB, '.git'))) return out;
  try { out.hooks = fs.readdirSync(path.join(HUB, '.git', 'hooks')).filter(h => /^(pre-commit|commit-msg|prepare-commit-msg)$/.test(h)); } catch {}
  const cut = Date.now() - LEFT_MIN * 60_000;
  for (const l of hubGit('git status --porcelain --untracked-files=no').split('\n')) {
    const f = l.slice(3).trim();
    if (!f) continue;
    try { if (fs.statSync(path.join(HUB, f)).mtimeMs < cut) out.files.push(f); } catch {}
  }
  return out;
}

export function meshStatus() {
  if (!fs.existsSync(path.join(HUB, '.git'))) return null;
  const branch = hubGit('git rev-parse --abbrev-ref HEAD') || 'main';
  const remotes = hubGit('git remote').split('\n').filter(Boolean);
  if (!remotes.includes('origin')) return { branch, remote: null };
  const counts = hubGit(`git rev-list --left-right --count origin/${branch}...HEAD`).split(/\s+/);
  const behind = parseInt(counts[0], 10), ahead = parseInt(counts[1], 10);
  // The script's last word, quoted rather than trusted: worth showing a human, but the counts
  // above are what decides whether anything is wrong.
  let lastError = null;
  try {
    const log = fs.readFileSync(path.join(HUB, '.mesh-sync.log'), 'utf8').split('\n').filter(l => l.trim());
    for (let i = log.length - 1; i >= 0 && i > log.length - 40; i--) {
      if (/mesh-sync: (REFUSED|.*failed)/.test(log[i])) { lastError = log[i].trim(); break; }
    }
  } catch {}
  return {
    branch, remote: 'origin',
    behind: Number.isFinite(behind) ? behind : null,
    ahead: Number.isFinite(ahead) ? ahead : null,
    lastError,
  };
}

/* Which PEER has gone quiet in the mesh.
 *
 * meshStatus above answers "am I in sync", and only this node can ask it. The failure it cannot see
 * is the one that matters most: another node whose pull has been aborting for days. Pine sat 77
 * commits behind on a single card conflict — its own doctor said so, and nobody was running its
 * doctor. From any other node the evidence was already there and unread: mesh-sync commits as the
 * node it runs on, so a peer that stopped pushing stops appearing in the shared history.
 *
 * Only real participants are judged — a node that has never committed here is an absorbed log or a
 * legacy name, not a machine that went quiet — and only while the mesh itself is moving, so a
 * weekend when nobody worked does not light up every row. Case-insensitive, because mesh-sync took
 * the raw hostname ("Pine") before it normalised it, and those commits are still in the history. */
export function meshNodes({ staleHours = 6, scan = 800 } = {}) {
  if (!fs.existsSync(path.join(HUB, '.git'))) return [];
  const last = new Map();                       // node (lowercased) -> newest commit ISO
  let newest = null;
  for (const line of hubGit(`git log -${scan} --format=%cI%x09%cn`).split('\n')) {
    const [iso, name] = line.split('\t');
    if (!iso || !name) continue;
    if (!newest) newest = iso;
    const k = name.trim().toLowerCase();
    if (!last.has(k)) last.set(k, iso);
  }
  if (!newest) return [];
  const newestMs = new Date(newest).getTime();
  // A mesh nobody has touched in a while is not evidence about any single node.
  if (Date.now() - newestMs > staleHours * 3600000) return [];
  const known = new Set();
  try {
    // The same node-from-filename rules the log readers use, so "a node" means one thing here.
    for (const f of fs.readdirSync(HUB)) {
      const node = /^journal\..+\.jsonl$/.test(f) ? journalNodeOf(f)
        : /^tasks\..+\.events\.jsonl$/.test(f) ? taskEventNodeOf(f) : '';
      if (node) known.add(node.toLowerCase());
    }
  } catch {}
  const out = [];
  for (const node of known) {
    const iso = last.get(node);
    if (!iso) continue;                         // never a committer here: absorbed or legacy, not quiet
    const ageH = Math.floor((Date.now() - new Date(iso).getTime()) / 3600000);
    if (ageH >= staleHours) out.push({ node, lastCommit: iso, ageHours: ageH });
  }
  return out.sort((a, b) => b.ageHours - a.ageHours);
}
