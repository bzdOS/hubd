// device-gate.mjs — a device reads the hub over ssh and writes one ref, after a check (scripts/device-gate.sh)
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

// ── the device's key, as sshd runs it: the forced command with what the client asked for ───────
const GATE = path.join(REPO, 'scripts/device-gate.sh');
const keys = path.join(R, 'authorized_keys'), hostKey = path.join(R, 'host.pub');
fs.writeFileSync(keys, 'ssh-ed25519 AAAAsomebody else\n');
fs.writeFileSync(hostKey, 'ssh-ed25519 AAAAhostkey root@hub\n');
const gate = (...a) => { const r = spawnSync('sh', [GATE, ...a], { env, encoding: 'utf8' }); return { code: r.status, out: r.stdout.trim(), err: r.stderr.trim() }; };
const url = `ssh://hub.example${common}`;
const issue = () => { const out = path.join(R, `c-${Math.random().toString(36).slice(2)}.json`); const r = gate('add', common, url, hostKey, keys, out); return { ...r, file: out, conn: r.code === 0 ? JSON.parse(fs.readFileSync(out, 'utf8')) : null }; };

const one = issue();
const A = one.conn.node;
ok(one.out === A && /^bc-[a-z0-9]{8}$/.test(A) && one.conn.url === url && one.conn.host_key === 'ssh-ed25519 AAAAhostkey', 'add prints the node name and writes the connection');
ok((fs.statSync(one.file).mode & 0o777) === 0o600 && /^-----BEGIN OPENSSH PRIVATE KEY-----\n/.test(one.conn.key), 'the connection is readable by its owner only and holds the key');
const lineOf = (n) => fs.readFileSync(keys, 'utf8').split('\n').find((l) => l.includes(` ${n}"`));
ok(/^restrict,command="sh \S+\/device-gate\.sh serve \S+ bc-[a-z0-9]{8}" ssh-ed25519 \S+ bc-/.test(lineOf(A)), 'the key has the gate as its forced command and nothing else');
ok(!(one.out + one.err).includes('PRIVATE') && gate('add', common, url, hostKey, keys, one.file).code !== 0, 'the key is not printed; an existing file is not overwritten');
const rsaHost = path.join(R, 'host-rsa.pub'), before = fs.readFileSync(keys, 'utf8'), rsaOut = path.join(R, 'rsa.json');
fs.writeFileSync(rsaHost, 'ssh-rsa AAAAhostkey root@hub\n');
const rsa = gate('add', common, url, rsaHost, keys, rsaOut);
ok(rsa.code !== 0 && /ssh-ed25519/.test(rsa.err) && !fs.existsSync(rsaOut) && fs.readFileSync(keys, 'utf8') === before, 'a host key the device cannot check is refused, and nothing is issued');

// GIT_SSH_COMMAND stands in for ssh + sshd: it runs the forced command of the node's own line
const asSshd = (n) => {
  const f = path.join(R, `ssh-${n}`);
  const command = /command="([^"]*)"/.exec(lineOf(n))[1];
  fs.writeFileSync(f, `#!/bin/sh\nwhile [ $# -gt 1 ]; do shift; done\nSSH_ORIGINAL_COMMAND="$1"; export SSH_ORIGINAL_COMMAND\nexec ${command}\n`, { mode: 0o755 });
  return { ...env, GIT_SSH_COMMAND: f, GIT_SSH_VARIANT: 'simple' };
};
const run = (n, dir, ...a) => { const r = spawnSync('git', ['-C', dir, ...a], { env: asSshd(n), encoding: 'utf8' }); return { code: r.status, out: r.stdout + r.stderr }; };
const device = (n) => {
  const d = path.join(R, `dev-${n}-${Math.random().toString(36).slice(2, 7)}`);
  const r = run(n, R, 'clone', '-q', '--depth', '1', '--branch', 'main', url, d);
  ok(r.code === 0, `the device takes the hub with its key, last state only (${r.out.trim()})`);
  return d;
};
const send = (n, d, to = `refs/nodes/${n}`, ...flags) => run(n, d, 'push', '-q', ...flags, 'origin', `HEAD:${to}`);
const at = (n) => (has(common, `refs/nodes/${n}`) ? g(common, 'rev-parse', `refs/nodes/${n}`) : null);

