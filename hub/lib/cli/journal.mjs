// cli/journal.mjs — commands that write and follow the journal: report, decide, next, log, watch, reactions.
import fs from 'node:fs';
import { sinceToMs, journalTail, cardLogEntries } from '../core/journal-read.mjs';
import { WINDOW_DAYS, watchExec, watchPass, journalStamp } from '../watch.mjs';
import { runReport } from '../core/report-report.mjs';
// loading queue/send is what connects a report to the queues: what it closes is acked, what it says to a role is delivered
import '../queue/send.mjs';
import { command } from './registry.mjs';
import { getFlag, die, args, done, writeAllSync, checkFlags, authorOrDie } from './args.mjs';
import { traced } from './trace.mjs';

// Skeleton printed by `hub report` with no input — make structure the default path.
const REPORT_TEMPLATE = [
  '# Session report — one item per line, then pipe back in (heredoc) or pass with -m.',
  '# Each prefix routes into the project card; unprefixed lines become a NOTE.',
  '# Do NOT list files/commits — "what changed" is read from git by `hub brief`.',
  '',
  'DECIDE: <what> | <why>        # → ## Decisions  (repeat for each decision)',
  'FACT:   <reusable fact learned>   # → ## Facts & hypotheses',
  'HYPO:   <belief, not yet proven>  # → ## Facts & hypotheses',
  'COMM:   <what went out / queued>  # → ## Communication',
  'NEXT:   <the single next action>  # → ## Next step (set)',
  'DONE:   <task-ids, comma-sep>     # closes tasks',
  'TASK:   <new task text>           # opens a task',
  'NOTE:   <one-line anything-else>',
  'HANDOFF: <where your work stands, the next step>  # → ## Handoff <you> (set)',
  'VERDICT: accept|reject #<task> [of=<agent>] [ref=<sha>] — <why>  # a head on a piece of work',
  '',
  '# Example:  hub report -p hubd <<\'EOF\'',
  '#   DECIDE: ship docs in the release | npm README drifted',
  '#   FACT: registry JWT expires in minutes',
  '#   NEXT: redeploy vm1 under 0.1.8',
  '#   DONE: 42, 43',
  '#   EOF',
].join('\n');

/* The text line stays as it is: scripts match it with a pattern (`<ts> [<project>/<agent>] <kind>: `),
 * and an addressee put into it would break them on the very entries they look for. `to` and every
 * other field are in --json. */
command('log', () => {
  const flag = (n) => { const v = getFlag(n); if (v === true) die(`${n} needs a value`); return v; };
  // -p/--project names the project as every other command takes it. It used to be read only as the
  // first word, so `hub log -p mrgd` printed every project's journal under a question about one.
  const pos = args[1] && !args[1].startsWith('-') ? args[1] : null, pf = flag('-p');
  if (pos && pf && pos !== pf) die(`log: the project is "${pos}" or "${pf}", not both`);
  const proj = pos || pf || null;
  const since = flag('--since'), agent = flag('--agent'), to = flag('--to');
  // --kind/--verdict/--ref ask by field: a gate asks "did the head accept this commit" without
  // reading the line a person reads (it grepped "decision: ACCEPT <sha>" until 0.9.93).
  const kind = flag('--kind'), verdict = flag('--verdict'), ref = flag('--ref');
  if (verdict != null && !['accept', 'reject'].includes(verdict)) die(`--verdict: "${verdict}" is not accept or reject`);
  const byField = kind != null || verdict != null || ref != null;
  // A window is read whole unless -n caps it too: a sensor asking for the last three hours wants
  // all of them, and a count it has to guess is how a busy hour gets cut.
  const nArg = flag('-n');
  const n = nArg != null ? parseInt(nArg) : since != null ? Infinity : 20;
  if (!(n > 0)) die(`-n: "${nArg}" is not a count above 0`);
  let sinceMs = null;
  if (since != null) { try { sinceMs = sinceToMs(since); } catch (e) { die(e.message); } }
  // the card log rides along (task 387): a card's writes left the journal, not the log a person reads
  const merged = [...journalTail(proj, Infinity, { sinceMs, agent, to, kind, verdict, ref }),
    ...(to || byField ? [] : cardLogEntries(proj, { sinceMs: sinceMs ?? -Infinity, agent }))]
    .sort((x, y) => (x.ts < y.ts ? -1 : x.ts > y.ts ? 1 : 0));
  const entries = Number.isFinite(n) ? merged.slice(-n) : merged;
  // --json: the entries as-is. Scripts were regex-parsing the text line and losing
  // everything a one-line render drops (fleet head_sense.py, 2026-09-27).
  if (args.includes('--json')) { console.log(JSON.stringify(entries)); done(0); }
  for (const e of entries) {
    console.log(`${e.ts} [${e.project}/${e.agent}] ${e.kind}: ${e.text}${traced(e)}`);
  }
  done(0);
});

