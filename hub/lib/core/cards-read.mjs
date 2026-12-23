/**
 * cards-read.mjs — project and resource cards as they are read: the slug and its aliases, the
 * sections and handoffs, the card's mode, its links and the graph of them.
 */
import fs from 'node:fs';
import path from 'node:path';
import { HUB, PROJ, RESOURCES, escRe, now, parseTs, slugify } from '../base/env.mjs';

export function markerFiles(dir) {
  const candidates = ['README.md', 'tasks.md', 'TODO.md', 'PLAN.md'];
  try {
    for (const f of fs.readdirSync(dir).slice(0, 200)) {
      if (/master-plan|roadmap|plan/i.test(f) && f.endsWith('.md')) candidates.push(f);
    }
  } catch {}
  return candidates.filter(f => fs.existsSync(path.join(dir, f)));
}

/* ── Project aliases ──
 * A project gets renamed mid-flight and the old slug keeps its own separate backlog: two
 * slugs of one project both lived here, each holding tasks, with one task's own text
 * documenting the rename. Nothing was wrong with either name — asking for one of them just answered about
 * half the project, silently.
 *
 * HUB/project-aliases.json maps old → canonical ({"old-name": "new-name"}). New writes land on
 * the canonical slug; reads (task list, journal, hub_get) resolve BOTH ways, so querying either
 * name surfaces the whole project. Nothing is renamed on disk: the old cards, events and journal
 * lines stay exactly as they were written, which is what the append-only contract requires. */
export function projectAliases() {
  try {
    const o = JSON.parse(fs.readFileSync(path.join(HUB, 'project-aliases.json'), 'utf8'));
    const out = {};
    for (const [k, v] of Object.entries(o)) if (typeof v === 'string' && v) out[slugify(k)] = slugify(v);
    return out;
  } catch { return {}; }
}

/** The canonical slug for a name, following an alias chain and refusing to loop on a cycle. */
export function canonProject(name) {
  const al = projectAliases();
  let cur = slugify(name || '');
  const seen = new Set();
  while (al[cur] && !seen.has(cur)) { seen.add(cur); cur = al[cur]; }
  return cur;
}

/** Every slug that means this project — the canonical one plus every alias pointing at it. */
export function projectSlugSet(name) {
  const canon = canonProject(name);
  const set = new Set([canon, slugify(name || '')]);
  for (const from of Object.keys(projectAliases())) if (canonProject(from) === canon) set.add(from);
  return set;
}

export function cardPath(name) { return path.join(PROJ, slugify(name) + '.md'); }
export function readCard(name) {
  const p = cardPath(name);
  return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null;
}

export const CONFLICT_RE = /^<<<<<<< |^=======$|^>>>>>>> /m;

