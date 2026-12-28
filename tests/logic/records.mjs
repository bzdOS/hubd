// records.mjs — hub records: day records, streaks and milestones from the journal.
import fs from 'node:fs';
import path from 'node:path';
import { ok, cli, done, mktmp, T0, REPO } from './_h.mjs';

const { computeRecords, publishRecords } = await import(path.join(REPO, 'hub/lib/records.mjs'));
const { badRecordKind } = await import(path.join(REPO, 'hub/lib/core/journal-read.mjs'));

const throws = (fn) => { try { fn(); return null; } catch (e) { return e.message; } };

function localDay(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function atLocal(day, hh, mm = 0) {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(y, m - 1, d, hh, mm, 0, 0).getTime();
}
function iso(ms) { return new Date(ms).toISOString().slice(0, 16).replace('T', ' '); } // UTC, as journal stores
function mk(day, hh, mm, o) { return { ts: iso(atLocal(day, hh, mm)), ...o }; }

/* ── bad kind guard ── */
ok(badRecordKind('note') === null, 'kind: normal ok');
ok(badRecordKind('') === null, 'kind: empty ok');
ok(badRecordKind(null) === null, 'kind: null ok');
ok(/newline/.test(badRecordKind('a\nb')), 'kind: newline refused');
ok(/24/.test(badRecordKind('abcdefghijklmnopqrstuvwxy')), 'kind: too long refused');
ok(/</.test(badRecordKind('a<b')), 'kind: angle bracket refused');

/* ── computeRecords on a small fixed journal ── */
{
  // Two days of activity. day A: 3 agents, 2 hours; day B: 2 agents.
  const A = '2026-11-14';
  const B = '2026-11-15';
  const entries = [
    mk(A, 9, 0,  { kind: 'note', agent: 'alice', project: 'p' }),
    mk(A, 9, 30, { kind: 'done', agent: 'alice', project: 'p' }),
    mk(A, 9, 40, { kind: 'done', agent: 'bob', project: 'p' }),
    mk(A, 10, 5, { kind: 'verdict', verdict: 'accept', agent: 'head', project: 'p' }),
    mk(A, 10, 6, { kind: 'decision', agent: 'head', project: 'p' }),
    mk(A, 15, 0, { kind: 'note', agent: 'carol', project: 'p' }), // 3rd agent, different hour
    mk(A, 15, 1, { kind: 'blocked', agent: 'carol', project: 'p' }),
    mk(B, 9, 0,  { kind: 'note', agent: 'alice', project: 'p' }),
    mk(B, 9, 1,  { kind: 'done', agent: 'bob', project: 'p' }),
    mk(A, 9, 41, { kind: 'done', agent: 'bob', project: 'p' }), // a word about a turn closes nothing
  ];
  const closed = (day, hh, status = 'done') => ({ status, done: iso(atLocal(day, hh)), project: 'p' });
  const tasks = [closed(A, 9), closed(A, 10), closed(B, 9), closed(B, 11, 'open'), { status: 'open', project: 'p' }];
  const r = computeRecords(entries, { day: A, tasks });
  ok(r.day === A, 'compute: day echoed');
  const by = Object.fromEntries(r.measures.map(m => [m.id, m]));
  ok(by.agents.value === 4, 'agents: 4 on A (alice,bob,head,carol)');
  ok(by.agents.best.value === 4 && by.agents.best.day === A, 'agents: best is A');
  ok(by.agents.previous.value === 0 && by.agents.previous.day === null, 'agents: B is later, not a previous best');
  ok(by.agents.record === true, 'agents: record on A (no day before)');
  ok(by.agents_hour.value === 2, 'agents_hour: 2 agents in 09:xx hour');
  ok(by.closed.value === 2, 'closed: 2 tasks, not the 3 reports "done"');
  ok(by.accepted.value === 1, 'accepted: 1');
  ok(by.decisions.value === 1, 'decisions: 1');
  ok(by.closed_streak.value === 1, 'closed_streak: 1 (B not included when asking A)');

  const rB = computeRecords(entries, { day: B, tasks });
  const byB = Object.fromEntries(rB.measures.map(m => [m.id, m]));
  ok(byB.agents.value === 2, 'agents on B: 2');
  ok(byB.agents.record === false, 'agents on B: not a record (A was 3)');
  ok(byB.agents.rank === 2, 'agents on B: rank 2');
  ok(byB.agents.best.value === 4 && byB.agents.best.day === '2026-11-14', 'agents on B: best is A');
  ok(byB.agents.previous.value === 4 && byB.agents.previous.day === '2026-11-14', 'agents on B: previous is A');
  ok(byB.closed_streak.value === 2, 'closed_streak on B: 2 days in a row');
  ok(byB.closed_streak.record === true, 'closed_streak on B: record');
  ok(byB.no_blocked_streak.value === 1, 'no_blocked_streak on B: 1 (A had blocked)');
}

/* ── tie: same value on different day is not a new record ── */
{
  const D1 = '2026-06-01';
  const D2 = '2026-06-02';
  const entries = [
    mk(D1, 10, 0, { kind: 'note', agent: 'a', project: 'p' }),
    mk(D2, 10, 0, { kind: 'note', agent: 'b', project: 'p' }),
  ];
  const r = computeRecords(entries, { day: D2 });
  const agents = r.measures.find(m => m.id === 'agents');
  ok(agents.value === 1 && agents.record === false, 'tie: not a record');
  ok(agents.best.value === 1 && agents.best.day === D1, 'tie: best stays first day');
}

/* ── empty day ── */
{
  const entries = [mk('2026-01-01', 10, 0, { kind: 'note', agent: 'a', project: 'p' })];
  const r = computeRecords(entries, { day: '2026-01-02' });
  const by = Object.fromEntries(r.measures.map(m => [m.id, m]));
  ok(by.agents.value === 0 && by.agents.record === false, 'empty day: zeros');
  ok(by.agents.best.value === 1 && by.agents.best.day === '2026-01-01', 'empty day: best still known');
  ok(by.closed_streak.value === 0, 'empty day: streak 0');
}

/* ── corrupt/malformed entries ignored, not crashing ── */
{
  const entries = [
    { ts: 'not-a-date', kind: 'note', agent: 'a', project: 'p' },
    { kind: 'note', agent: 'b', project: 'p' },
    null,
    mk('2026-02-01', 9, 0, { kind: 'note', agent: 'good', project: 'p' }),
    mk('2026-02-01', 9, 1, { kind: 'weird\nkind', agent: 'bad', project: 'p' }),
  ];
  const r = computeRecords(entries, { day: '2026-02-01' });
  const by = Object.fromEntries(r.measures.map(m => [m.id, m]));
  ok(by.agents.value === 1, 'corrupt: only good entry counted');
}

/* ── boundaries: local day grouping uses machine local time ── */
{
  // Two timestamps that fall on different LOCAL days must group separately.
  const d1 = new Date(2026, 4, 10, 23, 30, 0, 0); // local 2026-05-10 23:30
  const d2 = new Date(2026, 4, 11, 0, 30, 0, 0);  // local 2026-05-11 00:30
  const day1 = localDay(d1.getTime());
  const day2 = localDay(d2.getTime());
  const entries = [
    { ts: iso(d1.getTime()), kind: 'note', agent: 'late', project: 'p' },
    { ts: iso(d2.getTime()), kind: 'note', agent: 'early', project: 'p' },
  ];
  const r1 = computeRecords(entries, { day: day1 });
  const r2 = computeRecords(entries, { day: day2 });
  ok(r1.measures.find(m=>m.id==='agents').value === 1, 'boundary: day1 has its own agent');
  ok(r2.measures.find(m=>m.id==='agents').value === 1, 'boundary: day2 has its own agent');
  ok(day1 !== day2, 'boundary: distinct local days');
}

/* ── milestones cross 1/2/5*10^n ── */
{
  const entries = [];
  // 10 distinct agents on one day => crosses 1,2,5,10 agent milestones
  for (let i = 0; i < 10; i++) entries.push(mk('2026-03-01', 8, i, { kind: 'note', agent: `a${i}`, project: 'p' }));
  // 12 closed tasks => crosses 1,2,5,10 closed milestones
  const tasks = [];
  for (let i = 0; i < 12; i++) tasks.push({ status: 'done', done: iso(atLocal('2026-03-02', 9, i)), project: 'p' });
  const r = computeRecords(entries, { day: '2026-03-02', tasks });
  const ids = r.milestones.map(m => m.id);
  ok(ids.includes('agents_total_1') && ids.includes('agents_total_2') && ids.includes('agents_total_5') && ids.includes('agents_total_10'), 'milestones: agent thresholds crossed');
  ok(!ids.includes('agents_total_20'), 'milestones: not crossed');
  ok(ids.includes('closed_1') && ids.includes('closed_10'), 'milestones: closed thresholds crossed');
  const m10 = r.milestones.find(m => m.id === 'agents_total_10');
  ok(m10 && m10.day === '2026-03-01' && m10.total === 10, 'milestone: records crossing day and total');
}

/* ── project filter ── */
{
  const entries = [
    mk('2026-04-01', 9, 0, { kind: 'note', agent: 'a', project: 'p1' }),
    mk('2026-04-01', 9, 1, { kind: 'note', agent: 'b', project: 'p2' }),
  ];
  const r = computeRecords(entries, { day: '2026-04-01', project: 'p1' });
  const agents = r.measures.find(m => m.id === 'agents');
  ok(agents.value === 1, 'project filter: only p1 counted');
}

/* ── CLI --json gives structured records and names best day 2026-11-14 = 68 agents on live-like data ── */
{
  // Build a temp hub with journal entries: 68 agents on 2026-11-14 (local).
  // We create a journal file in T0 so runRecords() reads it via env HUBD_DIR.
  // Minimal fixture: write journal.<node>.jsonl with 68 agent notes on 2026-11-14 local noon.
  const day = '2026-11-14';
  const file = path.join(T0, 'journal.test.jsonl');
  const lines = [];
  for (let i = 0; i < 68; i++) {
    lines.push(JSON.stringify({ ts: iso(atLocal(day, 12, i % 60)), kind: 'note', agent: `agent-${i}`, project: 'hubd', text: 'x' }));
  }
  // plus today few
  const today = localDay(Date.now());
  for (let i = 0; i < 3; i++) lines.push(JSON.stringify({ ts: iso(atLocal(today, 9, i)), kind: 'note', agent: `agent-${i}`, project: 'hubd', text: 'x' }));
  fs.writeFileSync(file, lines.join('\n') + '\n');

  const env = { HUBD_DIR: T0, HUBD_TEAM_DIR: T0, HUBD_NODE: 'test', HUBD_AGENT: 'dev-test' };
  const r = cli(['records', '--json'], { env });
  ok(r.code === 0, 'cli records --json exits 0');
  const j = JSON.parse(r.stdout);
  ok(j.ok === true && Array.isArray(j.measures), 'cli records --json: shape');
  const agents = j.measures.find(m => m.id === 'agents');
  ok(agents.best.value === 68 && agents.best.day === '2026-11-14', 'cli records --json: best agents day is 2026-11-14 (68)');
  ok(Object.prototype.hasOwnProperty.call(agents, 'previous'), 'cli records --json: has previous field');
  ok(agents.previous.value === 68 && agents.previous.day === '2026-11-14', 'cli records --json: previous excludes today (best before today)');
  for (const m of j.measures) {
    ok(/[\u0400-\u04FF]/.test(m.title.ru), `ru title has Cyrillic: ${m.id}`);
  }
  ok(!JSON.stringify(j).includes('/opt/') && !JSON.stringify(j).includes('/home/'), 'cli records --json: no paths');
}

/* ── records --publish: one line for the day that ended, each beaten measure once ── */
{
  const dir = mktmp();
  const env = { HUBD_DIR: dir, HUBD_TEAM_DIR: dir, HUBD_NODE: 'test', HUBD_AGENT: 'dev-test' };
  const back = (day, n) => { const [y, m, d] = day.split('-').map(Number); return localDay(new Date(y, m - 1, d - n, 12).getTime()); };
  const yesterday = back(localDay(Date.now() - 3600e3), 1);
  const before = back(yesterday, 1);
  const note = (day, agent, kind = 'note') => JSON.stringify({ ts: iso(atLocal(day, 12)), kind, agent, project: 'p', text: 'x' });
  const file = path.join(dir, 'journal.other.jsonl');
  const read = () => fs.readdirSync(dir).filter(f => /^journal\..*\.jsonl$/.test(f))
    .flatMap(f => fs.readFileSync(path.join(dir, f), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)))
    .filter(e => e.kind === 'records');

  fs.writeFileSync(file, note(yesterday, 'a') + '\n');
  let r = cli(['records', '--publish'], { env });
  ok(r.code === 1 && r.stdout === '' && read().length === 0, 'publish: a first value beats nothing, exit 1 and no line');

  fs.writeFileSync(file, [note(before, 'a'), note(before, 'a', 'decision'), note(yesterday, 'a'), note(yesterday, 'b', 'decision'),
    note(yesterday, 'c', 'decision')].join('\n') + '\n');
  r = cli(['records', '--publish'], { env });
  const lines = read();
  ok(r.code === 0 && lines.length === 1, 'publish: beaten records, one line');
  const line = lines[0] || {};
  ok(line.day === yesterday && line.project === 'general' && line.agent === 'records@test', 'publish: the line says the day and who wrote');
  const told = Object.fromEntries((line.records || []).map(x => [x.id, x]));
  ok(told.agents && told.agents.value === 3 && told.agents.previous === 1 && told.agents.previousDay === before, 'publish: agents 3, was 1');
  ok(told.decisions && told.decisions.value === 2 && !told.closed, 'publish: decisions beaten, closed not');
  ok(line.text.startsWith(`Records of ${yesterday}: agents writing 3 (before: 1, ${before})`), 'publish: a line a reader of any age understands');
  ok(r.stdout.startsWith(`journal: kind records for ${yesterday} (agents, `) && !r.stdout.includes(line.text), 'publish: what it prints does not repeat the line');

  r = cli(['records', '--publish'], { env });
  ok(r.code === 1 && read().length === 1, 'publish: told once, the second run writes nothing');
  fs.appendFileSync(file, note(yesterday, 'd', 'verdict').replace('"kind":"verdict"', '"kind":"verdict","verdict":"accept"') + '\n' +
    note(before, 'e', 'verdict').replace('"kind":"verdict"', '"kind":"verdict","verdict":"reject"') + '\n');
  r = cli(['records', '--publish'], { env });
  ok(r.code === 1, 'publish: a first accepted work beats nothing');

  const today = JSON.parse(cli(['records', '--json'], { env }).stdout).measures;
  ok(today.find(m => m.id === 'agents').value === 0, 'publish: its own line is nobody who wrote that day');

  r = cli(['records', '--publish', '--day', before], { env });
  ok(r.code !== 0 && /--publish takes no --day/.test(r.out), 'publish: no --day');

  ok(publishRecords({ nowMs: atLocal('2026-11-16', 0, 30) }).day === '2026-11-14', 'publish: the hour after midnight still belongs to the day before');
  ok(publishRecords({ nowMs: atLocal('2026-11-16', 1, 30) }).day === '2026-11-15', 'publish: then the day that ended');
}

/* ── report rejects bad kind ── */
{
  const core = await import(path.join(REPO, 'hub/lib/core/report-report.mjs'));
  const e = throws(() => core.runReport({ project: 'alpha', text: 'FACT: hi', by: 'dev-test', kind: 'a\nb' }));
  ok(e && /kind/.test(e), 'report: bad kind refused');
  const e2 = throws(() => core.runReport({ project: 'alpha', text: 'FACT: hi', by: 'dev-test', kind: 'this-kind-name-is-way-too-long' }));
  ok(e2 && /kind/.test(e2), 'report: long kind refused');
}

done();
