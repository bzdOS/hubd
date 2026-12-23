// cli/cards.mjs — project and resource cards, sections, the graph, absorbing another hub.
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runAbsorb } from '../absorb.mjs';
import { runCardsCompact, runCardsMergeSections, runCardsMerge } from '../cards.mjs';
import { cardPath, sectionsConfig } from '../core/cards-read.mjs';
import { conflictedFiles, resolveCardConflicts } from '../conflicts.mjs';
import { replaceFile } from '../base/fs.mjs';
import { runCardLink, runResourceSet, runResourceList, runResourceGet, runGraph } from '../core/graph-resources.mjs';
import { runCardShow, runCardSet, runSectionAdd } from '../core/cards-commands.mjs';
import { HUB } from '../base/env.mjs';
import { removeCardDriver, CARD_DRIVER, installCardDriver, CARD_ATTRS } from '../cardmerge.mjs';
import { removeStateDriver, STATE_DRIVER, installStateDriver, STATE_ATTRS } from '../statemerge.mjs';
import { command } from './registry.mjs';
import { positionals, die, getFlag, args, done, getFlags, authorOrDie, pad } from './args.mjs';

const __filename = fileURLToPath(new URL('../../cli.mjs', import.meta.url));   // the command's own file, as a user and a git hook call it

// absorb: fold a hub base written in isolation into this one, as a new node. Dry run by default —
// the plan (id map, unread queue blocks, cards kept aside) is the thing to read before --apply.
command('absorb', () => {
  let pos;
  try { pos = positionals(1, { values: ['--as', '--by'], booleans: ['--apply', '--force', '--json'] }); } catch (e) { die(e.message); }
  if (!pos[0]) die('usage: hub absorb <dir> --as <node-label> [--apply --by <you>] [--force] [--json]');
  let r;
  try { r = runAbsorb({ from: pos[0], as: getFlag('--as'), by: getFlag('--by') || process.env.HUBD_AGENT || null, apply: args.includes('--apply'), force: args.includes('--force') }); }
  catch (e) { die(e.message); }
  if (args.includes('--json')) { console.log(JSON.stringify(r, null, 1)); done(0); }
  console.log((r.apply ? 'Absorbed ' : 'Would absorb ') + r.from + ' as node ' + r.as + (r.apply ? '' : '  (dry run - add --apply --by <you>)'));
  for (const w of r.warnings) console.log('  WARNING forced past: ' + w);
  console.log('  tasks:    ' + r.tasks.added + ' added in ' + r.tasks.events + ' event(s) from ' + (r.tasks.files.join(', ') || 'no file') +
    (r.apply ? '  -> ' + r.tasksVisible + ' visible after fold' : ''));
  const ids = Object.entries(r.tasks.idMap);
  if (ids.length) console.log('  ids:      ' + ids.slice(0, 6).map(([o, n]) => o + ' -> ' + n).join(', ') + (ids.length > 6 ? ', ... (' + ids.length + ' total, all in the manifest)' : ''));
  console.log('  journal:  ' + r.journal.entries + ' entr(y/ies) from ' + (r.journal.files.join(', ') || 'no file'));
  if (r.usage.entries) console.log('  usage:    ' + r.usage.entries + ' entr(y/ies)');
  if (r.cardLog && r.cardLog.entries) console.log('  card log: ' + r.cardLog.entries + ' entr(y/ies)');
  if (r.malformed) console.log('  malformed lines dropped: ' + r.malformed);
  console.log('  queues:   ' + r.queues.length + ' file(s) kept under absorbed/' + r.as + '/queues/ - never re-delivered');
  for (const u of r.unread) console.log('    UNREAD  ' + u.file + ': ' + u.blocks + ' block(s), ' + u.bytes + ' B' + (u.everRead ? '' : ' (never had a reader here)') + '  -> re-send on purpose if it still matters');
  for (const c of r.cards) console.log('  card      ' + c.slug + ' -> ' + c.kept + (c.kept.startsWith('absorbed/') ? '  (slug exists here; fold the digest by hand)' : ''));
  for (const c of r.resources) console.log('  resource  ' + c.slug + ' -> ' + c.kept);
  if (r.skipped.length) console.log('  not absorbed (node-local or generated): ' + r.skipped.join(', '));
  console.log((r.apply ? 'Wrote ' : 'Would write ') + r.writes.length + ' new file(s); nothing here is rewritten.' +
    (r.apply ? ' Next mesh-sync carries them to every peer. Move the source away so nothing falls back to it.' : ''));
  done(0);
});

