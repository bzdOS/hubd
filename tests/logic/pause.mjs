// pause.mjs — a pause is one record on a goal: what only it needs stands with it, nothing is handed
// out, the reason is said once, and release gives everything back with no text or tag of a part touched.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { REPO, ok, mktmp, cli, done } from './_h.mjs';

const hub = () => {
  const H = mktmp();
  for (const d of ['queues', 'resources', 'projects']) fs.mkdirSync(path.join(H, d), { recursive: true });
  return H;
};
const env = (H) => ({ HUBD_DIR: H, HUBD_TEAM_DIR: H, HUBD_NODE: 'cedar' });
const sh = (H, ...argv) => cli(argv, { env: env(H) });
const json = (H, ...argv) => { const r = sh(H, ...argv, '--json'); if (r.code) throw new Error(argv.join(' ') + ': ' + r.out); return JSON.parse(r.stdout); };
const add = (H, text, { p = 'web', needs, extra = [] } = {}) => {
  const r = sh(H, 'task', 'add', text, '-p', p, '--by', 'lead', ...(needs ? ['--needs', needs.join(',')] : []), ...extra);
  if (r.code) throw new Error(r.out);
  return /Task #(\S+) added/.exec(r.out)[1];
};
const task = (H, id) => json(H, 'task', 'get', id).task;
const agenda = (H, p) => {
  const r = spawnSync(process.execPath, ['--input-type=module', '-e',
    `const v = await import(${JSON.stringify(path.join(REPO, 'hub/lib/core/views-plan.mjs'))}); console.log(JSON.stringify(v.runAgenda(${JSON.stringify(p ? { project: p } : {})})))`],
  { env: { ...process.env, ...env(H) }, encoding: 'utf8' });
  return JSON.parse(r.stdout);
};
const ids = (rows) => rows.map(x => x.id).sort();

// a goal of another project over two parts, one part with a part of its own; `shared` a live release needs too
const world = () => {
  const H = hub();
  const deep = add(H, 'deep part'), one = add(H, 'part one', { needs: [deep] }), two = add(H, 'part two', { extra: ['--tag', 'infra'] });
  const shared = add(H, 'shared part');
  const goal = add(H, 'the network', { p: 'net', needs: [one, two, shared] });
  const release = add(H, 'the release', { p: 'net', needs: [shared] });
  return { H, deep, one, two, shared, goal, release };
};

