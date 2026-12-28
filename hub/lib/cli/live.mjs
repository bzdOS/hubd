// cli/live.mjs — who is working on what: claims, presence, role switches, keys, freeze.
import fs from 'node:fs';
import path from 'node:path';
import { runClaimCheck, runClaim, runRelease } from '../core/claims-commands.mjs';
import { parseTs, now, JOURNAL_NODE, HUB } from '../base/env.mjs';
import { coverageText, runHeartbeat, runPresence } from '../core/presence-presence.mjs';
import { roleRegistry } from '../core/rules-read.mjs';
import { runRoleOff, runRoleOn } from '../core/rules-commands.mjs';
import { leadLine, runLead, runLeadSet } from '../lead.mjs';
import { createRoleKey, loadRoleKey } from '../keys.mjs';
import { readFreeze, freezeFile, ensureLocalIgnores, trackedNodeLocal } from '../core/env-checks.mjs';
import { requireAuthor } from '../base/guard.mjs';
import { command } from './registry.mjs';
import { args, die, getFlag, done, authorOrDie, positionals, pad, cmd } from './args.mjs';

/* `hub claim check <path>` — is this file inside somebody's live claim? Exit 0 when free (or the
 * claim is your own, with --agent), exit 1 with one line per holder when it is not. Meant for an
 * editor hook that runs before a write, so the warning arrives BEFORE the edit; the claim stays
 * soft by constitution, so a hook should inform, not block. */
command('claim', () => args[1] === 'check', () => {
  const target = args[2] && !args[2].startsWith('-') ? args[2] : null;
  if (!target) die('Usage: hub claim check <path> [-p <proj>] [--agent <you>]');
  const pf = getFlag('-p'), af = getFlag('--agent');
  let r;
  try { r = runClaimCheck({ path: target, project: typeof pf === 'string' ? pf : undefined, agent: typeof af === 'string' ? af : (process.env.HUBD_AGENT || undefined) }); }
  catch (e) { die(e.message); }
  if (args.includes('--json')) { console.log(JSON.stringify(r)); done(r.holders.length ? 1 : 0); }
  if (!r.project) { console.log(`free (no project resolves for ${target})`); done(0); }
  for (const h of r.holders) console.log(`${h.area} — ${h.agent} since ${h.since}${h.note ? ' (' + h.note + ')' : ''}`);
  if (r.holders.length) { console.error(`  ${r.rel} is inside ${r.holders.length} live claim(s) on ${r.project} — coordinate before editing (soft lock, not enforced)`); done(1); }
  console.log(`free — ${r.rel}` + (r.mine.length ? ` (your own claim: ${r.mine.map(m => m.area).join(', ')})` : '') + (r.unmatchable.length ? `; ${r.unmatchable.length} prose claim(s) on ${r.project} could not be matched: ${r.unmatchable.map(u => u.agent).join(', ')}` : ''));
  done(0);
});

command('claim', () => args.includes('--task'), () => {
  // Starting a task from a role's work queue: the claim is on task:<id>, the project is the task's.
  const task = getFlag('--task');
  if (typeof task !== 'string') die('Usage: hub claim --task <id> [-t min] [--note "<why>"] [--exclusive] --agent <you>');
  const ttl = parseInt(getFlag('-t') || '240');
  const note = getFlag('--note');
  const res = runClaim({ task, agent: authorOrDie('--agent'), ttlMin: ttl, note: typeof note === 'string' ? note : undefined,
    exclusive: args.includes('--exclusive') });
  if (res.refused) die(res.error);
  if (args.includes('--json')) { console.log(JSON.stringify(res)); done(0); }
  if (res.warning) console.warn('⚠  ' + res.warning);
  console.log(`Started #${task}: ${res.claim.id} (until ${new Date(parseTs(res.claim.since).getTime() + ttl * 60000).toISOString().slice(0, 16).replace('T', ' ')})`);
  done(0);
});

command('claim', () => {
  const CU = 'Usage: hub claim <proj> <area> [-t min] [--note "<why>"] [--exclusive] --agent <you>   |   hub claim --task <id> [--exclusive] --agent <you>   |   hub claim check <path> [-p <proj>]';
  let pos;
  try { pos = positionals(1, { values: ['-t', '--agent', '--note'], booleans: ['--exclusive', '--json'] }); } catch (e) { die(e.message + '\n' + CU); }
  const [proj, area] = pos;
  if (!proj || !area) die(CU);
  if (pos.length > 2) die(`unexpected extra argument ${JSON.stringify(pos[2].slice(0, 40))} — quote the area as one argument.\n${CU}`);
  const ttl = parseInt(getFlag('-t') || '240');
  const agent = authorOrDie('--agent');
  const note = getFlag('--note');
  const res = runClaim({ project: proj, area, agent, ttlMin: ttl, note: typeof note === 'string' ? note : undefined,
    exclusive: args.includes('--exclusive') });
  if (res.refused) die(res.error);
  if (args.includes('--json')) { console.log(JSON.stringify(res)); done(0); }
  if (res.warning) console.warn('⚠  ' + res.warning);
  console.log(`Lock: ${res.claim.id}` + (res.matchable ? '' : '  (prose area — `hub claim check` cannot match files against it; a glob would)'));
  done(0);
});

