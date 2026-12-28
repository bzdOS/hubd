// cli/args.mjs — what every command reads and ends with: the argument list, the flag parser, synchronous output,
// done() and die().
import fs from 'node:fs';
import { FAMILY_OF } from './registry.mjs';

export const args = process.argv.slice(2);

export const cmd = args[0];

/* ── helpers ── */
export function pad(s, n) { s = String(s ?? ''); return s.length >= n ? s.slice(0, n - 2) + '… ' : s + ' '.repeat(n - s.length); }

/* Writing to a PIPE is asynchronous in Node, and a pipe buffers 64KB — so process.exit()
 * straight after a large console.log throws away whatever has not drained yet. `hub task
 * list --json` on a real base is ~300KB: redirected to a FILE (a synchronous write) it was
 * whole, but piped into jq it arrived cut mid-token at exactly 65536 bytes, with nothing to
 * tell the reader it had been truncated. Machine-readable output that silently loses its
 * tail is worse than none.
 *
 * The fix belongs on the WRITE, not on the exit: deferring the exit until a drain callback
 * would make every `done()` return to its caller and let the code after it run (it did —
 * `task list --json` then printed the human table right after the JSON). So stdout and
 * stderr are written synchronously here, and exiting stays instantaneous everywhere. */
export function writeAllSync(fd, text, strict = false) {
  const buf = Buffer.from(String(text));
  let off = 0;
  while (off < buf.length) {
    try { off += fs.writeSync(fd, buf, off, buf.length - off); }
    catch (e) {
      if (e.code === 'EAGAIN') { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2); continue; }  // pipe full, slow reader
      // The reader went away — writing more is pointless, not an error. Unless the caller has to
      // know what reached it: hub watch marks an entry seen only once it was written.
      if (e.code === 'EPIPE' && !strict) return;
      throw e;
    }
  }
}

/* A command that only reads fails whole. Its stdout is held until it ends, and dropped when it
 * dies: half a list followed by "file unreadable" reads as the whole list to a pipe. */
let held = null;
export function holdOutput() { held = []; process.on('exit', releaseOutput); }
function releaseOutput() { const out = held; held = null; if (out && out.length) writeAllSync(1, out.join('')); }

console.log = (...a) => { const line = a.join(' ') + '\n'; if (held) held.push(line); else writeAllSync(1, line); };

console.error = (...a) => writeAllSync(2, a.join(' ') + '\n');

console.warn = console.error;

export function done(code = 0) {
  if (code === 0) checkFlags();
  process.exit(code);
}

/* Unknown flags are reported on exit; a command that does not exit soon (hub watch --follow)
 * checks them before it settles in, or a typo would run for days unreported. */
export function checkFlags() {
  if (knownFlags) {
    const unknowns = [];
    // The command word itself is not a flag of the command, even when it looks like one:
    // `hub --version` printed the version and then exited 1 on "unknown flag: --version".
    for (const a of (FAMILY_OF.has(cmd) ? args.slice(1) : args)) {
      // Only flag patterns: --foo or -x (single letter). Values like "- starts with"
      // or negative numbers are not flags. Triple-dash --- is also skipped (comments).
      const isFlag = (a.startsWith('--') && a.length > 2) || (/^-[a-zA-Z]$/.test(a));
      if (isFlag && !a.startsWith('---') && !knownFlags.has(a)) {
        unknowns.push(a);
      }
    }
    if (unknowns.length) {
      console.error('Error: unknown flag' + (unknowns.length > 1 ? 's' : '') + ': ' + unknowns.join(', ') +
        '.  Run hub with no arguments for the commands and their flags, or pass text that starts with "-" through --text or stdin.');
      process.exit(1);
    }
  }
}

export function die(msg) { held = null; console.error('Error: ' + msg); done(1); }

// Known flags for the current command — populated by getFlag/getFlags when they match,
// plus globally-declared flags that any command may use. Truly unknown flags (typos like
// --houurs or --digset) are caught by done() on exit.
export let knownFlags = new Set();

