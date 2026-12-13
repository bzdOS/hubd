// review.mjs — a task that touches another project's component is held until that project's head
// has ruled. A task written in one project from a paraphrase touched a component of another; its
// head never saw it, and two weeks went on duplicate, then inverted, work. The hub reads the
// adjacency itself (a resource part_of the other project; or a depends_on tie and the other
// project's name in the text), keeps the review as task events, and refuses to start or close the
// task until every project involved has agreed. Roles, rulings, the sensor, lint and the verbs.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { REPO, ok, mktmp, cli, core, done } from './_h.mjs';

const H = mktmp();
core.setHubBase(H); core.ensureHubDirs();
const env = { HUBD_DIR: H, HUBD_TEAM_DIR: H };
const err = (f) => { try { f(); return ''; } catch (e) { return e.message; } };
const code = (f) => { try { f(); return ''; } catch (e) { return e.code || ''; } };
const role = (slug, attrs, edges) => core.runResourceSet({ slug, type: 'role', attrs, edges, by: 'owner' });
const card = (project) => core.runCardSet({ project, digest: `the ${project} project`, by: 'owner' });
const wr = (r) => (r && r.warnings) || [];
const get = (id) => core.runTaskGet({ id });
const held = (id) => !!(get(id).review && get(id).review.held);
const add = (o) => core.runTaskAdd({ project: 'relay', by: 'relay-head', ...o });
const W = 'checked the wire crate: nothing like it exists on this side, the task asks for new code, 3 of 3 asserts pass';
const rule = (id, verdict, by, extra = {}) => core.runTaskReview({ id, verdict, text: `${verdict}: read src/wire.rs lines 40-120, the question is answered there`, by, ...extra });

// projects and what ties them: relay depends on ledger; kit depends on ledger; docs depends on nothing
for (const p of ['relay', 'ledger', 'kit', 'docs', 'solo', 'orphan']) card(p);
core.runCardLink({ project: 'relay', link: ['depends_on:ledger'], by: 'owner' });
core.runCardLink({ project: 'kit', link: ['depends_on:ledger'], by: 'owner' });
// components of any type with a part_of
core.runResourceSet({ slug: 'ledger-wire', type: 'component', edges: { part_of: ['ledger'] }, by: 'owner' });
core.runResourceSet({ slug: 'ledger-box', type: 'host', edges: { part_of: ['ledger'] }, by: 'owner' });
core.runResourceSet({ slug: 'solo-lib', type: 'component', edges: { part_of: ['solo'] }, by: 'owner' });
core.runResourceSet({ slug: 'orphan-lib', type: 'component', edges: { part_of: ['orphan'] }, by: 'owner' });
core.runResourceSet({ slug: 'relay-core', type: 'component', edges: { part_of: ['relay'] }, by: 'owner' });
// heads and workers; solo has a head and no worker; orphan has no role at all
role('relay-head', { rank: 'head', project: 'relay', status: 'live' });
role('relay-dev', { rank: 'worker', project: 'relay', head: '[[relay-head]]' });
role('ledger-head', { rank: 'head', project: 'ledger', status: 'live' });
role('ledger-dev', { rank: 'worker', project: 'ledger', head: '[[ledger-head]]' });
role('kit-head', { rank: 'head', project: 'kit', status: 'live' });
role('docs-head', { rank: 'head', project: 'docs', status: 'live' });
role('solo-head', { rank: 'head', project: 'solo', status: 'live' });
role('fleet-desk', { rank: 'fleet' });
fs.writeFileSync(path.join(H, 'owner-roles.json'), JSON.stringify(['owner']));

