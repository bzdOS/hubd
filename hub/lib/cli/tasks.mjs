// cli/tasks.mjs — task commands: tasks, attempts, holds, goals, prep and what to do next.
import { runTaskAdd, runTaskList, runTaskGet, runTaskPrep, runTaskReview, runAttemptAdd, runPrep, runTaskLinked } from '../core/tasks-commands.mjs';
import { TASK_CATS } from '../core/tasks-fields.mjs';
import { runTaskUpdate, runTaskRetag, runTaskHold, runTaskRelease, runTaskPauseText } from '../core/tasks-update.mjs';
import { runTaskStage } from '../core/tasks-stage.mjs';
import { renderPrep } from '../prep.mjs';
import { ATTEMPT_OUTCOMES } from '../core/tasks-store.mjs';
import { runGoal, runHoldsRunAll, runHolds, runHoldsRun, runHoldSet } from '../core/rules-commands.mjs';
import { runSweep, SWEEP_MIN_S } from '../sweep.mjs';
import { runAgenda, runNext, runTrajectory } from '../core/views-plan.mjs';
import { runTaskAnswer, runTaskAsk } from '../ask.mjs';
import { renderHolds } from '../holds.mjs';
import { runDuty } from '../duty.mjs';
import { command } from './registry.mjs';
import { args, getFlag, done, positionals, die, getFlags, authorOrDie, knownFlags, declareFlags } from './args.mjs';

/* What stands on a person's answer, said before anything else: nobody but a person moves it. */
const askLines = (r) => (r.asking || []).map(x => `  WAITS FOR A PERSON: #${x.id} ${x.question}  (${x.by}, ${String(x.since).slice(0, 10)}; hub task answer ${x.id} "...")`);

/* Where a ready task stands. "Ready" alone read as "somebody is at it" about a task with sixty before it. */
const placeOf = (t) => t.state === 'doing' ? `being done by ${t.by}`
  : t.state === 'queued' ? (t.ahead ? `${t.ahead} before it at ${t.role}` : `next at ${t.role}`) : t.state || '';
const IN_QUEUE = 3;   // of each role's queue; the rest is a number
function printReady(rows) {
  const line = (t, note) => console.log(`  #${t.id} [${t.project}] ${t.importance === 'high' ? '! ' : ''}${(t.text || '').slice(0, 70)}${note ? `  (${note})` : ''}`);
  const of = (state) => rows.filter(t => t.state === state);
  console.log(`\nREADY NOW (${rows.length}):${rows.length ? ` ${of('doing').length} being done, ${of('free').length} free, ${of('queued').length} in queues` : ''}`);
  for (const t of of('doing')) line(t, placeOf(t));
  for (const t of of('free')) line(t, 'free');
  for (const role of new Set(of('queued').map(t => t.role))) {
    const queue = of('queued').filter(t => t.role === role);
    for (const t of queue.slice(0, IN_QUEUE)) line(t, placeOf(t));
    if (queue.length > IN_QUEUE) console.log(`    ${queue.length - IN_QUEUE} more behind them at ${role}`);
  }
}

command(['plan', 'trajectory'], () => {
  const proj = args[1] && !args[1].startsWith('-') ? args[1] : (getFlag('-p') || null);
  const r = runTrajectory({ project: proj });
  console.log(`── TRAJECTORY${proj ? ' · ' + proj : ''} · ${r.generated} ──  open ${r.counts.open} · held ${r.counts.held ?? 0} · external review ${r.counts.awaitingReview ?? 0} · owner ${r.counts.ownerOnly ?? 0} · ready ${r.counts.ready} · blocked ${r.counts.blocked} · depth ${r.counts.depth}${r.counts.cyclic ? ' · ⚠cyclic ' + r.counts.cyclic : ''}`);
  for (const l of askLines(r)) console.log(l);
  for (const p of r.paused || []) console.log('  PAUSED (not ready): ' + p.text);
  if (r.ownerOnly && r.ownerOnly.length) console.log('  OWNER ONLY (not agent work): ' + r.ownerOnly.map(x => '#' + x.id).slice(0, 12).join(', '));
  if (r.awaitingReview && r.awaitingReview.length) console.log('  AWAITING EXTERNAL REVIEW (not ready; hub task get <id> says who rules): ' + r.awaitingReview.map(x => '#' + x.id).slice(0, 12).join(', '));
  if (r.offHeld) console.log('  ON A ROLE SWITCHED OFF (nobody holds, not ready): ' + r.offHeld.map(x => '#' + x.id).slice(0, 12).join(', '));
  printReady(r.ready);
  if (r.goal) console.log(r.goal.done ? `\nGOAL #${r.goal.id}: done` : `\nGOAL #${r.goal.id}: ${r.goal.open} open on the way` +
    (r.goal.ready.length ? `; ready now: ${r.goal.ready.map(id => '#' + id).join(' ')}` : '; nothing of it is ready') +
    (r.goal.asking ? `; waits for a person: ${r.goal.asking.map(id => '#' + id).join(' ')}` : '') +
    (r.goal.off ? `; on a role switched off: ${r.goal.off.map(id => '#' + id).join(' ')}` : '') +
    (r.goal.path.length > 1 ? `\n  path: ${r.goal.path.map(id => '#' + id).join(' → ')}` : ''));
  if (r.criticalPath.length) console.log(`\nCRITICAL PATH (${r.criticalPath.length}): ` + r.criticalPath.map(id => '#' + id).join(' → '));
  if (r.layers.length > 1) { console.log('\nUNLOCK ORDER (topo layers):'); r.layers.forEach((l, i) => console.log(`  L${i}: ${l.map(id => '#' + id).join(' ')}`)); }
  if (r.blocked.length) { console.log(`\nBLOCKED (${r.blocked.length}):`); for (const b of r.blocked) console.log(`  #${b.id} ← waiting on ${b.waitingOn.map(id => '#' + id).join(',')} — ${(b.text || '').slice(0, 50)}`); }
  for (const loop of r.loops || []) console.log(`\n⚠ LOOP (cut one of these dependencies): ${[...loop, loop[0]].map(id => '#' + id).join(' → ')}`);
  done(0);
});

