/**
 * cards-edit.mjs — writing a card: its sections, the size limits, what rotates into history.
 */
import fs from 'node:fs';
import path from 'node:path';
import { HUB, now, slugify } from '../base/env.mjs';
import { appendHistory } from '../base/fs.mjs';
import { CONFLICT_RE, HANDOFF_HEADING, MOVED_MARK, cardHandoffs, cardScaffold, headingRe, isPlaceholder, sectionHeadings } from './cards-read.mjs';
import { roleRegistry } from './rules-read.mjs';

// Prefixes route to section KEYS, resolved per card by liveHeading(): the heading the card already
// uses for that key, whichever locale it was written in, before the configured one is created.
export function cardBaseFor(name) {
  const slug = slugify(name);
  return `# ${name}\n\n- slug: ${slug}\n\n## Digest\n\n<no digest yet — run hub card ${slug} -m "...">\n\n` + cardScaffold();
}
// Append (or set) one line under a "## Heading" of a card, preserving everything else;
// replaces a lone "<placeholder>" body or creates the section if it is missing.
export function editSection(text, heading, payload, mode) {
  const m = headingRe(heading).exec(text);
  if (!m) return text.replace(/\s*$/, '') + '\n\n## ' + heading + '\n\n' + payload + '\n';
  const bodyStart = m.index + m[0].length;
  const rest = text.slice(bodyStart);
  const nm = rest.match(/\n## /);
  const end = nm ? bodyStart + nm.index : text.length;
  const body = text.slice(bodyStart, end).replace(/^\n+/, '').replace(/\s+$/, '');
  const placeholder = /^<[^>]*>$/.test(body.trim());
  const next = (mode === 'set' || placeholder || !body) ? payload : body + '\n' + payload;
  return text.slice(0, bodyStart) + '\n\n' + next + '\n' + text.slice(end);
}

/* ── A card is a snapshot, and nothing was holding it to that ──
 *
 * "3-6 lines of current state" is in hub_card_set's own description, and it held for nobody: of 41
 * cards on one hub, three had grown past 72 KB and one past 250 KB, and `hub_get` on the largest
 * returned 72444 characters that the caller's context refused — the tool could not deliver its own
 * data (task maple-111).
 *
 * WHERE THE GROWTH ACTUALLY IS, which is not where it was assumed to be. The digests are fine:
 * 1.7-3.6 KB each, nobody stuffs them. It is `## Facts & hypotheses` — 47 KB, 63 KB, 231 KB —
 * written one `- fact:` line at a time by hub_report, forever, with nothing to rotate it. So a cap
 * on the digest alone would have changed nothing measurable.
 *
 * WHY THE OVERFLOW IS MOVED AND NOT DROPPED. DECIDE: is journaled as well as written to the card;
 * FACT:, HYPO: and COMM: are NOT — the card is their only home (see runReport). Trimming a section
 * would therefore destroy the only copy. The overflow goes to projects/history/<slug>/<day>.md, which
 * already exists for superseded digests, is mesh-synced, and is one grep away.
 *
 * ON WRITE, never on read: cards travel between nodes by git, so a card allowed to grow here
 * arrives over-sized everywhere. Read-side capping (capOutput) is the second half, not the fix.
 *
 * Thresholds live in the hub, not in this file: <hub>/limits.json, so an operator can raise them
 * for their own hub without patching code. */
/** One refusal for an over-long digest, whichever tool wrote it (hub_sync and hub_card_set). */
export function assertDigestSize(digest, lim = cardLimits()) {
  const bytes = Buffer.byteLength(String(digest), 'utf8');
  if (bytes <= lim.digestBytes) return;
  throw new Error(`digest is ${bytes} bytes, over this hub's limit of ${lim.digestBytes} ` +
    `(<hub>/limits.json → card.digestBytes). A digest is the current state in a few lines, not the record of how it got there. ` +
    `Move the narrative to hub_report — FACT:/DECIDE:/COMM: lines land in the right card section and in the journal — and keep here only what is true now.`);
}

export function cardLimits() {
  // cardBytes: the whole card. A card grew by the number of its sections, each under its own cap
  // (one was 107 KB with every section but its laws under 8 KB), and every session of every role
  // reads it whole (task 410). 24 KB is the owner's measure of a card a session can afford.
  const def = { digestBytes: 8192, sectionBytes: 8192, cardBytes: 24576 };
  try {
    const j = JSON.parse(fs.readFileSync(path.join(HUB, 'limits.json'), 'utf8'));
    const c = (j && j.card) || {};
    const pick = (k) => (Number.isFinite(c[k]) && c[k] > 0 ? c[k] : def[k]);
    return { digestBytes: pick('digestBytes'), sectionBytes: pick('sectionBytes'), cardBytes: pick('cardBytes') };
  } catch { return def; }
}

/* Sections that are NOT rotated. Digest has its own cap and its own history trail; Facts (auto) is
 * regenerated from git on every sync, so moving it to history would archive a derived value. */
export const NO_ROTATE = new Set(['Digest', 'Facts (auto)']);
/* Nor are a project's laws: a law moved to history is a law its roles no longer read. Named by the
 * section's key, so a hub that localises the heading keeps it whole too. */
export const keptWhole = (heading) => NO_ROTATE.has(heading) || sectionHeadings('laws').some(h => h.toLowerCase() === heading.toLowerCase());

/* Split a section body into ENTRIES. A list item starts an entry; anything that follows without
 * starting one belongs to it (a fact that wrapped, a fenced block). Prose with no list at all
 * falls back to lines, so a hand-written section still rotates rather than being exempt by shape. */
function sectionEntries(body) {
  const lines = String(body).split('\n');
  const starts = lines.filter(l => /^\s*[-*+]\s/.test(l)).length;
  if (starts < 2) return lines.filter(l => l.trim()).map(l => [l]);
  const out = [];
  for (const l of lines) {
    if (/^\s*[-*+]\s/.test(l) || !out.length) out.push([l]);
    else out[out.length - 1].push(l);
  }
  return out.filter(e => e.join('\n').trim());
}

const appendHistoryFile = (slug, text) => appendHistory(slug, text);

/** Rotate every over-cap section of a card into its history file. Returns the new text and what
 *  moved; writes history itself, because the caller has a card to save either way. */
export function rotateCardOverflow(text, slug, by, limits = cardLimits(), { dry = false } = {}) {
  const moved = [];
  const appendHistory = dry ? () => {} : appendHistoryFile;
  if (!text || CONFLICT_RE.test(text)) return { text, moved };   // a half-merged card is not ours to rewrite
  const histRel = path.join('projects', 'history', slug) + '/';
  const parts = String(text).split(/(?=^## )/m);
  const outParts = parts.map(part => {
    const m = /^## (.+?)[ \t]*$/m.exec(part);
    if (!m || keptWhole(m[1].trim())) return part;
    const heading = m[1].trim();
    const head = part.slice(0, m.index + m[0].length);
    const body = part.slice(m.index + m[0].length);
    if (Buffer.byteLength(body, 'utf8') <= limits.sectionBytes) return part;
    // The marker line is regenerated, never accumulated: one line saying where the rest went.
    const entries = sectionEntries(body).filter(e => !e.join('\n').startsWith(MOVED_MARK));
    const keep = [];
    let bytes = 0;
    for (let i = entries.length - 1; i >= 0; i--) {          // newest first — the snapshot end
      const b = Buffer.byteLength(entries[i].join('\n') + '\n', 'utf8');
      if (keep.length && bytes + b > limits.sectionBytes) break;
      keep.unshift(entries[i]); bytes += b;
    }
    const out = entries.slice(0, entries.length - keep.length);
    if (!out.length) return part;
    moved.push({ section: heading, entries: out.length, bytes: Buffer.byteLength(out.map(e => e.join('\n')).join('\n'), 'utf8') });
    try {
      appendHistory(slug, `\n---\n### until ${now()} (${heading} — overflow past ${limits.sectionBytes}B, by ${by || 'hubd'})\n` +
        out.map(e => e.join('\n')).join('\n') + '\n');
    } catch { return part; }                                  // could not archive → keep the card whole
    return head + '\n\n' + MOVED_MARK + histRel + '\n' + keep.map(e => e.join('\n')).join('\n') + '\n';
  });
  let out = outParts.join('');
  out = retireHandoffs(out, slug, by, moved, appendHistory);
  if (limits.cardBytes && Buffer.byteLength(out, 'utf8') > limits.cardBytes) out = shrinkToCap(out, slug, by, limits.cardBytes, moved, appendHistory);
  return { text: out, moved };
}

/* A handoff is where a role's work stands for whoever takes it up. One written under a name the
 * fleet does not declare (no role card, or a retired one), and a week old, has nobody to take it
 * up: it goes to history whole. A hub with no role registry keeps every handoff, and so does a
 * fresh one, whoever wrote it (an owner's own handoff has no role card either). */
const STALE_HANDOFF_HOURS = 7 * 24;
function retireHandoffs(text, slug, by, moved, appendHistory) {
  const reg = roleRegistry();
  if (!reg.size) return text;
  const gone = new Set();
  for (const h of cardHandoffs(text)) {
    const r = reg.get(slugify(h.agent));
    if (r && r.status !== 'retired') continue;
    if (h.ageHours === null || h.ageHours === undefined || h.ageHours < STALE_HANDOFF_HOURS) continue;
    gone.add(h.agent.toLowerCase());
  }
  if (!gone.size) return text;
  const keep = [];
  for (const part of String(text).split(/(?=^## )/m)) {
    const m = /^## (.+?)[ \t]*$/m.exec(part);
    const hm = m && HANDOFF_HEADING.exec(m[1].trim());
    if (!hm || !gone.has(hm[1].trim().toLowerCase())) { keep.push(part); continue; }
    const body = part.slice(m.index + m[0].length).trim();
    try {
      appendHistory(slug, `\n---\n### until ${now()} (${m[1].trim()} — a role the fleet does not declare, by ${by || 'hubd'})\n${body}\n`);
    } catch { keep.push(part); continue; }
    moved.push({ section: m[1].trim(), entries: 1, bytes: Buffer.byteLength(body, 'utf8'), why: 'role not in the fleet' });
  }
  return keep.join('');
}

/* The whole card over its cap: the oldest entries go to history, one at a time, from whichever
 * section is largest then, until the card fits. Never moved: what keptWhole keeps (the digest, the
 * laws), a handoff (a snapshot, not a log), the next step, and the newest entry of any section.
 * A card still over the cap after that is over by its laws or its digest, and hub lint names it. */
function shrinkToCap(text, slug, by, cap, moved, appendHistory) {
  const histRel = path.join('projects', 'history', slug) + '/';
  const fixed = new Set(sectionHeadings('next').map(h => h.toLowerCase()));
  // the logs go first (decisions, facts, communication, the owner's answers): their entries are
  // dated and stand alone; a hand-written section (a runbook, a checklist) loses its oldest lines
  // only when the logs have nothing left to give
  const logs = new Set(['decisions', 'facts', 'communication', 'owner-decisions'].flatMap(k => sectionHeadings(k)).map(h => h.toLowerCase()));
  const parts = String(text).split(/(?=^## )/m).map(part => {
    const m = /^## (.+?)[ \t]*$/m.exec(part);
    if (!m) return { part };
    const heading = m[1].trim();
    if (keptWhole(heading) || HANDOFF_HEADING.test(heading) || fixed.has(heading.toLowerCase())) return { part };
    const body = part.slice(m.index + m[0].length);
    const entries = sectionEntries(body).filter(e => !e.join('\n').startsWith(MOVED_MARK));
    return { part, heading, head: part.slice(0, m.index + m[0].length), entries, out: [], tier: logs.has(heading.toLowerCase()) ? 0 : 1 };
  });
  const render = (x) => (!x.out || (!x.out.length) ? x.part
    : x.head + '\n\n' + MOVED_MARK + histRel + '\n' + x.entries.map(e => e.join('\n').replace(/\s+$/, '')).join('\n') + '\n\n');
  const size = () => parts.reduce((n, x) => n + Buffer.byteLength(render(x), 'utf8'), 0);
  let total = size();
  while (total > cap) {
    let pick = null, pickBytes = -1;
    for (const x of parts) {
      if (!x.entries || x.entries.length < 2) continue;
      const b = Buffer.byteLength(render(x), 'utf8');
      if (!pick || x.tier < pick.tier || (x.tier === pick.tier && b > pickBytes)) { pick = x; pickBytes = b; }
    }
    if (!pick) break;
    pick.out.push(pick.entries.shift());
    total = size();
  }
  for (const x of parts) {
    if (!x.out || !x.out.length) continue;
    try {
      appendHistory(slug, `\n---\n### until ${now()} (${x.heading} — card past ${cap}B, by ${by || 'hubd'})\n` + x.out.map(e => e.join('\n')).join('\n') + '\n');
    } catch { return text; }                                  // could not archive → keep the card whole
    moved.push({ section: x.heading, entries: x.out.length, bytes: Buffer.byteLength(x.out.map(e => e.join('\n')).join('\n'), 'utf8'), why: 'card cap' });
  }
  return parts.map(render).join('');
}

/* The current step of a "## Next step" body: its text, and who set it when, read back from the
 * ` — set <ts> by <who>` stamp runReport writes. A body written before the stamp existed reads
 * as {by: null, at: null} — it is still reported as replaced, just without an owner check,
 * because there is nothing to check against. The `prev` line is not part of the current step. */
const NEXT_STAMP_RE = / — set (\d{4}-\d{2}-\d{2} \d{2}:\d{2}) by (\S+)$/;
export function parseNextStep(body) {
  if (isPlaceholder(body)) return null;
  const steps = String(body).split('\n').map(l => l.trim()).filter(l => l && !/^- prev \(/.test(l));
  if (!steps.length) return null;
  let by = null, at = null;
  const texts = steps.map(l => {
    let t = l.replace(/^[-*+]\s+/, '');
    const m = t.match(NEXT_STAMP_RE);
    if (m) { if (!at) { at = m[1]; by = m[2]; } t = t.slice(0, m.index); }
    return t.trim();
  }).filter(Boolean);
  if (!texts.length) return null;
  return { text: texts.join(' · '), by, at };
}
