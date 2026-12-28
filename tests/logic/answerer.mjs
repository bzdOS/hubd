// answerer.mjs — a person who writes into a project's chat has somebody to answer: who it is, how the letter
// reaches them (queue wait, the new-mail line), and what closes it.
import fs from 'node:fs';
import path from 'node:path';
import { ok, mktmp, cli, done } from './_h.mjs';
import { answerer } from '../../hub/lib/answerer.mjs';

// ── who: pure ──
{
  const T = 1e12, min = (n) => T - n * 60000;
  const lead = { role: 'lead', seen: T, here: true }, away = { ...lead, here: false, seen: null };
  const s = [{ role: 'old', seen: min(9) }, { role: 'new', seen: min(1) }], duty = { role: 'watch' };
  const who = (a) => { const r = answerer({ nowMs: T, ...a }); return `${r.role} ${r.as} ${r.handed} [${r.readers}]`; };
  const cases = [
    ['nothing configured, nobody here', {}, 'null null false []'],
    ['a session in the folder answers with nothing configured', { sessions: s }, 'new session false [new]'],
    ['the lead first', { lead, sessions: s, duty }, 'lead lead false [lead]'],
    ['a fresh letter stays with the lead', { lead, sessions: s, duty, since: min(14) }, 'lead lead false [lead]'],
    ['a silent lead: the session sees it too', { lead, sessions: s, duty, since: min(15) }, 'new session true [lead,new]'],
    ['both silent: the role on duty', { lead, sessions: s, duty, since: min(31) }, 'watch duty true [lead,new,watch]'],
    ['and nobody after it', { lead, sessions: s, duty, since: min(900) }, 'watch duty true [lead,new,watch]'],
    ['the lead away: the next at once, the lead when it is back', { lead: away, duty, since: min(1) }, 'watch duty true [watch,lead]'],
    ['the lead away and nobody else', { lead: away, since: min(99) }, 'null null false [lead]'],
    ['a term of its own', { lead, duty: { role: 'watch', handoffMin: 2 }, since: min(3) }, 'watch duty true [lead,watch]'],
    ['a role on duty that leads is one reader', { lead, duty: { role: 'lead' }, since: min(50) }, 'lead lead false [lead]'],
  ];
  for (const [name, a, want] of cases) { const got = who(a); ok(got === want, `${name} (${got})`); }
}

const hub = () => {
  const H = mktmp();
  for (const d of ['queues', 'resources', 'projects', 'presence']) fs.mkdirSync(path.join(H, d), { recursive: true });
  fs.writeFileSync(path.join(H, 'projects', 'garden.md'), '# garden\n\n## Digest\n\nbeds\n');
  return H;
};
const sh = (H, argv, more = {}) => cli(argv, { env: { HUBD_DIR: H, HUBD_TEAM_DIR: H, HUBD_NODE: 'cedar', ...more } });
const stamp = (agoMin = 0) => new Date(Date.now() - agoMin * 60000).toISOString().slice(0, 16).replace('T', ' ');
// what an application on a phone does: a line in its own file, no hubd in between
let n = 0;
const phone = (H, text, agoMin = 0) => {
  const id = `bc-1-chat-${++n}`;
  fs.appendFileSync(path.join(H, 'queues', 'garden.bc-1.queue.md'), `\n## ${stamp(agoMin)} · from ann · id ${id}\n${text}\n`);
  return id;
};
const wait = (H, role) => sh(H, ['queue', 'wait', role, '--timeout', '0']).stdout;

// ── the lead gets it by its ordinary wait, once, and an answer closes it ──
{
  const H = hub();
  phone(H, 'an old question', 60 * 24 * 20);
  const id = phone(H, 'is the water on?');
  ok(/garden {2}nobody is here; 1 letter/.test(sh(H, ['lead']).stdout), 'nobody here: said at once, and an old letter is history');
  const set = sh(H, ['lead', 'garden', 'keeper', '--by', 'boss']);
  ok(set.code === 0 && /keeper answers in the chat of garden/.test(set.stdout), `hub lead names it (${set.out.trim()})`);
  ok(!/water/.test(wait(H, 'other')), 'a role that does not answer there gets nothing');
  const got = wait(H, 'keeper');
  ok(got.includes(`from ann · id ${id}`) && /is the water on\?/.test(got) && /hub queue send garden "\.\.\." --from keeper/.test(got) && !/old question/.test(got), `its wait hands the letter out whole, with the way to answer (${got.trim()})`);
  ok(/NO_CHANGES/.test(wait(H, 'keeper')), 'once');
  const mail = () => sh(H, ['task', 'list'], { HUBD_AGENT: 'keeper' }).stderr;
  ok(/mail for garden .*CHAT \S+ from ann "is the water on\?".*a person waits: hub queue send garden/.test(mail()) && /water/.test(mail()), `and every call says it until it is answered (${mail().trim()})`);
  const ack = sh(H, ['queue', 'ack', 'garden', id]);
  ok(/a person waits there/.test(ack.stdout) && /water/.test(mail()), 'read is not answered: an ack does not close it');
  const sent = sh(H, ['queue', 'send', 'garden', 'on since six', '--from', 'keeper']);
  ok(sent.code === 0 && sent.stdout.includes(`answers ${id}`), `an answer in the chat needs no --new-reader and names what it answers (${sent.out.trim()})`);
  ok(fs.existsSync(path.join(H, '.qstate', 'sync-now')), 'and asks for a sync now');
  ok(!/water/.test(mail()) && /NO_CHANGES/.test(wait(H, 'keeper')), 'it is gone for everybody');
  const again = phone(H, 'and the lamp?');
  ok(/lamp/.test(wait(H, 'keeper')), 'a new question after the answer, in the same minute, is open');
  sh(H, ['queue', 'ack', 'garden', again, '--no-answer']);
  ok(!/lamp/.test(mail()), '--no-answer closes one that needs none');
}

