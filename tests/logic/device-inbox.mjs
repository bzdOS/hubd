// device-inbox.mjs — a device's commits reach the mesh only through scripts/device-inbox.sh
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { ok, mktmp, done, REPO } from './_h.mjs';

const R = mktmp();
const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t',
  GIT_CONFIG_GLOBAL: '/dev/null', HUBD_DIR: path.join(R, 'none'), PROJECT_HUB_DIR: path.join(R, 'none'), HUBD_TEAM_DIR: path.join(R, 'none') };
const g = (dir, ...a) => execFileSync('git', ['-C', dir, ...a], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const has = (dir, ref) => spawnSync('git', ['-C', dir, 'rev-parse', '-q', '--verify', ref], { env }).status === 0;
const put = (dir, f, text, flag = 'w') => { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), text, { flag }); };
const commit = (dir, m = 'w') => { g(dir, 'add', '-A'); g(dir, 'commit', '-qm', m); return g(dir, 'rev-parse', 'HEAD'); };
const line = (id) => `{"ts":"2026-12-22 10:00","ev":"add","id":"${id}"}\n`;

// the common repository and a node of the mesh that fills it
const common = path.join(R, 'common.git'), oak = path.join(R, 'oak');
execFileSync('git', ['init', '-q', '--bare', '-b', 'main', common], { env });
execFileSync('git', ['init', '-q', '-b', 'main', oak], { env });
put(oak, '.gitattributes', 'journal.*.jsonl merge=union\ntasks.*.events.jsonl merge=union\n');
put(oak, 'tasks.oak.events.jsonl', line('oak-1'));
put(oak, 'projects/demo.md', '# demo\n');
commit(oak, 'first');
put(oak, 'journal.oak.jsonl', line('oak-2'));
commit(oak, 'second');
g(oak, 'remote', 'add', 'origin', common);
g(oak, 'push', '-q', 'origin', 'main');

const inbox = path.join(R, 'inbox.git');
execFileSync('git', ['init', '-q', '--bare', '-b', 'main', inbox], { env });
put(inbox, 'objects/info/alternates', path.join(common, 'objects') + '\n');
g(inbox, 'config', 'receive.shallowUpdate', 'true');   // the inbox must take a shallow device's push

const device = (name, depth = true) => {
  const d = path.join(R, `dev-${name}-${Math.random().toString(36).slice(2, 7)}`);
  execFileSync('git', ['clone', '-q', ...(depth ? ['--depth', '1'] : []), 'file://' + common, d], { env, stdio: 'ignore' });
  g(d, 'remote', 'add', 'inbox', inbox);
  return d;
};
const send = (d, name) => g(d, 'push', '-qf', 'inbox', `HEAD:refs/heads/device/${name}`);
const intake = () => { const r = spawnSync('sh', [path.join(REPO, 'scripts/device-inbox.sh'), inbox, common], { env, encoding: 'utf8' }); return { code: r.status, out: r.stdout + r.stderr }; };
const verdict = (name) => JSON.parse(g(inbox, 'cat-file', 'blob', `refs/heads/verdict/${name}:verdict.json`));
const refused = (name, re, what) => {
  const r = intake();
  ok(r.code === 1 && re.test(r.out) && !has(common, `refs/nodes/${name}`) && verdict(name).ok === false && re.test(verdict(name).reason),
    `${what}: refused, nothing moved, the device is told (${r.out.trim()})`);
  g(inbox, 'update-ref', '-d', `refs/heads/device/${name}`);
};

// an ordinary edit from a depth-1 device
const A = 'bc-aaaa1111';
const a = device(A);
ok(g(a, 'rev-parse', '--is-shallow-repository') === 'true', 'the device is shallow');
put(a, `tasks.${A}.events.jsonl`, line('a-1'));
put(a, `journal.${A}.jsonl`, line('a-2'));
put(a, `presence.${A}.json`, '{"node":"bc-aaaa1111"}\n');
put(a, 'projects/fresh.md', '# fresh\n');
const a1 = commit(a);
send(a, A);
let r = intake();
ok(r.code === 0 && g(common, 'rev-parse', `refs/nodes/${A}`) === a1 && verdict(A).ok === true && verdict(A).head === a1,
  `shallow device: own files and a new card are accepted (${r.out.trim()})`);
const v = g(inbox, 'rev-parse', `refs/heads/verdict/${A}`);
r = intake();
ok(r.code === 0 && r.out === '' && g(inbox, 'rev-parse', `refs/heads/verdict/${A}`) === v, 'a second run with nothing new does nothing');
ok(!has(common, 'refs/heads/device/' + A) && !fs.existsSync(path.join(common, 'shallow')), 'the common repository stays whole');

// a second node gets it through mesh-sync
const elm = path.join(R, 'elm');
execFileSync('git', ['clone', '-q', common, elm], { env, stdio: 'ignore' });
const m = spawnSync('sh', [path.join(REPO, 'scripts/mesh-sync.sh')], { env: { ...env, HUBD_DIR: elm, HUBD_NODE: 'elm' }, encoding: 'utf8' });
ok(m.status === 0 && fs.existsSync(path.join(elm, `tasks.${A}.events.jsonl`)) && /a-1/.test(fs.readFileSync(path.join(elm, `tasks.${A}.events.jsonl`), 'utf8')),
  `mesh-sync carries the device's task to another node (${(m.stdout + m.stderr).trim().split('\n').pop()})`);

