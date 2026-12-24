// cli.mjs — the CLI: init, help, the argument parser, JSON through a pipe, a wrapper that cannot load
import fs from 'node:fs';
import path from 'node:path';
import { execSync, spawnSync } from 'node:child_process';
import { REPO, CLI, ok, mktmp, run, cli, done, sourceText, CLI_PARTS } from './_h.mjs';

// ── a bare init scaffolds your hub, not the directory you stand in ──
// Found by healthchecking 0.9.0: `hub init` with no argument took the cwd, and run from a code
// repo it dropped AGENTS.md / INBOX.md / queues/ / specs/ in there, ready to be committed by
// accident. A guard for checkouts left the same trap open in every other folder, and a newcomer
// who ran it from ~ got the files in their home directory (found 2026-11-14 on 0.9.78). So the
// default is the hub base: a bare init, a folder named, and --here are three different things.
const IN = mktmp();
execSync('git init -q .', { cwd: IN });
// cwd matters here and run() inherits the test process's own — which IS a checkout, so using it
// would have re-run the very misroute this test is about, in this repo.
const hubbase = path.join(IN, 'hubbase');
const inCwd = (argv, env = { HUBD_DIR: hubbase }) => cli(argv, { cwd: IN, env });
const bare = inCwd(['init']);
ok(bare.code === 0 && fs.existsSync(path.join(hubbase, 'AGENTS.md')) && fs.existsSync(path.join(hubbase, 'queues', 'README.md')) &&
    fs.existsSync(path.join(hubbase, '.gitignore')),
  `init: a bare init scaffolds the hub base, a folder that did not exist yet (code ${bare.code})`);
ok(/scaffolding a team folder in .*hubbase {2}\(your hub base\)/.test(bare.out), 'init: and says it is the hub base');
ok(!fs.existsSync(path.join(IN, 'AGENTS.md')) && !fs.existsSync(path.join(IN, 'INBOX.md')) &&
    !fs.existsSync(path.join(IN, 'specs')) && !fs.existsSync(path.join(IN, 'queues')),
  'init: and writes nothing into the checkout it was run from');
const initTarget = path.join(IN, 'team');
fs.mkdirSync(initTarget);
inCwd(['init', initTarget]);
ok(fs.existsSync(path.join(initTarget, 'AGENTS.md')) && fs.existsSync(path.join(initTarget, 'queues', 'README.md')),
  'init: an explicit folder still scaffolds');
ok(!/your hub base/.test(inCwd(['init', initTarget]).out), 'init: a folder that is named is not called the hub base');
const missing = inCwd(['init', path.join(IN, 'nope')]);
ok(missing.code === 1 && /Folder not found/.test(missing.out) && !fs.existsSync(path.join(IN, 'nope')),
  'init: a named folder that is not there is refused, not made');
ok(!fs.existsSync(path.join(IN, 'AGENTS.md')), 'init: a named folder leaves the cwd alone too');
inCwd(['init', '--here']);
ok(fs.existsSync(path.join(IN, 'AGENTS.md')),
  'init: --here scaffolds the cwd, so a deliberate scaffold-in-place is one flag away');

// `--project` is declared for every command, so a command that read only `-p` took it and wrote
// `hub report --project relay` into general without a word.
{
  const P = mktmp();
  const e = { HUBD_DIR: P, HUBD_TEAM_DIR: P, HUBD_AGENT: '' };
  const r = cli(['report', '--project', 'relay', '--agent', 'dev', '-m', 'FACT: the retry is capped at 5'], { env: e });
  ok(r.code === 0 && /^Reported to relay: 1 fact/.test(r.out) && fs.existsSync(path.join(P, 'projects', 'relay.md')) &&
    !fs.existsSync(path.join(P, 'projects', 'general.md')), `--project: a report goes to the project it names, not general (${r.out.split('\n')[0]})`);
}

