// clients.mjs — every client a role runs in is read into the same ledger, and every attempt's
// outcome is read from the hub's journal whatever the client: opencode (a database several roles
// share), omp and Claude Code (a JSONL file per session). The guard of the per-model stats: a model's
// numbers came only from the clients the reader knew, and only from verdicts naming a task id.
import fs from 'node:fs';
import path from 'node:path';
import { ok, mktmp, cli, core, done, T0, REPO } from './_h.mjs';

const sessions = await import(path.join(REPO, 'hub/lib/sessions.mjs'));
const stats = await import(path.join(REPO, 'hub/lib/stats.mjs'));
const by = 'dev-test';
const env = { HUBD_DIR: T0, HUBD_TEAM_DIR: T0, HUBD_NODE: 'cedar', HUBD_AGENT: by };

const T = [1, 2, 3, 4, 5].map(i => core.runTaskAdd({ project: 'alpha', text: `piece of work ${i}`, by }).task.id);
ok(T.join(',') === 'cedar-1,cedar-2,cedar-3,cedar-4,cedar-5', 'fixture: five tasks');

const B = Date.UTC(2026, 9, 1, 10, 0);
const at = (m) => B + m * 60000;
const iso = (m) => new Date(at(m)).toISOString();
const hdr = (hhmm, id, task) => `## 2026-10-01 ${hhmm} · from head-a · id ${id} · task #${task}`;
const ROLE_RU = '\u0440\u043e\u043b\u044c';   // the Russian word for role

/* ── opencode: one database, three roles, every session under the built-in agent "build" ── */
const ROWS = [];
let seq = 0;
const nid = (p) => `${p}${String(++seq).padStart(4, '0')}`;
function ocSession(id, t0, t1, directory) {
  ROWS.push({ table: 'session', row: { id, project_id: 'p', parent_id: null, slug: id, directory, title: 'New session', version: '1',
    time_created: t0, time_updated: t1, agent: 'build', model: null, cost: 0, tokens_input: 0, tokens_output: 0, tokens_reasoning: 0,
    tokens_cache_read: 0, tokens_cache_write: 0, metadata: null } });
}
function ocUser(sid, t, text) {
  const mid = nid('msg');
  ROWS.push({ table: 'message', row: { id: mid, session_id: sid, time_created: t, time_updated: t, data: JSON.stringify({ role: 'user', agent: 'build' }) } });
  ROWS.push({ table: 'part', row: { id: nid('prt'), message_id: mid, session_id: sid, time_created: t, time_updated: t, data: JSON.stringify({ type: 'text', text }) } });
}
function ocAssistant(sid, t, parts) {
  const mid = nid('msg');
  ROWS.push({ table: 'message', row: { id: mid, session_id: sid, time_created: t, time_updated: t,
    data: JSON.stringify({ role: 'assistant', agent: 'build', providerID: 'prov', modelID: 'oc-model' }) } });
  for (const [pt, data] of parts) ROWS.push({ table: 'part', row: { id: nid('prt'), message_id: mid, session_id: sid, time_created: pt, time_updated: pt, data: JSON.stringify(data) } });
}
const ocStep = (t, input) => [t, { type: 'step-finish', tokens: { input, output: 10, reasoning: 0, cache: { read: 0, write: 0 } }, cost: 0 }];
const ocTool = (t, tool, input, output) => [t, { type: 'tool', tool, state: { status: 'completed', input, output, time: { start: t, end: t } } }];

// worker-oc commits on its task branch: the head's decision names only the commit
ocSession('oc-1', at(0), at(5), '/var/tmp/fleet/tmp.Ab12');
ocUser('oc-1', at(0), `[role: worker-oc, kind: dev]\n\n${hdr('10:00', 'cedar-11', 'cedar-1')}\n\nfix it`);
ocAssistant('oc-1', at(1), [ocStep(at(1), 100),
  ocTool(at(2), 'bash', { command: 'git switch -c task/alpha-fix && git commit -am fix' }, '[task/alpha-fix 1a2b3c4] fix\n 1 file changed'), ocStep(at(3), 50)]);
