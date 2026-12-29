# Self-hosting a shared hubd for a team

By default `hubd` runs locally over stdio: one owner, one machine, agents spawn
it on demand. To let a **team** point their agents at one shared hub, run the
daemon in HTTP mode — it speaks MCP over Streamable HTTP (JSON-RPC over POST),
token-gated, zero dependencies.

> Status: experimental. Single-tenant by default, or multi-tenant (a workspace per token, below). Either way the
> server stores and reads the team's tasks and journal — it is **not** the
> end-to-end model. Review the security notes before putting sensitive work in it.

## Run the server

```bash
npm i -g @bzdos/hubd

# generate a secret (keep it private)
export HUBD_TOKEN="$(openssl rand -hex 24)"

# data lives here — back it up; it's just markdown + jsonl
export HUBD_DIR=/opt/hubd-team

# bind localhost and put TLS in front (recommended), or HUBD_HTTP_HOST=0.0.0.0 to expose directly
hubd --http 8787
```

Run it under a process manager (systemd, pm2, tmux, or rc.d on FreeBSD, below)
so it survives restarts. The daemon refuses to start without `HUBD_TOKEN` of at
least 16 characters.

### FreeBSD: rc.d and daemon(8)

daemon(8) supervises the server, and an rc.d script starts it at boot. Install
node and the package, add a user and a data directory, and keep the secret in a
file only root reads (`/etc/rc.conf` is readable by every user):

```sh
pkg install node npm && npm i -g @bzdos/hubd
pw useradd hubd -d /var/db/hubd -s /usr/sbin/nologin -c "hubd server"
install -d -o hubd -g hubd -m 700 /var/db/hubd
install -m 600 /dev/null /usr/local/etc/hubd.env
echo "HUBD_TOKEN=$(openssl rand -hex 24)" > /usr/local/etc/hubd.env    # or HUBD_MULTITENANT=1
```

`/usr/local/etc/rc.d/hubd`, mode 755:

```sh
#!/bin/sh
#
# PROVIDE: hubd
# REQUIRE: LOGIN
# KEYWORD: shutdown
#
# hubd_enable    YES to start at boot
# hubd_user      the account the server runs as (hubd)
# hubd_dir       HUBD_DIR, where the data lives (/var/db/hubd)
# hubd_port      the port on 127.0.0.1 (8787)
# hubd_env_file  read before start: HUBD_TOKEN, or HUBD_MULTITENANT=1

. /etc/rc.subr

name=hubd
rcvar=hubd_enable
load_rc_config $name

: ${hubd_enable:=NO}
: ${hubd_user:=hubd}
: ${hubd_dir:=/var/db/hubd}
: ${hubd_port:=8787}
: ${hubd_env_file:=/usr/local/etc/hubd.env}

pidfile=/var/run/${name}/${name}.pid
command=/usr/sbin/daemon
command_args="-f -r -R 5 -S -T ${name} -P ${pidfile} \
    /usr/bin/env HUBD_DIR=${hubd_dir} /usr/local/bin/node /usr/local/bin/hubd --http ${hubd_port}"
start_precmd="install -d -o ${hubd_user} -m 755 /var/run/${name}"

run_rc_command "$1"
```

```sh
sysrc hubd_enable=YES && service hubd start
fetch -qo - http://127.0.0.1:8787/healthz
```

- `HUBD_DIR` is set in the script on purpose. rc starts a service with
  `HOME=/`, and without it the server makes its hub in `/.hubd`, not in
  `hubd_dir`.
- rc.subr runs the command as `hubd_user`, so daemon(8) runs as that user too,
  and its pidfile goes in a directory that user owns. `-P` writes the pid of
  daemon(8) itself, the process `service hubd status` and `stop` look for; with
  `-p` the file would hold node's pid and they would not recognize it. `-r -R 5`
  starts node again 5 seconds after it exits; `stop` ends both.
- Output goes to syslog under the tag `hubd` (`/var/log/messages`).
- Upgrade: back up `/var/db/hubd`, then `npm i -g @bzdos/hubd@<version>` and
  `service hubd restart`.
