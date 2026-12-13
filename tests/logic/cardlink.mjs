// cardlink.mjs — `hub card link <project> <rel>:<slug> --by <you>`: a typed edge on a PROJECT card.
// `resource set --link` only wrote resource cards, while the graph reads the frontmatter of
// project cards too, and most project cards have none. The verb makes the block when it is
// missing, unions the targets with what the relation already holds, leaves the rest of the card
// byte for byte, and refuses a target that is no card at all.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { REPO, ok, mktmp, cli, core, done } from './_h.mjs';

const H = mktmp();
core.setHubBase(H); core.ensureHubDirs();
const env = { HUBD_DIR: H, HUBD_TEAM_DIR: H };
const err = (f) => { try { f(); return ''; } catch (e) { return e.message; } };
const cardFile = (p) => core.cardPath(p);
const read = (p) => fs.readFileSync(cardFile(p), 'utf8');
const rel = (p) => core.buildGraph().edges.filter(e => e.from === p).map(e => `${e.rel}>${e.to}`).sort();

for (const p of ['relay', 'ledger', 'kit', 'docs']) core.runCardSet({ project: p, digest: `the ${p} project`, by: 'owner' });
core.runResourceSet({ slug: 'ledger-wire', type: 'component', edges: { part_of: ['ledger'] }, by: 'owner' });
core.runResourceSet({ slug: 'build-host', type: 'host', by: 'owner' });

// ── a card with no frontmatter gets a block, and nothing else of it moves ──
const before = read('relay');
ok(!before.startsWith('---'), 'precondition: the card has no frontmatter block');
const r1 = core.runCardLink({ project: 'relay', link: ['depends_on:ledger'], by: 'owner' });
ok(r1.ok && r1.added.length === 1 && r1.added[0].rel === 'depends_on' && r1.added[0].to === 'ledger', 'the reply says which edge was written');
const after = read('relay');
ok(after === '---\ndepends_on: [[ledger]]\n---\n' + before, 'the block is made at the top, and the rest of the card is byte for byte what it was');
ok(rel('relay').join() === 'depends_on>ledger', 'the graph reads the edge');

// ── a second target of the same relation joins the first; the same one twice is nothing new ──
const r2 = core.runCardLink({ project: 'relay', link: ['depends_on:kit,docs'], by: 'owner' });
ok(r2.added.length === 2 && /^depends_on: \[\[ledger\]\], \[\[kit\]\], \[\[docs\]\]$/m.test(read('relay')), 'targets are unioned with what the relation already holds');
const mid = read('relay');
const r3 = core.runCardLink({ project: 'relay', link: ['depends_on:ledger', 'depends_on:kit'], by: 'owner' });
ok(r3.ok && r3.unchanged && r3.added.length === 0 && read('relay') === mid, 'linking what is already linked changes nothing, not even the file');
ok(rel('relay').join() === 'depends_on>docs,depends_on>kit,depends_on>ledger', 'the graph holds the union');

// ── another relation lands as its own line; a card that already has a block keeps every line of it ──
fs.writeFileSync(cardFile('kit'), '---\nowner: platform team\nrelated: [[docs]]\ntags: a, b\n---\n# kit\n\nBody line one.\n\n## Digest\nkeep me\n');
const kitBefore = read('kit');
core.runCardLink({ project: 'kit', link: ['depends_on:ledger', 'related:ledger-wire'], by: 'owner' });
const kitAfter = read('kit');
ok(kitAfter.endsWith('---\n# kit\n\nBody line one.\n\n## Digest\nkeep me\n'), 'a card with a block: everything after it is untouched');
ok(kitAfter.includes('owner: platform team\n') && kitAfter.includes('tags: a, b\n'), 'and every line of the block that is not the relation');
ok(/^related: \[\[docs\]\], \[\[ledger-wire\]\]$/m.test(kitAfter) && /^depends_on: \[\[ledger\]\]$/m.test(kitAfter), 'an existing relation is extended in place, a new one is a new line');
ok(kitAfter.split('\n').length === kitBefore.split('\n').length + 1, 'one line added to the block, none removed');
ok(rel('kit').join() === 'depends_on>ledger,related>docs,related>ledger-wire', 'the graph reads both');

// ── a target may be a resource card or an alias; anything else is refused ──
const r4 = core.runCardLink({ project: 'docs', link: { depends_on: ['build-host'] }, by: 'owner' });
ok(r4.added[0].to === 'build-host', 'a resource card is a valid target');
ok(/unknown link target "nosuch"/.test(err(() => core.runCardLink({ project: 'docs', link: ['depends_on:nosuch'], by: 'owner' }))), 'an unknown target is refused');
const d0 = read('docs');
ok(/unknown link target/.test(err(() => core.runCardLink({ project: 'docs', link: ['depends_on:ledger', 'depends_on:typo'], by: 'owner' }))) && read('docs') === d0, 'one unknown target among good ones: nothing is written');
ok(/cannot be linked to itself/.test(err(() => core.runCardLink({ project: 'docs', link: ['depends_on:docs'], by: 'owner' }))), 'a card is not linked to itself');
ok(/no project card "ghost"/.test(err(() => core.runCardLink({ project: 'ghost', link: ['depends_on:ledger'], by: 'owner' }))), 'a link is written on an existing project card');
ok(/link required/.test(err(() => core.runCardLink({ project: 'docs', by: 'owner' }))), 'no link is refused');
ok(/expects <rel>:<slug>/.test(err(() => core.runCardLink({ project: 'docs', link: ['ledger'], by: 'owner' }))), 'a bare slug is refused: the relation is the point');
ok(/not "kind"/.test(err(() => core.runCardLink({ project: 'docs', link: ['kind:ledger'], by: 'owner' }))), 'kind is not a relation');
ok(/--by|author|by/.test(err(() => core.runCardLink({ project: 'docs', link: ['depends_on:ledger'] }))), 'an author is required');
ok(read('docs') === d0, 'none of the refusals wrote anything');