// worker-ru, named in Russian, works #cedar-4; the head closes it with no verdict
ocSession('oc-2', at(10), at(12), '/opt/worker-ru');
ocUser('oc-2', at(10), `[${ROLE_RU}: worker-ru]\n\n${hdr('10:10', 'cedar-12', 'cedar-4')}\n\ndo it`);
ocAssistant('oc-2', at(11), [ocStep(at(11), 70)]);
// a session with no marker at all: its directory names the role; it closes #cedar-5 itself
ocSession('oc-3', at(20), at(22), '/opt/worker-dir');
ocUser('oc-3', at(20), `${hdr('10:20', 'cedar-13', 'cedar-5')}\n\nand this`);
ocAssistant('oc-3', at(21), [ocStep(at(21), 30),
  ocTool(at(21), 'hubd_hub_report', { project: 'alpha', text: 'DONE: #cedar-5', agent: 'worker-dir' }, JSON.stringify({ ok: true, project: 'alpha', done: ['cedar-5'] }))]);
const rowsFile = path.join(mktmp(), 'rows.jsonl');
fs.writeFileSync(rowsFile, ROWS.map(r => JSON.stringify(r)).join('\n') + '\n');

/* ── omp: <role>/sessions/<cwd>/<time>_<id>.jsonl ── */
const ompRoot = mktmp();
const ompDir = path.join(ompRoot, 'worker-omp', 'sessions', '--opt-worker-omp--');
fs.mkdirSync(ompDir, { recursive: true });
const ompFile = path.join(ompDir, '2026-10-01T10-30-00-000Z_0192aaaa-bbbb-cccc.jsonl');
fs.writeFileSync(ompFile, [
  { type: 'title', v: 1, title: '' },
  { type: 'session', version: 3, id: '0192aaaa-bbbb-cccc', timestamp: iso(30), cwd: '/opt/worker-omp' },
  { type: 'model_change', id: 'm1', timestamp: iso(30), model: 'zz/omp-model' },
  { type: 'message', id: 'u1', timestamp: iso(30), message: { role: 'user', content: [{ type: 'text', text: `${hdr('10:30', 'cedar-14', 'cedar-2')}\n\ntidy up` }] } },
  { type: 'message', id: 'a1', timestamp: iso(31), message: { role: 'assistant', provider: 'zz', model: 'omp-model', stopReason: 'toolUse',
    content: [{ type: 'thinking', thinking: 'secret thought' }, { type: 'toolCall', id: 'c1', name: 'bash', arguments: { command: 'git checkout -b task/beta-tidy' } }],
    usage: { input: 200, output: 20, cacheRead: 5, cacheWrite: 0, cost: { total: 0.001 } } } },
  { type: 'message', id: 'r1', timestamp: iso(32), message: { role: 'toolResult', toolCallId: 'c1', toolName: 'bash', content: [{ type: 'text', text: "Switched to a new branch 'task/beta-tidy'" }] } },
  { type: 'message', id: 'a2', timestamp: iso(33), message: { role: 'assistant', provider: 'zz', model: 'omp-model', stopReason: 'stop',
    content: [{ type: 'text', text: 'done' }], usage: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } } } },
].map(o => JSON.stringify(o)).join('\n') + '\n');

