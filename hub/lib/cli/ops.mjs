// cli/ops.mjs — commands about the installation and the hub folder: init, setup, doctor, gc, secrets, serve.
import path from 'node:path';
import fs from 'node:fs';
import readline from 'node:readline';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { ensureProtocol, harvestPrompt, runSync } from '../core/env-sync.mjs';
import { HUB, slugify, PROJ, now, VERSION } from '../base/env.mjs';
import { scaffoldTeam } from '../scaffold.mjs';
import { runDoctor } from '../doctor.mjs';
import { runSetup } from '../setup.mjs';
import { resolveQueueRoot } from '../queue/files.mjs';
import {
  setSecret, getSecret, secretPath, listSecrets, secretsRoot, auditModes, backupSecret, restoreSecret, verifyBackups, backupDir, removeSecret,
} from '../secrets.mjs';
import { templateNames, renderPrompt, lineDiff } from '../prompts.mjs';
import { runHubGc } from '../gc.mjs';
import { coldInit, coldMove, coldPlan } from '../cold.mjs';
import { appendWhole, digestOf, readText, replaceFile } from '../base/fs.mjs';
import { sh } from '../base/git.mjs';
import { journalAppend } from '../core/journal-write.mjs';
import { demoTarget, writeDemo } from '../demo.mjs';
import { startServer } from '../serve.mjs';
import { command } from './registry.mjs';
import { die, done, args, getFlag, positionals, writeAllSync, authorOrDie, pad } from './args.mjs';

const __filename = fileURLToPath(new URL('../../cli.mjs', import.meta.url));   // the command's own file, as a user and a git hook call it

command('upgrade', () => {
  const r = ensureProtocol(true);
  if (!r.ok) die('could not materialise HUBD.md (protocol source missing?)');
  console.log(r.wrote ? `HUBD.md → v${r.version}` + (r.from ? ` (was v${r.from})` : ' (new)') : `HUBD.md already current (v${r.version})`);
  console.log('  agents read it for hub mechanics; team rules stay in AGENTS.md');
  done(0);
});

