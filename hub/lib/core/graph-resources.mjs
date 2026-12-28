/**
 * graph-resources.mjs — resource cards and the typed links between cards.
 */
import fs from 'node:fs';
import path from 'node:path';
import { RESOURCES, now, slugify } from '../base/env.mjs';
import { assertPersonalPathAllowed, personalHere, personalPaths, isPersonalPath } from '../base/personal.mjs';
import { HUB } from '../base/env.mjs';
import { requireAuthor } from '../base/guard.mjs';
import { appendHistory, atomicWrite, digestOf, readDir, readText } from '../base/fs.mjs';
import {
  buildGraph, canonProject, cardFrontmatter, cardPath, cardPreservedSections, extractLinks, frontToText, parseFront, readCard, readResource,
  resourcePath,
} from './cards-read.mjs';
import { cardLogAppend, cardTrace, journalAppend } from './journal-write.mjs';

/** One `rel:slug` link, as the CLI and the tool take it: `depends_on:ledger`, or an object
 *  `{rel: [slug, ...]}`; several in an array. Returns `[{rel, target}]`. */
function parseCardLinks(link) {
  const out = [];
  const one = (rel, target) => {
    const r = String(rel).trim(), t = String(target).trim();
    if (!/^[A-Za-z0-9_-]+$/.test(r) || r === 'kind') throw new Error(`link relation "${r}": letters, digits, _ and - only, and not "kind" (hub_graph lists the relations in use)`);
    if (!t) throw new Error(`link ${r}: a target slug is needed (${r}:<slug>)`);
    out.push({ rel: r, target: t });
  };
  const eat = (x) => {
    if (x == null || x === '') return;
    if (Array.isArray(x)) { for (const y of x) eat(y); return; }
    if (typeof x === 'object') { for (const [rel, ts] of Object.entries(x)) for (const t of [].concat(ts)) one(rel, t); return; }
    const m = String(x).match(/^([A-Za-z0-9_-]+)[:=](.+)$/);
    if (!m) throw new Error(`link expects <rel>:<slug> (depends_on:ledger), got: ${x}`);
    for (const t of m[2].split(',')) if (t.trim()) one(m[1], t);
  };
  eat(link);
  return out;
}

/* ── hub card link: a typed edge on a PROJECT card ──
 *
 * `hub resource set --link rel:slug` writes the edges of a resource card; the graph reads the
 * frontmatter of project cards as well (buildGraph), but nothing wrote an edge there, and most
 * project cards have no frontmatter at all. A project that depends on another is exactly the fact
 * the external review reads, so it needs a verb. The block is made if the card has none,
 * targets are unioned with what the relation already holds, and everything outside the block —
 * the title, the meta lines, every section — is left byte for byte. A target that is neither a
 * project card (an alias counts) nor a resource card is refused: an edge to a typo is not in the
 * graph, and nothing would ever say so. */
export function runCardLink(a = {}) {
  const by = requireAuthor(a.by, 'by');
  const pname = a.project || a.name;
  if (!pname) throw new Error('project required: hub card link <project> <rel>:<slug> --by <you>');
  const slug = canonProject(pname);
  const prev = readCard(slug);
  if (prev == null) throw new Error(`no project card "${slug}": a link is written on an existing project card (hub card ${slug} -m "<digest>" --by <you> makes one)`);
  const links = parseCardLinks(a.link ?? a.links ?? a.edges);
  if (!links.length) throw new Error('link required: <rel>:<slug>, e.g. hub card link ' + slug + ' depends_on:<project> --by <you>');
  const want = new Map();                      // rel -> [target slug, in the order given]
  for (const { rel, target } of links) {
    const t = slugify(target), c = canonProject(t);
    const known = fs.existsSync(cardPath(c)) ? c : fs.existsSync(resourcePath(t)) ? t : null;
    if (!known) throw new Error(`unknown link target "${target}": there is no project card and no resource card of that slug, so the edge would point at nothing (hub resource list, hub cards)`);
    if (known === slug) throw new Error(`${slug} cannot be linked to itself`);
    const list = want.get(rel) || want.set(rel, []).get(rel);
    if (!list.includes(known)) list.push(known);
  }
  const fm = cardFrontmatter(prev);
  const lines = fm ? fm.split('\n').slice(0, -1) : ['---', '---'];   // fm ends in a newline: drop the empty tail
  const close = lines.length - 1;
  const body = [...lines.slice(1, close)];
  const added = [];
  for (const [rel, targets] of want) {
    const at = body.findIndex(l => new RegExp(`^${rel}:`).test(l));
    const have = new Set(at === -1 ? [] : extractLinks(body[at].replace(/^[^:]*:\s?/, '')));
    const fresh = targets.filter(x => !have.has(x));
    if (!fresh.length) continue;
    const text = fresh.map(x => `[[${x}]]`).join(', ');
    if (at === -1) body.push(`${rel}: ${text}`);
    else {
      const cur = body[at].replace(/\s+$/, '');
      body[at] = /^[^:]*:\s*$/.test(cur) ? `${rel}: ${text}` : `${cur}, ${text}`;
    }
    for (const x of fresh) added.push({ rel, to: x });
  }
  if (!added.length) return { ok: true, project: slug, card: cardPath(slug), unchanged: true, added: [] };
  const next = ['---', ...body, '---'].join('\n') + '\n' + prev.slice(fm.length);
  atomicWrite(cardPath(slug), next);
  cardLogAppend({ ts: now(), project: slug, agent: by, kind: 'note',
    text: ('card link: ' + added.map(x => `${x.rel} → ${x.to}`).join(', ')).slice(0, 160),
    card: cardTrace(prev, next, ['frontmatter'], 'link') });
  return { ok: true, project: slug, card: cardPath(slug), added };
}

