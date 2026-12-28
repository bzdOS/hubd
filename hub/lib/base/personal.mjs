/* personal.mjs — the files of a hub that only some of its nodes keep.
 *
 * personal-paths at the hub root names them, a path a line, a directory with a slash at the end, `#`
 * a comment. The list travels by the common mesh, so that a node without the files knows what it
 * lacks; the files go through .personal.git (scripts/personal-sync.sh), and a node that has it keeps
 * them. The journal of a personal project is a file of its own, under personal/, kept the same way.
 * No list: a hub without personal files. A list that cannot be read is an error, never an empty one. */
import fs from 'node:fs';
import path from 'node:path';
import { readText } from './fs.mjs';

export const PERSONAL_DIR = 'personal';
export const PERSONAL_STORE = '.personal.git';

/** The paths of the list without the slash at the end; none without a list. */
export function personalPaths(hub) {
  const lines = (readText(path.join(hub, 'personal-paths')) ?? '').split('\n').map(l => l.replace(/#.*/, '').trim().replace(/\/+$/, ''));
  return lines.filter(Boolean);
}
export const personalKept = (hub) => fs.existsSync(path.join(hub, PERSONAL_STORE));
export const personalListed = (hub, rel) => personalPaths(hub).some(p => rel === p || rel.startsWith(p + '/'));

/** Is a file of the hub personal and not kept on this node? */
const personalAway = (hub, rel) => personalListed(hub, rel) && !personalKept(hub);
export const projectAway = (hub, slug) => personalAway(hub, `projects/${slug}.md`);
/** Is it the journal of its own that a record of this project goes to? */
export const personalJournal = (hub, slug) => !!slug && personalListed(hub, `projects/${slug}.md`) && personalKept(hub);

/** For a command that names the file: refuse before anything is read or changed. */
export function assertKept(hub, rel) {
  if (personalAway(hub, rel)) throw new Error(`${rel}: personal, not kept on this node`);
}
