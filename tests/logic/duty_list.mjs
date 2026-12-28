import { ok, mktmp, cli, core, done, REPO } from './_h.mjs';
import path from 'node:path';
const D = await import(path.join(REPO, 'hub/lib/duty-list.mjs'));
const textMark = (t) => core ? t : t; // noop

const H = mktmp();
core.setHubBase(H); core.ensureHubDirs();
core.runCardSet({ project: 'app', digest: 'App project', by: 'hubd-dev' });

const t1 = core.runTaskAdd({ project: 'app', text: 'Unowned task', by: 'hubd-dev' }).task;
const t2 = core.runTaskAdd({ project: 'app', text: 'Owned ready task', assignee: 'app-dev', by: 'hubd-dev' }).task;
const t3 = core.runTaskAdd({ project: 'app', text: 'Blocked task', assignee: 'app-dev', depends_on: [t2.id], by: 'hubd-dev' }).task;

// list rows
const now = Date.parse('2026-12-28T12:00:00Z');
const r = D.dutyList(core.loadTasks().tasks.map(t => ({ ...t, lastMoved: t.created || '2026-12-28 12:00' })), [], now, { limit: 10 });
ok(r.total >= 3, `duty list has rows (${r.total})`);
const kinds = new Set(r.rows.map(x => x.kind));
ok(kinds.has('unowned'), 'unowned kind present');
ok(kinds.has('needs-links'), 'needs-links kind present');
const unowned = r.rows.find(x => x.kind === 'unowned' && String(x.id) === String(t1.id));
ok(unowned && /no assignee/.test(unowned.reason), 'unowned reason');
ok(unowned.outcomes.some(c => c.includes('task update')), 'unowned has outcome command');
const nl = r.rows.find(x => x.kind === 'needs-links' && String(x.id) === String(t1.id));
ok(nl && nl.outcomes.some(c => c.includes('hub task linked')), 'needs-links has linked command');


// linked clears needs-links for unchanged text
const env = { HUBD_DIR: H, HUBD_TEAM_DIR: H };
const linked = cli(['task', 'linked', t1.id, '--by', 'hubd-dev'], { env });
ok(linked.code === 0, `task linked exits 0 (${linked.code}) ${linked.out}${linked.err}`);
const r2 = D.dutyList(core.loadTasks().tasks.map(t => ({ ...t, lastMoved: t.created || '2026-12-28 12:00' })), [], now, { limit: 20 });
ok(!r2.rows.some(x => x.kind === 'needs-links' && String(x.id) === String(t1.id)), 'linked removes needs-links for unchanged text');

// text change makes links stale
core.runTaskUpdate({ id: t1.id, text: 'Unowned task changed', by: 'hubd-dev' });
const r3 = D.dutyList(core.loadTasks().tasks.map(t => ({ ...t, lastMoved: t.created || '2026-12-28 12:00' })), [], now, { limit: 20 });
ok(r3.rows.some(x => x.kind === 'needs-links' && String(x.id) === String(t1.id)), 'text change makes links stale');

// stuck: ready task, old movement
const old = '2026-12-20 12:00';
const tasksStuck = [{ id: 'x-1', project: 'app', status: 'open', assignee: 'a', text: 'stuck one', created: old, lastMoved: old, links: { mark: D ? null : null } }];
// give it reviewed links so only stuck shows
const P = await import(path.join(REPO, 'hub/lib/prep.mjs'));
tasksStuck[0].links = { mark: P.textMark(tasksStuck[0].text), by: 'h', ts: old };
const rs = D.dutyList(tasksStuck, [], now, { limit: 10 });
ok(rs.rows.some(x => x.kind === 'stuck' && x.id === 'x-1'), 'stuck row detected');
const stuck = rs.rows.find(x => x.kind === 'stuck');
ok(stuck.outcomes.length >= 3, 'stuck has outcome commands');

// mail age uses firstTs (not reset on forward)
const rm = D.dutyList([], [{ role: 'app', from: 'owner', owner: true, firstTs: '2026-12-28T10:00:00Z', ts: '2026-12-28T11:59:00Z', subject: 'hi' }], now, { limit: 10 });
ok(rm.rows[0].kind === 'mail' && rm.rows[0].age === '2h', `mail age from firstTs (${rm.rows[0] && rm.rows[0].age})`);

// CLI duty
const d1 = cli(['duty', '--json'], { env });
ok(d1.code === 0, `duty --json exits 0 (${d1.code}) ${d1.err}`);
const dj = JSON.parse(d1.out);
ok(typeof dj.total === 'number' && Array.isArray(dj.rows), 'duty --json shape');
ok(dj.counts && typeof dj.counts.needsLinks === 'number', 'duty counts present');
const d2 = cli(['duty', '--stats'], { env });
ok(d2.code === 0 && /duty:/.test(d2.out) && /oldest/.test(d2.out), `duty --stats (${d2.out.trim()})`);

done();
