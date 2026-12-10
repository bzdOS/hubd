// embed.mjs — hubd embedded in a host application (task 498): the host starts the MCP server on a
// folder it names; an empty folder becomes a hub by itself (team files, a git repository, a first
// commit) with nothing on stdout but the protocol; a folder that holds anything is never touched;
// the hub begun this way is the same hub `hub doctor` finds clean and an agent writes to at once.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ok, mktmp, cli, REPO, done } from './_h.mjs';

const { beginEmbedded, scaffoldTeam } = await import(path.join(REPO, 'hub/lib/scaffold.mjs'));

// a machine with no git identity of its own: HOME and the global config point nowhere
const HOME = mktmp();
const baseEnv = () => {
  const e = { ...process.env, HOME, GIT_CONFIG_GLOBAL: path.join(HOME, 'none'), GIT_CONFIG_NOSYSTEM: '1', HUBD_NODE: 'tablet' };
  for (const k of ['HUBD_DIR', 'HUBD_TEAM_DIR', 'HUBD_QUEUE_DIR', 'PROJECT_HUB_DIR', 'HUBD_EMBED', 'HUBD_TOOLS', 'HUBD_PRESET']) delete e[k];
  return e;
};
const serve = (argv, calls, env = {}) => {
  const reqs = [{ id: 1, method: 'initialize', params: {} }, { id: 2, method: 'tools/list', params: {} },
    ...calls.map((c, i) => ({ id: 10 + i, method: 'tools/call', params: c }))].map(r => JSON.stringify({ jsonrpc: '2.0', ...r })).join('\n') + '\n';
  const r = spawnSync(process.execPath, [path.join(REPO, 'hub/index.mjs'), ...argv], { input: reqs, encoding: 'utf8', env: { ...baseEnv(), ...env }, timeout: 20000 });
  const lines = String(r.stdout).trim().split('\n').filter(Boolean);
  let parsed = []; let clean = true;
  for (const l of lines) { try { parsed.push(JSON.parse(l)); } catch { clean = false; } }
  const byId = Object.fromEntries(parsed.map(m => [m.id, m]));
  return { clean, stderr: r.stderr, tools: byId[2]?.result?.tools?.length || 0,
    call: (i) => { const t = byId[10 + i]?.result?.content?.[0]?.text; try { return JSON.parse(t); } catch { return t; } } };
};
const git = (dir, ...a) => spawnSync('git', a, { cwd: dir, encoding: 'utf8', env: baseEnv() });

// ── an empty folder, named by the host, becomes a hub on the first start ─────────────────────────
const D = path.join(mktmp(), 'device-hub');          // does not exist yet
const r = serve(['--embed', D], [{ name: 'hub_task_add', arguments: { project: 'home', text: 'first task of the device', by: 'agent-a' } }]);
ok(r.clean && r.tools > 20, `embed: the server answers over MCP with nothing else on stdout (${r.tools} tools)`);
const added = r.call(0);
ok(added && added.ok && added.project === 'home', 'embed: an agent writes to the hub at once, no init step between');
for (const f of ['AGENTS.md', 'INBOX.md', 'queues/README.md', '.gitignore'])
  ok(fs.existsSync(path.join(D, f)), `embed: the team file ${f} is there`);
const log = git(D, 'log', '--format=%s|%an|%ae');
ok(log.status === 0 && /^hub begun\|hubd tablet\|tablet@hubd\.invalid$/m.test(log.stdout), `embed: a git repository with a first commit, under the hub's own identity when the machine has none (${log.stdout.trim()})`);
ok(git(D, 'rev-parse', '--abbrev-ref', 'HEAD').stdout.trim() === 'main', 'embed: the branch is main');
const tracked = git(D, 'ls-files').stdout.split('\n');
ok(tracked.includes('AGENTS.md') && !tracked.some(f => /^(HUBD\.md|presence\/|\.env-state\.json)/.test(f)), 'embed: the first commit holds the team files, not the node-local ones');
const doc = cli(['doctor'], { env: { ...baseEnv(), HUBD_DIR: D } });
ok(doc.code === 0 && /doctor: ok/.test(doc.out) && !/run hub init/.test(doc.out), `embed: hub doctor finds the begun hub clean (${(doc.out.match(/doctor: .*/) || [''])[0]})`);

// ── the second start finds its hub and changes nothing ─────────────────────────────────────────
const head1 = git(D, 'rev-parse', 'HEAD').stdout.trim();
const agents1 = fs.readFileSync(path.join(D, 'AGENTS.md'), 'utf8');
fs.appendFileSync(path.join(D, 'AGENTS.md'), '\n## Our rule\n');
const r2 = serve(['--embed', D], [{ name: 'hub_task_list', arguments: { project: 'home' } }]);
ok(r2.clean && (r2.call(0)?.tasks || []).some(t => /first task/.test(t.text)), 'embed: a restart reads the same hub');
ok(git(D, 'rev-parse', 'HEAD').stdout.trim() === head1 && fs.readFileSync(path.join(D, 'AGENTS.md'), 'utf8') === agents1 + '\n## Our rule\n',
  'embed: a restart begins nothing again: no commit, the owner\'s edit kept');

// ── a folder that holds anything is not a folder to begin a hub in ───────────────────────────────
const F = mktmp();
fs.writeFileSync(path.join(F, 'notes.txt'), 'mine');
const before = fs.readdirSync(F).sort().join();
ok(beginEmbedded(F).begun === false && fs.readdirSync(F).sort().join() === before, 'embed: a folder with files of its own is left as it is');
ok(!fs.existsSync(path.join(F, '.git')), 'embed: and no repository is made in it');

// HUBD_EMBED=1 with HUBD_DIR is the same as --embed
const E2 = path.join(mktmp(), 'h2');
const r3 = serve([], [{ name: 'hub_status', arguments: {} }], { HUBD_DIR: E2, HUBD_EMBED: '1' });
ok(r3.clean && fs.existsSync(path.join(E2, '.git')) && fs.existsSync(path.join(E2, 'AGENTS.md')), 'embed: HUBD_EMBED=1 with HUBD_DIR begins the hub the same way');

// no git on the machine: the hub still begins and works, unsynced, and the host is told on stderr
const E3 = path.join(mktmp(), 'h3');
const nogit = beginEmbedded(E3, { git: path.join(HOME, 'no-such-git') });
ok(nogit.begun && nogit.git === false && /git unavailable/.test(nogit.reason) && fs.existsSync(path.join(E3, 'AGENTS.md')), 'embed: without git the hub begins unsynced and says why');

// --embed without a folder is refused, not guessed
const bad = spawnSync(process.execPath, [path.join(REPO, 'hub/index.mjs'), '--embed'], { input: '', encoding: 'utf8', env: baseEnv(), timeout: 10000 });
ok(bad.status === 2 && /--embed needs the folder/.test(bad.stderr), 'embed: --embed with no folder is refused');

// `hub init` writes the same team files it always did, from the one place they live now
const I = mktmp();
const init = cli(['init', I], { env: baseEnv() });
ok(init.code === 0 && /created AGENTS\.md/.test(init.out) && /created \.gitignore/.test(init.out)
  && fs.readFileSync(path.join(I, 'AGENTS.md'), 'utf8') === fs.readFileSync(path.join(D, 'AGENTS.md'), 'utf8').replace('\n## Our rule\n', ''),
  'embed: hub init writes the same team files as an embedded hub begins with');
const again = scaffoldTeam(I, {});
ok(again.created.length === 0, 'embed: the scaffold writes nothing where its files are');

done();
