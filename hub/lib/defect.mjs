/* A fix of a defect is a fix of its class (task 396).
 *
 * The owner's word: every bug is fixed by generalising its class of error and refactoring, not by
 * patching the one place it showed. A rule a role reads and no tool checks was a wish, so closing a
 * defect asks for four fields in its ground:
 *   class:    the general mechanism of the error, not the symptom;
 *   sites:    how many instances were found and where (a list, or a path to one);
 *   refactor: the commit or branch after which the class cannot recur;
 *   guard:    the test, lint or schema check that goes red on a new instance of the class.
 * Each is a line (or a `;`-separated part of one) that starts with its label and a colon. The labels
 * are read in English and in Russian, the language the fleet writes its grounds in; the Russian
 * ones are written as escapes here so the source stays ASCII.
 *
 * Which task is a defect is its tag, not a guess at its text: `defect`, `bug`, `bugfix`,
 * `regression`, or any `<word>-defect` (visible-defect, prod-defect, ...). Measured on the fleet hub
 * on 08.12: 137 tasks carried such a tag; a word-list over the texts also matched 829 untagged ones,
 * 42 of them open, and of 40 of those read by hand 26 were defects and 14 were not (an exam screen
 * named "no network", a land-registry correction, an epic). A guard on a guess would refuse one
 * close in three for nothing, so the guess only suggests: `hub task add` warns, `hub lint` lists
 * the open candidates, and `not-defect` as a tag says it was looked at. */

export const DEFECT_FIELDS = [
  { key: 'class', labels: ['class', '\u043a\u043b\u0430\u0441\u0441'] },
  { key: 'sites', labels: ['sites', 'places', '\u043c\u0435\u0441\u0442\u0430'] },
  { key: 'refactor', labels: ['refactor', 'refactoring', '\u0440\u0435\u0444\u0430\u043a\u0442\u043e\u0440\u0438\u043d\u0433'] },
  { key: 'guard', labels: ['guard', '\u0441\u0442\u0440\u0430\u0436'] },
];

/** A tag that makes a task a defect. `defect-candidate` and `defect-prevention` are not one. */
export const isDefectTag = (g) => /^(defect|defects|bug|bugfix|regression)$/.test(g) || /^[a-z0-9]+-defect$/.test(g);
export const isDefectTask = (t) => Array.isArray(t && t.tags) && t.tags.some(g => isDefectTag(String(g).toLowerCase()));

const SHA_OR_BRANCH = /\b[0-9a-f]{7,40}\b|[\w.-]+\/[\w./-]+/i;

/** The fields a ground has, each with its value, and the keys it lacks. A ground is stored with its
 * line breaks folded to spaces, so a field is read from its label to the next label, not per line. */
export function defectFields(why) {
  const text = String(why || '');
  const all = DEFECT_FIELDS.flatMap(f => f.labels.map(l => [l, f.key]));
  const re = new RegExp(`(?:^|[\\s;(])(${all.map(x => x[0]).join('|')})\\s*:`, 'giu');
  const hits = [];
  for (let m; (m = re.exec(text));) hits.push({ key: all.find(x => x[0] === m[1].toLowerCase())[1], from: m.index + m[0].length, at: m.index });
  const found = {};
  hits.forEach((h, i) => {
    const v = text.slice(h.from, i + 1 < hits.length ? hits[i + 1].at : text.length).replace(/[\s;]+$/, '').trim();
    if (found[h.key] || v.length < 3) return;
    if (h.key === 'refactor' && !SHA_OR_BRANCH.test(v)) return;
    found[h.key] = v;
  });
  return { found, missing: DEFECT_FIELDS.map(f => f.key).filter(k => !found[k]) };
}

/** The opening of a ground closed past the guard with force: what the audit reads a bypass by. */
export const DEFECT_BYPASS = 'defect closed without its class fields (force), missing ';
export const isDefectBypass = (why) => String(why || '').includes(DEFECT_BYPASS);

export const defectRefusal = (id, missing) =>
  `task #${id} is a defect, and a defect is closed by fixing its class: its ground needs four lines, ` +
  `"class: <the mechanism, not the symptom>", "sites: <how many found, and where>", ` +
  `"refactor: <commit or branch after which it cannot recur>", "guard: <the test or check that goes red on a new instance>" ` +
  `(the Russian labels read too). Missing: ${missing.join(', ')}. ` +
  `To close it without them, say so: force: true (CLI: --force); the bypass is journaled and hub audit lists it.`;

/* The guess: words a bug report is written in, English and Russian. Used to suggest a tag only. */
const DEFECT_WORDS = new RegExp([
  '\\b(?:bug|defect|regression|crash(?:es|ed)?|broken|fails?)\\b',
  '\u0431\u0430\u0433', '\u0434\u0435\u0444\u0435\u043a\u0442', '\u0440\u0435\u0433\u0440\u0435\u0441\u0441',          // bug, defect, regress
  '\u0441\u043b\u043e\u043c\u0430\u043d', '\u043b\u043e\u043c\u0430\u0435\u0442', '\u043f\u0430\u0434\u0430\u0435\u0442', // broken, breaks, falls
  '\u0443\u043f\u0430\u043b', '\u0437\u0430\u0432\u0438\u0441\u0430',                                                    // fell, hangs
  '\u043d\u0435 (?:\u0440\u0430\u0431\u043e\u0442\u0430\u0435\u0442|\u043e\u0442\u043a\u0440\u044b\u0432\u0430\u0435\u0442\u0441\u044f|\u043f\u0440\u0438\u0445\u043e\u0434\u0438\u0442|\u0432\u0438\u0434\u043d|\u043f\u043e\u043a\u0430\u0437|\u0433\u0440\u0443\u0437\u0438\u0442|\u043e\u0442\u043f\u0440\u0430\u0432\u043b\u044f)', // does not work/open/arrive/show/load/send
  '\u043f\u0440\u043e\u043f\u0430\u0434\u0430', '\u043e\u0448\u0438\u0431\u043a',                                        // disappears, error
].join('|'), 'iu');

/** An untagged task whose text reads like a bug report: a candidate for the tag, never a verdict. */
export const looksLikeDefect = (t) => !isDefectTask(t) && !(t.tags || []).includes('not-defect') && DEFECT_WORDS.test(String(t.text || '').slice(0, 300));