command('task', () => {
  const sub = args[1];
  if (sub === 'add') {
    // A flag in the text slot is a misplaced argument, not a task: `hub task add -p x --by y`
    // once filed a task whose text was "-p", and that task is in the append-only log forever.
    let pos;
    try { pos = positionals(2, { values: ['-p', '-i', '-d', '--needs', '--resource', '--cat', '--tag', '--assignee', '--accept', '--by'] }); }
    catch (e) { die(e.message + '\nUsage: hub task add "<text>" -p <proj> [-i high|med] [-d <date>|+Nd] [--needs <ids>] [--resource <slug>] [--cat <cat>] [--tag <t>] [--assignee <who>] [--accept "<command>"] --by <who>'); }
    const text = pos[0];
    if (!text || text.startsWith('-')) die('Text required: hub task add "<text>" -p <proj>');
    if (pos.length > 1) die(`unexpected extra argument ${JSON.stringify(pos[1].slice(0, 40))} — quote the whole text as one argument`);
    const proj = getFlag('-p');
    if (!proj || typeof proj !== 'string') die('Project required: -p <proj>');
    const imp = getFlag('-i');
    const dl = getFlag('-d');
    const needsRaw = getFlag('--needs');
    // a dep may be a bare number (legacy id) or a node-scoped string like "pine-3"
    // (task #194) — normalize pure-numeric strings to numbers (matches historical
    // depends_on shape) and pass anything else through unchanged, instead of
    // dropping it.
    const depends_on = needsRaw ? String(needsRaw).split(',').map(s => s.trim()).filter(Boolean).map(s => { const n = parseInt(s, 10); return String(n) === s ? n : s; }) : [];
    const resources = getFlags('--resource');   // structured link task → resource(s)
    const cat = getFlag('--cat');
    const tags = getFlags('--tag');
    const assignee = getFlag('--assignee');
    const accept = getFlag('--accept');
    let t; try { t = runTaskAdd({ project: proj, text, importance: imp || 'normal', deadline: dl || null, cat: cat || null, tags, assignee: assignee || null, by: authorOrDie('--by'), depends_on, resources,
      ...(typeof accept === 'string' ? { accept } : {}) }); } catch (e) { die(e.message); }
    const moved = cat && !t.task.cat;   // off-enum cat landed in tags — say so, don't swallow it
    console.log(`Task #${t.task.id} added: ${t.task.text}` + (resources.length ? `  [${resources.map(r => '⛬' + r).join(' ')}]` : '')
      + ((t.task.tags || []).length ? `  #${t.task.tags.join(' #')}` : '')
      + (moved ? `  (cat "${cat}" is not one of ${TASK_CATS.join('/')} — kept as a tag)` : ''));
    for (const w of t.warnings || []) console.log('  warning: ' + w);
  } else if (sub === 'done') {
    // bare number or node-scoped string (task #194) — runTaskUpdate compares by String();
    // read past flags in any order, so `hub task done --by x 42` closes 42, not "--by".
    let pos; try { pos = positionals(2, { values: ['--by', '--why'], booleans: ['--force'] }); } catch (e) { die(e.message + '\nUsage: hub task done <id> --why "<what was checked, what it showed>" [--force] --by <you>'); }
    const id = pos[0];
    if (!id) die('Id required: hub task done <id> --why "<what was checked, what it showed>"');
    const why = getFlag('--why');
    let r; try { r = runTaskUpdate({ id, status: 'done', why: typeof why === 'string' ? why : undefined, ...(args.includes('--force') ? { force: true } : {}), by: authorOrDie('--by') }); } catch (e) { die(e.message); }
    console.log(r.noop === 'already-done'
      ? `Task #${id} was already closed${r.closedAt ? ' ' + r.closedAt : ''} — nothing changed`
      : r.handedIn ? `Task #${id} handed in to ${r.handedIn}: they check it and close it`
      : `Task #${id} closed`);
    if (r.defectBypass) console.error(`  note: a defect closed without ${r.defectBypass.join(', ')}: journaled as a bypass, and hub audit lists it`);
    if (r.released) console.log(`  released ${r.released} claim${r.released > 1 ? 's' : ''} on it`);
    if (r.claimsKept) console.error('  warning: ' + r.claimsKept);
    if (r.resourceHint) console.error('  note: ' + r.resourceHint);
  } else if (sub === 'list') {
    const proj = getFlag('-p');
    const st = getFlag('--status');
    const data = runTaskList({ project: proj || undefined, status: (typeof st === 'string') ? st : 'open' });
    if (args.includes('--json')) { console.log(JSON.stringify(data)); done(0); }
    for (const t of data.tasks) {
      const dl = t.deadline ? ` ⏰${t.deadline}` : '';
      const ass = t.assignee ? ` @${t.assignee}${t.assigneeOff ? ` (${t.assigneeOff})` : ''}` : '';
      const mark = t.importance === 'high' ? '!' : t.importance === 'med' ? '~' : ' ';
      const res = (t.resources && t.resources.length) ? ' ' + t.resources.map(r => '⛬' + r).join(' ') : '';
      const hold = t.review && t.review.held ? ' ⏸external review' : '';   // held for external review: not ready work
      const paused = t.pausedBy ? ` ⏸paused${String(t.pausedBy) === String(t.id) ? '' : ' by #' + t.pausedBy}` : '';
      console.log(`${mark} #${t.id} [${t.project}]${dl}${ass}${res}${hold}${paused} ${t.text}`);
    }
    console.log(`(${data.count} tasks)`);
  } else if (sub === 'get') {
    let pos; try { pos = positionals(2, { booleans: ['--json'] }); } catch (e) { die(e.message + '\nUsage: hub task get <id> [--json]'); }
    const id = pos[0];
    if (!id) die('Id required: hub task get <id>');
    const r = runTaskGet({ id });
    const t = r.task;
    if (args.includes('--json')) {
      console.log(JSON.stringify(r)); done(0);   // the whole answer of hub_task_get
    }
    console.log(`#${t.id} [${t.project}] ${t.status}${t.importance ? ' · ' + t.importance : ''}${t.deadline ? ' · ⏰' + t.deadline : ''}${t.assignee ? ' · @' + t.assignee : ''}${t.assigneeOff ? ` (${t.assigneeOff})` : ''}`);
    console.log(t.text);
    if (r.paused) console.log(`paused by #${r.paused.root}: ${r.paused.why ? `${r.paused.why} (${r.paused.by}, ${r.paused.ts})` : 'tagged ' + r.paused.tag}`);
    if (t.waits) console.log(`asks a person: ${t.waits.what}  (${t.waits.by}, ${t.waits.ts})`);
    if (t.cat || (t.tags || []).length) console.log(`cat: ${t.cat || '—'}${(t.tags || []).length ? '   tags: #' + t.tags.join(' #') : ''}`);
    if ((t.resources || []).length) console.log('resources: ' + t.resources.map(x => '⛬' + x).join(' '));
    if (r.review) printReview(r.review);
    if (t.prep) for (const l of renderPrep(t.prep, r.prep && r.prep.state)) console.log(l);
    if (t.note) console.log('note: ' + t.note);
    console.log(`created ${t.created || '?'} by ${t.by || '?'}${t.done ? ' · closed ' + t.done : ''}`);
    if (t.done && t.why) console.log(`why closed: ${t.why}`);
    if (t.previousText) console.log(`text before the last replacement:\n${t.previousText}`);
    if (r.holding && r.holding.length) {
      console.log(`held by (${r.holding.length} open):`);
      for (const x of r.holding) console.log(`  #${x.id} ${x.assignee ? '@' + x.assignee : 'NOBODY'}${x.assigneeOff ? ` (${x.assigneeOff})` : ''} · last moved ${x.lastMoved || 'never'} · ${x.text}`);
    }
    for (const [label, rows] of [['blocked by', r.holding && r.holding.length ? r.blockedBy.filter(x => x.status !== 'open') : r.blockedBy], ['blocks', r.blocks]]) {
      if (rows.length) console.log(`${label}: ` + rows.map(x => `#${x.id} (${x.status})`).join(', '));
    }
    if (r.standing) printThread(r);
  } else if (sub === 'linked') {
    const LU = 'Usage: hub task linked <id> --by <you> [--json]';
    let pos; try { pos = positionals(2, { values: ['--by'], booleans: ['--json'] }); } catch (e) { die(e.message + '\n' + LU); }
    if (!pos[0]) die(LU);
    let r; try { r = runTaskLinked({ id: pos[0], by: authorOrDie('--by') }); } catch (e) { die(e.message); }
    if (args.includes('--json')) { console.log(JSON.stringify(r)); done(0); }
    console.log(`Task #${r.id} [${r.project}] links reviewed by ${r.links.by} ${r.links.ts}` + (r.was && r.was.by ? ` (was ${r.was.by} ${r.was.ts || ''})` : ''));
  } else if (sub === 'prep') {
    /* The prep of one task, as hub_task_prep writes it. --step, --file and --trap repeat, one value
     * each and taken whole: a step is a sentence, and splitting it at its commas (as the list flags
     * do) would make three steps of one. */
    const PU = 'Usage: hub task prep <id> --step "<action>" [--step …] --check "<command>" [--file <path>]… [--trap "<text>"]… [--by <role>] [--json]\n       hub task prep <id> --keep "<why no new prep>" [--by <role>]';
    let pos; try { pos = positionals(2, { values: ['--step', '--file', '--check', '--trap', '--keep', '--by'], booleans: ['--json'] }); } catch (e) { die(e.message + '\n' + PU); }
    if (!pos[0]) die(PU);
    const each = (name) => { const out = []; for (let i = 2; i < args.length; i++) if (args[i] === name && typeof args[i + 1] === 'string') { knownFlags.add(name); out.push(args[++i]); } return out; };
    const check = getFlag('--check'), keep = getFlag('--keep');
    let r;
    try { r = runTaskPrep({ id: pos[0], steps: each('--step'), files: each('--file'), traps: each('--trap'), check: typeof check === 'string' ? check : '', keep: typeof keep === 'string' ? keep : '', by: getFlag('--by') || process.env.HUBD_AGENT || null }); }
    catch (e) { die(e.message + '\n' + PU); }
    if (args.includes('--json')) { console.log(JSON.stringify(r)); done(0); }
    console.log(`${r.prep.kept ? 'kept' : 'prepared'} #${r.id} [${r.project}]` + (r.was !== 'none' ? ` (was ${r.was})` : ''));
    for (const l of renderPrep(r.prep)) console.log(l);
    if (r.hint) console.log(r.hint);
  } else if (sub === 'update') {
    // One task's fields, as hub_task_update sets them. Reassigning had no verb outside MCP, while
    // lint told the reader to run exactly this to move work off a role nobody runs.
    const UU = 'Usage: hub task update <id> [--assignee <role>] [-p <project>] [-i high|med|normal] [-d <date>|+Nd] [--text "<text>" [--replace]] [--resource <slug[,slug]>] [--tag <t[,t]>] [--status open|done --why "<ground>"] [--needs <ids>] [--accept "<command>"|""] --by <you>';
    let pos; try { pos = positionals(2, { values: ['--assignee', '-p', '--project', '-i', '-d', '--text', '--status', '--why', '--needs', '--accept', '--resource', '--tag', '--by'], booleans: ['--replace', '--force'] }); } catch (e) { die(e.message + '\n' + UU); }
    const id = pos[0];
    if (!id) die(UU);
    const str = (f) => { const v = getFlag(f); return typeof v === 'string' ? v : undefined; };
    const needs = str('--needs');
    const patch = { assignee: str('--assignee'), project: str('-p') ?? str('--project'), importance: str('-i'), deadline: str('-d'), text: str('--text'), status: str('--status'),
      depends_on: needs != null ? needs.split(',').map(s => s.trim()).filter(Boolean).map(s => { const n = parseInt(s, 10); return String(n) === s ? n : s; }) : undefined,
      accept: str('--accept'),
      // the whole set of resources the task touches, replaced: a text or resource change is read again for external review
      resources: args.includes('--resource') ? getFlags('--resource') : undefined,
      tags: args.includes('--tag') ? getFlags('--tag') : undefined };
    if (Object.values(patch).every(v => v == null)) die('nothing to change\n' + UU);
    let r; try { r = runTaskUpdate({ id, ...patch, ...(args.includes('--replace') ? { replace: true } : {}), ...(args.includes('--force') ? { force: true } : {}), why: str('--why'), by: authorOrDie('--by') }); } catch (e) { die(e.message); }
    const t = r.task || {};
    console.log(`Task #${id} updated` + (patch.assignee != null ? ` → @${t.assignee || patch.assignee}` : ''));
    for (const w of r.warnings || []) console.log('  warning: ' + w);
  } else if (sub === 'review') {
    const RU = 'Usage: hub task review <id> agree|object "<what the analysis of your own code showed>" [--worker <a worker of your project>] [--project <slug>, an owner role only] --by <the head of your project>';
    let pos; try { pos = positionals(2, { values: ['--worker', '--project', '-p', '--by'], booleans: ['--json'] }); } catch (e) { die(e.message + '\n' + RU); }
    const [id, verdict, ...rest] = pos;
    if (!id || !verdict) die(RU);
    if (rest.length > 1) die(`unexpected extra argument ${JSON.stringify(rest[1].slice(0, 40))} — quote the whole text as one argument\n${RU}`);
    const wk = getFlag('--worker'), pj = getFlag('--project') || getFlag('-p');
    let r; try { r = runTaskReview({ id, verdict, text: rest[0], worker: typeof wk === 'string' ? wk : undefined, project: typeof pj === 'string' ? pj : undefined, by: authorOrDie('--by') }); } catch (e) { die(e.message); }
    if (args.includes('--json')) { console.log(JSON.stringify(r)); done(0); }
    console.log(`Task #${r.id}: ${r.project} ${r.verdict}${r.worker ? ` (analysis by ${r.worker})` : ''}` + (r.held ? ` — still held, waiting for ${r.waiting.join(', ')}` : ' — released: every project it touches has agreed'));
    if (r.note) console.log('  note: ' + r.note);
    if (r.verdict === 'object') console.log('  the hold stays; the author sees the objection in hub task get, and amends the task, or the head rules agree after talking it through');
  } else if (sub === 'stage') {
    const SU = 'Usage: hub task stage <id>|--branch <name> [--at review|ci|work|merged] [--state queued|running|red|returned] [--sha <commit>] [--waits "<what the owner must decide>"|--answered] --by <you>\n  <id> --branch <name> binds the branch to the task; later steps may name the branch alone';
    let pos; try { pos = positionals(2, { values: ['--branch', '--at', '--state', '--sha', '--waits', '--by'], booleans: ['--answered', '--json'] }); } catch (e) { die(e.message + '\n' + SU); }
    if (pos.length > 1) die(SU);
    const str = (f) => { const v = getFlag(f); return typeof v === 'string' ? v : undefined; };
    let r; try { r = runTaskStage({ id: pos[0], branch: str('--branch'), at: str('--at'), state: str('--state'), sha: str('--sha'), waits: str('--waits'), answered: args.includes('--answered'), by: authorOrDie('--by') }); } catch (e) { die(e.message + '\n' + SU); }
    if (args.includes('--json')) { console.log(JSON.stringify(r)); done(0); }
    if (r.note) console.log(r.note);
    for (const t of r.tasks) console.log(`Task #${t.id}: ${t.ignored ? 'not moved, ' + t.ignored : stageLine(t)}`);
  } else if (sub === 'ask' || sub === 'answer') {
    const AU = `Usage: hub task ${sub} <id> "<${sub === 'ask' ? 'the question, one line' : 'what was decided, one line'}>" --by <you>`;
    let pos; try { pos = positionals(2, { values: ['--by'], booleans: ['--json'] }); } catch (e) { die(e.message + '\n' + AU); }
    if (pos.length !== 2) die(AU);
    const by = authorOrDie('--by');
    let r; try { r = sub === 'ask' ? runTaskAsk({ id: pos[0], question: pos[1], by }) : runTaskAnswer({ id: pos[0], text: pos[1], by }); } catch (e) { die(e.message + '\n' + AU); }
    if (args.includes('--json')) { console.log(JSON.stringify(r)); done(0); }
    console.log(sub === 'ask' ? `Task #${r.id} waits for a person${r.note ? ` (${r.note})` : ''}: ${r.question}` : `Task #${r.id} is answered and ready again`);
    for (const x of r.said || []) console.log(x.error ? `  not sent to ${x.role}: ${x.error}` : `  sent to ${x.role}`);
  } else if (sub === 'hold' || sub === 'release') {
    const HU = sub === 'hold' ? 'Usage: hub task hold <id> --why "<whose word, and when>" --by <you>' : 'Usage: hub task release <id> --by <you>';
    let pos; try { pos = positionals(2, { values: sub === 'hold' ? ['--why', '--by'] : ['--by'], booleans: ['--json'] }); } catch (e) { die(e.message + '\n' + HU); }
    if (pos.length !== 1) die(HU);
    const why = getFlag('--why');
    let r; try { r = (sub === 'hold' ? runTaskHold : runTaskRelease)({ id: pos[0], why: typeof why === 'string' ? why : undefined, by: authorOrDie('--by') }); } catch (e) { die(e.message + '\n' + HU); }
    if (args.includes('--json')) { console.log(JSON.stringify(r)); done(0); }
    if (sub === 'release') console.log(`Task #${r.id} released: ${r.released} task(s) no longer stand` + (r.note ? '\n  ' + r.note : ''));
    else {
      console.log(`Task #${r.id} paused: ${r.stands} task(s) stand with it, itself included`);
      for (const f of r.free || []) console.log(`  #${f.id} stays free: ${f.neededBy.map(x => '#' + x).join(' ')} also needs it`);
    }
  } else if (sub === 'pause-text') {
    const PU = 'Usage: hub task pause-text [-p <proj>] [--apply --by <you> [--unheld]] [--json]';
    try { positionals(2, { values: ['-p', '--by'], booleans: ['--apply', '--unheld', '--json'] }); } catch (e) { die(e.message + '\n' + PU); }
    const proj = getFlag('-p'), apply = args.includes('--apply');
    let r; try { r = runTaskPauseText({ project: typeof proj === 'string' ? proj : undefined, apply, unheld: args.includes('--unheld'), by: apply ? authorOrDie('--by') : undefined }); } catch (e) { die(e.message + '\n' + PU); }
    if (args.includes('--json')) { console.log(JSON.stringify(r)); done(0); }
    for (const x of r.tasks) console.log(`  #${x.id} [${x.project}]${x.paused ? '' : ' (not paused)'} ${x.phrases.map(p => JSON.stringify(p)).join(' ')}`);
    if (apply) {
      console.log(`Changed ${r.changed.length} of ${r.count}; the old texts are kept as previousText`);
      for (const x of r.left) console.log(`  left #${x.id}: ${x.why}`);
    } else console.log(`${r.count} open task(s) pause themselves in words. --apply --by <you> takes those sentences out of the paused ones.`);
  } else if (sub === 'retag') {
    const apply = args.includes('--apply');
    const r = runTaskRetag({ apply, by: apply ? authorOrDie('--by') : undefined });
    if (!r.count) { console.log(`Categories are clean: every cat is one of ${TASK_CATS.join('/')}`); done(0); }
    for (const x of r.tasks) console.log(`  #${x.id} [${x.project}] cat "${x.cat}" → tag #${x.tag}`);
    console.log(apply
      ? `Moved ${r.moved}/${r.count} off-enum categories into tags${r.failed.length ? ' (failed: #' + r.failed.join(' #') + ')' : ''}`
      : `${r.count} task(s) carry an off-enum cat. Re-run with --apply --by <you> to move them into tags (append-only, nothing is rewritten).`);
  } else {
    die('task subcommands: add, get, update, done, list, hold, release, pause-text, review, stage, linked, prep, retag');
  }
  done(0);
});

