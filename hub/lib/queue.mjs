/**
 * queue.mjs — Node.js port of queue/qsend.py and queue/qwait.py.
 * Zero external dependencies (Node stdlib only).
 *
 * On-disk format:
 *   queues/<role>.<node>.queue.md — PER-HOST append-only markdown blocks.
 *     Each machine appends only to its OWN file (like journal.<node>.jsonl and
 *     tasks.<node>.events.jsonl), so several machines syncing one hub never
 *     collide on a queue — no git merge conflict, so mesh-sync never aborts on
 *     queues, so cross-node delivery actually works. (The legacy shared file
 *     queues/<role>.queue.md is still READ for back-compat, never written.)
 *   .qstate/<file>.offset — byte offset of the last-read position, PER source
 *     file. Local to the node (.qstate/ is gitignored).
 *   queues/read/<role>.<node>.json — how far <role>'s reader on <node> got in
 *     each source file. Written by that node only, and mesh-synced, so every
 *     node counts what is read the same way (see "Read marks" below).
 *
 * Block format:
 *   \n## YYYY-MM-DD HH:MM · from <sender>\n<text>\n
 *
 * Why per-host: a single shared queues/<role>.queue.md is shared mutable state;
 * two offline nodes appending both edit the same file → git merge conflict →
 * mesh-sync aborts → the waiting node never sees the message. Per-host files are
 * conflict-free by construction (single writer each), and the byte offset stays
 * valid because each file only ever grows by clean append from one writer.
 */



export {
  archiveQueueFile, assertRole, listShards, pickExistingVariant, pidAlive, readCursor, resolveQueueFile, resolveQueueRoot, resolveQueueRootInfo,
  subscriberRoles,
} from './queue/files.mjs';
export { DEFER_MAX_MS, idCompare, idOf, parseUntil } from './queue/blocks.mjs';
export { QueueStalled, cursorStalls } from './queue/drain.mjs';
export { TASK_REF_RE, fleetRoles, ownerClassOf, ownerPolicy, parseTaskRefs, queueLimits, queuesNearFull, unreadLoad, unreadWhere } from './queue/policy.mjs';
export {
  READER_STALE_DAYS, TASK_MSG_MAX, openBlocksOf, openOrdersNote, queueHasNoReader, queueLastRead, queueReaderGone, queueSend, queueSendBlock,
  queueSendChecked, readerStaleDays,
} from './queue/send.mjs';
export { REDELIVER_MAX, holderGone, queueWait, queueWaitAll, redeliverable, roleWork } from './queue/wait.mjs';
export { ackRepliedBlocks, getUnacked, peekQueueDepth, peekQueueDepthWithAcks, queueAck, queueDefer } from './queue/ack.mjs';
export {
  everConsumedHere, fileEverRead, outOfBandTrims, queueCursorSeen, queueInventory, queueLedger, queueList, queueSummaryForBrief, strandedQueues,
  transportHealth, whereRead,
} from './queue/inspect.mjs';
export { FLOOD_MIN, archiveStaleSubscribers, runQueueDedupe, runQueueGc, runQueueRepair, subscriberNamespaces } from './queue/gc.mjs';
export { NOISE_GOAL, briefWithQueues, buttonsSummary, ownerQueueItems, queueForward, recentBlocks, runNoise } from './queue/views.mjs';

