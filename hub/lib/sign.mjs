// sign.mjs — the signature format of docs/signatures.md: keys, signed records, checkpoints,
// grants and owner approvals. Pure functions over node:crypto; nothing here reads or writes the hub.
import crypto from 'node:crypto';

export const DOMAIN = 'hubd-sig-v1\n';
export const ED = 'ed25519';
export const PQ = 'slh-dsa-sha2-128s';
export const HYBRID = `${ED}+${PQ}`;

/** Whether this Node can make and check SLH-DSA signatures (Node 24 with OpenSSL 3.5). */
export function pqAvailable() {
  try { crypto.generateKeyPairSync(PQ); return true; } catch { return false; }
}

const pubDer = (k) => k.export({ format: 'der', type: 'spki' });
const b64 = (buf) => Buffer.from(buf).toString('base64');
const unb64 = (s) => Buffer.from(String(s || ''), 'base64');
export const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');

/** `k1:` and the first 16 bytes, hex, of the SHA-256 of the key's public halves (ed, then pq). */
export function keyIdOf(pub) {
  const parts = [unb64(pub.ed), pub.pq ? unb64(pub.pq) : Buffer.alloc(0)];
  return 'k1:' + crypto.createHash('sha256').update(Buffer.concat(parts)).digest('hex').slice(0, 32);
}

/** A new key: { pub: { ed, pq? } (base64 SPKI DER), priv: { ed, pq? } (PKCS#8 PEM), keyid }.
 *  `pq: false`, or a Node without SLH-DSA, gives an ed25519-only key. With `passphrase`, the
 *  private halves are encrypted (the owner's key). */
export function generateKey({ pq = true, passphrase = null } = {}) {
  const enc = passphrase ? { cipher: 'aes-256-cbc', passphrase } : {};
  const ed = crypto.generateKeyPairSync(ED);
  const pub = { ed: b64(pubDer(ed.publicKey)) };
  const priv = { ed: ed.privateKey.export({ format: 'pem', type: 'pkcs8', ...enc }) };
  if (pq && pqAvailable()) {
    const s = crypto.generateKeyPairSync(PQ);
    pub.pq = b64(pubDer(s.publicKey));
    priv.pq = s.privateKey.export({ format: 'pem', type: 'pkcs8', ...enc });
  }
  return { pub, priv, keyid: keyIdOf(pub) };
}

/** Stable JSON: keys sorted at every level, `sig` left out at the top. */
export function canonical(rec) {
  const sort = (v) => Array.isArray(v) ? v.map(sort)
    : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map(k => [k, sort(v[k])])) : v;
  const { sig, ...rest } = rec || {};
  return JSON.stringify(sort(rest));
}
const signedBytes = (rec) => Buffer.from(DOMAIN + canonical(rec), 'utf8');
/** The hash a chain links to: of the record with its signature, so the next record pins both. */
export const recordHash = (rec) => sha256(DOMAIN + canonical(rec) + '\n' + JSON.stringify(rec.sig || null));

const privKey = (pem, passphrase) => crypto.createPrivateKey(passphrase ? { key: pem, passphrase } : pem);
const pubKey = (der) => crypto.createPublicKey({ key: unb64(der), format: 'der', type: 'spki' });

/** Sign a record with ed25519 and link it to `prev` (the recordHash of this key's previous
 *  signed record, or null for the first). `hybrid: true` adds the SLH-DSA half (approvals,
 *  checkpoints, grants). Returns a new record with `sig`. */
export function signRecord(rec, key, { prev = null, hybrid = false, passphrase = null } = {}) {
  const sig = { alg: hybrid ? HYBRID : ED, keyid: key.keyid };
  if (!hybrid) sig.prev = prev;
  const body = { ...rec, sig: undefined };
  delete body.sig;
  const withMeta = { ...body, _sig: { alg: sig.alg, keyid: sig.keyid, prev: sig.prev ?? null } };
  const bytes = signedBytes(withMeta);
  sig.ed = b64(crypto.sign(null, bytes, privKey(key.priv.ed, passphrase)));
  if (hybrid) {
    if (!key.priv.pq) throw new Error('a hybrid signature needs the SLH-DSA half of the key, and this key has none');
    sig.pq = b64(crypto.sign(null, bytes, privKey(key.priv.pq, passphrase)));
  }
  return { ...body, sig };
}

/** Check a record's signature against `pub` ({ ed, pq? }).
 *  { ok, reason, pq: 'verified' | 'unavailable' | 'absent' }. A hybrid signature is ok only when
 *  both halves verify; on a Node without SLH-DSA the PQ half cannot be checked, and ok is false
 *  with reason 'pq-unavailable' unless `allowPqUnavailable` (the sign-and-warn step). */