/* The stage of a task in words, with what it waits for. */
function stageLine(t) {
  const s = t.stage;
  const at = !s ? 'in work' : s.at === 'review' ? 'awaiting review' : s.at === 'ci' ? `awaiting build and tests (${s.state})`
    : s.at === 'merged' ? 'merged, awaiting release' : s.state === 'red' ? 'in work, build red' : 'in work, returned';
  return at + (s ? ` since ${s.since}` : '') + (t.branch ? `, branch ${t.branch}` : '') +
    (t.waits ? ` — waits for the owner since ${t.waits.ts}: ${t.waits.what} (asked by ${t.waits.by})` : '');
}

/* A task's external review as `hub task get` prints it: who ruled, who still must, and with what command. */
function printReview(rv) {
  console.log(rv.exempt ? 'external review: ' + rv.note
    : rv.held ? `external review: HELD — not startable or closable until every project below has agreed (since ${rv.since || '?'})`
    : 'external review: released — every project it touches has agreed');
  for (const p of rv.projects) {
    const touch = (p.touches || []).length ? `  touches ${p.touches.join('; ')}` : '';
    const who = p.status === 'pending' ? `waiting for ${p.heads.length ? 'head ' + p.heads.join(' or ') : 'a head (none live)'}`
      : `${p.by}${p.worker ? ' on the analysis of ' + p.worker : p.workerless ? ' (no live worker there)' : ''}${p.owner ? ' (owner role)' : ''}, ${p.at}`;
    console.log(`  ${p.project}: ${p.status.toUpperCase()} — ${who}${touch}`);
    if (p.text) console.log('    ' + p.text.replace(/\n/g, '\n    '));
    if (p.command) console.log('    -> ' + p.command);
  }
  for (const v of rv.stale || []) console.log(`  earlier ruling, no longer counts (${v.note}): ${v.project} ${v.verdict} by ${v.by}, ${v.at}: ${v.text}`);
}

