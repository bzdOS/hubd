// holds.mjs — what must be true for a goal: the shape of a hold (one way it is checked, never
// none), a reading told apart from the deciding words, the gap, and what the hub does with it
// (who may write, numbers that are never reused, a run that writes only what changed).
import { ok, mktmp, cli, core, done, REPO } from './_h.mjs';
import fs from 'node:fs';
import path from 'node:path';
const P = await import(path.join(REPO, 'hub/lib/holds.mjs'));
const err = (f) => { try { f(); return ''; } catch (e) { return e.message; } };

// ── the shape ──
const m = P.checkHold({ text: '  a blocked user\'s   messages are not shown ', said: 'report and ignore are needed', check: 'make t', dir: '/srv/app' });
ok(m.kind === 'machine' && m.text === "a blocked user's messages are not shown" && m.dir === '/srv/app' && m.said === 'report and ignore are needed', 'shape: a machine hold, spaces folded');
ok(P.checkHold({ text: 't', human: 'the owner, before the tag' }).kind === 'human', 'shape: a human hold');
ok(P.checkHold({ text: 't', unchecked: 'no stand for it' }).kind === 'none', 'shape: a hold nobody checks, with the reason');
for (const [name, a, re] of [
  ['no text', { check: 'make t', dir: '/a' }, /text required/],
  ['no way to check', { text: 't' }, /no way to check it/],
  ['an empty reason', { text: 't', unchecked: '   ' }, /no way to check it/],
  ['two ways', { text: 't', human: 'me', unchecked: 'why' }, /ONE way/],
  ['a check with no folder', { text: 't', check: 'make t' }, /dir required/],
  ['a relative folder', { text: 't', check: 'make t', dir: 'app' }, /not an absolute path/],
  ['a paragraph', { text: 'x'.repeat(301), human: 'me' }, /301 characters/],
]) ok(re.test(err(() => P.checkHold(a))), `shape: ${name} is refused`);
const ch = P.checkHold({ said: 'yes' }, { n: 1, text: 't', kind: 'none', unchecked: 'why' });
ok(ch.text === 't' && ch.kind === 'none' && ch.unchecked === 'why' && ch.said === 'yes', 'shape: a change keeps what it does not name');
const sw = P.checkHold({ human: 'the owner' }, { n: 1, text: 't', kind: 'machine', check: 'make t', dir: '/a' });
ok(sw.kind === 'human' && !('check' in sw) && !('dir' in sw), 'shape: a new way to check replaces the old one whole');

// ── where a hold stands ──
const H = (o) => ({ n: 1, text: 't', said: 's', ...o });
for (const [name, h, want] of [
  ['no deciding words', H({ said: undefined, kind: 'machine', check: 'c', dir: '/a', last: { ok: true } }), 'reading'],
  ['a check that has not run', H({ kind: 'machine', check: 'c', dir: '/a' }), 'unrun'],
  ['a check that passed', H({ kind: 'machine', check: 'c', dir: '/a', last: { ok: true } }), 'green'],
  ['a check that failed', H({ kind: 'machine', check: 'c', dir: '/a', last: { ok: false } }), 'red'],
  ['a person looks', H({ kind: 'human', human: 'x' }), 'human'],
  ['nobody looks', H({ kind: 'none', unchecked: 'x' }), 'unchecked'],
]) ok(P.holdState(h) === want, `state: ${name} → ${want}`);
{
  const s = P.holdsSummary([H({ n: 1, kind: 'human', human: 'x' }), H({ n: 2, kind: 'none', unchecked: 'x' }), H({ n: 3, kind: 'none', unchecked: 'x', dropped: { by: 'a' } }),
    H({ n: 4, said: '', kind: 'human', human: 'x' }), H({ n: 5, kind: 'machine', check: 'c', dir: '/a', last: { ok: true } })]);
  ok(s.total === 4 && s.gap.join() === '2,4' && s.counts.unchecked === 1 && s.counts.reading === 1 && s.counts.green === 1, `summary: dropped is out, the gap is what is unchecked or only a reading (${s.gap})`);
  const lines = P.renderHolds(s.rows).join('\n');
  ok(/\[READING\][\s\S]*\[UNCHECKED\][\s\S]*\[human\][\s\S]*\[ok\]/.test(lines) && /a reading by/.test(lines), 'render: the gap first, a reading named as one');
}
{
  const hs = [H({ n: 1, kind: 'machine', check: 'c', dir: '/a' }), H({ n: 2, kind: 'machine', check: 'c', dir: '/a', last: { ok: true, ts: 'old' } }), H({ n: 3, kind: 'human', human: 'x' })];
  const r = P.applyResults(hs, [{ n: 1, ok: false }, { n: 2, ok: true }, { n: 3, ok: false }], { ts: 'T', node: 'cedar' });
  ok(r.flipped.length === 1 && r.flipped[0].n === 1 && r.holds[0].last.ok === false && r.holds[1].last.ts === 'old' && !r.holds[2].last, 'results: only the first result and a change are written');
}

