/* tasknames.mjs — how a text names a task: "#<id>", and an id with a letter in it also bare
 * ("fir-12"). A bare number in prose is a count far more often than a task. It imports nothing, so
 * both the core (what to hand a role) and the summary (what a verdict is about) read names alike. */
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const hasLetter = (id) => /\D/.test(String(id));
/** The pattern that finds task `id` named in a text. */
export function namesTask(id) {
  return new RegExp('(?<![\\p{L}\\p{N}_#-])' + (hasLetter(id) ? '#?' : '#') + esc(String(id)) + '(?![\\p{L}\\p{N}_-])', 'u');
}
const CANDIDATE = /(?<![\p{L}\p{N}_#-])(#?)([\p{L}\p{N}_][\p{L}\p{N}_-]*)/gu;
/** The first task a text names, and where: { id, index } or null. */
export function firstTaskNamed(text, byId) {
  for (const m of String(text || '').matchAll(CANDIDATE)) if (byId.has(m[2]) && (m[1] || hasLetter(m[2]))) return { id: m[2], index: m.index };
  return null;
}
