import fs from 'node:fs';
import path from 'node:path';
import { ok, mktmp, cli, core, done, REPO } from './_h.mjs';
const { dutyList } = await import(path.join(REPO, 'hub/lib/duty-list.mjs'));
const { textMark } = await import(path.join(REPO, 'hub/lib/prep.mjs'));

const NOW = Date.parse('2026-01-20T12:00:00Z');
const task = (id, o = {}) => ({ id, project: 'app', status: 'open', assignee: 'dev', text: `text of ${id}`, created: '2026-01-20 11:00', lastMoved: '2026-01-20 11:00', links: { mark: textMark(`text of ${id}`) }, ...o });
const list = (tasks, letters = [], o) => dutyList(tasks, letters, NOW, o);
const row = (r, id) => r.rows.find(x => x.id === id);

// ── what is on the list, and what is not ──
{
  const old = '2026-01-10 12:00';
  const r = list([task('fine'), task('free', { assignee: null }), task('off', { assigneeOff: true }), task('old', { lastMoved: old }),
    task('blocked', { lastMoved: old, depends_on: ['fine'] }), task('after', { lastMoved: old, depends_on: ['closed-1'] }),
    task('asks', { lastMoved: old, waits: { text: '?' } }), task('review', { lastMoved: old, review: { held: true } }),
    task('paused', { assignee: null, lastMoved: old, pausedBy: 'x' }), task('else', { assignee: null, here: false }),
    task('new', { links: undefined }), task('changed', { text: 'another text' })], [], { limit: 50 });
  ok(r.rows.map(x => x.id).sort().join() === 'after,changed,free,new,off,old', `only what moves for nobody (${r.rows.map(x => x.id)})`);
  ok(row(r, 'free').kind === 'unowned' && row(r, 'off').kind === 'unowned', 'nobody holds it, or a role switched off does');
  ok(row(r, 'old').kind === 'stuck' && row(r, 'old').age === '10d', `without movement, with its age (${row(r, 'old').age})`);
  ok(row(r, 'after').kind === 'stuck', 'a closed dependency holds nothing');
  ok(row(r, 'new').kind === 'unlinked' && row(r, 'changed').kind === 'unlinked', 'dependencies never looked at, or before the text changed');
  ok(r.counts.unowned === 2 && r.counts.stuck === 2 && r.counts.unlinked === 2 && r.total === 6, `the counts (${JSON.stringify(r.counts)})`);
  ok(r.rows.every(x => x.outcomes.length), 'every row names an outcome');
}
// ── one row per task, and the order ──
{
  const all = list([task('t', { assignee: null, links: undefined, lastMoved: '2026-01-01 00:00' })]);
  ok(all.total === 1 && all.rows[0].kinds.join() === 'unowned,stuck,unlinked', 'a task that lacks three things is one row');
  const letter = { project: 'app', id: 'bc-1-chat-1', ts: '2026-01-20 10:00', from: 'ann', text: 'hello\nthere' };
  const r = list([task('young', { assignee: null }), task('root', { assignee: null }), task('leaf', { depends_on: ['root'] }), task('aged', { assignee: null, lastMoved: '2026-01-18 12:00' })], [letter]);
  ok(r.rows.map(x => x.id).join() === 'bc-1-chat-1,root,aged,young', `letters, then what holds others up, then by age (${r.rows.map(x => x.id)})`);
  ok(r.rows[0].age === '2h' && r.rows[0].text === 'hello there', 'the hub writes UTC without saying so: the age is right in any zone');
  ok(list([task('a', { assignee: null }), task('b', { assignee: null })], [], { limit: 1 }).rows.length === 1, 'the limit cuts the rows, not the count');
}
// ── over a hub ──
{
  const H = mktmp(), env = { HUBD_DIR: H, HUBD_TEAM_DIR: H, HUBD_AGENT: 'dev' };
  core.setHubBase(H); core.ensureHubDirs();
  core.runCardSet({ project: 'app', digest: 'App', by: 'dev' }); core.runCardSet({ project: 'home', digest: 'Home', by: 'dev' });
  const t = core.runTaskAdd({ project: 'app', text: 'Something nobody holds', by: 'dev' }).task;
  core.runTaskAdd({ project: 'home', text: 'Something private', by: 'dev' });
  const at = new Date().toISOString().slice(0, 16).replace('T', ' ');
  fs.mkdirSync(path.join(H, 'queues'), { recursive: true });
  for (const p of ['app', 'home']) fs.writeFileSync(path.join(H, 'queues', p + '.bc-1.queue.md'), `\n## ${at} · from ann · id bc-1-${p}-chat-1\nanyone?\n`);
  const duty = () => JSON.parse(cli(['duty', '--json'], { env }).out);
  const a = duty();
  ok(a.total === 4 && a.rows[0].kind === 'letter', `both projects, letters first (${a.total})`);
  ok(cli(['lead', '--duty', 'watch', '--scope', 'app', '--by', 'dev'], { env }).code === 0, 'a duty kept to one project');
  const b = duty();
  ok(b.total === 2 && b.rows.every(x => x.project === 'app') && b.duty === 'watch', `is shown nothing of the other (${b.rows.map(x => x.project)})`);
  const L = JSON.parse(cli(['lead', '--json'], { env }).out).projects;
  ok(L.find(p => p.project === 'home').answers == null, 'and is handed no letter of it');
  const linked = cli(['task', 'linked', t.id, '--by', 'dev'], { env });
  ok(linked.code === 0, `task linked (${linked.err})`);
  const kinds = () => duty().rows.find(x => x.id === String(t.id)).kinds.join();
  ok(kinds() === 'unowned', 'its dependencies were looked at');
  core.runTaskUpdate({ id: t.id, text: 'Something else', replace: true, by: 'dev' });
  ok(kinds() === 'unowned,unlinked', 'until the text changes');
  ok(/^2 on the duty list, the oldest \d+m: 1 letter/.test(cli(['duty', '--stats'], { env }).out), 'the count and the age for whoever watches the duty');
  const wait = (...a) => cli(['queue', 'wait', ...a, '--timeout', '0'], { env });
  const quiet = () => { let w; do w = wait('watch'); while (w.code === 0); return w; };
  const w = quiet();
  ok(w.code === 2 && w.out.startsWith('NO_CHANGES') && w.out.includes('on duty: ') && w.out.includes(`#${t.id} [app]`) && w.out.includes('hub task linked'), `no letters: the role on duty gets its list instead (${w.out.slice(0, 200)})`);
  ok(JSON.parse(wait('watch', '--json').out.split('\n')[0]).duty.rows.length <= 3, 'the head of it, not the whole');
  ok(!wait('dev').out.includes('on duty') && !('duty' in JSON.parse(wait('dev', '--json').out.split('\n')[0])), 'and nobody else does');
  ok(cli(['lead', 'app', 'dev', '--scope', 'app', '--by', 'dev'], { env }).code !== 0, '--scope is the duty\'s');
}
done();
