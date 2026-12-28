// cli/money.mjs — what the work cost: usage, sessions, prices, stats.
import { runUsageAdd, runUsage } from '../usage.mjs';
import { runSessionsIngest } from '../sessions.mjs';
import { runPricePull, runPriceMap, runPriceList, runStats } from '../stats.mjs';
import { runRecords, formatRecordsHuman, publishRecords } from '../records.mjs';
import { command } from './registry.mjs';
import { args, authorOrDie, getFlag, die, done, positionals } from './args.mjs';

command('usage', () => {
  if (args[1] === 'add') {
    let r;
    try {
      r = runUsageAdd({
        agent: authorOrDie('--agent'), project: getFlag('-p') || undefined, task: getFlag('--task') || undefined,
        seconds: getFlag('--seconds'), tokensIn: getFlag('--tokens-in'), tokensOut: getFlag('--tokens-out'),
        costUsd: getFlag('--cost'), model: getFlag('--model') || undefined,
      });
    } catch (e) { die(e.message); }
    const x = r.recorded;
    console.log(`recorded for ${x.agent}${x.project ? ' [' + x.project + ']' : ''}${x.task ? ' #' + x.task : ''}: ` +
      [x.seconds !== null ? x.seconds + 's' : null, (x.tokensIn || x.tokensOut) ? ((x.tokensIn || 0) + (x.tokensOut || 0)) + ' tokens' : null,
       x.costUsd !== null ? '$' + x.costUsd : null].filter(Boolean).join(', '));
    done(0);
  }
  const days = parseInt(String(getFlag('--days') || '7'), 10);
  const r = runUsage({ days, project: getFlag('-p') || undefined });
  if (args.includes('--json')) { console.log(JSON.stringify(r)); done(0); }
  console.log(`\u2500\u2500 USAGE \u00b7 ${days}d${r.project ? ' \u00b7 ' + r.project : ''} \u2500\u2500`);
  console.log(`SUPPLIED by callers (${r.supplied.calls} report(s)): ${Math.round(r.supplied.seconds / 60)} min \u00b7 ` +
    `${r.supplied.tokensIn + r.supplied.tokensOut} tokens \u00b7 $${r.supplied.costUsd}`);
  for (const [p, v] of Object.entries(r.supplied.byProject).sort((x, y) => y[1].costUsd - x[1].costUsd).slice(0, 10)) {
    console.log(`  ${p}: ${Math.round(v.seconds / 60)} min \u00b7 ${v.tokens} tokens \u00b7 $${Math.round(v.costUsd * 100) / 100}`);
  }
  console.log(`MEASURED by the hub: ${r.measured.tasksClosed} task(s) closed` +
    (r.measured.medianDaysToClose !== null ? `, median ${r.measured.medianDaysToClose}d open-to-close` : ''));
  console.log('note: ' + r.note);
  done(0);
});

/* ── sessions, prices, stats ── */
const fmtTok = (n) => (n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? Math.round(n / 1e3) + 'k' : String(n));

const fmtUsd = (x) => (x === null || x === undefined ? 'unpriced' : '$' + (x >= 100 ? Math.round(x) : x >= 1 ? x.toFixed(2) : x >= 0.01 ? x.toFixed(4) : x ? +x.toPrecision(2) : 0));

function costLine(x) {
  return `${fmtTok(x.tokens)} tok · ${x.steps} steps · notional ${fmtUsd(x.notional)}${x.approx ? ' (approx)' : ''}` +
    (x.notional !== null && x.unpricedTokens ? ` + ${fmtTok(x.unpricedTokens)} unpriced` : '') +
    (x.paid ? ` · by the client's own prices ${fmtUsd(x.paid)}` : '') + (x.attempts !== undefined ? ` · ${x.attempts} attempt(s)` : '');
}

command('sessions', () => args[1] === 'ingest', () => {
  const v = {};
  for (const k of ['opencode', 'rows', 'omp', 'claude', 'commandcode', 'node', 'db', 'role']) {
    const x = getFlag('--' + k);
    if (x === true) die(`--${k} needs a value`);
    v[k] = x || undefined;
  }
  runSessionsIngest({ ...v, dry: args.includes('--dry') })
    .then(r => {
      if (args.includes('--json')) { console.log(JSON.stringify(r)); done(0); }
      console.log(`${r.sessions} session(s) read as ${r.node}/${r.db}: ${r.added} new, ${r.updated} changed, ${r.unchanged} unchanged` +
        (r.probes ? `, ${r.probes} probe(s)` : '') + (r.dry ? ' — dry, nothing written' : r.written ? ` → ${r.file}` : ''));
      done(0);
    }).catch(e => die(e.message));
});

