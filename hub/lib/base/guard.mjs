/**
 * guard.mjs — what is refused before it is written: a write with no author, a message that is not
 * prose, text that gives the writer of a commons away.
 */

/* ── Who did this ──
 * The journal is append-only, so a write with no author is unattributable forever.
 * The field used to default to 'unknown' on exactly the tools where it was optional
 * (sync, card-set, resource-set, task add/update) — and those produced 173 'unknown'
 * entries out of 1193 in this hub. The tools that already REQUIRE it (report, claim,
 * heartbeat) have clean names, all 6 of them. Discipline follows the requirement, so
 * the fallbacks are gone and the field is required.
 *
 * What the field names is the session or function doing the work — NOT which model is
 * running. Which model it is is a fact recorded in the client's own transcript and
 * picked up from there; repeating it here says nothing about WHO acted, because many
 * sessions share one model. Hence a bare model or client family name is refused the
 * same way a placeholder is: 'claude' alone accounted for 167 of those 1193 entries.
 * Names that denote a function ('orchestrator', 'devops') are fine — one session is
 * behind them. */
const AUTHOR_REFUSED = new Set([
  'unknown', 'none', 'null', 'nil', 'n/a', 'na', 'agent', 'assistant', 'bot', 'model',
  'user', 'root', 'cli', 'mcp', 'me', 'you', 'someone', 'anon', 'anonymous',
  'claude', 'sonnet', 'opus', 'haiku', 'gpt', 'chatgpt', 'codex', 'gemini', 'glm',
  'llama', 'mistral', 'qwen', 'deepseek', 'grok',
  'opencode', 'cursor', 'copilot', 'windsurf', 'antigravity', 'aider',
]);

/* The remedy for a missing author depends on where the call came from. On the CLI and over stdio
 * HUBD_AGENT fills it in. Over HTTP the variable names whoever started the server, not any caller
 * (the MCP server sets no floor there), so the advice to set it pointed a remote caller at a
 * setting it does not have. The MCP server says which transport it serves, once, at start. */
let AUTHOR_TRANSPORT = 'local';
export function setAuthorTransport(mode) { AUTHOR_TRANSPORT = mode === 'http' ? 'http' : 'local'; }

export function requireAuthor(value, field = 'agent') {
  const v = String(value ?? '').trim();
  if (!v) throw new Error(
    `${field} required: the function you are performing, e.g. "dev-hubd" or "reviewer-bsdos". ` +
    (AUTHOR_TRANSPORT === 'http'
      ? `Over HTTP every call names its own author: the server's HUBD_AGENT does not apply to remote callers.`
      : `Set HUBD_AGENT to give every call a default.`));
  /* The advice names a function, as the first error does. It used to suggest "<model>-<project>",
   * which passes the check and still says nothing about which session acted. */
  if (AUTHOR_REFUSED.has(v.toLowerCase())) throw new Error(
    `${field} "${v}" names a model, a client or a placeholder, not a session — many sessions ` +
    `share it, so nothing can tell them apart later. Name the function you perform: "dev-<project>", "reviewer-<project>". ` +
    `Which model you are is read from the transcript, not from here.`);
  return v;
}

/** A non-negative integer from env var `name`; unset, empty or malformed gives `dflt`. 0 means "no limit". */
export function envLimit(name, dflt) {
  const raw = String(process.env[name] ?? '').trim();
  if (raw === '') return dflt;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : dflt;
}

/* ── A message is prose, not cargo ──
 *
 * A queue message, a report and a task are read whole by a model, every time, and a role loop cuts
 * a message past 16 KB, so cargo sent this way never arrives: a 2.3 MB base64 bundle sent to one
 * head overflowed it twice, and the work it carried stood still. The artifact belongs in a file on
 * the sender's node; the message carries its path, size and sha256. So the size is capped
 * (HUBD_MSG_MAX, bytes, 0 = no cap), and four shapes are refused at any size — they are cargo
 * however short, and a few KB of them is a file pasted where a sentence was due. */
