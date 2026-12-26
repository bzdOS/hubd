// cards.mjs — cards: what a write keeps, the template, report routing, sync metrics, a conflicted card, merge
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { ok, mktmp, run, cli, T0, core, doc, conflictsLib, cardsLib, done } from './_h.mjs';
const histText = (root, slug) => { const d = path.join(root, 'projects', 'history', slug); let t = ''; try { for (const f of fs.readdirSync(d).sort()) t += fs.readFileSync(path.join(d, f), 'utf8'); } catch {} return t; };   // a file a day (task 397)

// ── core: card-set / sync must preserve ALL owner sections, not just "## Facts" ──
// regression: the writer used to keep only "## Facts" and silently drop any other
// hand section (roadmap/gates/decisions) — card data loss on every rewrite.
const TC = mktmp();
core.setHubBase(TC); core.ensureHubDirs();            // creates projects/ + projects/history/
fs.writeFileSync(path.join(TC, 'projects', 'demo.md'),
  '---\nslug: demo\nowner_kind: mixed\n---\n# demo\n\n- slug: demo\n\n' +
  '## Digest\n\nold digest\n\n' +
  '## Facts\n\n- hand fact\n\n' +
  '## Roadmap\n\n- ship it\n\n' +
  '## Decisions\n\n- chose files-first\n');
