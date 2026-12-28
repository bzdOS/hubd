// segments.mjs — an append-only file is a segment, not a lifetime (task 397). Git stores a whole new
// blob of a file on each commit that touches it: a node's day was 10.6 GB of new blobs for 21 MB of
// change. A node's own logs move aside under their month at HUBD_SEGMENT_BYTES; a card's history,
// which every node appends to, goes a file a day. Readers see one history either way.
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { ok, mktmp, core, done, REPO } from './_h.mjs';

process.env.HUBD_SEGMENT_BYTES = '4000';
const H = mktmp();
core.setHubBase(H); core.ensureHubDirs();
const node = core.JOURNAL_NODE;
const ls = (re) => fs.readdirSync(H).filter(f => re.test(f)).sort();

// task events: the live log moves aside, ids go on, the fold sees every task
const ids = [];
for (let i = 0; i < 40; i++) ids.push(core.runTaskAdd({ project: 'app', text: `task number ${i} ${'x'.repeat(80)}`, by: 'app-head' }).task.id);
const segs = ls(new RegExp(`^tasks\\.${node}-\\d{4}-\\d{2}(\\.\\d+)?\\.events\\.jsonl$`));
ok(segs.length >= 2, `task events: the log moved aside in segments (${segs.length}: ${segs.slice(0, 3).join(', ')})`);
ok(fs.statSync(path.join(H, `tasks.${node}.events.jsonl`)).size <= 4000 + 2000, 'task events: the live log stays about a segment');
ok(segs.every(f => fs.statSync(path.join(H, f)).size <= 4000 + 2000), 'task events: no segment is much over the cap');
ok(new Set(ids).size === 40, `task events: every id is new, across segments (${new Set(ids).size} of 40)`);
ok(core.loadTasks().tasks.filter(t => t.project === 'app').length === 40, 'task events: the fold reads every segment');
core.runTaskUpdate({ id: ids[0], status: 'done', why: 'the first task, closed after its add moved to a segment: checked', by: 'app-head' });
ok(core.runTaskGet({ id: ids[0] }).task.status === 'done', 'task events: a task whose add is in a segment still takes a change');
ok(core.taskEventNodeOf(`tasks.${node}-2026-12.3.events.jsonl`) === node && core.taskEventNodeOf(`tasks.${node}.events.jsonl`) === node, 'task events: a segment is its node\'s');

// journal: the same, under the same rule
for (let i = 0; i < 60; i++) core.journalAppend({ ts: core.now(), project: 'app', agent: 'a', kind: 'note', text: `entry ${i} ${'y'.repeat(80)}` });
const jsegs = ls(new RegExp(`^journal\\.${node}-\\d{4}-\\d{2}(\\.\\d+)?\\.jsonl$`));
ok(jsegs.length >= 2, `journal: moved aside in month segments (${jsegs.length})`);
ok([...core.journalEntries()].filter(e => /^entry \d+ /.test(e.text)).length === 60, 'journal: every entry still read');

// the session ledger: the same rule; a session taken in again is read in its newest version
{
  const sessions = await import(path.join(REPO, 'hub/lib/sessions.mjs'));
  const rowsFor = (i, tok) => [
    { table: 'session', row: { id: `s${i}`, parent_id: null, directory: '/w', time_created: 1e12 + i * 6e4, time_updated: 1e12 + i * 6e4 + tok, agent: 'worker-a',
      cost: 0, tokens_input: 0, tokens_output: 0, tokens_reasoning: 0, tokens_cache_read: 0, tokens_cache_write: 0 } },
    { table: 'message', row: { id: `m${i}`, session_id: `s${i}`, time_created: 1e12 + i * 6e4, data: JSON.stringify({ role: 'assistant', agent: 'worker-a', providerID: 'p', modelID: 'm' }) } },
    { table: 'part', row: { id: `p${i}`, message_id: `m${i}`, session_id: `s${i}`, time_created: 1e12 + i * 6e4,
      data: JSON.stringify({ type: 'step-finish', tokens: { input: tok, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }, cost: 0 }) } }];
  const R = path.join(mktmp(), 'rows.jsonl');
  for (let i = 0; i < 30; i++) {
    fs.writeFileSync(R, rowsFor(i, 10).map(r => JSON.stringify(r)).join('\n') + '\n');
    await sessions.runSessionsIngest({ rows: R, db: 'a' });
  }
  fs.writeFileSync(R, rowsFor(0, 99).map(r => JSON.stringify(r)).join('\n') + '\n');
  await sessions.runSessionsIngest({ rows: R, db: 'a' });
  const lsegs = ls(new RegExp(`^ledger\\.${node}-\\d{4}-\\d{2}(\\.\\d+)?\\.jsonl$`));
  const L = sessions.readLedger();
  ok(lsegs.length >= 2 && fs.statSync(path.join(H, `ledger.${node}.jsonl`)).size <= 4000 + 3000, `ledger: moved aside in month segments, the live file about a segment (${lsegs.length})`);
  ok(L.length === 30 && L.find(x => /s0$/.test(x.id)).t1 === 1e12 + 99, 'ledger: every session read across segments, a session taken in again in its newest version');
}