export function verifyRecord(rec, pub, { allowPqUnavailable = false } = {}) {
  const sig = rec && rec.sig;
  if (!sig || !sig.ed || !sig.keyid) return { ok: false, reason: 'unsigned', pq: 'absent' };
  if (sig.keyid !== keyIdOf(pub)) return { ok: false, reason: 'wrong-key', pq: 'absent' };
  const { sig: _, ...body } = rec;
  const bytes = signedBytes({ ...body, _sig: { alg: sig.alg, keyid: sig.keyid, prev: sig.prev ?? null } });
  let edOk = false;
  try { edOk = crypto.verify(null, bytes, pubKey(pub.ed), unb64(sig.ed)); } catch {}
  if (!edOk) return { ok: false, reason: 'bad-signature', pq: 'absent' };
  if (sig.alg === ED) return { ok: true, reason: null, pq: 'absent' };
  if (sig.alg !== HYBRID) return { ok: false, reason: 'unknown-algorithm', pq: 'absent' };
  if (!pub.pq || !sig.pq) return { ok: false, reason: 'pq-missing', pq: 'absent' };
  if (!pqAvailable()) return { ok: allowPqUnavailable, reason: 'pq-unavailable', pq: 'unavailable' };
  let pqOk = false;
  try { pqOk = crypto.verify(null, bytes, pubKey(pub.pq), unb64(sig.pq)); } catch {}
  return pqOk ? { ok: true, reason: null, pq: 'verified' } : { ok: false, reason: 'bad-signature', pq: 'verified' };
}

/** Check that `records` (one key's signed records, oldest first) form an unbroken chain.
 *  { ok, at } — `at` is the index of the first record whose prev does not match. */
export function verifyChain(records) {
  let prev = null;
  for (let i = 0; i < records.length; i++) {
    if ((records[i].sig?.prev ?? null) !== prev) return { ok: false, at: i };
    prev = recordHash(records[i]);
  }
  return { ok: true, at: null, head: prev };
}

/** A checkpoint: the key's chain head and length, signed with both halves. */
export function makeCheckpoint(records, key, opts = {}) {
  const c = verifyChain(records);
  if (!c.ok) throw new Error(`the chain breaks at record ${c.at}: a checkpoint would vouch for a gap`);
  return signRecord({ kind: 'checkpoint', keyid: key.keyid, head: c.head, n: records.length }, key, { ...opts, hybrid: true });
}

/** Whether `cp` vouches for `records`: its signature verifies and its head is their chain head. */
export function verifyCheckpoint(cp, records, pub, opts = {}) {
  const v = verifyRecord(cp, pub, opts);
  if (!v.ok) return v;
  const c = verifyChain(records.slice(0, cp.n));
  if (!c.ok || c.head !== cp.head || records.length < cp.n) return { ok: false, reason: 'head-mismatch', pq: v.pq };
  return v;
}

const until = (u) => { const t = Date.parse(u); return Number.isFinite(t) ? t : NaN; };

/** The owner's grant: `role` may `action` in `project` until `until` (ISO date). */
export function makeGrant({ role, action, project, until: u }, ownerKey, opts = {}) {
  if (!role || !action || !project || !Number.isFinite(until(u))) throw new Error('a grant names a role, an action, a project and an end date');
  return signRecord({ kind: 'grant', role, action, project, until: u }, ownerKey, { ...opts, hybrid: true });
}
/** Whether `grant` lets `role` do `action` in `project` at `nowMs`. { ok, reason }. */
export function checkGrant(grant, { role, action, project, nowMs = Date.now() }, ownerPub, opts = {}) {
  if (!grant || grant.kind !== 'grant') return { ok: false, reason: 'not-a-grant' };
  const v = verifyRecord(grant, ownerPub, opts);
  if (!v.ok) return { ok: false, reason: v.reason };
  if (grant.role !== role || grant.action !== action || grant.project !== project) return { ok: false, reason: 'does-not-cover' };
  if (!(until(grant.until) > nowMs)) return { ok: false, reason: 'expired' };
  return { ok: true, reason: null };
}

/** The owner's approval of `action` on content with hash `hash`, for `to`, until `until`. */
export function makeApproval({ action, hash, to, until: u }, ownerKey, opts = {}) {
  if (!action || !/^[0-9a-f]{40,64}$/.test(String(hash || '')) || !to || !Number.isFinite(until(u)))
    throw new Error('an approval names an action, the hex hash of what it approves, whom it is for, and an end date');
  return signRecord({ kind: 'approval', action, hash, to, until: u }, ownerKey, { ...opts, hybrid: true });
}
/** Whether `appr` approves `action` on exactly `hash` for `to` at `nowMs`. { ok, reason }. */
export function checkApproval(appr, { action, hash, to, nowMs = Date.now() }, ownerPub, opts = {}) {
  if (!appr || appr.kind !== 'approval') return { ok: false, reason: 'not-an-approval' };
  const v = verifyRecord(appr, ownerPub, opts);
  if (!v.ok) return { ok: false, reason: v.reason };
  if (appr.hash !== hash) return { ok: false, reason: 'other-content' };
  if (appr.action !== action || appr.to !== to) return { ok: false, reason: 'does-not-cover' };
  if (!(until(appr.until) > nowMs)) return { ok: false, reason: 'expired' };
  return { ok: true, reason: null };
}

/** The owner's revocation of a key, from `at` (ISO time) on. */
export function makeRevocation({ keyid, at }, ownerKey, opts = {}) {
  if (!keyid || !Number.isFinite(until(at))) throw new Error('a revocation names a key and a time');
  return signRecord({ kind: 'revocation', keyid, at }, ownerKey, { ...opts, hybrid: true });
}
/** Whether a record signed by a key at `signedAtMs` still counts, given verified revocations. */
export function revokedAt(keyid, revocations, signedAtMs) {
  return revocations.some(r => r.kind === 'revocation' && r.keyid === keyid && until(r.at) <= signedAtMs);
}