command('price', () => {
  const sub = args[1];
  if (sub === 'pull') {
    const from = getFlag('--from');
    if (from === true) die('--from needs a file');
    runPricePull({ from: from || undefined, dry: args.includes('--dry') }).then(r => {
      if (args.includes('--json')) { console.log(JSON.stringify(r)); done(0); }
      console.log(`${r.listings} listing(s) on ${r.date}: ${r.changed} new or changed rate(s)` + (r.dry ? ' — dry, nothing written' : r.file ? ` → ${r.file}` : ''));
      done(0);
    }).catch(e => die(e.message));
    return;
  }
  if (sub === 'map') {
    let pos; try { pos = positionals(2, { values: ['--by'] }); } catch (e) { die(e.message); }
    const r = runPriceMap({ ours: pos[0], to: pos[1], by: authorOrDie('--by') });
    console.log(r.to ? `${r.map} is priced as ${r.to}` : `${r.map} is not priced`);
    done(0);
  }
  if (sub === 'list') {
    const r = runPriceList();
    if (args.includes('--json')) { console.log(JSON.stringify(r)); done(0); }
    console.log(`${r.listings} listing(s) in the snapshots, ${r.maps} mapped model(s)`);
    for (const m of r.models) {
      const rate = m.rate ? `in $${+(m.rate.in * 1e6).toFixed(4)}/M out $${+(m.rate.out * 1e6).toFixed(4)}/M (${m.rate.date})` : 'no rate';
      console.log(`  ${m.model}: ${fmtTok(m.tokens)} tok, ${m.steps} steps → ${m.listing || '—'} [${m.via}${m.candidates ? ': ' + m.candidates.join(', ') : ''}] ${rate}`);
    }
    if (r.unpriced.length) console.log(`unpriced: ${r.unpriced.join(', ')} — hub price map <model> <OpenRouter id | -> --by <you>`);
    done(0);
  }
  die('price subcommands: pull [--from <file>] [--dry], map <our model> <OpenRouter id | -> --by <you>, list');
});

