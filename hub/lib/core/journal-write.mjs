/**\n * journal-write.mjs — how an entry gets into the journal, the private and reflection logs and the card log.\n */
import path from 'node:path';
import { HUB, JOURNAL, JOURNAL_NODE, VERSION } from '../base/env.mjs';
import { isPersonalProject, personalHere, personalJournalFile, PERSONAL_JOURNAL_DIR } from '../base/personal.mjs';
import fs from 'node:fs';
import { appendWhole, rotateSegment, shareMode, withLock } from '../base/fs.mjs';
import { ownerRoles } from './rules-read.mjs';
import { ensureGitignored, ensureLocalIgnores } from './env-checks.mjs';
import { cardLogFile, reflectLocalFile } from './journal-read.mjs';
import { runHeartbeat } from './presence-presence.mjs';

/* The life braid: entries that never leave this machine (docs/narrative-layer.md). A separate
 * file, gitignored, never mesh-synced — and NOT a separate reader: journalFiles() picks it up, so
 * an agent writing the weekly chapter sees it, which is the one thing it is for. Every entry
 * carries private:true, so anything that copies text into a synced file can tell what it is
 * holding. */
export function journalAppendPrivate(entry) {
  const target = path.join(HUB, 'journal.life.jsonl');
  // Private lines: ignored here whatever the shared .gitignore says. Only a hub that is not its own
  // repository (a folder inside some other checkout) gets the line in .gitignore, since that is the
  // one ignore file such a repository reads from the hub.
  if (!ensureLocalIgnores()) ensureGitignored('journal.life.jsonl');
  withLock(target, () => { appendWhole(target, JSON.stringify({ ...entry, private: true }) + '\n'); });
  return target;
}
export function reflectAppendLocal(entry) {
  const target = reflectLocalFile();
  if (!ensureLocalIgnores()) ensureGitignored('reflect.local.jsonl');
  withLock(target, () => { appendWhole(target, JSON.stringify(entry) + '\n'); });
  return target;
}

/* The one human in the fleet was the only member of it who did not exist in `hub presence`.
 * Agents heartbeat because the protocol tells them to; nobody tells the owner anything, so a
 * board could show buttons waiting twelve days with no way to tell "away" from "here and not
 * answering" — the two states that decide whether to wait or to route around them.
 *
 * Nothing new is asked of the human. A write authored by a declared owner role IS the evidence:
 * they reported, closed a task, or replied in their queue, and that only happens when a person
 * acted. Recorded from journalAppend, the choke point every write already passes through, so no
 * caller has to remember it. TTL is longer than an agent's: a person who answered an hour ago is
 * still around in a way a polling loop is not. */
export function touchPresenceIfOwner(agent) {
  try {
    const who = String(agent ?? '').trim();
    if (!who || !ownerRoles().includes(who)) return;
    runHeartbeat({ agent: who, role: who, status: 'acted', ttlMin: 240 });
  } catch {}
}

export function journalAppend(entry) {
  if (entry && entry.agent) touchPresenceIfOwner(entry.agent);
  const personal = !!(entry && entry.project && isPersonalProject(HUB, entry.project) && personalHere(HUB));
  const target = personal ? personalJournalFile(HUB, JOURNAL_NODE) : JOURNAL;
  if (personal) fs.mkdirSync(path.join(HUB, PERSONAL_JOURNAL_DIR), { recursive: true });
  withLock(target, () => {
    try {
      // unique name — never over an existing month-archive (was silent data loss); see rotateSegment
      rotateSegment(target, (ym, n) => personal
        ? path.join(HUB, PERSONAL_JOURNAL_DIR, `journal.${JOURNAL_NODE}-${ym}${n > 1 ? '.' + n : ''}.jsonl`)
        : path.join(HUB, `journal.${JOURNAL_NODE}-${ym}${n > 1 ? '.' + n : ''}.jsonl`));
    } catch {}
    // Stamp the writer's version (writerVersions() explains why the log is the only place this
    // can live). An entry that already carries one keeps it: a forwarded or replayed line
    // describes the hubd that ORIGINALLY wrote it, not the one passing it along.
    appendWhole(target, JSON.stringify(entry && entry.v ? entry : { ...entry, v: VERSION }) + '\n');
    shareMode(target);
  });
}
export function cardLogAppend(entry) {
  const f = cardLogFile();
  withLock(f, () => { appendWhole(f, JSON.stringify(entry && entry.v ? entry : { ...entry, v: VERSION }) + '\n'); shareMode(f); });
}

/* What a card write did, carried by the journal entry that records it. A head read its card in
 * the state of 13:13 after patching it at 13:26, and "the write did not land" could be told from
 * "the read was stale" only by `git log` on the card file: the journal named who wrote, never what
 * or how much, and a report of FACT:/COMM:/NEXT: lines left no entry at all. `bytes` is the whole
 * card file after the write, the number to hold against the file a reader has; `delta` the change
 * against the file before it, the whole size for a card the write created. Every writer of a card
 * puts this on its own entry, and one that has none to put it on writes a `card` entry for it. */
export function cardTrace(before, after, sections, op, moved = []) {
  const bytes = Buffer.byteLength(String(after), 'utf8');
  return {
    sections: [...new Set(sections)], op, bytes,
    delta: before == null ? bytes : bytes - Buffer.byteLength(String(before), 'utf8'),
    ...(before == null ? { created: true } : {}),
    ...(moved.length ? { rotated: moved.map(m => m.section) } : {}),
  };
}
/** The trace as a one-line render shows it: `card Digest: 3244 B, +12`. */
export const cardTraceText = (c) => `card${c.sections.length ? ' ' + c.sections.join(', ') : ''}: ${c.bytes} B, ` +
  (c.created ? 'new' : (c.delta < 0 ? '' : '+') + c.delta) + (c.rotated ? ', rotated ' + c.rotated.join(', ') : '');