// an ordinary edit from a depth-1 device
const a = device(A);
ok(g(a, 'rev-parse', '--is-shallow-repository') === 'true', 'the device is shallow');
put(a, `tasks.${A}.events.jsonl`, line('a-1'));
put(a, `journal.${A}.jsonl`, line('a-2'));
put(a, `presence.${A}.json`, `{"node":"${A}"}\n`);
put(a, 'projects/fresh.md', '# fresh\n');
const a1 = commit(a);
let r = send(A, a);
ok(r.code === 0 && at(A) === a1, `own files and a new card are accepted (${r.out.trim()})`);
ok(!fs.existsSync(path.join(common, 'shallow')) && spawnSync('git', ['-C', common, 'config', 'core.hooksPath'], { env }).status === 1, 'the common repository stays whole and unconfigured');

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
ok(run(A, a, 'fetch', '-q', 'origin', 'main').code === 0, 'the device fetches what is new');
g(a, 'merge', '-q', '--no-edit', 'FETCH_HEAD');
put(a, `tasks.${A}.events.jsonl`, line('a-3'), 'a');
const a2 = commit(a);
r = send(A, a);
ok(r.code === 0 && at(A) === a2, `a merge of main inside the device's history passes (${r.out.trim()})`);

const refused = (what, re, edit) => {
  g(a, 'reset', '-q', '--hard', a2); g(a, 'clean', '-qfd');
  edit(); commit(a);
  const x = send(A, a);
  ok(x.code !== 0 && /device: /.test(x.out) && re.test(x.out) && at(A) === a2, `${what}: refused, the device is told (${(/device: .*/.exec(x.out) || [x.out])[0]})`);
};
refused("another node's file", /journal\.oak\.jsonl, which is not a file/, () => put(a, 'journal.oak.jsonl', line('evil'), 'a'));
refused('the hub plugin', /plugins\/hub\/hub\.lua, which is not a file/, () => put(a, 'plugins/hub/hub.lua', 'return 1\n'));
refused('a rewritten line', /rewrites lines of tasks\./, () => put(a, `tasks.${A}.events.jsonl`, line('a-9')));
refused('a removed log', /removes journal\./, () => fs.rmSync(path.join(a, `journal.${A}.jsonl`)));
refused('an existing card', /card the hub already has/, () => put(a, 'projects/demo.md', 'more\n', 'a'));
refused('presence/', /presence\/x\.json, which is not/, () => put(a, 'presence/x.json', '{}\n'));
refused('a symlink', /not a plain file/, () => fs.symlinkSync('/etc/hostname', path.join(a, `cards.${A}.jsonl`)));
g(a, 'reset', '-q', '--hard', a1); g(a, 'commit', '-q', '--allow-empty', '-m', 'back');
r = send(A, a, `refs/nodes/${A}`, '-f');
ok(r.code !== 0 && /does not descend/.test(r.out) && at(A) === a2, 'history taken back: refused');

// only its own ref
g(a, 'reset', '-q', '--hard', a2);
const main = g(common, 'rev-parse', 'main');
for (const to of ['refs/heads/main', 'refs/nodes/oak', 'refs/heads/x']) {
  r = send(A, a, to, '-f');
  ok(r.code !== 0 && /device: it may write/.test(r.out) && g(common, 'rev-parse', 'main') === main && !has(common, 'refs/nodes/oak') && !has(common, 'refs/heads/x'), `${to}: refused`);
}
r = run(A, a, 'push', '-q', 'origin', `:refs/nodes/${A}`);
ok(r.code !== 0 && at(A) === a2, 'its own ref may not be deleted');

// a full log moved aside into its segment
fs.renameSync(path.join(a, `tasks.${A}.events.jsonl`), path.join(a, `tasks.${A}-2026-12.events.jsonl`));
put(a, `tasks.${A}.events.jsonl`, line('a-4'));
const a3 = commit(a);
r = send(A, a);
ok(r.code === 0 && at(A) === a3, `a rotated log passes (${r.out.trim()})`);

