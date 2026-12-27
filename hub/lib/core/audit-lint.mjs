/**
 * audit-lint.mjs — the hub against its rules.
 */
import fs from 'node:fs';
import path from 'node:path';
import { looksLikeDefect } from '../defect.mjs';
import { HUB, JOURNAL_NODE, now, slugify } from '../base/env.mjs';
import { findProjectDuplicates, headingFor, isPlaceholder, liveHeading, projectCards, sectionBody } from './cards-read.mjs';
import { lawFor, lawsLimit, ownerRoles, projectLaws, roleRegistry, rulesConfig } from './rules-read.mjs';
import { envObservations } from './env-checks.mjs';
import { loadPresence, presenceAlive, presenceSnapshots } from './presence-presence.mjs';
import { loadTasks } from './tasks-store.mjs';
import { pausePhrases } from './tasks-fields.mjs';
import { standing } from './views-next.mjs';
import { adjacencyContext, reviewRulers, reviewState, taskAdjacency } from './tasks-review-state.mjs';
import { cardLimits } from './cards-edit.mjs';
import { readList, readObject } from '../base/fs.mjs';

/**
 * Every rule that CAN be checked, checked. Read-only, never throws, never files anything.
 * A lint appears in `findings` whether or not it is enforced; `enforced` says which ones the
 * instance opted into, so "we have a rule about that" and "the rule bites" stay distinguishable.
 */
/** The patterns of a `private` value (a regex string or a list of them) that compile, as the
 *  sensor compiles them: an invalid one is dropped there, so it must not count as declared here. */
export function validPatterns(p) {
  return (Array.isArray(p) ? p : [p]).filter(x => {
    if (typeof x !== 'string' || !x) return false;
    try { new RegExp(x, 'i'); return true; } catch { return false; }
  });
}
/** Whether the hub-wide private patterns (sense.json -> private) hold at least one that compiles. */
export function privatePatternsDeclared() {
  return validPatterns(readObject(path.join(HUB, 'sense.json'), {}).private).length > 0;
}

/* Two readers of one work queue, seen two ways.
 *   cursor  two live waiters on ONE cursor on this node. queueWait records it the moment the second
 *           one starts and clears it once one is left, so it is true now: each message goes to one
 *           of them at random, and each thinks it saw the whole queue.
 *   nodes   one role alive on two nodes at once. Every node keeps its own cursors, so there BOTH
 *           receive every message and both act on it — an orphaned session on a second node once
 *           undid a worker's tree for ten hours this way.
 * Broadcast roles (subscriber-roles.json) and owner roles have many readers by design. With a role
 * registry, only declared roles count: a free-form presence `role` is not necessarily a queue. */
export function queueReaderConflicts() {
  const out = [];
  for (const role of ((envObservations()['cursor-conflict'] || {}).values || [])) out.push({ role: String(role), how: 'cursor', nodes: [JOURNAL_NODE] });
  const skip = new Set(ownerRoles());
  for (const dir of new Set([HUB, process.env.HUBD_TEAM_DIR].filter(Boolean))) {
    for (const r of readList(path.join(dir, 'subscriber-roles.json'))) skip.add(r);
  }
  const roster = roleRegistry();
  const nowMs = Date.now();
  const byRole = new Map();
  const add = (p, node) => {
    if (!p || !p.agent || !node || !presenceAlive(p, nowMs)) return;
    const role = p.role || p.agent;
    if (skip.has(role) || (roster.size && !roster.has(slugify(role)))) return;
    (byRole.get(role) || byRole.set(role, new Set()).get(role)).add(node);
  };
  for (const p of loadPresence()) add(p, p.node || JOURNAL_NODE);
  for (const sn of presenceSnapshots()) for (const p of sn.agents) add(p, sn.node);
  for (const [role, nodes] of byRole) {
    if (nodes.size > 1 && !out.some(o => o.role === role)) out.push({ role, how: 'nodes', nodes: [...nodes].sort() });
  }
  return out;
}
export function readerConflictText(c) {
  return c.how === 'cursor'
    ? { what: `two live sessions wait on the work queue "${c.role}" through one cursor — each message reaches only one of them, and neither knows`,
        fix: `stop one of them, or give each its own cursor: declare "${c.role}" in subscriber-roles.json (a broadcast) and start each with its own HUBD_SUBSCRIBER` }
    : { what: `the role "${c.role}" is alive on ${c.nodes.length} nodes at once (${c.nodes.join(', ')}) — each node has its own cursor, so every order to it is carried out ${c.nodes.length} times`,
        fix: `stop the session that should not be running (hub presence --role ${c.role} shows both), or declare "${c.role}" a broadcast in subscriber-roles.json if it is meant to have many readers` };
}