- TLS: `pkg install caddy`, the Caddyfile from [TLS is required](#tls-is-required)
  in `/usr/local/etc/caddy/Caddyfile`, then `sysrc caddy_enable=YES && service
  caddy start`. The server stays on 127.0.0.1, the `HUBD_HTTP_HOST` default.

## Multi-tenant: a workspace per token

To host one server for many independent teams (this is how hubd.net runs), set
`HUBD_MULTITENANT=1` instead of a fixed `HUBD_TOKEN`:

```bash
export HUBD_DIR=/var/lib/hubd          # tenants live under $HUBD_DIR/tenants/
HUBD_MULTITENANT=1 hubd --http 8787
```

Now **every Bearer token is its own isolated workspace** — stored at
`tenants/<sha256(token)>/`, created on the first request. No signup, no accounts:
the token *is* the key. Onboarding is one line that mints a strong token
client-side, so nobody has to invent one:

```bash
claude mcp add --transport http hubd https://mcp.hubd.net \
  --header "Authorization: Bearer $(uuidgen)"
```

Share that exact line to bring teammates into the same workspace (same token →
same hub). Because the token is the only credential, it must be high-entropy — a
uuid is ideal; a short or guessable token is a guessable workspace (the server
rejects anything under 16 chars, but that is a floor, not real strength).

A workspace whose key is public on purpose, a board that anyone reads and adds
to and nobody edits, is a **commons**: name it in `HUBD_COMMONS`, on the MCP
server and on `hub serve` both. See [The commons](commons.md).

### TLS is required

A bearer token over plain HTTP is a leaked token. Terminate TLS in front of the
daemon. With [Caddy](https://caddyserver.com) it is one line:

```
mcp.hubd.net {
    reverse_proxy 127.0.0.1:8787
}
```

Caddy provisions HTTPS automatically. Expose only 443; keep 8787 internal.
Health check (no auth): `curl https://mcp.hubd.net/healthz`.

## Connect an agent

Each teammate adds the remote MCP server (Claude Code shown; other clients take
a URL + `Authorization` header in their MCP config):

```bash
claude mcp add --transport http hubd https://mcp.hubd.net/ \
  --header "Authorization: Bearer $HUBD_TOKEN"
```

Agents then create work with `hub_task_add`, read the shared backlog with
`hub_task_list`, and log to the shared journal with `hub_report` — a shared task
intake for agents, over the network.

## What changes in HTTP mode

- **`hub_sync`, `hub_queue_wait` and `hub_queue_wait_all` are disabled.**
  `hub_sync` reads an arbitrary filesystem path and runs `git` on the host —
  safe locally, a hole on a shared server. The waits hold a connection open for
  minutes — a resource-exhaustion vector there. `hub_queue_send` still works
  (delivery is files); consumers wait on a machine that has the hub locally.
- **No `HUBD_AGENT` floor.** The floor names whoever configured the server —
  over HTTP that is the operator, not any of the many callers, so it does not
  apply: every caller passes `agent` / `by` / `from` explicitly (the tool
  schemas require them). For the same reason `hub_whatsnew` checkpoints key on
  the agent name, and the `environment` list never reports the server's own
  env to a remote caller.
- **Nothing reads the server's own disk on a caller's behalf.** A `cwd` or a
  path a remote caller passes names a place on ITS machine, so `hub_context`
  resolves the project from hub data only (recorded sync paths, card names — no
  `.hubd` marker lookup, no git-root walk) and reports `claimsTouched` as not
  checked; `hub_claim_check` needs `project`; `hub_presence` filtered by project
  and the audit riding on `hub_brief` / `hub_whatsnew` skip the same walks (the
  audit's commits-without-journal check runs `git` in a card's `- path:`, which a
  tenant can write). The server sets this itself; a caller cannot turn it off.
- Every other tool (tasks, journal, status, search, brief, claims, cards,
  resources, graph) behaves exactly as over stdio — the transport is the only
  difference.
- The board (`hub serve` in multi-tenant mode, `?t=<token>`) reads a tenant's
  own queues for its "waiting for you" block, never the operator's.

## Environment

The variables a server uses. Every variable hubd reads is in
[Reference → Environment](reference/env.md).

| Variable | Default | What it does |
|---|---|---|
| `HUBD_TOKEN` | — | single-tenant bearer secret (≥16 chars; required unless multi-tenant) |
| `HUBD_MULTITENANT` | off | `1` → every token is its own workspace at `tenants/<hash>/` |
| `HUBD_DIR` | `~/.hubd` | where data lives |
| `HUBD_TEAM_DIR` | = `HUBD_DIR` | queues and `AGENTS.md`; set alone it is the data dir too (one directory) |
| `HUBD_NODE` | the hostname | this node's name in its per-node files (`journal.<node>.jsonl`, `tasks.<node>.events.jsonl`, queue shards); `mesh-sync.sh` commits under it too, so set it where the sync runs as well |
| `HUBD_SUBSCRIBER` | — | stdio only: the reader name for broadcast-role cursors (else `HUBD_SESSION`, else `HUBD_AGENT`, else the client process) |
| `HUBD_TASK_ID_PREFIX` | the node name | prefix of new task ids (`<prefix>-<n>`), when the hostname should not appear in them |
| `HUBD_SENSE_DIR` | `<hub>/.sense` | where `hub sense` keeps each head's sensor state (node-local) |
| `HUBD_SENSE_ESCALATIONS` | `<sense dir>/escalations.log` | the file `hub sense` appends escalations to (`<epoch>\t<head>\t<text>`); point it at your monitor's file (its directory is created; a line that cannot be written is reported, not dropped) |
| `HUBD_HTTP_HOST` | `127.0.0.1` | bind address (keep it localhost behind a TLS proxy) |
| `HUBD_HTTP_PORT` | `8787` | port (or pass `--http <port>`) |
| `HUBD_COMMONS` | — | multi-tenant: the workspaces (tokens or 40-hex names) that are a public [commons](commons.md): read and add only, writes checked for paths, e-mails and keys |
| `HUBD_RATE_LIMIT` | `120` | max POSTs per minute per client IP (over the limit → 429) |
| `HUBD_MAX_TENANTS` | `1000` | cap on new tenant creation in multi-tenant mode (over the cap → 403) |

## Node state outside the branch

A snapshot or a beat is rewritten many times an hour, and nobody reads its history. A `state-refs`
file in the hub root names the families that travel on `refs/state/<node>` instead of the branch,
separated by spaces or lines: `snapshot`, `logtail`, `spend-fleet`, `presence`, `sense`, `sweep`,
`beat`. The ref is one commit with no parent, rewritten by its node alone; `mesh-sync.sh` lays the
files at their usual paths, so whatever writes or reads them stays as it is.

Turn it on in this order:

1. Update `mesh-sync.sh` on every node. Each one then publishes an empty `refs/state/<node>`.
2. Write `state-refs` on one node, starting with `snapshot`. It reaches the others through the sync.
3. Move further families later, `beat` last: it is what the quiet-peer alarm reads.

A node that does not run this version would lose the other nodes' files once they leave the branch,
so the move waits while a node whose beat is younger than `HUBD_SYNC_STATE_WAIT_DAYS` (7) has no
ref; the log names it. One that comes back after longer loses those files for a pass or two, until
the others see its beat and put theirs back into the branch. A client that fetches only the branch
does not get the moved files. Emptying `state-refs` puts everything back.

## A device that carries its own hub

An application on a phone or a laptop can keep a copy of the hub without the rights of a node. On
the machine that holds the common bare repository:

```bash
sh scripts/device-gate.sh add <common.git> <ssh url> <host key file> <authorized_keys> device.json
sh scripts/device-gate.sh revoke <authorized_keys> <node>
```

`add` makes a node name and an ssh key, limits the key to git on that one repository, writes what the
device needs to connect to `device.json` (mode 600; the private key is kept nowhere else) and prints
the name. The host key must be `ssh-ed25519`. The device reads everything and pushes to
`refs/nodes/<node>` only: the push is accepted when it changed nothing but the files written under its
own name, or added the card of a new project, and its logs only grew. Every node's `mesh-sync.sh`
then merges that ref like any node's commits.

## When mesh-sync stops

A node whose sync fails says so in three places: its own log, which nobody reads on time; the line
`mesh-sync: STUCK - N runs in a row failed` from the fifth failed run on (`HUBD_SYNC_ALARM_AFTER`);
and the journal of every peer that still syncs, as a `broken` entry "node X has not synced for N min",
once its beat in `mesh/<node>.beat` is older than `HUBD_SYNC_PEER_QUIET_MIN` (30). Set
`HUBD_SYNC_ALARM_CMD` to have both reach a person or a queue; the message is in `$MESH_SYNC_ALARM`.

The STUCK line names the cause after the exit code. Some states the sync puts right itself, and says
so with a `mesh-sync: healed` line and a `note` in the node's journal:

- a journal, queue or acks file deleted here takes HEAD's copy back (a deleted file holds nothing to lose);
- a log that lost lines here (an old copy put back, a node back from a crash) becomes HEAD's lines
  followed by whatever this tree added after the part the two share; the tree's copy is kept in
  `.git/hubd-heal/<time>/`;
- a branch that went back in time (its loose ref lost in a crash, so it reads an old packed-refs
  entry) goes to origin's; other nodes' files take origin's version, this node's own stay;
- a role that wrote between the sync's commit and its merge: the write is committed and the merge
  tried again, in the same run.

On the stuck node, read the exit code and the lines above it:

| exit | what it means | what to do |
|---|---|---|
| 2 | a real content conflict | resolve the named files, commit, re-run |
| 3 | the push failed | nothing; the next run retries. Many in a row: the peer is unreachable |
| 4 | a task event log was rewritten here (or a lost log could not be healed) | take HEAD's version back: the command is printed |
| 5 | git refused the merge before merging, even after committing late writes | two paths that differ only by case: `hub doctor` names them |
| 6 | the branch is damaged and there is no origin | restore from a peer clone |
| 7 | a write was left out of the commit | a commit hook in `.git/hooks` unstaged it: remove the hook |
| 8 | this node's beat could not be written (the exchange went through) | `mesh/` or the beat file belongs to another user: make it writable by the user the sync runs as |
| 9 | the cold repository did not sync (the hub itself did) | read the lines above the message: they are the run in `cold/`, with its own exit code from this table |
| 10 | with `state-refs` on, this node's state ref did not reach the mirror (the hub itself did) | read the lines above; the next run sends it again |

After a crash in the middle of a sync, the usual state is a stale lock, a branch that points back in
time, and other nodes' logs cut short. With the timer stopped (or `hub freeze`):

```bash
cd "$HUBD_DIR"
ls .git/*.lock .git/ORIG_HEAD 2>/dev/null        # stale locks and an empty ORIG_HEAD from the crash
git fsck --no-dangling | head                    # what git itself finds broken
git rev-parse -q --verify refs/heads/main || git log -1 --format=%H origin/main   # the branch, or origin's
```

Remove the stale `*.lock` files and an empty `ORIG_HEAD`. If `refs/heads/main` is gone or points to a
commit older than `origin/main`, set it to the last good commit that `origin/main` contains (a lock
file often still holds its sha): `git update-ref refs/heads/main <sha>`, then `git reset` to rebuild
the index. Take back every other node's file that is shorter than in that commit:
`git checkout <sha> -- <files>`. This node's own files keep their content. Then run `mesh-sync.sh`
once by hand: it has to say `ok`, and the peers' `broken` entry is followed by "node X syncs again".

## The cold repository: history a device does not carry

A hub's repository only grows, and a device that takes its last state (a clone of depth 1) takes
every file in that state. The session ledger is the largest part of it, and its closed segments are
never written again. They can move into a second repository, `HUB/cold`: the main one ignores it,
`mesh-sync.sh` syncs both, and hubd reads the two ledgers as one. Nothing is rewritten: the history
of the main repository keeps what it had.

`hub cold move --apply` copies each closed segment into `cold/` under its name plus a hash of its
contents, commits, reads back what `cold/` holds, and compares: the ledger before must be what stays
plus what is in cold, by number of lines and by a digest of the sorted lines. Only then are the
segments removed from the hub. A move that stops anywhere leaves each session in at least one of
the two places; run it again.

`mesh-sync.sh` lets the removal leave a node only when the same node's ledger lines are already at
cold's mirror. Until then it stays uncommitted and the run exits 9 or says `waiting`. A ledger file
removed without its lines in cold is put back, as before.

For every session that leaves, the move appends a stub to `ledger.<node>._moved.jsonl`, the moving
node's own file: the id, the version and the times, no steps. An ingest reads it as "taken in
already", so a node with no cold clone, or with a hubd from before `cold/`, does not append its
old sessions to the hub again. A node with cold reads the whole row, and `hub stats` counts nothing
for a stub.

The order of the switch:

1. Upgrade hubd on every node and wait until each has synced. A node with an older hubd takes the
   removal without harm, but it does not read `cold/`: its `hub stats` counts the live ledger only.
2. Make an empty bare repository for cold beside the hub's mirror: `git init --bare -b main
   <path>/hub-cold.git`.
3. On one node: `hub cold init <url>`. It makes `HUB/cold` and sends it to the new mirror.
4. On every other node that reads the ledger (`hub stats`) or takes sessions in (`hub sessions
   ingest`): `hub cold init <url>`. After the move an ingest without a cold clone is refused.
5. On one node, after its sync: `hub cold move` lists what would move, `hub cold move --apply`
   moves it. Then run `mesh-sync.sh` there, or let the timer: cold goes first, the removal after it.
6. Check: `hub stats` counts the same sessions on a node with cold, and the hub's mirror lists only
   the live `ledger.<node>.jsonl` files and the stubs, `ledger.<node>._moved.jsonl`.

Later segments move with `hub gc --apply`, those untouched for `--days`. A node or a device without
`cold/` has the live ledger only.

The same way out is open to the rest of what is closed. `hub cold status` lists it by kind, and
`hub cold move --kind journal,history,queues --apply` moves the kinds named:

| Kind | What goes | What stays |
|---|---|---|
| `journal` | rotated segments, `journal.<node>-YYYY-MM.jsonl` | the live journals |
| `history` | the past of the cards, `projects/history/` | the last two weeks |
| `queues` | queues read to their end, `queues/archive/` | the live queues, the last two weeks |

A file keeps its place in `cold/`, with the hash in its name. `mesh-sync.sh` lets it leave only when
the same bytes are at cold's mirror. A node without `cold/` does not see what has moved, so make the
clone on every node where the old journal and the past of the cards are read, before the move.
`cold.json` in the hub says which kinds have begun to move; `hub gc --apply` goes on with those.

To go back: copy the files of `cold/` to their places in the hub, without the hash in the name, and
sync. A session, a line of the journal or a page present in both places is read once.

## The hub directory is data, not code

`HUBD_DIR` holds only your data — cards, journal, tasks. The code comes from the
installed package; don't copy hubd's source into the hub directory. Keeping the
two separate means `npm update -g @bzdos/hubd` upgrades the code without touching
your data, and the data folder stays a clean thing you can back up or open in any
Markdown tool (see [interop](interop.md)).

## Security notes

- **One token = full access** (single-tenant) or **one token = one workspace**
  (multi-tenant). Anyone holding a token can read and write that hub — treat it
  like a key. Rotate a single-tenant secret by changing `HUBD_TOKEN` and restarting.
- **Not end-to-end.** The server reads the data. Trust in the host is the model
  here; an end-to-end personal mode is on the roadmap, separately.
- **Abuse guards are built in.** A per-IP request rate limit (`HUBD_RATE_LIMIT`)
  and a cap on tenant creation (`HUBD_MAX_TENANTS`) bound the obvious disk-fill
  and flood vectors. Still: put it behind TLS and harden before exposing widely —
  there is no audit log yet.
- **The rate limit keys on `X-Forwarded-For` when it is present.** That is right
  behind a TLS proxy that sets it, and spoofable when clients reach the server
  directly — keep `HUBD_HTTP_HOST` on localhost behind the proxy.
- **Upgrade a public server before anything else.** Versions before 0.9.25 let a
  queue role carry a path (`../../x`), which wrote a file outside the hub
  wherever the server user could write, and resolved a caller's `cwd` against the
  server's own disk.
- Back up `HUBD_DIR`; it is plain files and git-friendly.
