// sense.mjs — a head's sensor: events from the hub, not from a loop's wording
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { REPO, ok, mktmp, run, T0, core, done } from './_h.mjs';

// ── a head's sensor: events from the hub, not from a loop's wording ──
const SN = mktmp();
core.setHubBase(SN); core.ensureHubDirs();
{
  const sense = await import(path.join(REPO, 'hub/lib/sense.mjs'));
  const cfg = { ...sense.SENSE_DEFAULTS, quietRe: [/^still waiting/i], privateRe: [] };
  const nowS = Date.parse('2026-05-01T12:00:00Z') / 1000;
  const ts = (minAgo) => new Date((nowS - minAgo * 60) * 1000).toISOString().slice(0, 16).replace('T', ' ');
  const W = (o) => ({ agent: 'w', last_seen: ts(1), ...o });
  const ws = (p) => sense.workerState(p, nowS, cfg)[0];
  ok(ws(null) === 'unknown' && ws(W({ last_seen: ts(45) })) === 'dead' && ws(W({ silent_count: 3 })) === 'stuck' &&
    ws(W({ state: 'exit', exit_reason: 'account out' })) === 'exit' && ws(W({ state: 'waiting', empty_count: 4 })) === 'idle' &&
    ws(W({ state: 'waiting', empty_count: 1 })) === 'busy' && ws(W({ state: 'turn', turn: 2, turn_started: ts(150) })) === 'long' &&
    ws(W({ state: 'turn', turn: 2, turn_started: ts(10) })) === 'busy' && ws(W({ status: 'free text only' })) === 'busy',
    'sense: a worker\'s state is read from heartbeat fields — dead, stuck, exit, idle, long, busy — and free text alone judges nothing');

  const conf = { head: 'h', project: 'p', repo: '', base: 'main', review: '', workers: ['a', 'b'], idleMin: { b: 40 }, cwd: {} };
  const st = {};
  const pres = { a: W({ agent: 'a', state: 'waiting', empty_count: 1, state_since: ts(20) }), b: W({ agent: 'b', state: 'waiting', empty_count: 1, state_since: ts(20) }) };
  const ents = [{ ts: ts(30), agent: 'a', text: 'old report', project: 'p' }, { ts: ts(30), agent: 'b', text: 'old report of b', project: 'p' }];
  const r1 = sense.collectEvents(conf, st, nowS, pres, [{ id: 't1', assignee: 'a', status: 'open' }], ents, null, null, {}, cfg);
  ok(r1.ev.map(e => e[0]).join(',') === '' , 'sense: a worker seen waiting for the first time is not idle yet — the sensor starts its own clock');
  const stI = { waiting: { a: nowS - 20 * 60, b: nowS - 20 * 60 } };
  const presI = { a: W({ agent: 'a', state: 'waiting', empty_count: 9 }), b: W({ agent: 'b', state: 'waiting', empty_count: 9 }) };
  const rI = sense.collectEvents(conf, stI, nowS, presI, [{ id: 't1', assignee: 'a', status: 'open' }], [], null, null, {}, cfg);
  ok(rI.ev.map(e => e[0]).join(',') === 'idle:a' && /t1/.test(rI.ev[0][2]),
    'sense: 20 min waiting is idle for a role on the default threshold; a role with its own idle_min is judged by time only, whatever its empty count');
  ok(!r1.ev.some(e => e[0].startsWith('rep:')), 'sense: the first pass only marks the journal, it does not replay history as reports');
  st.waiting = { a: nowS - 20 * 60 };
  const r2a = sense.collectEvents(conf, st, nowS + 30, pres, [], ents, null, null, {}, cfg);
  const r2 = sense.collectEvents(conf, st, nowS + 60, pres, [], ents, null, null, {}, cfg);
  ok(r2a.ev.map(e => e[0]).join() === 'idle:a' && !r2.ev.length, 'sense: a standing condition is raised once and not repeated on the next pass');
  const twin = { ts: ts(-2), agent: 'b', text: '#t9 · Handoff b: the parser is merged, tests green on main', project: 'p' };
  const ents2 = [...ents, { ts: ts(-1), agent: 'a', text: 'branch task/x ready', project: 'p' }, { ts: ts(-1), agent: 'b', text: 'still waiting for an order', project: 'p' },
    twin, { ts: ts(-2), agent: 'b', text: 'EMPTY TURN, nothing to report here at all', project: 'p' }];
  const qb = { b: [[nowS + 60, 'report to head: handoff b: the parser is merged, tests green on main. details follow']] };
  const r3 = sense.collectEvents(conf, st, nowS + 180, pres, [], ents2, null, null, qb, cfg);
  ok(r3.ev.some(e => e[0] === `rep:a:${ts(-1)}:${sense.entryHash(ents2.find(e => e.text === 'branch task/x ready'))}`) && !r3.ev.some(e => e[0].startsWith('rep:b:') && /parser is merged/.test(e[2])),
    'sense: a new report wakes the head; a "still waiting" line and a report whose text the worker already sent to the head\'s queue do not');
  ok(r3.ev.some(e => e[0].startsWith('rep:b:') && /EMPTY TURN/.test(e[2])), 'sense: a twin is matched by text, not by time — another report of the same minutes still wakes the head');
  ok(sense.isTwin(twin, qb.b, cfg) && !sense.isTwin({ ...twin, text: 'short' }, qb.b, cfg) && !sense.isTwin({ ...twin, ts: ts(-120) }, qb.b, cfg),
    'sense: a twin needs 20+ characters of the first line inside a queue message of that sender, within the window');
  // two reports of one minute: the second is not lost; more than three are summed up, not dropped
  const stM = {};
  sense.collectEvents(conf, stM, nowS, pres, [], [{ ts: ts(10), agent: 'a', text: 'first', project: 'p' }], null, null, {}, cfg);
  const same = [{ ts: ts(10), agent: 'a', text: 'first', project: 'p' }, { ts: ts(10), agent: 'a', text: 'second of the same minute', project: 'p' }];
  const rM = sense.collectEvents(conf, stM, nowS + 60, pres, [], same, null, null, {}, cfg);
  ok(rM.ev.filter(e => e[0].startsWith('rep:a:')).length === 1 && rM.ev.some(e => /second of the same minute/.test(e[2])),
    'sense: a second report in the minute of the mark wakes the head, the one already seen does not');
  const many = [1, 2, 3, 4, 5].map(i => ({ ts: ts(-10 - i), agent: 'a', text: 'report number ' + i, project: 'p' }));
  const rN = sense.collectEvents(conf, stM, nowS + 120, pres, [], [...same, ...many], null, null, {}, cfg);
  ok(rN.ev.filter(e => e[0].startsWith('rep:a:') && !e[0].includes(':more:')).length === 3 && rN.ev.some(e => e[0].startsWith('rep:a:more:') && /2 MORE REPORTS/.test(e[2])),
    'sense: beyond three reports the rest is one line saying how many, never silently dropped');
  // The reflection ends the turn's one report (prompts/meta/fragments/reflect.md), and the journal
  // joins a report's lines with " · ". Both that and the old leading form are read.
  const RF = 'REFLECT\ngoal: build the package\nresult: partial\nobstacle: permissions — read refused, 3 attempts\ninstead: check the path first\nrule: none';
  const sTrail = sense.splitReflect('checked the build: make pkg, exit 2\nNEXT: ask the head\n' + RF);
  ok(sTrail.body === 'checked the build: make pkg, exit 2\nNEXT: ask the head' && sTrail.reflect === RF,
    'sense: a trailing REFLECT block is split off the report body');
  const joined = 'checked the build: make pkg, exit 2 · ' + RF.split('\n').join(' · ');
  const sJoin = sense.splitReflect(joined);
  ok(sJoin.body === 'checked the build: make pkg, exit 2' && /^REFLECT · goal: .* · rule: none$/.test(sJoin.reflect),
    `sense: the journal form, lines joined with " · ", is split the same way (body ${JSON.stringify(sJoin.body)})`);
  ok(sense.splitReflect(RF).body === '' && sense.splitReflect(RF).reflect === RF, 'sense: a report that is only a reflection (the old separate form) is all reflection');
  ok(sense.splitReflect('NOTE: REFLECT on this later, the build is red').reflect === '' &&
    sense.splitReflect('REFLECT on the build tomorrow\nexit 2').reflect === '',
    'sense: REFLECT as a word in prose, with no result:/obstacle: after it, is not a reflection');
  const longBody = 'line of the report body, measured and long. '.repeat(40);
  const ex = sense.reportExcerpt(longBody + '\n' + RF);
  ok(ex.length <= 700 && ex.endsWith(RF) && ex.startsWith('line of the report body') && ex.includes('…'),
    `sense: a long report keeps its trailing reflection whole in the head's excerpt and cuts the body instead (${ex.length} chars)`);
  ok(sense.reportExcerpt(longBody) === longBody.slice(0, 700), 'sense: a report without a reflection is cut as before, the first 700 chars');
  const stR = {};
  sense.collectEvents(conf, stR, nowS, pres, [], [{ ts: ts(10), agent: 'a', text: 'mark', project: 'p' }], null, null, {}, cfg);
  const rR = sense.collectEvents(conf, stR, nowS + 60, pres, [], [{ ts: ts(-1), agent: 'a', text: longBody + ' · ' + RF.split('\n').join(' · '), project: 'p' }], null, null, {}, cfg);
  ok(rR.ev.some(e => e[0].startsWith('rep:a:') && /WORKER REPORT a .* · REFLECT · goal: build the package · result: partial .* · rule: none$/.test(e[2])),
    'sense: the WORKER REPORT the head is woken with carries the reflection that ends a long journaled report');
  const fresh = (p) => ({ ...p, last_seen: ts(-64) });   // still heartbeating an hour later
  const pres4 = { a: fresh(pres.a), b: fresh(pres.b) };
  st.waiting.a = nowS + 200;   // a pass after its report saw it waiting again
  const r4 = sense.collectEvents(conf, st, nowS + 3900, pres4, [], ents2, null, null, {}, cfg);
  ok(r4.esc.some(t => /WORKER IDLE: a/.test(t)) && r4.ev.some(e => e[0] === 'idle:a' && /reminder/.test(e[2])),
    'sense: an event still standing is reminded to the head and, after an hour, escalated to the fleet');
  const stD = {};
  const deadP = { a: W({ agent: 'a', last_seen: ts(60) }), b: null };
  sense.collectEvents(conf, stD, nowS, deadP, [], [], null, null, {}, cfg);
  const rD = sense.collectEvents(conf, stD, nowS + 1900, deadP, [], [], null, null, {}, cfg);
  ok(!rD.ev.length && rD.esc.length === 2, 'sense: a worker that is not running goes to the fleet, never to the head');
  const rO = sense.collectEvents(conf, { waiting: { a: nowS - 20 * 60 } }, nowS, presI, [{ id: 't1', assignee: 'a', status: 'open' }, { id: 't2', assignee: 'a', status: 'in_progress' }, { id: 't3', assignee: 'a', status: 'done' }], [], null, null, {}, cfg);
  ok(/open on it: t1, t2\./.test(rO.ev[0][2]), 'sense: a task in progress is still open work on the worker; a done one is not');
  const stB = { wakes: [nowS - 10, nowS - 20, nowS - 30, nowS - 40] };
  ok(!sense.budgetOk(stB, nowS, false, cfg) && sense.budgetOk(stB, nowS, true, cfg), 'sense: past the hourly budget only critical events wake the head');

  // branches: a real repo, a review clone, a task branch
  const G = mktmp();
  const sh = (c, cwd) => execSync(c, { cwd, stdio: 'pipe', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }).toString();
  sh('git init -q --bare canon.git', G);
  sh(`git clone -q ${G}/canon.git work`, G);
  sh('git checkout -q -b main && echo a > a.txt && git add a.txt && git commit -q -m base && git push -q origin main', path.join(G, 'work'));
  sh('git checkout -q -b task/feat && echo b > b.txt && git add b.txt && git commit -q -m "feat: b" && git push -q origin task/feat', path.join(G, 'work'));
  sh(`git clone -q ${G}/canon.git review`, G);
  core.runResourceSet({ slug: 'h1', type: 'role', attrs: { rank: 'head', project: 'p', repo: path.join(G, 'canon.git'), base: 'main', review: path.join(G, 'review') }, by: 'dev-t' });
  core.runResourceSet({ slug: 'w1', type: 'role', attrs: { rank: 'worker', project: 'p' }, edges: { head: ['h1'] }, by: 'dev-t' });
  // before any pattern is declared: a check with nothing to check with is not a pass
  const [okn, txtn] = sense.checkBranch(sense.senseConf('h1'), 'task/feat');
  ok(okn === false && /FAIL no private patterns declared/.test(txtn), 'sense: with no private patterns declared, a branch fails the checklist — nothing was checked, so nothing passes');
  ok(core.runLint().findings.some(f => f.id === 'private-check-undeclared' && f.role === 'h1'), 'lint: a head that accepts branches of a repo with no private patterns is a finding');
  // a pattern that does not compile is dropped by the sensor, so it does not count as declared
  fs.writeFileSync(path.join(SN, 'sense.json'), JSON.stringify({ private: ['secret-host-[0-9'] }));
  ok(core.runLint().findings.some(f => f.id === 'private-check-undeclared' && f.role === 'h1'), 'lint: a private pattern that is not a valid regex is not a declared one');
  fs.writeFileSync(path.join(SN, 'sense.json'), JSON.stringify({ private: ['secret-host-[0-9]+'] }));
  ok(!core.runLint().findings.some(f => f.id === 'private-check-undeclared'), 'lint: and declaring them in sense.json clears it');
  const sc = sense.senseConf('h1');
  ok(sc && sc.workers.join(',') === 'w1' && Object.keys(sense.remoteBranches(sc.repo)).join(',') === 'task/feat', 'sense: the head\'s repo and workers come from the registry; task branches are listed');
  const [okc, txt] = sense.checkBranch(sc, 'task/feat');
  ok(okc === true && /commits: 1/.test(txt) && /nothing private/.test(txt), 'sense: a clean branch on the current base passes the checklist');
  sh('git checkout -q task/feat && echo "see secret-host-7" > c.txt && git add c.txt && git commit -q -m leak && git push -q origin task/feat', path.join(G, 'work'));
  const [okp, txtp] = sense.checkBranch(sc, 'task/feat');
  ok(okp === false && /PRIVATE/.test(txtp), 'sense: a branch carrying a declared private pattern fails, the pattern coming from the hub, not the code');
  const rej = sense.runSenseVerdict('h1', 'task/feat', 'reject', 'drop c.txt');
  ok(rej.code === 0 && rej.worker === 'w1' && core.journalSinceMs(0).some(e => e.kind === 'decision' && /^REJECT [0-9a-f]{40} task\/feat/.test(e.text)),
    'sense: a verdict is written to the journal as a decision and the order goes to the branch\'s worker');
  const acc = sense.runSenseVerdict('h1', 'task/feat', 'accept', 'looks fine');
  ok(acc.code === 1 && /REFUSED/.test(acc.text), 'sense: accept is refused for a branch that fails the checklist');
  const ev1 = sense.runSenseEvents('h1', { nowS: Date.now() / 1000 });
  ok(ev1.code === 1 || ev1.events.every(e => !e.key.startsWith('br:task/feat')), 'sense: a branch already decided at this sha is not raised again');
  fs.rmSync(path.join(SN, '.sense'), { recursive: true, force: true });
  const evF = sense.runSenseEvents('h1', { nowS: Date.now() / 1000 });
  ok(evF.events.every(e => !e.key.startsWith('br:task/feat')), 'sense: a fresh sensor state does not re-raise a branch the journal already has a verdict for at that sha');
  sh('git checkout -q task/feat && git rm -q c.txt && git commit -q -m unleak && git push -q origin task/feat', path.join(G, 'work'));
  const ev2 = sense.runSenseEvents('h1', { nowS: Date.now() / 1000 + 5 });
  ok(ev2.code === 0 && ev2.events.some(e => e.key.startsWith('br:task/feat:')) && /hub sense h1 verdict/.test(ev2.text),
    'sense: a new push to the branch is an event, and the text says how to decide it');
  // one change handed in under two names, and one already in the base under another commit
  const D = sense.duplicateBranches({ 'task/a': 'p1', 'task/b': 'p1', 'task/c': 'p2', 'task/d': null }, new Set(['task/e']));
  ok(D['task/b'] && D['task/b'].of === 'task/a' && !D['task/a'] && !D['task/c'] && !D['task/d'] && D['task/e'].base,
    'duplicates: of two branches with one patch-id the first is kept and the other is its duplicate; a branch already in the base is one too');
  sh('git checkout -q main && git checkout -q -b task/feat-again && echo dd > d.txt && git add d.txt && git commit -q -m "d" && git push -q origin task/feat-again'
    + ' && git checkout -q main && git checkout -q -b task/feat-redo && echo dd > d.txt && git add d.txt && git commit -q -m "d, handed in again" && git push -q origin task/feat-redo'
    + ' && git checkout -q main && git checkout -q -b task/landed && echo ee > e.txt && git add e.txt && git commit -q -m "e" && git push -q origin task/landed'
    + ' && git checkout -q main && echo ee > e.txt && git add e.txt && git commit -q -m "e, cherry-picked" && git push -q origin main', path.join(G, 'work'));
  const evD = sense.runSenseEvents('h1', { nowS: Date.now() / 1000 + 10 });
  const dk = evD.events.map(e => e.key);
  ok(dk.some(k => k.startsWith('dup:task/feat-redo:')) && !dk.some(k => k.startsWith('dup:task/feat-again:'))
    && dk.some(k => k.startsWith('dup:task/landed:')) && !dk.some(k => /^br:task\/(feat-redo|landed):/.test(k))
    && /DUPLICATE BRANCH: task\/feat-redo .* the same change as task\/feat-again/.test(evD.text) && /git push origin --delete task\/landed/.test(evD.text),
    'duplicates: two branches with one patch-id: one is marked a duplicate, and a branch already in the base is listed to delete, neither raised for acceptance');
  const evD2 = sense.runSenseEvents('h1', { nowS: Date.now() / 1000 + 20 });
  ok(!evD2.events.some(e => e.key.startsWith('dup:')), 'duplicates: told once, not on every pass');
  const snap = sense.senseSnapshots();
  ok(snap.h1 && snap.h1.pending.some(k => k.startsWith('br:task/feat:')), 'sense: what the sensor raised is published for boards on every node');
  const cliR = run('sense h1 --json', { HUBD_DIR: SN, HUBD_TEAM_DIR: SN, HUBD_NODE: 'cedar' });
  ok(cliR.code === 1, `sense: the CLI keeps the loop contract — 1 when there is nothing new (got ${cliR.code})`);
  const cliE = run('sense nobody', { HUBD_DIR: SN, HUBD_TEAM_DIR: SN });
  ok(cliE.code >= 2, 'sense: a failure is never mistaken for "no events" (exit above 1)');

  /* A wake held back by the budget puts back everything the pass moved. The journal marks were put
   * back and the fingerprints of the mark's minute were not: the held-back report then counted as
   * seen, and the head never got it. */
  core.runResourceSet({ slug: 'h2', type: 'role', attrs: { rank: 'head', project: 'p2' }, by: 'dev-t' });
  core.runResourceSet({ slug: 'w2', type: 'role', attrs: { rank: 'worker', project: 'p2' }, edges: { head: ['h2'] }, by: 'dev-t' });
  core.runResourceSet({ slug: 'w3', type: 'role', attrs: { rank: 'worker', project: 'p2' }, edges: { head: ['h2'] }, by: 'dev-t' });
  core.runHeartbeat({ agent: 'w2', state: 'turn', turn: 1, turn_started: 'now' });
  const T = core.now();
  core.journalAppend({ ts: T, project: 'p2', agent: 'w2', kind: 'note', text: 'first report of the minute' });
  ok(sense.runSenseEvents('h2').code === 1, 'sense budget: the first pass only marks the journal');
  core.journalAppend({ ts: T, project: 'p2', agent: 'w2', kind: 'note', text: 'second report of the same minute' });
  const sp = path.join(sense.senseDir(), 'head.h2.json');
  const busy = JSON.parse(fs.readFileSync(sp, 'utf8'));
  const hBefore = JSON.stringify(busy.journal_h);
  busy.wakes = [1, 2, 3, 4].map(i => Date.now() / 1000 - i * 60);
  fs.writeFileSync(sp, JSON.stringify(busy));
  const held = sense.runSenseEvents('h2');
  const after = JSON.parse(fs.readFileSync(sp, 'utf8'));
  ok(held.code === 1 && JSON.stringify(after.journal_h) === hBefore && after.journal.w2 === busy.journal.w2,
    `sense budget: a held-back wake restores the journal mark AND the minute's fingerprints (${JSON.stringify(after.journal_h)})`);
  after.wakes = []; fs.writeFileSync(sp, JSON.stringify(after));
  const late = sense.runSenseEvents('h2');
  ok(late.code === 0 && /second report of the same minute/.test(late.text) && !/first report of the minute/.test(late.text),
    'sense budget: the held-back report arrives on the next pass, once');
  ok(sense.runSenseEvents('h2').code === 1, 'sense budget: and is not repeated after that');
  // escalations go to the file the monitor reads when HUBD_SENSE_ESCALATIONS names it
  const escLog = path.join(SN, 'monitor-escalations.log');
  process.env.HUBD_SENSE_ESCALATIONS = escLog;
  const dead = JSON.parse(fs.readFileSync(sp, 'utf8'));
  dead.pending['dead:w3'] = { first: Date.now() / 1000 - 2000, last: Date.now() / 1000 - 2000, esc: 0 };
  fs.writeFileSync(sp, JSON.stringify(dead));
  sense.runSenseEvents('h2');
  delete process.env.HUBD_SENSE_ESCALATIONS;
  ok(fs.existsSync(escLog) && /^\d+\th2\tworker w3 not running/m.test(fs.readFileSync(escLog, 'utf8')) && !fs.existsSync(path.join(sense.senseDir(), 'escalations.log')),
    'sense: escalations are appended to HUBD_SENSE_ESCALATIONS when set, in the line format a monitor reads, and nowhere else');
  // a directory that does not exist yet is created; one that cannot be is said so, not dropped
  const deadAgain = () => {
    const st = JSON.parse(fs.readFileSync(sp, 'utf8'));
    st.pending['dead:w3'] = { first: Date.now() / 1000 - 2000, last: Date.now() / 1000 - 2000, esc: 0 };
    fs.writeFileSync(sp, JSON.stringify(st));
  };
  const newDirLog = path.join(SN, 'not-yet', 'escalations.log');
  process.env.HUBD_SENSE_ESCALATIONS = newDirLog;
  deadAgain();
  const e1 = sense.runSenseEvents('h2');
  ok(fs.existsSync(newDirLog) && /worker w3 not running/.test(fs.readFileSync(newDirLog, 'utf8')) && !e1.unwritten.length,
    'sense: HUBD_SENSE_ESCALATIONS in a directory that did not exist — the directory is created and the escalation lands');
  const blocker = path.join(SN, 'a-file'); fs.writeFileSync(blocker, '');
  process.env.HUBD_SENSE_ESCALATIONS = path.join(blocker, 'escalations.log');
  deadAgain();
  const e2 = sense.runSenseEvents('h2');
  delete process.env.HUBD_SENSE_ESCALATIONS;
  ok(e2.unwritten.length && e2.unwritten.every(e => e2.escalations.includes(e)) && (!e2.text || /NOT escalated/.test(e2.text)),
    'sense: an escalation that cannot be written is returned as unwritten (and the turn text says NOT escalated), never silently lost');
  fs.rmSync(G, { recursive: true, force: true });
}
core.setHubBase(T0); core.ensureHubDirs();