core.runCardSet({ project: 'demo', digest: 'fresh digest v6', by: 'test' });
const cs = core.readCard('demo');
ok(/fresh digest v6/.test(cs), 'card-set: digest updated');
ok(/## Facts[\s\S]*hand fact/.test(cs), 'card-set: hand "## Facts" preserved');
ok(/## Roadmap[\s\S]*ship it/.test(cs), 'card-set: custom "## Roadmap" preserved (no data loss)');
ok(/## Decisions[\s\S]*files-first/.test(cs), 'card-set: custom "## Decisions" preserved');
ok(/owner_kind: mixed/.test(cs), 'card-set: frontmatter preserved');
ok(!/## Next step/.test(cs), 'card-set: existing card NOT re-scaffolded with the template');
ok(histText(TC, 'demo').length > 0, 'card-set: old digest archived to history');

// ── card-set patch mode: fix one line, leave the owner's framing byte-for-byte ──
core.runCardSet({ project: 'demo', by: 'test', digest: 'OWNER FRAME — lane A, gate #87 first\nstatus: article v17, 156-item instrument\nwave-2 deploy pending' });
const pr = core.runCardSet({ project: 'demo', by: 'test', replace: [{ from: 'v17, 156-item', to: 'v19 (unpublished), 183-item' }], appendLine: 'wave-2 in production since 10.08' });
ok(pr.patched && pr.patched.length === 2 && pr.digest === 'OWNER FRAME — lane A, gate #87 first\nstatus: article v19 (unpublished), 183-item instrument\nwave-2 deploy pending\nwave-2 in production since 10.08',
  `card-set patch: one substring swapped, one line appended, everything else intact (got ${JSON.stringify(pr.digest)})`);
ok(core.digestOf(core.readCard('demo')) === pr.digest && /- set: \d{4}-\d{2}-\d{2} \d{2}:\d{2} by test/.test(core.readCard('demo')), 'card-set patch: the card holds the patched digest and a fresh set-stamp');
let perr = ''; try { core.runCardSet({ project: 'demo', by: 'test', replace: [{ from: 'not in there', to: 'x' }] }); } catch (e) { perr = e.message; }
ok(/not in the digest/.test(perr) && /nothing changed/.test(perr) && core.digestOf(core.readCard('demo')) === pr.digest, 'card-set patch: a from that is absent is an error and the digest is untouched');
perr = ''; try { core.runCardSet({ project: 'demo', by: 'test', replace: [{ from: 'wave-2', to: 'x' }] }); } catch (e) { perr = e.message; }
ok(/more than once/.test(perr), 'card-set patch: an ambiguous from (two occurrences) is refused rather than guessed');
perr = ''; try { core.runCardSet({ project: 'demo', by: 'test', digest: 'whole', replace: [{ from: 'a', to: 'b' }] }); } catch (e) { perr = e.message; }
ok(/not both/.test(perr), 'card-set patch: digest and replace together are refused');
perr = ''; try { core.runCardSet({ project: 'demo', by: 'test' }); } catch (e) { perr = e.message; }
ok(/digest required/.test(perr) && /replace/.test(perr), 'card-set: no digest and no patch → the error names both ways in');
{
  // hub_report says how old the digest is, and nudges once it trails the journal it just moved.
  const r0 = core.runReport({ project: 'demo', by: 'test', text: 'NOTE: same-day report' });
  ok(r0.digestAgeDays === 0 && r0.digestStale === undefined && r0.hint === undefined, 'report: a same-day digest gets its age and no nudge');
  const cp = path.join(TC, 'projects', 'demo.md');
  const oldTs = new Date(Date.now() - 20 * 86400000).toISOString().slice(0, 16).replace('T', ' ');
  fs.writeFileSync(cp, fs.readFileSync(cp, 'utf8').replace(/- set: \d{4}-\d{2}-\d{2} \d{2}:\d{2}/, `- set: ${oldTs}`));
  const r1 = core.runReport({ project: 'demo', by: 'test', text: 'FACT: wave-2 held for a week without incident' });
  ok(r1.digestAgeDays >= 19 && r1.digestStale && r1.digestStale.daysBehind >= 19 && /replace/.test(r1.hint || '') && /20\d\d-/.test(r1.hint || ''),
    `report: a digest 20 days behind the journal it just moved gets a nudge naming the last set date and the patch route (${(r1.hint || '').slice(0, 80)})`);
  ok(core.runReport({ project: 'demo', by: 'test', text: 'NOTE: lenient', staleDays: 60 }).hint === undefined, 'report: staleDays raises the bar');
}
core.runSync({ path: TC, name: 'demo', digest: 'synced digest', agent: 'test' });
const sy = core.readCard('demo');
ok(/## Roadmap[\s\S]*ship it/.test(sy), 'sync: custom "## Roadmap" preserved');
ok(/## Decisions[\s\S]*files-first/.test(sy), 'sync: custom "## Decisions" preserved');
ok(/## Facts \(auto\)/.test(sy), 'sync: regenerates its own "## Facts (auto)"');
fs.rmSync(TC, { recursive: true, force: true });

// ── core: a NEW card is scaffolded from the card template; HUB/card-template.md overrides ──
const TN = mktmp();
core.setHubBase(TN); core.ensureHubDirs();
core.runCardSet({ project: 'fresh', digest: 'kickoff', by: 'test' });
const nc = core.readCard('fresh');
ok(/kickoff/.test(nc), 'new card: digest set');
ok(/## Next step/.test(nc), 'new card: scaffolds "## Next step"');
ok(/## Gates/.test(nc), 'new card: scaffolds "## Gates"');
ok(/## Decisions/.test(nc), 'new card: scaffolds "## Decisions"');
ok(/## Communication/.test(nc), 'new card: scaffolds "## Communication"');
fs.writeFileSync(path.join(TN, 'card-template.md'), '## Custom Section\n\noverride body\n');
core.runCardSet({ project: 'fresh2', digest: 'd2', by: 'test' });
const oc = core.readCard('fresh2');
ok(/## Custom Section[\s\S]*override body/.test(oc), 'new card: HUB/card-template.md override is used');
ok(!/## Gates/.test(oc), 'new card: override replaces the built-in template');
fs.rmSync(TN, { recursive: true, force: true });

// ── core: sync of a NEW project scaffolds the template + auto "open tasks" in Facts (auto) ──
const TG = mktmp();
core.setHubBase(TG); core.ensureHubDirs();
const proj = path.join(TG, 'proj');
fs.mkdirSync(proj, { recursive: true });
core.runSync({ path: proj, name: 'proj', digest: 'first', agent: 'test' });
const gc = core.readCard('proj');
ok(/## Next step/.test(gc) && /## Communication/.test(gc), 'sync new card: template scaffolded');
ok(/## Facts \(auto\)[\s\S]*open tasks: 0/.test(gc), 'sync: Facts (auto) carries the auto open-tasks count');
fs.rmSync(TG, { recursive: true, force: true });

// ── resources: card with structured attrs + typed edges, the graph, and task↔resource ──
const TR = mktmp();
core.setHubBase(TR); core.ensureHubDirs();
core.runResourceSet({ slug: 'vm1', type: 'host', address: '10.0.0.1', status: 'live', by: 'test' });
core.runResourceSet({ slug: 'vm1', edges: { runs_on: ['hubd'] }, by: 'test' });   // 2nd set: add edge, keep attrs
const rcard = core.readResource('vm1');
ok(/kind: resource/.test(rcard), 'resource: kind in frontmatter');
ok(/type: host/.test(rcard) && /address: 10\.0\.0\.1/.test(rcard), 'resource: structured attrs in frontmatter');
ok(/status: live/.test(rcard), 'resource: attrs survive a 2nd set (merge, no clobber)');
ok(/runs_on: \[\[hubd\]\]/.test(rcard), 'resource: typed edge written to frontmatter');
ok(core.runResourceList().count === 1, 'resource list: counts the card');
const g = core.runGraph();
ok(g.edges.some(e => e.from === 'vm1' && e.rel === 'runs_on' && e.to === 'hubd'), 'graph: vm1 —runs_on→ hubd');
ok(g.dangling.some(d => d.to === 'hubd'), 'graph: dangling [[hubd]] flagged (no card yet)');
fs.writeFileSync(path.join(TR, 'projects', 'hubd.md'), '---\nslug: hubd\nruns_on: [[vm1]]\n---\n# hubd\n\n## Digest\n\nx\n');
const g2 = core.runGraph();
ok(!g2.dangling.some(d => d.to === 'hubd'), 'graph: link resolves once the card exists');
ok(g2.edges.some(e => e.from === 'hubd' && e.rel === 'runs_on' && e.to === 'vm1'), 'graph: project→resource edge read from project frontmatter');
const tk = core.runTaskAdd({ project: 'hubd', text: 'patch the box', resources: ['vm1'], by: 'test' });
ok(Array.isArray(tk.task.resources) && tk.task.resources[0] === 'vm1', 'task: resources field stored on add');
ok(core.runTaskList({ project: 'hubd' }).tasks[0].resources[0] === 'vm1', 'task list: resources survive the event fold');
fs.rmSync(TR, { recursive: true, force: true });

// ── structured report: prefix batch → card sections + task events + note ──
const TRP = mktmp();
core.setHubBase(TRP); core.ensureHubDirs();
const seed = core.runTaskAdd({ project: 'proj', text: 'old task', by: 'test' }).task.id;
const batch = [
  'DECIDE: ship docs in release | npm README drifted',
  'DECISION: register 0.1.8 | mcpservers approved',   // synonym → decide
  'FACT: registry JWT expires in minutes',
  'GOTCHA: pkg ABI is FreeBSD-15-aarch64',            // synonym → fact
  'HYPO: acme in fundraising',
  'COMM: 0.1.8 live on mcpservers',
  'NEXT: redeploy vm1',
  'DONE: ' + seed,
  'TASK: write the changelog',
  'NOTE: distribution session',
  'an unprefixed trailing thought',                   // → note
].join('\n');
const rep = core.runReport({ project: 'proj', by: 'test', text: batch });
const rc = core.readCard('proj');
{ // a TASK: line that opens with a held task's id is a word about that task, not a new one
  const held = core.runTaskAdd({ project: 'proj', text: 'roadmap: bring the plan up to date', by: 'test' }).task.id;
  const before = core.runTaskList({ project: 'proj', status: 'all' }).tasks.length;
  const r1 = core.runReport({ project: 'proj', by: 'test', text: `TASK: ${held} roadmap updated and handed over: task/roadmap @ af494acd\nFACT: only ROADMAP.md changed` });
  const r2 = core.runReport({ project: 'proj', by: 'test', text: 'TASK: #' + held + ': second word about it\nTASK: nosuch-99 a line that names no held task opens one' });
  const after = core.runTaskList({ project: 'proj', status: 'all' }).tasks.length;
  ok(r1.tasks.length === 0 && String(r1.taskNamesExisting) === String(held) && r1.taskNamesExistingNote.includes('#' + held),
    `report: TASK: opening with a held task id opens no task and says so (${JSON.stringify(r1.taskNamesExisting)})`);
  ok(r2.tasks.length === 1 && r2.taskNamesExisting.length === 1 && after === before + 1,
    `report: "#id:" form is read too; an id the hub does not hold still opens a task (${before} -> ${after})`);
}
ok(rep.decisions === 2, `report: 2 decisions incl. DECISION synonym (got ${rep.decisions})`);
ok(/## Decisions[\s\S]*ship docs in release — npm README drifted/.test(rc), 'report: decision+why → ## Decisions');
ok(/## Decisions[\s\S]*register 0\.1\.8 — mcpservers approved/.test(rc), 'report: 2nd decision present (multiplicity)');
ok(/## Facts & hypotheses[\s\S]*fact: registry JWT expires/.test(rc), 'report: FACT → Facts & hypotheses');
ok(/## Facts & hypotheses[\s\S]*fact: pkg ABI is FreeBSD-15-aarch64/.test(rc), 'report: GOTCHA synonym → fact');
ok(/## Facts & hypotheses[\s\S]*hypothesis: acme in fundraising/.test(rc), 'report: HYPO → hypothesis');
ok(/## Communication[\s\S]*0\.1\.8 live on mcpservers/.test(rc), 'report: COMM → ## Communication');
const nextBody = rc.split('## Next step')[1].split(/\n## /)[0];
ok(/redeploy vm1/.test(nextBody) && !/<the one next action/.test(nextBody), 'report: NEXT set ## Next step (replaced placeholder)');
ok(core.runTaskList({ project: 'proj', status: 'done' }).tasks.some(t => t.id === seed), 'report: DONE closed the seeded task');
ok(core.runTaskList({ project: 'proj', status: 'open' }).tasks.some(t => /changelog/.test(t.text)), 'report: TASK opened a new task');
const jp = core.journalTail('proj', 50);
ok(jp.filter(e => e.kind === 'decision').length === 2, 'report: decisions emit kind:decision journal events');
ok(jp.some(e => e.kind === 'note' && /distribution session/.test(e.text) && /unprefixed trailing/.test(e.text)), 'report: NOTE + unprefixed → one note entry');
ok(/- redeploy vm1 — set \d{4}-\d{2}-\d{2} \d{2}:\d{2} by test/.test(nextBody), 'report: NEXT carries who set it and when');
ok(rep.nextReplaced === undefined, 'report: replacing a placeholder reports nothing replaced');

// ── NEXT: never silent, and an owner's step is not overwritten by a non-owner ──
const r2 = core.runReport({ project: 'proj', by: 'test', text: 'NEXT: second step' });
ok(r2.nextReplaced && r2.nextReplaced.text === 'redeploy vm1' && r2.nextReplaced.by === 'test' && /^\d{4}-/.test(r2.nextReplaced.at || ''),
  `report: NEXT replacing a step returns nextReplaced {text, by, at} (got ${JSON.stringify(r2.nextReplaced)})`);
let nb = core.sectionBody(core.readCard('proj'), 'Next step');
ok(/^- second step — set .* by test$/m.test(nb) && /^- prev \(\d{4}-\d{2}-\d{2} \d{2}:\d{2}, by test\): redeploy vm1$/m.test(nb),
  'report: the card keeps the new step plus ONE dated prev line');
core.runReport({ project: 'proj', by: 'test', text: 'NEXT: third step' });
nb = core.sectionBody(core.readCard('proj'), 'Next step');
ok((nb.match(/^- prev \(/gm) || []).length === 1 && /prev \(.*\): second step$/m.test(nb) && !/redeploy vm1/.test(nb),
  'report: a second replacement keeps exactly one prev line (the latest), not a history');
fs.writeFileSync(path.join(TRP, 'owner-roles.json'), JSON.stringify(['owner-t']));
core.runReport({ project: 'proj', by: 'owner-t', text: 'NEXT: test the live build by hand first' });
let refused = null;
try { core.runReport({ project: 'proj', by: 'test', text: 'NEXT: publish v19' }); } catch (e) { refused = e.message; }
ok(refused && /owner role "owner-t"/.test(refused) && /test the live build by hand first/.test(refused),
  `report: non-owner NEXT over an owner step is refused and the error quotes the step (got ${refused})`);
nb = core.sectionBody(core.readCard('proj'), 'Next step');
ok(/^- test the live build by hand first — set .* by owner-t$/m.test(nb) && !/publish v19/.test(nb), 'report: refused NEXT left the card untouched');
const r3 = core.runReport({ project: 'proj', by: 'test', text: 'DECIDE: publish now | owner agreed in chat\nNEXT: publish v19', force: true });
nb = core.sectionBody(core.readCard('proj'), 'Next step');
ok(r3.next && r3.nextReplaced && r3.nextReplaced.by === 'owner-t' && /^- publish v19 — set .* by test$/m.test(nb) && /prev \(.*, by owner-t\): test the live build by hand first$/m.test(nb),
  'report: force replaces the owner step, keeps it as prev, and reports it');
const r4 = core.runReport({ project: 'proj', by: 'owner-t', text: 'NEXT: owner changes own mind' });
ok(r4.next && r4.nextReplaced && r4.nextReplaced.text === 'publish v19', 'report: an owner replaces any step without force');

// ── a worker's NEXT: does not replace its head's step: it becomes a proposal, the report goes through ──
const roleCard = (name, rank) => fs.writeFileSync(path.join(TRP, 'resources', name + '.md'),
  `---\nkind: resource\ntype: role\nrank: ${rank}\nproject: proj\n---\n# ${name}\n`);
roleCard('proj-head', 'head'); roleCard('proj-w1', 'worker');
core.runReport({ project: 'proj', by: 'proj-head', text: 'NEXT: accept the W1 branch after the gate', force: true });
const w1 = core.runReport({ project: 'proj', by: 'proj-w1', text: 'FACT: gate green on abc123\nNEXT: wait for head review', force: true });
nb = core.sectionBody(core.readCard('proj'), 'Next step');
const fb = core.sectionBody(core.readCard('proj'), 'Facts / hypotheses') || core.readCard('proj');
ok(!w1.next && !w1.nextReplaced && w1.nextKept && w1.nextKept.by === 'proj-head'
   && /^- accept the W1 branch after the gate — set .* by proj-head$/m.test(nb) && !/wait for head review/.test(nb)
   && /proposed next \(proj-w1, not applied — the step is proj-head's\): wait for head review/.test(fb) && /gate green on abc123/.test(fb),
  `report: a worker's NEXT over a head's step keeps the step, files the proposal and the facts (got ${JSON.stringify({ n: w1.next, k: w1.nextKept })})`);
const w2 = core.runReport({ project: 'proj', by: 'proj-head', text: 'NEXT: merge W1' });
ok(w2.next && w2.nextReplaced && w2.nextReplaced.by === 'proj-head', 'report: the head replaces its own step as before');
// ── a worker's DECIDE: under a live head is a proposal, not a decision (20.12: workers' decisions rotated the head's out) ──
const jBefore = core.journalTail('proj', 500).length;
const wd = core.runReport({ project: 'proj', by: 'proj-w1', text: 'DECIDE: switch the stand to port 9 | it was free\nFACT: port 9 answers' });
const cardW = core.readCard('proj');
const decW = core.sectionBody(cardW, 'Decisions') || '';
const jW = core.journalTail('proj', 500).slice(jBefore);
ok(wd.decisions === 0 && wd.decisionsProposed === 1 && wd.decisionsAreHeads.includes('proj-head')
   && !/switch the stand to port 9/.test(decW)
   && /proposed decision \(proj-w1, not taken — the decision is proj-head's\): switch the stand to port 9 — it was free/.test(cardW)
   && /port 9 answers/.test(cardW) && !jW.some(e => e.kind === 'decision'),
  `report: a worker's DECIDE under a live head lands as a proposal in facts, not in decisions or the journal (got ${JSON.stringify({ d: wd.decisions, p: wd.decisionsProposed, j: jW.map(e => e.kind) })})`);
const hd = core.runReport({ project: 'proj', by: 'proj-head', text: 'DECIDE: switch the stand to port 9 | proposal checked' });
ok(hd.decisions === 1 && /switch the stand to port 9 — proposal checked/.test(core.sectionBody(core.readCard('proj'), 'Decisions') || ''),
  'report: the head takes the proposal as its decision');

// ── HANDOFF: the author's own section, replaced whole, journaled as its own kind ──
const hoBefore = core.journalTail('proj', 500).length;
const h1 = core.runReport({ project: 'proj', by: 'role-a', text: 'HANDOFF: built the parser, tests green\nHANDOFF: next: push branch parse-v2' });
let hb = core.sectionBody(core.readCard('proj'), 'Handoff role-a');
ok(h1.handoff === 'Handoff role-a' && h1.handoffReplaced === undefined && h1.note === false,
  `report: HANDOFF: writes the author's own section and files no note (got ${JSON.stringify({ h: h1.handoff, r: h1.handoffReplaced, n: h1.note })})`);
ok(/^- \d{4}-\d{2}-\d{2} \d{2}:\d{2}: built the parser, tests green\n  next: push branch parse-v2$/.test(hb),
  `report: a handoff is one dated entry, the lines after the first its continuation (got ${JSON.stringify(hb)})`);
let hj = core.journalTail('proj', 500).slice(hoBefore);
ok(hj.length === 1 && hj[0].kind === 'handoff' && hj[0].agent === 'role-a' && hj[0].text === 'built the parser, tests green · next: push branch parse-v2'
  && hj[0].card && hj[0].card.sections.includes('Handoff role-a'),
  `report: HANDOFF: files one handoff entry, whole, carrying the card write's trace (got ${JSON.stringify(hj)})`);
const h2 = core.runReport({ project: 'proj', by: 'role-a', text: 'HANDOFF: pushed parse-v2, waiting for review' });
hb = core.sectionBody(core.readCard('proj'), 'Handoff role-a');
ok(/pushed parse-v2/.test(hb) && !/built the parser/.test(hb) && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(h2.handoffReplaced || ''),
  `report: a second HANDOFF: replaces the first and says when that one was written (got ${JSON.stringify(h2.handoffReplaced)})`);
core.runReport({ project: 'proj', by: 'role-b', text: 'FACT: the lexer is stable\nHANDOFF: lexer done' });
ok(/pushed parse-v2/.test(core.sectionBody(core.readCard('proj'), 'Handoff role-a')) && /lexer done/.test(core.sectionBody(core.readCard('proj'), 'Handoff role-b')),
  'report: each agent has its own handoff section; one does not overwrite another');
let hErr = null;
try { core.runReport({ project: 'proj', by: 'role-a', text: 'HANDOFF: secret', private: true }); } catch (e) { hErr = e.message; }
ok(hErr && /private/.test(hErr) && /HANDOFF/.test(hErr), `report: a private HANDOFF: is refused, since cards are synced (got ${hErr})`);
fs.writeFileSync(path.join(TRP, 'limits.json'), JSON.stringify({ card: { sectionBytes: 120 } }));
hErr = null;
try { core.runReport({ project: 'proj', by: 'role-a', text: 'DECIDE: something | because\nHANDOFF: ' + 'y'.repeat(200) }); } catch (e) { hErr = e.message; }
fs.rmSync(path.join(TRP, 'limits.json'));
ok(hErr && /section limit of 120/.test(hErr) && /pushed parse-v2/.test(core.sectionBody(core.readCard('proj'), 'Handoff role-a'))
  && !core.journalTail('proj', 500).some(e => /something/.test(e.text || '')),
  `report: a handoff over the section cap is refused before anything is written (got ${hErr})`);
const hs = core.runSectionAdd({ project: 'proj', section: 'Handoff role-c', mode: 'set', by: 'role-c', text: 'z'.repeat(150) });
hj = core.journalTail('proj', 500);
ok(hs.created && hj[hj.length - 1].kind === 'handoff' && hj[hj.length - 1].text === 'z'.repeat(150),
  'section add: a line set into "Handoff <agent>" is journaled as a handoff, whole');
core.runSectionAdd({ project: 'proj', section: 'Handoff role-d', by: 'role-a', text: 'for role-d' });
hj = core.journalTail('proj', 500);
ok(hj[hj.length - 1].kind === 'handoff' && hj[hj.length - 1].text === 'Handoff role-d: for role-d', 'section add: a handoff written for another agent names whose it is');
const hList = core.cardHandoffs(core.readCard('proj'));
ok(hList.length === 4 && hList.every(h => /^\d{4}-/.test(h.at) && h.ageHours >= 0 && h.ageHours < 1)
  && hList.find(h => h.agent === 'role-a').text === 'pushed parse-v2, waiting for review',
  `cardHandoffs: every section read back with its date and age, the stamp taken off the text (got ${JSON.stringify(hList)})`);
const legacy = core.handoffOf('Handoff old', '- 2026-09-18 14:18: newer\n- 2026-09-14 21:47: older', Date.parse('2026-09-18T16:18:00Z'));
ok(legacy.at === '2026-09-18 14:18' && legacy.ageHours === 2 && /older/.test(legacy.text),
  `handoffOf: an appended section dates from its newest entry and keeps its text whole (got ${JSON.stringify(legacy)})`);
ok(core.handoffOf('Handoff x', '<placeholder>') === null && core.handoffOf('Decisions', '- 2026-01-01 00:00: a') === null,
  'handoffOf: a placeholder or another section is no handoff');
fs.rmSync(TRP, { recursive: true, force: true });

// ── sections.json: ONE i18n source drives BOTH the scaffold AND report routing (0.2.0) ──
const TRO = mktmp();
core.setHubBase(TRO); core.ensureHubDirs();
fs.writeFileSync(path.join(TRO, 'sections.json'), JSON.stringify({ decisions: 'Verdicts', next: { heading: 'Up next', hint: 'do this' } }));
core.runCardSet({ project: 'p2', digest: 'kick', by: 'test' });            // new card → scaffolded from sections.json
const p2 = core.readCard('p2');
ok(/## Verdicts/.test(p2) && !/## Decisions/.test(p2), 'sections.json: scaffold uses the overridden heading');
ok(/## Up next[\s\S]*do this/.test(p2), 'sections.json: {heading,hint} override applies to the scaffold');
core.runReport({ project: 'p2', by: 'test', text: 'DECIDE: do X | because Y' });
ok(/## Verdicts[\s\S]*do X — because Y/.test(core.readCard('p2')), 'sections.json: report routes into the SAME heading as scaffold (no drift)');
ok(core.sectionsConfig().find(s => s.key === 'decisions').heading === 'Verdicts', 'sectionsConfig: merge-by-key override');
fs.rmSync(TRO, { recursive: true, force: true });

// ── report-sections.json still honoured as a deprecated alias ──
const TRA = mktmp();
core.setHubBase(TRA); core.ensureHubDirs();
fs.writeFileSync(path.join(TRA, 'report-sections.json'), JSON.stringify({ communication: 'Outbound' }));
core.runReport({ project: 'p3', by: 'test', text: 'COMM: shipped X' });
ok(/## Outbound[\s\S]*shipped X/.test(core.readCard('p3')), 'report-sections.json: deprecated alias still routes');
fs.rmSync(TRA, { recursive: true, force: true });

// ── git diff metrics: "nothing new" must not be reported as movement ──────────
// Bug: an empty `hashAt..HEAD` range fell into the same fallback as "no prior
// sync", which substituted the last 10 commits — so a sync with zero new commits
// reported "since last sync: 10 commit(s)". sinceLastSync now separates
// "answered, and the answer is 0" from "no baseline to answer against".
const GD = mktmp();
core.setHubBase(mktmp()); core.ensureHubDirs();   // runSync below writes a card; give it a live hub base
// Commit dates are pinned and a minute apart: the baseline is a 1-second-resolution
// timestamp, so same-second commits would be indistinguishable from the baseline.
const gitc = (args, date) => execSync(`git -c user.email=t@t -c user.name=t -c commit.gpgsign=false ${args}`,
  { cwd: GD, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } });
gitc('init -q');
fs.writeFileSync(path.join(GD, 'a.txt'), 'one\n');
gitc('add -A'); gitc('commit -qm first', '2026-01-01T10:00:00+0000');
const firstTs = gitc('log -1 --format=%ci').trim();
fs.writeFileSync(path.join(GD, 'a.txt'), 'one\ntwo\nthree\n');
fs.writeFileSync(path.join(GD, 'b.txt'), 'new file\n');
gitc('add -A'); gitc('commit -qm second', '2026-01-01T10:01:00+0000');
const headTs = gitc('log -1 --format=%ci').trim();

const dNone = core.gitDiffSummary(GD, headTs);
ok(dNone.sinceLastSync === true, 'gitDiffSummary: HEAD as baseline is a real baseline');
ok(dNone.newCommits === 0, `gitDiffSummary: nothing new → 0 commits, not the last-10 fallback (got ${dNone.newCommits})`);
ok(dNone.commitLog.length === 0, `gitDiffSummary: nothing new → empty commitLog (got ${dNone.commitLog.length})`);

const dSome = core.gitDiffSummary(GD, firstTs);
ok(dSome.sinceLastSync === true && dSome.newCommits === 1, `gitDiffSummary: one commit since baseline (got ${dSome.newCommits})`);
ok(dSome.insertions === 3 && dSome.deletions === 0 && dSome.filesChanged === 2,
  `gitDiffSummary: shortstat parsed (+${dSome.insertions}/-${dSome.deletions}, ${dSome.filesChanged} files)`);

const dNoBase = core.gitDiffSummary(GD, null);
ok(dNoBase.sinceLastSync === false && dNoBase.newCommits === 0,
  'gitDiffSummary: no baseline → sinceLastSync false and 0 new commits');
ok(dNoBase.commitLog.length === 2, `gitDiffSummary: no baseline → recent commits as context (got ${dNoBase.commitLog.length})`);

// The baseline comes out of a user-editable card and is interpolated into a
// shell command: anything not shaped like git's %ci is refused, not run.
const pwned = path.join(GD, 'PWNED');
const dEvil = core.gitDiffSummary(GD, `x"; touch ${pwned}; #`);
ok(dEvil.sinceLastSync === false, 'gitDiffSummary: malformed baseline is refused, not trusted');
ok(!fs.existsSync(pwned), 'gitDiffSummary: malformed baseline does not reach the shell');
ok(core.gitDiffSummary(mktmp(), null) === null, 'gitDiffSummary: non-git dir → null');

// runSync must not claim movement on a re-sync with no new commits.
const syncCard = core.runSync({ path: GD, name: 'difftest', agent: 't', digest: 'first pass' });
ok(syncCard.newCommits === 0, 'runSync: first sync of an unseen project claims no new commits');
const resync = core.runSync({ path: GD, name: 'difftest', agent: 't', digest: 'second pass' });
ok(resync.newCommits === 0, `runSync: re-sync with no new commits reports 0 (got ${resync.newCommits})`);
ok(!/- since last sync:/.test(fs.readFileSync(syncCard.card, 'utf8')),
  'runSync: card omits the "since last sync" line when nothing moved');

// Bug: runSync read the baseline back with /- last commit: /, but it writes that
// value as "· last commit: " on the branch line — so the baseline never parsed and
// the diff was always the no-baseline fallback. Real movement must be detected.
fs.writeFileSync(path.join(GD, 'a.txt'), 'one\ntwo\nthree\nfour\n');
gitc('add -A'); gitc('commit -qm third', '2026-01-01T10:05:00+0000');
const moved = core.runSync({ path: GD, name: 'difftest', agent: 't', digest: 'third pass' });
ok(moved.newCommits === 1, `runSync: detects the commit made since the previous sync (got ${moved.newCommits})`);
const movedCard = fs.readFileSync(moved.card, 'utf8');
ok(/- since last sync: 1 commit\(s\), 1 file\(s\), \+1\/-0 lines/.test(movedCard),
  'runSync: card reports the real diff since last sync');

// A repository without a commit yet: rev-parse and log answered nothing, and the card read
// "- branch:  · … · last commit: " over an empty code block.
{
  const UB = mktmp();
  const gu = (args) => execSync(`git -c user.email=t@t -c user.name=t -c commit.gpgsign=false ${args}`, { cwd: UB, stdio: 'ignore' });
  gu('init -q'); gu('symbolic-ref HEAD refs/heads/trunk');
  fs.writeFileSync(path.join(UB, 'a.txt'), 'one\n');
  const facts = (r) => fs.readFileSync(r.card, 'utf8').split('## Facts (auto)')[1];
  const unborn = facts(core.runSync({ path: UB, name: 'unborn', agent: 't', digest: 'before the first commit' }));
  ok(/^- branch: trunk · uncommitted: 1 · no commits yet$/m.test(unborn) && !/```|last commit/.test(unborn),
    `runSync: a repository with no commit names its branch and says so, no empty block (got ${JSON.stringify(unborn)})`);
  const w = core.runWhereAmI({ cwd: UB });
  ok(w.git && w.git.branch === 'trunk' && w.git.commits.length === 0, `whereami: the branch of a repository with no commit is named (got ${JSON.stringify(w.git && w.git.branch)})`);
  gu('add -A'); gu('commit -qm first');
  const born = facts(core.runSync({ path: UB, name: 'unborn', agent: 't' }));
  ok(/^- branch: trunk · uncommitted: 0 · last commit: \d{4}-\d\d-\d\d \d\d:\d\d:\d\d [+-]\d{4}$/m.test(born) && /```\n[0-9a-f]+ first\n```/.test(born),
    'runSync: after the first commit the line and the log are back');
  fs.rmSync(UB, { recursive: true, force: true });
}

// projectMetrics reads the version out of package.json.
fs.writeFileSync(path.join(GD, 'package.json'), JSON.stringify({ name: 'difftest', version: '9.9.9' }));
const pm = core.projectMetrics(GD);
ok(pm && pm.version === '9.9.9', `projectMetrics: version from package.json (got ${pm && pm.version})`);
ok(core.projectMetrics(mktmp()) === null, 'projectMetrics: nothing detectable → null');
fs.rmSync(GD, { recursive: true, force: true });

// ── the digest ends at the next heading, not at a literal "## Facts" ──
// A localised hub (sections.json) or any card whose next section simply is not "Facts"
// used to report its whole body as the digest — in hub_status, in hub_context, and as the
// baseline runSync compares against (so every sync "changed" the digest and archived the
// entire card into history).
const DG = mktmp();
core.setHubBase(DG); core.ensureHubDirs();
fs.writeFileSync(path.join(DG, 'projects', 'loc.md'),
  '# loc\n\n- slug: loc\n- set: 2026-07-01 10:00 by dev-t\n\n## Digest\n\nthe one-line digest\n\n## Next step\n\n- do the thing\n\n## Gates\n\n- kill if X\n');
ok(core.digestOf(fs.readFileSync(path.join(DG, 'projects', 'loc.md'), 'utf8')) === 'the one-line digest',
  'digest: cut at the next ## heading, not at the word Facts');
const dgStatus = core.runStatus().projects.find(p => p.project === 'loc');
ok(dgStatus && dgStatus.digest === 'the one-line digest',
  `status: reports the digest, not the whole card (got ${JSON.stringify((dgStatus || {}).digest || '').slice(0, 60)})`);
ok(core.digestOf('# x\n\nno digest section here\n') === null, 'digest: a card without ## Digest yields null');

// ── a card that trails its own journal is flagged, a quiet project is not ──
const ymd = (d) => new Date(Date.now() - d * 86400000).toISOString().slice(0, 16).replace('T', ' ');
fs.writeFileSync(path.join(DG, 'projects', 'busy.md'), `# busy\n\n- slug: busy\n- set: ${ymd(40)} by dev-t\n\n## Digest\n\nold news\n`);
fs.writeFileSync(path.join(DG, 'projects', 'quiet.md'), `# quiet\n\n- slug: quiet\n- set: ${ymd(40)} by dev-t\n\n## Digest\n\nstill true\n`);
fs.writeFileSync(path.join(DG, 'journal.t.jsonl'),
  JSON.stringify({ ts: ymd(1), project: 'busy', agent: 'dev-t', kind: 'note', text: 'work kept happening' }) + '\n' +
  JSON.stringify({ ts: ymd(41), project: 'quiet', agent: 'dev-t', kind: 'note', text: 'last thing that ever happened' }) + '\n');
const lagged = core.runStatus().projects.find(p => p.project === 'busy');
const calm = core.runStatus().projects.find(p => p.project === 'quiet');
ok(lagged && lagged.digestStale && lagged.digestStale.daysBehind >= 38,
  `staleness: a card 39d behind its own journal is flagged (got ${JSON.stringify((lagged || {}).digestStale)})`);
ok(calm && !calm.digestStale, 'staleness: a dormant project whose journal stopped first is NOT flagged');
ok(core.runBrief().staleDigests.some(s => s.project === 'busy'), 'staleness: brief lists it under staleDigests');

// ── writing one section of a card, without touching the rest ──
const SEC = mktmp();
core.setHubBase(SEC); core.ensureHubDirs();
core.runCardSet({ project: 'demo', digest: 'the digest', by: 'dev-t' });
const secGates = core.runSectionAdd({ project: 'demo', section: 'gates', text: 'kill if no paying user by 2026-09-01', provenance: 'owner call', by: 'dev-t' });
core.runSectionAdd({ project: 'demo', section: 'metrics', text: '42 signups', by: 'dev-t' });
core.runSectionAdd({ project: 'demo', section: 'metrics', text: '58 signups', by: 'dev-t' });
const secCard = fs.readFileSync(path.join(SEC, 'projects', 'demo.md'), 'utf8');
ok(secGates.created === false, 'section add: a scaffolded section is written, not created anew');
ok(/## Gates\n\n- \d{4}-\d{2}-\d{2} \d{2}:\d{2}: kill if no paying user by 2026-09-01 · src: owner call/.test(secCard),
  'section add: the line is dated and carries its provenance');
ok((secCard.match(/signups/g) || []).length === 2, 'section add: append accumulates instead of replacing');
ok(/## Digest\n\nthe digest/.test(secCard) && /## Market/.test(secCard),
  'section add: the digest and every other section survive verbatim');
const secHand = core.runSectionAdd({ project: 'demo', section: 'Runbook', text: 'restart with make deploy', by: 'dev-t' });
ok(secHand.created === true && /## Runbook\n\n- /.test(fs.readFileSync(path.join(SEC, 'projects', 'demo.md'), 'utf8')),
  'section add: an unknown heading is created and REPORTED as created (a typo must not pass silently)');
core.runSectionAdd({ project: 'demo', section: 'next', text: 'ship 0.7', mode: 'set', by: 'dev-t' });
core.runSectionAdd({ project: 'demo', section: 'next', text: 'ship 0.7.1', mode: 'set', by: 'dev-t' });
const secNext = fs.readFileSync(path.join(SEC, 'projects', 'demo.md'), 'utf8');
ok((secNext.match(/ship 0\.7/g) || []).length === 1 && /ship 0\.7\.1/.test(secNext),
  'section add: mode=set replaces the section body (right for "the one next action")');
let secErr = ''; try { core.runSectionAdd({ project: 'demo', text: 'x', by: 'dev-t' }); } catch (e) { secErr = e.message; }
ok(/section required/.test(secErr) && /gates/.test(secErr), 'section add: a missing section names the vocabulary');

// ── a card is the one shared file that CAN conflict ──────────────────────────
/* Every other shared file in a hub is per-node and append-only. A project card is one mutable file
 * any node rewrites, so two nodes appending to the same section is a same-hunk change — three
 * conflicts in one hour on one card. And markers left in a card are not a broken file to a reader:
 * readCard returns them, hub_context hands them to an agent, and the agent reads two contradictory
 * versions of the project as though both were true. */
const CC = mktmp();
core.setHubBase(CC); core.ensureHubDirs();
const ccCard = path.join(CC, 'projects', 'demo.md');
fs.mkdirSync(path.dirname(ccCard), { recursive: true });
const ccText = ['# demo', '', '## Digest', '<<<<<<< HEAD', 'our digest', '=======', 'their digest',
  '>>>>>>> abc', '', '## Facts', '- fact: already here', '<<<<<<< HEAD', '- fact: ours',
  '- fact: both wrote this', '=======', '- fact: both wrote this', '- fact: theirs', '>>>>>>> abc', ''].join('\n');
fs.writeFileSync(ccCard, ccText);
ok(conflictsLib.conflictedFiles().length === 1 && conflictsLib.conflictedFiles()[0].file === ccCard && conflictsLib.conflictedFiles()[0].kind === 'card',
  'conflictedFiles: a card holding markers is found, and named as a card');
/* Queues were missing from this for three releases, and they are the worse case: a card is READ,
 * a queue is DELIVERED. 83 marker lines were found committed across eight queue files on one
 * mesh, 57 in a single file, every one handed to a worker as the text of a message. */
fs.mkdirSync(path.join(CC, 'queues'), { recursive: true });
fs.writeFileSync(path.join(CC, 'queues', 'queueLib.n1.queue.md'),
  '\n## 2026-09-01 10:00 · from alice\nx\n<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> abc\n');
const ccAll = conflictsLib.conflictedFiles({ queueRoot: CC });
ok(ccAll.length === 2 && ccAll.some(c => c.kind === 'queue'),
  `conflictedFiles: a queue holding markers is found too (got ${JSON.stringify(ccAll.map(c => c.kind))})`);
ok(conflictsLib.conflictedFiles().filter(c => c.kind === 'queue').length === 0,
  'conflictedFiles: and queues are only scanned when a queue root is given — the team root can differ from the hub base');
const ccRes = conflictsLib.resolveCardConflicts(ccText);
ok(ccRes.resolved === 1 && ccRes.unresolved.length === 1 && ccRes.unresolved[0].section === 'Digest',
  `resolveCardConflicts: unions the list hunk, refuses the prose one (got ${ccRes.resolved}/${JSON.stringify(ccRes.unresolved)})`);
const ccLines = ccRes.text.split('\n');
ok(ccLines.filter(l => l === '- fact: both wrote this').length === 1,
  'resolveCardConflicts: a bullet both sides wrote appears once');
ok(ccLines.includes('- fact: ours') && ccLines.includes('- fact: theirs'),
  'resolveCardConflicts: and neither side loses its own bullet');
ok(ccRes.text.includes('<<<<<<< HEAD') && ccRes.text.includes('our digest') && ccRes.text.includes('their digest'),
  'resolveCardConflicts: the prose hunk is left byte-for-byte, both sides intact');
/* A half-written hunk is left alone: guessing at the shape of one is how a resolver corrupts a
 * file that a human could still have read. */
const ccTorn = conflictsLib.resolveCardConflicts('## Facts\n<<<<<<< HEAD\n- fact: a\n');
ok(ccTorn.resolved === 0 && ccTorn.text === '## Facts\n<<<<<<< HEAD\n- fact: a\n',
  'resolveCardConflicts: a hunk with no separator or terminator is not touched');
const ccDoc = run('doctor', { HUBD_DIR: CC, HUBD_TEAM_DIR: CC });
ok(/markers: +\d+ file\(s\) still hold git conflict markers/.test(ccDoc.out) && /card\(s\) - fix with: hub card resolve/.test(ccDoc.out),
  'doctor: names files that still hold markers, and the command that fixes each KIND');
ok(/queue\(s\) - fix with: hub queue resolve/.test(ccDoc.out),
  'doctor: a conflicted queue is sent to the queue resolver, not the card one');
ok(/a queue DELIVERS them/.test(ccDoc.out),
  'doctor: and says why a queue is the worse case of the two');
const ccCli = run('card resolve', { HUBD_DIR: CC, HUBD_TEAM_DIR: CC });
ok(ccCli.code === 1 && /1 list hunk\(s\) unioned, 1 left for you/.test(ccCli.out),
  `card resolve: exits non-zero while anything is left, so a script cannot mistake it for done (code ${ccCli.code})`);
ok(/still conflicted in "Digest"/.test(ccCli.out),
  'card resolve: and says which section a human still has to read');

// ── one card, two sections that mean the same thing ──
const MS2 = mktmp();
core.setHubBase(MS2); core.ensureHubDirs();
{
  // A hub localised AFTER its cards were written: "Up next" / "Known things" configured, while the
  // card still carries the English defaults. The writers used to start a second section beside them.
  fs.writeFileSync(path.join(MS2, 'sections.json'), JSON.stringify({ next: 'Up next', facts: 'Known things' }));
  fs.writeFileSync(path.join(MS2, 'projects', 'loc.md'),
    '# loc\n\n- slug: loc\n- set: 2026-09-01 10:00 by dev-t\n\n## Digest\n\nd\n\n## Facts & hypotheses\n\n- fact: old one\n\n## decisions\n\n- 2026-09-01 10:00: lower-case heading\n');
  core.runReport({ project: 'loc', by: 'dev-t', text: 'FACT: new one\nDECIDE: goes to the lower-case section' });
  let card = core.readCard('loc');
  ok(!/## Known things/.test(card) && /- fact: old one\n- fact: new one/.test(card),
    'sections: a FACT lands in the English section the card already has, not in a new localised one');
  ok((card.match(/^## decisions$/gim) || []).length === 1 && /goes to the lower-case section/.test(core.sectionBody(card, 'decisions')),
    'sections: heading match is case-insensitive — no second "Decisions" beside "decisions"');
  const sa = core.runSectionAdd({ project: 'loc', section: 'Known things', text: 'via the configured name', by: 'dev-t' });
  ok(sa.section === 'Facts & hypotheses' && sa.created === false, `section add: a configured heading resolves to the section the card has (got ${sa.section})`);

  // Detection and merge.
  fs.writeFileSync(path.join(MS2, 'projects', 'dup.md'),
    '# dup\n\n- slug: dup\n\n## Digest\n\nd\n\n## Up next\n\n- live step — set 2026-09-20 10:00 by dev-t\n\n## Handoff linux\n\n- first\n\n' +
    '## Next step\n\n- stale english step\n\n## Handoff linux\n\n- second\n\n## Handoff linux\n\n- third\n');
  const iss = cardsLib.cardSectionIssues(core.readCard('dup'));
  ok(iss.some(i => i.key === 'next' && i.kind === 'locales') && iss.some(i => i.heading === 'Handoff linux' && i.count === 3),
    `sections: detection names one key under two headings and a heading repeated three times (${JSON.stringify(iss)})`);
  const dry = cardsLib.runCardsMergeSections({});
  ok(dry.apply === false && dry.cards.some(c => c.slug === 'dup') && !dry.cards.some(c => c.merged) && /stale english step/.test(core.readCard('dup')),
    'merge: dry run lists and writes nothing');
  let thrown = null; try { cardsLib.runCardsMergeSections({ apply: true }); } catch (e) { thrown = e.message; }
  ok(/by required/.test(thrown || ''), 'merge: --apply needs an author');
  cardsLib.runCardsMergeSections({ apply: true, by: 'dev-t' });
  card = core.readCard('dup');
  ok((card.match(/^## Handoff linux$/gm) || []).length === 1 && /- first\n- second\n- third/.test(card),
    'merge: a repeated heading is folded into the first, entries in file order');
  ok((card.match(/^## (Up next|Next step)$/gm) || []).length === 1 && /live step/.test(card) && !/stale english step/.test(card),
    'merge: two next-step sections leave the LIVE one, not two current steps');
  ok(/stale english step/.test(histText(MS2, 'dup')), 'merge: the superseded step is in history, not dropped');
  ok(cardsLib.cardSectionIssues(card).length === 0, 'merge: nothing doubled is left');
  // Declared aliases are the only way a look-alike heading joins a key.
  fs.writeFileSync(path.join(MS2, 'projects', 'hand.md'), '# hand\n\n## Digest\n\nd\n\n## Facts\n\n- curated\n\n## Known things\n\n- fact: x\n');
  ok(cardsLib.cardSectionIssues(core.readCard('hand')).length === 0, 'sections: an undeclared look-alike ("Facts") is a separate hand section');
  fs.writeFileSync(path.join(MS2, 'sections.json'), JSON.stringify({ next: 'Up next', facts: { heading: 'Known things', aliases: ['Facts'] } }));
  ok(cardsLib.cardSectionIssues(core.readCard('hand')).some(i => i.key === 'facts'), 'sections: once declared as an alias it is reported as the same section');
  const doc = run('doctor', { HUBD_DIR: MS2, HUBD_TEAM_DIR: MS2 });
  ok(/card\(s\) hold a section twice/.test(doc.out) && /hand: ## Facts \+ ## Known things/.test(doc.out), 'doctor: names the cards that hold a section twice');
  const cliM = run('cards merge-sections', { HUBD_DIR: MS2, HUBD_TEAM_DIR: MS2 });
  ok(cliM.code === 0 && /hand: facts: ## Facts \+ ## Known things/.test(cliM.out) && /dry run/.test(cliM.out), 'merge CLI: dry run prints the plan');
}
core.setHubBase(T0); core.ensureHubDirs();

// ── cards merge: the dry run says whether the alias exists, not always yes ──
const MG = mktmp();
core.setHubBase(MG); core.ensureHubDirs();
{
  core.runCardSet({ project: 'mg-a', digest: 'dup', by: 'dev-t' });
  core.runCardSet({ project: 'mg-b', digest: 'canon', by: 'dev-t' });
  ok(cardsLib.runCardsMerge({ from: 'mg-a', into: 'mg-b' }).aliasExisted === false, 'cards merge: a dry run without an alias says so');
  fs.writeFileSync(path.join(MG, 'project-aliases.json'), JSON.stringify({ 'mg-a': 'mg-b' }));
  ok(cardsLib.runCardsMerge({ from: 'mg-a', into: 'mg-b' }).aliasExisted === true, 'cards merge: and with one, says that');
}
core.setHubBase(T0); core.ensureHubDirs();

// ── the card cap from the CLI: the flags reach the refusals the engine tests above hold ──
{
  const CP = mktmp(), env = { HUBD_DIR: CP, HUBD_TEAM_DIR: CP };
  cli(['card', 'capproj', '-m', 'a real snapshot', '--by', 'smoke'], { env });
  const al = cli(['card', 'capproj', '--append-line', '- 2026-09-23: shipped it', '--by', 'smoke'], { env });
  ok(al.code !== 0 && /hub_report/.test(al.out), 'card: --append-line with a dated line is refused and names hub_report');
  const cc = cli(['cards', 'compact'], { env, cwd: CP });
  ok(cc.code === 0 && /Would compact|already inside the limit/.test(cc.out), 'cards compact: a dry run reports without writing');
}

// ── every card write leaves its trace in the project's journal: who, which sections, the card's size ──
// A head saw its card as it was before its own patches and could tell a lost write from a stale
// read only by git log on the card file; a report of FACT:/NEXT: lines left no entry at all.
{
  const TR = mktmp(), env = { HUBD_DIR: TR, HUBD_TEAM_DIR: TR };
  core.setHubBase(TR); core.ensureHubDirs();
  const size = (p) => fs.statSync(path.join(TR, 'projects', p + '.md')).size;
  const all = (p) => core.journalTail(p, 100);
  const last = (p) => all(p).at(-1);
  // task 387: a card's own writes go to the card log, not the journal
  const lastC = (p) => core.cardLogEntries(p).at(-1);
  core.runCardSet({ project: 'tr', digest: 'first state', by: 'alice' });
  ok(!all('tr').length, 'card set: writes nothing to the journal');
  let e = lastC('tr');
  ok(e.agent === 'alice' && e.card && e.card.sections.join() === 'Digest' && e.card.op === 'set' && e.card.created === true &&
    e.card.bytes === size('tr') && e.card.delta === size('tr'), `card set: the entry names Digest, the card's size, and a new card (${JSON.stringify(e.card)})`);
  const s0 = size('tr');
  core.runCardSet({ project: 'tr', replace: [{ from: 'first', to: 'second, longer' }], by: 'alice' });
  e = lastC('tr');
  ok(e.card.op === 'patch' && !e.card.created && e.card.bytes === size('tr') && e.card.delta === size('tr') - s0,
    `card patch: the size after the write and the change against the size before (${JSON.stringify(e.card)})`);

  let n = all('tr').length;
  core.runReport({ project: 'tr', text: 'FACT: the build is green\nFACT: tests pass\nNEXT: ship it', by: 'bob' });
  let added = all('tr').slice(n);
  const rc = lastC('tr');
  ok(added.length === 0 && rc.kind === 'card' && rc.agent === 'bob' && /^card reported: FACT ×2 · NEXT — the build is green$/.test(rc.text) &&
    rc.card.op === 'report' && rc.card.sections.join() === 'Facts & hypotheses,Next step' && rc.card.bytes === size('tr'),
    `report: FACT:/NEXT: lines alone leave one card-log entry with both sections, and nothing in the journal (${rc.kind + ': ' + rc.text})`);
  n = all('tr').length;
  core.runReport({ project: 'tr', text: 'DECIDE: use files | simple\nFACT: one more\nan aside', by: 'bob' });
  added = all('tr').slice(n);
  ok(added.length === 2 && added[0].kind === 'decision' && added[0].card && added[0].card.sections.join() === 'Decisions,Facts & hypotheses' &&
    added[0].card.bytes === size('tr') && added[1].kind === 'note' && !added[1].card,
    `report: with a decision the trace rides on it and adds no line (${added.map(x => x.kind + (x.card ? '+card' : '')).join(', ')})`);
  n = all('tr').length;
  core.runReport({ project: 'tr', text: 'COMM: told the team\nan aside', by: 'bob' });
  added = all('tr').slice(n);
  ok(added.length === 1 && added[0].kind === 'note' && added[0].card && added[0].card.sections.join() === 'Communication',
    'report: with no decision it rides on the note');
  n = all('tr').length;
  core.runReport({ project: 'tr', text: 'prose only', by: 'bob' });
  ok(all('tr').slice(n).every(x => !x.card), 'report: a report that writes no card carries no trace');
  // a refused NEXT: used to leave its DECIDE: lines in the journal and nothing in the card
  fs.writeFileSync(path.join(TR, 'owner-roles.json'), JSON.stringify(['own']));
  core.runReport({ project: 'tr', text: 'NEXT: the owner step', by: 'own' });
  n = all('tr').length;
  let refused = null; try { core.runReport({ project: 'tr', text: 'DECIDE: half of it\nNEXT: mine instead', by: 'bob' }); } catch (x) { refused = x.message; }
  ok(/refused/.test(refused || '') && all('tr').length === n && !/half of it/.test(core.readCard('tr')),
    `report: a refused NEXT: leaves neither its decision in the journal nor anything in the card (${(refused || 'not refused').slice(0, 60)})`);

  core.runSectionAdd({ project: 'tr', section: 'gates', text: 'gate one', by: 'carol' });
  e = lastC('tr');
  ok(e.agent === 'carol' && e.card.sections.join() === 'Gates' && e.card.op === 'section' && e.card.bytes === size('tr'), 'section add: names the section and the size');
  const dir = mktmp();
  core.runSync({ path: dir, name: 'trs', digest: 'synced state', agent: 'dave' });
  e = last('trs');
  ok(e.kind === 'sync' && e.card.created && e.card.sections.join() === 'Digest,Facts (auto)' && e.card.bytes === size('trs'), 'sync: a new card, its digest and facts');
  core.runSync({ path: dir, name: 'trs', agent: 'dave' });
  ok(last('trs').card.sections.join() === 'Facts (auto)', 'sync: with the digest unchanged only the facts are named');
  core.runCardSet({ project: 'trm', digest: 'dup', by: 'alice' });
  core.runSectionAdd({ project: 'trm', section: 'gates', text: 'moved over', by: 'alice' });
  cardsLib.runCardsMerge({ from: 'trm', into: 'tr', apply: true, by: 'alice' });
  e = core.journalTail('tr', 1)[0];
  ok(/^cards merged/.test(e.text) && e.card.op === 'merge' && e.card.sections.includes('Gates') && e.card.bytes === size('tr'), 'cards merge: the canonical card\'s entry carries the write');

  // compact rewrites a card nobody reported on: it says so on the card's own project, as bookkeeping
  fs.writeFileSync(path.join(TR, 'projects', 'big.md'), '# big\n\n- slug: big\n\n## Digest\n\nd\n\n## Log\n\n' +
    Array.from({ length: 40 }, (_, i) => `- line ${i} ` + 'x'.repeat(30)).join('\n') + '\n');
  const b0 = size('big');
  fs.writeFileSync(path.join(TR, 'limits.json'), JSON.stringify({ card: { sectionBytes: 400 } }));
  cardsLib.runCardsCompact({ apply: true, by: 'own' });
  e = core.cardLogEntries('big').find(x => x.kind === 'card');
  ok(e && e.agent === 'own' && /^card compacted: Log \(\d+ entries\) moved to projects\/history\/big\/$/.test(e.text) &&
    e.card.op === 'compact' && e.card.bytes === size('big') && e.card.delta === size('big') - b0 && e.card.delta < 0 && !core.lastJournalByProject().big,
    `cards compact: the shrunk card's own journal says why, outside the freshness signal (${e && e.text})`);
  fs.rmSync(path.join(TR, 'limits.json'));

  const lg = cli(['log', 'tr', '-n', '50'], { env });
  ok(/note: card set: first state \[card Digest: \d+ B, new\]/.test(lg.out) && /decision: use files — simple \[card Decisions, Facts & hypotheses: \d+ B, \+\d+\]/.test(lg.out) &&
    /card: card reported: FACT ×2 · NEXT — the build is green \[card Facts & hypotheses, Next step: \d+ B, [-+]\d+\]/.test(lg.out),
    'log: a one-line render says the section and the size');
  ok(core.collapseRepeats([{ kind: 'note', text: 'Gates: x', card: { bytes: 10 } }, { kind: 'note', text: 'Gates: x', card: { bytes: 20 } }]).length === 2,
    'collapseRepeats: two writes with one text and different results are not folded');
}

// ── card show: a card read back, so a script reads a section through hubd, not with awk ──
{
  const CS = mktmp(), env = { HUBD_DIR: CS, HUBD_TEAM_DIR: CS };
  fs.mkdirSync(path.join(CS, 'projects'), { recursive: true });
  const card = '---\nslug: shown\n---\n# shown\n\n- slug: shown\n\n' +
    '## Next step\n\nship the reader\n\n' +
    '## Handoff worker\n\nbranch fix-1, tests green\n\n' +
    '## Notes\n\nfirst\n\n## Notes\n\nsecond\n';
  fs.writeFileSync(path.join(CS, 'projects', 'shown.md'), card);
  const whole = cli(['card', 'show', 'shown'], { env });
  ok(whole.code === 0 && whole.stdout === card, 'card show: the whole card, byte for byte');
  let j = null; try { j = JSON.parse(cli(['card', 'show', 'shown', '--json'], { env }).stdout); } catch {}
  ok(j && /^---\nslug: shown/.test(j.preamble) && j.sections.map(x => x.heading).join('|') === 'Next step|Handoff worker|Notes|Notes' &&
    j.sections[0].body === 'ship the reader', `card show --json: the preamble, then every section in file order (${j && j.sections.map(x => x.heading)})`);
  const hw = cli(['card', 'show', 'shown', '--section', 'handoff WORKER'], { env });
  ok(hw.code === 0 && hw.stdout === 'branch fix-1, tests green\n', `card show --section: one body by its heading, case aside (${JSON.stringify(hw.stdout)})`);
  let nk = null; try { nk = JSON.parse(cli(['card', 'show', 'shown', '--section', 'next', '--json'], { env }).stdout); } catch {}
  ok(nk && nk.heading === 'Next step' && nk.body === 'ship the reader' && nk.section === 'next', 'card show --section: a section key finds the heading the card holds it under');
  const miss = cli(['card', 'show', 'shown', '--section', 'Handoff reviewer'], { env });
  ok(miss.code === 1 && miss.stdout === '' && /no section "## Handoff reviewer"/.test(miss.stderr), 'card show --section: a section the card does not hold exits 1 and prints no body');
  let mj = null; try { mj = JSON.parse(cli(['card', 'show', 'shown', '--section', 'Handoff reviewer', '--json'], { env }).stdout); } catch {}
  ok(mj && mj.body === null, 'card show --section --json: body null for a missing section');
  const rep = cli(['card', 'show', 'shown', '--section', 'Notes'], { env });
  ok(rep.code === 0 && rep.stdout === 'first\n' && /holds 2 sections "## Notes"/.test(rep.stderr), 'card show --section: of a repeated section the first, and a note on stderr');
  const none = cli(['card', 'show', 'nosuch'], { env });
  ok(none.code === 1 && /no card for nosuch/.test(none.out), 'card show: no card is an error, not an empty card');
  ok(cli(['card', 'show', 'shown', '--section'], { env }).code === 1 && cli(['card', 'show', 'shown', '--bogus'], { env }).code === 1,
    'card show: --section without a value and an unknown flag are refused');
}
// ── each project's last journal entry, from an index kept per journal file ──
// It read every line of every journal on each hub_report, hub_context and hub_brief: 78 MB on a fleet
// hub, and an MCP server at 1.1 GB after its first calls. Month archives never change.
{
  const J = mktmp();
  core.setHubBase(J); core.ensureHubDirs();
  const line = (o) => JSON.stringify(o) + '\n';
  fs.writeFileSync(path.join(J, 'journal.elm-2026-10.jsonl'),
    line({ ts: '2026-10-03 10:00', project: 'pa', agent: 'a', kind: 'note', text: 'old' }) +
    line({ ts: '2026-10-04 10:00', project: 'pa', agent: 'a', kind: 'decision', text: 'chose x' }) +
    line({ ts: '2026-10-05 10:00', project: 'pb', agent: 'a', kind: 'note', text: 'b' }));
  const live = path.join(J, 'journal.elm.jsonl');
  fs.writeFileSync(live, line({ ts: '2026-11-01 09:00', project: 'pa', agent: 'a', kind: 'note', text: 'newer' }) +
    line({ ts: '2026-11-02 09:00', project: 'pa', agent: 'a', kind: 'task', text: 'bookkeeping does not count' }));
  const l1 = core.lastJournalByProject();
  ok(l1.pa === '2026-11-01 09:00' && l1.pb === '2026-10-05 10:00' && core.lastDecisionByProject().pa === '2026-10-04 10:00',
    `journal index: each project's last entry across files, bookkeeping kinds left out, and its last decision (${JSON.stringify(l1)})`);
  const cacheFile = path.join(J, '.cache', 'journal-last.json');
  const c1 = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
  ok(Object.keys(c1.files).length === 2 && c1.version === core.VERSION && /^\.cache\/$/m.test(fs.readFileSync(path.join(J, '.gitignore'), 'utf8')),
    'journal index: kept in .cache/journal-last.json per file, stamped with the version, and .cache/ is ignored by the mesh');
  fs.appendFileSync(live, line({ ts: '2026-12-01 08:00', project: 'pb', agent: 'a', kind: 'decision', text: 'later' }));
  ok(core.lastJournalByProject().pb === '2026-12-01 08:00' && core.lastDecisionByProject().pb === '2026-12-01 08:00',
    'journal index: a file that grew is read again');
  // An archive the index already holds is not read again: its entry in the cache is what answers.
  const c2 = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
  c2.files['journal.elm-2026-10.jsonl'].last.pa = '2026-11-30 23:00';
  fs.writeFileSync(cacheFile, JSON.stringify(c2));
  const memoBefore = core.lastJournalByProject().pa;
  // the process holds the index; a fresh read of the disk copy is what a new process sees
  core.setHubBase(T0); core.setHubBase(J);
  ok(memoBefore === '2026-11-01 09:00' && core.lastJournalByProject().pa === '2026-11-30 23:00',
    'journal index: an unchanged archive is answered from the index, not read again');
  fs.writeFileSync(cacheFile, JSON.stringify({ ...c2, format: 0 }));
  core.setHubBase(T0); core.setHubBase(J);
  ok(core.lastJournalByProject().pa === '2026-11-01 09:00', 'journal index: one written in another format is rebuilt');
  fs.unlinkSync(path.join(J, 'journal.elm-2026-10.jsonl'));
  ok(core.lastJournalByProject().pb === '2026-12-01 08:00' && !core.lastDecisionByProject().pa,
    'journal index: a file that is gone leaves the index');
  // readLogEntries: a repeated line of one node counts once; a window passes older lines over unread
  fs.appendFileSync(live, line({ ts: '2026-12-01 08:00', project: 'pb', agent: 'a', kind: 'decision', text: 'later' }));
  ok([...core.journalEntries()].filter(e => e.text === 'later').length === 1, 'journal read: a repeated line of one node is one entry');
  ok([...core.journalEntries(Date.parse('2026-11-15T00:00:00Z'))].map(e => e.text).join() === 'later',
    'journal read: with a window, lines older than it are not returned');
  fs.writeFileSync(path.join(J, 'journal.oak-2026-09.jsonl'), line({ ts: '2026-09-02 07:00', agent: 'x', kind: 'note', text: 'no project' }));
  const w = core.lastWriteByNode();
  ok(w.elm === '2026-12-01 08:00' && w.oak === '2026-09-02 07:00', `journal index: each node's newest entry of any kind, with or without a project (${JSON.stringify(w)})`);
  // loadTasks: one fold per change, shared and frozen
  core.runTaskAdd({ project: 'pa', text: 'first task of the memo test', by: 'test' });
  // a cache no newer than the events (one tick of the file system's clock) is rebuilt by the read
  fs.utimesSync(path.join(J, 'tasks.json'), new Date(0), new Date(0));
  const t1 = core.loadTasks(), t2 = core.loadTasks();
  ok(t1 === t2 && Object.isFrozen(t1) && Object.isFrozen(t1.tasks[0]), 'loadTasks: one object per change of the event logs, frozen');
  let threw = false; try { t1.tasks[0].text = 'changed in place'; } catch { threw = true; }
  ok(threw && core.loadTasks().tasks[0].text === 'first task of the memo test', 'loadTasks: a caller that writes to it throws, and nobody else sees the write');
  core.runTaskAdd({ project: 'pa', text: 'second task of the memo test', by: 'test' });
  ok(core.loadTasks() !== t1 && core.loadTasks().tasks.length === 2, 'loadTasks: a new event is folded in on the next call');
}
core.setHubBase(T0); core.ensureHubDirs();

done();