// the newcomer: HOME is the cwd, no hub variable is set, and ~/.hubd is not there yet
{
  const H = mktmp();
  const unset = { HUBD_DIR: undefined, PROJECT_HUB_DIR: undefined, HUBD_TEAM_DIR: undefined, HUBD_QUEUE_DIR: undefined, HOME: H };
  const r = cli(['init'], { cwd: H, env: unset });
  ok(r.code === 0 && fs.existsSync(path.join(H, '.hubd', 'AGENTS.md')) && fs.existsSync(path.join(H, '.hubd', 'queues', 'README.md')),
    `init: from the home directory a bare init makes ~/.hubd (code ${r.code})`);
  ok(fs.readdirSync(H).join() === '.hubd', `init: and nothing else lands in the home directory (${fs.readdirSync(H).join(' ')})`);
  ok(!/note: your team root/.test(r.out), 'init: with one folder for everything, there is no team-root note');
  // the queues and AGENTS.md are read from the team root: when that is another folder, say so
  const D = mktmp(), team = path.join(D, 'team'); fs.mkdirSync(team);
  const split = cli(['init'], { cwd: H, env: { ...unset, HUBD_DIR: path.join(D, 'base'), HUBD_TEAM_DIR: team } });
  ok(split.code === 0 && fs.existsSync(path.join(D, 'base', 'AGENTS.md')) && fs.readdirSync(team).length === 0,
    'init: with a hub base and a team root apart, a bare init scaffolds the base');
  ok(new RegExp('note: your team root is ' + team.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ', not the hub base').test(split.out) &&
      cli(['init', team], { cwd: H, env: { ...unset, HUBD_DIR: path.join(D, 'base'), HUBD_TEAM_DIR: team } }).code === 0 &&
      fs.existsSync(path.join(team, 'AGENTS.md')),
    'init: and says the team root is elsewhere, where hub init <that folder> scaffolds it');
}
fs.rmSync(IN, { recursive: true, force: true });

// ── machine-readable output survives a pipe ──
// A pipe buffers 64KB and Node writes to it asynchronously, so process.exit() right after a
// large console.log used to drop the rest: `hub task list --json` came back cut mid-token,
// valid-looking and short, with nothing saying it had been truncated. execSync reads through
// a pipe, so this test sees exactly what `| jq` would.
const PIPE = mktmp();
fs.writeFileSync(path.join(PIPE, 'tasks.pipe.events.jsonl'),
  Array.from({ length: 140 }, (_, i) => JSON.stringify({
    ts: '2026-06-01 10:00', node: 'pipe', ev: 'add', id: `pipe-${i}`,
    t: { id: `pipe-${i}`, project: 'p', text: 'x'.repeat(700), status: 'open', importance: 'normal', created: '2026-06-01 10:00', by: 'dev-t' },
  })).join('\n') + '\n');
// The reader has to be SLOW to start, or this test is a coin flip: whether the truncation
// shows at all depends on whether the reader drains the pipe before the child exits, and a
// fast reader (execSync's own capture, a prompt `| cat`) usually wins that race. A reader
// that sleeps first guarantees the 64KB buffer fills while the writer is still going —
// which is precisely the case a real consumer hits (`| jq`, an agent parsing the output).
const piped = run('task list --json --status all | { sleep 0.4; cat; }', { HUBD_DIR: PIPE, HUBD_NODE: 'pipe' });
ok(piped.out.length > 65536, `pipe: the payload really is bigger than a pipe buffer (${piped.out.length}B)`);
let pipedJson = null; try { pipedJson = JSON.parse(piped.out); } catch {}
ok(pipedJson && pipedJson.tasks.length === 140,
  `pipe: a >64KB --json payload arrives whole and parses (${pipedJson ? pipedJson.tasks.length + ' tasks' : 'TRUNCATED at ' + piped.out.length + 'B'})`);
fs.rmSync(PIPE, { recursive: true, force: true });