// cards compact: bring cards that grew before the cap existed back under it. Dry by default.
command('cards', () => args[1] === 'compact', () => {
  const apply = args.includes('--apply');
  const by = getFlag('--by') || process.env.HUBD_AGENT || null;
  if (apply && !by) die('--by required to apply (or set HUBD_AGENT): the move is journaled.');
  const r = runCardsCompact({ apply, by });
  console.log((apply ? 'Compacted' : 'Would compact') + ' against ' + r.limits.sectionBytes + 'B per section' +
    (apply ? '' : '  (dry run — add --apply --by <you>)'));
  if (!r.cards.length) { console.log('  every card is already inside the limit.'); done(0); }
  for (const c of r.cards) {
    if (c.skipped) { console.log('  skip  ' + c.slug + ': ' + c.skipped); continue; }
    console.log('  ' + c.slug + ': ' + c.before + 'B' + (c.after != null ? ' -> ' + c.after + 'B' : ''));
    for (const s of (c.moved || c.sections)) {
      console.log('      ' + (s.section || '') + ': ' + (s.entries != null
        ? s.entries + ' oldest entr(y/ies), ' + s.bytes + 'B moved to projects/history/' + c.slug + '/'
        : s.bytes + 'B, ' + s.over + 'B over — oldest entries would move to projects/history/' + c.slug + '/'));
    }
  }
  console.log(apply
    ? 'Nothing was deleted: every moved entry is in projects/history/<slug>/, which syncs with the mesh.'
    : 'Nothing written. The overflow would be MOVED to history, never dropped — FACT:/HYPO:/COMM: live only in the card.');
  done(0);
});

// cards merge-sections: fold doubled sections (same heading twice, or one key under two locales)
// into the live one. Dry by default.
command('cards', () => args[1] === 'merge-sections', () => {
  const apply = args.includes('--apply');
  const by = getFlag('--by') || process.env.HUBD_AGENT || null;
  if (apply && !by) die('--by required to apply (or set HUBD_AGENT): the merge is journaled.');
  const r = runCardsMergeSections({ apply, by });
  if (!r.cards.length) { console.log('No card holds a section twice.'); done(0); }
  const what = (i) => i.key ? `${i.key}: ${i.headings.map(h => '## ' + h).join(' + ')}` : `## ${i.heading} x${i.count}`;
  for (const c of r.cards) {
    console.log('  ' + c.slug + ': ' + c.issues.map(what).join('; ') + (c.skipped ? '  — skipped: ' + c.skipped : ''));
    for (const m of (c.merged || [])) console.log('      → ## ' + m.section + ' (' + m.mode + ')');
  }
  console.log(apply
    ? 'Merged. Lists were concatenated in file order; a second next step went to projects/history/<slug>/, never dropped.'
    : 'Nothing written (dry run — add --apply --by <you>). Lists would be concatenated into the section writers reach; a second next step would move to history.');
  done(0);
});

// cards merge: merge two project cards that describe the same project under different slugs.
// Creates an alias b → a in project-aliases.json; archives b.md to projects/history/.
// Dry by default.
command('cards', () => args[1] === 'merge', () => {
  const from = args[2];  // the duplicate slug to fold
  const into = args[3];  // the canonical slug to keep
  if (!from || !into) die('cards merge <duplicate> <canonical> [--apply --by <you>]: folds <duplicate>.md into <canonical>.md');
  const apply = args.includes('--apply');
  const by = getFlag('--by') || process.env.HUBD_AGENT || null;
  if (apply && !by) die('--by required to apply (or set HUBD_AGENT): the merge is journaled.');
  const r = runCardsMerge({ from, into, apply, by });
  console.log(`  ${from}.md → ${into}.md  (alias created${r.aliasExisted ? ' — was already aliased' : ''})`);
  for (const s of r.sections) console.log(`      ${s.heading}: ${s.count} line(s) ${s.moved ? 'moved' : 'in destination already, skipped'}`);
  console.log(r.applied
    ? `Merged. ${from} is now an alias of ${into} and ${from}.md has been archived to projects/history/.`
    : 'Nothing written (dry run — add --apply --by <you>).');
  done(0);
});