// Pre-declare every flag used ANYWHERE in the CLI. Typos won't be here → caught.
// This is broad but safe: the alternative (per-command declaration) is ~25 manual edits
// with the same end result for the bugs that matter — silent misbehavior from typos.
declareFlags(
  '--json', '--apply', '--force', '--private', '--alive', '--here', '--help',
  '--set', '--from-now', '--once', '--all', '--answered',
  // getFlag/getFlags auto-register their flags on match, but when a flag is absent
  // (not matched), it would be reported as unknown. Pre-declaring prevents that.
  '--hours', '-h', '--days', '--project', '-p', '-i', '-d',
  '--needs', '--resource', '--cat', '--tag', '--assignee', '--by', '--from',
  '--limit', '-n', '--status', '--text', '-m',
  '--replace', '--with', '--as', '--port',
  '--role', '--type', '--address', '--os', '--provider', '--why', '--digest',
  '--agent', '--cwd', '--note', '--seconds', '--tokens-in', '--tokens-out', '--ttl',
  '--model', '--task', '--timeout', '-k', '-q', '-t', '--link', '--cost',
  '--src', '--stale-days', '--addr', '--append', '--append-line',
  '--at', '--attr', '--state', '--turn', '--turn-started', '--empty', '--silent', '--exit-reason', '--tasks',
  '--vars', '--out', '--check', '--remove', '--reflect', '--sha', '--since', '--level', '--promote', '--laws', '--law', '--follow', '--interval', '--exec',
  '--harness', '--scope', '--hub', '--print', '--prompt', '--verify', '--uninstall',
  '--opencode', '--rows', '--omp', '--claude', '--commandcode', '--node', '--db', '--dry', '--group', '--pending', '--urgent', '--unheld',
  '-o', '--lens', '--tried', '--result', '--next', '--covered', '--branch', '--builds-on', '--artifact', '--of', '--verdict', '--commitment', '--kind', '--ref',
  '--for', '--only-tags', '--skip-tags', '--exclusive', '--new-reader', '--trunk', '--worker', '--holder', '--publish',
);

/* Every flag of the CLI that takes a value. A test holds this list to what the families read. */
export const VALUE_FLAGS = new Set([
  '--accept', '--addr', '--address', '--after', '--agent', '--append', '--append-line', '--artifact', '--as', '--assignee', '--at', '--attr',
  '--branch', '--builds-on', '--by', '--cat', '--check', '--class', '--claude', '--commandcode', '--commitment', '--cost', '--covered',
  '--cwd', '-d', '--day', '--days', '--db', '--digest', '--dir', '--duty', '--empty', '--exec', '--exit-reason', '--file', '--for', '--from',
  '--group', '-h', '--harness', '--heir', '--holder', '--hours', '--hub', '--human', '-i', '--interval', '-k', '--keep',
  '--kind', '--law', '--lens', '--level', '--limit', '--link', '-m', '--min', '--model', '-n', '--needs', '--next',
  '--node', '--not-before', '--note', '-o', '--of', '--omp', '--only-tags', '--opencode', '--os', '--out', '-p', '--port',
  '--prefix', '--project', '--provider', '-q', '--reason', '--ref', '--reflect', '--reject', '--replace', '--replaces',
  '--resource', '--result', '--retire', '--role', '--rows', '--said', '--scope', '--seconds', '--section', '--sha', '--silent',
  '--since', '--skip-tags', '--src', '--stale-days', '--state', '--status', '--step', '-t', '--tag', '--task', '--text',
  '--timeout', '--to', '--tokens-in', '--tokens-out', '--trap', '--tried', '--ttl', '--turn', '--turn-started',
  '--type', '--unchecked', '--until', '--vars', '--verdict', '--waits', '--why', '--with', '--worker',
]);
// the same words as plain switches of these commands
const SWITCH_IN = { '--replace': ['task'], '--check': ['setup', 'stats'] };