/* A task's thread as `hub task get` prints it: where it stands, then every attempt in order. */
function printThread(r) {
  const s = r.standing;
  const one = (v) => String(v || '').replace(/\s+/g, ' ').trim();
  const lens = (x) => x.lens ? ` [${x.lens}]` : '';  // a commit-only attempt has none
  console.log(`\nthread: ${s.attempts} attempt${s.attempts === 1 ? '' : 's'}, ${s.authors} ${s.authors === 1 ? 'person' : 'people'}  (${r.attemptsNote})`);
  for (const c of s.claims) console.log(`  ${c.outcome} ${c.id}${lens(c)} ${c.status}` + (c.missing ? ` — needs ${c.missing.join(', ')}` : '') + (c.reviewers.length ? ` — reviewed by ${c.reviewers.join(', ')}` : ''));
  for (const l of s.leads) console.log(`  lead ${l.id}${lens(l)} next: ${one(l.next)}`);
  for (const d of s.dead) console.log(`  dead ${d.id}${lens(d)} ${one(d.why)}`);
  for (const c of s.covered) console.log(`  covered ${c.id}: ${one(c.covered)}`);
  for (const a of r.attempts) {
    const head = a.outcome === 'review' ? `review of ${a.of}: ${a.check} ${a.verdict}` : a.outcome + lens(a);
    console.log(`\n#${a.id} ${head} — ${a.by}, ${a.ts}` + ((a.builds_on || []).length ? `  (builds on ${a.builds_on.join(', ')})` : ''));
    for (const k of ['tried', 'result', 'why', 'next', 'covered', 'commitment']) if (a[k]) console.log(`  ${k}: ${String(a[k]).replace(/\n/g, '\n    ')}`);
    for (const x of a.artifacts || []) console.log(`  artifact: ${x}`);
  }
}