command('card', () => args[1] === 'resolve', () => {
  const targets = args.slice(2).filter(a => !a.startsWith('-'));
  const files = targets.length
    ? targets.map(t => (t.includes('/') || t.endsWith('.md') ? path.resolve(t) : cardPath(t)))
    // Cards and resources only: a queue conflict wants block union with theirs appended, which is
    // `hub queue resolve`. Running the card resolver over one would union its LISTS and leave the
    // message blocks alone, which is not a resolution of anything.
    : conflictedFiles().filter(c => c.kind !== 'queue').map(c => c.file);
  if (!files.length) { console.log('No conflicted cards.'); done(0); }
  let left = 0, touched = 0;
  for (const f of files) {
    let text;
    try { text = fs.readFileSync(f, 'utf8'); } catch { console.log('  skip  ' + f + ' (unreadable)'); continue; }
    const r = resolveCardConflicts(text);
    if (!r.resolved && !r.unresolved.length) { console.log('  clean ' + path.basename(f)); continue; }
    if (r.resolved) { replaceFile(f, r.text); touched++; }
    console.log('  ' + path.basename(f) + ': ' + r.resolved + ' list hunk(s) unioned' +
      (r.unresolved.length ? ', ' + r.unresolved.length + ' left for you' : ''));
    for (const u of r.unresolved) {
      left++;
      console.log('      still conflicted in "' + u.section + '" (' + u.ours + ' line(s) vs ' + u.theirs + ') - prose, not a list');
    }
  }
  console.log(touched ? 'Rewrote ' + touched + ' card(s). Review, then commit.' : 'Nothing rewritten.');
  if (left) console.log('note: ' + left + ' hunk(s) need a human — hubd will not pick which side replaces the other.');
  done(left ? 1 : 0);
});

/* card show: a card read back, so a script reads a section through hubd rather than cutting it out
 * of the file. One section prints its body alone and exits 1 when the card does not hold it. */
/* `hub card link <project> <rel>:<slug> [<rel>:<slug> ...] --by <you>` — a typed edge on a project card
 * (depends_on:<project> is what the cross-project review reads); the rest of the card is left as it was. */
command('card', () => args[1] === 'link', () => {
  const LU = 'Usage: hub card link <project> <rel>:<slug>[,<slug>] [<rel>:<slug> ...] --by <you> [--json]   (e.g. hub card link relay depends_on:ledger --by <you>)';
  let pos; try { pos = positionals(2, { values: ['--link', '--by'], booleans: ['--json'] }); } catch (e) { die(e.message + '\n' + LU); }
  const [project, ...links] = pos;
  if (!project) die(LU);
  const more = getFlags('--link');
  let r; try { r = runCardLink({ project, link: [...links, ...more], by: authorOrDie('--by') }); } catch (e) { die(e.message + '\n' + LU); }
  if (args.includes('--json')) { console.log(JSON.stringify(r)); done(0); }
  console.log(r.unchanged ? `${r.project}: already linked, nothing changed`
    : `${r.project}: linked ${r.added.map(x => `${x.rel} → ${x.to}`).join(', ')}  (${r.card})`);
  done(0);
});

command('card', () => args[1] === 'show', () => {
  let pos;
  try { pos = positionals(2, { values: ['--section'], booleans: ['--json'] }); } catch (e) { die(e.message); }
  if (pos.length !== 1) die('Usage: hub card show <slug> [--section <heading|key>] [--json]');
  const section = getFlag('--section');
  if (section === true) die('--section needs a heading, or a section key from hub sections');
  const json = args.includes('--json');
  const r = runCardShow({ project: pos[0], section: section ?? undefined });
  if (section == null) {
    if (json) { console.log(JSON.stringify({ project: r.project, file: r.file, preamble: r.preamble, sections: r.sections })); done(0); }
    process.stdout.write(r.text.endsWith('\n') ? r.text : r.text + '\n');
    done(0);
  }
  if (r.repeated > 1) console.error(`note: ${r.project} holds ${r.repeated} sections "## ${r.heading}"; this is the first — hub cards merge-sections folds them`);
  if (json) console.log(JSON.stringify({ project: r.project, file: r.file, section: r.section, heading: r.heading, body: r.body }));
  else if (r.body !== null) { if (r.body) console.log(r.body); }
  else console.error(`no section "## ${r.heading}" in ${r.file}`);
  done(r.body === null ? 1 : 0);
});

