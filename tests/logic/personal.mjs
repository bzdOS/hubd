// personal.mjs — the files that only some nodes of a hub keep: what a node without them answers.
// The exchange between nodes is in tests/test_personal_sync.sh.
import fs from 'node:fs';
import path from 'node:path';
import { ok, mktmp, cli, done } from './_h.mjs';

const hub = mktmp();
const at = (rel) => path.join(hub, rel);
const put = (rel, text) => { fs.mkdirSync(path.dirname(at(rel)), { recursive: true }); fs.writeFileSync(at(rel), text); };
const run = (...argv) => cli(argv, { env: { HUBD_DIR: hub, HUBD_AGENT: 'tester' }, cwd: hub });
const card = (name, word) => `# ${name}\n\n## Digest\n\nneedle ${word}\n`;

for (const [name, word] of [['open', 'OPENWORD'], ['secret', 'SECRETWORD']]) {
  put(`projects/${name}.md`, card(name, word));
  run('task', 'add', `a thing to do in ${name}`, '-p', name, '--by', 'tester');
  run('report', '-p', name, '-m', 'FACT: it is so', '--agent', 'tester');
}

/* The tasks and older journal lines of a personal project stay in the common files, so a node
 * without its card still meets the name: a command over all projects goes on as without a card. */
const everywhere = ['status', 'brief', 'agenda', 'plan', 'trajectory', 'now', 'next', 'inbox', 'audit', 'lint', 'duty', 'kanban',
  'whatsnew', 'task list', 'log open', 'log secret', 'graph', 'stats', 'lead', 'presence', 'context', 'queue status', 'records', 'recall needle'];
const codes = () => everywhere.map(c => `${c}: ${run(...c.split(' ')).code}`);
fs.unlinkSync(at('projects/secret.md'));
const before = codes();
put('personal-paths', '# what only two nodes keep\nprojects/secret.md\nresources/bank.md  # a card\nprojects/operator.md\nowner/\n');
const changed = codes().filter((c, i) => c !== before[i]);
ok(!changed.length, `a command over all projects goes on where a card is not kept (${changed.join('; ')})`);

// a copy of the card left on the disk is not shown, and nothing writes about the project here
put('projects/secret.md', card('secret', 'SECRETWORD'));
const files = () => fs.readdirSync(hub, { recursive: true }).filter(f => /secret|bank|operator|journal\.|events/.test(f)).map(f => f + ':' + fs.statSync(at(f)).size).join('\n');
const was = files();
for (const argv of [['card', 'show', 'secret'], ['card', 'secret', '-m', 'new', '--by', 'tester'],
  ['section', 'add', 'secret', 'facts', 'a fact', '--by', 'tester'], ['report', '-p', 'secret', '-m', 'FACT: x', '--agent', 'tester'],
  ['task', 'add', 'one more thing', '-p', 'secret', '--by', 'tester'], ['resource', 'set', 'bank', '-m', 'x', '--by', 'tester'],
  ['cards', 'merge', 'secret', 'open', '--apply', '--by', 'tester'], ['operator']]) {
  const r = run(...argv);
  ok(r.code !== 0 && /personal, not kept on this node/.test(r.out), `refused: hub ${argv.join(' ')} (${r.code}: ${r.out.trim().split('\n')[0]})`);
}
ok(files() === was, 'a refused command changed nothing');
ok(!/SECRETWORD/.test(run('recall', 'needle').out + run('search', 'needle').out) && /OPENWORD/.test(run('recall', 'needle').out), 'recall and search pass the card by');
ok(!/^\s*secret\b/m.test(run('status').out), 'status passes it by');

// a node that keeps them: everything works, and the journal of such a project is apart
fs.mkdirSync(at('.personal.git'));
const inDir = (dir) => fs.readdirSync(at(dir)).filter(f => /\.jsonl$/.test(f)).map(f => fs.readFileSync(at(path.join(dir, f)), 'utf8')).join('');
run('report', '-p', 'secret', '-m', 'FACT: APART one', '--agent', 'tester');
run('report', '-p', 'secret', '-m', 'APART two', '--agent', 'tester');
run('card', 'secret', '-m', 'APART three', '--by', 'tester');
run('section', 'add', 'secret', 'facts', 'APART four', '--by', 'tester');
ok(!/APART/.test(inDir('.')), 'no log of the common mesh has a word of a personal project');
ok(/APART/.test(inDir('personal')) && /APART one/.test(run('log', 'secret').out), 'its own logs have them, and hub log shows them');
run('report', '-p', 'open', '-m', 'FACT: FORALL one', '--agent', 'tester');
ok(/FORALL/.test(inDir('.')) && !/FORALL/.test(inDir('personal')), 'the others go where they went');
const said = run('doctor').out;
ok(/never exchanged/.test(said), 'doctor: a node that keeps them and never exchanged them');
ok(/without projects\/history.*: secret, operator/.test(said), 'doctor: a card is on the list and its history is not');

// a list that cannot be read is not an empty one
fs.unlinkSync(at('personal-paths')); fs.mkdirSync(at('personal-paths'));
ok(run('report', '-p', 'open', '-m', 'FACT: x', '--agent', 'tester').code !== 0, 'a list that cannot be read stops the write');

done();
