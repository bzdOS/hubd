// plugin_cli.mjs — hub plugin workspace workflow: new/check/publish/status, and doctor gitignore guard.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ok, REPO, done, mktmp, cli } from './_h.mjs';

const hub = mktmp();
fs.mkdirSync(path.join(hub, 'projects'), { recursive: true });
fs.mkdirSync(path.join(hub, 'resources'), { recursive: true });
fs.mkdirSync(path.join(hub, 'presence'), { recursive: true });
fs.mkdirSync(path.join(hub, 'queues'), { recursive: true });
fs.mkdirSync(path.join(hub, '.git'), { recursive: true }); // doctor expects a git repo shape
fs.writeFileSync(path.join(hub, '.gitignore'), 'node_modules/\nhub/\n');

const env = { HUBD_DIR: hub, HUBD_TEAM_DIR: hub, HUBD_AGENT: 'hubd-dev', HUBD_NODE: 'cedar' };
const run = (argv, e = env) => cli(argv, { env: e, cwd: hub });

const dir = path.join(mktmp(), 'my-plugin');

// new
const n = run(['plugin', 'new', dir]);
ok(n.code === 0, `plugin new exits 0: ${n.out.trim().slice(0, 120)}`);
for (const f of ['manifest.toml', 'hub.lua', 'widgets.md', 'AGENTS.md']) {
  ok(fs.existsSync(path.join(dir, f)), `new created ${f}`);
}
const agents = fs.readFileSync(path.join(dir, 'AGENTS.md'), 'utf8');
ok(agents.includes('status.json') && agents.includes('widgets.md') && agents.toLowerCase().includes('hub_widget_view'), 'AGENTS.md explains view, widgets and status.json');

// new refuses non-empty dir
const n2 = run(['plugin', 'new', dir]);
ok(n2.code !== 0 && /not empty|refusing/i.test(n2.out), 'new refuses non-empty dir');

// check ok on fresh copy
const c = run(['plugin', 'check', dir]);
ok(c.code === 0 && /ok hub v/.test(c.out), `check accepts fresh package: ${c.out.trim().split('\n')[0]}`);

// corrupt each file
const bad = (file, mutate, expect) => {
  const p = path.join(dir, file);
  const orig = fs.readFileSync(p, 'utf8');
  fs.writeFileSync(p, mutate(orig));
  const r = run(['plugin', 'check', dir]);
  fs.writeFileSync(p, orig);
  ok(r.code !== 0 && expect.test(r.out), `check rejects broken ${file}: ${r.out.trim().split('\n')[0].slice(0, 140)}`);
};

bad('manifest.toml', (s) => s.replace('name = "hub"', 'name = "evil"'), /manifest.name|must be "hub"/i);
bad('manifest.toml', (s) => s.replace(/^version = "[^"]+"/m, 'version = "nope"'), /version/i);
bad('manifest.toml', (s) => s.replace('module = "hub"', 'module = "other"'), /module/i);
bad('manifest.toml', (s) => s.replace('path = "queues"', 'path = "secrets"'), /not allowed|file access/i);
bad('widgets.md', () => '', /widget names/i);
bad('hub.lua', (s) => s + '\nthis is not lua !!!!\n', /lua:|error|line/i);
bad('hub.lua', () => 'x'.repeat(512 * 1024 + 1), /over the .* byte limit|512/i);
bad('manifest.toml', () => 'x'.repeat(64 * 1024 + 1), /over the .* byte limit|64/i);
bad('widgets.md', () => 'x'.repeat(64 * 1024 + 1), /over the .* byte limit|64/i);

// unexpected file
fs.writeFileSync(path.join(dir, 'evil.txt'), 'x');
const extra = run(['plugin', 'check', dir]);
fs.unlinkSync(path.join(dir, 'evil.txt'));
ok(extra.code !== 0 && /unexpected file/i.test(extra.out), 'check rejects unexpected file');

// sandbox: os/io must not be available to hub.lua (check runs untrusted code)
bad('hub.lua', () => 'os.execute("echo pwned"); return {widgets={},actions={}}', /attempt to|nil value|lua:/i);
bad('hub.lua', () => 'local f = io.open("/tmp/pwned","w"); return {widgets={},actions={}}', /attempt to|nil value|lua:/i);

bad('hub.lua', (s) => s + '\nlocal c = coroutine.create(print)\n', /coroutine/);
// no temp file left in plugin dir during check
const before = fs.readdirSync(dir).sort().join(',');
const chkClean = run(['plugin', 'check', dir]);
const after = fs.readdirSync(dir).sort().join(',');
ok(chkClean.code === 0, `check still ok: ${chkClean.out.trim().split('\n')[0]}`);
ok(before === after, `check leaves no temp files in plugin dir (${before} -> ${after})`);

// must fail when plugin assumes empty data (stand provides non-empty fixtures)
bad('hub.lua', (s) => s.replace(
  "function hub_widget_view(room_id)",
  "function hub_widget_view(room_id)\n  local c = hub_task_cards()\n  if (c.total or 0) > 0 then error(\"assumed-empty\") end"
), /assumed-empty|lua:/i);
// manifest data widening rejected
bad('manifest.toml', (s) => s.replace(/data = \[[^\]]+\]/, 'data = ["m.hub.project", "m.hub.task", "m.hub.journal", "m.hub.secret"]'), /data .*not in built-in|not allowed/i);