// card merge-driver: merge cards by ## section on this node (hub/lib/cardmerge.mjs says why), and
// the files one node rewrites whole by their time (hub/lib/statemerge.mjs).
command('card', () => args[1] === 'merge-driver', () => {
  const rel = (f) => path.relative(HUB, f);
  const scripts = path.join(path.dirname(__filename), '..', 'scripts');
  try {
    if (args.includes('--remove')) {
      const c = removeCardDriver(HUB), s = removeStateDriver(HUB);
      console.log(c.had ? 'Card merge driver removed from ' + HUB + '; the hub\'s own .gitattributes decides how cards merge here.'
        : 'No card merge driver installed in ' + HUB + '.');
      console.log(s.had ? 'State file merge driver removed from ' + HUB + '; git\'s text merge decides how they merge here.'
        : 'No state file merge driver installed in ' + HUB + '.');
      done(0);
    }
    const drivers = [
      ['Card merge driver', CARD_DRIVER, installCardDriver(HUB, { script: path.join(scripts, 'card-merge.mjs') }), CARD_ATTRS],
      ['State file merge driver', STATE_DRIVER, installStateDriver(HUB, { script: path.join(scripts, 'state-merge.mjs') }), STATE_ATTRS],
    ];
    for (const [what, name, r, attrs] of drivers) {
      console.log(what + (r.was === r.driver ? ' already installed in ' : r.was ? ' repointed in ' : ' installed in ') + HUB);
      for (const a of attrs) console.log('  ' + rel(r.attrFile) + (r.added.includes(a) ? '   + ' : '   has ') + a);
      console.log('  git config           merge.' + name + '.driver = ' + r.driver);
      if (r.was && r.was !== r.driver) console.log('  (was: ' + r.was + ')');
    }
  } catch (e) { die(e.message); }
  console.log('This node only: nothing here travels with the mesh, so run it on every node that syncs.');
  console.log('Different ## sections changed on two nodes now merge cleanly. One section changed on both keeps');
  console.log('both versions under a marker line for a person to review. A snapshot, presence, sense or read-mark');
  console.log('file rewritten on both sides takes the version with the later time. If node or hubd moves, cards');
  console.log('fall back to a union merge and those files to the side git calls ours, until this is run again.');
  done(0);
});

command('card', () => {
  const slug = args[1] && !args[1].startsWith('-') ? args[1] : null;
  if (!slug) die('Usage: hub card <slug> -m "<digest>"  |  hub card resolve [slug...]');
  const digest = getFlag('-m') || getFlag('--digest');
  // Patch instead of replace: --replace "<old>" --with "<new>" (repeatable, paired in order) and
  // --append-line "<line>" edit only what is named and leave the rest of the digest byte-for-byte.
  const froms = [], tos = [];
  for (let i = 2; i < args.length; i++) {
    if (args[i] === '--replace' && typeof args[i + 1] === 'string') froms.push(args[++i]);
    else if (args[i] === '--with' && typeof args[i + 1] === 'string') tos.push(args[++i]);
  }
  if (froms.length !== tos.length) die(`--replace and --with come in pairs (${froms.length} --replace, ${tos.length} --with)`);
  const appendLine = getFlag('--append-line');
  const patching = froms.length || typeof appendLine === 'string';
  if (!patching && (!digest || typeof digest !== 'string')) die('Usage: hub card <slug> -m "<digest>"\n       hub card <slug> --replace "<old>" --with "<new>" [--replace ... --with ...] [--append-line "<line>"]');
  const by = authorOrDie('--by');
  let res;
  try {
    res = runCardSet(patching
      ? { project: slug, by, replace: froms.map((from, i) => ({ from, to: tos[i] })), appendLine: typeof appendLine === 'string' ? appendLine : undefined }
      : { project: slug, digest, by });
  } catch (e) { die(e.message); }
  console.log(`Card ${res.patched ? 'patched' : 'set'}: ${res.project} → ${res.card}`);
  if (res.patched) console.log(res.digest.split('\n').map(l => '  ' + l).join('\n'));
  done(0);
});