/* `hub attempt <task> -o <outcome> --lens "<approach>" ... --by <you>` — what was tried on a task and
 * what came of it, so the next agent on it starts from there (hub_attempt; docs/commons.md). */
command('attempt', () => {
  const AU = `Usage: hub attempt <task> -o ${ATTEMPT_OUTCOMES.join('|')} --lens "<approach>" [--tried "..."] [--result "..."] ` +
    `[--why "..."] [--next "..."] [--covered "..."] [--builds-on <ids>] [--artifact <url>] [--commitment <sha256>] ` +
    `[--of <attempt> --check reproduce|novelty|criterion --verdict pass|fail] --by <you>`;
  const V = ['-o', '--lens', '--tried', '--result', '--why', '--next', '--covered', '--builds-on', '--artifact',
    '--commitment', '--of', '--check', '--verdict', '--by'];
  let pos; try { pos = positionals(1, { values: V, booleans: ['--json'] }); } catch (e) { die(e.message + '\n' + AU); }
  if (!pos[0]) die(AU);
  if (pos.length > 1) die(`unexpected extra argument ${JSON.stringify(pos[1].slice(0, 40))} — quote each text as one argument.\n${AU}`);
  const str = (f) => { const v = getFlag(f); return typeof v === 'string' ? v : undefined; };
  let r;
  try {
    r = runAttemptAdd({ task: pos[0], outcome: str('-o'), lens: str('--lens'), tried: str('--tried'), result: str('--result'),
      why: str('--why'), next: str('--next'), covered: str('--covered'), builds_on: getFlags('--builds-on'), artifacts: getFlags('--artifact'),
      commitment: str('--commitment'), of: str('--of'), check: str('--check'), verdict: str('--verdict'), by: authorOrDie('--by') });
  } catch (e) { die(e.message); }
  if (args.includes('--json')) { console.log(JSON.stringify(r)); done(0); }
  console.log(`Attempt #${r.id} on #${r.task}: ${r.outcome}` + (r.claim ? ` — ${r.claim.id} ${r.claim.status}${r.claim.missing ? ', needs ' + r.claim.missing.join(', ') : ''}` : ''));
  done(0);
});