/* ── Claude Code: <projects>/<cwd>/<session>.jsonl; orders come back from hub_queue_wait ── */
const ccRoot = mktmp();
const ccDir = path.join(ccRoot, '-opt-claude-w');
fs.mkdirSync(ccDir, { recursive: true });
const sid = '5e1f0000-0000-4000-8000-000000000001';
const L = (o) => ({ sessionId: sid, cwd: '/opt/claude-w', gitBranch: 'main', ...o });
const usage = (input, output, read, write) => ({ input_tokens: input, output_tokens: output, cache_read_input_tokens: read, cache_creation_input_tokens: write });
fs.writeFileSync(path.join(ccDir, sid + '.jsonl'), [
  L({ type: 'user', timestamp: iso(40), message: { role: 'user', content: 'wait for work' } }),
  L({ type: 'assistant', timestamp: iso(41), message: { id: 'msg_1', model: 'claude-test-1', role: 'assistant',
    content: [{ type: 'tool_use', id: 'tu1', name: 'mcp__hubd__hub_queue_wait', input: { agent: 'claude-w', timeout: 60 } }], usage: usage(3, 0, 1000, 10) } }),
  L({ type: 'assistant', timestamp: iso(41), message: { id: 'msg_1', model: 'claude-test-1', role: 'assistant',
    content: [{ type: 'text', text: 'waiting' }], usage: usage(3, 40, 1000, 10) } }),
  L({ type: 'user', timestamp: iso(42), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1',
    // the answer as the hub's server gives it: JSON, the block's lines escaped inside its text
    content: [{ type: 'text', text: JSON.stringify({ changed: true, text: `${hdr('10:42', 'cedar-15', 'cedar-3')}\n\nbuild the gamma thing` }, null, 2) }] }] } }),
  L({ type: 'assistant', timestamp: iso(43), gitBranch: 'task/gamma', message: { id: 'msg_2', model: 'claude-test-1', role: 'assistant',
    content: [{ type: 'tool_use', id: 'tu2', name: 'Bash', input: { command: 'git commit -am gamma' } }], usage: usage(5, 60, 2000, 0) } }),
  L({ type: 'user', timestamp: iso(44), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu2', content: '[task/gamma 9f8e7d6] gamma\n 2 files changed\n' + 'x'.repeat(9 << 20) }] } }),   // longer than the 4 MB read buffer
  L({ type: 'assistant', timestamp: iso(45), message: { id: 'msg_3', model: '<synthetic>', role: 'assistant', content: [{ type: 'text', text: 'x' }], usage: usage(0, 0, 0, 0) } }),
].map(o => JSON.stringify(o)).join('\n') + '\n');

/* ── Command Code: <projects>/<cwd>/<session>.jsonl, the model and usage beside each answer ── */
const T6 = core.runTaskAdd({ project: 'alpha', text: 'piece of work 6', by }).task.id;
const cmdRoot = mktmp();
const cmdDir = path.join(cmdRoot, 'opt-worker-cmd');
fs.mkdirSync(cmdDir, { recursive: true });
const cmdId = 'cc0d0000-0000-4000-8000-000000000001';
fs.writeFileSync(path.join(cmdDir, cmdId + '.jsonl'), [
  { type: 'session', version: 1, id: cmdId, timestamp: iso(46), cwd: '/opt/worker-cmd' },
  { type: 'message', id: 'u1', parentId: null, timestamp: iso(46), message: { role: 'user', content: [{ type: 'text', text: `${hdr('10:46', 'cedar-16', T6)}\n\ndo delta` }], meta: { source: 'user' } } },
  { type: 'message', id: 'a1', parentId: 'u1', timestamp: iso(47), model: 'stealth/cmd-model:free', usage: { inputTokens: 300, outputTokens: 30, cacheReadTokens: 7, cacheWriteTokens: 0, costUsd: 0 },
    message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'secret thought', signature: 's' }, { type: 'tool_use', id: 'k1', name: 'bash', input: { command: 'git switch -c task/delta-cc' } }], meta: { source: 'model' } } },
  { type: 'message', id: 'r1', parentId: 'a1', timestamp: iso(48), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'k1', content: [{ type: 'text', text: "Switched to a new branch 'task/delta-cc'" }] }], meta: { source: 'tool' } } },
].map(o => JSON.stringify(o)).join('\n') + '\n');
fs.writeFileSync(path.join(cmdDir, cmdId + '.checkpoints.jsonl'), JSON.stringify({ type: 'checkpoint', id: 'x' }) + '\n');   // the client's undo log

