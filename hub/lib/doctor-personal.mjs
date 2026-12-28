/* doctor-personal.mjs — what `hub doctor` says of the files that only some nodes keep (base/personal.mjs). */
import fs from 'node:fs';
import path from 'node:path';
import { HUB } from './base/env.mjs';
import { readDir } from './base/fs.mjs';
import { hubGit } from './base/git.mjs';
import { PERSONAL_DIR, PERSONAL_STORE, personalKept, personalListed, personalPaths } from './base/personal.mjs';

const DAY = 86400000;

/** The findings, `{ bad, line }` each; none in a hub without a list. */
function personalState() {
  const paths = personalPaths(HUB);
  if (!paths.length) return [];
  const left = hubGit('git ls-files -- ' + [...paths, PERSONAL_DIR].map(p => `'${p.replaceAll("'", "'\\''")}'`).join(' ')).split('\n').filter(Boolean);
  const out = [left.length
    ? { bad: true, line: `${left.length} personal file(s) are in the common mesh: ${left.slice(0, 5).join(', ')}` }
    : { bad: false, line: 'the common mesh holds no personal file' }];
  // the history of a card holds its older text: a list may name the card and forget it
  const open = paths.map(p => /^projects\/([^/]+)\.md$/.exec(p)?.[1])
    .filter(s => s && !(personalListed(HUB, `projects/history/${s}.md`) && personalListed(HUB, `projects/history/${s}/x`)));
  if (open.length) out.push({ bad: true, line: `personal-paths names a card without projects/history/<name>.md and projects/history/<name>/: ${open.join(', ')}` });
  if (!personalKept(HUB)) return out;
  const store = path.join(HUB, PERSONAL_STORE);
  const at = readDir(store).includes('hubd-synced') ? fs.statSync(path.join(store, 'hubd-synced')).mtimeMs : 0;
  const old = Date.now() - at > DAY;
  out.push({ bad: old, line: (at ? `last exchange ${new Date(at).toISOString().slice(0, 16).replace('T', ' ')}` : 'never exchanged') + (old ? '; run scripts/personal-sync.sh' : '') });
  return out;
}

/** Prints them; the number of warnings. */
export function personalDoctor() {
  const found = personalState();
  for (const { bad, line } of found) console.log(`  personal: ${line}${bad ? '  WARNING' : ''}`);
  return found.filter(f => f.bad).length;
}