command('init', () => {
  const pathArg = args.filter(a => !a.startsWith('-'))[1] ?? null;
  const here = args.includes('--here');

  /* `init` scaffolds a TEAM folder, and the folder it means with no argument is your hub, not the
   * directory you happen to stand in. It used to take the cwd, which scattered AGENTS.md, INBOX.md,
   * queues/, specs/ and .gitignore into ~ for a newcomer who ran it from their home, and into
   * somebody's source checkout for a developer who ran it from a repo (this project's own
   * .gitignore carries /queues/ and /INBOX.md entries: the scar of that misroute, papered over, and
   * it happened again while healthchecking 0.9.0). A guard that refused only inside a checkout
   * left every other directory open, so the default moved instead: HUB is where `hub doctor`,
   * `hub serve` and every other command look. A folder you name, or --here for this one, is
   * still scaffolded wherever it is. */
  const targetDir = pathArg ? path.resolve(pathArg) : here ? process.cwd() : HUB;

  if (pathArg && !fs.existsSync(targetDir)) {
    die('Folder not found: ' + targetDir);
  }
  if (!pathArg && !here) fs.mkdirSync(targetDir, { recursive: true });
  console.log('scaffolding a team folder in ' + targetDir + (pathArg || here ? '' : '  (your hub base)'));
  // The team root is the one folder the queues and AGENTS.md are read from, and it is the hub base
  // unless HUBD_TEAM_DIR names another. Said here, because `hub doctor` would otherwise report
  // them missing from a folder this run never touched.
  const teamEnv = process.env.HUBD_TEAM_DIR || process.env.HUBD_QUEUE_DIR;
  if (!pathArg && !here && teamEnv && path.resolve(teamEnv) !== path.resolve(HUB))
    console.log('  note: your team root is ' + teamEnv + ', not the hub base; queues and AGENTS.md are read from there (hub init ' + teamEnv + ')');

  scaffoldTeam(targetDir, { log: (l) => console.log(l) });

  console.log('');
  console.log('Next steps:');
  /* The line is meant to be pasted, so it carries what the agent needs to be the same hub as this
   * shell: an author (without HUBD_AGENT every MCP write is refused or floored to a session
   * suffix), and whichever of HUBD_DIR, HUBD_TEAM_DIR, HUBD_NODE is set here — without them the
   * agent would connect to ~/.hubd, not to the hub just scaffolded. */
  const q = (v) => /^[\w@%+=:,./<>-]+$/.test(v) ? v : "'" + v.replace(/'/g, "'\\''") + "'";
  const envs = ['HUBD_AGENT=dev-<project>', ...['HUBD_DIR', 'HUBD_TEAM_DIR', 'HUBD_NODE']
    .filter(k => process.env[k]).map(k => k + '=' + process.env[k])];
  console.log('  Connect an agent:  claude mcp add --scope user hubd ' + envs.map(e => '--env ' + q(e)).join(' ') + ' -- npx -y @bzdos/hubd');
  console.log('                     (name HUBD_AGENT for the function the agent performs, not the model)');
  console.log('  Or, checked:       hub setup --harness claude|gemini|opencode|omp|dsh --agent dev-<project>');
  console.log('  Check setup:       hub doctor');
  console.log('  Full org template: hubd-company/ in the hubd repository');
  done(0);
});

command('doctor', () => done(runDoctor() ? 1 : 0));

/* hubd into a harness's MCP config, tried before it is written (lib/setup.mjs). The author is the
 * owner's to name, so it is asked for and never made up: on a terminal the command asks, anywhere
 * else it refuses without one. It writes no hub, so it is on the read-only list of the dispatch. */
command('setup', () => {
  const modes = ['--print', '--prompt', '--verify', '--check', '--uninstall'].filter(f => args.includes(f));
  if (modes.length > 1) die('hub setup: ' + modes.join(' and ') + ' are different runs; give one');
  const harness = getFlag('--harness'), scope = getFlag('--scope'), hub = getFlag('--hub');
  let agent = getFlag('--agent');
  for (const [f, v] of [['--harness', harness], ['--scope', scope], ['--hub', hub], ['--agent', agent]])
    if (v === true || (typeof v === 'string' && v.startsWith('--'))) die(`hub setup: ${f} needs a value`);
  if (!harness) die('hub setup: --harness claude|gemini|opencode|omp|dsh is required (another harness: --harness <id> --prompt)');
  const mode = modes.length ? modes[0].slice(2) : 'install';
  const go = (a) => runSetup({ harness, agent: a, scope: scope || 'user', hub: hub ? path.resolve(hub) : null, mode })
    .then(code => done(code), e => die(e && e.message ? e.message : String(e)));
  if (agent || mode === 'check' || mode === 'uninstall') return go(agent);
  if (!process.stdin.isTTY) die('hub setup: --agent <name> is required: the name this agent signs its work with, ' +
    'for the function it performs (dev-shop, reviewer-api). It is the owner\'s choice, so hub setup does not make one up.');
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  rl.question('Name this agent signs its work with, for the function it performs (e.g. dev-shop): ', (a) => { rl.close(); go(a.trim()); });
});

command('secret', () => {
  const sub = args[1];
  const teamRoot = (() => { try { return resolveQueueRoot(); } catch { return null; } })();
  const name = args[2];
  try {
    if (sub === 'set') {
      if (!name) die('Usage: hub secret set <name>   (value is read from stdin)');
      // stdin only. A value in argv is visible in `ps` to every user on the box
      // and lands in the typist's shell history; there is no flag for it on
      // purpose.
      const value = fs.readFileSync(0);   // Buffer: a binary secret must survive
      if (!value.length) die('nothing on stdin — pipe the value in, e.g. `printf %s "$V" | hub secret set NAME`');
      const { file, bytes } = setSecret(name, value, { teamRoot });
      console.log(`stored ${name} (${bytes} bytes, 0600) at ${file}`);
      console.log('NOT encrypted at rest: this is a 0600 file outside the replicated hub, nothing more.');
      done(0);
    } else if (sub === 'get') {
      if (!name) die('Usage: hub secret get <name>');
      process.stdout.write(getSecret(name, { teamRoot }));   // Buffer, written raw
      done(0);
    } else if (sub === 'path') {
      if (!name) die('Usage: hub secret path <name>');
      console.log(secretPath(name, { teamRoot }));
      done(0);
    } else if (sub === 'list' || sub === undefined) {
      const rows = listSecrets({ teamRoot });
      console.log(`secrets in ${secretsRoot()} (outside the hub, never replicated):`);
      if (!rows.length) console.log('  (none)');
      for (const r of rows) console.log(`  ${r.name}  ${r.bytes} bytes  ${r.mode}  ${r.modified}`);
      const bad = auditModes({ teamRoot });
      for (const b of bad) console.log(`  ! ${b.path} is ${b.mode}, want ${b.want}`);
      done(bad.length ? 1 : 0);
    } else if (sub === 'backup') {
      const names = name ? [name] : listSecrets({ teamRoot }).map(r => r.name).filter(n => n !== 'backup-passphrase');
      if (!names.length) die('nothing to back up');
      for (const n of names) {
        const { file, bytes } = backupSecret(n, { teamRoot });
        console.log(`  ${n} -> ${file} (${bytes} bytes, AES-256)`);
      }
      console.log(`\nThese ride the hub's replication, so they survive losing this disk.`);
      console.log(`They do NOT survive losing this machine unless the passphrase is also`);
      console.log(`kept somewhere else — it lives only in ${secretsRoot()}, outside the hub`);
      console.log(`on purpose. A backup whose key exists in exactly one place is a backup`);
      console.log(`of nothing.`);
      done(0);
    } else if (sub === 'restore') {
      if (!name) die('Usage: hub secret restore <name>');
      const { file, bytes } = restoreSecret(name, { teamRoot });
      console.log(`restored ${name} (${bytes} bytes) to ${file}`);
      done(0);
    } else if (sub === 'verify') {
      const rows = verifyBackups({ teamRoot });
      console.log(`encrypted backups in ${backupDir(teamRoot)}:`);
      if (!rows.length) console.log('  (none)');
      let bad = 0;
      for (const r of rows) {
        console.log(`  ${r.name}: ${r.status}`);
        if (/FAIL|DIFFERS/.test(r.status)) bad++;
      }
      done(bad ? 1 : 0);
    } else if (sub === 'rm') {
      if (!name) die('Usage: hub secret rm <name>');
      console.log(removeSecret(name, { teamRoot }) ? `removed ${name}` : `no secret named ${name}`);
      done(0);
    } else {
      die('secret subcommands: set <name> (stdin), get <name>, path <name>, list, backup [name], restore <name>, verify, rm <name>');
    }
  } catch (e) { die(e.message); }
});

command('harvest', () => {
  const p = harvestPrompt();
  if (!p) die('HARVEST.md not found in this hubd package');
  console.log(p);   // paste-able Harvest Protocol prompt — ships with the code, not the repo
  done(0);
});

/* A role's rules from prompts/meta (lib/prompts.mjs). Exit 1 means only "--check found the file
 * different from the render", so a loop can tell stale rules from a broken template or a missing
 * variable, which exit 2 and write nothing. */
command('prompts', () => {
  const fail = (m) => { console.error('Error: ' + m); process.exit(2); };
  const usage = 'hub prompts render <template> [--vars <json|file>] [--out <file> | --check <file>]';
  if (args[1] !== 'render') fail(`${usage}\n  templates: ${templateNames().join(', ')}`);
  let pos;
  try { pos = positionals(2, { values: ['--vars', '--out', '--check'] }); } catch (e) { fail(e.message); }
  if (pos.length !== 1) fail(`${usage}\n  templates: ${templateNames().join(', ')}`);
  const flag = (n) => { const v = getFlag(n); if (v === true) fail(`${n} needs a value`); return v; };
  const varsArg = flag('--vars'), out = flag('--out'), check = flag('--check');
  if (out && check) fail('--out and --check are two different runs: pick one');
  let vars = {};
  if (varsArg) {
    const inline = varsArg.trimStart().startsWith('{');
    let src = varsArg;
    if (!inline) { try { src = fs.readFileSync(varsArg, 'utf8'); } catch (e) { fail(`--vars ${varsArg}: ${e.code === 'ENOENT' ? 'no such file' : e.message}`); } }
    try { vars = JSON.parse(src); } catch (e) { fail(`--vars${inline ? '' : ' ' + varsArg}: not JSON (${e.message})`); }
  }
  let text;
  try { text = renderPrompt(pos[0], vars); } catch (e) { fail(e.message); }
  if (check) {
    let have = null;
    try { have = fs.readFileSync(check, 'utf8'); } catch {}
    if (have === text) { console.log(`${check}: matches the render of ${pos[0]}`); done(0); }
    if (have === null) { console.error(`${check}: missing — the render of ${pos[0]} has ${text.split('\n').length} lines`); process.exit(1); }
    console.error(`${check} differs from the render of ${pos[0]} (- only in the file, + only in the render):`);
    console.error(lineDiff(have, text).join('\n'));
    process.exit(1);
  }
  if (out) {
    const tmp = `${out}.tmp.${process.pid}`;
    try { fs.writeFileSync(tmp, text); fs.renameSync(tmp, out); } catch (e) { try { fs.unlinkSync(tmp); } catch {} fail(`--out ${out}: ${e.message}`); }
    done(0);
  }
  writeAllSync(1, text);
  done(0);
});

command('gc', () => {
  /* The classes that are judged by name (lib/gc.mjs): listed first, moved only with --apply --by.
   * Nothing is ever unlinked from the mesh — a queue goes to queues/archive/ with its bytes intact,
   * which is the one deletion mesh-sync accepts. */
  const daysF = getFlag('--days');
  let g;
  try { g = runHubGc({ days: typeof daysF === 'string' ? parseInt(daysF, 10) : 14, apply: args.includes('--apply'), by: args.includes('--apply') ? authorOrDie('--by') : undefined }); }
  catch (e) { die(e.message); }
  if (args.includes('--json')) { console.log(JSON.stringify(g)); done(0); }
  for (const n of g.notes) console.log('  note: ' + n);
  const show = (title, rows, fmt) => { if (!rows.length) return; console.log(`\n${title} (${rows.length}):`); for (const x of rows) console.log('  ' + fmt(x)); };
  const L = g.local;
  show('this node\'s own litter (never synced)', [
    ...L.locks.map(f => 'stale lock ' + f), ...L.backups.map(f => 'task cache backup ' + f), ...L.tmp.map(f => 'stale tmp ' + f),
    ...L.readers.map(n => 'idle reader ' + n + ' → .qstate/_archive/'), ...(L.sessions ? [L.sessions + ' session record(s) older than 7d'] : []),
  ], x => x);
  show(`queues of no live role, untouched ${g.days}d+, that this node may archive`, g.queues, q => `${pad(q.file, 44)} ${pad(q.reason, 20)} ${pad(q.idleDays + 'd', 5)} ${pad(q.bytes + 'B', 8)} ${q.whose}`);
  show('left where they are', g.skipped, q => `${pad(q.file, 44)} ${q.why}`);
  show(`closed files untouched ${g.days}d+, to move into cold/`, g.cold.files, x => `${pad(x.file, 44)} ${x.bytes}B`);
  show('dead waiter markers', g.waiters, w => `${w.file}  (pid ${w.pid ?? '?'})`);
  show(`presence of names that are not roles, ${g.days}d+ old`, g.presence, p => `${pad(p.agent, 30)} last ${p.lastSeen}`);
  show('environment notices whose cause is gone', g.env, e => `${e.kind}: ${e.value}`);
  show('open tasks on names that are not live roles — decide per project, gc never touches them', g.tasks,
    t => `${pad(t.assignee, 24)} ${pad(t.reason, 20)} ${t.count} task(s) in ${t.projects.join(', ')}`);
  const litter = L.locks.length + L.backups.length + L.tmp.length + L.readers.length + L.sessions;
  if (!g.apply) {
    if (g.queues.length || g.cold.files.length || g.waiters.length || g.presence.length || g.env.length || litter) console.log(`\ndry run, nothing touched — apply with: hub gc --apply --by <you>${g.days !== 14 ? ' --days ' + g.days : ''}`);
    else console.log('\nnothing to clean');
  } else {
    console.log(`\narchived ${g.moved.length} queue file(s) to queues/archive/, removed ${g.waitersRemoved} waiter marker(s), archived ${g.presenceMoved} presence record(s), cleared ${g.envCleared} notice(s)`);
    console.log(`  local: removed ${g.localRemoved.removed} file(s), archived ${g.localRemoved.readers} idle reader(s), dropped ${g.localRemoved.sessions} session record(s)`);
    if (g.coldMoved.length) console.log(`  moved ${g.coldMoved.length} file(s) into cold/`);
    if (g.commit) console.log(`  one commit: ${g.commit} — mesh-sync carries it to every peer`);
    else if (g.moved.length) console.log(`  not committed${g.commitError ? ' (' + g.commitError + ')' : ''} — mesh-sync accepts the move on its next run, the bytes are in the archive`);
    for (const f of g.failed) console.log(`  FAILED ${f.file}: ${f.error}`);
  }
  done(0);
});

command('cold', () => {
  const what = args[1] && !args[1].startsWith('-') ? args[1] : 'status';
  const json = args.includes('--json'), daysF = getFlag('--days');
  const days = typeof daysF === 'string' ? parseInt(daysF, 10) : 0;
  const kindF = getFlag('--kind'), kind = typeof kindF === 'string' ? kindF : null;
  let r;
  try {
    if (what === 'init') r = coldInit({ url: positionals(2)[0] });
    else if (what === 'move' && args.includes('--apply')) r = coldMove({ days, kind });
    else if (what === 'move') r = coldPlan({ days, kind });
    else if (what === 'status') r = coldPlan({ days, kind: kind || 'all' });
    else die('hub cold [status | init [url] | move [--kind ledger,journal,history,queues] [--days N] [--apply]]');
  } catch (e) { die(e.message); }
  if (json) { console.log(JSON.stringify(r)); done(0); }
  if (what === 'init') {
    console.log(`${r.dir}: ${r.created ? (r.cloned ? 'cloned' : 'created') : 'already there'}${r.origin ? ', origin ' + r.origin : ', no origin'}`);
    done(0);
  }
  if (!r.ready) console.log('no cold repository here (hub cold init <url>)');
  for (const x of r.moved || r.files) console.log(`  ${pad(x.file, 44)} ${x.bytes}B -> cold/${x.to}`);
  for (const x of r.held) console.log(`  ${pad(x.file, 44)} stays: ${x.why}`);
  if (r.moved) {
    console.log(r.moved.length ? `moved ${r.moved.length} file(s); checked: ${r.before.lines} lines before = ${r.after.lines} lines that stay and are in cold, same digest` : 'nothing to move');
    if (r.moved.length && !r.commit) console.log('  the next mesh-sync sends cold first, then the removal');
  } else console.log(r.files.length ? `dry run, nothing touched — apply with: hub cold move${kind ? ' --kind ' + kind : ''} --apply${days ? ' --days ' + days : ''}` : 'nothing to move');
  done(0);
});

command('sync', () => {
  const pathArg = args[1] && !args[1].startsWith('-') ? args[1] : '.';
  const dir = path.resolve(pathArg);
  if (!fs.existsSync(dir)) die('Folder not found: ' + dir);
  const slug = slugify(path.basename(dir));
  const cardFile = path.join(PROJ, slug + '.md');
  let oldDigest = '';
  if (fs.existsSync(cardFile)) {
    oldDigest = digestOf(readText(cardFile) ?? '') || '';
  }
  const flagDigest = getFlag('-m') || getFlag('--digest');
  if (flagDigest && typeof flagDigest === 'string') {   // non-interactive (scriptable) sync
    const res = runSync({ path: dir, digest: flagDigest, agent: authorOrDie('--agent') });
    console.log(`Synced: ${res.project} → ${res.card}`);
    done(0);
  }
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const hint = oldDigest ? `[Enter = keep: "${oldDigest.slice(0, 60)}…"]` : '[new digest]';
  rl.question(`Digest ${hint}: `, (answer) => {
    rl.close();
    const digest = answer.trim() || oldDigest || undefined;
    const res = runSync({ path: dir, digest, agent: authorOrDie('--agent') });
    console.log(`Synced: ${res.project} → ${res.card}`);
    done(0);
  });
  // async readline keeps process alive until callback
});

command('install-hook', () => {
  const dir = path.resolve(args[1] || '.');
  const hooksDir = path.join(dir, '.git', 'hooks');
  if (!fs.existsSync(hooksDir)) die('Not a git repo: no .git/hooks in ' + dir);
  const hookFile = path.join(hooksDir, 'post-commit');
  const block = `# hubd >>>\nnode "${__filename}" _commit-hook "$(git rev-parse --show-toplevel)" &\n# <<< hubd\n`;
  if (fs.existsSync(hookFile)) {
    const existing = fs.readFileSync(hookFile, 'utf8');
    if (existing.includes('# hubd >>>')) {
      console.log('Hook already installed (idempotent)');
    } else {
      appendWhole(hookFile, '\n' + block);
      console.log('Block appended to existing hook');
    }
  } else {
    replaceFile(hookFile, '#!/bin/sh\n' + block);
  }
  fs.chmodSync(hookFile, 0o755);
  console.log('Hook: ' + hookFile);
  done(0);
});

command('_commit-hook', () => {
  // A service verb, run by the post-commit hook: the leading underscore is what keeps it out of
  // `hub help`, and scripts/gen-reference.mjs asks no help line of such a name. Must never break a commit.
  try {
    const repoPath = args[1];
    if (!repoPath) done(0);
    const info = sh('git log -1 --format=%H%n%an%n%s', repoPath);
    const parts = info.split('\n');
    const sha = parts[0], author = parts[1], subject = parts.slice(2).join(' ').trim();
    if (!sha) done(0);
    journalAppend({ ts: now(), project: slugify(path.basename(repoPath)), agent: 'git:' + author, kind: 'done', text: sha.slice(0, 7) + ' ' + subject });
  } catch {}
  done(0);
});

/* A hub to look at before any agent has written to one (demo.mjs). It writes only into the folder
 * it is given, never into this hub: a newcomer's first command must not leave a week of invented
 * work in their own journal. So it is on the read-only list of the dispatch, and the folder it
 * prints goes to every command after it through HUBD_DIR and HUBD_TEAM_DIR. */
command('demo', () => {
  const dir = path.resolve(positionals(1)[0] || path.join(os.tmpdir(), 'hubd-demo'));
  // a folder not there yet is placed by the nearest one that is (/tmp is /private/tmp on a Mac)
  const real = (p) => { const rest = []; for (;;) { try { return path.join(fs.realpathSync(p), ...rest); } catch {}
    const up = path.dirname(p); if (up === p) return path.join(p, ...rest); rest.unshift(path.basename(p)); p = up; } };
  // inside a hub or a team folder, the invented week would be synced to every node as real work
  for (const [what, root] of [['this hub', HUB], ['the team folder', process.env.HUBD_TEAM_DIR || process.env.HUBD_QUEUE_DIR]]) {
    if (!root) continue;
    const rel = path.relative(real(root), real(dir));
    if (!rel.startsWith('..') && !path.isAbsolute(rel)) die(`${dir} is ${rel ? 'inside ' : ''}${what}; hub demo writes into a folder of its own`);
  }
  if (demoTarget(dir) === 'other') die(`${dir} is not empty and holds no earlier demo; give hub demo a new or empty folder`);
  const r = writeDemo(dir, { version: VERSION });
  // both: with HUBD_TEAM_DIR set, or a hub found above the cwd, the queues would be read from there
  const q = /[^\w@%+=:,./-]/.test(dir) ? `'${dir.replace(/'/g, "'\\''")}'` : dir;
  const env = `HUBD_DIR=${q} HUBD_TEAM_DIR=${q}`;
  console.log(`a demo hub in ${dir}: an invented team with ${r.tracks.length} tracks, ${r.roles} roles and ${r.nodes.length} machines, and a week of its work`);
  console.log('');
  console.log('Look at it (each command reads that folder only):');
  for (const [c, what] of [
    ['hub serve -p 7790', 'the board on http://localhost:7790, a port beside your own board: Summary, Tracks, Live, History'],
    ['hub board', 'every track in the terminal'],
    ['hub agenda', 'the day, split by who can act; one button waits for the owner'],
    ['hub reflect --promote --project relay', 'a rule the team keeps proposing, a candidate law'],
    ['hub recall "key server"', 'what the hub knows about it, dated'],
  ]) console.log(`  ${env} ${c}
      ${what}`);
  console.log('');
  console.log('Nothing in your own hub was read or written. Run hub demo again for a fresh week, or delete the folder.');
  done(0);
});

command('serve', () => {
  const port = parseInt((args.includes('-p') ? getFlag('-p') : null) || getFlag('--port') || '7777');   // -p is the port here, never --project
  startServer(port);
});
