/**
 * cards-commands.mjs — reading and writing a card by command.
 */
import fs from 'node:fs';
import { PROJ, now, slugify } from '../base/env.mjs';
import { assertPersonalAllowed, assertPersonalPathAllowed } from '../base/personal.mjs';
import { HUB } from '../base/env.mjs';
import { requireAuthor } from '../base/guard.mjs';
import { appendHistory, atomicWrite, digestOf } from '../base/fs.mjs';
import {
  canonProject, cardFrontmatter, cardPath, cardPreservedSections, cardRecordedPath, cardScaffold, cardSections, handoffAgent, hasHeading, liveHeading,
  patchDigest, readCard, sectionHeadings, sectionsConfig,
} from './cards-read.mjs';
import { cardLogAppend, cardTrace, journalAppend } from './journal-write.mjs';
import { assertDigestSize, cardBaseFor, cardLimits, editSection, rotateCardOverflow } from './cards-edit.mjs';
import { runLaw } from './rules-commands.mjs';

/* `hub card show`: a card read back, whole or one section. Writing a card had a command and reading
 * one had none, so a fleet cut a role's "## Handoff <role>" out of the file with awk. `section`
 * is a heading, matched as every writer matches one (case and trailing blanks aside), or a section
 * key from sections.json, which finds the heading this card holds it under.
 * A section the card does not hold has body null. */
export function runCardShow(a = {}) {
  if (!a.project || typeof a.project !== 'string') throw new Error('project required: hub card show <slug>');
  const project = canonProject(a.project);
  const file = cardPath(project);
  const text = readCard(project);
  if (text == null) throw new Error(`no card for ${a.project}: ${file} does not exist`);
  const { preamble, sections } = cardSections(text);
  if (a.section == null) return { project, file, text, preamble, sections };
  const want = String(a.section).trim();
  const isKey = sectionsConfig().some(s => s.key === want);
  const heading = hasHeading(text, want) || !isKey ? want : liveHeading(text, want);
  const same = sections.filter(x => x.heading.toLowerCase() === heading.toLowerCase());
  return { project, file, section: want, heading: same.length ? same[0].heading : heading,
    body: same.length ? same[0].body : null, repeated: same.length };
}

export function runCardSet(a) {
  const author = requireAuthor(a.by, 'by');
  const pname = a.project || a.name;
  if (!pname) throw new Error('project required');
  const patching = (Array.isArray(a.replace) && a.replace.length) || (a.appendLine != null && String(a.appendLine).trim());
  if (patching && a.digest && String(a.digest).trim()) throw new Error('pass either digest (replace the whole text) or replace/appendLine (patch it), not both');
  if (!patching && (!a.digest || !String(a.digest).trim())) throw new Error('digest required (or replace: [{from, to}] / appendLine to patch the existing one)');
  const slug = slugify(pname);
  assertPersonalAllowed(HUB, slug);
  const prev = readCard(pname);
  const oldDigest = digestOf(prev);
  /* A dated line is an event, and an event belongs in the journal. This is how a snapshot turns
   * into a log one honest-looking line at a time: 57 dated lines had accumulated in one card, each
   * of them a hub_report that was never filed, and the card then answered "what is true now" with
   * three weeks of history. Refused at the door, naming where the text goes. */
  if (a.appendLine != null && /^\s*[-*+]?\s*(?:\d{4}-\d{2}-\d{2}|\d{2}[./]\d{2}[./]\d{2,4})\b/.test(String(a.appendLine))) {
    throw new Error('appendLine starts with a date, so it is an event, not state: file it with hub_report ' +
      '(FACT: / DECIDE: / COMM:), which writes the right card section AND the journal. ' +
      'A card is the snapshot — "what is true now" — and a dated line is what makes it stop being one.');
  }
  let digest, patched = null;
  if (patching) { patched = patchDigest(oldDigest, a); digest = patched.text; }
  else digest = String(a.digest).trim();
  const lim = cardLimits();
  assertDigestSize(digest, lim);
  if (oldDigest && digest !== oldDigest) {
    appendHistory(slug, `\n---\n### until ${now()} (card set by ${author})\n${oldDigest}\n`);
  }
  const preserved = cardPreservedSections(prev, new Set(['## Digest']));
  const ownerBody = prev ? preserved : cardScaffold();   // new card → scaffold template; existing → keep its sections verbatim
  /* The meta block is rewritten, and the folder hub_sync recorded in it is not this write's to
   * drop: it is how hub_context resolves a checkout "via path". Without it a patched card read as
   * a guess from the folder name until the next sync. */
  const recordedPath = cardRecordedPath(prev);
  const card = cardFrontmatter(prev) +
    `# ${pname}\n\n` +
    `- slug: ${slug}\n${recordedPath ? `- path: ${recordedPath}\n` : ''}- set: ${now()} by ${author}\n\n` +
    `## Digest\n\n${digest}\n\n` +
    (ownerBody ? ownerBody + '\n' : '');
  const rot = rotateCardOverflow(card, slug, author, lim);
  atomicWrite(cardPath(pname), rot.text);
  cardLogAppend({ ts: now(), project: slug, agent: author, kind: 'note',
    text: (patched ? 'card patched: ' + patched.applied.map(p => p.appendLine ? '+ ' + p.appendLine.slice(0, 40) : `"${p.from.slice(0, 30)}" -> "${p.to.slice(0, 30)}"`).join('; ')
                   : 'card set: ' + digest.split('\n')[0].slice(0, 80)).slice(0, 160),
    card: cardTrace(prev, rot.text, ['Digest'], patched ? 'patch' : 'set', rot.moved) });
  return { ok: true, project: slug, card: cardPath(pname), bytes: Buffer.byteLength(digest, 'utf8'),
    ...(patched ? { patched: patched.applied, digest } : {}), ...(rot.moved.length ? { rotated: rot.moved } : {}) };
}