// ── adjacency: what the hub reads, and what it does not ──
const t0 = add({ text: 'tune the relay backoff and its jitter' }).task;
ok(!get(t0.id).review && !held(t0.id), 'not adjacent: a task of one project that names nothing of another has no review');
const ta = add({ text: 'send frames through the new path', resources: ['ledger-wire'] });
ok(ta.task.review && ta.task.review.need.join() === 'relay,ledger' && held(ta.task.id), 'adjacent by resource: a resource part_of another project makes the task adjacent, and held');
ok(/ledger-wire is part of ledger/.test(ta.task.review.touches.ledger.join(' ')), 'the record says why: which resource, part of which project');
ok(wr(ta).some(w => /HELD/.test(w) && /ledger/.test(w)), 'task add says at once that the task is held, and by whom');
const th = add({ text: 'reboot the box', resources: ['ledger-box'] }).task;
ok(held(th.id), 'a resource of ANY type with a part_of counts (a host here, a component above)');
const tt = add({ text: 'retry the ledger handshake on a dropped link' }).task;
ok(tt.review && tt.review.need.join() === 'relay,ledger' && /text names ledger/.test(tt.review.touches.ledger[0]) && /relay depends on ledger/.test(tt.review.touches.ledger[0]), 'adjacent by text and a depends_on edge: the text names the project the card depends on');
const tw = add({ text: 'rework how ledger-wire frames its header' }).task;
ok(tw.review && /ledger-wire, part of ledger/.test(tw.review.touches.ledger[0]), 'the text may name a resource that is part of the other project instead of the project');
const tk = add({ project: 'ledger', by: 'ledger-head', text: 'tell kit about the new frame format' }).task;
ok(tk.review && tk.review.need.join() === 'ledger,kit', 'the edge counts from either side: kit depends on ledger, and a task of ledger that names kit touches it');
const tn = add({ project: 'docs', by: 'docs-head', text: 'document how ledger-wire frames its header, and ledger in general' }).task;
ok(!tn.review, 'text names the other project but no depends_on edge between the two: not adjacent');
const tword = add({ text: 'the ledgerish retry and the ledger-head queue need a look' }).task;
ok(!tword.review, 'a name is a whole word: ledgerish and ledger-head are not ledger');
const tcase = add({ text: 'LEDGER sessions drop after a minute' }).task;
ok(!!tcase.review, 'case does not matter');
const tself = add({ text: 'rework relay-core', resources: ['relay-core'] }).task;
ok(!tself.review, 'a resource of its own project is not adjacency');

// ── the hold: start and close ──
const e1 = err(() => core.runClaim({ task: ta.task.id, agent: 'relay-dev' }));
ok(/held for cross-project review/.test(e1) && /cannot be started/.test(e1) && /ledger/.test(e1), `claim refused while unreviewed (${e1.slice(0, 80)})`);
ok(new RegExp(`hub task review ${ta.task.id} agree\\|object .* --worker ledger-dev --by ledger-head`).test(e1), 'the refusal names the head that must rule and the exact command');
ok(code(() => core.runClaim({ task: ta.task.id, agent: 'relay-dev' })) === 'review-hold', 'the refusal carries a code a client can read');
const c1 = cli(['claim', '--task', ta.task.id, '--agent', 'relay-dev'], { env });
ok(c1.code !== 0 && /held for cross-project review/.test(c1.out), 'CLI: hub claim --task is refused the same way');
const un = core.runClaim({ task: t0.id, agent: 'relay-dev' });
ok(!un.refused, 'a task that is not adjacent starts as before');
const close = (id, by) => err(() => core.runTaskUpdate({ id, status: 'done', why: W, by }));
ok(/held for cross-project review/.test(close(ta.task.id, 'relay-head')), 'the author and project head cannot close it while it is held');
ok(/held for cross-project review/.test(close(ta.task.id, 'relay-dev')), 'nor its worker');
ok(/held for cross-project review/.test(close(ta.task.id, 'fleet-desk')) && get(ta.task.id).task.status === 'open', 'a fleet role cannot close it past the hold');
ok(/held for cross-project review/.test(close(ta.task.id, 'ledger-head')), 'the other head cannot close it either, until the review is done');
const owned = add({ text: 'send frames through another new path', resources: ['ledger-wire'] }).task;
ok(!close(owned.id, 'owner') && get(owned.id).task.status === 'done', 'an owner role may still close it');

