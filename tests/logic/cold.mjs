// cold.mjs — the closed segments of the ledger moved into HUB/cold, the hub's second repository,
// with real mesh-sync runs between nodes: one that moves, one that has a cold clone and missed the
// move, one that knows nothing of cold. HUBD_TEST_OLD_SYNC names an older mesh-sync.sh for that last
// node; without it the node runs this one, which without cold/ takes the same path.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { ok, mktmp, cli, done, core, REPO } from './_h.mjs';

const SYNC = path.join(REPO, 'scripts/mesh-sync.sh');
const OLD_SYNC = process.env.HUBD_TEST_OLD_SYNC || SYNC;
const R = mktmp();
const env = { ...process.env, HOME: R, GIT_CONFIG_NOSYSTEM: '1' };
for (const k of Object.keys(env)) if (/^HUBD_|^PROJECT_HUB_DIR$/.test(k)) delete env[k];
const g = (dir, ...a) => execFileSync('git', ['-C', dir, ...a], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 1 << 28 }).trim();
const who = ['-c', 'user.name=t', '-c', 'user.email=t@t'];
const mirror = path.join(R, 'hub.git'), coldMirror = path.join(R, 'cold.git');
for (const d of [mirror, coldMirror]) execFileSync('git', ['init', '-q', '--bare', '-b', 'main', d], { env });

const seed = path.join(R, 'seed');
execFileSync('git', ['clone', '-q', mirror, seed], { env, stdio: 'ignore' });
fs.writeFileSync(path.join(seed, '.gitattributes'), 'journal.*.jsonl merge=union\n');
fs.writeFileSync(path.join(seed, '.gitignore'), '*.lock\n*.tmp.*\n.qstate/\n');
g(seed, 'add', '-A'); g(seed, ...who, 'commit', '-q', '-m', 'seed'); g(seed, 'push', '-q', 'origin', 'HEAD:main');

const node = (name) => { const d = path.join(R, name); execFileSync('git', ['clone', '-q', mirror, d], { env, stdio: 'ignore' }); return d; };
const sync = (d, script = SYNC) => {
  const r = spawnSync('sh', [script], { env: { ...env, HUBD_DIR: d, HUBD_NODE: path.basename(d) }, encoding: 'utf8' });
  return { code: r.status, out: r.stdout + r.stderr };
};
const hub = (d, ...a) => cli(a, { env: { ...env, HUBD_DIR: d, HUBD_NODE: path.basename(d) } });
// sessions as the ledger holds them, incompressible enough for a clone's size to show them
const session = (id, t = 1e12, v = 1) => JSON.stringify({ id, v, t0: t, t1: t, rd: 4, x: crypto.randomBytes(1500).toString('base64') }) + '\n';
const put = (d, name, ...ids) => fs.appendFileSync(path.join(d, name), ids.map(i => session(i)).join(''));
const many = (p, n) => Array.from({ length: n }, (_, i) => `${p}-${i}`);
const ledgerAll = (d) => fs.readdirSync(d).filter(f => /^ledger\..+\.jsonl$/.test(f)).sort();
const ledger = (d) => ledgerAll(d).filter(f => !f.endsWith('._moved.jsonl'));
const textOf = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '');
const rowsOf = (file) => textOf(file).split('\n').filter(Boolean).map(l => JSON.parse(l));
const inCold = (d) => ledger(path.join(d, 'cold'));
const atMirror = (repo, re) => g(repo, 'ls-tree', '--name-only', 'main').split('\n').filter(f => re.test(f) && !f.endsWith('._moved.jsonl'));
const atMirrorAll = (f) => g(mirror, 'ls-tree', '-r', '--name-only', 'main').split('\n').includes(f);
const sessionsOf = async (d) => {
  core.setHubBase(d);
  const { readLedger } = await import(path.join(REPO, 'hub/lib/sessions.mjs'));
  return readLedger().map(s => s.id).sort().join(' ');
};
const shallowBytes = () => {
  const d = path.join(mktmp(), 'device');
  execFileSync('git', ['clone', '-q', '--depth', '1', '--branch', 'main', 'file://' + mirror, d], { env, stdio: 'ignore' });
  return +/size-pack: (\d+)/.exec(g(d, 'count-objects', '-v'))[1] * 1024;
};