/* hub watch: the journal's new entries, each once, to a named cursor (lib/watch.mjs says why a
 * byte offset cannot do this on a synced hub). One pass and exit, or --follow. */
command('watch', () => {
  const usage = 'Usage: hub watch --as <name> [-p <project>] [--since 1h|<time>] [--follow [--interval <s>]] [--private] [--json | --exec <command>]';
  const flag = (n) => { const v = getFlag(n); if (v === true) die(`${n} needs a value\n${usage}`); return v; };
  const name = flag('--as') || process.env.HUBD_SUBSCRIBER;
  if (!name) die('hub watch needs a cursor name: --as <name> (or HUBD_SUBSCRIBER). The same name on the next run goes on where this one stopped.\n' + usage);
  const project = flag('--project') ?? flag('-p');
  const since = flag('--since');
  const exec = flag('--exec');
  const json = args.includes('--json'), follow = args.includes('--follow'), includePrivate = args.includes('--private');
  if (exec != null && json) die('--exec hands each entry to the command as one JSON line on stdin; --json has nothing to shape');
  const iv = flag('--interval');
  const interval = iv == null ? 5 : Number(iv);
  if (!(interval > 0)) die(`--interval: "${iv}" is not a number of seconds above 0`);
  if (iv != null && !follow) die('--interval paces --follow; one pass has nothing to pace');
  const line = (e) => json ? JSON.stringify(e) : `${e.ts} [${e.project}/${e.agent}] ${e.kind}${e.to ? ' → ' + e.to : ''}: ${e.text}${traced(e)}`;
  const emit = (e) => writeAllSync(1, line(e) + '\n', true);
  const memo = {};
  const created = (r) => {
    if (r.created) console.error(since
      ? `watch ${r.name}: a new cursor, from ${r.from} (at most ${WINDOW_DAYS} days back)`
      : `watch ${r.name}: a new cursor; entries written from now on are shown. --since 1h on a new cursor starts earlier.`);
  };
  // A pass to stdout is synchronous, so a handled signal lands between passes, after the pass
  // marked what it wrote. Unhandled, it would end the process mid-pass and the next run would show
  // those again. An --exec pass awaits each command, so the signal lands inside it: it stops the
  // pass after the command in flight, and the process ends once the pass has saved the cursor.
  let inPass = false, stopping = false;
  for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(s, () => { if (!inPass) process.exit(0); stopping = true; });
  let failing = null, unread = null;
  const pass = async (first) => {
    const a = { name, project, since: first ? since : null, includePrivate, memo };
    let r;
    inPass = true;
    try { r = exec != null ? await watchExec({ ...a, cmd: exec, stop: () => stopping }) : watchPass({ ...a, emit }); }
    catch (e) {
      if (e.code === 'EPIPE') process.exit(0);
      // --follow lives through what may pass: a second watch holding the cursor, a file it
      // cannot read just now. The next tick tries again; the reason is printed once.
      if (follow && !first && (/hub busy/.test(e.message) || e.name === 'HubReadError')) {
        if (e.name === 'HubReadError' && e.message !== unread) console.error('Error: ' + (unread = e.message));
        inPass = false;
        return false;
      }
      die(e.message);
    }
    inPass = false;
    created(r);
    if (r.failed) {
      const f = r.failed;
      const msg = `watch ${r.name}: the command ${f.why} on the entry of ${f.ts} [${f.project}/${f.agent}]; it and the entries after it are handed over again`;
      if (!follow) { console.error(msg + ' on the next run'); done(1); }
      if (!failing) console.error(msg + ` every ${interval} s until it exits 0`);
      failing = failing || { since: Date.now(), tries: 0 };
      failing.tries++;
    } else if (failing) {
      console.error(`watch ${r.name}: the command exits 0 again, after ${failing.tries} failed attempt(s)`);
      failing = null;
    }
    if (stopping) process.exit(0);
    return !r.failed;
  };
  if (!follow) { pass(true).then(() => done(0)); return; }
  checkFlags();
  // A pass reads every journal file in the window, so a follower passes again only when one of
  // them changed, or when the last pass left an entry the command did not take.
  let stamp = journalStamp();
  const tick = async (first) => {
    const now = journalStamp();
    if (first || now !== stamp || failing) { stamp = now; if (!(await pass(first)) && !failing) stamp = ''; }
    setTimeout(() => tick(false), interval * 1000);
  };
  tick(true);
});