// what is new on two sides of the hub's history: only the device's own files are its change
g(oak, 'pull', '-q', '--no-rebase', 'origin', 'main', `refs/nodes/${A}`);
const root = g(oak, 'rev-parse', 'HEAD');
const on = (from, edit, ...parents) => {
  g(oak, 'checkout', '-q', '--detach', from); edit(); g(oak, 'add', '-A');
  const c = g(oak, 'commit-tree', g(oak, 'write-tree'), '-m', 'w', ...[from, ...parents].flatMap((p) => ['-p', p]));
  g(oak, 'reset', '-q', '--hard', c);
  return c;
};
const own = () => put(oak, `tasks.${A}.events.jsonl`, line('a-5'), 'a');
const card = on(root, () => put(oak, 'projects/demo.md', 'a law\n', 'a')), log = on(root, () => put(oak, 'journal.elm.jsonl', line('elm-1')));
const pushed = (c) => run(A, oak, 'push', '-q', url, `${c}:refs/nodes/${A}`);
g(oak, 'checkout', '-q', 'main'); g(oak, 'merge', '-q', '--no-edit', card); g(oak, 'push', '-q', 'origin', 'main', `${log}:refs/nodes/elm`);
r = pushed(on(card, own, log));
ok(r.code !== 0 && /commits of another node/.test(r.out) && at(A) === a3, `a node's commits before the hub has them: refused (${(/device: .*/.exec(r.out) || [r.out])[0]})`);
g(oak, 'checkout', '-q', 'main'); g(oak, 'merge', '-q', '--no-edit', log); g(oak, 'push', '-q', 'origin', 'main');
for (const [from, other, re] of [[card, log, /journal\.elm\.jsonl, which is not a file/], [log, card, /projects\/demo\.md, a card the hub already has/]]) {
  r = pushed(on(from, own, other));
  ok(r.code !== 0 && re.test(r.out) && at(A) === a3, `one side of the history left out: refused (${(/device: .*/.exec(r.out) || [r.out])[0]})`);
}
const tip = g(oak, 'rev-parse', 'main'), mine = on(tip, own), theirs = on(tip, () => put(oak, 'journal.oak.jsonl', line('oak-9'), 'a'));
g(oak, 'checkout', '-q', 'main'); g(oak, 'merge', '-q', '--ff-only', theirs); g(oak, 'merge', '-q', '--no-edit', mine); g(oak, 'push', '-q', 'origin', 'main');
g(oak, 'checkout', '-q', '--detach', mine); g(oak, 'merge', '-q', '--no-edit', theirs);
const both = on(g(oak, 'rev-parse', 'HEAD'), () => put(oak, `journal.${A}.jsonl`, line('a-6'), 'a'));
ok(g(oak, 'merge-base', '--all', 'main', both).split('\n').length === 2, 'the device and the hub merged each other');
r = pushed(both);
ok(r.code === 0 && at(A) === both, `two merges that crossed pass (${r.out.trim()})`);
g(oak, 'checkout', '-q', 'main');

// the key runs nothing but git on this one repository
const ask = (cmd) => spawnSync('sh', [GATE, 'serve', common, A], { env: { ...env, SSH_ORIGINAL_COMMAND: cmd }, encoding: 'utf8', input: '' });
for (const cmd of ['', 'id', `git-upload-pack '${R}/oak'`, `git-receive-pack '${common}'; id`, `git-upload-archive '${common}'`]) {
  const x = ask(cmd);
  ok(x.status === 1 && x.stdout === '' && /may only read and write the hub/.test(x.stderr), `refused: ${cmd.replaceAll(R, '') || '<a shell>'}`);
}

// a node of the fleet pushes as before, past the gate
put(oak, 'mesh/oak.beat', 'x\n'); commit(oak); g(oak, 'pull', '-q', '--no-rebase', 'origin', 'main');
g(oak, 'push', '-q', 'origin', 'main', '+main:refs/nodes/oak');
ok(at('oak') === g(oak, 'rev-parse', 'HEAD'), "the gate is on the device's key, not on the repository");

// an unrelated history
const two = issue();
const B = two.conn.node, u = path.join(R, 'u');
execFileSync('git', ['init', '-q', '-b', 'main', u], { env });
put(u, `journal.${B}.jsonl`, line('u')); commit(u); g(u, 'remote', 'add', 'origin', url);
r = send(B, u);
ok(r.code !== 0 && /no common ancestor/.test(r.out) && at(B) === null, 'an unrelated history: refused');

// a key taken back
ok(A !== B && gate('revoke', keys, A).code === 0 && !lineOf(A) && !!lineOf(B) && /AAAAsomebody/.test(fs.readFileSync(keys, 'utf8')), 'revoke removes that key and no other');
ok(gate('revoke', keys, A).code !== 0 && gate('revoke', keys, 'oak').code === 2, 'a name without a key is an error');

done();