const oak = node('oak');
put(oak, 'ledger.oak-2026-10.jsonl', ...many('oak-a', 60));
put(oak, 'ledger.oak-2026-11.jsonl', ...many('oak-b', 60));
put(oak, 'ledger.oak.jsonl', 'oak-live');
ok(sync(oak).code === 0, 'a hub with a ledger in segments is synced');
const elm = node('elm'), fir = node('fir');
put(fir, 'ledger.fir-2026-11.jsonl', ...many('fir-a', 30));
ok(sync(fir, OLD_SYNC).code === 0 && sync(oak).code === 0 && sync(elm).code === 0, 'three nodes hold the same ledger');
const all = await sessionsOf(oak);
const before = shallowBytes();

let r = hub(oak, 'cold', 'move', '--apply');
ok(r.code !== 0 && /cold init/.test(r.out) && ledger(oak).length === 4, 'without a cold repository nothing moves');
r = hub(oak, 'cold', 'init', coldMirror);
ok(r.code === 0 && /created/.test(r.out), `cold init makes it and sends it to its mirror (${r.out.trim()})`);
r = hub(elm, 'cold', 'init', coldMirror);
ok(r.code === 0 && /cloned/.test(r.out), 'a second node clones it');
r = hub(oak, 'cold', 'move');
ok(r.code === 0 && /dry run/.test(r.out) && ledger(oak).length === 4 && !inCold(oak).length, 'without --apply the move only lists');
r = hub(oak, 'cold', 'move', '--days', '100000', '--apply');
ok(r.code === 0 && /nothing to move/.test(r.out), 'a segment younger than --days stays');

// a copy that is not what it says it is: refused, nothing removed
const planned = JSON.parse(hub(oak, 'cold', 'move', '--json').out).files;
fs.writeFileSync(path.join(oak, 'cold', planned[0].to), 'not the segment\n');
r = hub(oak, 'cold', 'move', '--apply');
ok(r.code !== 0 && /nothing moved/.test(r.out) && ledger(oak).length === 4, `a file in cold with other contents: refused (${r.out.trim()})`);
fs.rmSync(path.join(oak, 'cold', planned[0].to));
// stopped halfway: one segment copied and not committed, still in the hub
fs.copyFileSync(path.join(oak, planned[1].file), path.join(oak, 'cold', planned[1].to));
ok(await sessionsOf(oak) === all, 'a segment in both places is read once');

r = hub(oak, 'cold', 'move', '--apply');
const n = /(\d+) lines before = (\d+) lines/.exec(r.out);
ok(r.code === 0 && n && n[1] === '151' && n[2] === '151', `the move says the ledger before and after plus cold is the same (${r.out.trim().split('\n').slice(-2)[0]})`);
ok(ledger(oak).join() === 'ledger.oak.jsonl' && inCold(oak).length === 3, 'the closed segments are in cold, the live file stays');
ok(await sessionsOf(oak) === all, 'and the ledger reads the same');
const stubs = rowsOf(path.join(oak, 'ledger.oak._moved.jsonl'));
ok(stubs.length === 150 && stubs.every(s => s.v === 1 && s.rd === 4 && s.t0 === 1e12 && !s.log.length && !s.x), `one stub per session that left (${stubs.length})`);
const whole1 = (await import(path.join(REPO, 'hub/lib/sessions.mjs'))).readLedger().find(s => s.id === 'oak-a-0');
ok(!!whole1.x && !whole1.log, 'at an equal version the row in cold is the one read, not the stub');