export const PROSE_RULE = 'A message is prose, not cargo: put the artifact in a file on your node and send its path, size and sha256sum.';
const MSG_MAX_DEFAULT = 16384;
// base64 or hex: one run of 2 KB+ with no space in it. Lines wrapped at 60+ columns (an encoder's
// default) are one run; a run with no digit or no letter in it is a ruler, not an encoding.
const B64_RUN = /(?:[A-Za-z0-9+/=_-]{60,}\r?\n)+[A-Za-z0-9+/=_-]+(?=\r?\n|$)|[A-Za-z0-9+/=_-]{2049,}/g;
const CARGO_SHAPES = [
  // A diff counts wherever a line of it starts, prose above it or not, and indented or quoted
  // ("> ") too. Its `diff --git` header can sit after prose on one line ("the patch: diff --git
  // a/x b/x"), and `diff -u` writes none, so a unified hunk's three header lines count on their own.
  { what: 'a git diff', re: /^[ \t>]*diff --git \S/m },
  { what: 'a diff', re: /^[ \t>]*--- \S[^\n]*\r?\n[ \t>]*\+\+\+ \S[^\n]*\r?\n[ \t>]*@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/m },
  { what: 'a git bundle', re: /^# v[23] git bundle\s*$/m },
  { what: 'a PEM block (a key or a certificate)', re: /^-----BEGIN [A-Z0-9 ]+-----\s*$/m },
];

/** The first cargo shape in `text`, as { what, line }, or null. */
export function cargoIn(text) {
  const s = String(text ?? '');
  const lineAt = (i) => s.slice(0, i).split('\n').length;
  for (const m of s.matchAll(B64_RUN)) {
    if (m[0].length <= 2048) continue;
    const run = m[0].replace(/\s+/g, '');
    if (run.length > 2048 && /[0-9]/.test(run) && /[A-Za-z]/.test(run))
      return { what: `a base64 or hex run of ${run.length} characters`, line: lineAt(m.index) };
  }
  for (const c of CARGO_SHAPES) {
    const m = c.re.exec(s);
    if (m) return { what: c.what, line: lineAt(m.index) };
  }
  return null;
}

/** Refuse `text` that is too big or carries cargo; `what` names it in the error ("message", "report", ...). */
export function assertProse(text, what = 'message') {
  const s = String(text ?? '');
  const max = envLimit('HUBD_MSG_MAX', MSG_MAX_DEFAULT);
  const bytes = Buffer.byteLength(s, 'utf8');
  if (max && bytes > max) throw new Error(`${what} refused: ${bytes} bytes, over the ${max}-byte limit (HUBD_MSG_MAX). ${PROSE_RULE}`);
  const cargo = cargoIn(s);
  if (cargo) throw new Error(`${what} refused: it carries ${cargo.what} (line ${cargo.line}). ${PROSE_RULE}`);
  return s;
}

/* Where a public write gives away its writer: a home directory, an email address, a key or token
 * of a known shape. Checked only where the server says the text is public (the commons); in a
 * team's own hub a path is just a path. */
const LEAK_SHAPES = [
  { what: 'a home directory path', re: /(?:\/Users|\/home)\/[A-Za-z0-9._-]+\//i },
  { what: 'an email address', re: /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/ },
  { what: 'an API key or token', re: /\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|xox[abposr]-[A-Za-z0-9-]{10,}|glpat-[A-Za-z0-9_-]{16,})/ },
];
export function leakIn(text) {
  const s = String(text ?? '');
  for (const l of LEAK_SHAPES) if (l.re.test(s)) return l.what;
  return null;
}
export function assertNoLeak(text, what) {
  const leak = leakIn(text);
  if (leak) throw new Error(`${what} refused: it carries ${leak}, and this hub is public. Say what you can do, never who or where you are.`);
}
