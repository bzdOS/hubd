# Signatures: a privileged write carries proof of who made it

Status: the first step, sign and warn. The format is `hub/lib/sign.mjs`; `hub key init <role>`
makes a role's key on a machine, a privileged task write by a role whose key is there is signed,
and `hub doctor` counts the privileged task events of the last 30 days that are signed, check
against the key on the role card, or are not signed. Nothing is refused yet; checkpoints, grants,
approvals and the owner's key are format and tests only.

## The problem

`--by` is a string. Any process that can write to the hub can write `--by owner` or the name of a
project's head, and every check of rights that hubd makes rests on that string: who may set an
`accept`, close a task, replace another author's text, add a law, change a role card. The checks
are right about who should be allowed. They cannot tell who actually wrote.

The one way around a refusal is to sign as someone else, and that is the thing to make impossible:
a role that needs a right gets it from the owner, explicitly, instead of borrowing a name.

## What is signed

Only privileged events. Everyday writes (a report, a note, a queue message) stay as they are.

| event | why |
|---|---|
| a task's `accept` set or changed | it decides what closes the task unattended |
| a task closed, or its status changed, by anyone but its assignee | the close guard's exceptions |
| another author's task text replaced | authorship |
| a cross-project review verdict (`hub task review`) | it decides when a held task may start and close |
| a law added, changed or retired | it binds every role of a project |
| a role card's status or keys changed | it changes who can sign |
| an owner approval | below |

## Keys

**Algorithms.** Two signatures, and a signature is valid only when both verify:

- **ed25519** on every privileged event: 64 bytes, well under a millisecond to sign.
- **SLH-DSA-SHA2-128s** (FIPS 205, a hash-based signature) as the post-quantum half. No lattice
  schemes (ML-DSA, Falcon): trust in structured lattices is lower than in hash functions, and
  SLH-DSA's security rests on the hash alone.

Every signature names its algorithm, so the scheme can change without changing the format.

**Cost, measured** (Node 24, OpenSSL 3.5): an SLH-DSA-SHA2-128s signature is 7856 bytes and takes
about **one second** to make; it verifies in 2 ms. Signing every privileged event with it would
add a second to every task close and about 10 KB of base64 to the event log each time (a fleet
hub closes around 2000 tasks a month: 20 MB a month of signatures in files every node reads).

So the post-quantum half signs **checkpoints**, not events:

- each privileged event carries an ed25519 signature and the hash of the previous privileged event
  of the same key (a chain per key);
- a key signs its chain head with SLH-DSA at a checkpoint: every N events or once a day, whichever
  comes first, and on demand;
- an event is fully trusted once a checkpoint at or after it verifies. Before that, it is trusted
  on ed25519 alone, and `hub doctor` says how many events wait for a checkpoint.

An owner approval is rare and matters most: it carries both signatures directly.

**The root of trust** is the owner's key: an ed25519 + SLH-DSA pair in a file on the owner's own
machine, encrypted with a passphrase (or ed25519 replaced by a P-256 key in a hardware enclave). It
signs role cards with their public keys, delegations and approvals. It never leaves that machine.

**A role's key** is a pair in a file readable only by the role's Unix user (0600). Its public half
sits in the role's card, and the card is signed by the owner. Roles that run as one Unix user are
not protected from each other: whoever can read one key file can read the other. That is the
boundary of this scheme, and `hub doctor` names roles that share a user.

## Format

A signed record carries `sig`:

```json
{"alg": "ed25519", "keyid": "k1:3f9c…", "prev": "<sha256 of the previous signed record of this key>", "ed": "<base64>"}
```

The signed bytes are the record's canonical JSON (keys sorted, `sig` left out), prefixed by a
domain tag (`hubd-sig-v1\n`), so a signature over one kind of record cannot be replayed as another.

A checkpoint:

```json
{"kind": "checkpoint", "keyid": "k1:3f9c…", "head": "<sha256 of the last chained record>", "n": 412,
 "sig": {"alg": "ed25519+slh-dsa-sha2-128s", "keyid": "k1:3f9c…", "ed": "…", "slh": "…"}}
```

`keyid` is `k1:` and the first 16 bytes, in hex, of the SHA-256 of the key's public halves.

## Delegation instead of borrowed names

The owner signs a grant: "<role> may <action> in <project> until <date>". A role that needs to set
an `accept` on another project's task presents the grant; the check that refused it now passes on
the grant, and the event names both the role and the grant. Nobody writes under someone else's
name.

## Owner approvals

An approval is a record signed by the owner's key, both halves:
`approve: <action> · <sha256 of what is approved: a commit, a diff, a task's text> · until <date> · to <role>`.

It is bound to the hash: an approval of commit X does not carry to commit Y, nor an approval of a
task's text to its edited version. A role about to do what needs the owner's word (roll a commit
out to the fleet, merge to the main line, close a task the owner owns) checks for a valid approval
of exactly that hash. "The owner approved" written in a message, a task or a page, without a
signature, counts for nothing: it protects against a role that claims it and against text planted
in the data that claims it.

`hub approve <commit|task|action>` on the owner's machine asks for the key's passphrase (or a touch
of a hardware key) and writes the approval into the hub.

## History is not rewritten

Signed records plus git, which already chains every commit by hash, are the record. No anchor in
an external ledger: the owner decided against it, and the chain per key above makes a removed or
reordered event visible at the next checkpoint.

## Revocation

A key is revoked by a record signed by the owner. From then on hubd trusts nothing newer than the
revocation signed by that key, and `hub doctor` lists what was signed by it.

## Rollout

1. **Sign and warn.** Roles get keys; privileged writes are signed when a key is present; `hub
   doctor` names unsigned privileged events. Nothing is refused.
2. **Refuse.** A privileged write without a valid signature, or with a grant that expired or does
   not cover it, is refused. Before this step every node needs SLH-DSA in its Node (24 or later)
   to verify checkpoints.
3. **Signed sync.** mesh-sync commits are signed with ed25519 through git's ssh signing and checked
   on merge. OpenSSH has no post-quantum signatures, so this layer stays on the curve.

## Tests the refusal step must pass

- a forged `by`, a key of another role, a revoked key, an expired grant: refused;
- a valid signature, and a grant in force: accepted;
- an approval of hash X presented for hash Y: refused; an expired approval: refused;
- `by: owner` without the owner's signature: refused.