// a queue file: moved to the archive once read through and past the segment size; every block is
// delivered once, ids go on, and a file with a block unread stays where it is
{
  const queueLib = await import(path.join(REPO, 'hub/lib/queue.mjs'));
  const QR = mktmp();
  fs.mkdirSync(path.join(QR, 'queues'), { recursive: true }); fs.mkdirSync(path.join(QR, '.qstate'), { recursive: true });
  const send = (i) => queueLib.queueSend('w', `message ${String(i).padStart(3, '0')} ${'z'.repeat(300)}`, { from: 'alice', root: QR, node: 'n1' });
  const got = [];
  const read = async () => { const r = await queueLib.queueWait('w', { timeout: 0, root: QR }); if (r.changed) got.push(...[...r.text.matchAll(/message (\d{3})/g)].map(m => m[1])); };
  for (let i = 0; i < 30; i++) { send(i); await read(); }
  const arch = () => { try { return fs.readdirSync(path.join(QR, 'queues', 'archive')).filter(f => /\.queue\.md$/.test(f)); } catch { return []; } };
  const live = path.join(QR, 'queues', 'w.n1.queue.md');
  const ids = (t) => [...t.matchAll(/ · id (n1-\d+)/g)].map(m => m[1]);
  const allIds = [...arch().map(f => fs.readFileSync(path.join(QR, 'queues', 'archive', f), 'utf8')), fs.readFileSync(live, 'utf8')].flatMap(ids);
  ok(arch().length >= 2 && fs.statSync(live).size <= 4000 + 1000, `queue: a file read through moves to the archive past the segment size (${arch().length} archived)`);
  ok(got.length === 30 && new Set(got).size === 30, `queue: every block delivered once across the moves (${got.length}, ${new Set(got).size} distinct)`);
  ok(allIds.length === 30 && new Set(allIds).size === 30 && Math.max(...allIds.map(x => +x.split('-')[1])) - Math.min(...allIds.map(x => +x.split('-')[1])) === 29, 'queue: ids go on past a move, none taken twice');
  // what was read and not acked is still acked by its id, in the log beside its archived file
  const acksIn = (f) => { try { return fs.readFileSync(path.join(QR, 'queues', 'archive', f.replace(/\.queue\.md$/, '.acks')), 'utf8'); } catch { return ''; } };
  const liveAcks = () => fs.readFileSync(path.join(QR, 'queues', 'w.n1.acks'), 'utf8');
  const inFile = (f) => ids(fs.readFileSync(path.join(QR, 'queues', 'archive', f), 'utf8'))[0];
  const liveBefore = liveAcks();
  for (const f of arch()) queueLib.queueAck('w', inFile(f), { root: QR });
  ok(arch().every(f => acksIn(f).split('\n').filter(l => l.includes(`"${inFile(f)}"`) && l.includes('"acked"')).length === 1) && liveAcks() === liveBefore,
    `queue: a block of an archived file is acked by its id, in every archived file (${arch().length})`);
  queueLib.queueAck('w', inFile(arch()[0]), { root: QR });
  ok(acksIn(arch()[0]).split('\n').filter(l => l.includes('"acked"')).length === 1, 'queue: acking it again writes nothing');
  const says = (fn) => { try { fn(); return ''; } catch (e) { return e.message; } };
  const second = ids(fs.readFileSync(path.join(QR, 'queues', 'archive', arch()[0]), 'utf8'))[1];
  ok(/archived/.test(says(() => queueLib.queueDefer('w', second, '2h', { root: QR }))), 'queue: a block of an archived file cannot be put off, and the refusal says why');
  ok(/not found/.test(says(() => queueLib.queueAck('w', 'n1-9999', { root: QR }))) && /not found/.test(says(() => queueLib.queueAck('v', second, { root: QR }))),
    'queue: an id no file holds, or another role\'s, is still refused');
  const before = arch().length;
  for (let i = 30; i < 45; i++) send(i);
  ok(arch().length === before && fs.statSync(live).size > 4000, 'queue: a file with blocks unread is not moved, however large');
  await read();
  ok(got.length === 45 && new Set(got).size === 45, 'queue: and they are all read from it');
  // a fresh clone without the counter: ids still go on, the archive scanned
  fs.rmSync(path.join(QR, '.qstate', 'ids.n1'), { force: true });
  send(45);
  const last = ids(fs.readFileSync(live, 'utf8')).pop();
  ok(Number(last.split('-')[1]) > Math.max(...allIds.map(x => Number(x.split('-')[1]))), `queue: without its counter, a node's next id is past the archive's (${last})`);
}