/* hub reactions: the rules of <hub>/reactions.json (lib/reactions.mjs) — which can run, who holds
 * each on this node, how each last went. `run` makes one pass now, as the MCP server's tick does. */
command('reactions', async () => {
  const { reactionsStatus, reactionsTick, releaseLeases } = await import('../reactions.mjs');
  const json = args.includes('--json');
  if (args[1] === 'run') {
    const rows = await reactionsTick({ holder: 'cli' });
    releaseLeases();
    if (json) { console.log(JSON.stringify(rows)); done(rows.some(r => r.outcome === 'failed' || r.outcome === 'invalid') ? 1 : 0); }
    if (!rows.length) console.log('no reactions declared (' + reactionsStatus().file + ')');
    for (const r of rows) console.log(`${r.id}: ${r.outcome}${r.detail ? ' - ' + r.detail : ''}`);
    done(rows.some(r => r.outcome === 'failed' || r.outcome === 'invalid') ? 1 : 0);
  }
  if (args[1] && !args[1].startsWith('-')) die('Usage: hub reactions [run] [--json]');
  const st = reactionsStatus();
  if (json) { console.log(JSON.stringify(st)); done(0); }
  if (!st.exists) { console.log(`no reactions declared. Put rules in ${st.file} (see docs/recipes.md, "Reactions").`); done(0); }
  for (const p of st.problems) console.log(`! ${p}`);
  for (const r of st.rules) {
    const trig = r.trigger.every ? `every ${r.trigger.every}` : 'on ' + Object.entries(r.trigger.on).map(([k, v]) => `${k}=${v}`).join(' ');
    console.log(`${r.id}  ${trig}  run ${r.run}  by ${r.by || '?'}`);
    if (r.problem) { console.log(`  REFUSED: ${r.problem}`); continue; }
    console.log(`  lease: ${r.lease ? `pid ${r.lease.pid} until ${r.lease.until}${r.lease.alive ? '' : ' (free)'}` : 'nobody yet'}` +
      `   last: ${r.last || 'never'}${r.outcome ? ' ' + r.outcome : ''}${r.failing ? `   failing: ${r.failing}` : ''}`);
  }
  done(st.problems.length || st.rules.some(r => r.problem) ? 1 : 0);
});