// ── fleet rank and owner authorship ──
const tf = add({ by: 'fleet-desk', text: 'a fleet job that rewrites the wire frames', resources: ['ledger-wire'] }).task;
ok(tf.review && !tf.review.exempt && held(tf.id), 'a task authored by a fleet-rank role is held like any other');
const ef = err(() => rule(tf.id, 'agree', 'fleet-desk'));
ok(/fleet-rank/.test(ef) && /does not rule in place of a project's head/.test(ef), `a fleet-rank role cannot rule in place of a head (${ef.slice(0, 60)})`);
const to = add({ by: 'owner', text: 'the owner asks for a change to the wire frames', resources: ['ledger-wire'] });
ok(to.task.review && to.task.review.exempt && !held(to.task.id), 'a task authored by an owner role gets the record and is not held');
ok(wr(to).some(w => /owner role/.test(w)), 'and the author is told so');
ok(!core.runClaim({ task: to.task.id, agent: 'relay-dev' }).refused, 'an owner-authored task starts at once');
ok(/recorded, not held/.test(cli(['task', 'get', to.task.id], { env }).out), 'task get says it is recorded, not held');

// ── the verdict: who may rule ──
const id = ta.task.id;
ok(/not a head/.test(err(() => rule(id, 'agree', 'relay-dev'))), 'a worker does not rule: it gives its head the analysis');
ok(/no role on record/.test(err(() => rule(id, 'agree', 'stranger'))), 'someone with no role does not rule');
ok(/not among the projects of this review/.test(err(() => rule(id, 'agree', 'docs-head'))), 'the head of a project the task does not touch does not rule');
ok(/rules for relay, not ledger/.test(err(() => rule(id, 'agree', 'relay-head', { project: 'ledger', worker: 'relay-dev' }))), 'a head rules for its own project only, whatever --project says');
ok(/text required/.test(err(() => core.runTaskReview({ id, verdict: 'agree', text: '', by: 'ledger-head', worker: 'ledger-dev' }))), 'text is required for agree');
ok(/text required/.test(err(() => core.runTaskReview({ id, verdict: 'object', text: '   ', by: 'ledger-head', worker: 'ledger-dev' }))), 'and for object');
ok(/verdict must be agree or object/.test(err(() => core.runTaskReview({ id, verdict: 'maybe', text: 'x', by: 'ledger-head' }))), 'the verdict is agree or object');
ok(/belongs to relay, not ledger/.test(err(() => rule(id, 'agree', 'ledger-head', { worker: 'relay-dev' }))), "--worker of another project is refused: the analysis is of the ruling project's own code");
ok(/--worker required/.test(err(() => rule(id, 'agree', 'ledger-head'))), 'a project that has a live worker needs its analysis named');
ok(/is not a live worker of ledger/.test(err(() => rule(id, 'agree', 'ledger-head', { worker: 'nobody' }))), 'a worker that is no role is refused');
ok(/--worker is someone other than/.test(err(() => rule(id, 'agree', 'ledger-head', { worker: 'ledger-head' }))) || /not a live worker/.test(err(() => rule(id, 'agree', 'ledger-head', { worker: 'ledger-head' }))), 'the head is not its own worker');
ok(held(id), 'none of those refusals moved the hold');

// ── one agree is not enough; both release; object keeps the hold ──
const r1 = rule(id, 'agree', 'relay-head', { worker: 'relay-dev' });
ok(r1.ok && r1.held && r1.waiting.join() === 'ledger' && held(id), 'one project agreeing is not enough: it still waits for the other');
ok(/held for cross-project review/.test(err(() => core.runClaim({ task: id, agent: 'relay-dev' }))), 'still not startable');
const r2 = rule(id, 'agree', 'ledger-head', { worker: 'ledger-dev' });
ok(r2.ok && !r2.held && !held(id), 'every project agreed: the task is released');
ok(!core.runClaim({ task: id, agent: 'relay-dev' }).refused, 'and starts');
const v = get(id).review;
ok(v.projects.every(p => p.status === 'agree') && v.projects.find(p => p.project === 'ledger').worker === 'ledger-dev', 'the record names who ruled and on whose analysis');
{ const ce = close(id, 'relay-head'); ok(!ce && get(id).task.status === 'done', 'a released task closes as any task does' + (ce ? ' (' + ce.slice(0, 200) + ')' : '')); }

const tb = add({ text: 'switch the wire frames to a new header', resources: ['ledger-wire'] }).task;
rule(tb.id, 'agree', 'relay-head', { worker: 'relay-dev' });
const ro = rule(tb.id, 'object', 'ledger-head', { worker: 'ledger-dev' });
ok(ro.ok && ro.held && held(tb.id), 'an object keeps the hold');
const gb = cli(['task', 'get', tb.id], { env });
ok(/review: HELD/.test(gb.out) && /ledger: OBJECT/.test(gb.out) && /read src\/wire.rs lines 40-120/.test(gb.out), 'the author sees the objection and its text in task get');
const rx = rule(tb.id, 'agree', 'ledger-head', { worker: 'ledger-dev' });
ok(!rx.held && !held(tb.id), 'a project that objected may rule agree after talking it through: its latest ruling counts');

// ── text change resets ──
const ts = add({ text: 'carry the call ids over the wire frames', resources: ['ledger-wire'] }).task;
rule(ts.id, 'agree', 'relay-head', { worker: 'relay-dev' });
rule(ts.id, 'agree', 'ledger-head', { worker: 'ledger-dev' });
ok(!held(ts.id), 'reviewed on its text');
const same = core.runTaskUpdate({ id: ts.id, importance: 'high', by: 'relay-head' });
ok(!held(ts.id) && !wr(same).some(w => /HELD/.test(w)), 'an edit that leaves text and resources alone keeps the rulings');
const app = core.runTaskUpdate({ id: ts.id, text: 'carry the call ids over the wire frames, and drop the old header too', by: 'relay-head' });
ok(held(ts.id) && wr(app).some(w => /HELD/.test(w)), 'appended text: held again, and the reply says so');
const g1 = get(ts.id).review;
ok(g1.stale.length === 2 && g1.projects.every(p => p.status === 'pending'), 'the earlier rulings are shown as stale, none counts');
ok(get(ts.id).task.review.verdicts.length === 2, 'and they stay in the history');
rule(ts.id, 'agree', 'relay-head', { worker: 'relay-dev' });
rule(ts.id, 'agree', 'ledger-head', { worker: 'ledger-dev' });
ok(!held(ts.id), 'a new round rules on the new text');
const rep = core.runTaskUpdate({ id: ts.id, text: 'a different job on the wire frames', replace: true, by: 'relay-head' });
ok(held(ts.id) && rep.review && rep.review.held, 'replaced text: held again');
rule(ts.id, 'agree', 'relay-head', { worker: 'relay-dev' });
rule(ts.id, 'agree', 'ledger-head', { worker: 'ledger-dev' });
core.runTaskUpdate({ id: ts.id, resources: ['ledger-wire', 'relay-core'], by: 'relay-head' });
ok(held(ts.id), 'changed resources: held again');
const rel = core.runTaskUpdate({ id: ts.id, resources: [], text: 'a different job on the wire, said without the name', replace: true, by: 'relay-head' });
ok(!held(ts.id) && !get(ts.id).review && wr(rel).some(w => /no longer touches/.test(w)), 'text and resources that touch nothing of another project release it, and the reply says so');
const k1 = (cli(['task', 'update', ta.task.id, '--resource', 'ledger-wire,relay-core', '--by', 'relay-head'], { env }));
ok(k1.code === 0 && /Task #.* updated/.test(k1.out), `CLI: hub task update --resource sets the task's resources (${k1.out.trim().slice(0, 60)})`);

// the ruling of an old text cannot be replayed on a new one
const tr = add({ text: 'replay check on the wire frames', resources: ['ledger-wire'] }).task;
const h1 = core.reviewHash(get(tr.id).task);
core.runTaskUpdate({ id: tr.id, text: 'replay check on the wire frames, and more', by: 'relay-head' });
ok(core.reviewHash(get(tr.id).task) !== h1, 'a verdict is bound to a hash of the text and resources it ruled on');

// ── survives a rebuilt cache; signed like the other task events ──
const before = JSON.stringify(get(tb.id).review);
fs.rmSync(path.join(H, 'tasks.json'), { force: true });
const rebuilt = core.rebuildTaskCache();
ok(rebuilt.tasks.some(t => t.id === tb.id) && JSON.stringify(get(tb.id).review) === before, 'the review is rebuilt from the task events, unchanged');
const ev = fs.readFileSync(path.join(H, 'tasks.cedar.events.jsonl'), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(e => e.ev === 'review');
ok(ev.length > 4 && ev.filter(e => e.r.kind === 'verdict').every(e => e.by) && ev.some(e => e.r.kind === 'need'), 'review events are in the log: a verdict names its author, a restated need says who must rule');

// the rulings of a peer node arrive in that node's own file, and fold the same
const tp = add({ text: 'ask the ledger-wire frames for their length', resources: ['ledger-wire'] }).task;
rule(tp.id, 'agree', 'relay-head', { worker: 'relay-dev' });
rule(tp.id, 'agree', 'ledger-head', { worker: 'ledger-dev' });
{
  const own = path.join(H, 'tasks.cedar.events.jsonl');
  const lines = fs.readFileSync(own, 'utf8').split('\n').filter(Boolean);
  const mine = lines.filter(l => { const e = JSON.parse(l); return e.ev === 'review' && e.id === tp.id && e.r.kind === 'verdict'; });
  fs.writeFileSync(own, lines.filter(l => !mine.includes(l)).join('\n') + '\n');
  core.rebuildTaskCache();
  ok(held(tp.id) && get(tp.id).review.projects.every(p => p.status === 'pending'), 'without the verdict events the task is held again: the rulings live in the events');
  // a peer ruled a little later than the task was written, as a peer that has pulled it does
  const later = mine.map(l => JSON.stringify({ ...JSON.parse(l), ts: '2999-01-01 00:00' }));
  fs.writeFileSync(path.join(H, 'tasks.birch.events.jsonl'), later.join('\n') + '\n');
  core.rebuildTaskCache();
  ok(!held(tp.id) && get(tp.id).review.projects.every(p => p.status === 'agree'), 'the same events in a peer node\'s file release it again');
}

// ── a project with no live worker: the head alone ──
const tl = add({ text: 'use the solo crate for the frames', resources: ['solo-lib'] }).task;
ok(tl.review.need.join() === 'relay,solo', 'a third project');
rule(tl.id, 'agree', 'relay-head', { worker: 'relay-dev' });
const sl = rule(tl.id, 'agree', 'solo-head');
ok(sl.ok && sl.workerless && /no live worker/.test(sl.note) && !sl.held, 'a project with no live worker: its head alone is accepted, and the record says so');
ok(/no live worker/.test(cli(['task', 'get', tl.id], { env }).out), 'task get says the head ruled alone');

// ── a project with no head at all: only an owner role rules ──
const to2 = add({ text: 'use the orphan crate for the frames', resources: ['orphan-lib'] }).task;
ok(core.runLint().findings.some(f => f.id === 'review-no-head' && f.task === to2.id), 'lint: a held task whose other project has no live head is a finding');
ok(/no live head/.test(err(() => core.runClaim({ task: to2.id, agent: 'relay-dev' }))), 'and the refusal says only an owner role can rule for it');
ok(/--project required/.test(err(() => core.runTaskReview({ id: to2.id, verdict: 'agree', text: 'x', by: 'owner' }))), 'an owner role names the project it rules for');
const ow = core.runTaskReview({ id: to2.id, verdict: 'agree', text: 'the owner has read it: the orphan crate is unused', by: 'owner', project: 'orphan' });
ok(ow.ok, 'an owner role may rule for a project');

// ── the same through the CLI ──
const tc = cli(['task', 'add', '-p', 'relay', 'build on the wire frames', '--resource', 'ledger-wire', '--by', 'relay-head'], { env });
const cid = (tc.out.match(/Task #(\S+) added/) || [])[1];
ok(tc.code === 0 && /warning: .*HELD/.test(tc.out), 'CLI: task add warns that it is held');
ok(/⏸review/.test(cli(['task', 'list', '-p', 'relay'], { env }).out), 'CLI: task list marks a held task');
const pl = cli(['plan', 'relay'], { env }).out;
ok(/AWAITING CROSS-PROJECT REVIEW/.test(pl) && pl.includes('#' + cid), 'CLI: plan lists it apart');
const ready = pl.slice(pl.indexOf('READY NOW'));
ok(!ready.includes('#' + cid + ' ') && ready.includes('#' + t0.id + ' '), 'and not among the ready work, which still lists the task that is not held');
ok(new RegExp(`#${cid} .*waiting for relay, ledger`).test(cli(["inbox"], { env }).out), 'CLI: the inbox lists it');
const ag = core.runAgenda({});
ok(ag.awaitingReview.some(t => t.id === cid) && !ag.agentReady.some(t => t.id === cid), 'agenda: not eligible work, listed as awaiting review');
const nx = core.runNext({ project: 'relay' });
ok(!nx.task || nx.task.id !== cid, 'next does not hand it out');
const bad = cli(['task', 'review', cid, 'agree', '--by', 'ledger-head'], { env });
ok(bad.code !== 0 && /text required for agree/.test(bad.out), 'CLI: a ruling without text is refused, and says what the text is for');
ok(cli(['task', 'review', cid], { env }).out.includes('Usage: hub task review'), 'CLI: no verdict prints the usage');
const nw = cli(['task', 'review', cid, 'agree', 'the wire crate has no such path, read src/wire.rs:40-120', '--by', 'ledger-head'], { env });
ok(nw.code !== 0 && /--worker required/.test(nw.out), 'CLI: --worker is demanded while the project has a live worker');
const c2 = cli(['task', 'review', cid, 'agree', 'the wire crate has no such path, read src/wire.rs:40-120', '--worker', 'ledger-dev', '--by', 'ledger-head'], { env });
ok(c2.code === 0 && /ledger agree \(analysis by ledger-dev\)/.test(c2.out) && /still held, waiting for relay/.test(c2.out), `CLI: one ruling in (${c2.out.trim().slice(0, 100)})`);
const c3 = cli(['task', 'review', cid, 'agree', 'our side agrees, read src/relay.rs:10-60', '--worker', 'relay-dev', '--by', 'relay-head'], { env });
ok(c3.code === 0 && /released/.test(c3.out), 'CLI: the second ruling releases it');
ok(/review: released/.test(cli(['task', 'get', cid], { env }).out), 'CLI: task get says so');
ok(!/⏸review/.test(cli(['task', 'list', '-p', 'relay'], { env }).out.split('\n').filter(l => l.includes('#' + cid + ' ')).join('')), 'CLI: and the mark is gone');

// ── MCP: the tools exist and answer the same ──
const mcp = (calls) => {
  const reqs = [JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '0' } } }),
    ...calls.map(([name, args], i) => JSON.stringify({ jsonrpc: '2.0', id: i + 2, method: 'tools/call', params: { name, arguments: args } }))].join('\n') + '\n';
  const r = spawnSync(process.execPath, [path.join(REPO, 'hub/index.mjs')], { input: reqs, encoding: 'utf8', env: { ...process.env, ...env, HUBD_SESSION: 'rv' }, timeout: 20000 });
  const out = {};
  for (const l of (r.stdout || '').split('\n')) { try { const m = JSON.parse(l); if (m.id > 1) out[m.id] = m.result; } catch {} }
  return calls.map((_, i) => { const x = out[i + 2]; return x ? { err: !!x.isError, text: x.content[0].text, json: x.isError ? null : JSON.parse(x.content[0].text) } : null; });
};
const tm = add({ text: 'ask the wire frames for a checksum', resources: ['ledger-wire'] }).task;
const [m1, m2, m3, m4] = mcp([
  ['hub_task_review', { id: tm.id, verdict: 'agree', text: 'the wire crate has a checksum already: src/wire.rs:200', by: 'ledger-head' }],
  ['hub_task_review', { id: tm.id, verdict: 'agree', text: 'the wire crate has a checksum already: src/wire.rs:200', worker: 'ledger-dev', by: 'ledger-head' }],
  ['hub_task_get', { id: tm.id }],
  ['hub_task_list', { project: 'relay' }],
]);
ok(m1 && m1.err && /--worker required/.test(m1.text), 'MCP hub_task_review: refuses as the CLI does');
ok(m2 && m2.json && m2.json.ok && m2.json.held && m2.json.waiting.join() === 'relay', 'MCP hub_task_review: records the ruling');
ok(m3 && m3.json.review && m3.json.review.held && m3.json.review.projects.find(p => p.project === 'ledger').status === 'agree', 'MCP hub_task_get: carries the review');
ok(m4 && m4.json.tasks.find(t => t.id === tm.id).review.held === true, 'MCP hub_task_list: says a task is held');

// ── the sensor: an event for the head that must rule, gone once it has ──
role('ledger-head2', { rank: 'head', project: 'ledger2', status: 'live' });
const ts2 = add({ text: 'extend the wire frames with a flag', resources: ['ledger-wire'] }).task;
const sense = await import(path.join(REPO, 'hub/lib/sense.mjs'));
const t0s = Date.now() / 1000;
const e0 = sense.runSenseEvents('ledger-head', { nowS: t0s });
ok(e0.code === 0 && e0.events.some(e => e.key.startsWith(`review:${ts2.id}:`)), 'sense: the head of the project touched is told of the task');
const text0 = e0.events.find(e => e.key.startsWith(`review:${ts2.id}:`)).text;
ok(text0.includes(ts2.id) && /ledger-wire is part of ledger/.test(text0) && /extend the wire frames/.test(text0), 'the event names the task, which component it touches and what is asked');
ok(/analysis order against ledger's own code/.test(text0) && /what exists there/.test(text0) && new RegExp(`hub task review ${ts2.id} agree\\|object .* --worker ledger-dev --by ledger-head`).test(text0), 'and tells it to have a worker analyse its own code, then rule with the exact command');
ok(!e0.events.find(e => e.key.startsWith(`review:${ts2.id}:`)).crit, 'it is not critical at first');
const eR = sense.runSenseEvents('relay-head', { nowS: t0s });
ok(eR.events.some(e => e.key.startsWith(`review:${ts2.id}:`)), "the author's own head is asked too: its project has not ruled either");
const eD = sense.runSenseEvents('docs-head', { nowS: t0s });
ok(!eD.events.some(e => e.key.startsWith('review:')), 'a head of a project the task does not touch is not asked');
rule(ts2.id, 'agree', 'ledger-head', { worker: 'ledger-dev' });
const e1b = sense.runSenseEvents('ledger-head', { nowS: t0s + 60 });
ok(!e1b.events.some(e => e.key.startsWith(`review:${ts2.id}:`)), 'once the head has ruled the event is gone');
ok(core.reviewSensorInput('ledger').waits.every(w => w.id !== ts2.id) && core.reviewSensorInput('relay').waits.some(w => w.id === ts2.id), 'the sensor input says who is still waited for');

// past the window it is critical, and goes to the fleet by the existing path
const tcrit = add({ text: 'a long wait on the wire frames', resources: ['ledger-wire'] }).task;
sense.runSenseEvents('ledger-head', { nowS: t0s + 120 });
const late = sense.runSenseEvents('ledger-head', { nowS: t0s + 7 * 3600 });
const lev = late.events.find(e => e.key.startsWith(`review:${tcrit.id}:`));
ok(lev && lev.crit && /CRITICAL/.test(lev.text), 'after the window the event is critical');
ok(late.escalations.some(e => e.includes(tcrit.id) && /cross-project review/.test(e)), 'and is escalated');
ok(sense.senseConfig().reviewCritS === 21600, 'the window is configurable and defaults to six hours');

// an objection reaches the author's side
const tob = add({ text: 'rework the wire frames from the top', resources: ['ledger-wire'] }).task;
rule(tob.id, 'object', 'ledger-head', { worker: 'ledger-dev' });
const eo = sense.runSenseEvents('relay-head', { nowS: t0s + 200 });
ok(eo.events.some(e => e.key.startsWith(`review-obj:${tob.id}:`) && /REVIEW OBJECTION: ledger objects/.test(e.text)), "an objection is an event for the author's head");

// two heads that disagree and do not move: a fork for the owner
rule(tob.id, 'agree', 'relay-head', { worker: 'relay-dev' });
const fk = sense.runSenseEvents('relay-head', { nowS: t0s + 8 * 3600 });
const fev = fk.events.find(e => e.key.startsWith(`review-fork:${tob.id}:`));
ok(fev && fev.crit && /REVIEW FORK/.test(fev.text) && fk.escalations.some(e => /FORK for the owner/.test(e)), 'one agree and one object, unchanged past the window: escalated as a fork for the owner');

// ── lint: a task filed before the tie existed ──
const tlate = add({ project: 'docs', by: 'docs-head', text: 'show how ledger-wire frames headers' }).task;
core.runCardLink({ project: 'docs', link: ['depends_on:ledger'], by: 'owner' });
ok(core.runLint().findings.some(f => f.id === 'review-unrecorded' && f.task === tlate.id), 'lint: a task that now reads as adjacent, though its review was never taken, is a finding');
ok(!held(tlate.id), 'adjacency is not applied back to a task filed before the tie existed');
const kr = cli(['task', 'update', tlate.id, '--text', 'show how ledger-wire frames headers', '--by', 'docs-head'], { env });
ok(kr.code === 0 && held(tlate.id), 'its text read again: it is held');

// ── a hub with no role cards behaves as before ──
{
  const N = mktmp();
  const e2 = { HUBD_DIR: N, HUBD_TEAM_DIR: N };
  for (const a of [['card', 'relay', '-m', 'relay'], ['card', 'ledger', '-m', 'ledger']]) cli([...a, '--by', 'x'], { env: e2 });
  cli(['card', 'link', 'relay', 'depends_on:ledger', '--by', 'x'], { env: e2 });
  cli(['resource', 'set', 'ledger-wire', '--type', 'component', '--link', 'part_of:ledger', '--by', 'x'], { env: e2 });
  const a = cli(['task', 'add', '-p', 'relay', 'use the ledger wire', '--resource', 'ledger-wire', '--by', 'x'], { env: e2 });
  const nid = (a.out.match(/Task #(\S+) added/) || [])[1];
  ok(a.code === 0 && !/HELD/.test(a.out), 'no role cards: a task is not held');
  const c = cli(['claim', '--task', nid, '--agent', 'x'], { env: e2 });
  ok(c.code === 0, 'and starts');
  const d = cli(['task', 'done', nid, '--why', 'checked: the wire carries it, 3 of 3 asserts pass', '--by', 'x'], { env: e2 });
  ok(d.code === 0, 'and closes');
}

done();