// ── in the hub ──
const B = mktmp();
core.setHubBase(B); core.ensureHubDirs();
const env = { HUBD_DIR: B, HUBD_TEAM_DIR: B };
core.runResourceSet({ slug: 'chat-head', type: 'role', attrs: { rank: 'head', project: 'chat' }, by: 'owner' });
core.runResourceSet({ slug: 'chat-dev', type: 'role', attrs: { rank: 'worker', project: 'chat', head: '[[chat-head]]' }, by: 'owner' });
ok(/has no goal/.test(err(() => core.runHolds({ project: 'chat' }))), 'hub: no goal, no holds: the answer says to set the goal');
const epic = core.runTaskAdd({ project: 'chat', text: 'the tag: 1.0', tags: ['epic'], assignee: 'chat-head', by: 'chat-head' }).task.id;
core.runGoal({ project: 'chat', task: epic, by: 'chat-head' });
ok(core.runHolds({ project: 'chat' }).total === 0, 'hub: a goal with no holds yet');
ok(/head's to rule on/.test(err(() => core.runHoldSet({ project: 'chat', text: 't', human: 'x', by: 'chat-dev' }))), 'hub: a worker may not write a hold');
const D = mktmp();
const flag = path.join(D, 'ok');
const a1 = core.runHoldSet({ project: 'chat', text: 'the flag file is there', said: 'the flag must be there', check: 'test -f ok', dir: D, by: 'chat-head' });
const a2 = core.runHoldSet({ project: 'chat', text: 'messages of a blocked user are hidden', unchecked: 'no scenario names it', by: 'chat-head' });
const a3 = core.runHoldSet({ project: 'chat', text: 'the store listing is accepted', said: 'the store must accept it', human: 'the owner, at release', by: 'chat-head' });
ok(a1.hold.n === 1 && a2.hold.n === 2 && a3.hold.n === 3 && a1.added, 'hub: holds are numbered as they are written');
ok(/already says this/.test(err(() => core.runHoldSet({ project: 'chat', text: 'The flag file is there', human: 'x', by: 'chat-head' }))), 'hub: the same statement twice is refused');
ok(/cannot fail/.test(err(() => core.runHoldSet({ project: 'chat', text: 'x', check: 'true', dir: D, by: 'chat-head' }))), 'hub: a check that cannot fail is refused');
ok(/exits 0 whatever/.test(err(() => core.runHoldSet({ project: 'chat', text: 'x', check: 'make t | tail -3', dir: D, by: 'chat-head' }))), 'hub: a check whose tail hides the failure is refused');
let v = core.runHolds({ project: 'chat' });
ok(v.counts.unrun === 1 && v.counts.reading === 1 && v.counts.human === 1 && v.gap.join() === '1,2', `hub: unrun and a reading are the gap (${v.gap})`);

// a run writes the first result, then only a change
const r1 = core.runHoldsRun({ project: 'chat', by: 'chat-dev' });
ok(r1.results.length === 1 && r1.results[0].ok === false && r1.flipped.length === 1, 'run: the check fails while the statement is false, and that is written');
const evFile = fs.readdirSync(B).find(f => /^tasks\..*events\.jsonl$/.test(f));
const size = () => fs.statSync(path.join(B, evFile)).size;
const s0 = size();
ok(core.runHoldsRun({ project: 'chat', by: 'chat-dev' }).flipped.length === 0 && size() === s0, 'run: the same result again writes nothing');
fs.writeFileSync(flag, '');
const r3 = core.runHoldsRun({ project: 'chat', by: 'chat-dev' });
ok(r3.flipped.length === 1 && r3.flipped[0].ok === true && core.runHolds({ project: 'chat' }).counts.green === 1, 'run: the statement became true, the hold is green');
fs.rmSync(flag);
ok(core.runHoldsRun({ project: 'chat', dry: true, by: 'chat-dev' }).results[0].ok === false && core.runHolds({ project: 'chat' }).counts.green === 1, 'run --dry: runs and writes nothing');
{ // exit 75: not measurable now — skipped, the last result (green) kept, nothing written
  core.runHoldSet({ project: 'chat', n: 1, check: 'test -f ok || exit 75', dir: D, by: 'chat-head' });
  fs.writeFileSync(flag, ''); core.runHoldsRun({ project: 'chat', by: 'chat-dev' }); fs.rmSync(flag);
  const g = core.runHolds({ project: 'chat' }).counts.green, s1 = size();
  const r5 = core.runHoldsRun({ project: 'chat', by: 'chat-dev' });
  ok(g === 1 && r5.results.length === 0 && r5.skipped.length === 1 && /exit 75/.test(r5.skipped[0].why) && r5.flipped.length === 0 && size() === s1 && core.runHolds({ project: 'chat' }).counts.green === 1,
    'run: a check that exits 75 cannot measure now — skipped, the last result stays, nothing written');
}
{ // a check killed by the timeout says so: on the list and in the journal
  core.runHoldSet({ project: 'chat', n: 1, check: 'sleep 5; test -f ok', dir: D, by: 'chat-head' });
  const r6 = core.runHoldsRun({ project: 'chat', timeout: 1, by: 'chat-dev' });
  ok(r6.results[0].timedOut === true && r6.flipped[0].timedOut === true && /TIMED OUT since/.test(P.renderHolds(core.runHolds({ project: 'chat' }).rows).join('\n')),
    'run: a check over its time reads TIMED OUT, not FAILED');
}
core.runHoldSet({ project: 'chat', n: 1, check: 'test -f ok', dir: '/nonexistent-' + process.pid, by: 'chat-head' });
const r4 = core.runHoldsRun({ project: 'chat', by: 'chat-dev' });
ok(r4.results.length === 0 && r4.skipped.length === 1 && core.runHolds({ project: 'chat' }).counts.unrun === 1, 'run: a folder that is not on this node is skipped; a changed check loses its old result');

// a reading confirmed, a hold dropped, its number kept
core.runHoldSet({ project: 'chat', n: 2, said: 'report and ignore are needed', by: 'chat-head' });
v = core.runHolds({ project: 'chat' });
ok(v.counts.reading === 0 && v.counts.unchecked === 1, 'hub: the deciding words turn a reading into a hold nobody checks');
ok(/reason required/.test(err(() => core.runHoldSet({ project: 'chat', n: 3, drop: true, by: 'chat-head' }))), 'drop: a reason is required');
core.runHoldSet({ project: 'chat', n: 3, drop: 'the store is out of this release', by: 'chat-head' });
ok(core.runHolds({ project: 'chat' }).total === 2 && /stays dropped/.test(err(() => core.runHoldSet({ project: 'chat', n: 3, human: 'x', by: 'chat-head' }))), 'drop: off the list, and not brought back');
ok(core.runHoldSet({ project: 'chat', text: 'a new one', human: 'x', by: 'chat-head' }).hold.n === 4, 'drop: the number is not reused');

// CLI
const c = cli(['holds', 'chat'], { env });
ok(c.code === 0 && /goal of chat: #/.test(c.out) && /\[UNCHECKED\] messages of a blocked user/.test(c.out) && /said: report and ignore/.test(c.out), 'CLI: hub holds lists them, the gap first');
const ca = cli(['holds', 'add', 'chat', '--text', 'the build is reproducible', '--unchecked', 'nobody compared two builds', '--by', 'chat-head'], { env });
ok(ca.code === 0 && /hold 5 .* added/.test(ca.out) && /a reading by chat-head/.test(ca.out), 'CLI: hub holds add writes one and says it is a reading');
const cb = cli(['holds', 'add', 'chat', '--text', 'no way', '--by', 'chat-head'], { env });
ok(cb.code !== 0 && /no way to check it/.test(cb.out), 'CLI: a hold with no way to check it is refused');
fs.writeFileSync(flag, '');
cli(['holds', 'set', 'chat', '1', '--check', 'test -f ok', '--dir', D, '--by', 'chat-head'], { env });
const cr = cli(['holds', 'run', 'chat', '--by', 'chat-dev'], { env });
ok(cr.code === 0 && /1\. ok\s+\(changed, written\)/.test(cr.out), `CLI: hub holds run runs the checks (${cr.out.trim().split('\n')[0]})`);
fs.rmSync(flag);
ok(cli(['holds', 'run', 'chat', '--by', 'chat-dev'], { env }).code === 1, 'CLI: a failed check is exit 1');
const cd = cli(['holds', 'drop', 'chat', '5', '--why', 'out of scope', '--by', 'chat-head'], { env });
ok(cd.code === 0 && /hold 5 .* dropped/.test(cd.out), 'CLI: hub holds drop');

const call = cli(['holds', 'run', '--all', '--by', 'chat-dev'], { env });
ok(call.code === 0 && /^chat: 1 check\(s\) run, 1 failed, 0 changed/m.test(call.out), `CLI: hub holds run --all goes over every goal, exit 0 for a timer (${call.out.trim()})`);

// The time beside a check is when its state began (a result is stored only when it flips), so it reads "since".
const since = P.renderHolds([H({ n: 1, kind: 'machine', check: 'c', dir: '/a', last: { ok: false, ts: '2026-12-18 10:08', node: 'n1' } })]).join('\n');
ok(/FAILED since 2026-12-18 10:08 on n1/.test(since), `render: a check's time is when its state began, printed with "since" (${since.trim().split('\n').pop()})`);

done();