command('report', () => {
  const pf = getFlag('-p');
  const proj = (typeof pf === 'string') ? pf : 'general';
  const kind = getFlag('-k') || 'note';
  const agent = authorOrDie('--agent');
  let text = (args[1] && !args[1].startsWith('-')) ? args[1] : getFlag('-m');
  if ((!text || text === true) && !process.stdin.isTTY) {           // batch piped via stdin (heredoc)
    try { text = fs.readFileSync(0, 'utf8'); } catch {}
  }
  // --reflect: the turn's reflection as fields, inline JSON (when it starts with `{`) or a file.
  const rfArg = getFlag('--reflect');
  if (rfArg === true) die('--reflect needs a value: {"goal": …} or a file holding it');
  let reflect;
  if (rfArg) {
    const inline = rfArg.trimStart().startsWith('{');
    let src = rfArg;
    if (!inline) { try { src = fs.readFileSync(rfArg, 'utf8'); } catch (e) { die(`--reflect ${rfArg}: ${e.code === 'ENOENT' ? 'no such file' : e.message}`); } }
    try { reflect = JSON.parse(src); } catch (e) { die(`--reflect${inline ? '' : ' ' + rfArg}: not JSON (${e.message})`); }
  }
  if (typeof text !== 'string') text = '';
  if (!text.trim() && !reflect) {                                    // no input → print the skeleton
    console.log(REPORT_TEMPLATE);
    done(0);
  }
  let r;
  const toArg = getFlag('--to');
  if (toArg === true || (typeof toArg === 'string' && toArg.startsWith('-'))) die('--to needs a role: hub report --to <role>[,<role>] …');
  try { r = runReport({ project: proj, agent, text, kind, reflect, ...(toArg ? { to: toArg } : {}), private: args.includes('--private'), force: args.includes('--force') }); }
  catch (e) { die(e.message); }   // a strict refusal is a message to read, not a stack trace
  if (args.includes('--json')) { console.log(JSON.stringify(r)); done(0); }
  const parts = [];
  if (r.repeat) { console.log(`${r.project}: ${r.repeatNote}`); if (r.openBlocksNote) console.error('  ' + r.openBlocksNote); done(0); }
  if (r.nextKept) console.error(`  next step NOT replaced — it is ${r.nextKept.by}'s (${r.nextKept.at || 'undated'}): ${r.nextKept.text}; your NEXT went on the card as a proposal`);
  if (r.nextReplaced) console.error(`  next step replaced — was${r.nextReplaced.by ? ' (' + r.nextReplaced.by + (r.nextReplaced.at ? ', ' + r.nextReplaced.at : '') + ')' : ''}: ${r.nextReplaced.text}`);
  if (r.decisions) parts.push(r.decisions + ' decision' + (r.decisions > 1 ? 's' : ''));
  if (r.facts) parts.push(r.facts + ' fact' + (r.facts > 1 ? 's' : ''));
  if (r.hypos) parts.push(r.hypos + ' hypothesis');
  if (r.comms) parts.push(r.comms + ' comm' + (r.comms > 1 ? 's' : ''));
  if (r.next) parts.push('next set');
  if (r.handoff) parts.push(`handoff → ## ${r.handoff}${r.handoffReplaced ? ' (replaced the one of ' + r.handoffReplaced + ')' : ''}`);
  if (r.done.length) parts.push('closed #' + r.done.join(' #'));
  if (r.handedIn) parts.push(r.handedIn.map(x => `handed in #${x.id} to ${x.to}, who closes it`).join(', '));
  if (r.doneAlready && r.doneAlready.length) parts.push('already closed #' + r.doneAlready.join(' #'));
  if (r.released) parts.push('released ' + r.released + ' task claim' + (r.released > 1 ? 's' : ''));
  if (r.claimsKept) parts.push(r.claimsKept);
  if (r.private) parts.push('PRIVATE (journal.life.jsonl, local only, never synced)');
  if (r.tasks.length) parts.push('new task #' + r.tasks.join(' #'));
  if (r.verdicts) parts.push(r.verdicts.map(v => `${v.verdict} ${v.task != null ? '#' + v.task : 'ref=' + v.ref}${v.branch ? ' branch=' + v.branch : ''}${v.of ? ' of ' + v.of : ''}`).join(', '));
  if (r.note) parts.push('note');
  if (r.reflect) parts.push(`reflection (${r.reflect.level}${r.reflect.source === 'text' ? ', read from the text' : ''})`);
  console.log(`Reported to ${r.project}: ` + (parts.length ? parts.join(', ') : 'nothing recognized — use DECIDE:/FACT:/COMM:/NEXT:/DONE:/HANDOFF:/VERDICT: prefixes (hub report with no input shows the template)'));
  if (r.reflect && r.reflect.problems) console.error('  reflection filed, off the rules: ' + r.reflect.problems.join('; ') + ' (the lists: prompts/meta/fragments/reflect.md)');
  if (r.doneMissed && r.doneMissed.length) {
    const amb = new Map((r.doneAmbiguous || []).map(x => [x.id, x.tasks]));
    console.error('  warning: NOT closed: ' + r.doneMissed.map(id => '#' + id + (amb.has(id) ? ' (several end in it: ' + amb.get(id).join(', ') + ')' : ' (no such task)')).join(', ') +
      ' — check the id with `hub task list`. ' + r.doneForm);
  }
  if (r.doneGround) console.error('  warning: ' + r.doneGround);
  if (r.doneNotYoursNote) console.error('  warning: ' + r.doneNotYoursNote);
  if (r.openBlocksNote) console.error('  ' + r.openBlocksNote);
  if (r.taskNamesExistingNote) console.error('  warning: ' + r.taskNamesExistingNote);
  if (r.doneDefectNote) console.error('  warning: ' + r.doneDefectNote);
  if (r.delivered) console.log(`  delivered to the queue of ${r.delivered.map(x => x.to).join(', ')}${r.routedBlocked ? ' (blocked, no addressee: the head: of your role card)' : ''}`);
  if (r.undeliveredNote) console.error('  warning: ' + r.undeliveredNote);
  const onlyNote = r.note && !r.reflect && !r.decisions && !r.facts && !r.hypos && !r.comms && !r.next && !r.handoff && !r.done.length && !r.tasks.length;
  if (onlyNote) console.error('  hint: a note-only report is usually coordination — "I\'m on it" is a `hub claim`, not a report (see HUBD.md).');
  done(0);
});

