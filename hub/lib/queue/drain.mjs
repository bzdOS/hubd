/**
 * drain.mjs — reading what a cursor has not read yet.
 */
import fs from 'node:fs';
import path from 'node:path';
import { withLock, HubReadError, readText } from '../base/fs.mjs';
import { acksPath, nodeName, readCursor, readTail, writeCursor } from './files.mjs';
import { BLOCK_HEAD, blockEndAt, lastHeaderIn, recordRead } from './marks.mjs';
import { BLOCK_ID_RE, ackedBlocks, blockStates, blocksIn, headerBefore, idOf, notAfter, offsetAfterShrink, readAcks, withoutHeld, writeAck } from './blocks.mjs';

/* A cursor this consumer cannot WRITE is the one failure that used to look exactly like an empty
 * queue. Measured 2026-09-14 across four live roles: 12 KB, 27 KB, 43 KB of orders sat undelivered
 * for a day while every wait answered NO_CHANGES and every send answered "delivered" (task
 * maple-98). The mechanism: mesh-sync runs as root on the fleet nodes, a root-run hub command
 * leaves a root-owned .qstate/<file>.offset behind, and the role — a different user — then fails to
 * write it. drainFile caught THAT the same way it caught a busy lock, and a busy lock is the only
 * error where "skip this poll, retry next" is the right answer.
 *
 * Two changes, and the second is the one that matters. A non-transient error is now raised instead
 * of swallowed, AND queueWait checks writability BEFORE it blocks — so the stall is reported when
 * the queue is still empty, not first discovered by the message that gets lost. */
export class QueueStalled extends Error {
  constructor(file, cause) {
    super(`queue cursor for ${path.basename(file)} cannot be written (${cause && cause.code ? cause.code : cause}): ` +
      `messages cannot be delivered and would be silently held forever. ` +
      `Fix the owner/permissions of ${file} and its directory (on a fleet node: chgrp -R <group> and chmod -R g+rwX over the hub dir), then retry.`);
    this.name = 'QueueStalled';
    this.file = file;
    this.code = cause && cause.code;
  }
}

export const markNotWritten = (e) => process.stderr.write(`hub: read mark not written: ${e.message}\n`);

/** Can this process advance these cursors? Returns the unwritable ones — never throws. */
export function cursorStalls(stateDir, files) {
  const out = [];
  try {
    // A state dir not there yet is judged by its parent: the first read that needs it creates it,
    // and this check must not (hub doctor and a dry hub queue gc call it, and they write nothing).
    fs.accessSync(fs.existsSync(stateDir) ? stateDir : path.dirname(stateDir), fs.constants.W_OK);
  } catch (e) { return [{ file: stateDir, code: e.code || 'EACCES' }]; }
  for (const f of files) {
    const offFile = path.join(stateDir, `${f}.offset`);
    if (!fs.existsSync(offFile)) continue;            // absent is fine: it will be created in a writable dir
    try { fs.accessSync(offFile, fs.constants.W_OK); }
    catch (e) { out.push({ file: offFile, code: e.code || 'EACCES' }); }
  }
  return out;
}

const WRITE_SETTLE_MS = 60000;
const mtimeOf = (f) => { try { return fs.statSync(f).mtimeMs; } catch { return 0; } };

/* `reader` is the role and subscriber this cursor reads for — null for a tap, which reads for
 * nobody and so leaves no ack and no read mark behind. */
