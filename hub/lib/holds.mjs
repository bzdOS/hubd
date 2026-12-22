/* holds.mjs — what must be true for a goal, each line with the way it is checked, as data.
 *
 * A goal was one task and the tasks under it. What the goal MEANT lived in the words of whoever
 * set it and in the retellings of whoever read them: on one fleet hub a product had 259 interface
 * elements in its schema and 210 of them no scenario touched, a feature its owner had asked for was
 * missed because no check ever named it, and the list of work was written from breakages, one at a
 * time. Nothing said what had to be true, so nothing could say what of it nobody checks.
 *
 * So a goal carries its holds: the statements that must be true for the goal to be met. A hold has
 *   - the statement, one line;
 *   - where it comes from: `said` is the words of the one who decides, as they were said. A hold
 *     without them is a READING, the writer's own: it is listed apart and waits for a yes or a no,
 *     so a retelling never passes for a decision;
 *   - exactly one way it is checked, and no hold is written without one:
 *       machine  a command that exits 0 while the statement is true (`check`, run in `dir`)
 *                (exit 75: it cannot measure now, the last result stays — e.g. evidence mid-rewrite)
 *       human    who looks, and when (`human`)
 *       none     nobody checks it, and why (`unchecked`): a risk taken knowingly, on the list
 * The third kind is the point. A property nobody checks used to show itself as a breakage; here
 * it is a line that can be counted, closed with a check, or accepted by the one who decides.
 *
 * Nothing here reads the hub or the clock: the caller passes the holds and the results, so the
 * same inputs give the same answer on every node (tests/logic/holds.mjs). */

export const HOLD_KINDS = ['machine', 'human', 'none'];
export const HOLD_LIMITS = { holds: 60, textChars: 300, saidChars: 600, checkChars: 1000, dirChars: 300, humanChars: 300, uncheckedChars: 300 };

const oneLine = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();
const live = (h) => h && !h.dropped;

/* The shape of a hold, checked when it is written. `prev` is the hold being changed: what the
 * call does not name stays as it was, and naming a way to check replaces the old way whole. */
export function checkHold(a = {}, prev = null, lim = HOLD_LIMITS) {
  const text = a.text != null ? oneLine(a.text) : prev ? prev.text : '';
  if (!text) throw new Error('hold: text required: one statement that must be true for the goal to be met ("a blocked user\'s messages are not shown")');
  if (text.length > lim.textChars) throw new Error(`hold: the statement is ${text.length} characters, ${lim.textChars} at most: one statement, one line; two statements are two holds`);
  const said = a.said != null ? String(a.said).trim() : prev && prev.said ? prev.said : '';
  if (said.length > lim.saidChars) throw new Error(`hold: said is over ${lim.saidChars} characters: the words that decide it, not the whole talk`);
  const named = ['check', 'human', 'unchecked'].filter(k => a[k] != null && oneLine(a[k]) !== '');
  if (named.length > 1) throw new Error(`hold: ${named.join(' and ')} given: a hold is checked ONE way: check (a command), human (who looks and when) or unchecked (why nobody does)`);
  let way;
  if (named.length === 1) {
    const k = named[0], v = oneLine(a[k]);
    if (k === 'check') {
      if (v.length > lim.checkChars) throw new Error(`hold: check is over ${lim.checkChars} characters; put it in a script and name the script`);
      const dir = oneLine(a.dir);
      if (!dir) throw new Error('hold: dir required with check: the folder the command runs in (an absolute path); hub holds run runs it on the node that has that folder');
      if (!dir.startsWith('/')) throw new Error(`hold: dir "${dir}" is not an absolute path: the command runs in one folder, on the node that has it`);
      if (dir.length > lim.dirChars) throw new Error(`hold: dir is over ${lim.dirChars} characters`);
      way = { kind: 'machine', check: v, dir };
    } else if (k === 'human') {
      if (v.length > lim.humanChars) throw new Error(`hold: human is over ${lim.humanChars} characters: who looks, and when`);
      way = { kind: 'human', human: v };
    } else {
      if (v.length > lim.uncheckedChars) throw new Error(`hold: unchecked is over ${lim.uncheckedChars} characters: why nobody checks it, in a line`);
      way = { kind: 'none', unchecked: v };
    }
  } else if (prev) {
    way = { kind: prev.kind, ...(prev.check ? { check: prev.check, dir: prev.dir } : {}), ...(prev.human ? { human: prev.human } : {}), ...(prev.unchecked ? { unchecked: prev.unchecked } : {}) };
  } else {
    throw new Error('hold: no way to check it: give check + dir (a command that exits 0 while it is true), human (who looks and when) or unchecked (why nobody checks it). ' +
      'A hold nobody checks is written down as one, not left blank.');
  }
  return { text, ...(said ? { said } : {}), ...way };
}