// cold's mirror away: the removal does not leave the node, and nothing is put back
fs.renameSync(coldMirror, coldMirror + '.away');
r = sync(oak);
ok(r.code === 9 && /COLD NOT SYNCED/.test(r.out) && /waiting/.test(r.out), `cold's mirror unreachable: exit 9 and the removal waits (${r.code})`);
ok(atMirror(mirror, /^ledger\./).length === 4 && ledger(oak).length === 1, 'the hub\'s mirror still holds the segments, this node keeps them moved');
fs.writeFileSync(path.join(fir, 'note.md'), 'from a peer\n');
ok(sync(fir, OLD_SYNC).code === 0, 'a peer pushes while the removal waits');
r = sync(oak);
ok(r.code === 9 && fs.existsSync(path.join(oak, 'note.md')) && ledger(oak).length === 1 && atMirror(mirror, /^ledger\./).length === 4, `the waiting node takes it and its removal still waits (${r.code})`);
fs.renameSync(coldMirror + '.away', coldMirror);
r = sync(oak);
ok(r.code === 0 && atMirror(mirror, /^ledger\./).join() === 'ledger.oak.jsonl' && atMirror(coldMirror, /^ledger\./).length === 3, `the next run sends cold, then the removal (${r.out.trim().split('\n').pop()})`);
ok(atMirror(mirror, /^cold\.json$/).length === 1 && !atMirror(mirror, /^cold$/).length, 'the marker travels, cold/ does not enter the hub');
const after = shallowBytes();
ok(before - after > 150000, `a clone of the last state only is lighter by what left (${before} -> ${after} bytes)`);

// the node that missed the move: it has writes of its own, made before it heard of it
put(elm, 'ledger.elm.jsonl', 'elm-late');
r = sync(elm);
ok(r.code === 0 && ledger(elm).join() === 'ledger.elm.jsonl,ledger.oak.jsonl' && inCold(elm).length === 3, `a node that missed the move takes it (${r.out.trim().split('\n').pop()})`);
ok((await sessionsOf(elm)).includes('oak-a-0') && (await sessionsOf(elm)).includes('fir-a-29'), 'and reads the whole ledger');

// the node that knows nothing of cold
r = sync(fir, OLD_SYNC);
ok(r.code === 0 && ledger(fir).join() === 'ledger.elm.jsonl,ledger.oak.jsonl' && !/healed|REFUSED/.test(r.out), `a node without cold takes the removal as any merge (${r.code})`);
const rows = path.join(R, 'rows.jsonl'); fs.writeFileSync(rows, '');
r = hub(fir, 'sessions', 'ingest', '--rows', rows);
ok(r.code !== 0 && /cold init/.test(r.out), 'and its ingest is refused until it has a cold clone');
// it closes a segment under a name that already left, with other lines
put(fir, 'ledger.fir-2026-11.jsonl', ...many('fir-b', 5));
ok(sync(fir, OLD_SYNC).code === 0 && sync(oak).code === 0, 'a new segment under a name already moved travels as any file');
r = hub(oak, 'cold', 'move', '--apply');
ok(r.code === 0 && sync(oak).code === 0 && atMirror(coldMirror, /^ledger\.fir-/).length === 2, 'and moves beside the first, neither over the other');
ok((await sessionsOf(oak)).split(' ').filter(i => i.startsWith('fir-')).length === 35, 'every session of both is read');