/* A value flag followed by another flag of the CLI took that flag as its value: `task add "x" -p web
 * --by --json` filed a task written by "--json". Asked once, before any command runs.
 * -> [flag, the flag that stands where its value should] or null. */
export function swallowedFlag() {
  const takes = (a) => VALUE_FLAGS.has(a) && !(SWITCH_IN[a] || []).includes(cmd);
  for (let i = 1; i < args.length - 1; i++) {
    if (!takes(args[i])) continue;
    const next = args[i + 1];
    if (knownFlags.has(next) || VALUE_FLAGS.has(next)) return [args[i], next];
    i++;
  }
  return null;
}

export function getFlag(name) {
  const i = args.indexOf(name);
  if (i !== -1) knownFlags.add(name);
  /* `--project` is declared for every command, so the unknown-flag check let it through; a command
   * that read only `-p` then wrote `hub report --project relay` into general without a word. */
  if (i === -1 && name === '-p') return getFlag('--project');
  return i !== -1 ? (args[i + 1] ?? true) : null;
}

// repeatable flag: every `--name value` occurrence, plus comma-splitting (so
// `--resource a,b --resource c` → [a,b,c]). For task↔resource links, --link, etc.
export function getFlags(name) {
  const out = [];
  for (let i = 0; i < args.length; i++)
    if (args[i] === name && typeof args[i + 1] === 'string') {
      knownFlags.add(name);
      for (const part of String(args[i + 1]).split(',')) { const v = part.trim(); if (v) out.push(v); }
    }
  return out;
}

// Check that no unrecognised --flags remain in args after command processing.
// Boolean flags (--json, --verbose, --apply, etc.) must be pre-declared via
// declareFlags() so they are not reported as unknown.
export function declareFlags(...names) { for (const n of names) knownFlags.add(n); }

/* Positional arguments from index `from` on, with every flag and its value skipped wherever
 * they sit. `hub queue send` read its body as args[3] — so `hub queue send hv --from bzdos
 * "text"` delivered a block whose body was the word "--from", `--text "..."` delivered
 * "--text", and each reported success. Measured on three roles and two nodes (task
 * maple-63); two orchestrators had already declared the queue channel unreliable and
 * moved to duplicating everything into the journal, which is the architecture bending around
 * a parser. Flags a command does not know are an error, not a guess: guessing whether an
 * unknown flag takes a value is how a body gets swallowed as one. */
export function positionals(from, { values = [], booleans = [] } = {}) {
  const vals = new Set(values), bools = new Set(booleans);
  const out = [];
  for (let i = from; i < args.length; i++) {
    const a = args[i];
    if (a.length > 1 && a.startsWith('-')) {
      // A value flag followed by another flag of this command took that flag as its value:
      // `holds add … --human --by me` wrote the hold with human="--by" and lost the author.
      if (vals.has(a)) {
        const nx = args[i + 1];
        if (nx !== undefined && (vals.has(nx) || bools.has(nx))) throw new Error(`flag ${a} needs a value, but the next word is the flag ${nx}`);
        i++; continue;
      }
      if (bools.has(a)) continue;
      throw new Error(`unknown flag ${a} — known here: ${[...values, ...booleans].join(' ') || '(none)'}. If it is text that starts with "-", pass it through --text or stdin.`);
    }
    out.push(a);
  }
  return out;
}

// Who is running this command. Was `--agent || $USER || 'cli'`, which recorded 41
// 'cli' and 19 'root' entries — the shell user, not the function doing the work, and
// agents shell out to this CLI too, so "it came from a terminal" never meant "a human
// did it". Now the caller says so explicitly, or HUBD_AGENT does it for them.
export function authorOrDie(flag) {
  const v = (getFlag(flag) || process.env.HUBD_AGENT || '').trim();
  if (!v) die(`${flag} required (or set HUBD_AGENT): the function doing this, e.g. "dev-hubd"`);
  return v;
}