// the hub moves on, the device merges it and appends: the merge is not the device's change
g(oak, 'pull', '-q', '--no-rebase', 'origin', 'main');
put(oak, 'journal.oak.jsonl', line('oak-3'), 'a');
commit(oak);
g(oak, 'push', '-q', 'origin', 'main');
g(a, 'fetch', '-q', 'origin', 'main');
g(a, 'merge', '-q', '--no-edit', 'FETCH_HEAD');
put(a, `tasks.${A}.events.jsonl`, line('a-3'), 'a');
const a2 = commit(a);
send(a, A);
r = intake();
ok(r.code === 0 && g(common, 'rev-parse', `refs/nodes/${A}`) === a2, `a merge of main inside the device's history passes (${r.out.trim()})`);

const moved = (what, re, edit) => {
  put(a, 'x', ''); fs.rmSync(path.join(a, 'x'));
  g(a, 'reset', '-q', '--hard', a2);
  edit(); commit(a); send(a, A);
  const x = intake();
  ok(x.code === 1 && re.test(x.out) && g(common, 'rev-parse', `refs/nodes/${A}`) === a2 && verdict(A).ok === false, `${what}: refused (${x.out.trim()})`);
};
moved("another node's file", /journal\.oak\.jsonl, which is not a file/, () => put(a, 'journal.oak.jsonl', line('evil'), 'a'));
ok(intake().out === '', 'the same refused head is not reported again');
moved('a rewritten line', /rewrites lines of tasks\./, () => put(a, `tasks.${A}.events.jsonl`, line('a-9')));
moved('a removed log', /removes journal\./, () => fs.rmSync(path.join(a, `journal.${A}.jsonl`)));
moved('an existing card', /card the hub already has/, () => put(a, 'projects/demo.md', 'more\n', 'a'));
moved('presence/', /presence\/x\.json, which is not/, () => put(a, 'presence/x.json', '{}\n'));
moved('a symlink', /not a plain file/, () => fs.symlinkSync('/etc/hostname', path.join(a, `cards.${A}.jsonl`)));
g(a, 'reset', '-q', '--hard', a1); send(a, A);
r = intake();
ok(r.code === 1 && /does not descend/.test(r.out) && g(common, 'rev-parse', `refs/nodes/${A}`) === a2, 'history taken back: refused');

// a full log moved aside into its segment
g(a, 'reset', '-q', '--hard', a2);
fs.renameSync(path.join(a, `tasks.${A}.events.jsonl`), path.join(a, `tasks.${A}-2026-12.events.jsonl`));
put(a, `tasks.${A}.events.jsonl`, line('a-4'));
const a3 = commit(a); send(a, A);
r = intake();
ok(r.code === 0 && g(common, 'rev-parse', `refs/nodes/${A}`) === a3, `a rotated log passes (${r.out.trim()})`);

// names
for (const [name, re, what] of [['oak', /not a device node name/, "a hub node's name"], ['bc-short', /not a device node name/, 'a short name']]) {
  const d = device(name); put(d, `journal.${name}.jsonl`, line('n'), 'a'); commit(d); send(d, name);
  const x = intake();
  ok(x.code === 1 && re.test(x.out) && !has(common, `refs/nodes/${name}`), `${what}: refused`);
  g(inbox, 'update-ref', '-d', `refs/heads/device/${name}`);
}
const T = 'bc-taken000';
put(oak, `journal.${T}.jsonl`, line('t-1'));
g(oak, 'add', '-A'); g(oak, 'commit', '-qm', 'taken'); g(oak, 'pull', '-q', '--no-rebase', 'origin', 'main'); g(oak, 'push', '-q', 'origin', 'main');
const t = device(T); put(t, `journal.${T}.jsonl`, line('t-2'), 'a'); commit(t); send(t, T);
refused(T, /already has a node named/, 'a name the hub already has');

// history the common repository does not hold
const U = 'bc-unknown0';
const u = path.join(R, 'u');
execFileSync('git', ['init', '-q', '-b', 'main', u], { env });
put(u, `journal.${U}.jsonl`, line('u')); commit(u); g(u, 'remote', 'add', 'inbox', inbox); send(u, U);
refused(U, /no common ancestor/, 'an unrelated history');

// the common repository is itself a slice of one commit, without history
const cut = path.join(R, 'cut.git'), box = path.join(R, 'box.git'), S = 'bc-slice000';
execFileSync('git', ['clone', '-q', '--bare', '--depth', '1', 'file://' + common, cut], { env, stdio: 'ignore' });
execFileSync('git', ['init', '-q', '--bare', '-b', 'main', box], { env });
put(box, 'objects/info/alternates', path.join(cut, 'objects') + '\n');
g(box, 'config', 'receive.shallowUpdate', 'true');
const c = path.join(R, 'c');
execFileSync('git', ['clone', '-q', '--depth', '1', 'file://' + cut, c], { env, stdio: 'ignore' });
put(c, `journal.${S}.jsonl`, line('s'));
const s1 = commit(c);
g(c, 'push', '-q', box, `HEAD:refs/heads/device/${S}`);
const z = spawnSync('sh', [path.join(REPO, 'scripts/device-inbox.sh'), box, cut], { env, encoding: 'utf8' });
ok(z.status === 0 && g(cut, 'rev-parse', `refs/nodes/${S}`) === s1, `a shallow common repository takes a device too (${(z.stdout + z.stderr).trim()})`);

done();