/* ── Taken in, each the same way ── */
const ing = (flag, p, db) => { const r = cli(['sessions', 'ingest', flag, p, '--db', db, '--json'], { env }); return r.code === 0 ? JSON.parse(r.stdout) : { error: r.out }; };
const r1 = ing('--rows', rowsFile, 'oc'), r2 = ing('--omp', ompRoot, 'omp'), r3 = ing('--claude', ccRoot, 'cc');
ok(r1.added === 3 && r2.added === 1 && r3.added === 1, 'ingest: three opencode sessions, one omp, one Claude Code');
const r4c = cli(['sessions', 'ingest', '--commandcode', cmdRoot, '--db', 'cmd', '--role', 'worker-cmd', '--json'], { env });
const r4 = r4c.code === 0 ? JSON.parse(r4c.stdout) : { error: r4c.out };
ok(r4.added === 1 && r4.sessions === 1, 'Command Code: one session, its undo log beside it is not one: ' + JSON.stringify(r4));
ok(ing('--omp', ompRoot, 'omp').unchanged === 1 && ing('--claude', ccRoot, 'cc').unchanged === 1, 'ingest again: an unchanged file is not read twice');
const Ld = Object.fromEntries(sessions.readLedger().map(r => [r.id, r]));
ok(Ld['oc-1'].agent === 'worker-oc' && Ld['oc-2'].agent === 'worker-ru' && Ld['oc-3'].agent === 'worker-dir',
  'opencode, one database: the role from the loop\'s marker (English or Russian), else the directory, never the built-in "build"');
const omp = Ld['omp:0192aaaa-bbbb-cccc'], cc = Ld['claude:' + sid];
ok(omp && omp.agent === 'worker-omp' && omp.client === 'omp', 'omp: the role from the directory above sessions/');
ok(cc && cc.agent === 'claude-w' && cc.client === 'claude', 'Claude Code: the role the session writes to the hub under');
ok(omp.log[0].order[0].ref === 'cedar-2' && cc.log.some(e => e.order && e.order[0].ref === 'cedar-3'),
  'orders: from the first message (omp) and from a hub_queue_wait answer (Claude Code)');
const segs = (r) => r.log.filter(e => e.seg).map(e => e.seg);
ok(JSON.stringify(segs(cc).map(g => g.tok)) === '[[3,40,0,1000,10],[5,60,0,2000,0]]',
  'Claude Code: an answer written over several lines counts once, its usage at the largest; a synthetic one not at all');
ok(segs(cc)[1].sha.includes('9f8e7d6') && segs(cc)[1].br.includes('task/gamma') && segs(omp)[0].br.includes('task/beta-tidy') &&
  segs(Ld['oc-1']).some(g => (g.sha || []).includes('1a2b3c4')), 'work: the branch and the commit each step touched, in every client, a line longer than the read buffer too');
ok(segs(omp)[0].paid === 0.001 && JSON.stringify(segs(omp).map(g => g.tok)) === '[[210,22,0,5,0]]', 'omp: tokens and what it paid, per step');
const cmd = Ld['commandcode:' + cmdId];
ok(cmd && cmd.agent === 'worker-cmd' && cmd.client === 'commandcode' && cmd.log[0].order[0].ref === T6, 'Command Code: the role the loop names, the order from the first message');
ok(JSON.stringify(segs(cmd).map(g => g.tok)) === '[[300,30,0,7,0]]' && segs(cmd)[0].br.includes('task/delta-cc'), 'Command Code: tokens per step and the branch it switched to');
const raw = fs.readFileSync(sessions.ledgerFile(), 'utf8');
ok(!/secret thought|build the gamma thing|tidy up|fix it|do delta/.test(raw), 'ledger: no text a session said is kept, from any client');

