# Security

## Reporting

Open a [private security advisory](https://github.com/bzdOS/hubd/security/advisories/new)
rather than a public issue. There is no security@ address to write to; the
advisory is the channel.

## What the threat model actually is

hubd is a local tool by default: a CLI and an MCP server over stdio, reading and
writing one folder you own. In that shape there is no network surface at all, and
the security question is about **what leaves the machine**, not about who can
reach it.

Three properties are deliberate, and a bug in any of them is a security bug:

- **Runtime state never syncs.** `presence/`, `.qstate/`, `.env-state.json` and
  `journal.life.jsonl` are node-local and gitignored. The life braid in
  particular is opt-in, local-only, and never mesh-synced by design.
- **A private report stays private.** `hub_report({private:true})` routes to the
  local-only journal. Prefixed lines that would write into a *card* are refused
  in that mode, because cards are synced and the two together would publish what
  you asked to keep local.
- **Nothing is uploaded.** There is no telemetry, no phone-home, no vendor API in
  the loop. The package has zero runtime dependencies.

## Running it for a team

`hubd --http` is the one networked mode. It binds `127.0.0.1` unless told
otherwise, requires `HUBD_TOKEN` of 16+ characters (compared with
`timingSafeEqual`), and disables the tools that would let a remote caller reach
the host's filesystem or hold a connection open — `hub_sync` and both blocking
queue waits. Multi-tenant mode gives every token its own isolated workspace. See
[docs/self-hosting.md](docs/self-hosting.md). Put it behind TLS if it leaves
localhost; hubd does not terminate TLS itself.

## Signing and key boundary (transition)

A privileged task event (an accept set, a status change, a text replaced, a review verdict) names
its author and, when the author's key is on this machine (`hub key init <role>`), carries an
ed25519 signature. Without a local key the event is still written, marked `sigMode: unsigned` —
the sign-and-warn step: nothing is refused yet, `hub doctor` counts what is unsigned. Refusing
unsigned privileged writes is a separate step, off by default and turned on only by the owner
(`HUBD_REQUIRE_SIGNATURES=1`).

The right to a privileged act is still read from the role registry (a live head of the project,
or a fleet role). What is new is the owner's grant in `grants.jsonl`: a hybrid-signed record "<role> may <action>
in <project> until <date>", which lets a role act under its own name instead of borrowing a
head's. See [docs/signatures.md](docs/signatures.md).

A role's key is a pair on the node, file mode 0600 under the role's Unix user; the public half
sits in the role card (`key_ed`/`key_pq`). The owner's root key is made and kept by the owner on
their own machine; hubd never generates or stores it. Its public half is a file of each machine
(`/etc/hubd/owner-key.json`), not a card of the hub, which the roles themselves can write.

Boundary, recorded and not fixed: roles running as one Unix user are not protected from each
other — either can read the other's key file. On a Node without OpenSSL 3.5 the SLH-DSA half is
unavailable, and a hybrid signature is said to be incomplete rather than passed or failed.

## Not vulnerabilities

An agent writing something wrong into your hub is not a vulnerability — every
write is attributed and append-only precisely so you can see who did it and when.