// ── `hub` itself: a CLI that cannot load still exits with a code that means failure ──
const WR = mktmp();
{
  fs.cpSync(path.join(REPO, 'hub'), path.join(WR, 'hub'), { recursive: true });
  fs.copyFileSync(path.join(REPO, 'package.json'), path.join(WR, 'package.json'));
  fs.rmSync(path.join(WR, 'hub', 'lib', 'sense.mjs'));
  const wr = (a) => { try { execSync(`node ${WR}/hub/hub.mjs ${a}`, { stdio: 'pipe', env: { ...process.env, HUBD_DIR: WR } }); return { code: 0, err: '' }; } catch (e) { return { code: e.status, err: String(e.stderr || '') }; } };
  const bs = wr('sense h1');
  ok(bs.code === 3 && /sense\.mjs/.test(bs.err), `hub: a module that fails to load exits 3 for hub sense, with the error printed — never 1, "no events" (got ${bs.code})`);
  ok(wr('status').code === 1, 'hub: another command of the family that cannot load keeps the exit code a crash always had');
  ok(wr('version').code === 0, 'hub: a command of another family does not load the broken module and answers');
  let good = 0; try { execSync(`node ${REPO}/hub/hub.mjs version`, { stdio: 'pipe' }); } catch (e) { good = e.status; }
  ok(good === 0, 'hub: the wrapper runs the CLI as before');
  // The command word is not checked as a flag of its own command: `hub --version` printed the
  // version and then exited 1 with "unknown flag: --version", so a script reading it saw a failure.
  for (const w of ['--version', '-v']) {
    const r = cli([w], { cwd: WR, env: { HUBD_DIR: WR } });
    ok(r.code === 0 && /^hubd \S+/m.test(r.stdout) && !/unknown flag/.test(r.stderr || ''),
      `hub ${w}: prints the version and exits 0 (got ${r.code}: ${r.out.split('\n')[0]})`);
  }
  ok(cli(['--version', '--nonsense'], { cwd: WR, env: { HUBD_DIR: WR } }).code === 1, 'hub --version --nonsense: a real unknown flag after the command still fails');
}