command('release', () => {
  const id = args[1] && !args[1].startsWith('-') ? args[1] : null;
  const task = getFlag('--task');
  if (!id && typeof task !== 'string') die('Usage: hub release <id>   |   hub release --task <id> --agent <you>');
  const res = id ? runRelease({ id }) : runRelease({ task, agent: authorOrDie('--agent') });
  console.log(`Locks released: ${res.removed}`);
  done(0);
});

command('heartbeat', () => {
  const agent = args[1] && !args[1].startsWith('-') ? args[1] : null;
  if (!agent) die('Usage: hub heartbeat <agent> [--role <role>] [--status <text>] [--task <id>] [--cwd <path>] [--ttl <min>]\n' +
    '         [--state turn|waiting|exit] [--turn <n>] [--turn-started <ts|now>] [--empty <n>] [--silent <n>] [--exit-reason <text>]');
  const task = getFlag('--task');
  const ttl = getFlag('--ttl');
  const str = (f) => (typeof getFlag(f) === 'string' ? getFlag(f) : undefined);
  let res; try { res = runHeartbeat({
    agent, role: str('--role'), status: str('--status'),
    task_id: (typeof task === 'string') ? task : undefined,
    cwd: str('--cwd'),
    ttlMin: (typeof ttl === 'string') ? parseInt(ttl, 10) : undefined,
    state: str('--state'), turn: str('--turn'), turn_started: str('--turn-started'),
    empty_count: str('--empty'), silent_count: str('--silent'), exit_reason: str('--exit-reason'),
  }); } catch (e) { die(e.message); }
  if (args.includes('--json')) { console.log(JSON.stringify(res)); done(0); }
  console.log(`Heartbeat: ${res.agent} -> ${res.presence}`);
  done(0);
});

/* `hub role off|on` — a session the owner switched off stops taking work in one move (see
 * roleOffState in core.mjs): the card says off, its open tasks go to the heir, and every later
 * assignee or queue block addressed to it is refused with the heir's name. */