// removals that are no move
put(oak, 'ledger.oak-2026-12.jsonl', 'oak-new');
ok(sync(oak).code === 0, 'a segment not yet moved');
fs.rmSync(path.join(oak, 'ledger.oak-2026-12.jsonl'));
r = sync(oak);
ok(r.code === 0 && /healed/.test(r.out) && fs.existsSync(path.join(oak, 'ledger.oak-2026-12.jsonl')), 'removed by hand, its lines not in cold: put back');
// cold holding the same lines under another node's name is not this node's cold
fs.copyFileSync(path.join(oak, 'ledger.oak-2026-12.jsonl'), path.join(oak, 'cold', 'ledger.elm-2026-12.jsonl'));
fs.rmSync(path.join(oak, 'ledger.oak-2026-12.jsonl'));
r = sync(oak);
ok(fs.existsSync(path.join(oak, 'ledger.oak-2026-12.jsonl')), 'lines under another node\'s name in cold: put back');
// the same lines, gathered with others in one file of the same node: found by content
const merged = fs.readFileSync(path.join(oak, 'ledger.oak-2026-12.jsonl'), 'utf8') + session('oak-other');
fs.writeFileSync(path.join(oak, 'cold', 'ledger.oak-2026-12.gathered.jsonl'), merged);
fs.rmSync(path.join(oak, 'ledger.oak-2026-12.jsonl'));
r = sync(oak);
ok(r.code === 0 && !fs.existsSync(path.join(oak, 'ledger.oak-2026-12.jsonl')) && !atMirror(mirror, /2026-12/).length, `lines of the same node in cold, under any name: a move (${r.code})`);

// cold's files are never rewritten
const some = path.join(oak, 'cold', inCold(oak).find(f => f.startsWith('ledger.oak-2026-10')));
const whole = fs.readFileSync(some, 'utf8');
fs.writeFileSync(some, whole.slice(0, 100));
r = sync(oak);
ok(r.code === 0 && fs.readFileSync(some, 'utf8') === whole, 'a file changed in cold is put back');
fs.rmSync(some);
r = sync(oak);
ok(r.code === 0 && fs.readFileSync(some, 'utf8') === whole, 'and a removed one too');

