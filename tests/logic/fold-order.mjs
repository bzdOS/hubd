// fold-order.mjs — a task made on one node and changed on another loses no change: within one
// minute, under either order of the node names, with a slow clock, and when two nodes change it in turn.
import fs from 'node:fs';
import path from 'node:path';
import { ok, mktmp, core, done } from './_h.mjs';

const T = '2026-01-01 10:00', NODE = core.JOURNAL_NODE || 'cedar';   // _h.mjs fixes HUBD_NODE to cedar
const add = (id, node, ts = T) => ({ ts, node, ev: 'add', id, t: { id, text: 'made ' + id, project: 'x', status: 'open' } });
const close = (id, node, ts = T, more = {}) => ({ ts, node, ev: 'set', id, patch: { status: 'done' }, ...more });
const log = (dir, node, rows) => fs.writeFileSync(path.join(dir, `tasks.${node}.events.jsonl`), rows.map(r => JSON.stringify(r) + '\n').join(''));
function hub(logs) {
  const dir = mktmp();
  core.setHubBase(dir); core.ensureHubDirs();
  for (const [node, rows] of Object.entries(logs)) log(dir, node, rows);
  return dir;
}
const state = () => core.foldTasks().tasks.map(t => `${t.id}=${t.status}`).sort().join(' ');

// ── a change is not dropped for sorting before its task's add ──
hub({ pine: [add('pine-1', 'pine')], bc: [close('pine-1', 'bc')] });
ok(state() === 'pine-1=done', `the editor's name sorts first: the close is kept (${state()})`);
hub({ bc: [add('bc-1', 'bc')], pine: [close('bc-1', 'pine')] });
ok(state() === 'bc-1=done', `the editor's name sorts last: the close is kept (${state()})`);
hub({ pine: [add('pine-1', 'pine')], zz: [close('pine-1', 'zz', '2026-01-01 09:00')] });
ok(state() === 'pine-1=done', `a clock an hour behind: the close is kept (${state()})`);
hub({ pine: [add('pine-1', 'pine'), add('pine-2', 'pine')],
  fir: [close('pine-2', 'pine', T, { keyed: 'origin' })] });
ok(state() === 'pine-1=open pine-2=done', `a close keyed to the origin, on line 1 of another log, waits for the add on line 2 (${state()})`);
hub({ pine: [add('pine-1', 'pine')],
  bc: [{ ts: T, node: 'pine', ev: 'attempt', id: 'pine-1', keyed: 'origin', aid: 'pine-1.1', a: { did: 'x', result: 'y' } }],
  aa: [close('pine-1', 'aa', '2026-01-01 09:00'), { ts: '2026-01-01 09:30', node: 'aa', ev: 'set', id: 'pine-1', patch: { status: 'open' } }] });
ok(state() === 'pine-1=open' && core.foldTasks().attempts['pine-1'].length === 1, `events that waited keep their own order (${state()})`);

// ── what must stay dropped ──
hub({ pine: [add('pine-1', 'pine'), { ts: '2026-01-01 10:01', node: 'pine', ev: 'del', id: 'pine-1' }], zz: [close('pine-1', 'zz', '2026-01-01 10:02'), close('nobody-9', 'zz')] });
ok(state() === '', `a change of a deleted task and of one nobody added makes no task (${state()})`);

