/**
 * env.mjs — where the hub is and what this process is: the version, the node's name, the base
 * directory with the paths under it, the clock and the names made from strings. No other module
 * of hubd is imported here.
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';

// Installed hubd version (stamps the generated HUBD.md so each node can tell if its
// materialised protocol matches the code actually running there).
export const VERSION = (() => {
  try { return JSON.parse(fs.readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')).version; }
  catch { return '0'; }
})();

// resolveHub:start
//   purpose: choose the hub base dir — the SINGLE source of truth for where data lives.
//   output: absolute path. Order: HUBD_DIR | PROJECT_HUB_DIR (env) wins; else HUBD_TEAM_DIR (or the
//     legacy HUBD_QUEUE_DIR) — a harness that names ONE directory means one directory, for the queues
//     AND for presence, journal and tasks; else ~/.hubd; else the legacy ~/.project-hub if it exists
//     and ~/.hubd does not (graceful rebrand — never orphan an old base).
//   why HUBD_TEAM_DIR counts: until 0.9.17 it moved only the queues. A fleet that set it to
//     /srv/team/hub for every role saw the roles' heartbeats, reports and 11 unread escalations land
//     in each role's own ~/.hubd for a day, while the orchestrator read /srv/team/hub and concluded no
//     role was alive (task maple-88). HUB_VIA says which rule won, for `hub doctor`.
//   INVARIANT: this is the ONLY place the hub location is decided. `os.homedir()` + '.hubd'/'.project-hub'
//     may appear ONLY inside this function. Every other reference to hub paths goes through the exported
//     HUB / PROJ / HISTORY / JOURNAL / TASKS / CLAIMS / TASK_EVENTS (set by setHubBase) — never rebuild a
//     hub path from os.homedir() or a literal '~/.hubd' anywhere else.
//   why: HUBD_DIR override, the multi-tenant per-request setHubBase(tenant) repoint, and the legacy base
//     each break the instant a path is hardcoded — a stray ~/.hubd then SHADOWS the real hub. This is the
//     exact bug that was in `hub doctor` / `hub serve` (a hardcoded ~/.hubd/AGENTS.md candidate); fixed.
export let HUB_VIA = 'default';
function resolveHub() {
  const env = process.env.HUBD_DIR || process.env.PROJECT_HUB_DIR;
  if (env) { HUB_VIA = 'env HUBD_DIR'; return env; }
  const team = process.env.HUBD_TEAM_DIR || process.env.HUBD_QUEUE_DIR;
  if (team) { HUB_VIA = 'env HUBD_TEAM_DIR'; return team; }
  const fresh = path.join(os.homedir(), '.hubd');
  const legacy = path.join(os.homedir(), '.project-hub');
  if (!fs.existsSync(fresh) && fs.existsSync(legacy)) { HUB_VIA = 'legacy ~/.project-hub'; return legacy; }
  return fresh;
}
// resolveHub:end
// Per-host journal: each machine appends to journal.<node>.jsonl so that several
// machines syncing the same hub never conflict on one append-only file. node id
// defaults to the hostname (override with HUBD_NODE). journalFiles() merges all
// journal*.jsonl on read, so legacy single-file journal.jsonl is still picked up.
//
// On macOS the hostname is what the network last handed out: a Mac that moved to another network
// came back as under the name the new network gave it instead of its own and wrote from then on as a second node,
// a journal, a beat and queues of a name nobody knew, its own beat going quiet for its peers. The
// name the owner set (LocalHostName) does not follow the network; it is read there instead.
export function machineName() {
  if (process.platform === 'darwin') {
    try { const n = execFileSync('scutil', ['--get', 'LocalHostName'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 }).trim(); if (n) return n; } catch {}
  }
  return os.hostname();
}
export const JOURNAL_NODE = (process.env.HUBD_NODE || machineName() || 'node')
  .split('.')[0].toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'node';

// Task ID prefix: by default the same as JOURNAL_NODE, but can be overridden with
// HUBD_TASK_ID_PREFIX to avoid leaking hostnames into task IDs that get cited in
// public places (issue trackers, PR branches, chat rooms).
// The prefix is sanitised the same way as JOURNAL_NODE: lowercase, no dots, max 40.
// This does NOT change any existing IDs — only new tasks get the new prefix.
// nextLocalSeq() scans for both the old (JOURNAL_NODE) and new (TASK_ID_PREFIX)
// patterns so the sequence counter never resets.
export const TASK_ID_PREFIX = (() => {
  const raw = process.env.HUBD_TASK_ID_PREFIX;
  if (!raw) return JOURNAL_NODE;
  return raw.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || JOURNAL_NODE;
})();

// Hub paths derive from a base dir. setHubBase() repoints them — the HTTP transport
// calls it per request to serve a per-tenant directory (tenants/<hash>); stdio and
// the CLI just use the one default base. Safe ONLY because every run* tool is fully
// synchronous: never add `await` inside a tool implementation, or a concurrent HTTP
// request could swap the base mid-call.
export let HUB, PROJ, HISTORY, JOURNAL, TASKS, CLAIMS, TASK_EVENTS, RESOURCES, PRESENCE;
// What a module remembers about the hub it was reading is dropped when the base moves: each
// such module says here how.
const baseListeners = [];
export function onBaseChange(fn) { baseListeners.push(fn); }
export function setHubBase(dir) {
  HUB = dir;
  PROJ = path.join(HUB, 'projects');
  HISTORY = path.join(PROJ, 'history');
  RESOURCES = path.join(HUB, 'resources');
  PRESENCE = path.join(HUB, 'presence');
  JOURNAL = path.join(HUB, `journal.${JOURNAL_NODE}.jsonl`);
  TASKS = path.join(HUB, 'tasks.json');
  CLAIMS = path.join(HUB, 'claims.json');
  TASK_EVENTS = path.join(HUB, `tasks.${JOURNAL_NODE}.events.jsonl`);
  for (const fn of baseListeners) fn();
}
setHubBase(resolveHub());

/* The hub's directories, made by whatever is about to write (ensureProtocol, the MCP server per
 * tenant) — never by pointing at a base. setHubBase() used to create all four, so a CLI that only
 * read — `hub gc --json`, `hub status` — left presence/ projects/ resources/ behind in a hub it had
 * merely looked at. A reader copes with a directory that is not there; atomicWrite and the lock
 * make the parent of what they write, so a writer that skipped this still lands. */
