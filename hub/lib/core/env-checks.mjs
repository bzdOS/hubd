/**
 * env-checks.mjs — what is wrong around the hub on this node: observations of the environment, the
 * shipped protocol against the copy in the hub, and the lines that must stay out of git.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { HUB, HUB_VIA, PRESENCE, PROJ, READ_ONLY, RESOURCES, VERSION, escRe } from '../base/env.mjs';
import { requireAuthor } from '../base/guard.mjs';
import { appendWhole, atomicWrite, readJson, readObject } from '../base/fs.mjs';
import { hubGit } from '../base/git.mjs';

// Materialise the agent-facing protocol (prompts/protocol.md, shipped with the code) into
// HUB/HUBD.md, stamped with the installed version. GENERATED per-node artifact (like tasks.json):
// gitignored, never mesh-synced — so two nodes on different versions never fight over it and each
// node's HUBD.md matches the code running there. Any `hub` run / daemon start / `hub upgrade`
// refreshes it when the stamp != installed version. This is how a hubd upgrade's new instructions
// reach every ~/.hubd (yours and other users'), including agents that read the files directly.
// Ensure one literal line is present in HUB/.gitignore, appending it if missing.
// Runs unconditionally (not just when HUBD.md is (re)written) so an upgraded
// hubd on an EXISTING ~/.hubd still gets new runtime-only paths ignored before
// anything writes to them — mesh-sync.sh runs a plain `git add -A`, so an
// un-ignored runtime file becomes real (and noisy) mesh-synced history the
// first sync after it appears.
/* ── Environment checks: how an agent learns its environment needs work ──
 * An upgrade can require something OUTSIDE the code — a variable in a client's
 * config, a role declared in the hub, a protocol section worth re-reading. Nothing
 * told the agent. It found out by having a call rejected, or never.
 *
 * Three rules this is built on, each one a lesson from getting it wrong:
 *
 * NEVER THROW. A required field with no floor turns a forgotten argument into a
 * failed call; an environment check that blocks work would do the same at a larger
 * scale. Checks report, they do not gate.
 *
 * SAY WHO CAN FIX IT. `actor` is the axis that keeps this from becoming nagging
 * about things the agent cannot touch: 'agent' (write a file in the hub — do it),
 * 'agent+restart' (edit a client config, takes effect on restart), 'owner' (a human
 * on another host). For 'owner' the remedy SUGGESTS filing a button; this code never
 * writes to anyone's queue by itself.
 *
 * A CONDITION GATES ITSELF. There is deliberately no "acknowledged in version X"
 * bookkeeping: a check fires while its detector is true and goes quiet when it is
 * fixed. Version-gating would suppress a live problem because the node had already
 * seen that version — the state file would end up asserting things about the world
 * that stopped being true.
 *
 * State lives in .env-state.json: node-local, gitignored, NEVER mesh-synced. Three
 * machines have three different environments, so one shared file would be wrong for
 * all of them at once. Same class as tasks.json and HUBD.md. */
const envStateFile = () => path.join(HUB, '.env-state.json');
function readEnvState() { return readObject(envStateFile(), {}); }
function writeEnvState(obj) { if (READ_ONLY) return; try { atomicWrite(envStateFile(), JSON.stringify(obj, null, 1)); } catch {} }
/** The recorded environment observations, {kind: {values, at}} — read-only (hub gc prunes the stale ones). */
export function envObservations() { return readEnvState().observations || {}; }

/**
 * Hash the protocol per SECTION, so an upgrade can say what actually moved instead
 * of "the file changed". Headings (## / ###) delimit; the preamble is excluded
 * because HUBD.md carries a generated version stamp there and a stamp is not a
 * change. Bodies are trimmed, so a reflowed blank line is not a change either.
 */