/* ── Outcomes, from the journal only ── */
core.journalAppend({ ts: '2026-10-01 10:50', project: 'alpha', agent: 'head-a', kind: 'decision', text: 'ACCEPT 1a2b3c4d5e6f task/alpha-fix: the fix holds' });
core.journalAppend({ ts: '2026-10-01 10:51', project: 'alpha', agent: 'head-a', kind: 'decision', text: 'REJECT task/beta-tidy: tests red' });
core.journalAppend({ ts: '2026-10-01 10:52', project: 'alpha', agent: 'head-a', kind: 'decision', text: 'ACCEPT 9f8e7d6 gamma, merged' });
core.journalAppend({ ts: '2026-10-01 10:53', project: 'alpha', agent: 'head-a', kind: 'done', text: '#cedar-4 piece of work 4' });
core.journalAppend({ ts: '2026-10-01 10:54', project: 'alpha', agent: 'head-a', kind: 'decision', text: 'ACCEPT task/nobody-touched' });
core.journalAppend({ ts: '2026-10-01 10:55', project: 'alpha', agent: 'head-a', kind: 'decision', text: 'ACCEPT looks fine to me' });
core.journalAppend({ ts: '2026-10-01 10:56', project: 'alpha', agent: 'head-a', kind: 'decision', text: 'ACCEPT task/delta-cc: good' });
const S = stats.runStats({ check: true });
const row = (id) => S.rows.find(x => x.task === id);
ok(S.check.ok, '--check: every token of every client is bound, unbound or a probe\'s');
ok(row('cedar-1').outcome === 'accept' && row('cedar-1').outcomeFrom === 'commit', 'opencode: accepted by a decision naming the commit the attempt made');
ok(row('cedar-2').outcome === 'reject' && row('cedar-2').outcomeFrom === 'branch', 'omp: rejected by a decision naming the branch the attempt worked on');
ok(row('cedar-3').outcome === 'accept' && row('cedar-3').outcomeFrom === 'commit', 'Claude Code: accepted by a decision naming its commit');
ok(row('cedar-4').outcome === 'accept' && row('cedar-4').outcomeFrom === 'close', 'a close by the head, with no verdict, is an acceptance');
ok(row('cedar-5').outcome === null, 'a role closing its own task: not accepted, no head judged it');
const V = S.summary.verdicts, A = S.summary.attempts;
ok(row(T6).outcome === 'accept' && row(T6).outcomeFrom === 'branch', 'Command Code: accepted by a decision naming its branch');
ok(V.byWork === 4 && V.byWorkLost === 1 && V.unreadable === 1 && V.byClose === 1, 'verdicts: four by their work, one naming work no attempt touched, one naming nothing');
ok(A.accepted === 4 && A.rejected === 1 && A.done === 1 && A.unknown === 0 && A.outcomeFrom['own close'] === 1 && A.outcomeFrom.commit === 2 && A.outcomeFrom.branch === 2 && A.outcomeFrom.close === 1,
  'attempts: where each outcome came from');

/* ── By model: per accepted task, and what has no outcome apart ── */
const M = Object.fromEntries(stats.runStats({ group: 'model' }).rows.map(r => [r.model, r]));
ok(M['prov/oc-model'].perAcceptedTask.tasks === 2 && M['prov/oc-model'].perAcceptedTask.tokens === 125 && M['prov/oc-model'].perAcceptedTask.attempts === 1,
  'by model: per accepted task, the tokens the model spent on it and its attempts');
ok(M['prov/oc-model'].notJudged.attempts === 1 && M['prov/oc-model'].notJudged.done === 1 && M['prov/oc-model'].notJudged.tokens === 40, 'by model: attempts no head judged, apart, by how they ended');
ok(M['zz/omp-model'].perAcceptedTask === null && M['zz/omp-model'].rejected === 1, 'by model: a model with only a rejection has no per-accepted row');
ok(M['anthropic/claude-test-1'].perAcceptedTask.tasks === 1 && M['anthropic/claude-test-1'].perAcceptedTask.hours === 0.2,
  'by model: the time from the order to the acceptance');

/* ── Attempt by attempt, one role's: what the fleet's rung bandit learns from ── */
const AT = stats.runStats({ group: 'attempt', role: 'worker-cmd' });
ok(AT.role === 'worker-cmd' && AT.rows.length === 1 && AT.rows[0].task === T6 && AT.rows[0].outcome === 'accept' && AT.rows[0].start === at(46) &&
  JSON.stringify(AT.rows[0].models) === '["stealth/cmd-model:free"]', '--group attempt --role: one row per attempt of that role, its window, models and outcome');
ok(stats.runStats({ group: 'attempt' }).rows.length === S.summary.attempts.total && stats.runStats({ group: 'model', role: 'worker-cmd' }).rows.every(r => r.model === 'stealth/cmd-model:free'),
  '--role narrows every grouping; without it every attempt is a row');
ok(cli(['stats', '--group', 'attempt'], { env }).code !== 0, 'hub stats --group attempt: rows only as --json');
const txt = cli(['stats', '--group', 'model'], { env }).out;
ok(/per accepted task \(2\)/.test(txt) && /not judged: 1 attempt/.test(txt) && /close by another/.test(txt), 'hub stats: the text view says both');

done();