// ── a device's board has more columns than open and done: no list loses its task ──
const says = (status, ts = T) => ({ ts, node: 'bc-dev00001', ev: 'set', id: 'pine-1', patch: { status } });
const seen = () => { const t = core.foldTasks().tasks[0]; return [t.status, t.state || '-', t.done || '-'].join(' '); };
for (const [word, want] of [['in_progress', 'open in_progress -'], ['blocked', 'open blocked -'],
  ['closed', `done closed ${T}`], ['done', `done - ${T}`], ['open', 'open - -']]) {
  hub({ pine: [add('pine-1', 'pine')], 'bc-dev00001': [says(word)] });
  ok(seen() === want, `a task a device calls "${word}" is read as ${want} (${seen()})`);
}
hub({ pine: [add('pine-1', 'pine')], 'bc-dev00001': [says('closed'), says('in_progress', '2026-01-01 10:05')] });
ok(seen() === 'open in_progress -', `reopened on the device: open, with no time of closing (${seen()})`);
hub({ pine: [add('pine-1', 'pine'), close('pine-1', 'pine', '2026-01-01 10:05')], 'bc-dev00001': [says('blocked')] });
ok(seen() === 'done - 2026-01-01 10:05', `closed here after the device called it blocked: done, the device's word is gone (${seen()})`);
hub({ pine: [add('pine-1', 'pine')], 'bc-dev00001': [says('blocked', core.now())] });
ok(!(core.runPresence({}).coverage || []).some(c => c.node === 'bc-dev00001'), 'a device is not a node whose registry is missing');

// ── the write side: this node changes what it has read, and the change wins on every node ──
const later = (last, clock) => core.stampAfter({ _origin: { node: 'pine', id: 'pine-1', last } }, clock);
ok(later({ ts: T, node: 'pine', file: 'pine' }, '2026-01-01 10:05') === '2026-01-01 10:05', 'a later clock is written as it is');
ok(later({ ts: T, node: 'pine', file: NODE }, T) === T, 'the same minute, the last change in this node\'s own log: the line number decides, the stamp stays');
ok(later({ ts: T, node: 'pine', file: 'pine' }, T) === '2026-01-01 10:01', 'the same minute, the last change in another log: the next minute');
ok(later({ ts: '2026-01-01 23:59', node: 'zz', file: 'zz' }, T) === '2026-01-02 00:00', 'another node\'s clock ahead: the minute after it, over midnight');
ok(later(undefined, T) === T, 'a cache folded before this rule: the clock');

const clock = core.now(), at = (m) => new Date(core.parseTs(clock).getTime() + m * 60000).toISOString().slice(0, 16).replace('T', ' ');
const dir = hub({ pine: [add('pine-1', 'pine', at(-5)), ...Array.from({ length: 9 }, () => ({ ts: at(2), node: 'pine', ev: 'set', id: 'pine-1', keyed: 'origin', patch: { text: 'theirs' } }))] });
core.rebuildTaskCache();
core.runTaskUpdate({ id: 'pine-1', text: 'ours, written after reading theirs', replace: true, by: 'test' });
core.runTaskUpdate({ id: 'pine-1', importance: 'high', by: 'test' });
const t = core.foldTasks().tasks[0];
ok(t.text === 'ours, written after reading theirs' && t.importance === 'high', `a change made after reading a node whose clock is ahead is not lost (${t.text}, ${t.importance})`);
const mine = fs.readFileSync(path.join(dir, `tasks.${NODE}.events.jsonl`), 'utf8').trim().split('\n').map(l => JSON.parse(l).ts);
ok(mine.length === 2 && mine[0] === mine[1] && mine[0] > at(2), `both of this node's changes stand in one minute, one minute after theirs (${mine.join(', ')})`);

// ── the fixture shared with the native runtime of a device: both folds must give the same answer ──
const shared = JSON.parse(fs.readFileSync(new URL('../fixtures/hub_fold.json', import.meta.url), 'utf8'));
const view = (tasks) => JSON.stringify(Object.keys(tasks).sort().map(id => [id, tasks[id].text, tasks[id].status]));
for (const c of shared.cases) {
  hub(c.logs);
  const got = view(Object.fromEntries(core.foldTasks().tasks.map(t => [String(t.id), t])));
  ok(got === view(c.tasks), `shared: ${c.name} (${got})`);
}
for (const c of shared.stamps) {
  const last = c.last && { ts: c.last.ts, node: c.last.node, file: c.last.log ?? null };
  const got = core.stampAfter({ _origin: { node: c.node, id: 'x', last } }, c.clock);
  ok(c.log === NODE && got === c.ts, `shared stamp: ${c.name} (${got})`);
}
done();