// publish twice bumps version
const p1 = run(['plugin', 'publish', dir]);
ok(p1.code === 0, `publish 1 exits 0: ${p1.out.trim().slice(0, 160)}`);
const m1 = fs.readFileSync(path.join(dir, 'manifest.toml'), 'utf8').match(/^version = "([^"]+)"/m)?.[1];
const installed1 = fs.readFileSync(path.join(hub, 'plugins', 'hub', 'manifest.toml'), 'utf8').match(/^version = "([^"]+)"/m)?.[1];
ok(m1 && installed1 && m1 === installed1, `publish wrote version ${installed1} to hub and source`);
ok(Number(m1) >= 11, `published version bumped above builtin (got ${m1})`);

const p2 = run(['plugin', 'publish', dir]);
ok(p2.code === 0, `publish 2 exits 0: ${p2.out.trim().slice(0, 160)}`);
const m2 = fs.readFileSync(path.join(dir, 'manifest.toml'), 'utf8').match(/^version = "([^"]+)"/m)?.[1];
const installed2 = fs.readFileSync(path.join(hub, 'plugins', 'hub', 'manifest.toml'), 'utf8').match(/^version = "([^"]+)"/m)?.[1];
ok(m2 === installed2, `publish 2 versions match (${m2})`);
ok(Number(m2) === Number(m1) + 1, `publish twice bumps version (${m1} -> ${m2})`);

// status shows installed newer
const st = run(['plugin', 'status']);
ok(st.code === 0 && st.out.includes('installed') && st.out.includes(m2), `status shows installed version: ${st.out.trim().split('\n').slice(-1)[0]}`);

// doctor: gitignore issue found and fixed
// make hub a real git repo so git check-ignore works
const git = (args) => spawnSync('git', args, { cwd: hub, encoding: 'utf8' });
git(['init', '-q']);
git(['config', 'user.email', 't@example.com']);
git(['config', 'user.name', 't']);
const gi = fs.readFileSync(path.join(hub, '.gitignore'), 'utf8');
ok(gi.split('\n').some(l => l.trim() === 'hub/'), 'fixture has dangerous hub/ line');
const chk = git(['check-ignore', '-q', 'plugins/hub/manifest.toml']);
ok(chk.status === 0, 'plugins/hub is ignored before fix (git check-ignore exit 0)');

const d = run(['doctor']);
ok(/plugin:.*hub\//i.test(d.out) || /plugins\/hub\//i.test(d.out), `doctor reports plugin gitignore issue: ${d.out.split('\n').filter(l=>/plugin/i.test(l)).join(' | ')}`);
ok(/fix:.*\/hub\//i.test(d.out), 'doctor suggests /hub/ fix');

// fix via the exported fixer (doctor reports; fix is explicit)
const fix = spawnSync(process.execPath, ['-e', "import {pluginGitignoreFix} from './hub/lib/plugin.mjs'; const r=pluginGitignoreFix(process.argv[1]); console.log(JSON.stringify(r));", hub], { cwd: REPO, encoding: 'utf8', env: { ...process.env, ...env } });
ok(fix.status === 0, `gitignore fix runs: ${fix.stdout}${fix.stderr}`);
const gi2 = fs.readFileSync(path.join(hub, '.gitignore'), 'utf8');
ok(gi2.split('\n').some(l => l.trim() === '/hub/'), 'fix changed hub/ -> /hub/');
ok(!gi2.split('\n').some(l => l.trim() === 'hub/'), 'dangerous hub/ line removed');
const chk2 = git(['check-ignore', '-q', 'plugins/hub/manifest.toml']);
ok(chk2.status !== 0, 'plugins/hub is no longer ignored after fix');

done();
