/**
 * personal.mjs — personal paths of a hub: which paths are personal, and whether this node keeps them.
 *
 * A personal path lives in the shared hub tree but in its own git store (.personal.git) on nodes
 * that keep personal data. The common mesh must never carry it. personal-paths at the hub root is
 * the single list (a line = a file path or a dir ending with '/'; '#' is a comment). It travels by
 * the common mesh so other nodes know what they do not have.
 *
 * No list => no personal paths, everything as before. An unreadable list is an error, never
 * treated as "no personal paths".
 */
import fs from 'node:fs';
import path from 'node:path';

export const PERSONAL_LIST = 'personal-paths';
export const PERSONAL_GIT = '.personal.git';
export const PERSONAL_JOURNAL_DIR = 'personal';

const err = (code, msg) => { const e = new Error(msg); e.code = code; return e; };

/** Lines of personal-paths: trimmed, no comments/empties. null when the list does not exist. */
export function personalPaths(hub) {
  const f = path.join(hub, PERSONAL_LIST);
  let text;
  try { text = fs.readFileSync(f, 'utf8'); }
  catch (e) {
    if (e && e.code === 'ENOENT') return null;
    throw err(e.code || 'EPERSONAL', `personal-paths: cannot read ${f}: ${e.message}`);
  }
  return text.split(/\r?\n/).map(l => l.trim()).filter(l => l && !l.startsWith('#'));
}

/** Does this node keep personal data? Only when .personal.git exists. */
export function personalHere(hub) {
  return fs.existsSync(path.join(hub, PERSONAL_GIT));
}

/** Is a hub-relative path personal? rel uses forward slashes. */
export function isPersonalPath(hub, rel) {
  const list = personalPaths(hub);
  if (list === null) return false; // no list => nothing personal
  const r = String(rel || '').replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
  if (!r) return false;
  for (const p of list) {
    const pat = p.replace(/\\/g, '/').replace(/^\/+/, '');
    if (!pat) continue;
    if (pat.endsWith('/')) {
      const dir = pat.replace(/\/+$/, '');
      if (r === dir || r.startsWith(dir + '/')) return true;
    } else {
      if (r === pat) return true;
    }
  }
  return false;
}

/** Is a project slug personal (its card path is personal)? */
export function isPersonalProject(hub, slug) {
  const s = String(slug || '').trim();
  if (!s) return false;
  return isPersonalPath(hub, `projects/${s}.md`);
}

/** Refuse access to a personal project on a node that does not keep it. Returns the slug if ok to proceed. */
export function assertPersonalAllowed(hub, slug) {
  const s = String(slug || '').trim();
  if (!s) return s;
  if (isPersonalProject(hub, s) && !personalHere(hub)) {
    throw err('EPERSONAL', `${s}: personal, not kept on this node`);
  }
  return s;
}

/** Filter out personal project slugs silently (for listings on nodes that don't keep them). */
export function filterPersonalSlugs(hub, slugs) {
  const list = personalPaths(hub);
  if (list === null) return slugs; // no list => nothing personal
  if (personalHere(hub)) return slugs; // node keeps personal => show them
  return slugs.filter(s => !isPersonalProject(hub, s));
}

/** Personal paths as normalized list for shell scripts (or empty). */
export function personalPathsForSync(hub) {
  const list = personalPaths(hub);
  if (list === null) return [];
  return list.map(p => p.replace(/\\/g, '/').replace(/^\/+/, '')).filter(Boolean);
}

/** Journal file for personal-project entries on a node that keeps personal data. */
export function personalJournalFile(hub, journalNode) {
  return path.join(hub, PERSONAL_JOURNAL_DIR, `journal.${journalNode}.jsonl`);
}