/** A hold with no words of the one who decides is the writer's reading of them. */
export const isReading = (h) => !oneLine(h && h.said);

/* Where a hold stands:
 *   reading    the writer's own statement, not confirmed
 *   red        a machine check ran and failed
 *   green      a machine check ran and passed
 *   unrun      a machine check that has not run on any node yet
 *   human      a person checks it
 *   unchecked  nobody checks it
 * A reading is reported as a reading whatever its check says: until it is confirmed there is
 * nothing its check would be evidence of. */
export function holdState(h) {
  if (isReading(h)) return 'reading';
  if (h.kind === 'machine') return !h.last ? 'unrun' : h.last.ok ? 'green' : 'red';
  return h.kind === 'human' ? 'human' : 'unchecked';
}

/** Counts over the live holds, and the gap: what is red, unrun, unchecked or only a reading. */
export function holdsSummary(holds = []) {
  const counts = { reading: 0, red: 0, green: 0, unrun: 0, human: 0, unchecked: 0 };
  const rows = (holds || []).filter(live).map(h => ({ ...h, state: holdState(h) }));
  for (const r of rows) counts[r.state]++;
  const gap = rows.filter(r => r.state !== 'green' && r.state !== 'human').map(r => r.n);
  return { total: rows.length, counts, gap, rows };
}

/* What a run of the machine checks changes. `results` is [{ n, ok }] for the checks that ran here.
 * A result is written only when it is the first or differs from the last: a check that stays
 * green every ten minutes must not write the hub every ten minutes. Returns the holds as they
 * should be stored and the numbers that flipped. */
export function applyResults(holds = [], results = [], { ts, node } = {}) {
  const by = new Map(results.map(r => [Number(r.n), r]));
  const flipped = [];
  const next = (holds || []).map(h => {
    const r = by.get(Number(h.n));
    if (!r || !live(h) || h.kind !== 'machine') return h;
    if (h.last && h.last.ok === !!r.ok) return h;
    flipped.push({ n: h.n, ok: !!r.ok, was: h.last ? h.last.ok : null, ...(r.timedOut ? { timedOut: true } : {}) });
    return { ...h, last: { ok: !!r.ok, ts, node, ...(r.timedOut ? { timedOut: true } : {}) } };
  });
  return { holds: next, flipped };
}

const MARK = { reading: 'READING', red: 'RED', green: 'ok', unrun: 'not run', human: 'human', unchecked: 'UNCHECKED' };
/** The holds as the lines a reader sees: the gap first, each with how it is checked. */
export function renderHolds(holds = []) {
  const s = holdsSummary(holds);
  if (!s.total) return [];
  const order = ['red', 'reading', 'unchecked', 'unrun', 'human', 'green'];
  const rows = [...s.rows].sort((a, b) => order.indexOf(a.state) - order.indexOf(b.state) || a.n - b.n);
  const out = [];
  for (const r of rows) {
    out.push(`  ${String(r.n).padStart(2)}. [${MARK[r.state]}] ${r.text}`);
    if (r.said) out.push(`      said: ${r.said}`);
    else out.push('      a reading by ' + (r.by || '?') + ': not confirmed by the one who decides');
    if (r.kind === 'machine') out.push(`      check: ${r.check}  (in ${r.dir})` + (r.last ? `  ${r.last.ok ? 'passed' : r.last.timedOut ? 'TIMED OUT' : 'FAILED'} since ${r.last.ts || '?'} on ${r.last.node || '?'}` : ''));
    // `since`: applyResults stamps a result only when it flips, so the time is when the state
    // began, not the last run — 21.12 a check red since 18.12 read as "not run for three days".
    else if (r.kind === 'human') out.push(`      human: ${r.human}`);
    else out.push(`      unchecked: ${r.unchecked}`);
  }
  return out;
}
