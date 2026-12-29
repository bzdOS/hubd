// replay.mjs — one scripted day on a throwaway hub: a report with every prefix, the refusals, then
// what the read, audit and rule commands answer and every file the day left behind, compared with
// tests/golden/replay.txt. A move of code leaves it as it is; a change of behaviour rewrites it
// with GOLDEN_WRITE=1 and is reviewed as a diff.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { REPO, ok, mktmp, done, cli } from './_h.mjs';

/* The journal keeps the time to the minute, and lines of one minute are read in the order of their
 * files. A day that crosses a minute is answered in another order, so it is lived again. */
const minute = () => Math.floor(Date.now() / 60000);
function day() {
  const hub = mktmp(), work = path.join(mktmp(), 'orchard');
  fs.mkdirSync(work);
  fs.writeFileSync(path.join(work, 'PROJECT.md'), '# orchard\n\nA small orchard.\n');
  const env = { HUBD_DIR: hub, HUBD_TEAM_DIR: hub, HUBD_NODE: 'cedar', HUBD_AGENT: 'alder', TZ: 'UTC', HOME: mktmp(), HUBD_NO_SHELL: '1' };
  for (const k of Object.keys(process.env)) if (k.startsWith('HUBD_') && !(k in env)) env[k] = undefined;

  const out = [];
  const run = (...argv) => {
    const r = cli(argv, { env, cwd: work });
    out.push(`$ hub ${argv.map((a) => (/[\s|]/.test(a) ? JSON.stringify(a) : a)).join(' ')}  [${r.code}]\n${r.out.trimEnd()}\n`);
    return r;
  };

  run('card', 'orchard', '-m', 'A small orchard.');
  run('task', 'add', 'prune the old trees', '-p', 'orchard', '--by', 'alder');
  run('task', 'add', 'water the saplings', '-p', 'orchard', '--by', 'alder');
  const report = (text, ...more) => run('report', '-p', 'orchard', '--agent', 'alder', '-m', text, ...more);
  const all = 'DECIDE: graft in spring | the frost is over\nFACT: ten trees stand\nHYPO: the soil is sour\n' +
    'COMM: the neighbour was told\nNEXT: buy lime\nTASK: fence the north side\nNOTE: a quiet day\nHANDOFF: stopped at the lime\nTO: fleet';
  report(all);
  report(all + '\nNOTE: sent again with a line more');
  report('FACT: ten trees stand\nNEXT: spread the lime');
  report('FACT: cut and checked by eye\nDONE: cedar-1\nVERDICT: accept #cedar-2 ref=abc1234 saplings watered\nDONE: 999');
  report('#cedar-2 DONE');
  report('a kept word', '--private');
  report('FACT: not private', '--private');
  report('VERDICT: maybe');
  run('claim', 'orchard', 'north row', '--agent', 'alder');
  run('reflect', '--law', 'no cutting in frost', '-p', 'orchard', '--by', 'alder');
  run('goal', 'orchard', 'cedar-2', '--by', 'alder');
  run('holds', 'add', 'orchard', '--text', 'the trees are pruned', '--human', 'alder, on Mondays', '--by', 'alder');
  run('card', 'link', 'orchard', 'depends_on:mill', '--by', 'alder');
  run('card', 'mill', '-m', 'The mill.');
  run('card', 'link', 'orchard', 'depends_on:mill', '--by', 'alder');
  run('resource', 'set', 'pump', '-m', 'by the well', '--type', 'host');
  run('section', 'add', 'operator', 'Rhythm', 'mornings', '--by', 'alder');
  run('decide', 'lime before rain', '--why', 'it sinks in', '-p', 'orchard');
  run('next', 'fetch the spreader', '-p', 'orchard');
  for (const argv of [['audit', '--days', '7'], ['lint'], ['status'], ['recall', 'lime', '--json'], ['inbox'], ['board', '--all', '--json'],
    ['plan', 'orchard'], ['whereami', '--json'], ['brief'], ['sync', '-m', 'trees pruned'], ['graph'], ['rules'], ['operator'], ['now'],
    ['agenda'], ['holds', 'orchard'], ['presence', '--json'], ['task', 'list', '--status', 'all', '--json'], ['task', 'get', 'cedar-2', '--json'],
    ['card', 'show', 'orchard'], ['claim', 'check', 'north row', '-p', 'orchard'], ['reflect', '-p', 'orchard', '--json'], ['log', 'orchard']]) run(...argv);

  const files = (dir, rel = '') => fs.readdirSync(path.join(dir, rel), { withFileTypes: true })
    .flatMap((e) => (e.isDirectory() ? files(dir, path.join(rel, e.name)) : [path.join(rel, e.name)])).sort();
  // caches and locks hold what the logs already say, with file times in them
  for (const f of files(hub).filter((f) => f !== 'HUBD.md' && !/(^|\/)(\.cache|\.locks?)(\/|\.|$)|\.lock$|\.cache/.test(f))) {
    out.push(`== ${f}\n${fs.readFileSync(path.join(hub, f), 'utf8').trimEnd()}\n`);
  }

  const VERSION = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8')).version;
  const steady = (s) => [[VERSION, '<version>'], [hub, '<hub>'], [fs.realpathSync(hub), '<hub>'], [path.dirname(work), '<work>'], [env.HOME, '<home>'], [REPO, '<repo>'], [os.hostname(), '<host>']]
    .reduce((t, [a, b]) => t.split(a).join(b), s)
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g, '<uuid>')
    .replace(/\d{4}-\d\d-\d\d[T ]\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:?\d\d)?/g, '<time>')
    .replace(/\d{4}-\d\d-\d\d/g, '<date>')
    .replace(/\b\d\d-\d\d \d\d:\d\d\b/g, '<time>')
    .replace(/\b\d\d:\d\d(:\d\d)?\b/g, '<clock>')
    .replace(/\b1[6-9]\d{11}(\.\d+)?\b/g, '<ms>')
    .replace(/("(?:pid|ppid)": ?)\d+/g, '$1<pid>')
    // a card's size counts the paths in it, which are as long as the temporary directory's name
    .replace(/(Facts \(auto\): )\d+ B, [+-]\d+/g, '$1<size>')
    .replace(/("op":"sync","bytes":)\d+(,"delta":)-?\d+/g, '$1<size>$2<size>')
    .replace(/\b\d+(\.\d+)? ?(ms|sec|seconds|min) ago\b/g, '<ago>')
    .replace(/\b(\d+h )?\d+m left\b/g, '<left>')
    .replace(/("(?:ageMs|ageSec|ageMin|age_ms|sinceMs)": ?)\d+(\.\d+)?/g, '$1<age>');
  return steady(out.join('\n'));
}
let got, began;
for (let tries = 0; tries < 5; tries++) {
  began = minute();
  got = day();
  if (minute() === began) break;
}
const file = path.join(REPO, 'tests/golden/replay.txt');
if (process.env.GOLDEN_WRITE === '1') fs.writeFileSync(file, got);
const want = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
const a = want.split('\n'), b = got.split('\n');
let at = 0;
while (at < a.length && a[at] === b[at]) at++;
ok(want === got, 'the scripted day answers and leaves the same' + (want === got ? '' : ` (first difference at line ${at + 1}: ${JSON.stringify(b[at])})`));

done();