/* `hub goal <project> [<task-id> | --clear] --by <head>` — the one task the project works toward.
 * With no id it says what the goal is and which of its parts can start now (lib/core.mjs, runGoal). */
command('goal', () => {
  const usage = 'Usage: hub goal <project> [<task-id> | --clear] [--reason "<why>"] --by <head>   |   hub goal <project> [--json]';
  let pos; try { pos = positionals(1, { values: ['--by', '--reason', '-p', '--project'], booleans: ['--clear', '--json'] }); } catch (e) { die(e.message + '\n' + usage); }
  const project = pos[0] || getFlag('-p');
  if (!project || project === true) die(usage);
  const id = pos[1];
  let r;
  try {
    r = id == null && !args.includes('--clear') ? runGoal({ project })
      : runGoal({ project, task: id, clear: args.includes('--clear'), by: authorOrDie('--by'), reason: getFlag('--reason') || undefined });
  } catch (e) { die(e.message); }
  if (args.includes('--json')) { console.log(JSON.stringify(r)); done(0); }
  if (r.ok) { console.log(r.goal ? `goal of ${r.project}: #${r.goal} — hub now hands out its parts first` : `goal of ${r.project} cleared`); done(0); }
  if (!r.goal) { console.log(`${r.project} has no goal: hub goal ${r.project} <task-id> --by <head>`); done(0); }
  console.log(`goal of ${r.project}: #${r.goal}${r.status ? ' (' + r.status + ')' : ''} ${r.text ? String(r.text).slice(0, 100) : ''}`);
  console.log(`  ${r.open} open on the way; ready now: ${r.ready.length ? r.ready.map(x => '#' + x).join(' ') : 'none'}` +
    (r.off ? `; on a role switched off: ${r.off.map(x => '#' + x).join(' ')}` : ''));
  done(0);
});

/* `hub sweep [--force] [--dry] [--json]` — run the acceptance command of each open task that has one
 * and whose assignee works on this node; exit 0 closes the task (lib/sweep.mjs). At most once per
 * 10 minutes per node unless --force; the timer is cron or a reactions.json rule. */
command('sweep', () => {
  const usage = 'Usage: hub sweep [--force] [--dry] [--json]';
  try { positionals(0, { values: [], booleans: ['--force', '--dry', '--json'] }); } catch (e) { die(e.message + '\n' + usage); }
  const r = runSweep({ force: args.includes('--force'), dry: args.includes('--dry') });
  if (args.includes('--json')) { console.log(JSON.stringify(r)); done(0); }
  if (r.tooSoon) { console.log(`swept at ${r.last}; next not before ${r.next} (once per ${SWEEP_MIN_S / 60} min; --force to run now)`); done(0); }
  for (const x of r.closed) console.log(`closed #${x.id}: ${x.why}`);
  for (const x of r.failed) console.log(`open   #${x.id}: ${x.why}`);
  for (const x of r.skipped) console.log(`skip   #${x.id}: ${x.why}`);
  console.log(`sweep on ${r.node}: ${r.ran} ran, ${r.closed.length} closed, ${r.failed.length} still open, ${r.skipped.length} skipped`);
  done(0);
});