// history: a file a day, read as one
const hist = path.join(H, 'projects', 'history');
fs.writeFileSync(path.join(hist, 'app.md'), '\n---\n### until 2026-11-30 00:00 (Facts — overflow past 10B, by x)\n- old line\n');
core.appendHistory('app', '\n---\n### until 2026-12-08 00:00 (Facts — overflow past 10B, by x)\n- new line\n');
const files = core.historyFiles('app').map(f => path.relative(H, f));
ok(files[0] === 'projects/history/app.md' && /^projects\/history\/app\/\d{4}-\d{2}-\d{2}\.md$/.test(files[1]), `history: the single file first, then a file a day (${files.join(', ')})`);

// the mesh-sync guard: a log moved aside is no lost line; a log cut short still is
{
  const R = mktmp();
  const g = (...a) => execSync(`git ${a.join(' ')}`, { cwd: R, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  g('init', '-q', '-b', 'main');
  const live = path.join(R, 'tasks.oak.events.jsonl');
  fs.writeFileSync(live, '{"ts":"2026-12-01 10:00","ev":"add","id":"oak-1"}\n');
  g('add', '-A'); g('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'one');
  const run = () => { try { execSync(`sh ${REPO}/scripts/mesh-sync.sh`, { env: { ...process.env, HUBD_DIR: R, HUBD_NODE: 'oak' }, stdio: 'pipe' }); return 0; } catch (e) { return e.status; } };
  fs.renameSync(live, path.join(R, 'tasks.oak-2026-12.events.jsonl'));
  fs.writeFileSync(live, '{"ts":"2026-12-02 10:00","ev":"add","id":"oak-2"}\n');
  ok(run() === 0 && /oak-1/.test(g('show', 'HEAD:tasks.oak-2026-12.events.jsonl')), 'mesh-sync: a task log moved aside whole syncs');
  fs.writeFileSync(live, '');
  ok(run() === 4, 'mesh-sync: a task log cut short is still refused (exit 4)');
}

// what a cut-off fetch leaves: a temporary pack two hours old goes, a fresh one (a live fetch's) stays
{
  const O = mktmp(), R = mktmp();
  execSync(`git init -q --bare -b main "${O}" && git clone -q "${O}" "${R}" 2>/dev/null`);
  fs.writeFileSync(path.join(R, 'journal.oak.jsonl'), '{"ts":"2026-12-01 10:00","kind":"note","text":"x"}\n');
  const pack = path.join(R, '.git', 'objects', 'pack');
  fs.mkdirSync(pack, { recursive: true });
  const old = path.join(pack, 'tmp_pack_old123'), fresh = path.join(pack, 'tmp_pack_new456');
  fs.writeFileSync(old, 'x'); fs.writeFileSync(fresh, 'x');
  const t = (Date.now() - 3 * 3600000) / 1000; fs.utimesSync(old, t, t);
  try { execSync(`sh ${REPO}/scripts/mesh-sync.sh`, { env: { ...process.env, HUBD_DIR: R, HUBD_NODE: 'oak' }, stdio: 'pipe' }); } catch {}
  ok(!fs.existsSync(old) && fs.existsSync(fresh), 'mesh-sync: a temporary pack older than two hours is removed, a fresh one kept');
}

// the fetch says what it has in plain order, whatever the hub's own config: with skipping set, a
// node's fetch passed over every commit the peer shared with it and got 194988 objects for 646 new
{
  const R = mktmp();
  execSync(`git init -q "${R}" && git -C "${R}" config fetch.negotiationAlgorithm skipping`);
  const src = fs.readFileSync(path.join(REPO, 'scripts', 'mesh-sync.sh'), 'utf8');
  const exp = src.split('\n').filter(l => /^export GIT_CONFIG_COUNT|^  GIT_CONFIG_KEY_[1-9]/.test(l)).map(l => l.replace(/\\$/, '')).join(' ');
  const seen = execSync(`sh -c '${exp.replace(/'/g, "'\\''")}\ngit -C "${R}" config fetch.negotiationAlgorithm'`, { encoding: 'utf8' }).trim();
  ok(seen === 'consecutive', `mesh-sync: its git reads fetch.negotiationAlgorithm=consecutive over the repository's skipping (${seen})`);
}

done();
