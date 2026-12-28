/**
 * answerer.mjs — who answers a person who wrote into a project's chat, decided in one place.
 *
 * A project's chat belonged to nobody: a letter written there waited in a queue file no role reads.
 * The hub now names one who answers, and works with nothing configured: the project's lead when it is
 * here, else a live session at work in the project's folder, else the hub's duty role, else nobody,
 * and the chat can say so. A letter left without an answer for `handoffMin` minutes is seen by the
 * next in that order as well; that is a rule of reading, so nothing polls and nothing is moved.
 *
 * Pure: facts and a time in, the answer out. queue wait, the new-mail line, hub lead and hub doctor
 * all ask here (the facts are gathered in queue/letters.mjs).
 */
const HANDOFF_MIN = 15;

/** Minutes before the next in the order sees a letter: `handoffMin` of duty.json, 15 by default. */
export const handoffMinutes = (duty) => { const n = Number(duty && duty.handoffMin); return Number.isFinite(n) && n > 0 ? n : HANDOFF_MIN; };

/**
 * @param {object} a
 * @param {{role: string, seen: number|null, here: boolean}|null} a.lead the project's lead, when it was last seen (ms)
 * @param {{role: string, seen: number}[]} a.sessions live sessions in the project's folder
 * @param {{role?: string, handoffMin?: number}|null} a.duty duty.json
 * @param {number|null} a.since ms of the oldest letter without an answer, null when there is none
 * @param {number} a.nowMs
 * @returns {{role: string|null, as: 'lead'|'session'|'duty'|null, handed: boolean, readers: string[], lead: object|null}}
 *   `role` answers now; `readers` are all who see the letters: those it passed, and the lead whenever it comes back.
 */
export function answerer({ lead = null, sessions = [], duty = null, since = null, nowMs = Date.now() } = {}) {
  const order = [];
  const add = (role, as) => { if (role && !order.some(x => x.role === role)) order.push({ role, as }); };
  if (lead && lead.here) add(lead.role, 'lead');
  // one session answers, the one seen last: a letter is not handed round every worker of the folder
  const session = [...sessions].filter(s => s.role !== lead?.role && s.role !== duty?.role).sort((x, y) => y.seen - x.seen)[0];
  if (session) add(session.role, 'session');
  if (duty && duty.role) add(duty.role, 'duty');
  const passed = since == null ? 0 : Math.max(0, Math.floor((nowMs - since) / 60000 / handoffMinutes(duty)));
  const at = Math.min(passed, order.length - 1);
  const now = order[at] || null;
  return { role: now ? now.role : null, as: now ? now.as : null, handed: at > 0 || (!!lead && !lead.here && !!now),
    readers: [...new Set([...order.slice(0, at + 1).map(x => x.role), ...(lead ? [lead.role] : [])])], lead };
}