command(['now', 'whatnext'], () => {
  const NU = 'Usage: hub now [project] [--assignee <who>]   |   hub now [project] --for <role> [--only-tags a,b] [--skip-tags a,b] [--json]';
  const proj = args[1] && !args[1].startsWith('-') ? args[1] : (getFlag('-p') || null);
  const role = getFlag('--for'), assignee = getFlag('--assignee');
  const onlyTags = getFlags('--only-tags'), skipTags = getFlags('--skip-tags');
  if (role === true || assignee === true) die(NU);
  if (!role && (onlyTags.length || skipTags.length)) die('--only-tags and --skip-tags filter what a role is handed: pass --for <role>\n' + NU);
  if (role && assignee) die('--for <role> already takes the role\'s own tasks first; pass one of --for and --assignee\n' + NU);
  let r;
  try { r = runNext({ project: proj || undefined, assignee: assignee || undefined, ...(role ? { for: role, onlyTags, skipTags } : {}) }); }
  catch (e) { die(e.message); }
  if (args.includes('--json')) { console.log(JSON.stringify(r, null, 2)); done(0); }
  const paused = () => { for (const l of askLines(r)) console.log(l.trim()); for (const p of r.paused || []) console.log('paused: ' + p.text); };
  if (!r.task) { console.log('nothing to do: ' + r.why); if (!r.why.includes(' paused by #')) paused(); done(0); }
  const t = r.task;
  console.log(`#${t.id} [${t.project}]${t.deadline ? ' \u23f0' + t.deadline : ''}${t.assignee ? ' @' + t.assignee : ''}`);
  console.log(t.text);
  if (t.prep) { console.log(''); for (const l of renderPrep(t.prep, r.prepared === false ? 'not fresh' : 'fresh')) console.log(l); }
  console.log(`\nwhy: ${r.why}`);
  if (role) {
    const k = r.skipped, passed = [[k.assigned, 'assigned to others'], [k.claimed, 'claimed by others'], [k.tags, 'off the tags'], [k.owner, "the owner's"], [k.stood, 'it reported blocked, no news since']]
      .filter(([n]) => n).map(([n, w]) => `${n} ${w}`);
    console.log(`(${r.eligible} of ${r.ready} ready for ${role}, ${r.blockedCount} blocked` + (passed.length ? `; passed over: ${passed.join(', ')}` : '') +
      (r.runnerUp ? `; next after it: #${r.runnerUp.id}` : '') + ')');
  } else console.log(`(${r.eligible} ready, ${r.blockedCount} blocked` + (r.runnerUp ? `; next after it: #${r.runnerUp.id}` : '') + ')');
  paused();
  done(0);
});

/* hub holds <project> — what must be true for the project's goal, each line with the way it is
 * checked (lib/holds.mjs). add/set write one hold, drop takes one off the list, run runs the
 * machine checks whose folder is on this node. */
command('holds', () => {
  const HU = 'Usage: hub holds <project> [--json]\n' +
    '       hub holds add <project> --text "<what must be true>" [--said "<the words that decide it>"] (--check "<command>" --dir <abs path> | --human "<who looks, when>" | --unchecked "<why nobody does>") --by <head>\n' +
    '       hub holds set <project> <n> [--text …] [--said …] [--check … --dir … | --human … | --unchecked …] --by <head>\n' +
    '       hub holds drop <project> <n> --why "<reason>" --by <head>\n' +
    '       hub holds run <project> [<n>] | --all [--timeout <s>] [--dry] [--by <role>] [--json]';
  const verbs = ['add', 'set', 'drop', 'run'];
  const verb = verbs.includes(args[1]) ? args[1] : null;
  let pos; try { pos = positionals(verb ? 2 : 1, { values: ['--text', '--said', '--check', '--dir', '--human', '--unchecked', '--why', '--timeout', '--by', '-p', '--project'], booleans: ['--json', '--dry', '--all'] }); } catch (e) { die(e.message + '\n' + HU); }
  if (verb === 'run' && args.includes('--all')) {
    let all; try { all = runHoldsRunAll({ timeout: getFlag('--timeout'), dry: args.includes('--dry'), by: getFlag('--by') || process.env.HUBD_AGENT || null }); } catch (e) { die(e.message); }
    if (args.includes('--json')) console.log(JSON.stringify(all));
    else for (const r of all.projects) console.log(`${r.project}: ${r.results.length} check(s) run, ${r.results.filter(x => !x.ok).length} failed, ${r.flipped.length} changed, ${r.skipped.length} skipped (another node, or not measurable now)`);
    done(0);
  }
  const project = pos[0] || getFlag('-p');
  if (!project || project === true) die(HU);
  const str = (f) => { const v = getFlag(f); return typeof v === 'string' ? v : undefined; };
  const json = args.includes('--json');
  let r;
  try {
    if (!verb) {
      r = runHolds({ project });
      if (json) { console.log(JSON.stringify(r, null, 2)); done(0); }
      const c = r.counts;
      console.log(`goal of ${r.project}: #${r.goal} — ${r.total} hold(s): ${c.green} ok, ${c.red} red, ${c.unrun} not run, ${c.human} by a human, ${c.unchecked} unchecked, ${c.reading} reading(s)`);
      for (const l of renderHolds(r.rows)) console.log(l);
      if (!r.total) console.log('  nothing says what must be true for this goal yet: hub holds add ' + r.project + ' --text "…" …');
      else console.log(r.how);
      done(0);
    }
    if (verb === 'run') {
      r = runHoldsRun({ project, n: pos[1], timeout: str('--timeout'), dry: args.includes('--dry'), by: getFlag('--by') || process.env.HUBD_AGENT || null });
      if (json) { console.log(JSON.stringify(r)); done(r.results.some(x => !x.ok) ? 1 : 0); }
      for (const x of r.results) console.log(`  ${x.n}. ${x.ok ? 'ok' : x.timedOut ? 'FAILED (timed out)' : 'FAILED'}` + (r.flipped.some(f => f.n === x.n) ? '  (changed, written)' : ''));
      for (const x of r.skipped) console.log(`  ${x.n}. skipped: ${x.why}`);
      console.log(`${r.project}: ${r.results.length} check(s) run, ${r.results.filter(x => !x.ok).length} failed, ${r.skipped.length} skipped (another node, or not measurable now)`);
      done(r.results.some(x => !x.ok) ? 1 : 0);
    }
    const by = authorOrDie('--by');
    if (verb === 'drop') {
      if (pos[1] == null) die(HU);
      r = runHoldSet({ project, n: pos[1], drop: str('--why') || true, by });
    } else {
      if (verb === 'set' && pos[1] == null) die(HU);
      r = runHoldSet({ project, ...(verb === 'set' ? { n: pos[1] } : {}), text: str('--text'), said: str('--said'), check: str('--check'), dir: str('--dir'), human: str('--human'), unchecked: str('--unchecked'), by });
    }
  } catch (e) { die(e.message + (/required|Usage/.test(e.message) ? '\n' + HU : '')); }
  if (json) { console.log(JSON.stringify(r)); done(0); }
  if (r.dropped) console.log(`hold ${r.n} of the goal #${r.goal} dropped`);
  else { console.log(`hold ${r.hold.n} of the goal #${r.goal} ${r.added ? 'added' : 'changed'}`); for (const l of renderHolds([r.hold])) console.log(l); }
  done(0);
});

