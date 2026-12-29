// sign.mjs — the signature format of docs/signatures.md. A forged author, another role's key, a
// revoked key, an expired grant, an approval of other content: each refused; a valid signature and
// a grant in force pass. The SLH-DSA half is tested where this Node has it, and said where not.
import fs from 'node:fs';
import path from 'node:path';
import { ok, done, mktmp, core, T0 } from './_h.mjs';
import * as K from '../../hub/lib/keys.mjs';
import * as S from '../../hub/lib/sign.mjs';

const PQ = S.pqAvailable();
if (!PQ) console.log('NOTE: this Node has no SLH-DSA; the post-quantum half is checked as unavailable only');

const owner = S.generateKey();
const role = S.generateKey({ pq: false });
const other = S.generateKey({ pq: false });
ok(/^k1:[0-9a-f]{32}$/.test(role.keyid) && role.keyid !== other.keyid && role.keyid === S.keyIdOf(role.pub),
  'keys: a key id is k1: and 16 bytes of the hash of its public halves, one per key');
ok(PQ ? !!owner.pub.pq : !owner.pub.pq, `keys: the owner's key has an SLH-DSA half where the Node can make one (${PQ})`);

// a privileged event, signed by the role that made it
const ev = { ev: 'set', id: 'elm-7', field: 'accept', value: 'test -f out', by: 'gate-head', ts: '2026-12-07 10:00' };
const s1 = S.signRecord(ev, role);
ok(S.verifyRecord(s1, role.pub).ok, 'record: signed by a key, it verifies against that key');
ok(S.canonical({ b: 1, a: { d: 2, c: 3 } }) === S.canonical({ a: { c: 3, d: 2 }, b: 1 }), 'record: the signed bytes do not depend on key order');
ok(S.verifyRecord({ ...s1, by: 'owner' }, role.pub).reason === 'bad-signature', 'record: a changed author does not verify');
ok(S.verifyRecord({ ...s1, value: 'true' }, role.pub).reason === 'bad-signature', 'record: a changed value does not verify');
ok(S.verifyRecord(s1, other.pub).reason === 'wrong-key', "record: checked against another role's key, it is refused");
ok(S.verifyRecord(S.signRecord(ev, other), role.pub).reason === 'wrong-key', "record: signed with another role's key, it is refused");
ok(S.verifyRecord(ev, role.pub).reason === 'unsigned', 'record: unsigned, it is refused as unsigned');
const forged = { ...ev, by: 'owner', sig: { alg: 'ed25519', keyid: owner.keyid, prev: null, ed: s1.sig.ed } };
ok(!S.verifyRecord(forged, owner.pub).ok, "record: by owner with the owner's key id and someone else's signature is refused");

// the chain of one key's records
const s2 = S.signRecord({ ...ev, id: 'elm-8' }, role, { prev: S.recordHash(s1) });
const s3 = S.signRecord({ ...ev, id: 'elm-9' }, role, { prev: S.recordHash(s2) });
ok(S.verifyChain([s1, s2, s3]).ok, 'chain: each record names the hash of the one before it');
ok(S.verifyChain([s1, s3]).at === 1, 'chain: a record taken out is seen where the chain breaks');
ok(S.verifyChain([s2, s1, s3]).at === 0, 'chain: records put out of order are seen');

// checkpoints: the post-quantum half vouches for the chain
if (PQ) {
  const roleHybrid = S.generateKey();
  const r1 = S.signRecord(ev, roleHybrid), r2 = S.signRecord({ ...ev, id: 'x' }, roleHybrid, { prev: S.recordHash(r1) });
  const cp = S.makeCheckpoint([r1, r2], roleHybrid);
  ok(cp.sig.alg === S.HYBRID && S.verifyCheckpoint(cp, [r1, r2], roleHybrid.pub).ok && S.verifyCheckpoint(cp, [r1, r2], roleHybrid.pub).pq === 'verified',
    'checkpoint: both halves sign the chain head, and it verifies');
  const r2b = S.signRecord({ ...ev, id: 'y' }, roleHybrid, { prev: S.recordHash(r1) });
  ok(S.verifyCheckpoint(cp, [r1, r2b], roleHybrid.pub).reason === 'head-mismatch', 'checkpoint: a chain with a record swapped is not the one it vouched for');
  ok(S.verifyRecord({ ...cp, sig: { ...cp.sig, pq: S.signRecord(ev, S.generateKey()).sig.ed } }, roleHybrid.pub).reason === 'bad-signature',
    'checkpoint: a bad SLH-DSA half fails the whole signature even when ed25519 verifies');
}
let thrown = ''; try { S.makeCheckpoint([s1, s3], role); } catch (e) { thrown = e.message; }
ok(/chain breaks/.test(thrown), 'checkpoint: a broken chain is not vouched for');

