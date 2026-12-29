// keys.mjs — a role's signing key on this machine, and the signing of privileged task events
// (docs/signatures.md, the sign-and-warn step). A key is a file readable by its Unix user only;
// whoever runs as that user can sign as the role, which is the boundary the design names.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as S from './sign.mjs';
import { HUB } from './base/env.mjs';
import { readObject, readText, replaceFile } from './base/fs.mjs';
import { canonProject } from './core/cards-read.mjs';
import { rulingRight } from './core/rules-read.mjs';

const keyDir = () => process.env.HUBD_KEY_DIR || path.join(os.homedir(), '.config', 'hubd', 'keys');
const keyFile = (role) => path.join(keyDir(), `${role}.json`);
const ROLE_RE = /^[a-z0-9][a-z0-9._-]*$/;

/** The role's key on this machine, or null. */
export function loadRoleKey(role) {
  if (!ROLE_RE.test(String(role || ''))) return null;
  // a key that is there and cannot be read is not a missing one: the next step would mint over it
  const k = readObject(keyFile(role), null);
  return k && k.keyid && k.priv && k.priv.ed && k.pub && k.pub.ed ? k : null;
}

function writeKey(role, k) {
  const dir = keyDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  replaceFile(keyFile(role), JSON.stringify(k, null, 1) + '\n', { mode: 0o600 });
}

/** Make the role's key here. Refused when one exists, unless `force` (the old one stops signing). */
export function createRoleKey(role, { force = false } = {}) {
  if (!ROLE_RE.test(String(role || ''))) throw new Error(`"${role}" is not a role name`);
  if (loadRoleKey(role) && !force) throw new Error(`${role} already has a key here (${keyFile(role)}); --force replaces it, and the old one must then be revoked`);
  const k = S.generateKey();
  const rec = { role, keyid: k.keyid, pub: k.pub, priv: k.priv, prev: null, created: new Date().toISOString() };
  writeKey(role, rec);
  return { role, keyid: k.keyid, pub: k.pub, file: keyFile(role) };
}

/* What is privileged in a task event (docs/signatures.md): an accept set, a status changed, a
 * text replaced; a task added with an accept; a verdict in an external review (it releases a
 * hold, so who gave it must be checkable). */
export function privilegedTaskEvent(evt) {
  if (!evt) return false;
  if (evt.ev === 'set') return !!evt.patch && ['accept', 'status', 'text'].some(k => k in evt.patch);
  if (evt.ev === 'add') return !!(evt.t && evt.t.accept);
  if (evt.ev === 'review') return !!(evt.r && evt.r.kind === 'verdict');
  return false;
}

/** A task event as it is written: a privileged one names its author and, when the author's key
 *  is on this machine, carries its signature, chained to the key's previous one. A keyless author
 *  is the sign-and-warn transition, not a refusal: the write goes through marked unsigned, and
 *  `hub doctor` is what names it. The signed record is byte for byte what signRecord makes — a
 *  mark of its own would change the bytes nodes already verify. */
export function signTaskEvent(evt, author) {
  if (!privilegedTaskEvent(evt)) return evt;
  const rec = { ...evt, by: author };
  const k = loadRoleKey(author);
  if (!k) return { ...rec, sigMode: 'unsigned' };
  const signed = S.signRecord(rec, k, { prev: k.prev ?? null });
  writeKey(author, { ...k, prev: S.recordHash(signed) });
  return signed;
}

/** The public key a role card holds (attrs key_ed, key_pq), or null. */
function cardKey(attrs) {
  if (!attrs || !attrs.key_ed) return null;
  return { ed: attrs.key_ed, ...(attrs.key_pq ? { pq: attrs.key_pq } : {}) };
}

/** Privileged task events since `sinceMs`, counted: { total, signed, verified, bad, unsigned: {by: n}, keyless: {by: n}, older }.
 *  `older`: written before events named their author, not in `total`.
 *  `verified`: the signature checks against the key on the signer's role card; `keyless`: signed,
 *  but the role card holds no key to check it with; `bad`: it does not check. */
export function signatureCensus(events, roles, { sinceMs = 0 } = {}) {
  const out = { total: 0, signed: 0, verified: 0, bad: 0, unsigned: {}, keyless: {}, older: 0 };
  for (const e of events) {
    if (!privilegedTaskEvent(e)) continue;
    const t = Date.parse(String(e.ts || '').replace(' ', 'T') + (/(Z|[+-]\d\d:?\d\d)$/.test(e.ts || '') ? '' : 'Z'));
    if (Number.isFinite(t) && t < sinceMs) continue;
    // Written before events named their author: history that cannot be signed now, said apart.
    if (!e.by && !e.sig) { out.older++; continue; }
    out.total++;
    const by = e.by || '(no author)';
    if (!e.sig) { out.unsigned[by] = (out.unsigned[by] || 0) + 1; continue; }
    out.signed++;
    const pub = cardKey(roles.get(by)?.attrs);
    if (!pub) { out.keyless[by] = (out.keyless[by] || 0) + 1; continue; }
    if (S.verifyRecord(e, pub, { allowPqUnavailable: true }).ok) out.verified++; else out.bad++;
  }
  return out;
}

/* ── Who may do a privileged act (docs/signatures.md) ──
 * The name in `--by` is a string anyone can write. A role that needs a right its name does not carry
 * gets it from the owner, as a signed grant kept in the hub, and acts under its own name instead of
 * borrowing a head's. */
/** The owner's public key as this machine knows it: { ed, pq }, or null. It is a file of the machine,
 *  put there by whoever administers it, and never a card of the hub: a card is written by the
 *  roles a grant is meant to bind, and one that named another key would make its author the owner. */
function ownerKey() {
  const k = readObject(process.env.HUBD_OWNER_KEY || '/etc/hubd/owner-key.json');
  return k && k.ed && k.pq ? { ed: k.ed, pq: k.pq } : null;
}

/** The first record of HUB/grants.jsonl that lets `by` do `action` in `project` now, or null. Both halves
 *  of the owner's signature are checked: on a Node without SLH-DSA no grant passes. */
function grantFor({ by, action, project, nowMs }) {
  const pub = ownerKey();
  if (!pub) return null;
  for (const line of (readText(path.join(HUB, 'grants.jsonl')) || '').split('\n')) {
    let grant = null;
    try { grant = JSON.parse(line); } catch { continue; }
    if (S.checkGrant(grant, { role: by, action, project, nowMs }, pub).ok) return grant;
  }
  return null;
}

/** May `by` do `action` in `project`: { ok, how: 'role' | 'grant', grant } or { ok: false, error }. The refusal
 *  reads as it always did. With HUBD_REQUIRE_SIGNATURES=1 (the owner's step, off by default) an author with
 *  no key on this machine is refused too. */
export function authorize({ what, action, project, by, nowMs = Date.now() }) {
  const right = rulingRight(project, by, what);
  const grant = right.ok ? null : grantFor({ by, action, project: canonProject(project), nowMs });
  if (!right.ok && !grant) return { ok: false, error: right.error };
  if (process.env.HUBD_REQUIRE_SIGNATURES === '1' && !loadRoleKey(by))
    return { ok: false, error: `${what} of ${canonProject(project)} needs its author's signature, and ${by} has no key on this machine (hub key init ${by})` };
  return { ok: true, how: grant ? 'grant' : 'role', grant };
}