/* hub prep [project] — what a strong role should go over before workers take it (hub_prep). */
command('prep', () => {
  const PU = 'Usage: hub prep [project] [--stats] [--all] [--limit N] [--json]';
  declareFlags('--stats', '--limit');
  let pos; try { pos = positionals(1, { values: ['--limit', '-p', '--project'], booleans: ['--stats', '--all', '--json'] }); } catch (e) { die(e.message + '\n' + PU); }
  const lim = getFlag('--limit');
  let r;
  try { r = runPrep({ project: pos[0] || getFlag('-p') || undefined, stats: args.includes('--stats'), full: args.includes('--all'), ...(typeof lim === 'string' ? { limit: lim } : {}) }); }
  catch (e) { die(e.message); }
  if (args.includes('--json')) { console.log(JSON.stringify(r, null, 2)); done(0); }
  const c = r.counts;
  console.log(`${r.project || 'all projects'}: ${r.startable} task(s) a worker can start — ${c.fresh} prepared, ${c.kept} kept, ${c.returned} returned, ${c.big} outgrown, ${c.stale} stale, ${c.none} not prepared`);
  for (const x of r.rows) {
    console.log(`  #${x.id} ${x.state.toUpperCase()}${x.assignee ? ' @' + x.assignee : ''} · ${x.reason}`);
    console.log(`      ${x.text}`);
    for (const f of (x.facts || [])) console.log(`      ${f.ts} ${f.by} [${f.class}] ${f.learned}`);
  }
  if (r.total > r.rows.length) console.log(`  … ${r.total - r.rows.length} more (--all)`);
  if (r.effect) for (const [k, b] of Object.entries(r.effect))
    console.log(`${k}: ${b.turns} turn(s) on ${b.tasks} task(s) in ${r.windowDays} days` + (b.turns ? ` — done ${b.doneShare}%, ended on the dispatch ${b.returnShare}%` : ''));
  if (r.rows.length) console.log(r.how);
  done(0);
});

command('duty', () => {
  const DU = 'Usage: hub duty [--json] [--limit N] [--stats]';
  declareFlags('--json', '--limit', '--stats');
  try { positionals(1, { values: ['--limit'], booleans: ['--json', '--stats'] }); } catch (e) { die(e.message + '\n' + DU); }
  const lim = getFlag('--limit');
  const limit = typeof lim === 'string' ? parseInt(lim, 10) : 10;
  if (!(limit > 0)) die('--limit is a whole number\n' + DU);
  const r = runDuty({ limit });
  if (args.includes('--json')) { console.log(JSON.stringify(r)); done(0); }
  const c = r.counts;
  console.log(r.total ? `${r.total} on the duty list, the oldest ${r.oldest}: ${c.letter} letter(s), ${c.unowned} with nobody, ${c.stuck} without movement, ${c.unlinked} with dependencies not looked at` : 'nothing on the duty list');
  if (args.includes('--stats')) done(0);
  for (const x of r.rows) {
    console.log(`\n${(x.kinds || [x.kind]).join(', ')}  ${x.kind === 'letter' ? x.id : '#' + x.id} [${x.project}]${x.from ? ' from ' + x.from : ''}${x.assignee ? ' @' + x.assignee : ''}  ${x.age}${x.holds ? `, holds up ${x.holds}` : ''}\n  ${x.text}`);
    for (const o of x.outcomes) console.log('  ' + o);
  }
  if (r.total > r.rows.length) console.log(`\n${r.total - r.rows.length} more (--limit <n>)`);
  done(0);
});

command('agenda', () => {
  const proj = args[1] && !args[1].startsWith('-') ? args[1] : (getFlag('-p') || null);
  const r = runAgenda({ project: proj || undefined });
  const P = (title, rows, fmt) => { if (rows.length) { console.log(`\n${title} (${rows.length}):`); for (const x of rows) console.log('  ' + fmt(x)); } };
  console.log(`\u2500\u2500 AGENDA${proj ? ' \u00b7 ' + proj : ''} \u00b7 ${r.generated} \u2500\u2500  ready ${r.counts.eligible} \u00b7 held ${r.counts.held} \u00b7 blocked ${r.counts.blocked}`);
  const line = (x) => `#${x.id} [${x.project}]${x.deadline ? ' \u23f0' + x.deadline : ''}${x.assignee ? ' @' + x.assignee : ''} ${x.text}`;
  P('NOBODY HOLDS (high, over an hour old)', r.unowned, x => `#${x.id} [${x.project}] ${x.ageHours}h ${x.text}${x.reason ? ` — ${x.assignee ? '@' + x.assignee + ' ' : ''}${x.reason}` : ''}`);
  P('ON ROLES SWITCHED OFF, open tasks of any importance', r.offRoles, x => `${x.role} ${x.tasks} (${x.high} high)`);
  P('DEADLOCKED (waits on nobody, or in a loop)', r.deadlocks, x => `#${x.id} [${x.project}]${x.assignee ? ' @' + x.assignee : ''} ${x.why}`);
  for (const l of askLines(r)) console.log('\n' + l.trim());
  P('OVERDUE', r.overdue, line);
  P('DUE SOON', r.dueSoon, line);
  P('OWNER BUTTONS (only a human can press)', r.ownerButtons, line);
  P('AGENT WORK, READY NOW', r.agentReady, x => `${line(x)}  (${placeOf(x)})`);
  for (const p of r.paused || []) console.log(`\nPAUSED (not ready): ${p.text}`);
  P('BLOCKED', r.blocked, x => line(x) + '  \u2190 waits on #' + x.waitingOn.join(' #'));
  if (!r.counts.eligible && !r.counts.held && !r.counts.blocked && !r.offRoles) console.log('\nnothing open');
  done(0);
});