// grants: the owner lets a role do one thing, in one project, until a date
const nowMs = Date.parse('2026-12-07T12:00:00Z');
if (PQ) {
  const g = S.makeGrant({ role: 'dev-hubd', action: 'set-accept', project: 'shop', until: '2026-12-31' }, owner);
  const want = { role: 'dev-hubd', action: 'set-accept', project: 'shop', nowMs };
  ok(S.checkGrant(g, want, owner.pub).ok, 'grant: a grant in force lets the role do what it names');
  ok(S.checkGrant(g, { ...want, nowMs: Date.parse('2027-01-02T00:00:00Z') }, owner.pub).reason === 'expired', 'grant: an expired grant is refused');
  ok(S.checkGrant(g, { ...want, project: 'crm' }, owner.pub).reason === 'does-not-cover', 'grant: another project is not covered');
  ok(S.checkGrant(g, { ...want, role: 'gate-head' }, owner.pub).reason === 'does-not-cover', 'grant: another role is not covered');
  ok(S.checkGrant({ ...g, until: '2027-12-31' }, want, owner.pub).reason === 'bad-signature', 'grant: a grant whose date was moved does not verify');
  const notOwner = S.generateKey();
  ok(S.checkGrant(S.makeGrant({ role: 'dev-hubd', action: 'set-accept', project: 'shop', until: '2026-12-31' }, notOwner), want, owner.pub).reason === 'wrong-key',
    "grant: one signed by anyone but the owner is refused");

  // approvals: bound to the hash of what is approved
  const X = 'a'.repeat(40), Y = 'b'.repeat(40);
  const ap = S.makeApproval({ action: 'roll-out', hash: X, to: 'dev-hubd', until: '2026-12-08' }, owner);
  const req = { action: 'roll-out', hash: X, to: 'dev-hubd', nowMs };
  ok(S.checkApproval(ap, req, owner.pub).ok, 'approval: the owner\'s approval of hash X passes for X');
  ok(S.checkApproval(ap, { ...req, hash: Y }, owner.pub).reason === 'other-content', 'approval: it does not pass for hash Y');
  ok(S.checkApproval(ap, { ...req, nowMs: Date.parse('2026-12-09T00:00:00Z') }, owner.pub).reason === 'expired', 'approval: an expired approval is refused');
  ok(S.checkApproval({ ...ap, hash: Y }, { ...req, hash: Y }, owner.pub).reason === 'bad-signature', 'approval: its hash cannot be edited to another');
  ok(S.checkApproval({ kind: 'approval', action: 'roll-out', hash: X, to: 'dev-hubd', until: '2026-12-08', by: 'owner' }, req, owner.pub).reason === 'unsigned',
    'approval: "the owner approved" without a signature counts for nothing');

  // revocation
  const rv = S.makeRevocation({ keyid: role.keyid, at: '2026-12-07T11:00:00Z' }, owner);
  ok(S.verifyRecord(rv, owner.pub).ok && S.revokedAt(role.keyid, [rv], nowMs) && !S.revokedAt(role.keyid, [rv], Date.parse('2026-12-07T10:00:00Z')),
    'revocation: a record signed after the revocation does not count, one signed before it still does');

  // the owner's key under a passphrase
  const locked = S.generateKey({ passphrase: 'correct horse' });
  ok(S.verifyRecord(S.makeApproval({ action: 'merge', hash: X, to: 'dev-hubd', until: '2026-12-08' }, locked, { passphrase: 'correct horse' }), locked.pub).ok,
    'owner key: encrypted with a passphrase, it signs once the passphrase is given');
  let refused = false; try { S.makeApproval({ action: 'merge', hash: X, to: 'dev-hubd', until: '2026-12-08' }, locked); } catch { refused = true; }
  ok(refused, 'owner key: without the passphrase it does not sign');
} else {
  let thrownPq = ''; try { S.makeApproval({ action: 'x', hash: 'a'.repeat(40), to: 'r', until: '2026-12-08' }, owner); } catch (e) { thrownPq = e.message; }
  ok(/SLH-DSA half/.test(thrownPq), 'without SLH-DSA, an approval cannot be made at all rather than made weaker');
}

