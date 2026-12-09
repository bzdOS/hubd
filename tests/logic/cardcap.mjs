// cardcap.mjs — a card has a ceiling as a whole, not only per section (task 410). A card grew by
// the number of its sections, each under its own cap, to 107 KB; every session of its roles reads
// it whole. A write now brings it under the cap: the oldest log entries go to history, a handoff of
// a role the fleet does not declare goes there whole, and what is never moved (laws, digest) is
// named by hub lint when it alone keeps a card over.
import fs from 'node:fs';
import path from 'node:path';
import { ok, mktmp, core, cardsLib, done } from './_h.mjs';

const histText = (root, slug) => { const d = path.join(root, 'projects', 'history', slug); let t = ''; try { for (const f of fs.readdirSync(d).sort()) t += fs.readFileSync(path.join(d, f), 'utf8'); } catch {} return t; };
const bytes = (s) => Buffer.byteLength(s, 'utf8');
const ts = (daysAgo) => new Date(Date.now() - daysAgo * 86400000).toISOString().slice(0, 16).replace('T', ' ');
const entries = (n, tag, size) => Array.from({ length: n }, (_, i) => `- 2026-11-${String(1 + (i % 28)).padStart(2, '0')} 10:00: ${tag} ${String(i).padStart(3, '0')} ` + 'x'.repeat(size)).join('\n');
const role = (root, name, status) => fs.writeFileSync(path.join(root, 'resources', name + '.md'),
  `---\nkind: resource\ntype: role\nrank: worker\n${status ? 'status: ' + status + '\n' : ''}---\n# ${name}\n`);

function bigCard() {
  return `---\nslug: big\nstatus: live\n---\n# big\n\n- slug: big\n- set: ${ts(0)} by dev-a\n\n## Digest\n\nThe big project, as it stands.\n\n` +
    `## Next step\n\n- ship the thing — set ${ts(0)} by dev-a\n\n` +
    `## Decisions\n\n${entries(18, 'decision', 380)}\n\n## Facts & hypotheses\n\n${entries(18, 'fact', 380)}\n\n` +
    `## Communication\n\n${entries(18, 'comm', 380)}\n\n## Owner decisions\n\n${entries(18, 'owner', 380)}\n\n` +
    `## Runbook\n\n${entries(8, 'step', 200)}\n\n` +
    `## Handoff dev-a\n\n- ${ts(10)}: where dev-a stands\n\n## Handoff ghost-role\n\n- ${ts(10)}: where a removed role stood\n\n` +
    `## Handoff owner-x\n\n- ${ts(0)}: the owner's own note, fresh\n\n## Handoff old-role\n\n- ${ts(10)}: a retired role's last word\n\n` +
    `## Laws\n\n- 2026-11-15 06:11 (owner-x): the first law stays\n- 2026-11-15 06:11 (owner-x): the second law stays\n`;
}

/* ── A card over the cap is brought under it by the next write ── */
const H = mktmp();
core.setHubBase(H); core.ensureHubDirs();
role(H, 'dev-a'); role(H, 'old-role', 'retired');
fs.writeFileSync(path.join(H, 'projects', 'big.md'), bigCard());
const before = bytes(fs.readFileSync(path.join(H, 'projects', 'big.md'), 'utf8'));
ok(before > 30000, `fixture: a card of ${before} B, every section under its own 8 KB cap`);
core.runReport({ project: 'big', by: 'dev-a', text: 'DECIDE: one more decision | the card must stay under its cap' });
const card = fs.readFileSync(path.join(H, 'projects', 'big.md'), 'utf8');
const hist = histText(H, 'big');
ok(bytes(card) <= core.cardLimits().cardBytes && core.cardLimits().cardBytes === 24576, `write: the card is under 24 KB after it (${bytes(card)} B)`);
ok(/one more decision/.test(card) && /decision 017/.test(card) && !/decision 000 /.test(card) && /decision 000 /.test(hist),
  'write: the newest decisions stay, the oldest are in history, not gone');
ok(/the first law stays/.test(card) && /the second law stays/.test(card) && /The big project, as it stands/.test(card) && /ship the thing/.test(card),
  'never moved: the laws, the digest, the next step');
ok(/step 000/.test(card) && /step 007/.test(card), 'a hand-written section (a runbook) keeps its lines while the logs have entries to give');
ok(!/## Handoff ghost-role/.test(card) && /where a removed role stood/.test(hist) && !/## Handoff old-role/.test(card) && /a retired role's last word/.test(hist),
  'handoff: of a role with no role card, or a retired one, a week old — to history whole');
ok(/## Handoff dev-a/.test(card) && /## Handoff owner-x/.test(card), 'handoff: a declared role\'s stays, and so does a fresh one by a name with no card');
ok(/card past 24576B/.test(hist) && /a role the fleet does not declare/.test(hist), 'history: each move says why');

/* ── A hub with no role registry keeps every handoff ── */
const H2 = mktmp();
core.setHubBase(H2); core.ensureHubDirs();
fs.writeFileSync(path.join(H2, 'projects', 'big.md'), bigCard());
core.runReport({ project: 'big', by: 'dev-a', text: 'DECIDE: again | no registry here' });
ok(/## Handoff ghost-role/.test(fs.readFileSync(path.join(H2, 'projects', 'big.md'), 'utf8')), 'no registry: no handoff is judged by it');

/* ── compact: the plan without a write; lint names a card its laws keep over ── */
const H3 = mktmp();
core.setHubBase(H3); core.ensureHubDirs();
role(H3, 'dev-a');
fs.writeFileSync(path.join(H3, 'projects', 'big.md'), bigCard());
const laws = Array.from({ length: 70 }, (_, i) => `- 2026-11-15 06:11 (owner-x): law number ${i} ` + 'y'.repeat(380)).join('\n');
fs.writeFileSync(path.join(H3, 'projects', 'lawful.md'), `---\nslug: lawful\n---\n# lawful\n\n- set: ${ts(0)} by dev-a\n\n## Digest\n\nlaws only\n\n## Laws\n\n${laws}\n`);
const dry = cardsLib.runCardsCompact({});
const plan = dry.cards.find(c => c.slug === 'big');
ok(plan && plan.after <= 24576 && plan.sections.some(s => s.why === 'card cap') && !histText(H3, 'big'), 'compact, dry: the plan names the card cap, nothing is written');
const lint = core.runLint({});
const f = (lint.findings || []).filter(x => x.id === 'card-too-big').map(x => x.project);
ok(f.includes('lawful') && f.includes('big'), 'lint: card-too-big names every card over the cap, the one its laws keep over among them');
const applied = cardsLib.runCardsCompact({ apply: true, by: 'dev-a' });
ok(applied.cards.some(c => c.slug === 'big' && c.after <= 24576), 'compact --apply: brings the card under the cap');
const f2 = (core.runLint({}).findings || []).filter(x => x.id === 'card-too-big').map(x => x.project);
ok(f2.includes('lawful') && !f2.includes('big'), 'lint: after compact only the card its laws keep over is left');

done();