/** The body of one "## Heading" section, or null. Read-side twin of editSection. */
export function sectionBody(text, heading) {
  const m = headingRe(heading).exec(String(text || ''));
  if (!m) return null;
  const start = m.index + m[0].length;
  const rest = String(text).slice(start);
  const nm = rest.match(/\n## /);
  return (nm ? rest.slice(0, nm.index) : rest).trim();
}

/** A card as data: the text above its first "## " heading, then every section in file order, each
 *  body cut the way sectionBody cuts it. */
export function cardSections(text) {
  const s = String(text || '');
  const heads = [...s.matchAll(/^## (.*)$/gm)];
  const sections = heads.map((m, i) => ({
    heading: m[1].trim(),
    body: s.slice(m.index + m[0].length, i + 1 < heads.length ? heads[i + 1].index : s.length).trim(),
  }));
  return { preamble: (heads.length ? s.slice(0, heads[0].index) : s).trim(), sections };
}

/* ── Handoffs ──
 * A handoff is where one agent's work stands for whoever picks it up: a "## Handoff <agent>"
 * section of the project card, one per agent, replaced whole on each write. A fleet wrote them with
 * hub_section_add(mode:"set") and read them back by cutting the card with awk, and the hub filed
 * every one as a note. HANDOFF: in hub_report writes the same section, the journal files it under
 * its own kind, and hub_context hands it to the next session. Its date is the first stamp of its
 * entry, the hub's own UTC, which is what the awk readers parse too. */
export const HANDOFF_HEADING = /^Handoff\s+(.+)$/i;
const HANDOFF_STAMP = /^[-*+]\s+(\d{4}-\d{2}-\d{2} \d{2}:\d{2})\b/gm;
export const handoffAgent = (heading) => (HANDOFF_HEADING.exec(String(heading || '').trim()) || [])[1] || null;

/** A handoff's section body: one dated entry, HANDOFF: lines after the first as its continuation,
 *  so every reader takes it as one entry. */
export function renderHandoff(lines) {
  const [first, ...rest] = lines.map(l => String(l).trim()).filter(Boolean);
  return [`- ${now()}: ${first}`, ...rest.map(l => '  ' + l)].join('\n');
}

/** One "## Handoff <agent>" section as {agent, at, ageHours, text}, or null. A section written by
 *  hand or appended to holds several dated entries: `at` is the newest, and the text is left whole. */
export function handoffOf(heading, body, nowMs = Date.now()) {
  const agent = handoffAgent(heading);
  if (!agent || isPlaceholder(body)) return null;
  const stamps = [...String(body).matchAll(HANDOFF_STAMP)].map(m => m[1]).sort();
  const at = stamps.length ? stamps[stamps.length - 1] : (String(body).match(/\d{4}-\d{2}-\d{2}(?: \d{2}:\d{2})?/) || [null])[0];
  const ms = at ? parseTs(at).getTime() : NaN;
  const lead = /^[-*+]\s+\d{4}-\d{2}-\d{2} \d{2}:\d{2}:?\s*/;
  const text = stamps.length === 1 && lead.test(body) ? String(body).replace(lead, '').replace(/\n {2}/g, '\n') : String(body);
  return { agent, at, ageHours: Number.isFinite(ms) ? Math.max(0, Math.round((nowMs - ms) / 360000) / 10) : null, text };
}

/** Every handoff a card holds, newest first; an agent with two sections counts its newest. */
export function cardHandoffs(card, nowMs = Date.now()) {
  const seen = new Set();
  return cardSections(card).sections.map(s => handoffOf(s.heading, s.body, nowMs)).filter(Boolean)
    .sort((x, y) => String(y.at || '').localeCompare(String(x.at || '')))
    .filter(h => !seen.has(h.agent.toLowerCase()) && seen.add(h.agent.toLowerCase()));
}

export const headingFor = (key) => (sectionsConfig().find(s => s.key === key) || {}).heading || key;
export const isPlaceholder = (body) => !body || /^<[^>]*>$/.test(body.trim());

/** A project's declared MODE — a bare "MODE: ..." line anywhere in its card. */
export function modeOf(card) {
  const m = String(card || '').match(/^MODE:\s*(.+)$/m);
  return m ? m[1].trim() : null;
}
// Deliberately coarse: three buckets is all any check here needs, and a card's MODE is prose.
export function modeClass(mode) {
  const v = String(mode || '').toLowerCase();
  if (!v) return null;
  if (/\bidea\b|seed/.test(v)) return 'idea';
  if (/background|slow.?burn|\bjob\b|dormant|paused/.test(v)) return 'background';
  if (/active|shipped|money|revenue|launch/.test(v)) return 'active';
  return 'other';
}

// Reserved cards (operator) live in projects/ so that every card tool reaches them for free, but
// they are NOT projects: counting one as a project would have it audited for gates it cannot have
// and listed in a status table it does not belong in. Recall asks for them on purpose.
export function projectCards({ includeReserved = false } = {}) {
  const out = [];
  try {
    for (const f of fs.readdirSync(PROJ).filter(f => f.endsWith('.md'))) {
      const slug = f.replace(/\.md$/, '');
      if (!includeReserved && RESERVED_CARDS.has(slug)) continue;
      try { out.push({ slug, text: fs.readFileSync(path.join(PROJ, f), 'utf8') }); } catch {}
    }
  } catch {}
  return out;
}

/** Find project cards that likely represent the same real project under different slugs.
 *  Compares by `path:` frontmatter field (basename) and `repo:` URL. Returns pairs of
 *  [canonical, duplicate] slugs — the canonical is the one with more journal entries.
 *  Does NOT modify anything; lint/doctor use this to warn, cards merge uses it to suggest. */
export function findProjectDuplicates() {
  const cards = projectCards({ includeReserved: false });
  const dupes = [];
  // Group by basename of the `path:` frontmatter field
  const byPath = new Map();
  const byRepo = new Map();
  for (const c of cards) {
    const pathM = c.text.match(/^- path:\s*(.+)$/m);
    const repoM = c.text.match(/^- repo:\s*(.+)$/m);
    if (pathM) {
      const base = path.basename(pathM[1].trim());
      if (!byPath.has(base)) byPath.set(base, []);
      byPath.get(base).push(c.slug);
    }
    if (repoM) {
      const repo = repoM[1].trim().replace(/\.git$/, '').toLowerCase();
      if (!byRepo.has(repo)) byRepo.set(repo, []);
      byRepo.get(repo).push(c.slug);
    }
  }
  // Collect pairs from path-based groups
  for (const [base, slugs] of byPath) {
    if (slugs.length < 2) continue;
    for (let i = 1; i < slugs.length; i++) dupes.push([slugs[0], slugs[i]]);
  }
  // Add pairs from repo-based groups (skip if already covered by path)
  for (const [repo, slugs] of byRepo) {
    if (slugs.length < 2) continue;
    for (let i = 1; i < slugs.length; i++) {
      const pair = [slugs[0], slugs[i]];
      if (!dupes.some(d => d[0] === pair[0] && d[1] === pair[1])) dupes.push(pair);
    }
  }
  return dupes;
}

/* ── Tool implementations ── */

// Sync owns only the meta block, ## Digest and ## Facts (auto). Everything an
// owner wrote by hand — YAML frontmatter (harvest cards: status/parent/related/
// owner_kind) and a plain "## Facts" section — must survive a rewrite verbatim.
export function cardFrontmatter(text) {
  if (!text || !text.startsWith('---\n')) return '';
  const lines = text.split('\n');
  for (let i = 1; i < lines.length; i++) {
    if (/^---\s*$/.test(lines[i])) return lines.slice(0, i + 1).join('\n') + '\n';
  }
  return '';
}

/** The folder a card's meta block records (`- path:`, written by hub_sync), or null. Read above
 *  the first section only, so a hand-written "- path:" line in a section is never taken for it. */
export function cardRecordedPath(text) {
  if (!text) return null;
  const head = text.split(/^## /m)[0];
  const m = head.match(/^- path: (.+)$/m);
  return m ? m[1].trim() || null : null;
}

// The writer regenerates ONLY the meta block, ## Digest and (on sync) ## Facts (auto).
// EVERY other section the owner wrote — the plain "## Facts" plus any hand sections
// (roadmap, gates, market, decisions, ...) — must survive a rewrite verbatim, in order.
// why: an earlier version kept only "## Facts" and silently dropped the rest, deleting
// curated card content on every sync/card-set. Cards only grow unless the owner edits
// them by hand; a tool rewrite must never strip a section it does not own.
export function cardPreservedSections(text, owned) {
  if (!text) return '';
  const heads = [];
  const re = /^## .+$/gm;
  let m;
  while ((m = re.exec(text))) heads.push({ i: m.index, h: m[0].replace(/[ \t]+$/, '') });
  const keep = [];
  for (let k = 0; k < heads.length; k++) {
    const end = k + 1 < heads.length ? heads[k + 1].i : text.length;
    if (!owned.has(heads[k].h)) keep.push(text.slice(heads[k].i, end).trimEnd());
  }
  return keep.length ? keep.join('\n\n') + '\n' : '';
}

// The canonical card sections — the SINGLE i18n source for BOTH the new-card scaffold
// AND the structured-report router, so the two can never drift (the whole point of 0.2.0).
// The engine owns ## Digest and ## Facts (auto); these are the owner sections. Default
// headings/hints are English (public code stays ASCII). An instance localises ALL of them
// in ONE file, HUB/sections.json: { "<key>": "<heading>" | {"heading":..,"hint":..} },
// merged by key. (card-template.md is a deprecated freeform escape hatch; report-sections.json
// is a deprecated alias of sections.json — both still honoured for back-compat.)
const SECTIONS_DEFAULT = [
  { key: 'next',          heading: 'Next step',          hint: 'the one next action — who, by when' },
  { key: 'gates',         heading: 'Gates',              hint: 'kill / scale criteria — name the honest metric to judge by, not vanity' },
  { key: 'metrics',       heading: 'Metrics',            hint: 'current honest readings' },
  { key: 'market',        heading: 'Market',             hint: 'who it is for; is paying demand proven?' },
  { key: 'facts',         heading: 'Facts & hypotheses', hint: 'what is known (fact) vs what is being tested (hypothesis)' },
  { key: 'decisions',     heading: 'Decisions',          hint: 'append-only log: decision · why · date' },
  { key: 'communication', heading: 'Communication',      hint: 'what has gone out externally vs what is still queued' },
  // Read, not scaffolded: a card has it when someone writes it (hub section add <slug> goal "..." --by <you> --set).
  { key: 'goal',          heading: 'Goal',               hint: 'what the track is for, in a line the summary quotes', scaffold: false },
  // On a fleet role's card: an entry quoting an escalation's "<date> · from <role> · id <id>" answers it (escalations.mjs).
  { key: 'owner-decisions', heading: 'Owner decisions',  hint: 'the owner\'s answers to escalations, each quoting the escalation\'s "<date> · from <role> · id <id>"', scaffold: false },
  // Written by hub reflect --accept, read into hub_context: the rules the project's head accepted.
  // Written by hub goal, read by hub now and hub plan: the one task (an epic) the project works toward.
  { key: 'goal',          heading: 'Goal',               hint: 'the task the project works toward, set by its head (hub goal); hub now hands out its parts first', scaffold: false },
  { key: 'laws',          heading: 'Laws',               hint: 'the rules the project\'s head accepted from its roles\' reflections (hub reflect --promote); never rotated out', scaffold: false },
];
export function sectionsConfig() {
  // `defaultHeading` survives the override: a card written before sections.json existed (or on a
  // node with another locale) carries the English heading, and a writer that only knows the local
  // one used to miss it and start a second section beside it (task maple-112). `aliases` is
  // for headings an instance DECLARES as the same section — never guessed, because a hand-written
  // section that merely looks similar may hold something else.
  const cfg = SECTIONS_DEFAULT.map(s => ({ ...s, defaultHeading: s.heading, aliases: [] }));
  for (const fname of ['sections.json', 'report-sections.json']) {   // report-sections.json = deprecated alias
    try {
      const f = path.join(HUB, fname);
      if (!fs.existsSync(f)) continue;
      const o = JSON.parse(fs.readFileSync(f, 'utf8'));
      for (const s of cfg) {
        const ov = o[s.key];
        if (typeof ov === 'string') s.heading = ov;
        else if (ov && typeof ov === 'object') {
          if (ov.heading) s.heading = ov.heading;
          if (ov.hint) s.hint = ov.hint;
          if (Array.isArray(ov.aliases)) s.aliases = ov.aliases.filter(x => typeof x === 'string' && x.trim()).map(x => x.trim());
        }
      }
      return cfg;   // first file found wins (sections.json preferred)
    } catch {}
  }
  return cfg;
}

/** Every heading that means section `key`, most preferred first: configured, default, aliases. */
export function sectionHeadings(key) {
  const s = sectionsConfig().find(x => x.key === key);
  if (!s) return [];
  const seen = new Set(), out = [];
  for (const h of [s.heading, s.defaultHeading, ...s.aliases]) {
    const k = h.toLowerCase();
    if (!seen.has(k)) { seen.add(k); out.push(h); }
  }
  return out;
}

export const headingRe = (heading) => new RegExp('^## ' + escRe(heading) + '[ \\t]*$', 'mi');
/** Is "## heading" in this text — case-insensitive, trailing blanks ignored, like every writer here. */
export function hasHeading(text, heading) { return headingRe(heading).test(String(text || '')); }

/** The heading section `key` actually lives under in THIS card, or the configured one to create. */
export function liveHeading(text, key) {
  const all = sectionHeadings(key);
  for (const h of all) {
    const m = headingRe(h).exec(String(text || ''));
    if (m) return m[0].slice(3).trim();
  }
  return all[0] || key;
}

export function cardScaffold() {
  try {
    const override = path.join(HUB, 'card-template.md');   // deprecated freeform escape hatch
    if (fs.existsSync(override)) { const t = fs.readFileSync(override, 'utf8').trim(); if (t) return t + '\n'; }
  } catch {}
  return sectionsConfig().filter(s => s.scaffold !== false).map(s => `## ${s.heading}\n\n<${s.hint}>\n`).join('\n');
}

// Create or update a project card from just (project, digest) — no folder needed.
// Unlike runSync (which reads a real git folder), this lets harvest/triage capture
// projects that are not a local checkout. Preserves hand-written frontmatter and a
// "## Facts" section; archives a changed digest to history.
/* Patch a digest instead of replacing it. A digest is typically two things braided together:
 * the owner's strategic frame ("NEW TRACK — lane A, gate #87 …") and a few lines of fact ("v17",
 * "156-item instrument"). The facts go stale in a week; the frame is not an agent's to rewrite.
 * hub_card_set replaced the whole text, so the agent who knew v17 had become v19 left the digest
 * alone rather than touch the frame — and hub_context kept handing the next session a four-month
 * old state (task maple-81). `replace: [{from, to}]` edits exactly the lines named;
 * `appendLine` adds one. A `from` that is not there is an ERROR, not a no-op: a patch that
 * silently changed nothing is how a digest stays wrong while its author believes it fixed. */
export function patchDigest(oldDigest, { replace = [], appendLine } = {}) {
  let text = String(oldDigest || '');
  if (!text.trim()) throw new Error('nothing to patch: the card has no digest yet — pass digest instead');
  const applied = [];
  for (const r of Array.isArray(replace) ? replace : []) {
    const from = String(r && r.from != null ? r.from : ''), to = String(r && r.to != null ? r.to : '');
    if (!from) throw new Error('replace: each item needs a non-empty `from`');
    const at = text.indexOf(from);
    if (at === -1) throw new Error(`replace: "${from.slice(0, 60)}" is not in the digest — nothing changed. The digest reads:\n${text}`);
    if (text.indexOf(from, at + 1) !== -1) throw new Error(`replace: "${from.slice(0, 60)}" occurs more than once in the digest — quote more of the line so the patch is unambiguous`);
    text = text.slice(0, at) + to + text.slice(at + from.length);
    applied.push({ from, to });
  }
  if (appendLine != null && String(appendLine).trim()) { text = text.replace(/\s*$/, '') + '\n' + String(appendLine).trim(); applied.push({ appendLine: String(appendLine).trim() }); }
  if (!applied.length) throw new Error('patch: pass replace: [{from, to}] and/or appendLine');
  return { text: text.trim(), applied };
}

/* ── Resources (infra/topology as cards) + typed relationship graph ──
 * A resource is a card under resources/<slug>.md — a host, vm, service, endpoint,
 * provider, component (a crate, a protocol, a CLI shared across projects), ... The type is an open
 * word, never checked against a list: any card with a `part_of` edge ties a task to that project.
 * Its STRUCTURED attributes live in frontmatter (type/address/os/provider/status); RELATIONSHIPS are typed frontmatter edges whose values are
 * [[wikilinks]] (runs_on / depends_on / deploys_to / part_of / exposes / connects).
 * The SAME edge mechanism reads project cards too (related: [[x]] etc.), so the graph
 * spans projects ↔ resources uniformly. Structure-first: facts go in fields, prose
 * only in ## Digest. Frontmatter is preserved verbatim by the card writer (no YAML dep —
 * a tiny key: value parser is enough; edges are any frontmatter value with [[links]]). */
export function resourcePath(name) { return path.join(RESOURCES, slugify(name) + '.md'); }
export function readResource(name) {
  const p = resourcePath(name);
  return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null;
}
export function extractLinks(value) {
  const re = /\[\[([^\]|]+)(?:\|[^\]]*)?\]\]/g; const out = []; let m;
  while ((m = re.exec(String(value)))) out.push(slugify(m[1]));
  return out;
}
export function parseFront(text) {            // frontmatter as ordered [{key,value}] (no YAML dep)
  const fm = cardFrontmatter(text); const out = [];
  if (!fm) return out;
  for (const line of fm.split('\n')) {
    const m = line.match(/^([A-Za-z0-9_-]+):\s?(.*)$/);
    if (m) out.push({ key: m[1], value: m[2] });
  }
  return out;
}
export function frontToText(pairs) {
  return pairs.length ? '---\n' + pairs.map(p => `${p.key}: ${p.value}`).join('\n') + '\n---\n' : '';
}

function listCards() {
  const out = [];
  for (const [dir, kind] of [[PROJ, 'project'], [RESOURCES, 'resource']]) {
    try { for (const f of fs.readdirSync(dir)) if (f.endsWith('.md')) out.push({ slug: f.replace(/\.md$/, ''), kind, file: path.join(dir, f) }); } catch {}
  }
  return out;
}

// The typed relationship graph across ALL cards. A frontmatter value containing
// [[links]] is an edge whose TYPE is the key (runs_on, depends_on, related, ...).
export function buildGraph() {
  const nodes = {}; const edges = [];
  for (const c of listCards()) {
    let text = ''; try { text = fs.readFileSync(c.file, 'utf8'); } catch {}
    const front = parseFront(text); const attrs = {};
    for (const p of front) attrs[p.key] = p.value;
    nodes[c.slug] = { slug: c.slug, kind: c.kind, type: attrs.type || c.kind, status: attrs.status || null, address: attrs.address || null };
    for (const p of front) for (const to of extractLinks(p.value)) edges.push({ from: c.slug, rel: p.key, to });
  }
  return { nodes, edges };
}
export const MOVED_MARK = '- … older entries moved to ';

/** Where else this name exists — the pointer a "no card" error owes its caller. */
export function namespaceHint(name) {
  const slug = slugify(name || '');
  const hints = [];
  try {
    if (fs.existsSync(resourcePath(slug)))
      hints.push(`"${slug}" IS a resource, not a project card — use hub_resource_get({slug:"${slug}"}) or hub_graph`);
  } catch {}
  try {
    const near = fs.readdirSync(PROJ).filter(f => f.endsWith('.md')).map(f => f.replace(/\.md$/, ''))
      .filter(s => s !== slug && (s.startsWith(slug) || slug.startsWith(s)));
    if (near.length) hints.push('did you mean: ' + near.join(', '));
  } catch {}
  hints.push('Otherwise hub_search("<keyword>") finds where it is discussed, and hub_sync in its folder creates the card');
  return hints.join('. ');
}

/* ── Scope layers: what belongs to a project, to the person, and to nobody but this machine ──
 * Everything the hub stores has so far belonged to a PROJECT. Two kinds of thing do not, and both
 * were being forced into a project card or left out entirely:
 *
 * THE OPERATOR. Facts and preferences about the human — rhythm, what framing works, what they will
 * not be asked about — belong to no project and change slower than any of them. That is a card
 * like any other (slug `operator`), so section writes, recall and search reach it for free; it is
 * simply not counted as a project, because it is not one.
 *
 * THE PRIVATE RECORD. Some entries must never leave the machine they were written on. The design
 * already named this the life braid (docs/narrative-layer.md): journal.life.jsonl, local, gitignored,
 * never mesh-synced. `private: true` on a report routes there and stamps the entry, so a later
 * reader can see what it is holding — an agent may read it to write the weekly chapter and must
 * never quote it into a synced file. The flag is the only way in: nothing is classified by guess.
 *
 * THE RULES. AGENTS.md is the constitution, and until now it was readable only by an agent that
 * happened to know the path and had file access. Reading it is plainly right; appending is the part
 * that needs a shape, so an amendment goes at the END, under one heading, dated and attributed —
 * never rewriting a line somebody else wrote. */
export const RESERVED_CARDS = new Set(['operator']);
