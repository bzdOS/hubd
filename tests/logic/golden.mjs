// golden.mjs — what a client of hubd sees, compared byte for byte with tests/golden/: the MCP
// handshake, tools/list and prompts/list in every mode, `hub help` with each command's lines, and
// the names the two library entry points export. A change meant for a client is written there with
// GOLDEN_WRITE=1 and reviewed as a diff; a move of code must leave every file as it is.
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { REPO, ok, mktmp, reap, freePort, done, core, queueLib } from './_h.mjs';

const GOLDEN = path.join(REPO, 'tests/golden');
const WRITE = process.env.GOLDEN_WRITE === '1';
const VERSION = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8')).version;
const INDEX = path.join(REPO, 'hub/index.mjs'), CLI = path.join(REPO, 'hub/cli.mjs');

function golden(name, text) {
  const file = path.join(GOLDEN, name), got = text.split(VERSION).join('<version>');
  if (WRITE) { fs.mkdirSync(GOLDEN, { recursive: true }); fs.writeFileSync(file, got); }
  const want = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  let at = 0;
  const a = want.split('\n'), b = got.split('\n');
  while (at < a.length && a[at] === b[at]) at++;
  ok(want === got, `${name} is unchanged` + (want === got ? '' : ` (first difference at line ${at + 1})`));
}

const env = (hub, more = {}) => ({ ...process.env, HUBD_DIR: hub, HUBD_TEAM_DIR: hub, HUBD_NODE: 'cedar', ...more });
const asks = ['initialize', 'tools/list', 'prompts/list'].map((method, i) => ({ jsonrpc: '2.0', id: i + 1, method, params: {} }));
const shown = (answers) => answers.map((r) => JSON.stringify(r.result, null, 1)).join('\n') + '\n';

function stdio(more) {
  const hub = mktmp();
  const r = spawnSync(process.execPath, [INDEX], { cwd: hub, env: env(hub, { HUBD_NO_SHELL: '1', ...more }), encoding: 'utf8',
    input: asks.map((m) => JSON.stringify(m)).join('\n') + '\n', timeout: 30000 });
  return shown(r.stdout.split('\n').filter(Boolean).map((l) => JSON.parse(l)).sort((x, y) => x.id - y.id));
}
golden('mcp-stdio.txt', stdio({}));
golden('mcp-worker.txt', stdio({ HUBD_TOOLS: 'worker' }));

async function http(more, token) {
  const hub = mktmp(), port = await freePort();
  const srv = reap(spawn(process.execPath, [INDEX, '--http', String(port)], { cwd: hub, env: env(hub, more), stdio: ['ignore', 'ignore', 'pipe'] }));
  await new Promise((resolve, reject) => {
    let err = '';
    srv.stderr.on('data', (c) => { err += c; if (err.includes('serving MCP over HTTP')) resolve(); });
    srv.on('exit', () => reject(new Error('server did not start: ' + err)));
  });
  const answers = [];
  for (const m of asks) {
    const r = await fetch(`http://127.0.0.1:${port}/`, { method: 'POST', headers: { authorization: 'Bearer ' + token }, body: JSON.stringify(m) });
    answers.push(await r.json());
  }
  srv.kill();
  return shown(answers);
}
const token = 'golden-token-0123456789';
golden('mcp-http.txt', await http({ HUBD_TOKEN: token }, token));
golden('mcp-commons.txt', await http({ HUBD_MULTITENANT: '1', HUBD_COMMONS: token }, token));

const helpHub = mktmp();
const help = (...args) => spawnSync(process.execPath, [CLI, ...args], { cwd: helpHub, env: env(helpHub), encoding: 'utf8', timeout: 30000 }).stdout;
const all = help('help');
golden('help.txt', all);
const commands = [...new Set([...all.matchAll(/^ {2}([a-z][\w-]*)/gm)].map((m) => m[1]))];
golden('help-commands.txt', commands.map((c) => `== ${c} --help\n` + help(c, '--help')).join(''));

const names = (m) => Object.keys(m).sort().map((k) => `${k} ${typeof m[k]}`).join('\n') + '\n';
golden('exports-core.txt', names(core));
golden('exports-queue.txt', names(queueLib));

done();