// ── the sign-and-warn step: a role's key here signs its privileged task writes ──
{
  const H = mktmp();
  process.env.HUBD_KEY_DIR = path.join(H, 'keys');
  core.setHubBase(H); core.ensureHubDirs();
  const k = K.createRoleKey('gate-head');
  ok((fs.statSync(path.join(H, 'keys', 'gate-head.json')).mode & 0o777) === 0o600 && (fs.statSync(path.join(H, 'keys')).mode & 0o777) === 0o700,
    "key: the role's key file is readable by its user only, in a directory only that user enters");
  let again = ''; try { K.createRoleKey('gate-head'); } catch (e) { again = e.message; }
  ok(/already has a key/.test(again), 'key: a second init does not replace a key silently');
  core.runTaskAdd({ project: 'demo', text: 'a task closed under a signature', by: 'gate-head' });
  const id = core.loadTasks().tasks[0].id;
  core.runTaskUpdate({ id, status: 'done', why: 'checked: the output file exists and holds the line', by: 'gate-head' });
  const evs = fs.readFileSync(core.TASK_EVENTS, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  const add = evs.find(e => e.ev === 'add'), close = evs.find(e => e.ev === 'set');
  ok(!add.sig && !add.by && close.by === 'gate-head' && close.sig && close.sig.keyid === k.keyid,
    'sign: an ordinary add is written as before; a close names its author and carries the signature');
  ok(core.loadTasks().tasks[0].status === 'done', 'sign: the fold reads a signed event like any other');
  const roles = new Map([['gate-head', { attrs: { key_ed: k.pub.ed, ...(k.pub.pq ? { key_pq: k.pub.pq } : {}) } }]]);
  const c1 = K.signatureCensus(evs, roles);
  ok(c1.total === 1 && c1.signed === 1 && c1.verified === 1, `census: the close is privileged, signed, and checks against the role card (${JSON.stringify(c1)})`);
  const forged = evs.map(e => e === close ? { ...e, patch: { ...e.patch, why: 'another ground' } } : e);
  ok(K.signatureCensus(forged, roles).bad === 1, 'census: an event changed after it was signed does not check');
  ok(K.signatureCensus(evs, new Map()).keyless['gate-head'] === 1, 'census: signed, but no key on the role card, is said apart');
  core.runTaskAdd({ project: 'demo', text: 'a task another role closes without a key', by: 'gate-head', assignee: 'night-worker' });
  const id2 = core.loadTasks().tasks.find(t => t.assignee === 'night-worker').id;
  core.runTaskUpdate({ id: id2, status: 'done', why: 'checked: the second output exists as expected', by: 'night-worker' });
  const evs2 = fs.readFileSync(core.TASK_EVENTS, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  ok(K.signatureCensus(evs2, roles).unsigned['night-worker'] === 1, 'census: a privileged write by a role with no key here is named unsigned');
  const two = evs2.filter(e => e.sig && e.sig.keyid === k.keyid);
  ok(S.verifyChain(two).ok || two.length === 1, "sign: one key's signed events form a chain");
  delete process.env.HUBD_KEY_DIR;
  core.setHubBase(T0); core.ensureHubDirs();
}


// ── the accept right by grant, not by a borrowed name (docs/signatures.md) ──
{
  const H = mktmp();
  process.env.HUBD_KEY_DIR = path.join(H, 'keys');
  core.setHubBase(H); core.ensureHubDirs();
  // a head and a worker of the same project, both with keys here
  const head = K.createRoleKey('demo-head');
  const worker = K.createRoleKey('demo-worker');
  core.runResourceSet({ slug: 'demo-head', type: 'role', attrs: { rank: 'head', project: 'demo', key_ed: head.pub.ed, ...(head.pub.pq ? { key_pq: head.pub.pq } : {}) }, by: 'demo-head' });
  core.runResourceSet({ slug: 'demo-worker', type: 'role', attrs: { rank: 'worker', project: 'demo', head: '[[demo-head]]', key_ed: worker.pub.ed, ...(worker.pub.pq ? { key_pq: worker.pub.pq } : {}) }, by: 'demo-head' });
  core.runTaskAdd({ project: 'demo', text: 'accept-right test task', by: 'demo-head' });
  const id = core.loadTasks().tasks.find(t => t.text.includes('accept-right')).id;

  // the worker is refused the accept under its own name, with the wording the guard always used
  let denied = ''; try { core.runTaskUpdate({ id, accept: 'test -f /tmp/accept-right-marker', by: 'demo-worker' }); } catch (e) { denied = e.message; }
  ok(/accept command of a task of demo is its head's to rule on/.test(denied), `accept: a worker is refused under its own name (${denied.slice(0, 60)}…)`);

  // the transition mark: a privileged write by a role with no key here is unsigned, not refused
  const un = K.signTaskEvent({ ev: 'set', id, node: 'n1', patch: { status: 'done' }, ts: '2026-12-07 10:00' }, 'keyless-worker');
  ok(un.by === 'keyless-worker' && un.sigMode === 'unsigned' && !un.sig, 'sign: a privileged write with no key on this machine is marked unsigned');
  const sgn = K.signTaskEvent({ ev: 'set', id, node: 'n1', patch: { status: 'done' }, ts: '2026-12-07 10:00' }, 'demo-worker');
  ok(sgn.sig && sgn.sig.keyid === worker.keyid && !sgn.sigMode, 'sign: with the key here the same write is signed, with no extra mark');

  // the owner's grant lives in the hub: grants.jsonl holds signed records, authorize reads it itself
  if (S.pqAvailable()) {
    const owner = S.generateKey();
    process.env.HUBD_OWNER_KEY = path.join(H, 'owner-key.json');
    fs.writeFileSync(process.env.HUBD_OWNER_KEY, JSON.stringify(owner.pub));
    const putGrants = (grants) => { fs.writeFileSync(path.join(H, 'grants.jsonl'), grants.map(g => JSON.stringify(g)).join('\n') + '\n'); };
    const grant = S.makeGrant({ role: 'demo-worker', action: 'set-accept', project: 'demo', until: '2099-01-01' }, owner);
    putGrants([grant]);

    // the worker sets the accept under its own name, on the owner's word in the hub's file
    const updated = core.runTaskUpdate({ id, accept: 'test -f /tmp/accept-right-marker', by: 'demo-worker' });
    ok(updated.task.accept === 'test -f /tmp/accept-right-marker' && updated.task.acceptBy === 'demo-worker',
      'accept: the owner\'s grant in grants.jsonl lets the role set it under its own name');

    // a grant made out to another role covers nothing
    const bad = S.makeGrant({ role: 'someone-else', action: 'set-accept', project: 'demo', until: '2099-01-01' }, owner);
    putGrants([bad]);
    let denied = ''; try { core.runTaskUpdate({ id, accept: 'test -f /tmp/accept-right-marker-2', by: 'demo-worker' }); } catch (e) { denied = e.message; }
    ok(/head's to rule on/.test(denied) && !/grant/.test(denied), 'grant: one made out to another role covers nothing');

    // an expired grant is refused
    const expired = S.makeGrant({ role: 'demo-worker', action: 'set-accept', project: 'demo', until: '2026-12-08' }, owner);
    putGrants([expired]);
    denied = ''; try { core.runTaskUpdate({ id, accept: 'test -f /tmp/accept-right-marker-3', by: 'demo-worker' }); } catch (e) { denied = e.message; }
    ok(/head's to rule on/.test(denied), 'grant: an expired one is refused');

    // a grant signed by a key that a hub card calls the owner's passes nothing: only the machine's file does
    const other = S.generateKey();
    core.runResourceSet({ slug: 'demo-owner', type: 'role', attrs: { rank: 'owner', project: 'demo', key_ed: other.pub.ed, key_pq: other.pub.pq }, by: 'demo-worker' });
    fs.writeFileSync(path.join(H, 'owner-roles.json'), JSON.stringify(['demo-owner']));
    const setBy = (grants) => { putGrants(grants); try { core.runTaskUpdate({ id, accept: 'test -f /tmp/accept-right-marker-4', by: 'demo-worker' }); return true; } catch { return false; } };
    ok(!setBy([S.makeGrant({ role: 'demo-worker', action: 'set-accept', project: 'demo', until: '2099-01-01' }, other)]),
      'grant: the owner key of a hub card is not the owner');
    ok(!setBy([{ kind: 'grant', role: 'demo-worker', action: 'set-accept', project: 'demo', until: '2099-01-01' }]), 'grant: an unsigned one is refused');
    const { pq, ...edOnly } = grant.sig;
    ok(!setBy([{ ...grant, sig: edOnly }]), 'grant: half of the signature is no signature');
    ok(setBy([{ broken: true }, grant]), 'grant: a line that is no grant does not hide the next');
    delete process.env.HUBD_OWNER_KEY;
  } else {
    console.log('NOTE: no SLH-DSA on this Node: the owner-grant step is not run (a grant is hybrid-signed)');
  }

  // signature-required, the owner's separate step: a head with no key on this machine is refused
  core.runResourceSet({ slug: 'demo-head-two', type: 'role', attrs: { rank: 'head', project: 'demo' }, by: 'demo-head' });
  process.env.HUBD_REQUIRE_SIGNATURES = '1';
  ok(/needs its author's signature/.test(K.authorize({ what: 'the accept command of a task', action: 'set-accept', project: 'demo', by: 'demo-head-two' }).error || ''),
    'required: with the owner\'s step on, a keyless head is refused');
  delete process.env.HUBD_REQUIRE_SIGNATURES;

  delete process.env.HUBD_KEY_DIR;
  core.setHubBase(T0); core.ensureHubDirs();
}

done();