// Create/update a resource card. Structured attrs (type/address/os/provider/status) and
// typed edges (a.edges = {rel:[slug,...]}) land in frontmatter; edges UNION with existing
// targets (append-friendly). Body = one-line ## Digest + any hand sections, preserved.
export function runResourceSet(a) {
  const author = requireAuthor(a.by, 'by');
  const name = a.slug || a.name || a.resource;
  if (!name) throw new Error('resource slug required');
  const slug = slugify(name);
  assertPersonalPathAllowed(HUB, `resources/${slug}.md`);
  const prev = readResource(name);
  const pairs = parseFront(prev);
  const set = (k, v) => { const p = pairs.find(x => x.key === k); if (p) p.value = v; else pairs.push({ key: k, value: v }); };
  if (!pairs.find(p => p.key === 'kind')) pairs.unshift({ key: 'kind', value: 'resource' });
  for (const [k, v] of [['type', a.type], ['address', a.address], ['os', a.os], ['provider', a.provider], ['status', a.status]])
    if (v != null && v !== '') set(k, String(v));
  /* Open attributes: a role card needs repo / base / plan / idle_min, which no fixed list could
   * anticipate. One line per key in the frontmatter, the same place the fixed ones live, so a
   * reader (and grep) sees every attribute of the card in one block. An empty value removes the
   * key. `kind` is the card class, not an attribute, and a value may not break the line it sits
   * on — the frontmatter is parsed one line per key. */
  if (a.attrs && typeof a.attrs === 'object') {
    for (const [k, v] of Object.entries(a.attrs)) {
      if (!/^[a-z][a-z0-9_]{0,39}$/.test(k) || k === 'kind') throw new Error(`attribute name "${k}" — lowercase letters, digits and _ only, and not "kind"`);
      const val = v == null ? '' : String(v);
      if (/[\r\n]/.test(val)) throw new Error(`attribute ${k}: one line only`);
      if (val === '') { const i = pairs.findIndex(p => p.key === k); if (i !== -1) pairs.splice(i, 1); }
      else set(k, val);
    }
  }
  if (a.edges) for (const rel of Object.keys(a.edges)) {
    const targets = new Set(extractLinks((pairs.find(p => p.key === rel) || {}).value || ''));
    for (const t of a.edges[rel]) targets.add(slugify(t));
    set(rel, [...targets].map(s => `[[${s}]]`).join(', '));
  }
  const oldDigest = prev ? digestOf(prev) : null;
  const digest = (a.digest != null && String(a.digest).trim()) || oldDigest || '<what this is, in one line>';
  if (prev && oldDigest && a.digest != null && String(a.digest).trim() && String(a.digest).trim() !== oldDigest) {
    appendHistory('resource-' + slug, `\n---\n### until ${now()} (resource set by ${author})\n${oldDigest}\n`);
  }
  const preserved = cardPreservedSections(prev, new Set(['## Digest']));
  const card = frontToText(pairs) +
    `# ${name}\n\n` +
    `- slug: ${slug}\n- set: ${now()} by ${author}\n\n` +
    `## Digest\n\n${digest}\n\n` +
    (preserved ? preserved + '\n' : '');
  // A set that changes nothing is not an event. The same resource was "set" twice in ten hours
  // with byte-identical content, and both lines sat in the next agent's hub_whatsnew where two
  // real entries were (task maple-83). Compared with the set-stamp masked, because that is
  // the only line this write would have changed; the file is left alone too, so the mesh does not
  // carry a commit whose whole content is a new timestamp.
  const stripStamp = (s) => String(s || '').replace(/^- set: .*$/m, '- set: <stamp>');
  if (prev && stripStamp(card) === stripStamp(prev)) return { ok: true, resource: slug, card: resourcePath(name), unchanged: true };
  fs.mkdirSync(RESOURCES, { recursive: true });
  atomicWrite(resourcePath(name), card);
  journalAppend({ ts: now(), project: slug, agent: author, kind: 'resource', text: 'resource set: ' + slug });
  return { ok: true, resource: slug, card: resourcePath(name) };
}

export function runResourceList(a = {}) {
  const out = [];
  for (const f of readDir(RESOURCES)) {
    if (!f.endsWith('.md')) continue;
    const attrs = {}; for (const p of parseFront(readText(path.join(RESOURCES, f)) ?? '')) attrs[p.key] = p.value;
    if (a.type && attrs.type !== a.type) continue;
    out.push({ slug: f.replace(/\.md$/, ''), type: attrs.type || 'resource', status: attrs.status || null, address: attrs.address || null });
  }
  out.sort((x, y) => (x.slug < y.slug ? -1 : 1));
  return { count: out.length, resources: out };
}

export function runResourceGet(a) {
  const name = a.slug || a.resource;
  const card = readResource(name);
  if (!card) throw new Error('no resource: ' + name + ' (create with: hub resource set ' + slugify(name || '') + ')');
  const slug = slugify(name);
  const g = buildGraph();
  return { card, out: g.edges.filter(e => e.from === slug), in: g.edges.filter(e => e.to === slug) };
}

export function runGraph(a = {}) {
  const g = buildGraph();
  let edges = g.edges;
  if (a.project) { const s = slugify(a.project); edges = edges.filter(e => e.from === s || e.to === s); }
  if (a.type) edges = edges.filter(e => (g.nodes[e.from] && g.nodes[e.from].type === a.type) || (g.nodes[e.to] && g.nodes[e.to].type === a.type));
  const dangling = g.edges.filter(e => !g.nodes[e.to]);
  return { nodes: g.nodes, edges, dangling };
}