// ── the CLI: a flag no command reads is an error, and the help lists every command ──
const HL = mktmp();
{
  const fl = run('report --message x', { HUBD_DIR: HL, HUBD_AGENT: 'dev-t' });
  ok(fl.code === 1 && /unknown flag: --message/.test(fl.out), 'cli: a flag no command reads is an error, not silently dropped (use -m)');
  const hv = run('holds add zz --text x --human --by dev-t', { HUBD_DIR: HL, HUBD_AGENT: 'dev-t' });
  ok(hv.code === 1 && /flag --human needs a value, but the next word is the flag --by/.test(hv.out), 'cli: a value flag followed by another flag is an error, not that flag taken as its value');
  // every registered command has a help line; its first name is the one the line starts with
  const cliSrc = sourceText(...CLI_PARTS);
  const registered = [...new Set([...cliSrc.matchAll(/^command\((?:\['([^']+)'|'([^']+)')/gm)].map(m => m[1] || m[2]))].filter(n => !n.startsWith('_'));
  const help = run('--help', { HUBD_DIR: HL });
  const missing = registered.filter(n => !new RegExp('^  ' + n + '\\b', 'm').test(help.out));
  ok(help.code === 0 && registered.length > 40 && !missing.length, `cli: hub --help lists every command (missing: ${missing.join(', ') || 'none'})`);
  const qh = run('queue --help', { HUBD_DIR: HL });
  ok(qh.code === 0 && /queue gc/.test(qh.out) && !/^  status/m.test(qh.out), 'cli: hub <cmd> --help prints that command\'s lines only');
  const sub = run('cards', { HUBD_DIR: HL });
  ok(sub.code === 1 && /no such subcommand/.test(sub.out) && /cards compact/.test(sub.out), 'cli: a command without its subcommand says so and lists them');
}

// ── init scaffolds a team folder, and a second run changes nothing ──
{
  const IN = mktmp(), team = path.join(IN, 'team'); fs.mkdirSync(team);
  const i1 = cli(['init', team]);
  ok(i1.code === 0 && /created/i.test(i1.out), 'init: exit 0, and it says what it created');
  ok(['AGENTS.md', 'INBOX.md', 'queues/README.md', '.gitignore'].every(f => fs.existsSync(path.join(team, f))),
    'init: AGENTS.md, INBOX.md, queues/README.md and .gitignore are there');
  // the template describes the CURRENT queue model: a fresh team root otherwise gets a manual contradicting HUBD.md
  ok(/subscriber-roles\.json/.test(fs.readFileSync(path.join(team, 'queues', 'README.md'), 'utf8')), 'init: queues/README.md documents fan-out (subscriber-roles.json)');
  const kept = ['AGENTS.md', 'INBOX.md', 'queues/README.md'], before = kept.map(f => fs.readFileSync(path.join(team, f), 'utf8'));
  const i2 = cli(['init', team]);
  ok(i2.code === 0 && /exists/i.test(i2.out), 'init again: exit 0, and it says the files exist');
  ok(kept.every((f, k) => fs.readFileSync(path.join(team, f), 'utf8') === before[k]), 'init again: AGENTS.md, INBOX.md and queues/README.md are byte-for-byte what they were');
  ok(cli(['init', path.join(IN, 'nope')]).code !== 0, 'init: a folder that does not exist is an error');
  // The connect line is pasted as printed, so it names an author and the hub this shell is using:
  // without HUBD_AGENT every MCP write is refused or floored, without HUBD_DIR it is ~/.hubd.
  const connect = (env) => (cli(['init', team], { env }).stdout.match(/Connect an agent: +(.+)/) || [])[1] || '';
  const c1 = connect({ HUBD_DIR: team, HUBD_TEAM_DIR: undefined, HUBD_NODE: 'oak', HUBD_AGENT: 'someone-else' });
  ok(c1 === `claude mcp add --scope user hubd --env HUBD_AGENT=dev-<project> --env HUBD_DIR=${team} --env HUBD_NODE=oak -- npx -y @bzdos/hubd`,
    `init: the connect line carries HUBD_AGENT and the hub's own env (got ${c1})`);
  const c2 = connect({ HUBD_DIR: undefined, HUBD_TEAM_DIR: undefined, HUBD_NODE: undefined, PROJECT_HUB_DIR: undefined, HOME: IN });
  ok(c2 === 'claude mcp add --scope user hubd --env HUBD_AGENT=dev-<project> -- npx -y @bzdos/hubd', `init: with the default hub only the author is added (got ${c2})`);
  const spaced = path.join(IN, 'a team'); fs.mkdirSync(spaced);
  const c3 = connect({ HUBD_DIR: spaced, HUBD_TEAM_DIR: undefined, HUBD_NODE: undefined });
  ok(c3.includes(`--env 'HUBD_DIR=${spaced}'`), `init: a value with a space is quoted for the shell (got ${c3})`);
}

// ── an unknown command is an error; no arguments is the help ──
{
  const u = cli(['definitely-not-a-cmd']);
  ok(u.code !== 0 && /unknown command/i.test(u.out), 'cli: an unknown command is an error that says so');
  const h = cli([]);
  ok(h.code === 0 && /\binit\b/.test(h.out) && /\bdoctor\b/.test(h.out), 'cli: no arguments prints the help, exit 0');
}

// ── the argument parser: a flag is never taken for the text, whatever the order ──
{
  const P = mktmp(), env = { HUBD_DIR: P, HUBD_TEAM_DIR: P };
  // `hub task add -p x --by y` used to file a task whose text was "-p", forever, in an append-only log
  const t = cli(['task', 'add', '-p', 'smokeproj', '--by', 'smoke'], { env });
  ok(t.code !== 0 && /Text required/.test(t.out), 'task add: a flag where the text belongs is refused with the usage');
  ok(!fs.readdirSync(P).filter(f => /^tasks\..*\.events\.jsonl$/.test(f)).some(f => /"text":"-p"/.test(fs.readFileSync(path.join(P, f), 'utf8'))),
    'task add: and nothing is written');

  // bodies that were literally "--from", "--text", "--agent": the parser took args[3] blindly
  const qdir = path.join(P, 'queues');
  const blocks = () => (fs.existsSync(qdir) ? fs.readdirSync(qdir) : []).filter(f => /^qs\..*\.queue\.md$/.test(f))
    .map(f => fs.readFileSync(path.join(qdir, f), 'utf8')).join('').split(/^## \d{4}-\d{2}-\d{2} .*$/m).slice(1);
  const last = () => { const b = blocks(); return (b[b.length - 1] || '').replace(/^\n/, ''); };
  const send = (argv, input) => cli(['queue', 'send', 'qs', '--new-reader', ...argv], { env, input });
  ok(send(['line one\nline two', '--from', 'smoke']).code === 0 && /^line one\nline two$/m.test(last()), 'queue send: a multiline positional body lands whole');
  ok(send(['--from', 'smoke', 'flag before text']).code === 0 && /^flag before text$/m.test(last()), 'queue send: --from before the text, and the body is the text, not the word --from');
  ok(send(['--from', 'smoke', '--text', '- starts with a dash']).code === 0 && /^- starts with a dash$/m.test(last()), 'queue send: --text carries a body that starts with -');
  ok(send(['--agent', 'smoke', 'agent alias']).code === 0 && /^agent alias$/m.test(last()), 'queue send: --agent names the sender and the body is intact');
  const n = blocks().length;
  const r1 = send(['-oops', '--from', 'smoke']), r2 = send(['text', '--nope', 'x', '--from', 'smoke']), r3 = send(['--from', 'smoke']);
  ok(r1.code !== 0 && /unknown flag -oops/.test(r1.out), 'queue send: a bare body starting with - is refused with an explicit error');
  ok(r2.code !== 0 && /unknown flag --nope/.test(r2.out), 'queue send: an unknown flag is an error, not a swallowed body');
  ok(r3.code !== 0 && blocks().length === n, 'queue send: a missing body is an error, and none of the refused sends wrote anything');
  const big = Array.from({ length: 120 }, (_, i) => `line ${i}: "quotes" $dollars \`ticks\` \\backslash %percent -- \u00fcn\u00efc\u00f8d\u00e9`).join('\n') + '\n';
  ok(Buffer.byteLength(big) > 8000 && send(['-', '--from', 'smoke'], big).code === 0 && last().replace(/\n+$/, '\n') === big,
    'queue send: an 8 KB stdin body with quotes, dollars, ticks and backslashes arrives byte-for-byte');

  const c1 = cli(['claim', '--agent', 'smoke', '-t', '5', 'smokeproj', 'src/**'], { env });
  ok(c1.code === 0 && /^Lock: /m.test(c1.out), 'claim: flags before the positionals still claim');
  ok(cli(['claim', 'check', 'src/a.ts', '-p', 'smokeproj', '--agent', 'other'], { env }).code === 1, "claim: the area claimed was 'src/**', not '--agent' (check finds it)");
  const c3 = cli(['claim', 'smokeproj', 'x', '--bogus', '1', '--agent', 'smoke'], { env });
  ok(c3.code !== 0 && /unknown flag --bogus/.test(c3.out), 'claim: an unknown flag is refused, not swallowed as the area');
  const tid = (/^Task #(\S+) added/m.exec(cli(['task', 'add', 'close me', '-p', 'smokeproj', '--by', 'smoke'], { env }).out) || [])[1];
  const td = cli(['task', 'done', '--by', 'smoke', '--why', 'smoke: closed on what the test checked', String(tid)], { env });
  ok(tid && td.code === 0 && /closed/.test(td.out), 'task done: --by before the id closes the id, not the word --by');
  const uid = (/^Task #(\S+) added/m.exec(cli(['task', 'add', 'move me', '-p', 'smokeproj', '--assignee', 'old-role', '--by', 'smoke'], { env }).out) || [])[1];
  const tu = cli(['task', 'update', '--by', 'smoke', String(uid), '--assignee', 'new-role', '-i', 'high'], { env });
  const tg = cli(['task', 'get', String(uid)], { env });
  ok(uid && tu.code === 0 && /@new-role/.test(tu.out) && /high · @new-role/.test(tg.out), 'task update: --assignee and -i change the task, flags in any order');
  const tn = cli(['task', 'update', String(uid), '--by', 'smoke'], { env });
  ok(tn.code !== 0 && /nothing to change/.test(tn.out), 'task update: nothing to change is an error, not a silent no-op');
  // task get --json took the flag and printed the text view anyway
  const tj = cli(['task', 'get', String(uid), '--json'], { env });
  let tjo = null; try { tjo = JSON.parse(tj.stdout); } catch {}
  ok(tj.code === 0 && tjo && String(tjo.task.id) === String(uid) && tjo.task.assignee === 'new-role' && Array.isArray(tjo.blockedBy) && Array.isArray(tjo.blocks),
    `task get --json: stdout is one JSON object, the task with its links (task ${tjo && tjo.task && tjo.task.id}, id ${uid})`);
  const tjf = cli(['task', 'get', '--json', String(uid)], { env });
  let tjfo = null; try { tjfo = JSON.parse(tjf.stdout); } catch {}
  ok(tjfo && String(tjfo.task.id) === String(uid), 'task get: --json before the id reads the same task');
  ok(!/^#\S+ \[/m.test(tj.stdout) && /^#\S+ \[smokeproj\] open/.test(tg.out), 'task get: the text view is unchanged without --json');
}

// ── presence and the log have a machine-readable form ──
// Fleet tooling regex-parsed the one-line renders, and for presence read presence/*.json behind the hub's back.
{
  const J = mktmp(), env = { HUBD_DIR: J, HUBD_TEAM_DIR: J };
  cli(['heartbeat', 'json-probe', '--status', 'a status longer than the eleven columns of the table'], { env });
  let pj = null; try { pj = JSON.parse(cli(['presence', '--json'], { env }).stdout); } catch {}
  const a = pj && pj.agents.find(x => x.agent === 'json-probe');
  ok(a && a.status.includes('eleven columns') && 'alive' in a && Array.isArray(pj.coverage), 'presence --json: the full status, alive and coverage, the object hub_presence returns');
  cli(['report', '-p', 'jsonproj', '--agent', 'smoke', '-k', 'note', '-m', 'json log entry'], { env });
  let lj = null; try { lj = JSON.parse(cli(['log', 'jsonproj', '-n', '5', '--json'], { env }).stdout); } catch {}
  ok(Array.isArray(lj) && lj.some(e => e.agent === 'smoke' && e.project === 'jsonproj' && e.text.includes('json log entry') && e.ts), 'log --json: entries with ts, project, agent and text');
  // -p named nothing to log: `hub log -p jsonproj` printed every project's journal
  cli(['report', '-p', 'otherproj', '--agent', 'smoke', '-k', 'note', '-m', 'other project entry'], { env });
  const of = (...a) => { try { return JSON.parse(cli(['log', ...a, '--json'], { env }).stdout).map(e => e.project); } catch { return null; } };
  const pj1 = of('-p', 'jsonproj'), pj2 = of('--project', 'jsonproj');
  ok(pj1 && pj1.length && pj1.every(p => p === 'jsonproj') && pj2 && pj2.length && pj2.every(p => p === 'jsonproj'),
    'log -p / --project: the journal of that project only, as with the project as the first word');
  ok(cli(['log', 'jsonproj', '-p', 'otherproj'], { env }).code === 1, 'log: two different projects are refused, not one picked');
}


// ── the log by window, author and addressee ──
// A sensor read the journal files itself to find the orders sent to its roles, and kept only their
// last megabyte: an older order was not there to find. --since reads all of a window, --to filters
// by addressee, and the text line keeps its format, since scripts match it.
{
  const L = mktmp(), env = { HUBD_DIR: L, HUBD_TEAM_DIR: L };
  cli(['report', '-p', 'logproj', '--agent', 'alice', '-m', 'TO: worker\nhello worker'], { env });
  cli(['report', '-p', 'logproj', '--agent', 'bob', '-m', 'TO: reviewer, worker\nboth of you'], { env });
  cli(['report', '-p', 'logproj', '--agent', 'bob', '-m', 'NOTE: nobody in particular'], { env });
  fs.appendFileSync(path.join(L, 'journal.old.jsonl'),
    JSON.stringify({ ts: '2020-01-01 00:00', project: 'logproj', agent: 'alice', kind: 'note', text: 'long ago', to: 'worker' }) + '\n');
  const texts = (argv) => { try { return JSON.parse(cli(['log', ...argv, '--json'], { env }).stdout).map(e => e.text); } catch { return null; } };
  ok(String(texts(['--to', 'worker'])) === 'long ago,hello worker,both of you', `log --to: the entries addressed to the role, one among several included (${texts(['--to', 'worker'])})`);
  ok(String(texts(['--to', 'worker', '--agent', 'alice'])) === 'long ago,hello worker', 'log --agent: and only the ones that author wrote');
  ok(String(texts(['logproj', '--since', '1h', '--to', 'worker'])) === 'hello worker,both of you', 'log --since: the window, and nothing older');
  ok(texts(['--since', '1h']).length === 3 && texts(['--since', '1h', '-n', '1']).length === 1, 'log --since: all of the window, unless -n caps it too');
  ok(String(texts(['--since', '2019-12-31', '--agent', 'alice'])) === 'long ago,hello worker', 'log --since: a time as well as a duration');
  const line = cli(['log', '--to', 'worker', '--agent', 'alice', '-n', '1'], { env });
  ok(/^\d{4}-\d\d-\d\d \d\d:\d\d(:\d\d)? \[logproj\/alice\] note: hello worker\n$/.test(line.stdout), `log: the text line keeps its format, the addressee is in --json only (${JSON.stringify(line.stdout)})`);
  ok(cli(['log', '--since', '3x'], { env }).code === 1 && cli(['log', '--to'], { env }).code === 1 && cli(['log', '-n', '0'], { env }).code === 1,
    'log: a window it cannot read, a flag without its value and a count of 0 are refused');
}


// ── report --to: the CLI addresses a report as hub_report's `to` does ──
// The flag existed on `log` only: a script that filed a report could name its addressee in a TO:
// line inside the text, and nowhere else.
{
  const R = mktmp(), env = { HUBD_DIR: R, HUBD_TEAM_DIR: R };
  cli(['resource', 'set', 'peer-role', '--type', 'role', '--attr', 'rank=worker', '-m', 'a peer'], { env: { ...env, HUBD_AGENT: 'owner' } });
  const r = cli(['report', '-p', 'toproj', '--agent', 'alice', '--to', 'peer-role', '-m', 'COMM: the build box is back'], { env });
  let lj = null; try { lj = JSON.parse(cli(['log', 'toproj', '--to', 'peer-role', '--json'], { env }).stdout); } catch {}
  const q = fs.readdirSync(path.join(R, 'queues')).filter(f => f.startsWith('peer-role.') && f.endsWith('.queue.md')).map(f => fs.readFileSync(path.join(R, 'queues', f), 'utf8')).join('');
  ok(r.code === 0 && /delivered to the queue of peer-role/.test(r.stdout) && /the build box is back/.test(q) && Array.isArray(lj) && lj.length >= 1,
    `report --to: delivered to the role's queue and addressed in the journal (code ${r.code}, ${JSON.stringify(r.stdout)})`);
  ok(cli(['report', '-p', 'toproj', '--agent', 'alice', '--to', '-m', 'x'], { env }).code === 1, 'report --to with no role is refused');
}


// Every write a script makes can be read back as one JSON object, and a waiter outside MCP can
// name the process its hand-outs belong to.
{
  const R = mktmp(), env = { HUBD_DIR: R, HUBD_TEAM_DIR: R, HUBD_AGENT: undefined };
  const json = (...argv) => { const r = cli(argv, { env }); let v = null; try { v = JSON.parse(r.stdout); } catch {} return { ...r, v }; };
  const rep = json('report', '-p', 'jp', '--agent', 'alice', '-m', 'FACT: the report answers in JSON', '--json');
  ok(rep.code === 0 && rep.v && rep.v.facts === 1, `report --json: the result as one object (${rep.out.trim()})`);
  const lock = json('claim', 'jp', 'src/**', '--agent', 'alice', '--json');
  ok(lock.code === 0 && lock.v && lock.v.claim && lock.v.claim.id, `claim --json: the claim (${lock.out.trim()})`);
  const taken = cli(['claim', 'jp', 'src/**', '--exclusive', '--agent', 'bob'], { env });
  ok(taken.code === 1 && !/unknown flag/.test(taken.out), `claim <proj> <area> --exclusive: refused for a held area, not as a flag (${taken.out.trim()})`);
  const held = json('claim', 'check', 'src/a.js', '-p', 'jp', '--agent', 'bob', '--json');
  ok(held.code === 1 && held.v && held.v.holders.length === 1, `claim check --json: holders, exit 1 as printed (${held.out.trim()})`);
  const added = cli(['task', 'add', 'a task to start', '-p', 'jp', '--by', 'alice'], { env });
  const started = json('claim', '--task', String((/#([\w-]+)/.exec(added.stdout) || [])[1]), '--agent', 'alice', '--json');
  ok(started.code === 0 && started.v && started.v.claim, `claim --task --json: the claim (${started.out.trim()})`);
  const beat = json('heartbeat', 'alice', '--role', 'jr', '--json');
  ok(beat.code === 0 && beat.v && beat.v.agent === 'alice', `heartbeat --json: the record (${beat.out.trim()})`);

  cli(['resource', 'set', 'jr', '--type', 'role', '--attr', 'rank=head', '-m', 'a head'], { env: { ...env, HUBD_AGENT: 'owner' } });
  const roles = json('role', 'list', '--json');
  ok(roles.code === 0 && roles.v && roles.v.roles.map((x) => x.role + ':' + x.rank + ':' + x.status).join() === 'jr:head:live',
    `role list --json: the role cards (${roles.out.trim()})`);
  ok(/^jr {2}head {2}live/m.test(cli(['role', 'list'], { env }).stdout), 'role list: a line per role');

  cli(['queue', 'send', 'jr', '--from', 'alice', 'do the thing'], { env });
  const gone = spawnSync(process.execPath, ['-e', '0']).pid;
  const first = json('queue', 'wait', 'jr', '--timeout', '5', '--holder', 'p-' + gone, '--json');
  ok(first.code === 0 && first.v && first.v.changed && /do the thing/.test(first.v.text), `queue wait --json: the result (${first.out.trim()})`);
  const again = json('queue', 'wait', 'jr', '--timeout', '5', '--holder', 'p-' + process.pid, '--json');
  ok(again.code === 0 && /do the thing/.test((again.v || {}).text || ''), `queue wait --holder: a block whose holder is gone is handed out again (${again.out.trim()})`);
  const none = json('queue', 'wait', 'jr', '--timeout', '1', '--holder', 'p-' + process.pid, '--json');
  ok(none.code === 2 && none.v && none.v.changed === false, `queue wait --json: nothing new exits 2 (${none.out.trim()})`);
  for (const argv of [['--holder'], ['--holder', 'me']]) {
    const bad = cli(['queue', 'wait', 'jr', '--timeout', '1', ...argv], { env });
    ok(bad.code === 1 && /--holder is p-<pid>/.test(bad.out), `queue wait ${argv.join(' ')} is refused`);
  }
}

// ── a value flag never takes the flag after it, whatever the verb ──
{
  const SW = mktmp();
  const env = { HUBD_DIR: SW, HUBD_TEAM_DIR: SW, HUBD_AGENT: 'dev-t' };
  cli(['init', SW], { env });
  cli(['task', 'add', 'the one task', '-p', 'web'], { env });
  const before = () => fs.readdirSync(SW).filter(f => f.endsWith('.jsonl')).map(f => f + ':' + fs.readFileSync(path.join(SW, f), 'utf8')).join();
  const was = before();
  for (const argv of [
    ['task', 'add', 'x', '-p', 'web', '--by', '--json'],
    ['task', 'update', '1', '--text', '--replace', '--by', 'dev-t'],
    ['report', '-p', 'web', '-m', 'hi', '--agent', '--json'],
    ['next', 'go', '-p', '--json'],
    ['heartbeat', 'dev-t', '--status', '--json'],
    ['log', '--since', '--json'],
  ]) {
    const r = cli(argv, { env });
    ok(r.code === 1 && /needs a value, but the next word is the flag/.test(r.out), `${argv.join(' ')} is refused (got ${r.out.slice(0, 90)})`);
  }
  ok(before() === was, 'and none of the refused commands wrote a line');
  const sw = cli(['stats', '--check', '--json'], { env });
  ok(!/needs a value/.test(sw.out), `stats --check is a switch there (got ${sw.out.slice(0, 90)})`);

  // the guard knows the flags by a list: every flag a family reads as a value is on it
  const { VALUE_FLAGS } = await import('../../hub/lib/cli/args.mjs');
  const src = sourceText(...CLI_PARTS);
  const read = [...src.matchAll(/\b(?:getFlag|getFlags|flag|str|val|each)\('(-[^']+)'\)/g)].map(m => m[1]);
  for (const m of src.matchAll(/values: \[([^\]]*)\]/g)) read.push(...[...m[1].matchAll(/'(-[^']+)'/g)].map(x => x[1]));
  const switches = new Set(['--json', '--apply', '--force', '--dry', '--private', '--alive', '--print', '--prompt', '--verify', '--uninstall']);
  const off = [...new Set(read)].filter(f => !VALUE_FLAGS.has(f) && !switches.has(f));
  ok(read.length > 100 && !off.length, `every value flag the families read is guarded (${read.length} reads, missing: ${off.join(' ') || 'none'})`);
}

done();