command(['resource', 'res'], () => {
  const sub = args[1];
  if (sub === 'set') {
    const slug = args[2] && !args[2].startsWith('-') ? args[2] : null;
    if (!slug) die('Usage: hub resource set <slug> [-m "<note>"] [--type host] [--addr <ip/url>] [--os <o>] [--provider <p>] [--status live] [--link <rel>:<slug> ...] [--attr <key>=<value> ...]');
    const edges = {};                                    // --link rel:slug  (rel = runs_on|depends_on|deploys_to|part_of|exposes|connects|...)
    for (const l of getFlags('--link')) {
      const mm = String(l).match(/^([A-Za-z0-9_-]+)[:=](.+)$/);
      if (mm) (edges[mm[1]] = edges[mm[1]] || []).push(mm[2]);
      else die('--link expects <rel>:<slug>, got: ' + l);
    }
    // --attr key=value, repeatable; not comma-split like --link, a value may hold a comma
    const attrs = {};
    for (let i = 0; i < args.length; i++) {
      if (args[i] !== '--attr') continue;
      const mm = String(args[i + 1] ?? '').match(/^([^=]+)=(.*)$/);
      if (!mm) die('--attr expects <key>=<value> (empty value removes the key), got: ' + (args[i + 1] ?? ''));
      attrs[mm[1]] = mm[2];
    }
    let res; try { res = runResourceSet({
      slug, type: getFlag('--type'), address: getFlag('--addr') || getFlag('--address'),
      os: getFlag('--os'), provider: getFlag('--provider'), status: getFlag('--status'),
      digest: (typeof (getFlag('-m') || getFlag('--digest')) === 'string') ? (getFlag('-m') || getFlag('--digest')) : null,
      edges, attrs, by: authorOrDie('--by'),
    }); } catch (e) { die(e.message); }
    console.log(`Resource set: ${res.resource} → ${res.card}`);
  } else if (sub === 'list') {
    const data = runResourceList({ type: (typeof getFlag('--type') === 'string') ? getFlag('--type') : undefined });
    for (const r of data.resources) console.log(`  ${pad(r.slug, 22)}${pad(r.type, 11)}${pad(r.status || '·', 9)}${r.address || ''}`);
    console.log(`(${data.count} resources)`);
  } else if (sub === 'get') {
    const slug = args[2];
    if (!slug || slug.startsWith('-')) die('Usage: hub resource get <slug>');
    const data = runResourceGet({ slug });
    process.stdout.write(data.card.endsWith('\n') ? data.card : data.card + '\n');
    if (data.out.length) { console.log('→ out:'); for (const e of data.out) console.log(`   ${e.rel} → ${e.to}`); }
    if (data.in.length) { console.log('← in:'); for (const e of data.in) console.log(`   ${e.from} —${e.rel}→`); }
  } else {
    die('resource subcommands: set, list, get');
  }
  done(0);
});

command('graph', () => {
  const pf = getFlag('-p') || getFlag('--project');
  const data = runGraph({
    project: (typeof pf === 'string') ? pf : undefined,
    type: (typeof getFlag('--type') === 'string') ? getFlag('--type') : undefined,
  });
  const label = (s) => {
    const n = data.nodes[s];
    if (!n) return s + ' ⚠missing';
    const meta = [n.type && n.type !== 'project' ? n.type : null, n.address].filter(Boolean).join('·');
    return s + (meta ? ` (${meta})` : '');
  };
  const byFrom = {};
  for (const e of data.edges) (byFrom[e.from] = byFrom[e.from] || []).push(e);
  const froms = Object.keys(byFrom).sort();
  if (!froms.length) console.log('(no relationships yet — add edges in card frontmatter, e.g. runs_on: [[vm1]], or: hub resource set vm1 --link runs_on:hubd)');
  for (const f of froms) {
    console.log(label(f));
    for (const e of byFrom[f]) console.log(`  └─ ${e.rel} → ${label(e.to)}`);
  }
  if (data.dangling.length) {
    console.log('\n⚠ dangling (target has no card — create it or it stays a note):');
    for (const d of data.dangling) console.log(`  ${d.from} —${d.rel}→ ${d.to}`);
  }
  done(0);
});

command('section', () => {
  // `hub section add <proj> <section> "<text>"` — one line into one section, everything else
  // in the card untouched. Sits next to `hub sections` (which lists the vocabulary).
  const SU = 'Usage: hub section add <project> <section> "<text>" --by <you> [--src <where it came from>] [--set]';
  if (args[1] !== 'add') die(SU);
  let pos; try { pos = positionals(2, { values: ['--by', '--src'], booleans: ['--set'] }); } catch (e) { die(e.message + '\n' + SU); }
  const [project, section, text] = pos;
  if (!project || !section || !text) die(SU);
  if (pos.length > 3) die(`unexpected extra argument ${JSON.stringify(pos[3].slice(0, 40))} — quote the text as one argument.\n${SU}`);
  const src = getFlag('--src');
  let r;
  try {
    r = runSectionAdd({ project, section, text, by: authorOrDie('--by'),
      provenance: typeof src === 'string' ? src : undefined, mode: args.includes('--set') ? 'set' : 'append' });
  } catch (e) { die(e.message); }
  console.log(`${r.project} → ## ${r.section}${r.created ? '  (section created — check the name if you expected it to exist)' : ''}`);
  done(0);
});

command('sections', () => {
  console.log('section key      heading   (single source for card scaffold + report routing)');
  for (const s of sectionsConfig()) console.log('  ' + pad(s.key, 16) + s.heading + (s.scaffold === false ? '   (not in new cards; written when needed)' : ''));
  console.log('\nlocalise in ONE file → HUB/sections.json  (merged by key onto the defaults)');
  console.log('  e.g. { "decisions": "<your heading>", "next": {"heading":"...","hint":"..."} }');
  done(0);
});