/* ── Writing into one section of a card ──
 * Until now a tool could write exactly two things: the digest (hub_card_set) and the four
 * sections the report router owns (Decisions, Facts & hypotheses, Communication, Next step).
 * Gates, Metrics, Market and every hand-written section were reachable only by editing raw
 * markdown — which is precisely the operation that once ate curated content (the 0.1.6
 * section-loss fix). So: one tool that appends a line to ANY section, through the same
 * editSection used by reports, which preserves everything around it and creates the heading
 * when it is missing.
 *
 * `section` takes a KEY from sections.json ('gates') or a literal heading ('Gates', and on a
 * localised hub its translation) — an agent should not have to know which of the two it is
 * holding. An unknown name is not an error: hand sections are legitimate, so it is created —
 * but the result says `created: true`, because a typo silently growing a second, nearly
 * identical section is the failure mode here.
 *
 * `provenance` is the beginning of the answer to "was this still true when you read it": it
 * records where a line came from, next to the date it was written. */
export function runSectionAdd(a = {}) {
  const project = a.project || a.name;
  if (!project) throw new Error('project required');
  const raw = String(a.text ?? '').trim();
  if (!raw) throw new Error('text required: the one line to append');
  const by = requireAuthor(a.by ?? a.agent, 'by');
  const targetSlug = slugify(project);
  assertPersonalAllowed(HUB, targetSlug);
  assertPersonalPathAllowed(HUB, `projects/${targetSlug}.md`);
  const cfg = sectionsConfig();
  const want = String(a.section ?? '').trim();
  if (!want) throw new Error('section required: a key (' + cfg.map(s => s.key).join(' | ') +
    ') or a literal heading as it appears in the card');
  const literal = want.replace(/^#+\s*/, '');
  // A key, or ANY heading that means a key (configured, default English, declared alias), lands in
  // the section this card already has for it — never a second one beside it (task maple-112).
  const key = (cfg.find(s => s.key === want.toLowerCase())
    || cfg.find(s => sectionHeadings(s.key).some(h => h.toLowerCase() === literal.toLowerCase())) || {}).key;

  const slug = slugify(project);

  /* The laws section is not a free-text section: a line in it IS a law, and a law has a head and a
   * date in the hub's own format. So it goes through the same door as `hub reflect --law` — the
   * head's right, one line per rule, a decision in the journal — instead of a bare dated line that
   * projectLaws could not read, and that hub_context handed back to every role with the date
   * inside the rule. */
  if (key === 'laws') {
    if (a.mode === 'set') throw new Error(`the laws section holds laws; --set would drop the others — one at a time: hub reflect --law "<text>" --project ${project} --by <head>`);
    const before = readCard(project) || cardBaseFor(project);
    const heading = liveHeading(before, 'laws');
    const created = !hasHeading(before, heading);
    const law = runLaw({ project, rule: raw, verdict: 'accept', by, provenance: a.provenance });
    return { ok: true, project: law.project, section: law.section || heading, created, card: law.card, law: law.rule };
  }

  const prevCard = readCard(project);
  const before = prevCard || cardBaseFor(project);
  const heading = key ? liveHeading(before, key) : literal;
  const created = !hasHeading(before, heading);
  const line = `- ${now()}: ${raw}` + (a.provenance ? ` · src: ${String(a.provenance).trim()}` : '');
  const after = editSection(before, heading, line, a.mode === 'set' ? 'set' : 'append');
  fs.mkdirSync(PROJ, { recursive: true });
  // The fourth way to grow a card, and the one 0.9.23 missed: report, sync and card-set rotate on
  // write, and a section fed only through here grew without bound on every node it synced to.
  const rot = rotateCardOverflow(after, slug, by);
  atomicWrite(cardPath(project), rot.text);
  /* A "## Handoff <agent>" line is a handoff whichever tool wrote it, and its entry keeps the whole
   * text: the section is replaced on the next write, so the journal is the only place it survives. */
  const ho = handoffAgent(heading);
  (ho ? journalAppend : cardLogAppend)({ ts: now(), project: slug, agent: by, kind: ho ? 'handoff' : 'note',
    text: ho ? (ho.toLowerCase() === by.toLowerCase() ? raw : `${heading}: ${raw}`) : `${heading}: ${raw.slice(0, 100)}`,
    card: cardTrace(prevCard, rot.text, [heading], 'section', rot.moved) });
  return { ok: true, project: slug, section: heading, created, card: cardPath(project),
    ...(rot.moved.length ? { rotated: rot.moved } : {}) };
}