command('decide', () => {
  const what = args[1] && !args[1].startsWith('-') ? args[1] : null;
  if (!what) die('Usage: hub decide "<decision>" --why "<why>" -p <proj>');
  const why = getFlag('--why');
  const pf = getFlag('-p'); const proj = (typeof pf === 'string') ? pf : 'general';
  const r = runReport({ project: proj, by: authorOrDie('--by'), text: `DECIDE: ${what}${typeof why === 'string' ? ' | ' + why : ''}` });
  console.log(`Decided on ${r.project}: +${r.decisions} → ## Decisions`);
  done(0);
});

command('next', () => {
  const what = args[1] && !args[1].startsWith('-') ? args[1] : null;
  if (!what) die('Usage: hub next "<the one next action>" -p <proj>');
  const pf = getFlag('-p'); const proj = (typeof pf === 'string') ? pf : 'general';
  let r;
  try { r = runReport({ project: proj, by: authorOrDie('--by'), text: `NEXT: ${what}`, force: args.includes('--force') }); }
  catch (e) { die(e.message); }
  console.log(`Next step set on ${r.project}`);
  if (r.nextReplaced) console.error(`  replaced — was${r.nextReplaced.by ? ' (' + r.nextReplaced.by + (r.nextReplaced.at ? ', ' + r.nextReplaced.at : '') + ')' : ''}: ${r.nextReplaced.text}`);
  done(0);
});