// ── a silent lead: the next sees it, whoever answers closes it for both ──
{
  const H = hub();
  sh(H, ['lead', 'garden', 'keeper', '--by', 'boss']); sh(H, ['lead', '--duty', 'watch', '--after', '10', '--by', 'boss']);
  sh(H, ['heartbeat', '--as', 'keeper']);
  const beat = () => fs.writeFileSync(path.join(H, 'presence', 'keeper.json'), JSON.stringify({ agent: 'keeper', role: 'keeper', last_seen: stamp(), ttlMin: 15 }));
  beat();
  phone(H, 'gate stuck', 3);
  ok(/NO_CHANGES/.test(wait(H, 'watch')), 'within the term it is the lead\'s');
  phone(H, 'still stuck', 1);
  fs.writeFileSync(path.join(H, 'queues', 'garden.bc-1.queue.md'), '');
  const id = phone(H, 'gate stuck, for long', 12);
  ok(/keeper has not answered; 1 letter/.test(sh(H, ['lead', 'garden']).stdout) && /for long/.test(wait(H, 'watch')), `past it the role on duty gets it too (${sh(H, ['lead', 'garden']).stdout.trim()})`);
  ok(/for long/.test(wait(H, 'keeper')), 'and the lead still does');
  sh(H, ['queue', 'send', 'garden', 'opened', '--from', 'keeper']);
  ok(!sh(H, ['task', 'list'], { HUBD_AGENT: 'watch' }).stderr.includes(id), 'the lead answered: the one on duty has it no more');
}

// ── a live session in the project's folder, nothing configured; workers are not asked ──
{
  const H = hub(), repo = mktmp();
  fs.writeFileSync(path.join(repo, '.hubd'), 'garden\n');
  const beat = (a) => fs.writeFileSync(path.join(H, 'presence', a + '.json'), JSON.stringify({ agent: a, role: a, cwd: repo, last_seen: stamp(), ttlMin: 15 }));
  fs.writeFileSync(path.join(H, 'resources', 'digger.md'), '---\ntype: role\nrank: worker\n---\n');
  beat('digger'); phone(H, 'anyone?');
  ok(/nobody is here/.test(sh(H, ['lead', 'garden']).stdout), 'a worker at its task is not the one to answer');
  beat('helper');
  ok(/helper answers \(a session in its folder\)/.test(sh(H, ['lead', 'garden']).stdout) && /anyone\?/.test(wait(H, 'helper')), 'the live session in the folder is');
}

// ── the chat is not the role that once had its name; a task's question answers nobody ──
{
  const H = hub();
  fs.writeFileSync(path.join(H, 'resources', 'garden.md'), '---\ntype: role\nstatus: off\n---\n');
  sh(H, ['lead', 'garden', 'keeper', '--by', 'boss']);
  phone(H, 'hello?');
  const t = /#(\S+)/.exec(sh(H, ['task', 'add', 'dig', '-p', 'garden', '--by', 'boss']).stdout)[1];
  const asked = sh(H, ['task', 'ask', t, 'which bed?', '--by', 'keeper']);
  ok(asked.code === 0 && /sent to garden/.test(asked.stdout), `a chat takes a message though the role of that name is off (${asked.out.trim()})`);
  ok(/hello\?/.test(wait(H, 'keeper')), 'and a question of a task is no answer to a person');
  const bad = sh(H, ['lead', 'nowhere', 'keeper', '--by', 'boss']);
  ok(bad.code !== 0 && /no project/.test(bad.out), 'an unknown project is refused');
}
done();