command('stats', () => {
  const val = (k) => { const v = getFlag(k); if (v === true) die(`${k} needs a value`); return v || undefined; };
  const r = runStats({ group: val('--group'), since: val('--since'), project: val('-p'), role: val('--role'), task: val('--task'), check: args.includes('--check') });
  if (args.includes('--json')) { console.log(JSON.stringify(r)); done(0); }
  if (r.group === 'attempt') die('--group attempt is for --json: one row per attempt');
  if (r.empty) { console.log(r.note); done(0); }
  const n = parseInt(String(getFlag('-n') || '20'), 10);
  const S = r.summary;
  console.log(`\u2500\u2500 STATS \u00b7 rule ${r.rule} \u00b7 as of ${r.asOf}${r.since ? ' \u00b7 since ' + r.since : ''}${r.project ? ' \u00b7 ' + r.project : ''} \u2500\u2500`);
  console.log(`READ      ${S.sessions.work} session(s) + ${S.sessions.probe} probe(s)`);
  console.log(`  bound     ${costLine(S.bound)}`);
  console.log(`  unbound   ${costLine(S.unbound)}`);
  console.log(`  probes    ${costLine(S.probes)}`);
  const A = S.attempts;
  const V = S.verdicts, F = A.outcomeFrom || {};
  console.log(`MEASURED  ${A.total} attempt(s): ${A.accepted} accepted, ${A.rejected} rejected · not judged: ${A.done} closed by their role, ${A.dropped} dropped for other work, ${A.abandoned} abandoned · ${A.open} open` +
    (A.read ? ` · ${A.read} read after delivery` : '') +
    (A.unknown ? ` · ${A.unknown} outcome unknown` : ''));
  console.log(`  judged by: ${F.verdict || 0} VERDICT, ${F.decision || 0} decision naming the task, ${(F.branch || 0) + (F.commit || 0)} decision naming its branch or commit, ${F.close || 0} close by another` +
    ` \u00b7 ${V.unreadable} decision(s) naming no work, ${V.byWorkLost} naming work no attempt touched, ${V.noAttempt} without an attempt`);
  if (S.waste.attempts) console.log(`  rejected work: ${costLine(S.waste)}`);
  if (S.read && S.read.attempts) console.log(`  read after delivery: ${costLine(S.read)}`);
  const E = S.empty;
  if (E.repeats || E.invalid || E.errors) console.log(`  ${E.repeats} repeated call(s), ${E.invalid} invalid call(s), ${E.errors} errored message(s)`);
  if (S.unresolvedRefs.count) console.log(`  ${S.unresolvedRefs.count} order(s) name a task the hub does not hold: ` + S.unresolvedRefs.examples.map(x => `#${x.ref}×${x.n}`).join(' '));
  if (r.task) {
    const t = r.task;
    console.log(`\n#${t.task} [${t.project}] ${t.title}`);
    console.log(`  ${costLine(t)} · order ${fmtTok(t.order)} / carried ${fmtTok(t.carried)}` + (t.outcome ? ` · ${t.outcome}ed` : '') + (t.hours !== null ? ` · ${t.hours}h order to verdict` : ''));
    for (const x of t.attemptList) {
      console.log(`  ${x.start} ${x.role}${x.from ? ' (from ' + x.from + ')' : ''}: ${fmtTok(x.tokens)} tok, ${x.steps} steps, ${x.models.join(', ') || 'no model'}` +
        ` \u2192 ${x.outcome || (x.end ? 'closed, no verdict' : 'open')}`);
    }
  } else {
    const key = r.group;
    console.log(`\nby ${key}`);
    for (const x of r.rows.slice(0, n)) {
      const head = key === 'task' ? `#${x.task} [${x.project}] ${x.title}` : x[key];
      console.log(`  ${head}`);
      console.log(`    ${costLine(x)}` + (key === 'task'
        ? (x.outcome ? ` · ${x.outcome}ed` : '') + (x.hours !== null ? ` · ${x.hours}h` : '')
        : ` · ${x.accepted} accepted, ${x.rejected} rejected` + (x.notionalPerAccepted ? ` · ${fmtUsd(x.notionalPerAccepted)} per accepted` : '')));
      if (x.perAcceptedTask) {
        const P = x.perAcceptedTask;
        console.log(`    per accepted task (${P.tasks}): ${fmtTok(P.tokens)} tok \u00b7 ${P.hours}h \u00b7 ${P.attempts} attempt(s) \u00b7 notional ${fmtUsd(P.notional)}` + (P.paid ? ` \u00b7 by the client's own prices ${fmtUsd(P.paid)}` : ''));
      }
      if (x.notJudged && x.notJudged.attempts) console.log(`    not judged: ${x.notJudged.attempts} attempt(s), ${fmtTok(x.notJudged.tokens)} tok (${x.notJudged.done} closed by their role, ${x.notJudged.dropped} dropped, ${x.notJudged.abandoned} abandoned)`);
    }
    if (r.rows.length > n) console.log(`  … ${r.rows.length - n} more (-n ${r.rows.length})`);
  }
  if (r.check) {
    const c = r.check;
    console.log(`\ncheck: ${c.ok ? 'ok' : 'FAILED'} \u2014 sessions ${c.sessions.join('/')} = bound ${c.bound.join('/')} + unbound ${c.unbound.join('/')} + probes ${c.probes.join('/')}` +
      (c.sessionTotalsDiffer ? ` · ${c.sessionTotalsDiffer} session(s) whose own totals differ from their steps` : ''));
    done(c.ok ? 0 : 1);
  }
  done(0);
});

command('records', () => {
  const val = (k) => { const v = getFlag(k); if (v === true) die(`${k} needs a value`); return v || undefined; };
  const day = val('--day'), project = val('-p') || val('--project');
  if (args.includes('--publish')) {
    if (day || project) die('--publish takes no --day and no project: it writes the last completed day of the whole hub');
    let out;
    // a reaction rule reads exit 1 as "nothing to do"; a write that failed must not pass for that
    try { out = publishRecords(); } catch (e) { console.error('Error: ' + e.message); process.exit(2); }
    if (!out.entry) done(1);
    // not the line's own words: a reaction journals the first line printed, and the feed would say it twice
    console.log(args.includes('--json') ? JSON.stringify(out.entry)
      : `journal: kind records for ${out.day} (${out.entry.records.map(x => x.id).join(', ')})`);
    done(0);
  }
  const r = runRecords({ day, project });
  if (args.includes('--json')) { console.log(JSON.stringify(r)); done(0); }
  console.log(formatRecordsHuman(r));
  done(0);
});