export function ensureHubDirs() {
  for (const d of [PROJ, HISTORY, RESOURCES, PRESENCE]) fs.mkdirSync(d, { recursive: true });
}

/* A CLI command that only reads turns this on before it runs (cli.mjs, the read-only table). The
 * engine then skips the writes it would otherwise make in passing while reading: the task cache
 * rebuilt by loadTasks(), the environment baseline. Both are derived files the next writing
 * command makes again, so a read loses nothing by not making them. */
export let READ_ONLY = false;
export function setReadOnly(on) { READ_ONLY = !!on; }
export const isReadOnly = () => READ_ONLY;

export const now = () => new Date().toISOString().slice(0, 16).replace('T', ' ');
// Parse a stored "YYYY-MM-DD HH:MM" timestamp as UTC (the format now() writes).
// Without the trailing 'Z', JS Date() treats the string as local time — wrong.
export const parseTs = (s) => {
  const t = String(s).replace(' ', 'T');
  // now() writes "YYYY-MM-DD HH:MM" (no zone) — treat as UTC. But some entries
  // already carry a zone (e.g. ISO "...Z"); don't double-append and break them.
  return new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(t) ? t : t + 'Z');
};
// Unicode-aware: keeps letters/numbers of any script (no literal non-ASCII in source).
export const slugify = (s) => String(s).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'project';
/** A multi-tenant token's workspace directory name, the same for the MCP server and the board. */
export const tenantKey = (token) => crypto.createHash('sha256').update(String(token)).digest('hex').slice(0, 40);
/* A commons is a tenant whose key is published on purpose: anyone may read it and anyone may add
 * to it, and nobody may take away from it (docs/commons.md). HUBD_COMMONS names them, each as its
 * key or as the 40-hex directory name the key hashes to, so a server can list one without
 * writing the key into its config. Both the MCP server and the board read it. */
export function commonsTenants() {
  const out = new Set();
  for (const w of String(process.env.HUBD_COMMONS || '').split(/[\s,]+/).filter(Boolean))
    out.add(/^[0-9a-f]{40}$/.test(w) ? w : tenantKey(w));
  return out;
}
export const isCommons = (dir) => !!dir && commonsTenants().has(path.basename(dir));
/** A string matched literally inside a RegExp. */
export const escRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** A value as one line: runs of whitespace are one space, nothing is ''. */
export const oneLine = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();