export function runLint(a = {}) {
  const { strict, money } = rulesConfig();
  const findings = [];
  const notes = [];
  const gatesHeading = headingFor('gates');
  const restrict = Array.isArray(a.projects) ? a.projects.map(slugify) : null;

  // A declared law that the engine can only check approximately says so here, once, rather than
  // letting a finding imply a precision it does not have (task maple-80).
  if (rulesConfig().laws['report-at-end-only']) {
    notes.push('report-at-end-only is declared: hub audit checks it per calendar day from journal, task creation, claim and presence timestamps — heartbeats keep no history, so a session is approximated by the day.');
  }

  // (1) A gate with no date cannot expire, so it is not a gate — it is an intention. Only money
  //     bets are held to it (see rulesConfig), and silence here is reported, not implied.
  if (!money.length) {
    notes.push('gate-without-date checked nothing: no money bets are declared. List them in rules.json → money ["<slug>", ...] — the gate rule only covers those.');
  }
  for (const c of projectCards()) {
    if (restrict && !restrict.includes(c.slug)) continue;
    if (!money.includes(c.slug)) continue;
    const body = sectionBody(c.text, liveHeading(c.text, 'gates'));
    if (isPlaceholder(body)) continue;
    if (!/\d{4}-\d{2}-\d{2}/.test(body)) {
      findings.push({ id: 'gate-without-date', severity: 'med', project: c.slug,
        what: `${c.slug} is a declared money bet and its ${gatesHeading} section names a criterion but no date — nothing can ever declare it missed`,
        fix: `add the date to ## ${gatesHeading} (hub section add ${c.slug} gates "<criterion> by YYYY-MM-DD" --by <you>)` });
    }
  }

  // (2) A decision only a human can make, filed as one undivided task, is a task nobody can
  //     start: the agent part and the 30-second human part have to be separable to move.
  for (const t of loadTasks().tasks.filter(t => t.status === 'open')) {
    if (restrict && !restrict.includes(t.project)) continue;
    const human = t.owner_kind === 'human';
    const comms = (t.cat || t.kind) === 'communicative';
    if (human && comms && !(Array.isArray(t.depends_on) && t.depends_on.length)) {
      findings.push({ id: 'button-without-prep', severity: 'med', project: t.project, task: t.id,
        what: `#${t.id} [${t.project}] is a human-owned communicative task with no prep it depends on — the owner has to both prepare and decide`,
        fix: 'split it: an agent task that prepares the package, and this one depending on it (hub_task_update depends_on)' });
    }
  }

  /* A pause written in words, with no mark: the task is handed out as ready. */
  {
    const all = loadTasks().tasks, still = standing(all);
    for (const t of all) {
      if (t.status !== 'open' || (restrict && !restrict.includes(t.project)) || still.has(String(t.id))) continue;
      const [said] = pausePhrases(t.text);
      if (said) findings.push({ id: 'pause-in-text', severity: 'med', project: t.project, task: t.id,
        what: `#${t.id} [${t.project}] is paused in words only ("${said.slice(0, 80)}"): the hub hands it out as ready`,
        fix: `hub task hold ${t.id} --why "<whose word, and when>" --by <you>` });
    }
  }

  /* A task that reads like a bug report and carries no defect tag: the class guard does not hold it
   * (task 396). A guess at its words, so a candidate, with how to say it is none. */
  {
    const cands = loadTasks().tasks.filter(t => t.status === 'open' && (!restrict || restrict.includes(t.project)) && looksLikeDefect(t));
    for (const t of cands) findings.push({ id: 'defect-untagged', severity: 'low', project: t.project, task: t.id,
      what: `#${t.id} [${t.project}] reads like a defect and has no defect tag: ${String(t.text || '').split('\n')[0].slice(0, 100)}`,
      fix: `tag it defect if it is one (hub_task_update tags), so it closes only with its class fixed; tag it not-defect if it is not` });
  }

  /* (3) A card the engine cannot check.
   *
   * The freshness checks — hub_status's digestStale, hub_brief's staleDigests, the audit's
   * card-behind-journal — all key off the card's own `- synced:`/`- set:` line, and every one of
   * them SKIPS a card that has none. On the hub this was written against, three of thirty-nine
   * cards had no digest line, and two of those were substantial: 55 and 60 lines, nine sections,
   * real content that no freshness check has ever looked at. The card reads perfectly well to a
   * person and is invisible to the instrument, which is the worst of the two states to be in,
   * because nothing ever says so.
   *
   * (4) And the degenerate case, kept separate because the remedy is different: a card that is a
   * title and nothing else (one card was one line, no sections). "Write the card" and "stamp the
   * card you already wrote" are not the same job. */
  for (const c of projectCards()) {
    if (restrict && !restrict.includes(c.slug)) continue;
    const lines = String(c.text || '').split('\n').filter(l => l.trim());
    const sections = (String(c.text || '').match(/^## /gm) || []).length;
    if (lines.length <= 2 && !sections) {
      findings.push({ id: 'card-empty', severity: 'med', project: c.slug,
        what: `${c.slug}.md is ${lines.length} line(s) with no sections — the card exists and says nothing`,
        fix: `hub card ${c.slug} -m "<what this project is and where it stands>" --by <you>` });
      continue;   // no point telling an empty card it also lacks a digest
    }
    if (!/^- (?:synced|set): /m.test(c.text)) {
      findings.push({ id: 'card-without-digest', severity: 'med', project: c.slug,
        what: `${c.slug}.md has ${lines.length} lines and ${sections} section(s) but no digest line, so every freshness check skips it silently`,
        fix: `hub card ${c.slug} -m "<what is true now>" --by <you>  (writes the "- synced:" line the checks read)` });
    }
    // The Laws section is never rotated, and hub_context hands it to every role of the project at
    // the start of every session: one card reached 116 laws, 17 KB.
    const laws = projectLaws(c.slug);
    const lawBytes = Buffer.byteLength(laws.map(l => l.line).join('\n'), 'utf8');
    const limit = lawsLimit(c.slug);
    if (lawBytes > limit.bytes) {
      findings.push({ id: 'laws-too-long', severity: 'med', project: c.slug,
        what: `${c.slug} has ${laws.length} laws, ${(lawBytes / 1024).toFixed(1)} KB, over ${+(limit.bytes / 1024).toFixed(1)} KB (${limit.source}): every role reads them at the start of every session`,
        fix: `hub reflect --laws --project ${c.slug} --json lists them with ids; retire what no longer holds: hub reflect --retire <id> --reason "<why>" --project ${c.slug} --by <head>` });
    }
    // The whole card over its cap (task 410). A write brings a card under it; one still over it
    // has not been written since, or is over by what is never moved (its laws, its digest).
    const cardCap = cardLimits().cardBytes, cardBytes = Buffer.byteLength(c.text, 'utf8');
    if (cardCap && cardBytes > cardCap) {
      findings.push({ id: 'card-too-big', severity: 'med', project: c.slug,
        what: `${c.slug}.md is ${(cardBytes / 1024).toFixed(1)} KB, over the card cap of ${+(cardCap / 1024).toFixed(1)} KB: every session of its roles reads it whole`,
        fix: `hub cards compact --apply --by <you> moves the oldest entries to projects/history/${c.slug}/; if laws keep it over, retire laws (laws-too-long)` });
    }
  }

  // (5) Duplicate project cards: two slugs for the same repo or working directory.
  //     A duplicate has already sent a worker into an empty loop.
  const dupes = findProjectDuplicates();
  for (const [a, b] of dupes) {
    findings.push({ id: 'duplicate-project', severity: 'high', project: a,
      what: `${a}.md and ${b}.md likely describe the same project (same path or repo) — a worker was observed entering an empty loop on a duplicate`,
      fix: `hub cards merge ${b} ${a} --by <you>  (aliases ${b} → ${a} and archives ${b}.md)` });
  }

  /* (6) Work assigned to a name no role answers to. A task on a retired or misspelt role is open
   *     forever and nobody's: no loop waits under that name, no supervisor counts it as anyone's
   *     idle time. Owner roles and human-owned tasks are people, not roles, and are left alone.
   *     Checked only once a registry exists — before that every assignee would be "unknown". */
  const roster = roleRegistry();
  if (!roster.size) {
    notes.push('assignee-outside-roster checked nothing: no roles are declared (resource cards of type "role").');
  } else {
    const owners = new Set(ownerRoles().map(slugify));
    const orphans = new Map();
    for (const t of loadTasks().tasks.filter(t => t.status === 'open' && t.assignee)) {
      if (restrict && !restrict.includes(t.project)) continue;
      const who = slugify(t.assignee);
      if (owners.has(who) || t.owner_kind === 'human') continue;
      // A role switched off is on the roster and runs nothing: a head handed its project over, and
      // the release task assigned to it stayed open under its name, read by no loop.
      if (roster.has(who) && roster.get(who).status !== 'off') continue;
      (orphans.get(t.assignee) || orphans.set(t.assignee, []).get(t.assignee)).push(t.id);
    }
    for (const [who, ids] of [...orphans].sort((x, y) => y[1].length - x[1].length)) {
      const off = roster.has(slugify(who));
      findings.push({ id: 'assignee-outside-roster', severity: 'low', tasks: ids,
        what: `${ids.length} open task(s) assigned to "${who}", which ${off ? 'is a role switched off (status: off)' : 'is neither a declared role nor an owner role'}: #${ids.slice(0, 8).join(', #')}${ids.length > 8 ? ' …' : ''}`,
        fix: off
          ? `reassign them to a live role: hub task update <id> --assignee <role> --by <you>`
          : `reassign them (hub task update <id> --assignee <role> --by <you>), or declare the role: hub resource set ${slugify(who)} --type role --attr rank=worker --attr project=<slug> --by <you>` });
    }
  }

  // (7) Two live readers on one work queue — see queueReaderConflicts.
  for (const c of queueReaderConflicts()) findings.push({ id: 'two-readers-one-queue', severity: 'high', role: c.role, ...readerConflictText(c) });

  /* (8) A head that accepts branches for a repo with no private patterns to check them against.
   *     The sensor fails every such branch (a check with nothing to check with is not a pass), so
   *     this is the finding that says why before a head meets it branch by branch. */
  if (roster.size) {
    const global = privatePatternsDeclared();
    for (const h of [...roster.values()].filter(r => r.rank === 'head' && r.status !== 'off' && r.attrs && r.attrs.repo)) {
      if (global || validPatterns(h.attrs.private).length) continue;
      if (restrict && !(h.project && restrict.includes(h.project))) continue;
      findings.push({ id: 'private-check-undeclared', severity: 'high', role: h.role, project: h.project || undefined,
        what: `head ${h.role} accepts branches of ${h.attrs.repo}, and no private pattern that compiles is declared (an invalid regex is dropped) — the sensor fails every branch until one is`,
        fix: `declare them as data: "private": ["<regex>", ...] in the hub's sense.json (every head), or hub resource set ${h.role} --attr private='<regex>' --by <you> (this head)` });
    }
  }

  /* (9) A task held for external review, one of whose projects has no live head: nobody can
   *     rule for it, so it is held for good — only an owner role can release it. And a task filed
   *     before the graph said two projects were tied, which the hub has never read again. */
  if (roster.size) {
    const ctx = adjacencyContext();
    for (const t of loadTasks().tasks.filter(x => x.status === 'open')) {
      if (restrict && !restrict.includes(t.project)) continue;
      const st = reviewState(t);
      if (st && st.held) {
        const headless = st.waiting.filter(p => !reviewRulers(p, roster).heads.length);
        if (headless.length) findings.push({ id: 'review-no-head', severity: 'high', project: t.project, task: t.id,
          what: `#${t.id} [${t.project}] is held for external review and ${headless.join(', ')} has no live head to rule on it — nobody but an owner role can release it`,
          fix: `give ${headless[0]} a live head (hub resource set <role> --type role --attr rank=head --attr project=${headless[0]} --by <you>), or an owner role rules: hub task review ${t.id} agree|object "<text>" --project ${headless[0]} --by <owner role>` });
      }
      if (st && st.exempt) continue;
      const adj = taskAdjacency({ project: t.project, text: t.text, resources: t.resources }, ctx);
      const known = new Set(st ? st.need : []);
      const fresh = adj.need.filter(p => !known.has(p));
      if (fresh.length) findings.push({ id: 'review-unrecorded', severity: 'med', project: t.project, task: t.id,
        what: `#${t.id} [${t.project}] now reads as touching ${fresh.join(', ')} (${fresh.map(p => (adj.touches[p] || []).join('; ')).join('; ')}), but its review was never taken: the task was filed before that tie existed`,
        fix: `hub task update ${t.id} ${(t.resources || []).length ? '--resource ' + t.resources.join(',') : '--text "<its text, as it is>"'} --by <you> reads it again (and holds it until the projects have ruled)` });
    }
  }

  const LINT_DEFAULTS = {
    'pause-in-text': 'A pause the hub cannot read pauses nothing: it is a record on the task (hub task hold), not a sentence in it.',
    'review-no-head': 'A task held for another project\'s review is released by that project\'s head; with no live head it is held for good.',
    'review-unrecorded': 'The hub reads adjacency when a task is filed or edited; a tie drawn later holds nothing until the task is read again.',
    'gate-without-date': 'A gate is a date plus a criterion; without a date it is an intention.',
    'two-readers-one-queue': 'A work queue has one reader per cursor; a second one silently takes half the orders.',
    'button-without-prep': 'Work only the owner can do splits into prep (an agent) and the button (the owner).',
    'card-empty': 'A card is what a session reads before it acts; a title is not a card.',
    'card-without-digest': 'A card no check can read is unchecked, however well it reads to a person.',
    'laws-too-long': 'A law every role reads at the start of every session costs every session; one that no longer holds is retired.',
    'card-too-big': 'A card is read whole at the start of every session; its history is what the session does not read.',
    'duplicate-project': 'Two slugs for the same project split its history and tasks between two cards — a worker was seen entering an empty loop.',
    'assignee-outside-roster': 'The role registry is the only source of role names; work assigned to any other name is nobody\'s.',
    'private-check-undeclared': 'What counts as private is data the owner declares; a check that has none passes nothing.',
    'defect-untagged': 'A bug is fixed by fixing its class; a defect the tag does not name is one the guard cannot hold to it.',
  };
  for (const f of findings) {
    const law = lawFor(f.id, LINT_DEFAULTS[f.id] || f.id);
    f.law = law.text; f.lawSince = law.since; f.lawDeclared = law.declared;
    f.enforced = !!strict[f.id];
  }
  const enforcedIds = Object.keys(strict).filter(k => strict[k]);
  return { findings, notes, enforced: enforcedIds, generated: now() };
}