{
  const { H, deep, one, two, shared, goal, release } = world();
  const before = [deep, one, two, shared, goal].map(id => task(H, id));
  const held = sh(H, 'task', 'hold', goal, '--why', 'the word of the owner, 27.12', '--by', 'lead');
  ok(held.code === 0 && /4 task\(s\) stand/.test(held.out) && held.out.includes(`#${shared} stays free: #${release}`), `one record pauses, and says what stays free (${held.out})`);
  const a = agenda(H);
  const ready = ids(a.agentReady);
  ok(JSON.stringify(ready) === JSON.stringify([shared]), `the parts left ready work, the one a live goal needs stayed (${ready})`);
  ok(a.paused.length === 1 && a.paused[0].count === 4 && /4 paused by #.*: the word of the owner, 27.12 \(lead/.test(a.paused[0].text), `the reason once, with the count (${JSON.stringify(a.paused)})`);
  ok(a.counts.held + a.counts.blocked + a.counts.agentReady + a.counts.ownerButtons === 6, 'every open task is still in one column');
  for (const id of [deep, one, two]) {
    const t = task(H, id);
    if (JSON.stringify(t) !== JSON.stringify(before[[deep, one, two].indexOf(id)])) ok(false, 'a part was written: ' + id);
  }
  ok(task(H, goal).hold?.by === 'lead' && task(H, goal).tags.includes('hold') && task(H, goal).text === 'the network', 'the record: reason, who, when, and the tag; the text untouched');

  const now = sh(H, 'now', 'web');
  ok(now.out.includes(shared) && now.out.includes('paused: 3 paused by #' + goal), `next hands out the free one and names the pause once (${now.out})`);
  const plan = sh(H, 'plan', 'web');
  ok(/held 3 /.test(plan.out) && /ready 1 /.test(plan.out) && plan.out.includes('PAUSED (not ready): 3 paused by #' + goal), `plan of one project sees a pause from another (${plan.out})`);
  const forRole = sh(H, 'now', 'web', '--for', 'worker-a'), work = sh(H, 'queue', 'work', 'worker-a');
  ok(forRole.out.includes(shared) && !forRole.out.includes(deep), `now --for hands out no paused task (${forRole.out})`);
  sh(H, 'task', 'update', two, '--assignee', 'worker-a', '--by', 'lead');
  before[2] = task(H, two);
  ok(!sh(H, 'queue', 'work', 'worker-a').out.includes('part two') && work.code === 0, 'nor does the work queue');
  ok(sh(H, 'agenda', 'web').out.split('the word of the owner').length === 2, 'agenda says the reason once');
  const claim = sh(H, 'claim', '--task', deep, '--agent', 'worker-a');
  ok(claim.code !== 0 && claim.out.includes('paused by #' + goal) && claim.out.includes('the word of the owner') && claim.out.includes('hub task release ' + goal), `claim answers with the reason (${claim.out})`);
  ok(sh(H, 'task', 'get', one).out.includes('paused by #' + goal) && sh(H, 'task', 'list').out.includes('⏸paused by #' + goal), 'get and list mark a part');
  const notHere = sh(H, 'task', 'release', one, '--by', 'lead');
  ok(notHere.code !== 0 && notHere.out.includes('hub task release ' + goal), 'a part is released where it is paused');

  const rel = sh(H, 'task', 'release', goal, '--by', 'lead');
  ok(rel.code === 0 && /4 task\(s\) no longer stand/.test(rel.out), `release frees all at once (${rel.out})`);
  const after = [deep, one, two, shared, goal].map(id => task(H, id));
  ok(after.every((t, i) => t.text === before[i].text && JSON.stringify(t.tags) === JSON.stringify(before[i].tags)), 'texts and tags byte for byte as before');
  ok(agenda(H).agentReady.length === 3 && !agenda(H).paused, 'ready again');
  ok(sh(H, 'claim', '--task', deep, '--agent', 'worker-a').code === 0, 'and can be started');
  ok(sh(H, 'task', 'release', goal, '--by', 'lead').code !== 0, 'nothing to release is said');
  ok(sh(H, 'task', 'hold', goal, '--by', 'lead').code !== 0, 'a pause without a reason is refused');
}

// a tag does the same as the record; a second paused goal keeps a shared part standing
{
  const { H, shared, goal, release } = world();
  sh(H, 'task', 'update', goal, '--tag', 'owner-hold', '--by', 'lead');
  ok(!ids(agenda(H).agentReady).some(x => x !== shared) && /tagged owner-hold/.test(agenda(H).paused[0].text), 'a hold tag on a goal reaches its parts too');
  sh(H, 'task', 'hold', release, '--why', 'also the release', '--by', 'lead');
  ok(agenda(H).agentReady.length === 0, 'needed only by paused goals: it stands');
}
// a loop nobody paused does not pause itself
{
  const H = hub();
  const a = add(H, 'a'), b = add(H, 'b', { needs: [a] });
  sh(H, 'task', 'update', a, '--needs', b, '--by', 'lead');
  ok(agenda(H).counts.held === 0, 'a loop is not held');
}

// plan: a dependency on another project is waited for, with or without a pause
{
  const H = hub();
  const far = add(H, 'far', { p: 'other' }), near = add(H, 'near', { needs: [far] }), after = add(H, 'after near', { needs: [near] });
  const r = sh(H, 'plan', 'web').out;
  ok(/ready 1 · blocked 2 /.test(sh(H, 'plan').out) && /ready 0 · blocked 2 /.test(r) && !/cyclic/.test(r), `another project's open task blocks, and nothing is a cycle (${r.split('\n')[0]})`);
  sh(H, 'task', 'hold', far, '--why', 'word', '--by', 'lead');
  ok(!/cyclic/.test(sh(H, 'plan').out), 'two steps behind a paused task is not a cycle');
  ok(/ready 0 /.test(sh(H, 'plan', 'web').out), `paused far away is not ready here (${after})`);
}

// the words: warned at add and update, found by lint, taken out on request
{
  const H = hub();
  const r = sh(H, 'task', 'add', 'Build the box. Do not start until the word of the owner, 27.12. Keep v1.2 working.', '-p', 'web', '--by', 'lead');
  const id = /Task #(\S+) added/.exec(r.out)[1];
  ok(/warning:.*hub task hold/.test(r.out) && r.out.includes('Do not start until'), `task add warns with the command (${r.out})`);
  const plain = add(H, 'plain task');
  const up = sh(H, 'task', 'update', plain, '--text', 'plain task\nOn hold.', '--by', 'lead');
  ok(/warning:.*hub task hold/.test(up.out), `task update warns (${up.out})`);
  ok(!/warning/.test(sh(H, 'task', 'update', plain, '-i', 'high', '--by', 'lead').out), 'a write that leaves the text does not repeat it');
  const lint = sh(H, 'lint').out;
  ok(lint.includes('#' + id) && lint.includes('hub task hold ' + id), `lint finds it (${lint})`);

  fs.writeFileSync(path.join(H, 'limits.json'), JSON.stringify({ pause: { phrases: ['ZZ wait ZZ', '('] } }));
  const own = add(H, 'other language: zz WAIT zz please');
  ok(json(H, 'task', 'pause-text').tasks.some(t => t.id === own), 'a hub lists phrases of its own; a broken one is left out');

  const goal = add(H, 'the box', { needs: [] });
  const parts = Array.from({ length: 50 }, (_, i) => add(H, `piece ${i}. Do not start before the word. Then test it.`));
  sh(H, 'task', 'update', goal, '--needs', parts.join(','), '--by', 'lead');
  sh(H, 'task', 'hold', goal, '--why', 'the word, 27.12', '--by', 'lead');
  ok(!/pause-in-text[^\n]*piece/.test(sh(H, 'lint').out) && !sh(H, 'lint').out.includes('hub task hold ' + parts[0] + ' '), 'lint leaves what a mark already pauses');
  const listed = sh(H, 'task', 'pause-text');
  ok(/53 open task\(s\)/.test(listed.out) && task(H, parts[0]).text.includes('Do not start'), `listed first, nothing changed (${listed.out.split('\n').pop()})`);
  const applied = json(H, 'task', 'pause-text', '--apply', '--by', 'lead');
  ok(applied.changed.length === 50, `50 pieces cleaned (${applied.changed.length})`);
  const t = task(H, parts[7]);
  ok(t.text === 'piece 7. Then test it.' && t.previousText === 'piece 7. Do not start before the word. Then test it.', `the sentence goes, the old text stays (${t.text})`);
  ok(applied.left.some(x => x.id === id && /nothing pauses it/.test(x.why)) && task(H, id).text.includes('Do not start'), 'a task only its words pause keeps them');
  ok(agenda(H).agentReady.every(x => !parts.includes(x.id)), 'and the pieces still stand');
  json(H, 'task', 'pause-text', '--apply', '--unheld', '--by', 'lead');
  ok(task(H, id).text === 'Build the box. Keep v1.2 working.', `--unheld takes it out; a version number ends no sentence (${task(H, id).text})`);
}

// the same over MCP
{
  const H = hub();
  const call = (name, args) => ({ name, arguments: args });
  const calls = [call('hub_task_add', { project: 'web', text: 'x. Do not start yet.', by: 'lead' }), call('hub_task_add', { project: 'web', text: 'y', by: 'lead' }),
    call('hub_task_hold', { id: 'cedar-2', why: 'word', by: 'lead' }), call('hub_claim', { task: 'cedar-2', agent: 'worker-a' }),
    call('hub_task_release', { id: 'cedar-2', by: 'lead' }), call('hub_claim', { task: 'cedar-2', agent: 'worker-a' })];
  const input = calls.map((params, i) => JSON.stringify({ jsonrpc: '2.0', id: i, method: 'tools/call', params })).join('\n') + '\n';
  const r = spawnSync(process.execPath, [path.join(REPO, 'hub/index.mjs')], { input, encoding: 'utf8', env: { ...process.env, ...env(H) }, timeout: 30000 });
  const out = Object.fromEntries(r.stdout.trim().split('\n').map(l => JSON.parse(l)).map(m => [m.id, m.result]));
  ok(/hub task hold cedar-1/.test(out[0].content[0].text), 'hub_task_add carries the warning');
  ok(!out[2].isError && out[3].isError && /paused by #cedar-2: word/.test(out[3].content[0].text), 'hub_task_hold, and claim refuses with the reason');
  ok(!out[4].isError && !out[5].isError, 'hub_task_release, and claim goes through');
}
done();
