/**
 * output.mjs — the size of an answer: the preset and the cut of a payload to its budget.
 */

/* ── Output budgets ──
 * hub_brief(hours=168) once returned 196K characters and did not fit the context of the agent
 * that asked for it. Nothing was wrong with the data — the tool simply had no idea it was
 * talking to a reader with a finite window, and a reply that does not fit is worth less than a
 * short one: the agent loses the whole call, not the tail of it.
 *
 * So every list-shaped answer gets a default ceiling, and the reply SAYS what it left out
 * (`truncated`) instead of quietly ending early — a silent cut is indistinguishable from
 * "that's all there is", which is how a caller comes to believe a lie about its own hub.
 *
 * Two stages. First a per-key top-N. Then, if the payload is still over budget, lists are cut
 * further IN PLAN ORDER — the plan lists the journal first everywhere it appears, because
 * recent chatter is the most compressible thing in any of these answers and open tasks or
 * pending buttons are the least. `full: true` opts out entirely; that is the caller's call to
 * make, and it stays available so nothing is unreachable through the tool.
 *
 * Applied at the MCP boundary only (see index.mjs): the CLI writes to a terminal, where a
 * human can pipe, grep and scroll, and truncating there would hide data from the one reader
 * who can handle all of it. */
/* HUBD_PRESET=small is for a model with a small window that reads its prompt slowly: a local one
 * with 64k tokens, reading 100-200 a second, spends a minute on every 10k it is handed. One variable
 * sets what it needs: a budget a fifth of the usual, answers without indentation, and shorter
 * default views (their numbers are in index.mjs, next to the plans they change). An explicit
 * HUBD_MAX_OUTPUT_CHARS still wins. */
export const PRESET = (() => {
  const p = (process.env.HUBD_PRESET || '').trim().toLowerCase();
  if (!p || p === 'small') return p;
  process.stderr.write(`hubd: HUBD_PRESET=${p} is no preset (small); ignored\n`);
  return '';
})();
export const OUTPUT_BUDGET_CHARS = Math.max(2000, parseInt(process.env.HUBD_MAX_OUTPUT_CHARS || '', 10) || (PRESET === 'small' ? 8000 : 40000));

// `indent` defaults to what the MCP transport actually serialises with (JSON.stringify(r, null, 1)),
// not to compact JSON: pretty-printing adds a newline and a run of spaces per key, which came to
// ~15% on a real brief — measuring the compact form let a payload pass the budget and still arrive
// over it, which is the one failure this whole mechanism exists to prevent.
/* A plan entry is [key, limit] or [key, limit, opts], and opts are what make a DEFAULT view compact
 * rather than merely capped (hub_get, hub_whatsnew, hub_task_list came to 6-11k tokens a call on a
 * live hub):
 *   keep: 'tail'  — the list is oldest-first and its END is the news (a journal tail): cut from
 *                   the front, here and in the over-budget passes alike;
 *   textMax: N    — each item's `text` is cut to N chars, and the note says how many were;
 *   drop: [keys]  — bookkeeping fields no reader of the view acts on;
 *   dropEmpty     — null, '' and [] fields are left out: an absent key says the same, for less.
 * `full: true` still bypasses all of it. */