export function drainFile(qdir, stateDir, f, reader = null) {
  const offFile = path.join(stateDir, `${f}.offset`);
  const full = path.join(qdir, f);
  const sizeOf = () => { try { return fs.statSync(full).size; } catch { return 0; } };
  if (sizeOf() === readCursor(offFile).off) return null;   // nothing new — don't even lock
  let text, read = null;
  try {
    text = withLock(offFile, () => {
      let { off, mark } = readCursor(offFile);
      const sz = sizeOf();   // both re-read under the lock
      if (sz < off) {        // the file shrank: resume after the watermark, and deliver from there now
        /* A shorter file that holds nothing past the watermark is left alone, cursor and all: it
         * may be one caught while it is written. Measured on a mesh node: a shard stood cut at 9216
         * bytes, in the middle of a character inside the last block its reader had been handed,
         * and was whole again a minute later. The cursor went to the cut, and once the file was
         * whole the rest of that block was handed out a second time, without its header: the same
         * 411 bytes, twice in one afternoon. Left where it is, the cursor is right again the moment
         * the file is; until something past the watermark arrives there is nothing to hand out.
         * The file's last header decides it, so a poll while the file stays short reads its tail. */
        if (mark) {
          let last = null;
          try { last = sz ? lastHeaderIn(readTail(full, Math.max(0, sz - 65536), sz)) : null; } catch { return null; }
          if (!sz || (last && notAfter(last, mark))) return null;
        }
        const text = readText(full) ?? '';
        const to = Math.min(offsetAfterShrink(text, mark), sz);
        if (mark && to === sz) return null;
        off = to;
        writeCursor(offFile, off, mark);   // the watermark stays: it is still the last block handed out
      } else if (mark && off > 0 && sz > off) {
        /* Not shorter, but changed under the cursor: the last header before it is no longer the
         * watermark. A file purged and written past the old offset before the next poll, one
         * recreated, one whose earlier blocks changed length. The offset then points into some
         * other block, and what follows it would go out without its header. Resume after the
         * watermark, as for a shorter file. */
        let before;
        try { before = headerBefore(full, off); } catch { return null; }
        if (before !== mark) {
          const text = readText(full) ?? '';
          off = Math.min(offsetAfterShrink(text, mark), sz);
          writeCursor(offFile, off, mark);
        } else {
          /* The watermark is the last header before the cursor, and the cursor may still stand
           * INSIDE its block: one handed out cut short just after a newline, a cursor an older
           * hubd left at a cut, a block edited in place. What follows up to the next header is then
           * the rest of a block already handed out, and it went out as a message of its own,
           * without its header. The position is the block, not the byte: resume where it ends.
           * Only a whole line tells: a header still being written ("## 2026-1") is no line yet, and
           * whatever stands after the last newline stays ahead of the cursor. */
          const ahead = readTail(full, off, sz, { exact: true });
          if (ahead === null) return null;
          const h = ahead.search(BLOCK_HEAD);
          const rest = h === -1 ? ahead : ahead.slice(0, h);
          if (/^\s*\S[^\n]*\n/.test(rest)) {
            off += Buffer.byteLength(rest.slice(0, rest.lastIndexOf('\n') + 1), 'utf8');
            writeCursor(offFile, off, mark);
          }
        }
      }
      if (sz === off) return null;                    // a competitor drained it first
      let chunk = readTail(full, off, sz, { exact: true });
      // The file was cut between the stat and the read: hand nothing out and leave the cursor, or
      // it would move past bytes never read. The next poll sees the new size.
      if (chunk === null) return null;
      /* A tail without its newline is a file still being written: hubd ends every block with one.
       * Measured on a mesh node: a relay rewrote a shard in place every minute, and a reader that
       * came in mid-write could be handed the first part of the newest block, then, from the cut
       * on, the rest of it without its header. So the whole blocks before the last header go out,
       * and the cursor stops at that header. A file nothing has written to for a minute is taken
       * as it stands: a block appended by hand without a newline is late, not lost. */
      let to = sz;
      if (!chunk.endsWith('\n') && Date.now() - mtimeOf(full) < WRITE_SETTLE_MS) {
        let h = -1;
        for (const m of chunk.matchAll(BLOCK_HEAD)) h = m.index;
        const cut = h > 0 && chunk[h - 1] === '\n' ? h - 1 : h;
        if (cut <= 0) return null;
        chunk = chunk.slice(0, cut);
        to = off + Buffer.byteLength(chunk, 'utf8');
      }
      // The watermark AHEAD of the cursor: a file rolled back under it has its newer version back
      // (the next try of a failed merge, or the one that succeeds), and everything up to and
      // including the watermark's block was handed out before. Only a header with an id is unique
      // enough to trust here.
      if (mark && blocksIn(mark)[0]?.id != null) {
        const end = blockEndAt(chunk, mark);
        if (end !== -1) chunk = chunk.slice(end);
      }
      const last = lastHeaderIn(chunk) || mark;
      // Read before the cursor moves: a block passed over an unreadable ack log would be lost.
      const held = reader ? blockStates(readAcks(acksPath(full))) : null;
      const closed = reader ? ackedBlocks(path.dirname(qdir), reader.role) : null;
      writeCursor(offFile, to, last);
      if (reader) {
        if (last) read = { off: to, mark: last };
        // the cursor passes both: a held block is handed out by redeliver in time, an acked one never
        chunk = withoutHeld(chunk, held, id => closed(f, id));
        // One "delivered" per block: handing a block out again — a cursor reset, a second
        // subscriber of a broadcast — does not deliver it again.
        try {
          const af = acksPath(full);
          const have = new Set(readAcks(af).filter(a => a.status !== 'deferred').map(a => idOf(a.id)));
          for (const m of chunk.matchAll(BLOCK_ID_RE)) {
            const id = idOf(m[1]);
            if (id && !have.has(id)) { writeAck(af, id, 'delivered', reader.holder ? { holder: reader.holder, node: nodeName() } : null); have.add(id); }
          }
        } catch {}
      }
      return chunk.trim() || null;
    });
  } catch (e) {
    // A contended lock is the ONE transient case: skip this file for this poll, retry next.
    if (e && /hub busy/.test(String(e.message))) return null;
    if (e instanceof HubReadError) throw e;   // names its own file
    throw new QueueStalled(offFile, e);
  }
  // Outside the cursor's lock, and never fatal: the block is already handed out, and a mark that
  // could not be written only leaves the other nodes' counts behind until the next read.
  if (read) { try { recordRead(qdir, reader, f, read.off, read.mark); } catch (e) { markNotWritten(e); } }
  return text;
}