// ── the card log says who linked what ──
const log = core.cardLogEntries('relay');
ok(log.some(e => /card link: depends_on → ledger/.test(e.text) && e.agent === 'owner'), 'the card log records the link and its author');

// ── the CLI ──
const c1 = cli(['card', 'link', 'docs', 'depends_on:ledger', '--by', 'owner'], { env });
ok(c1.code === 0 && /docs: linked depends_on → ledger/.test(c1.out), `CLI: hub card link (${c1.out.trim().slice(0, 80)})`);
const c2 = cli(['card', 'link', 'docs', 'depends_on:ledger', '--by', 'owner'], { env });
ok(c2.code === 0 && /already linked, nothing changed/.test(c2.out), 'CLI: linking again says nothing changed');
const c3 = cli(['card', 'link', 'docs', '--link', 'related:kit', '--link', 'related:relay', '--by', 'owner', '--json'], { env });
ok(c3.code === 0 && JSON.parse(c3.out).added.length === 2, 'CLI: --link repeats, --json gives the reply');
const c4 = cli(['card', 'link', 'docs', 'depends_on:nosuch', '--by', 'owner'], { env });
ok(c4.code !== 0 && /unknown link target "nosuch"/.test(c4.out), 'CLI: an unknown target is an error');
const c5 = cli(['card', 'link', 'docs', 'depends_on:ledger'], { env });
ok(c5.code !== 0, 'CLI: --by is required');
const c6 = cli(['card', 'show', 'docs'], { env });
ok(c6.code === 0 && /the docs project/.test(c6.out), 'CLI: hub card show still shows a card with a frontmatter block (link does not shadow it)');
const c7 = cli(['card', 'docs', '--append-line', 'a line added later', '--by', 'owner'], { env });
ok(c7.code === 0 && /^depends_on: \[\[build-host\]\], \[\[ledger\]\]$/m.test(read('docs')), 'and an ordinary card edit keeps the edges the verb wrote');

// ── MCP ──
const mcp = (calls) => {
  const reqs = [JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '0' } } }),
    ...calls.map(([name, args], i) => JSON.stringify({ jsonrpc: '2.0', id: i + 2, method: 'tools/call', params: { name, arguments: args } }))].join('\n') + '\n';
  const r = spawnSync(process.execPath, [path.join(REPO, 'hub/index.mjs')], { input: reqs, encoding: 'utf8', env: { ...process.env, ...env, HUBD_SESSION: 'cl' }, timeout: 20000 });
  const out = {};
  for (const l of (r.stdout || '').split('\n')) { try { const m = JSON.parse(l); if (m.id > 1) out[m.id] = m.result; } catch {} }
  return calls.map((_, i) => { const x = out[i + 2]; return x ? { err: !!x.isError, text: x.content[0].text, json: x.isError ? null : JSON.parse(x.content[0].text) } : null; });
};
const [m1, m2, m3] = mcp([
  ['hub_card_link', { project: 'kit', link: ['depends_on:docs'], by: 'owner' }],
  ['hub_card_link', { project: 'kit', link: ['depends_on:docs'], by: 'owner' }],
  ['hub_card_link', { project: 'kit', link: ['depends_on:nosuch'], by: 'owner' }],
]);
ok(m1 && m1.json && m1.json.added.length === 1 && /^depends_on: \[\[ledger\]\], \[\[docs\]\]$/m.test(read('kit')), 'MCP hub_card_link: writes the edge');
ok(m2 && m2.json && m2.json.unchanged === true, 'MCP hub_card_link: idempotent');
ok(m3 && m3.err && /unknown link target/.test(m3.text), 'MCP hub_card_link: refuses an unknown target');

// ── the edge is what the review reads: a task of a linked project that names the other is held ──
core.runResourceSet({ slug: 'relay-head', type: 'role', attrs: { rank: 'head', project: 'relay', status: 'live' }, by: 'owner' });
core.runResourceSet({ slug: 'ledger-head', type: 'role', attrs: { rank: 'head', project: 'ledger', status: 'live' }, by: 'owner' });
core.runResourceSet({ slug: 'docs-head', type: 'role', attrs: { rank: 'head', project: 'docs', status: 'live' }, by: 'owner' });
const t = core.runTaskAdd({ project: 'relay', by: 'relay-head', text: 'speak the ledger protocol' }).task;
ok(t.review && t.review.need.join() === 'relay,ledger', 'the edge written by the verb is the one adjacency reads');
core.runCardLink({ project: 'docs', link: ['depends_on:kit'], by: 'owner' });
const t2 = core.runTaskAdd({ project: 'docs', by: 'docs-head', text: 'rewrite how a kit user starts' }).task;
ok(t2.review && t2.review.need.join() === 'docs,kit', 'and so is an edge written on the other card, for the project that owns the card');
done();