export function capOutput(obj, plan = [], { full = false, maxChars = OUTPUT_BUDGET_CHARS, indent = 1 } = {}) {
  if (full || !obj || typeof obj !== 'object' || Array.isArray(obj)) return obj;
  const out = { ...obj };
  const truncated = {};
  const totals = {};
  const textCut = {};
  const note = (key, arr) => { truncated[key] = { shown: arr.length, hidden: totals[key] - arr.length, ...textCut[key] }; };
  const cut = (arr, n, opts) => opts?.keep === 'tail' ? (n > 0 ? arr.slice(-n) : []) : arr.slice(0, n);
  const slim = (key, arr, { textMax, drop, dropEmpty } = {}) => {
    if (!textMax && !drop && !dropEmpty) return arr;
    let n = 0;
    const res = arr.map(it => {
      if (!it || typeof it !== 'object' || Array.isArray(it)) return it;
      const c = { ...it };
      for (const k of drop || []) delete c[k];
      if (dropEmpty) for (const [k, v] of Object.entries(c)) if (v == null || v === '' || (Array.isArray(v) && !v.length)) delete c[k];
      if (textMax && typeof c.text === 'string' && c.text.length > textMax) { c.text = c.text.slice(0, textMax - 1) + '…'; n++; }
      return c;
    });
    if (n) textCut[key] = { textCut: n, textMax };
    return res;
  };
  /* A long STRING was invisible to this budget, and it is the one payload a caller cannot page
   * through: hub_get returns the card as one field, and a 72 KB card therefore left here whole and
   * was refused by the caller's context — the tool could not deliver its own data (task
   * maple-111). Cut from the head, which is the right end for a card: frontmatter, digest and
   * next step come first, and the accumulated tail is what a reader can do without. */
  const noteStr = (key, s) => { truncated[key] = { shownChars: s.length, hiddenChars: totals[key] - s.length,
    hint: `read the rest with full: true, or open the file` }; };

  const opts = Object.fromEntries(plan.map(([key, , o]) => [key, o || {}]));
  for (const [key, limit] of plan) {
    const v = out[key];
    if (typeof v === 'string') {
      totals[key] = v.length;
      if (v.length > limit) { out[key] = v.slice(0, limit); noteStr(key, out[key]); }
      continue;
    }
    if (!Array.isArray(v)) continue;
    totals[key] = v.length;
    out[key] = slim(key, v.length > limit ? cut(v, limit, opts[key]) : v, opts[key]);
    if (v.length > limit || textCut[key]) note(key, out[key]);
  }

  // Headroom for the two keys this function adds itself: `truncated` and `hint` are written
  // AFTER the last measurement, and a budget blind to them is a budget missed by exactly the
  // size of its own explanation.
  const budget = Math.max(1000, maxChars - 400);
  const size = () => JSON.stringify(out, null, indent).length;
  // Quarter at a time: a handful of re-serialisations rather than one per element, and it never
  // overshoots to empty where a smaller cut would have fit.
  const shrink = (floor) => {
    for (const [key] of plan) {
      if (size() <= budget) return;
      let arr = out[key];
      if (typeof arr === 'string') {
        // Same quarter-at-a-time walk, never below a head that still answers "what is this".
        const strFloor = floor ? 2000 : 500;
        while (arr.length > strFloor && size() > budget) {
          arr = arr.slice(0, Math.max(strFloor, arr.length - Math.max(1, Math.ceil(arr.length / 4))));
          out[key] = arr;
          noteStr(key, arr);
        }
        continue;
      }
      if (!Array.isArray(arr)) continue;
      while (arr.length > floor && size() > budget) {
        arr = cut(arr, Math.max(floor, arr.length - Math.max(1, Math.ceil(arr.length / 4))), opts[key]);
        out[key] = arr;
        note(key, arr);
      }
    }
  };
  // Two passes, because a list cut to nothing is worse than several lists cut short: first take
  // every list down to a still-readable floor in plan order, and only if that is not enough let
  // them go empty — again in plan order, so the journal empties before the open tasks do.
  shrink(5);
  shrink(0);

  if (Object.keys(truncated).length) {
    out.truncated = truncated;
    out.hint = 'Capped to fit an agent context — ' +
      // A string is cut by characters and a list by items, and the note says which: the string
      // branch once printed "card: undefined shown, undefined hidden" here.
      Object.entries(truncated).map(([k, v]) => v.shownChars != null
        ? `${k}: ${v.shownChars} chars shown, ${v.hiddenChars} hidden`
        : `${k}: ${v.shown} shown, ${v.hidden} hidden` + (v.textCut ? `, ${v.textCut} text(s) cut to ${v.textMax} chars` : '')).join(' · ') +
      '. Pass full:true for everything, or narrow the question (project, hours, status).';
  }
  return out;
}