// ── the head is told of its project's work nobody holds, not every pass ──
{
  const sense = await import(path.join(REPO, 'hub/lib/sense.mjs'));
  const cfg = { ...sense.SENSE_DEFAULTS, quietRe: [], privateRe: [] };
  const nowS = Date.parse('2026-05-01T12:00:00Z') / 1000;
  const ago = (min) => new Date((nowS - min * 60) * 1000).toISOString().slice(0, 16).replace('T', ' ');
  const conf = { head: 'h', project: 'p', repo: '', base: 'main', review: '', workers: [], idleMin: {}, cwd: {} };
  const tasks = [
    { id: 'u1', project: 'p', status: 'open', importance: 'high', assignee: null, created: ago(120), text: 'blocker' },
    { id: 'w1', project: 'p', status: 'open', importance: 'normal', assignee: 'a', created: ago(120), depends_on: ['u1'], text: 'waits' },
    { id: 'o1', project: 'other', status: 'open', importance: 'high', assignee: null, created: ago(120), text: 'not mine' },
  ];
  const st = {};
  const r1 = sense.collectEvents(conf, st, nowS, {}, tasks, [], null, null, {}, cfg);
  const keys = r1.ev.map(e => e[0]).sort().join();
  ok(keys === 'deadlock:w1,nobody:u1' && r1.ev.every(e => e[1] === false) && /NOBODY HOLDS: #u1/.test(r1.ev.map(e => e[2]).join('\n')),
    'sense: the head is woken for a high task of its project with no assignee and for a task waiting on it; another project\'s is not its');
  const r2 = sense.collectEvents(conf, st, nowS + 3600, {}, tasks, [], null, null, {}, cfg);
  ok(r2.ev.length === 0 && r2.esc.length === 0, 'sense: the same standing case does not wake the head again within hours, and is not escalated to the fleet');
  const r3 = sense.collectEvents(conf, st, nowS + cfg.nobodyRepeatS + 60, {}, tasks, [], null, null, {}, cfg);
  ok(r3.ev.length === 2 && r3.ev.every(e => /reminder/.test(e[2])), 'sense: after nobodyRepeatS it is said again, as a reminder');
  const fixed = tasks.map(t => t.id === 'u1' ? { ...t, assignee: 'b' } : t);
  sense.collectEvents(conf, st, nowS + cfg.nobodyRepeatS + 120, {}, fixed, [], null, null, {}, cfg);
  ok(!Object.keys(st.pending).some(k => /^(nobody|deadlock):/.test(k)), 'sense: once the task is given to someone, the case is gone from the sensor state');
}