// the rest of the history: closed journal segments, the past of the cards, queues read to their end
{
  const day = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
  const old = day(40), late = day(3), entry = (n, text) => JSON.stringify({ ts: `${day(n)} 10:00`, node: 'oak', project: 'p', kind: 'note', text }) + '\n';
  const write = (d, f, text) => { fs.mkdirSync(path.dirname(path.join(d, f)), { recursive: true }); fs.writeFileSync(path.join(d, f), text); };
  const files = {
    [`journal.oak-${old.slice(0, 7)}.jsonl`]: entry(41, 'an old line') + entry(40, 'another'), 'journal.oak-2026-09.7.jsonl': entry(3, 'closed three days ago'), 'journal.oak.jsonl': entry(0, 'now'),
    'projects/history/p.md': 'the first past\n', [`projects/history/p/${old}.md`]: 'an old page\n', [`projects/history/p/${late}.md`]: 'a late page\n',
    'queues/archive/w.oak.queue.md': `## ${old} 10:00 · from h · id oak-77\ndo it\n`, 'queues/archive/w.oak.acks': `oak-77 delivered ${old} 10:01\n`,
    'queues/archive/w.oak.2.queue.md': `## ${late} 10:00 · from h · id oak-78\nand this\n`,
  };
  for (const [f, text] of Object.entries(files)) write(oak, f, text);
  ok(sync(oak).code === 0 && sync(elm).code === 0 && sync(fir, OLD_SYNC).code === 0, 'three nodes hold the same history');
  const read = async (d) => {
    core.setHubBase(d);
    const { journalEntries } = await import(path.join(REPO, 'hub/lib/core/journal-read.mjs'));
    const { historyFiles } = await import(path.join(REPO, 'hub/lib/base/fs.mjs'));
    return JSON.stringify([[...journalEntries()].map(e => e.text).filter(t => /old line|another|days ago|now/.test(t)).sort(), historyFiles('p').map(textOf)]);
  };
  const was = await read(oak);
  ok(hub(oak, 'cold', 'move', '--kind', 'letters').code !== 0, 'a kind there is not: refused');
  r = hub(oak, 'cold', 'move', '--json');
  ok(!JSON.parse(r.out).files.some(f => f.kind !== 'ledger'), 'unasked, only what this hub moves already');
  r = hub(oak, 'cold', 'status', '--json');
  const plan = JSON.parse(r.out).files.filter(f => f.kind !== 'ledger').map(f => f.file).sort();
  ok(plan.join() === [`journal.oak-${old.slice(0, 7)}.jsonl`, 'projects/history/p.md', `projects/history/p/${old}.md`, 'queues/archive/w.oak.acks', 'queues/archive/w.oak.queue.md'].join(), `what is closed for two weeks and nothing younger (${plan.join()})`);
  // stopped halfway: in both places
  const half = JSON.parse(r.out).files.find(f => f.file === `projects/history/p/${old}.md`);
  write(path.join(oak, 'cold'), half.to, files[half.file]);
  ok(await read(oak) === was, 'a page in both places is read once');
  r = hub(oak, 'cold', 'move', '--kind', 'journal,history,queues', '--apply');
  ok(r.code === 0 && /moved 5 file/.test(r.out) && plan.every(f => !fs.existsSync(path.join(oak, f))), `they leave the hub (${r.out.trim().split('\n').slice(-2)[0]})`);
  ok(await read(oak) === was, 'and are read as before, in the same order');
  ok(JSON.parse(textOf(path.join(oak, 'cold.json'))).moved.join() === 'ledger,journal,history,queues', 'the hub says which kinds it moves');
  r = hub(oak, 'queue', 'ack', 'w', 'oak-77');
  ok(r.code === 0 && /"id":"oak-77","status":"acked"/.test(textOf(path.join(oak, 'queues/archive/w.oak.acks'))), 'a letter there is still acked by its id, beside its old place');
  const { archiveQueueFile } = await import(path.join(REPO, 'hub/lib/queue/files.mjs'));
  write(oak, 'queues/w.oak.queue.md', `## ${late} 11:00 \u00b7 from h \u00b7 id oak-79\nnext\n`);
  ok(path.basename(archiveQueueFile(oak, 'w.oak.queue.md')) === 'w.oak.3.queue.md', 'the next queue archived does not take the name of one in cold');
  fs.renameSync(coldMirror, coldMirror + '.away');
  r = sync(oak);
  ok(r.code === 9 && plan.filter(f => !f.endsWith('.acks')).every(f => atMirrorAll(f)), `cold's mirror unreachable: the removals wait (${r.code})`);
  fs.renameSync(coldMirror + '.away', coldMirror);
  // a node that was away wrote in a page that has left
  write(fir, `projects/history/p/${old}.md`, files[`projects/history/p/${old}.md`] + 'said while away\n');
  g(fir, 'add', '-A'); g(fir, ...who, 'commit', '-q', '-m', 'away');
  r = sync(oak);
  ok(r.code === 0 && !plan.filter(f => !f.endsWith('.acks')).some(atMirrorAll), `the next run sends cold, then the removals (${r.code})`);
  r = sync(elm);
  ok(r.code === 0 && await read(elm) === was, `a node that missed the move reads the same (${r.code})`);
  r = sync(fir);
  ok(r.code === 0 && /said while away/.test(textOf(path.join(fir, `projects/history/p/${old}.md`))), `a page written in after it left is kept, and the sync goes on (${r.code} ${r.out.trim().split('\n').pop()})`);
  ok(sync(oak).code === 0 && /an old page.*said while away/.test(await read(oak)), 'and the others read both');
  // a page nobody moved is a person's to remove
  fs.rmSync(path.join(oak, `projects/history/p/${late}.md`));
  ok(sync(oak).code === 0 && !atMirrorAll(`projects/history/p/${late}.md`), 'a page removed by hand is removed');
}