command('role', () => {
  const sub = args[1], role = args[2] && !args[2].startsWith('-') ? args[2] : null;
  const str = (f) => (typeof getFlag(f) === 'string' ? getFlag(f) : undefined);
  if (sub === 'list') {
    const roles = [...roleRegistry().values()].sort((a, b) => a.role.localeCompare(b.role));
    if (args.includes('--json')) { console.log(JSON.stringify({ roles })); done(0); }
    if (!roles.length) { console.log('(no role cards)'); done(0); }
    for (const r of roles) console.log(`${r.role}  ${r.rank}  ${r.status}${r.project ? '  ' + r.project : ''}${r.head ? '  head ' + r.head : ''}`);
    done(0);
  }
  if (sub === 'off') {
    if (!role) die('Usage: hub role off <role> --heir <role> --why "<the owner\'s word>" [--keep <id,...>] --by <you>');
    const keep = (str('--keep') || '').split(',').map(x => x.trim().replace(/^#/, '')).filter(Boolean);
    let res; try { res = runRoleOff({ role, heir: str('--heir'), why: str('--why'), keep, by: str('--by') }); } catch (e) { die(e.message); }
    if (args.includes('--json')) { console.log(JSON.stringify(res)); done(0); }
    console.log(`role ${res.role} switched off since ${res.since}; heir ${res.heir}`);
    console.log(`  ${res.moved.length} open task(s) handed to ${res.heir}${res.moved.length ? ': #' + res.moved.join(', #') : ''}`);
    if (res.kept.length) console.log(`  kept on ${res.role}: #${res.kept.join(', #')}`);
    done(0);
  }
  if (sub === 'on') {
    if (!role) die('Usage: hub role on <role> --by <you>');
    let res; try { res = runRoleOn({ role, by: str('--by') }); } catch (e) { die(e.message); }
    console.log(`role ${res.role} switched on; its former tasks stay with ${res.was.heir || 'whoever holds them'}`);
    done(0);
  }
  die('Usage: hub role list [--json]  |  hub role off <role> --heir <role> --why "<the owner\'s word>" --by <you>  |  hub role on <role> --by <you>');
});

/* `hub lead` — who answers a person in a project's chat (answerer.mjs decides, duty.json holds the names). */
command('lead', () => {
  const LU = 'Usage: hub lead [<project>] [--json]  |  hub lead <project> <role>|--clear --by <you>  |  hub lead --duty <role>|--clear [--after <minutes>] [--scope <project>,...] --by <you>';
  let pos; try { pos = positionals(1, { values: ['--by', '--duty', '--after', '--scope'], booleans: ['--json', '--clear'] }); } catch (e) { die(e.message + '\n' + LU); }
  if (pos.length > 2) die(LU);
  const clear = args.includes('--clear'), duty = getFlag('--duty'), after = getFlag('--after'), scope = getFlag('--scope');
  let r; try {
    r = pos[1] || clear || duty != null || after != null || scope != null
      ? runLeadSet({ project: pos[0], role: pos[1], duty: typeof duty === 'string' ? duty : undefined, onDuty: duty != null, clear, after: after ?? undefined, scope: scope ?? undefined, by: authorOrDie('--by') })
      : runLead({ project: pos[0] });
  } catch (e) { die(e.message + (e.usage ? '\n' + LU : '')); }
  if (args.includes('--json')) { console.log(JSON.stringify(r)); done(0); }
  if (r.said) { console.log(r.said); done(0); }
  for (const p of r.projects) console.log(`${p.project}  ${leadLine(p)}`);
  if (!r.projects.length) console.log('(no projects)');
  console.log(r.duty ? `where nobody is: ${r.duty}, a letter is handed on after ${r.handoffMin} min` : `nobody on duty (hub lead --duty <role>); a letter is handed on after ${r.handoffMin} min`);
  done(0);
});

command('presence', () => {
  const roleFlag = getFlag('--role');
  const data = runPresence({ role: (typeof roleFlag === 'string') ? roleFlag : undefined, aliveOnly: args.includes('--alive') });
  // --json: the same object hub_presence returns. The table truncates names and
  // statuses to 11-18 columns, so fleet tooling read presence/*.json behind the
  // hub's back instead — and re-implemented the cross-node merge doing it.
  if (args.includes('--json')) { console.log(JSON.stringify(data)); done(0); }
  /* Coverage prints even when the agent list is empty, and that is the point: "no presence
   * records" used to be the whole answer on a machine that simply is not where the fleet runs. */
  const cov = (data.coverage || []).map(coverageText);
  if (cov.length) console.log('  seen from: ' + cov.join(' · '));
  if (data.note) console.log('  ⚠ ' + data.note);
  if (data.lagNote) console.log('  · ' + data.lagNote);
  if (!data.agents.length) { console.log('(no presence records)'); done(0); }
  for (const p of data.agents) {
    const mark = p.alive ? '●' : '○';
    const where = p.observedOn ? (p.live ? '' : '←' + p.observedOn) : '';
    const ago = (m) => m == null ? '?' : m < 120 ? m + 'm' : m < 2880 ? Math.round(m / 60) + 'h' : Math.round(m / 1440) + 'd';
    const also = p.alsoOn && p.alsoOn.length ? '  also seen: ' + p.alsoOn.map(x => `${x.node} ${ago(x.minAgo)} ago`).join(', ') : '';
    // a structured state reads as "<state> <minutes in it>"; the free-text status is the fallback
    const since = p.state_since ? Math.max(0, Math.round((Date.now() - parseTs(p.state_since).getTime()) / 60000)) : null;
    const st = p.off ? 'OFF' : p.state ? p.state + (since != null ? ' ' + since + 'm' : '') : (p.status || '·');
    console.log(`  ${mark} ${pad(p.agent, 18)}${pad(p.role || '·', 11)}${pad(st, 11)}${p.last_seen}  ${where}${also}`);
    if (p.off) console.log(`      switched off since ${p.off.since || '?'}: address ${p.off.heir || 'a live role'}`);
    if (p.elsewhere) console.log(`      ⚠ writes into ${p.elsewhere}, not this hub — same machine, two hubs`);
  }
  console.log(`(${data.agents.length} agents, generated ${data.generated})`);
  done(0);
});

/* `hub card resolve` — the one file in a hub that can conflict, resolved the way a human
 * resolves it. Bullet-list hunks are unioned (two nodes appending facts have not disagreed);
 * prose hunks are left alone and named, because if both sides rewrote a digest, one of them
 * meant to replace the other and choosing would be inventing a decision. Exits non-zero while
 * anything is left, so a script cannot mistake a partial resolution for a finished one. */
/* freeze/unfreeze: the stop-cock for the mesh on THIS node.
 *
 * Every dangerous operation on a hub directory — a purge, a history rewrite, an absorb, a restore —
 * starts with "stop the sync first", and until now that meant remembering which of launchd, cron and
 * two systemd timers this particular node uses, under time pressure. Twice it was not remembered,
 * and a sync mid-operation spread a half-finished state to every peer.
 *
 * Node-local and gitignored on purpose: you freeze the machine you are about to work on. A
 * mesh-wide freeze would have to travel by sync, and unfreezing would then need the sync it just
 * stopped. The marker records who, when and why, because a freeze somebody forgot is itself a
 * silent stall — `hub doctor` reports it, and after six hours calls it a warning. */
/* A role's signing key on this machine (docs/signatures.md, the sign-and-warn step). `init` makes it,
 * readable by this Unix user only; `show` prints its id and the two attributes its role card needs,
 * so the owner can put them there and sign the card. With a key here, the role's privileged task
 * writes are signed; nothing is refused yet. */
command(['key'], () => {
  const sub = args[1];
  const usage = 'Usage: hub key init <role> [--force] | hub key show <role>';
  const pos = positionals(2, { values: [], booleans: ['--force'] });
  const role = pos[0];
  if (!role || !['init', 'show'].includes(sub)) die(usage);
  if (sub === 'init') {
    let k; try { k = createRoleKey(role, { force: args.includes('--force') }); } catch (e) { die(e.message); }
    console.log(`key for ${role}: ${k.keyid}${k.pub.pq ? ' (ed25519 + SLH-DSA)' : ' (ed25519 only: this Node has no SLH-DSA)'}`);
    console.log(`  private: ${k.file} (mode 600, this user only)`);
  }
  const k = loadRoleKey(role);
  if (!k) die(`no key for ${role} on this machine: hub key init ${role}`);
  if (sub === 'show') console.log(`key for ${role}: ${k.keyid}`);
  console.log('  its role card needs the public halves:');
  console.log(`    hub resource set ${role} --attr key_ed=${k.pub.ed}${k.pub.pq ? ` --attr key_pq=${k.pub.pq}` : ''} -m "signing key ${k.keyid}"`);
  done(0);
});

command(['freeze', 'unfreeze'], () => {
  if (cmd === 'unfreeze') {
    const info = readFreeze();
    if (!info) { console.log('Not frozen — mesh-sync on this node is running normally.'); done(0); }
    fs.unlinkSync(freezeFile());
    console.log('Unfrozen. mesh-sync runs again on its next tick' +
      (info.since ? ' (was frozen since ' + info.since + (info.by ? ' by ' + info.by : '') + ')' : '') + '.');
    console.log('Run it once now to catch up:  sh "$(npm root -g)/@bzdos/hubd/scripts/mesh-sync.sh"');
    done(0);
  }
  const pos = positionals(1, { values: ['--by'], booleans: [] });
  const why = pos.join(' ').trim();
  if (!why) die('say why: hub freeze "purging duplicate queue blocks" --by dev-hubd\n' +
    '  the reason is what tells the next person (or the next you) whether it is safe to unfreeze.');
  const by = getFlag('--by') || process.env.HUBD_AGENT || null;
  if (!by) die('--by required (or set HUBD_AGENT): a freeze stops every peer from receiving this node\'s work.');
  requireAuthor(by, '--by');
  const info = readFreeze();
  if (info) {
    console.log('Already frozen since ' + (info.since || '?') + ' by ' + (info.by || '?') + ': ' + (info.why || '?'));
    console.log('Leaving that one in place — hub unfreeze when the work is done.');
    done(0);
  }
  // The marker must stay on this node: ignored (in .git/info/exclude, which never travels, so a
  // .gitignore from before the line existed cannot let it out), and not tracked from an older mistake.
  ensureLocalIgnores();
  const trackedMarker = trackedNodeLocal().includes('.mesh-freeze');
  fs.writeFileSync(freezeFile(), JSON.stringify({ by, why, since: now(), node: JOURNAL_NODE, pid: process.pid }, null, 1) + '\n', 'utf8');
  console.log('Frozen: mesh-sync on this node will skip every run until you unfreeze.');
  console.log('  ' + freezeFile());
  if (trackedMarker) {
    console.log('WARNING: .mesh-freeze is TRACKED in this hub\'s git — a commit made here by hand would carry the freeze');
    console.log('  to every peer. hub doctor says how to untrack it; until then, commit nothing by hand in this directory.');
  }
  console.log('Local writes still work and stay local. Back up before you touch anything:');
  console.log('  tar czf ~/hub-backup-' + new Date().toISOString().slice(0, 10).replace(/-/g, '') + '.tgz -C "' + path.dirname(HUB) + '" "' + path.basename(HUB) + '"');
  console.log('Other writers on this directory are NOT stopped by this — check them too:  hub doctor');
  done(0);
});