// ── a worker's reflection stays on its machine and is joined back to its report for the head (task 387) ──
{
  const RH = mktmp(); core.setHubBase(RH); core.ensureHubDirs();
  core.runReport({ project: 'p9', agent: 'w9', text: 'built the package: exit 0\nREFLECT\ngoal: build it\nresult: done\nobstacle: none\ninstead: n/a\nrule: none' });
  core.runReport({ project: 'p9', agent: 'w8', text: '', reflect: { goal: 'take an order', result: 'no', obstacle: 'none', instead: 'wait for one', rule: 'none' } });
  const shared = core.journalTail('p9', 10);
  const senseM = await import(path.join(REPO, 'hub/lib/sense.mjs'));
  const win = senseM.journalWindow(1).filter(e => e.project === 'p9');
  ok(shared.length === 1 && !/REFLECT/.test(shared[0].text) &&
    win.some(e => e.agent === 'w9' && /^built the package: exit 0 · REFLECT · goal: build it · result: done/.test(e.text)) &&
    win.some(e => e.agent === 'w8' && /^REFLECT · goal: take an order/.test(e.text)),
    `sense: the shared journal holds the report without its reflection; the head's window on this node has both (${win.map(e => e.agent + ': ' + e.text.slice(0, 40)).join(' | ')})`);
  core.setHubBase(T0); core.ensureHubDirs();
}

done();