// a hub with no mirror: the move commits the removal itself; hub gc takes it by age
const solo = path.join(mktmp(), 'solo');
execFileSync('git', ['init', '-q', '-b', 'main', solo], { env });
put(solo, 'ledger.solo-2026-10.jsonl', ...many('s', 3));
g(solo, 'add', '-A'); g(solo, ...who, 'commit', '-q', '-m', 'seed');
put(solo, 'ledger.solo-2026-11.jsonl', 's-uncommitted');
ok(hub(solo, 'cold', 'init').code === 0, 'cold without a mirror');
r = hub(solo, 'gc', '--apply', '--by', 'tester');
ok(r.code === 0 && inCold(solo).length === 1 && ledger(solo).join() === 'ledger.solo-2026-11.jsonl', `hub gc moves old committed segments, an uncommitted one waits (${r.code})`);
ok(g(solo, 'status', '--porcelain', '--', 'ledger.solo-2026-10.jsonl') === '' && g(solo, 'ls-files', 'ledger.solo-2026-10.jsonl') === '', 'and commits the removal');

// an ingest of a hubd from before cold, the whole installed package, on a node with no cold clone
const oldHub = [process.env.HUBD_TEST_OLD_HUBD, path.join(path.dirname(process.execPath), '../lib/node_modules/@bzdos/hubd'), '/usr/local/lib/node_modules/@bzdos/hubd']
  .find(d => d && fs.existsSync(path.join(d, 'hub/cli.mjs')) && !fs.existsSync(path.join(d, 'hub/lib/cold.mjs')));
if (oldHub) {
  const d = mktmp();
  const at = (cli_, ...a) => spawnSync(process.execPath, [path.join(cli_, 'hub/cli.mjs'), ...a], { env: { ...env, HOME: d, HUBD_DIR: path.join(d, 'hub'), HUBD_NODE: 'ash' }, encoding: 'utf8' });
  execFileSync('git', ['init', '-q', '-b', 'main', path.join(d, 'hub')], { env });
  const lines = [];
  for (let i = 0; i < 6; i++) {
    const t = 1.79e12 + i * 60000;
    lines.push({ table: 'session', row: { id: `s${i}`, time_created: t, time_updated: t + 9, directory: '/w', agent: 'worker' } },
      { table: 'message', row: { id: `m${i}`, session_id: `s${i}`, time_created: t, data: JSON.stringify({ role: 'assistant', modelID: 'm', providerID: 'p' }) } },
      { table: 'part', row: { id: `p${i}`, message_id: `m${i}`, session_id: `s${i}`, time_created: t, data: JSON.stringify({ type: 'step-finish', tokens: { input: 100, output: 10 }, cost: 0.001 }) } });
  }
  const client = path.join(d, 'client.jsonl');
  fs.writeFileSync(client, lines.map(l => JSON.stringify(l)).join('\n') + '\n');
  const ingest = () => at(oldHub, 'sessions', 'ingest', '--rows', client, '--db', 'a');
  ok(ingest().status === 0, 'the old package takes six sessions in');
  const hubDir = path.join(d, 'hub');
  fs.renameSync(path.join(hubDir, 'ledger.ash.jsonl'), path.join(hubDir, 'ledger.ash-2026-10.jsonl'));
  g(hubDir, 'add', '-A'); g(hubDir, ...who, 'commit', '-q', '-m', 'seed');
  at(REPO, 'cold', 'init'); at(REPO, 'cold', 'move', '--apply');
  fs.rmSync(path.join(hubDir, 'cold'), { recursive: true });
  ok(ledger(hubDir).length === 0, 'its sessions have left, as on a node that only syncs');
  const stubBytes = textOf(path.join(hubDir, 'ledger.ash._moved.jsonl'));
  const again = ingest();
  ok(again.status === 0 && ledger(hubDir).length === 0, `and the old ingest appends none of them again (${(again.stdout + again.stderr).split('\n')[0]})`);
  ok(textOf(path.join(hubDir, 'ledger.ash._moved.jsonl')) === stubBytes, 'the stubs are untouched');
} else console.log('SKIP the old ingest: no installed hubd from before cold here (HUBD_TEST_OLD_HUBD names one)');

done();