export function sectionHashes(text) {
  const secs = {};
  let title = null, buf = [];
  for (const line of String(text || '').split('\n')) {
    if (/^#{2,3}\s+/.test(line)) {
      if (title) secs[title] = buf.join('\n').trim();
      title = line.replace(/^#+\s*/, '').trim(); buf = [];
    } else buf.push(line);
  }
  if (title) secs[title] = buf.join('\n').trim();
  const out = {};
  for (const [k, v] of Object.entries(secs)) out[k] = crypto.createHash('sha1').update(v).digest('hex').slice(0, 10);
  return out;
}

export function shippedProtocol() {
  try { return fs.readFileSync(new URL('../../../prompts/protocol.md', import.meta.url), 'utf8'); }
  catch { return null; }
}

/** The run protocol of a commons (prompts/commons.md): what hub_onboarding answers there. */
export function commonsProtocol() {
  try { return fs.readFileSync(new URL('../../../prompts/commons.md', import.meta.url), 'utf8'); }
  catch { return 'prompts/commons.md is missing from this hubd install.'; }
}

/**
 * Reconcile the stored protocol baseline with the installed one and return what an
 * agent should re-read: {from, titles} or null.
 *
 * The diff is against the last baseline stored for THIS NODE, not against the file
 * on disk. ensureProtocol runs on every writing CLI invocation, so the first such call after
 * an upgrade already rewrote HUBD.md — a session starting a minute later would see no
 * difference at all. Storing the baseline also means deleting HUBD.md loses nothing.
 *
 * A first-ever run announces nothing: with no baseline there is no change, and
 * claiming "everything is new" on a fresh hub would be noise.
 *
 * If nobody acknowledged the previous announcement, its titles are carried forward
 * and `from` stays at the older version — so an agent that missed two upgrades hears
 * about both, not just the last.
 */
export function protocolChanges() {
  const body = shippedProtocol();
  if (!body) return null;
  const cur = sectionHashes(body);
  const st = readEnvState();
  const p = st.protocol || {};
  if (p.version === VERSION && p.sections) {
    return (p.changed && p.changed.length) ? { from: p.changedFrom || null, titles: p.changed } : null;
  }
  const titles = [];
  if (p.sections) {
    for (const [t, h] of Object.entries(cur)) if (p.sections[t] !== h) titles.push(t);
    for (const t of Object.keys(p.sections)) if (!(t in cur)) titles.push(t + ' (removed)');
  }
  const ackedPrev = Object.values(st.sessions || {}).some(s => s && s.protocolAcked === p.version);
  const carry = (!ackedPrev && Array.isArray(p.changed)) ? p.changed : [];
  const merged = [...new Set([...carry, ...titles])];
  st.protocol = {
    version: VERSION, sections: cur, changed: merged,
    changedFrom: (!ackedPrev && p.changedFrom) ? p.changedFrom : (p.version || null),
  };
  writeEnvState(st);
  return merged.length ? { from: st.protocol.changedFrom, titles: merged } : null;
}

/** Record something the code noticed in passing, for a check to interpret later. */
export function recordEnvObservation(kind, value) {
  try {
    const st = readEnvState();
    st.observations = st.observations || {};
    const cur = st.observations[kind] || { values: [] };
    if (value && !cur.values.includes(value)) cur.values.push(value);
    else if (value) return;                       // already known — no write
    cur.at = new Date().toISOString();
    st.observations[kind] = cur;
    writeEnvState(st);
  } catch {}
}

/** Drop an observation that no longer holds, so its check goes quiet by itself. */
export function clearEnvObservation(kind, value) {
  try {
    const st = readEnvState();
    const cur = (st.observations || {})[kind];
    if (!cur || !cur.values.includes(value)) return;
    cur.values = cur.values.filter(v => v !== value);
    writeEnvState(st);
  } catch {}
}

/**
 * What this environment needs, most severe first. Read-mostly, safe to call as often
 * as a caller likes: the one write is protocolChanges() persisting a fresh baseline on
 * the first call after an upgrade — idempotent, every later call is a pure read.
 * Capped, because a list nobody finishes reading is a list nobody reads: three items,
 * and the count tells the rest.
 *
 * transport 'cli' is `hub doctor` in a shell. A shell is not where an agent's name
 * lives: `hub setup` puts it in the client's config, as the server's env. So there an
 * unset HUBD_AGENT is a finding only when no harness config carries a name either;
 * `harnessAgents` is that list (setup.mjs configuredAgents, passed in since setup.mjs
 * imports this file). The names found come back as `info`: said, not counted.
 */
export function envChecks({ session, transport, harnessAgents = [] } = {}) {
  const out = [];
  const info = [];
  // The floor checks describe THIS process's env — which is the caller's environment
  // only on a local transport. Over HTTP one server serves many agents (or tenants):
  // HUBD_AGENT there could not be any caller's identity, so its absence is not a
  // finding, and the remedy ("edit the client config") points at the wrong machine.
  if (transport === 'cli') {
    const floor = (process.env.HUBD_AGENT || '').trim();
    const usable = (a) => { try { requireAuthor(a); return true; } catch { return false; } };
    const where = (h) => `${h.harness}, ${h.scope} scope, ${h.file}` + (h.name !== 'hubd' ? `, entry "${h.name}"` : '');
    // An entry with no hub of its own connects to the default one; a shell whose hub came
    // from an env variable may be looking at another.
    const forHub = (h) => h.hub ? (path.resolve(h.hub) === path.resolve(HUB) ? '' : `, for hub ${h.hub}`)
      : (/^env /.test(HUB_VIA) ? ', for the default hub' : '');
    const named = harnessAgents.filter(h => h.agent);
    const good = named.filter(h => usable(h.agent)), bad = named.filter(h => !usable(h.agent));
    if (floor && !usable(floor)) out.push({
      id: 'author-floor-refused', severity: 'high', actor: 'agent+restart',
      what: `HUBD_AGENT in this shell is "${floor}", which names a model, a client or a placeholder, so CLI writes without --by fail.`,
      remedy: 'Export the function being performed instead ("dev-hubd", "reviewer-bsdos"), or pass --by on each write.',
    });
    for (const h of bad) out.push({
      id: 'author-floor-refused', severity: 'high', actor: 'agent+restart',
      what: `The hubd entry in ${where(h)} sets HUBD_AGENT to "${h.agent}", which names a model, a client or a placeholder, so that agent's writes without an author fail.`,
      remedy: `Run hub setup --harness ${h.id || '<id>'} --agent <name> again with the function being performed ("dev-hubd", "reviewer-bsdos"), or edit HUBD_AGENT in ${h.file}. Takes effect in the client's next session.`,
    });
    if (!floor && !good.length && !bad.length) {
      const bare = harnessAgents.filter(h => !h.agent);
      out.push({
        id: 'author-floor', severity: 'high', actor: 'agent+restart',
        what: 'No agent name is configured: HUBD_AGENT is not set in this shell, and no hubd entry in a harness config carries one' +
          (bare.length ? ` (${bare.map(where).join('; ')} has none)` : '') + ', so an agent\'s writes that omit an author fail instead of falling back to a name.',
        remedy: 'Run hub setup --harness <id> --agent <name> (claude, gemini, opencode, omp, dsh), naming the function the agent performs (dev-<project>), not the model. For writes from this shell, export HUBD_AGENT or pass --by.',
      });
    }
    for (const h of good) info.push(`agent: ${h.agent} (${where(h)}${forHub(h)})`);
    if (good.length && !floor) info.push('  the name is in the client config, where the agent reads it; this shell has none, so CLI writes here need --by or HUBD_AGENT');
  } else if (transport !== 'http') {
    const floor = (process.env.HUBD_AGENT || '').trim();
    if (!floor) {
      out.push({
        id: 'author-floor', severity: 'high', actor: 'agent+restart',
        what: 'HUBD_AGENT is not set on this server, so any write that omits an author fails instead of falling back to a name.',
        remedy: 'Add HUBD_AGENT to this hubd server\'s env in the client config (e.g. --env HUBD_AGENT=dev-<project>), naming the function you perform, not the model. Takes effect when the client restarts the server. Until then, pass agent/by explicitly on every write.',
      });
    } else {
      try { requireAuthor(floor, 'HUBD_AGENT'); }
      catch { out.push({
        id: 'author-floor-refused', severity: 'high', actor: 'agent+restart',
        what: `HUBD_AGENT is "${floor}", which names a model, a client or a placeholder, so it is ignored and writes without an author fail.`,
        remedy: 'Replace it with the function being performed — "dev-hubd", "reviewer-bsdos" — in the client config.',
      }); }
    }
  }

  /* Can this process write its own hub at all. A shared fleet hub is written by several users
   * (roles under one account, mesh-sync under root), and a directory that arrives through a git
   * pull carries the puller's ownership — so an agent can find itself able to READ everything and
   * write nothing, which every command then reports as an empty, healthy hub. Cheap: one access
   * check per top-level directory, and only the unwritable ones are named. */
  const unwritable = [];
  for (const d of [HUB, PROJ, RESOURCES, PRESENCE, path.join(HUB, 'queues'), path.join(HUB, '.qstate')]) {
    if (!fs.existsSync(d)) continue;
    try { fs.accessSync(d, fs.constants.W_OK); } catch { unwritable.push(d); }
  }
  if (unwritable.length) {
    out.push({
      id: 'hub-not-writable', severity: 'high', actor: 'operator',
      what: `This process cannot write ${unwritable.length === 1 ? 'a directory' : 'directories'} of its own hub: ${unwritable.join(', ')}. Reads succeed, so the hub looks healthy while nothing you write is kept — and a queue whose cursor cannot be advanced answers "nothing new" forever.`,
      remedy: `Fix the ownership of the hub directory for the user this process runs as. On a shared fleet node: chgrp -R <group> "${HUB}" && chmod -R g+rwX "${HUB}". Directories created by a git pull as another user are the usual source.`,
    });
  }

  const st = readEnvState();
  const conflicted = ((st.observations || {})['cursor-conflict'] || {}).values || [];
  if (conflicted.length) {
    out.push({
      id: 'queue-fanout-undeclared', severity: 'med', actor: 'agent',
      what: `Two sessions were seen waiting on one cursor for: ${conflicted.join(', ')}. A message goes to exactly one of them, so the other never sees it.`,
      remedy: `If those roles are meant to broadcast, add them to subscriber-roles.json in the team root and every waiter gets its own cursor. If they are work queues, this is working as intended — run a single waiter and the notice goes away.`,
    });
  }

  const shared = ((st.observations || {})['subscriber-shared'] || {}).values || [];
  if (shared.length) {
    out.push({
      id: 'subscriber-shared', severity: 'med', actor: 'agent+restart',
      what: `Two live sessions waited under one subscriber id: ${shared.join(', ')}. A broadcast then splits between them — each sees only part of it.`,
      remedy: 'Give each session its own reader name: HUBD_SUBSCRIBER (or HUBD_SESSION) in that client\'s hubd env, or `--as <name>` on the CLI. The id falls back to HUBD_AGENT, which every session on one machine shares.',
    });
  }

  /* Told once per session: hub_whatsnew acknowledges it. Over HTTP the line every result carries
   * asks as nobody, because one server answers every caller, and nobody acknowledges anything: it
   * said "protocol-changed" on every call for a whole release. So it is left out there, and
   * hub_whatsnew, which knows its caller, tells each agent once. */
  const pc = (transport === 'http' && !session) ? null : protocolChanges();
  if (pc && !(session && ((st.sessions || {})[session] || {}).protocolAcked === VERSION)) {
    out.push({
      id: 'protocol-changed', severity: 'low', actor: 'agent',
      what: `The hub protocol moved${pc.from ? ' from v' + pc.from : ''} to v${VERSION}. Changed section(s): ${pc.titles.join(' · ')}.`,
      remedy: 'Re-read those sections of HUBD.md in the hub root if they touch what you are doing. hubd does not judge which ones matter to you — you know what you are working on.',
    });
  }

  const rank = { high: 0, med: 1, low: 2 };
  out.sort((a, b) => rank[a.severity] - rank[b.severity]);
  return { items: out.slice(0, 3), total: out.length, ...(transport === 'cli' ? { info } : {}) };
}

/** Remember that this session was told about the protocol change, so it is told once. */
export function ackEnvNotices(session) {
  if (!session) return;
  try {
    const st = readEnvState();
    st.sessions = st.sessions || {};
    st.sessions[session] = { ...(st.sessions[session] || {}), protocolAcked: VERSION, at: new Date().toISOString() };
    writeEnvState(st);
  } catch {}
}

/** Session records older than `days` (hub gc): counted, and dropped with `apply`. */
export function staleEnvSessions({ days = 7, apply = false } = {}) {
  const st = readEnvState(), keep = {}, cutoff = Date.now() - days * 86400000;
  let stale = 0;
  for (const [sid, rec] of Object.entries(st.sessions || {})) {
    const at = rec && rec.at ? new Date(rec.at).getTime() : 0;
    if (at && at >= cutoff) keep[sid] = rec; else stale++;
  }
  if (apply && stale) { st.sessions = keep; writeEnvState(st); }
  return stale;
}

/* Everything in a hub that belongs to ONE node and must never travel by mesh-sync (which runs a
 * plain `git add -A`). One list, written to two places:
 *
 *   .gitignore         — `hub init` creates it with these lines, or completes an existing one with
 *                        the lines it lacks. Explicitly, and only there: the file is TRACKED.
 *   .git/info/exclude  — completed by every writing command (ensureProtocol), by `hub freeze` and
 *                        by the life braid. Untracked, so it never travels and never conflicts.
 *
 * The exclude file is the half that keeps a node safe. init used to write .gitignore only when it
 * created it, so a hub made before a line existed never got it — and `.mesh-freeze` was such a
 * line: a manual `git add -A` in a frozen hub committed the marker, the next sync carried it to a
 * peer, and the peer froze too. The repair then went too far the other way: every hub run appended
 * the lines .gitignore lacked, which is a change to a tracked file on a read — and on a mixed
 * rollout two nodes appended different lines to the same end of the file, a content conflict that
 * stops both syncs. Locks, tmp files and the task cache are here because `git add -A` would
 * otherwise commit a live lock with everything else. */
export const HUB_GITIGNORE = ['.qstate/', 'HUBD.md', 'presence/', '.env-state.json', '.checkins.json', '.mesh-freeze', '.sense/', '.watch/', '.reactions/',
  'journal.life.jsonl', 'reflect.local.jsonl', 'tasks.json', 'claims.json', '*.lock', '*.tmp.*', '.cache/'];

/* `hub freeze`: the node-local marker scripts/mesh-sync.sh checks before every run. */
export const freezeFile = () => path.join(HUB, '.mesh-freeze');
/** The marker's record: null when this node is not frozen, {} when the marker cannot be read. */
export function readFreeze() {
  if (!fs.existsSync(freezeFile())) return null;
  return readJson(freezeFile(), {});
}
export function ensureGitignored(entry) {
  const gi = path.join(HUB, '.gitignore');
  let g = ''; try { g = fs.readFileSync(gi, 'utf8'); } catch {}
  if (new RegExp('^' + escRe(entry) + '$', 'm').test(g)) return false;
  try { appendWhole(gi, entry + '\n'); return true; } catch { return false; }
}
/** The exclude file of the hub's OWN repository: null when the hub is not one (no .git directory
 *  in it — a plain folder, or a folder inside another checkout, whose exclude is not the hub's). */
function localExcludeFile() {
  try { return fs.statSync(path.join(HUB, '.git')).isDirectory() ? path.join(HUB, '.git', 'info', 'exclude') : null; } catch { return null; }
}
const fileLines = (file) => { try { return fs.readFileSync(file, 'utf8').split('\n').map(l => l.trim()); } catch { return []; } };
/** Add the node-local lines .git/info/exclude lacks. Returns the lines added ([] when none were
 *  missing), or null when the hub is not its own repository and there is nothing to add them to. */
export function ensureLocalIgnores() {
  const ex = localExcludeFile();
  if (!ex) return null;
  const have = fileLines(ex);
  const add = HUB_GITIGNORE.filter(e => !have.includes(e));
  if (!add.length) return [];
  try {
    fs.mkdirSync(path.dirname(ex), { recursive: true });
    appendWhole(ex, add.join('\n') + '\n');
  } catch { return []; }
  return add;
}
/** Node-local lines that neither the shared .gitignore nor this node's exclude file has — what a
 *  plain `git add -A` here would commit. Read-only; [] when the hub is not its own repository. */
export function unignoredNodeLocal() {
  const ex = localExcludeFile();
  if (!ex) return [];
  const have = [...fileLines(path.join(HUB, '.gitignore')), ...fileLines(ex)];
  return HUB_GITIGNORE.filter(e => !have.includes(e));
}
/** Node-local lines the shared .gitignore lacks — `hub init` completes it, on purpose, once. */
export function gitignoreMissing() {
  if (!localExcludeFile()) return [];
  const have = fileLines(path.join(HUB, '.gitignore'));
  return HUB_GITIGNORE.filter(e => !have.includes(e));
}
/** Node-local paths that git TRACKS anyway — ignoring a file does not untrack it, so these travel
 *  whatever .gitignore says. */
export function trackedNodeLocal() {
  if (!fs.existsSync(path.join(HUB, '.git'))) return [];
  return HUB_GITIGNORE.filter(e => hubGit(`git ls-files -- "${e.replace(/\/$/, '')}"`));
}
