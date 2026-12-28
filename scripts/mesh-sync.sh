#!/bin/sh
# mesh-sync.sh — sync one node's hub folder into a git mesh of peers. No GitHub needed:
# the "server" is any machine you can ssh into.
#
#   sh mesh-sync.sh                 # uses $HUBD_DIR, else ~/.hubd
#   HUBD_DIR=/srv/hub sh mesh-sync.sh
#
# Commits this node's writes, then — only if a remote named 'origin' exists — fetches, merges
# and pushes. Runs unattended (cron / launchd / systemd timer): non-interactive ssh, no
# prompts, distinct exit codes, and it never leaves the hub in a half-merged state.
#
# Every safety property below is a scar. Read them before "simplifying" this file:
#
#   * APPEND-ONLY GUARD (exit 4). Task event logs are the truth and only ever grow. If a
#     line was removed or changed, some migration rewrote history instead of appending to
#     it — syncing that would propagate the damage to every peer. Refuse, and say how to
#     restore. (A migration adds set/backfill events. Data is richer than the schema by
#     design; an unrecognized field is meaning, not cruft.)
#   * IDENTITY ON BOTH COMMIT AND MERGE. A merge commit needs a committer, and a fresh node
#     often has no global git user. Without this, the merge fails and reports a MERGE
#     CONFLICT that does not exist — a content clash that is really a missing name.
#   * ABORT, NEVER HALF-MERGE (exit 2). Conflict markers inside journal or task files are
#     corrupt hub data, not a thing to resolve later. Abort and leave it to a human.
#   * NO MERGE STANDS OPEN IN THE HUB (exit 2). Readers poll the hub while this runs. A merge
#     that stopped on a conflict used to stand in the hub dir until the abort, every file it
#     touched holding the other side's version meanwhile. A queue reader took a block from
#     one; the abort rolled the file back, shorter, its cursor fell to 0, and the worker got
#     its whole queue again, on every failed run for over an hour. So the merge is tried
#     first outside the tree (git merge-tree, git 2.38+), and only a clean one is made here.
#   * NAME THE RIGHT FAILURE (exit 5 vs 2). A merge git REFUSES before merging is not a
#     conflict, and telling a human to "resolve it by hand" sends them to fix nothing. Exit
#     5 is that case — local changes, or two paths differing only by case, which no
#     case-insensitive filesystem can hold. Exit 2 stays for a genuine content clash.
#   * GIT SPEAKS ENGLISH HERE (LC_ALL=C). The failure is told apart by git's own words, and git
#     translates them. On a node with a Russian locale a card conflict was reported as a failed
#     pull, not as a conflict, and that node's mesh stood for 2.5 and 4.5 hours.
#   * A DELETED LOG IS ALSO NOT APPEND-ONLY (exit 4). The guard above reads diffs, and a file
#     that is gone has no diff to read. Removing journal.<node>.jsonl or a queue file deletes
#     history for every peer on the next push, which is the same damage by a different route.
#     The one exception is a MOVE into an archive with the bytes intact (hub gc): same history,
#     another name. It is checked by content, so an rm or an edited copy is still refused.
#   * KEEP A SHARED HUB WRITABLE (after merge). On a fleet node the hub is one directory used by
#     several users — roles under one account, this script under root. Whatever a merge creates
#     belongs to the user running the merge, so a root-run sync silently locks the roles out of
#     new directories and out of .git. The symptom is not an error: a role reads everything,
#     writes nothing, and its queue answers "nothing new" forever (task maple-98). So when
#     the hub dir is itself group-writable — the mark of a shared hub — group write is restored
#     over the tree after any merge that changed something, and after every failed fetch or
#     merge: a fetch writes into .git, and an in-place merge writes the tree before it aborts.
#     A private hub is left untouched.
#   * A NODE THAT DIED MID-COMMIT IS REPAIRED HERE (exit 6 when it cannot be). One node's kernel
#     panicked inside a commit: empty object files, a branch naming an empty object, and every run
#     after it failed on "bad object" for two hours. Repaired by hand, the second half showed: the
#     tree was still the one from before the panic, and this script committed it over the fresh
#     branch, +306/-612 lines of the other nodes' queues, journals and task logs rolled back. Only
#     a conflict kept that from the push. So the broken objects and refs move to a quarantine in
#     .git, the branch goes to origin's, every file not this node's takes origin's version, and
#     this node's own files stay. Without an origin there is nothing to repair from: exit 6.
#     A branch that WENT BACK is the same damage: its loose ref gone, it reads packed-refs, months
#     old, and that commit is whole. Seen by this node's own commits on origin missing from it.
#   * ANOTHER NODE'S LINES ARE NOT REMOVED HERE (exit 4). journal.<node>.jsonl, a queue shard and
#     its acks grow and are written by their node; a line gone from one of another node's is a
#     tree older than HEAD, whatever the cause. A line found in an archive of the same file is
#     moved, not lost. HUBD_SYNC_OWN names the other node names a hub is written under.
#   * A LOG LOST HERE IS PUT BACK, NOT STOOD ON. The two guards above used to refuse and wait: a
#     queue file removed on one node, then an old copy of another node's ledger, held that node
#     2.5 hours until someone ran the checkout the message named, its roles cut off meanwhile.
#     Refusing was right (committing would remove the lines from every peer); waiting for a human
#     was not. Nothing is lost by putting it back: a deleted log takes HEAD's copy (there is
#     nothing in a deleted file), and a log that lost lines takes HEAD's lines followed by what
#     this tree added after the part the two share, so every line of both stays. The tree's copy
#     is kept in .git/hubd-heal/<stamp>/, and the node's journal gets a line. Task event logs are
#     not healed: a changed line there is a rewrite, not a lag, and stays exit 4.
#   * A WRITE LEFT OUT OF THE COMMIT IS NOT "ok" (exit 7). After `git add -A` and the commit, a
#     changed file can only still be changed if something took it back out: a pre-commit hook in
#     .git/hooks did exactly that to queues/ on one node, and for six hours every run printed "ok"
#     while that node's replies, acks and read marks never left it. The run still exchanges with
#     the peers; it ends naming what stayed out, and exits 7 so a timer shows it failed.
#   * A BEAT THAT CANNOT BE WRITTEN IS A FAILURE (exit 8). A beat file left owned by root refused
#     every run's write for two and a half days, said only in that node's log, while its peers read
#     it as dead. The beat is now written beside and moved over (another owner's file is replaced),
#     and a beat that still cannot be written ends the run, after the exchange, as exit 8.
#   * A NODE THAT STOPS SYNCING IS SEEN BY ITS PEERS. A node that crashed mid-sync refused every run
#     for an hour and a half (rightly: its tree was older than HEAD), and said so only in its own
#     log; its roles were cut off and nobody saw it. A stuck node cannot tell anyone - its push is
#     what is stuck. So every node keeps a beat, mesh/<node>.beat, rewritten at most every
#     HUBD_SYNC_BEAT_MIN minutes (10) and carried by the sync itself; a node that syncs sees each
#     peer's beat, and one older than HUBD_SYNC_PEER_QUIET_MIN minutes (30) is written to this
#     node's journal as broken, once, and again when it beats. The stuck node itself counts its
#     failed runs in .git/hubd-sync-fails and says STUCK from HUBD_SYNC_ALARM_AFTER runs on (5).
#     HUBD_SYNC_ALARM_CMD, when set, is run with MESH_SYNC_ALARM in its environment on both.
#   * HUB/cold GOES FIRST (exit 9). When the hub has a second repository in cold/ (history moved out
#     of the main one, hub cold), this script syncs it too, the same way, before the main one. A
#     ledger file gone from the main hub is a move, not a deletion, only when its lines are in this
#     node's cold files of the same node AND cold's mirror already has them: by content, never by
#     name. Lines in cold that have not reached the mirror leave the removal waiting, uncommitted,
#     for a run that gets cold out; lines that are not in cold at all are put back as any deleted
#     log is. Cold's own files never change: an edit or a deletion there is undone from its HEAD.
#   * WHAT A KILLED GIT LEFT BEHIND IS MOVED ASIDE. A node went down in the middle of a sync and
#     came back with .git/ORIG_HEAD.lock and an empty .git/ORIG_HEAD: main was whole, and fifteen
#     runs in a row still failed on the merge. A lock older than the machine's boot has no holder;
#     a younger one is taken only when it is older than HUBD_SYNC_LOCK_AGE seconds (600) AND no git
#     process works in this hub. An ORIG_HEAD that names nothing goes with them. All of it moves to
#     .git/hubd-quarantine/<time>/, nothing is deleted.
#     The same is done in the mirror when origin is a bare repository in a local folder this run can
#     write (into hubd-quarantine/ there): a lock left in it stops every node.
#   * NODE STATE OUT OF THE BRANCH, WHEN THE HUB SAYS SO (exit 10 when it cannot be sent). Files a
#     node rewrites about itself (a snapshot, a beat) made most of the commits and merges of a busy
#     hub, and nobody wants their history. A hub may carry a file `state-refs` naming the families
#     that travel outside the branch: snapshot, logtail, spend-fleet, presence, sense, sweep, beat.
#     Each node then keeps refs/state/<node>: ONE commit with no parent, holding its own files of
#     those families, rewritten by that node alone. Peers fetch the refs and lay the files at the
#     same paths, so nothing that reads or writes them changes. A node without this script never
#     sees them again once they leave the branch, so the move waits: every node whose beat is
#     younger than HUBD_SYNC_STATE_WAIT_DAYS (7) must have its refs/state ref (published, empty,
#     by every node that runs this script) before this node takes its files out. An older node that
#     appears later brings the files back into the branch the same way.
#   * PUSH FAILURE IS NOT DATA LOSS (exit 3). The commit is already local; the next run
#     retries. A busy or briefly unreachable peer must not turn into an error you learn
#     about by losing work.
#   * A LOST PUSH RACE IS FETCHED AGAIN, IN THE SAME RUN. Every node pushes to one mirror about
#     once a minute, and a push that lands between this node's fetch and its push wins: git
#     refuses ours ("fetch first"), or the mirror cannot lock the branch it is moving. One node
#     lost one run in six that way, about 90 a day, each a minute of delay and a failed unit in
#     systemd's log. So that failure, and only that one, goes back to the fetch, up to
#     HUBD_SYNC_PUSH_TRIES times in all (default 3). Any other push failure is not retried: an
#     unreachable peer would only be waited on again.
#   * A SLOW NODE STILL GETS ITS COMMITS OUT. With two fast nodes pushing every 20 seconds, a node
#     whose fetch-merge-push takes longer than that lost every race: one sent nothing for three
#     hours. So each push also puts the same commit on refs/nodes/<node>, which only that node
#     writes and which therefore never loses a race; every node fetches refs/nodes/* and merges
#     what is not in the branch yet. A node that lost all its tries says so and exits 0.
#   * ANOTHER CARRIER, AND ORIGIN BEHIND IT. HUBD_SYNC_VIA names a remote to sync through first (a
#     transport that carries git, such as a remote helper over a chat network); when its fetch or
#     its push fails, the same run goes through origin, and says so. Direct git is never switched
#     off: the carrier only goes first. Unset (the default), origin alone, as always.
#   * ONE RUN AT A TIME, AND A SLOW FETCH SAID. A run beside another (by hand next to the timer)
#     fetched into the same refs and failed on "cannot lock ref ... expected": the second run now
#     leaves the hub to the first and says so (a lock left by a run that is gone is taken over). A
#     fetch over HUBD_SYNC_SLOW seconds (60) is a line in the log, not silence; and git's check of
#     forced updates, minutes on a large hub for an answer this script never reads, is off.
#   * BOUND THE NETWORK STEPS. Unattended on a timer, a git that blocks forever leaves a
#     process nothing will clean up and no line in the log to say so. BatchMode and
#     ConnectTimeout cover ssh, not git. HUBD_SYNC_TIMEOUT (default 300s) caps fetch and
#     push; hitting the cap is a failed run that the next one retries.
#   * PACK IN THE FOREGROUND, ONCE A RUN. git packs its objects by itself after a commit, a
#     fetch or a merge, in a process it forks into the background. On macOS that process
#     crashed after the fork and left .git/gc.log.lock behind, and every background gc after
#     it stopped on that lock without a word. One hub went seven weeks unpacked, 86000 loose
#     objects and 3.75 GiB, and every run of this script redid the part of gc that comes
#     before the fork, once for each command that started one. So git's own gc is off for the
#     commands here, and one `gc --auto` runs after the push, in the foreground, with its
#     errors in this script's log. It returns at once when there is nothing to pack.
#
# Per-host files are what make this work at all: journal.<node>.jsonl,
# tasks.<node>.events.jsonl and queues/<role>.<node>.queue.md have exactly one writer
# each, so two nodes editing "the queue" never touch the same file.
#
# Schedule it however your OS prefers — every minute is fine, it exits in milliseconds
# when there is nothing to do:
#   cron:    * * * * * /bin/sh /path/to/mesh-sync.sh >/dev/null 2>&1
#   launchd: ProgramArguments [/bin/sh, /path/to/mesh-sync.sh], StartInterval 60
# Note for cron specifically: an ssh key with a passphrase will not work unattended
# there (no agent). launchd/systemd user services inherit one; cron does not.
set -u
export PATH="/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:$PATH"
export LC_ALL=C   # the case below reads git's messages; a translated one fell through to "merge failed"
# No gc inside the commit, fetch and merge (git 2.31+ reads this); step 3 packs, once.
# And the fetch says what it has in plain order, whatever the repository's config says. With
# fetch.negotiationAlgorithm=skipping set on one node's hub, its fetch skipped from its own newest
# commit, which the peer did not have, straight past origin/main and every node ref, both of which
# the peer did have, to commits from June; the peer was ready at the first of those and sent a pack
# of 194988 objects where 646 were new (task 397). The same fetch with consecutive sent 8 haves and
# took 4 s. A failed half of such a pack stayed behind as .git/objects/pack/tmp_pack_*: 64 of them,
# 472 MB, on that node in six days.
# And no check of forced updates after a fetch: on a hub of 1.9 GB it took git over seven minutes
# to report "forced updates" this script never reads, a run held that long with the node's mesh
# standing still; set by hand on one node, it was off there only.
export GIT_CONFIG_COUNT=3 GIT_CONFIG_KEY_0=maintenance.auto GIT_CONFIG_VALUE_0=false \
  GIT_CONFIG_KEY_1=fetch.negotiationAlgorithm GIT_CONFIG_VALUE_1=consecutive \
  GIT_CONFIG_KEY_2=fetch.showForcedUpdates GIT_CONFIG_VALUE_2=false

# Bound the network steps. This runs unattended on a timer, and a git that blocks forever -- a
# wedged fetch, an unresponsive peer, a filesystem that stops answering -- leaves a process nothing
# will ever clean up and no line in the log to say so. The ssh options below cover
# ssh; they do not cover git itself. A run that hits the cap exits non-zero and the next one
# retries, which is the same contract as a failed push.
#
# `timeout` is in FreeBSD base and GNU coreutils, but not everywhere: without it, no wrapper. That
# is the old behaviour, so a host that lacks it is no worse off than before.
# macOS has no `timeout`, and a push there hung on a dead channel for over 14 minutes, holding the
# timer's next run: perl's alarm does the same, and perl is in macOS base.
GIT_MAX="${HUBD_SYNC_TIMEOUT:-300}"
if command -v timeout >/dev/null 2>&1; then
  g() { timeout "$GIT_MAX" git "$@"; }
elif command -v perl >/dev/null 2>&1; then
  g() { perl -e 'alarm shift; exec @ARGV or exit 127' "$GIT_MAX" git "$@"; }
else
  g() { git "$@"; }
fi

DIR="${HUBD_DIR:-$HOME/.hubd}"
SELF="$(cd "$(dirname "$0")" && pwd)/$(basename "$0")"
IS_COLD="${HUBD_SYNC_IS_COLD:-}"
cd "$DIR" 2>/dev/null || { echo "mesh-sync: missing $DIR" >&2; exit 1; }
# THE NODE'S OWN SSH, IF IT HAS ONE. A transport set for this hub (GIT_SSH_COMMAND in the timer's
# environment, core.sshCommand in the repo) is used as it is: this line used to overwrite both, and
# a node whose repo said ControlPath=none to escape a wedged multiplexer synced through the user's
# shared ControlMaster anyway, cut off for an hour and a half until the master was killed by hand.
# Without one, a connection of its own: no multiplexer (a wedged master is renewed by every run and
# never dies), and ServerAlive, so a dead channel ends instead of holding a push forever.
if [ -z "${GIT_SSH_COMMAND:-}" ] && [ -z "$(git config --get core.sshCommand 2>/dev/null)" ]; then
  export GIT_SSH_COMMAND="ssh -o BatchMode=yes -o ConnectTimeout=10 -o ControlMaster=no -o ControlPath=none -o ServerAliveInterval=15 -o ServerAliveCountMax=4"
fi
# FROZEN before anything else, including the repo check: a freeze means "do nothing to this
# directory", and that answer does not depend on how the directory is configured.
if [ -f "$DIR/.mesh-freeze" ]; then
  echo "mesh-sync: FROZEN — skipping ($DIR/.mesh-freeze). Run: hub unfreeze"
  exit 0
fi
[ -d .git ] || { echo "mesh-sync: $DIR is not a git repo" >&2; exit 1; }

# The name this node's commits carry: HUBD_NODE when set, else the hostname, normalised exactly as
# hubd normalises it for journal.<node>.jsonl, so a peer reading the history and one reading the
# file names mean the same node. A raw hostname ("Pine") and a HUBD_NODE that differs from it both
# used to put one node under two names.
# On macOS the hostname follows the network (a new name after a move); the name the owner set,
# LocalHostName, does not, and hubd reads the same one (machineName in hub/lib/base/env.mjs).
HOSTN="$(hostname 2>/dev/null)"
[ "$(uname -s 2>/dev/null)" = Darwin ] && HOSTN="$(scutil --get LocalHostName 2>/dev/null || echo "$HOSTN")"
NODE="$(printf '%s' "${HUBD_NODE:-$HOSTN}" | cut -d. -f1 | tr '[:upper:]' '[:lower:]' \
  | sed -e 's/[^a-z0-9_-][^a-z0-9_-]*/-/g' -e 's/^-*//' -e 's/-*$//' | cut -c1-40)"; [ -n "$NODE" ] || NODE=node
# The branch is read from .git/HEAD itself: git cannot name it once the ref it points to is broken.
BR="$(sed -n 's#^ref: refs/heads/##p' .git/HEAD 2>/dev/null)"
[ -n "$BR" ] || BR="$(git rev-parse --abbrev-ref HEAD 2>/dev/null)"; [ -n "$BR" ] || BR=main
STAMP="$(date -u '+%Y-%m-%d %H:%M')"

# A run's outcome, counted: a node whose every run fails has nobody else to say so.
FAILS=".git/hubd-sync-fails"
alarm_cmd() {   # alarm_cmd <message> -> runs HUBD_SYNC_ALARM_CMD with it, if one is set
  [ -n "${HUBD_SYNC_ALARM_CMD:-}" ] || return 0
  MESH_SYNC_ALARM="$1" sh -c "$HUBD_SYNC_ALARM_CMD" >/dev/null 2>&1 || true
}
SYNC_WHY=""
sync_exit() {
  rc=$1
  if [ "$rc" = 0 ]; then rm -f "$FAILS"; return; fi
  n="$(cut -d' ' -f1 "$FAILS" 2>/dev/null)"; since="$(cut -d' ' -f2- "$FAILS" 2>/dev/null)"
  n=$(( ${n:-0} + 1 )); [ -n "$since" ] || since="$STAMP"
  printf '%s %s\n' "$n" "$since" > "$FAILS" 2>/dev/null || true
  after="${HUBD_SYNC_ALARM_AFTER:-5}"
  if [ "$n" -ge "$after" ]; then
    msg="mesh-sync: STUCK - $n runs in a row failed on $NODE since $since UTC (last exit $rc${SYNC_WHY:+: $SYNC_WHY}); its writes do not leave it and its roles do not see the others'. Read the lines above; the recipe is in docs/self-hosting.md, When mesh-sync stops."
    echo "$msg" >&2
    [ "$n" = "$after" ] || [ $(( n % 60 )) = 0 ] && alarm_cmd "$msg"
  fi
}
# ONE RUN AT A TIME. A run started by hand beside the timer's (or a timer whose run outlived its
# interval) fetched into the same refs: git refused one with "cannot lock ref ... expected", and
# that run counted as a failed sync. The second run says who holds the hub and leaves it; a lock
# whose run is gone (killed, the machine rebooted) is taken over.
LOCK=".git/hubd-sync.lock"
if ! mkdir "$LOCK" 2>/dev/null; then
  holder="$(cat "$LOCK/pid" 2>/dev/null)"
  if [ -n "$holder" ] && kill -0 "$holder" 2>/dev/null; then
    echo "mesh-sync: another run (pid $holder, since $(cat "$LOCK/since" 2>/dev/null)) is syncing this hub; this one leaves it"
    exit 0
  fi
  echo "mesh-sync: a run that is gone (pid ${holder:-?}) left its lock; taking it over" >&2
  rm -rf "$LOCK"; mkdir "$LOCK" 2>/dev/null || { echo "mesh-sync: could not take the lock $DIR/$LOCK" >&2; exit 1; }
fi
echo "$$" > "$LOCK/pid"; echo "$STAMP" > "$LOCK/since"
# temporary files of this run, removed with the lock however it ends
HEAL_TMP=""; GI=""
sweep_tmp() { [ -z "$HEAL_TMP" ] || rm -f "$HEAL_TMP" "$HEAL_TMP.out"; [ -z "$GI" ] || rm -f "$GI"; rm -f .git/hubd-state.tmp; }
trap 'rc=$?; sweep_tmp; rm -rf "$LOCK"; sync_exit $rc' EXIT
# stopped by a signal: the same files go, and it is not counted as a failed sync
trap 'sweep_tmp; rm -rf "$LOCK"; trap - EXIT; exit 143' HUP INT TERM
journal_alarm() {   # journal_alarm <kind> <text> -> one line in this node's own journal
  t="$(printf '%s' "$2" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g')"
  # the cold repository has no journal anyone reads: its alarms go into the hub's
  printf '{"ts":"%s","project":"general","agent":"mesh-sync-%s","kind":"%s","text":"%s"}\n' "$STAMP" "$NODE" "$1" "$t" >> "${IS_COLD:+../}journal.$NODE.jsonl"
}
BEAT_MIN="${HUBD_SYNC_BEAT_MIN:-10}"; QUIET_MIN="${HUBD_SYNC_PEER_QUIET_MIN:-30}"
NOW_S="$(date -u +%s)"
beat_age() {   # beat_age <node> -> seconds since its newest beat, or -1
  t="$(sed -n 's/^\([0-9][0-9]*\).*/\1/p' "mesh/$1.beat" 2>/dev/null | sort -n | tail -1)"
  [ -n "$t" ] && echo $(( NOW_S - t )) || echo -1
}
# Two clones under one node name write the same beat file: a line merge keeps both lines, never a
# conflict that stops the sync, and the next beat writes one line again. Local, like the drivers.
mkdir -p .git/info 2>/dev/null
grep -qx 'mesh/\*.beat merge=union' .git/info/attributes 2>/dev/null || echo 'mesh/*.beat merge=union' >> .git/info/attributes
# A card's history is a file a day that every node appends to (task 397): both sides' lines are kept.
grep -qx 'projects/history/\*/\*.md merge=union' .git/info/attributes 2>/dev/null || echo 'projects/history/*/*.md merge=union' >> .git/info/attributes

# The node a per-node file belongs to: the second part of its name, in lower case as NODE is.
# journal.<node>.jsonl and its month archives journal.<node>-<YYYY-MM>[.<n>].jsonl,
# tasks.<node>.events.jsonl, queues/<role>.<node>.queue.md and .acks, presence.<node>.json.
node_of() {
  printf '%s\n' "${1##*/}" | sed -n 's/^[^.]*\.\([^.]*\)\..*/\1/p' | sed -e 's/-[0-9]\{4\}-[0-9]\{2\}$//' -e '/^queue$/d' -e '/^events$/d' |
    tr '[:upper:]' '[:lower:]'
}
# This node's own names: NODE, and those in HUBD_SYNC_OWN, for a hub several HUBD_NODE names write into.
OWN=" $NODE $(printf '%s' "${HUBD_SYNC_OWN:-}" | tr ',' ' ' | tr '[:upper:]' '[:lower:]') "
mine() { n="$(node_of "$1")"; [ -n "$n" ] && case "$OWN" in *" $n "*) return 0 ;; esac; return 1; }
# Another node's file: one with a node in its name that is not one of ours.
theirs() { n="$(node_of "$1")"; [ -n "$n" ] && ! mine "$1"; }

# Restore group write over a SHARED hub after a merge created files as this user. Only when the
# hub dir carries the group-write bit itself; a private hub keeps its own modes. Both chmods are
# idempotent, so a run that changed nothing costs one find.
# A shared hub is told by EITHER bit: group write, or setgid (only a shared dir is made setgid).
# Seen 14.12 on a node: the hub dir itself had lost g+w (2755); the check on g+w alone then skipped every
# run, and 27 files the root sync and the root operator created stayed rw-r--r-- -- the roles got
# EACCES on the node journal and tasks.json. The setgid bit survives, so it restores g+w too.
share_perms() {
  [ -n "$(find . -maxdepth 0 \( -perm -g+w -o -perm -g+s \) 2>/dev/null)" ] || return 0
  chmod -R g+rwX . 2>/dev/null || true
  find . -type d ! -perm -g+s -exec chmod g+s {} + 2>/dev/null || true
}

# 0. WHAT A KILLED GIT LEFT BEHIND (see the top). Before anything that needs a ref or the index.
boot_time() {
  b="$(sed -n 's/^btime //p' /proc/stat 2>/dev/null)"
  [ -n "$b" ] || b="$(sysctl -n kern.boottime 2>/dev/null | sed -n 's/^[^0-9]*sec = \([0-9][0-9]*\),.*/\1/p')"
  echo "${b:-0}"
}
mtime() { stat -c %Y "$1" 2>/dev/null || stat -f %m "$1" 2>/dev/null || echo "$NOW_S"; }
# git_busy <dir> -> a git process may be working in it. Where its folder cannot be read, it counts.
git_busy() {
  top="$(cd "$1" && pwd -P)" || return 0
  pids="$(pgrep '^git' 2>/dev/null)" || pids="$(ps -A -o pid= -o comm= 2>/dev/null | awk '$2 ~ /(^|\/)git/ {print $1}')"
  for p in $pids; do
    cwd="$(readlink "/proc/$p/cwd" 2>/dev/null)"
    if [ -z "$cwd" ]; then
      # one that has ended and waits for its parent works nowhere, and may stay for days
      case "$(ps -o stat= -p "$p" 2>/dev/null)" in Z*) continue ;; esac
      kill -0 "$p" 2>/dev/null || [ -d "/proc/$p" ] || continue
      return 0
    fi
    case "$cwd/" in "$top"/*) return 0 ;; esac
    tr '\0' ' ' < "/proc/$p/cmdline" 2>/dev/null | grep -qF -- "$top" && return 0
  done
  return 1
}
# clear_leftovers <folder a git works in> <its git dir, from there> -> the hub, or a mirror
clear_leftovers() {
  q="$2/hubd-quarantine/$(date -u +%Y%m%d-%H%M%S)"
  moved="$(cd "$1" 2>/dev/null || exit 0
    boot="$(boot_time)"
    for f in $(find "$2" -type f -name '*.lock' ! -path "$2/hubd-*" 2>/dev/null) "$2/ORIG_HEAD"; do
      [ -f "$f" ] || continue
      if [ "$f" = "$2/ORIG_HEAD" ]; then
        git rev-parse -q --verify 'ORIG_HEAD^{object}' >/dev/null 2>&1 && continue
        [ "$(mtime "$f")" -lt "$boot" ] || ! git_busy . || continue
      elif [ "$(mtime "$f")" -ge "$boot" ]; then
        [ $(( NOW_S - $(mtime "$f") )) -ge "${HUBD_SYNC_LOCK_AGE:-600}" ] && ! git_busy . || continue
      fi
      mkdir -p "$q/${f%/*}" && mv "$f" "$q/$f" && printf ' %s' "${f#./}"
    done)"
  [ -n "$moved" ] || return 0
  w="$(cd "$1" && pwd)"
  echo "mesh-sync: moved aside what a killed git left in $w:$moved -> $w/${q#./}" >&2
  journal_alarm note "mesh-sync: on $NODE, moved aside what a killed git left in $w:$moved (kept in $w/${q#./})"
}
clear_leftovers . .git
# A mirror in a folder on this machine that this run can write is every node's way through: a push
# cut off there stops them all, and no other node can reach the file. A bare one only: a folder with
# a working tree is somebody's hub, whose own sync looks after it.
MIRROR="$(git remote get-url --push origin 2>/dev/null)"; MIRROR="${MIRROR#file://}"
if [ -n "$MIRROR" ] && [ -f "$MIRROR/HEAD" ] && [ -d "$MIRROR/objects" ] && [ -w "$MIRROR" ]; then
  clear_leftovers "$MIRROR" .
fi

# THE COLD REPOSITORY, FIRST. Its own run of this script, with its own lock and every guard below;
# what it brings is what the deletion guard of the main hub reads.
COLD_RC=0
sync_cold() {
  [ -z "$IS_COLD" ] && [ -d cold/.git ] || return 0
  grep -qx '/cold/' .git/info/exclude 2>/dev/null || { mkdir -p .git/info && echo '/cold/' >> .git/info/exclude; }
  ssh_cmd="${GIT_SSH_COMMAND:-$(git config --get core.sshCommand 2>/dev/null)}"
  HUBD_DIR="$PWD/cold" HUBD_SYNC_IS_COLD=1 HUBD_SYNC_VIA="" GIT_SSH_COMMAND="$ssh_cmd" sh "$SELF" || COLD_RC=$?
}
sync_cold
if [ -n "$IS_COLD" ]; then
  # a file in cold is never written again
  git -c core.quotePath=false diff --name-only --diff-filter=M HEAD -- '*.jsonl' 2>/dev/null | while IFS= read -r f; do
    case "$f" in mesh/*) continue ;; esac
    mkdir -p .git/hubd-heal && cp -p "$f" ".git/hubd-heal/$(date -u +%Y%m%dT%H%M%SZ)-${f##*/}"
    git checkout -q HEAD -- "$f" && echo "mesh-sync: healed - cold/$f was changed here; HEAD's copy put back (cold files are never rewritten)" >&2
  done
fi

# 0. A NODE THAT DIED MID-COMMIT. Empty object files, a branch naming no readable commit, an index
#    git cannot read: each is a git killed between writing and syncing a file. Nothing here is
#    deleted: what is broken moves to .git/hubd-quarantine/<time>/. The branch then goes to
#    origin's, and only this node's files are kept from the tree (see realign). A repair stopped
#    halfway, by a failed fetch say, is marked, so the next run finishes it instead of committing
#    the old tree onto no branch at all.
has_branch() { [ -e ".git/refs/heads/$BR" ] || grep -q " refs/heads/$BR\$" .git/packed-refs 2>/dev/null; }
head_whole() {   # head_whole [<base>] -> HEAD is a commit, and every object of it past <base> is there
  git rev-parse -q --verify 'HEAD^{commit}' >/dev/null 2>&1 &&
    git rev-list --objects HEAD ${1:+--not "$1"} >/dev/null 2>&1
}
empty_objects() { find .git/objects -type f -empty ! -path '.git/objects/info/*' 2>/dev/null; }
PENDING=.git/hubd-repair-pending
DAMAGE=""
[ ! -f "$PENDING" ] || DAMAGE="a repair not finished"
[ -z "$(empty_objects | head -n 1)" ] || DAMAGE="${DAMAGE:+$DAMAGE, }empty object files"
if has_branch && ! git rev-parse -q --verify 'HEAD^{commit}' >/dev/null 2>&1; then
  DAMAGE="${DAMAGE:+$DAMAGE, }$BR names no readable commit"
fi
git ls-files >/dev/null 2>&1 || DAMAGE="${DAMAGE:+$DAMAGE, }an index git cannot read"
# A branch that went back in time. This node's own commits are made here first, so one that origin
# holds and this branch does not is a branch that lost them: a loose ref gone (a crash, an fsck, a
# repair that moved a broken one away) leaves the branch on what packed-refs says, months old, and
# git reads that as a whole commit. Measured: a node fell back to September this way, refused every
# run on files long gone from the mesh, and an earlier repair even kept that branch as "whole".
# Only when the branch is an ancestor of origin's: two clones under one name diverge, they do not
# fall behind.
BACK=""
if git rev-parse -q --verify 'HEAD^{commit}' >/dev/null 2>&1 &&
   git rev-parse -q --verify "refs/remotes/origin/$BR^{commit}" >/dev/null 2>&1 &&
   [ "$(git rev-parse HEAD)" != "$(git rev-parse "refs/remotes/origin/$BR")" ] &&
   git merge-base --is-ancestor HEAD "refs/remotes/origin/$BR" 2>/dev/null &&
   [ -n "$(git rev-list -1 --author="<hubd-mesh@$NODE>" "refs/remotes/origin/$BR" --not HEAD 2>/dev/null)" ]; then
  BACK=1
  DAMAGE="${DAMAGE:+$DAMAGE, }$BR went back to $(git log -1 --format='%h of %cs' HEAD), behind this node's own commits on origin"
fi

# The tree after a crash is the tree from before it: syncing it over a fresh branch rolls back every
# line the other nodes wrote meanwhile. So each file of another node, and each file of no node,
# takes origin's version; this node's own files stay as the tree has them. The tree's copy of a
# file that changes goes to $Q/tree/ first.
realign() {
  { git -c core.quotePath=false diff --name-only; git -c core.quotePath=false ls-files --others --exclude-standard; } |
  while IFS= read -r p; do
    mine "$p" && continue
    mkdir -p "$Q/tree/$(dirname "$p")"
    if git ls-files --error-unmatch -- ":(literal)$p" >/dev/null 2>&1; then
      [ ! -e "$p" ] || cp -p "$p" "$Q/tree/$p"
      git checkout -q -- ":(literal)$p"
    else
      mv "$p" "$Q/tree/$p"
    fi
    printf '%s\n' "$p" >> "$Q/from-origin.txt"
  done
}

if [ -n "$DAMAGE" ]; then
  Q="$(cat "$PENDING" 2>/dev/null)"
  [ -n "$Q" ] && [ -d "$Q" ] || Q=".git/hubd-quarantine/$(date -u +%Y%m%d-%H%M%S)"
  mkdir -p "$Q" && printf '%s\n' "$Q" > "$PENDING"
  echo "mesh-sync: the hub's git is damaged ($DAMAGE): repairing, nothing deleted, see $DIR/$Q" >&2
  empty_objects | while IFS= read -r f; do mkdir -p "$Q/${f%/*}" && mv "$f" "$Q/$f"; done
  for f in .git/objects/pack/tmp_*; do [ -e "$f" ] && mkdir -p "$Q/.git/objects/pack" && mv "$f" "$Q/$f"; done
  # A broken ref stops a fetch from agreeing with the peer: its name and value are kept, the ref goes.
  for r in $({ find .git/refs -type f | sed 's#^\.git/##'; git for-each-ref --format='%(refname)' 2>/dev/null; } | sort -u); do
    git rev-parse -q --verify "$r^{commit}" >/dev/null 2>&1 && continue
    echo "$r $(cat ".git/$r" 2>/dev/null || git rev-parse -q "$r" 2>/dev/null)" >> "$Q/bad-refs.txt"
    git update-ref --no-deref -d "$r" 2>/dev/null || { mkdir -p "$Q/.git/${r%/*}"; mv ".git/$r" "$Q/.git/$r"; }
    # the branch's own ref gone: what it reads now (packed-refs) is older than what it was
    [ "$r" != "refs/heads/$BR" ] || BACK=1
  done
  # remembered across a repair that stops halfway
  [ -z "$BACK" ] || : > "$Q/branch-back"
  [ ! -e "$Q/branch-back" ] || BACK=1
  # Reflogs name the lost commits too, and git gc stops on them.
  [ ! -d .git/logs ] || mv .git/logs "$Q/logs"
  git ls-files >/dev/null 2>&1 || mv .git/index "$Q/index-unreadable"
  if git remote | grep -qx origin; then
    if ! FETCH_OUT="$(g fetch -q origin "$BR" 2>&1)"; then
      [ -n "$FETCH_OUT" ] && printf '%s\n' "$FETCH_OUT" >&2
      echo "mesh-sync: fetch failed on $BR (output above), so the repair stops halfway; the next run goes on" >&2
      share_perms; exit 2
    fi
    if [ -z "$BACK" ] && head_whole FETCH_HEAD; then
      [ -e .git/index ] || git reset -q
      echo "mesh-sync: repaired: $BR was whole, and stays" >&2
    else
      git update-ref "refs/heads/$BR" FETCH_HEAD
      [ ! -e .git/index ] || mv .git/index "$Q/index"
      git reset -q
      realign
      echo "mesh-sync: repaired: $BR set to origin's $(git rev-parse --short HEAD);" \
        "$(cat "$Q/from-origin.txt" 2>/dev/null | wc -l | tr -d ' ') file(s) not this node's taken from origin, the tree's copies in $DIR/$Q/tree; this node's files kept" >&2
    fi
  elif head_whole; then
    [ -e .git/index ] || git reset -q
    echo "mesh-sync: repaired: $BR was whole, and stays" >&2
  else
    echo "mesh-sync: $BR is damaged and there is no origin to repair it from. What was broken is in $DIR/$Q" >&2
    share_perms; exit 6
  fi
  mv "$PENDING" "$Q/repair-done"
  share_perms
fi

# 0. APPEND-ONLY GUARD: task event logs are the truth and only grow. Refuse to sync
#    if any existing line was removed/changed — that means a destructive "migration"
#    stripped fields. Migrations must APPEND set/backfill events, never rewrite. Data is
#    richer than the code schema by design. (Journals rotate, so they are not checked.)
#    One shrink is a move: the log grown to a full segment went aside whole, under its month,
#    as tasks.<node>-<YYYY-MM>[.N].events.jsonl (see rotateSegment in hub/lib/base/fs.mjs), and the
#    live file starts again. Then HEAD's copy sits byte for byte at the START of that segment: the
#    whole segment when no event came between the last sync and the rotation, HEAD's bytes and
#    then those events when some did. Equality alone refused the second case, a rotation a minute
#    after a write: one node stood 30 minutes on exit 4, its roles' writes kept from the mesh.
# holds_head <blob> <file> -> the file starts with the blob's bytes (equal, or grown past it)
holds_head() {
  [ -f "$2" ] || return 1
  sz="$(git cat-file -s "$1" 2>/dev/null)" || return 1
  [ "$(wc -c < "$2" | tr -d ' ')" -ge "$sz" ] || return 1
  [ "$(head -c "$sz" "$2" | git hash-object --stdin 2>/dev/null)" = "$1" ]
}
rotated_log() {
  want="$(git rev-parse -q --verify "HEAD:$1" 2>/dev/null)" || return 1
  n="${1#tasks.}"; n="${n%.events.jsonl}"
  for a in tasks."$n"-[0-9][0-9][0-9][0-9]-[0-9][0-9]*.events.jsonl; do
    holds_head "$want" "$a" && return 0
  done
  return 1
}
SHRUNK=""
for f in $(git diff --numstat HEAD -- '*.events.jsonl' 2>/dev/null | awk '$2 != "0" {print $3}'); do
  rotated_log "$f" || SHRUNK="$SHRUNK $f"
done
if [ -n "$SHRUNK" ]; then
  echo "mesh-sync: REFUSED — a task event log lost/changed lines (not append-only)." >&2
  echo "  Event logs only grow; migrations add events, never strip fields. Restore, then re-sync:" >&2
  echo "    git -C \"$DIR\" checkout -- '*.events.jsonl'" >&2
  git diff --stat HEAD -- $SHRUNK >&2
  SYNC_WHY="a task event log lost or changed lines"
  exit 4
fi

# A deleted log is accepted in exactly one case: the same bytes sit in an archive in the working
# tree — queues/archive/ (where hub gc and hub queue gc move a queue) or _archive/<same path>.
# That is a move, not a deletion: the history still travels to every peer, under another name.
# Anything else — an rm, a move with changed content — is still refused. Without this, the
# archive commands this message recommends were refused by this very check.
archived() {
  want="$(git rev-parse -q --verify "HEAD:$1" 2>/dev/null)" || return 1
  b="$(basename "$1")"
  n="${b#tasks.}"; n="${n%.events.jsonl}"
  for a in "_archive/$1" queues/archive/"${b%.queue.md}".*queue.md queues/archive/"$b"; do
    [ -f "$a" ] && [ "$(git hash-object "$a" 2>/dev/null)" = "$want" ] && return 0
  done
  # a task log's segment is the one move that may have grown first: rotated a minute after a
  # write, it holds HEAD's bytes and then those events (rotated_log above)
  for a in tasks."$n"-[0-9][0-9][0-9][0-9]-[0-9][0-9]*.events.jsonl; do
    holds_head "$want" "$a" && return 0
  done
  return 1
}
# A ledger file moved into the cold repository (hub cold move).
# cold_has <ref> <file> -> every line of the hub's HEAD:<file> is in cold's <ref>, in ledger files
# of the same node. The whole file as one blob is the usual case, answered without reading it.
cold_has() {
  n="$(node_of "$2")"; want="$(git rev-parse -q --verify "HEAD:$2" 2>/dev/null)" || return 1
  list="$(git -C cold ls-tree "$1" 2>/dev/null | while read -r _ _ sha name; do
    case "$name" in (ledger.*.jsonl) [ "$(node_of "$name")" = "$n" ] && echo "$sha" ;; esac
  done)"
  [ -n "$list" ] || return 1
  printf '%s\n' "$list" | grep -qx "$want" && return 0
  left="$({ git show "HEAD:$2"; echo "$SEP"; printf '%s\n' "$list" | while read -r sha; do git -C cold cat-file blob "$sha"; done; } |
    awk -v sep="$SEP" '$0 == sep { k = 1; next } !k { lost[$0] = 1; next } { delete lost[$0] } END { n = 0; for (l in lost) n++; print n }')"
  [ "$left" = 0 ]
}
SEP="--- hubd cold $$ ---"
# Where cold's lines have to be for a removal to leave this node: at cold's mirror, when the hub
# has one; in cold's own HEAD when the hub has none (it is then the mirror itself).
cold_out() {
  if git remote | grep -qx origin; then
    b="$(git -C cold symbolic-ref --short -q HEAD)" && git -C cold rev-parse -q --verify "refs/remotes/origin/$b" 2>/dev/null
  else
    git -C cold rev-parse -q --verify HEAD 2>/dev/null
  fi
}
moved_cold() {   # moved_cold <file> -> 0 moved and safe to send, 1 not in cold, 2 in cold only here
  case "$1" in (ledger.*.jsonl) ;; *) return 1 ;; esac
  [ -z "$IS_COLD" ] && [ -d cold/.git ] || return 1
  out="$(cold_out)" && cold_has "$out" "$1" && return 0
  cold_has HEAD "$1" && return 2
  return 1
}
DELETED_LOGS=""; HELD=""
for f in $(git diff --name-only --diff-filter=D HEAD -- '*.jsonl' '*.queue.md' 2>/dev/null); do
  archived "$f" && continue
  moved_cold "$f"
  case $? in
    0) ;;
    2) HELD="$HELD $f" ;;
    *) DELETED_LOGS="$DELETED_LOGS $f" ;;
  esac
done
[ -z "$HELD" ] || echo "mesh-sync: waiting - ledger file(s) moved to cold/ here, and cold/ has not reached its mirror; the removal stays uncommitted:$HELD" >&2
# everything to commit, without the removals that wait
stage() {
  git add -A
  [ -z "$HELD" ] || git reset -q HEAD -- $HELD
  # personal paths never enter a common-mesh commit (they are exchanged via .personal.git)
  pp="$(personal_paths)"
  if [ -n "$pp" ]; then
    printf '%s
' "$pp" | while IFS= read -r p; do
      [ -n "$p" ] || continue
      p="${p%/}"
      git reset -q HEAD -- "$p" "$p/" 2>/dev/null || true
    done
  fi
}
HEAL_DIR=".git/hubd-heal/$(date -u +%Y%m%dT%H%M%SZ)"
if [ -n "$DELETED_LOGS" ]; then
  NOT_BACK=""
  for f in $DELETED_LOGS; do
    if git checkout -q HEAD -- "$f" 2>/dev/null && [ -f "$f" ]; then
      echo "mesh-sync: healed - $f was deleted here; HEAD's copy put back (a deleted log would remove its history from every peer)" >&2
      journal_alarm note "mesh-sync: $f was deleted on $NODE; HEAD's copy put back, nothing lost. Retiring a queue is hub gc --apply, which moves it to queues/archive/."
    else NOT_BACK="$NOT_BACK $f"; fi
  done
  if [ -n "$NOT_BACK" ]; then
    echo "mesh-sync: REFUSED — an append-only log file was DELETED, and HEAD's copy could not be put back:" >&2
    printf '    %s\n' $NOT_BACK >&2
    echo "  Committing this would remove that history from every peer on the next push. Restore it, then re-sync:" >&2
    echo "    git -C \"$DIR\" checkout -- $(printf '%s ' $NOT_BACK)" >&2
    SYNC_WHY="deleted log(s) could not be put back:$NOT_BACK"
    exit 4
  fi
fi

# heal_lines <file>: HEAD's lines, then what this tree added after the lines the two share at the
# start, unless HEAD already holds that tail. Every line of both stays; the tree's copy is kept.
heal_lines() {
  f="$1"; h="$(mktemp "${TMPDIR:-/tmp}/hubd-heal.XXXXXX")" || return 1
  HEAL_TMP="$h"
  git show "HEAD:$f" > "$h" 2>/dev/null || { rm -f "$h"; return 1; }
  mkdir -p "$HEAL_DIR/$(dirname "$f")" && cp -p "$f" "$HEAL_DIR/$f" || { rm -f "$h"; return 1; }
  awk 'FNR == 1 { k++ }
    k == 1 { H[++nh] = $0; next }
    { W[++nw] = $0 }
    END {
      p = 0; while (p < nw && p < nh && W[p + 1] == H[p + 1]) p++
      nt = nw - p; found = (nt == 0)
      for (s = 1; !found && s + nt - 1 <= nh; s++) {
        if (H[s] != W[p + 1]) continue
        for (j = 1; j <= nt && H[s + j - 1] == W[p + j]; j++); if (j > nt) found = 1
      }
      for (i = 1; i <= nh; i++) print H[i]
      if (!found) for (i = p + 1; i <= nw; i++) print W[i]
    }' "$h" "$f" > "$h.out" && cat "$h.out" > "$f"
  r=$?; rm -f "$h" "$h.out"; return $r
}

# Another node's append-only file that lost lines here. Only that node writes it (and readers
# here append acks), so a line gone is a tree older than HEAD: committed, it would remove those
# lines from every peer. A line that sits in an archive of the same file is moved, not lost:
# hub queue dedupe folds copies into queues/archive/, a journal rotates into its month archive.
# Read from what the commit would hold, in a copy of the index: a path git cannot stage (two
# spellings of one file on a case-insensitive disk, exit 5 below) loses nothing.
lost_lines() {   # lost_lines <file> <archive...> -> lines <file> lost since HEAD that no archive holds
  f="$1"; shift
  { echo '#'; GIT_INDEX_FILE="$GI" git diff --cached -U0 HEAD -- "$f" | sed -n '/^@@/,$p' | sed -n 's/^-\(..*\)$/\1/p'; } |
    awk 'FNR == 1 { f++ } f == 1 { if (FNR > 1) lost[$0] = 1; next } { delete lost[$0] }
      END { n = 0; for (l in lost) n++; print n }' - "$@"
}
LOST=""
CAND="$(git diff --name-only --diff-filter=M HEAD -- '*.jsonl' 'queues/*.queue.md' 'queues/*.acks' 'projects/history/*.md' 2>/dev/null)"
if [ -n "$CAND" ] && GI="$(mktemp "${TMPDIR:-/tmp}/hubd-sync-index.XXXXXX")"; then
  cp .git/index "$GI" 2>/dev/null || GIT_INDEX_FILE="$GI" git read-tree HEAD
  GIT_INDEX_FILE="$GI" git add -A -- $CAND 2>/dev/null
  CAND="$(GIT_INDEX_FILE="$GI" git diff --cached --name-only --diff-filter=M HEAD -- $CAND 2>/dev/null)"
fi
for f in $CAND; do
  case "$f" in
    queues/*/*|tasks.*.events.jsonl) continue ;;    # archives; task logs have the guard above
    projects/history/*) n="$(lost_lines "$f")"; [ "${n:-1}" = 0 ] || LOST="$LOST $f"; continue ;;   # every node appends; none removes
    queues/*) b="${f##*/}"; b="${b%.queue.md}"; arch="queues/archive/${b%.acks}." ;;
    */*) continue ;;
    *) b="${f%.jsonl}"; arch="${b%-[0-9][0-9][0-9][0-9]-[0-9][0-9]*}-" ;;
  esac
  theirs "$f" || continue
  set --; for a in "$arch"*; do [ -f "$a" ] && set -- "$@" "$a"; done
  n="$(lost_lines "$f" "$@")"
  [ "${n:-1}" = 0 ] || LOST="$LOST $f"
done
[ -z "$GI" ] || rm -f "$GI"
if [ -n "$LOST" ]; then
  STILL=""
  for f in $LOST; do
    if heal_lines "$f"; then
      echo "mesh-sync: healed - $f had lost lines here; HEAD's lines put back, this tree's own after them (its copy: $DIR/$HEAL_DIR/$f)" >&2
      journal_alarm note "mesh-sync: $f had lost lines on $NODE (a tree older than HEAD); HEAD's lines put back and this node's own kept after them, nothing lost. The tree's copy: $HEAL_DIR/$f"
    else STILL="$STILL $f"; fi
  done
  LOST="$STILL"
fi
if [ -n "$LOST" ]; then
  SYNC_WHY="another node's log lost lines here and could not be healed:$LOST"
  echo "mesh-sync: REFUSED - another node's append-only file lost lines here:" >&2
  printf '    %s\n' $LOST >&2
  echo "  Only that node writes them, so this tree is older than HEAD there (a node back from a crash," >&2
  echo "  a copy put back by hand). Committing it would remove those lines from every peer." >&2
  echo "  Take HEAD's version back, then re-sync:" >&2
  echo "    git -C \"$DIR\" checkout -- $(printf '%s ' $LOST)" >&2
  echo "  (Several node names write into this hub? Name the others in HUBD_SYNC_OWN.)" >&2
  exit 4
fi

# 1. commit local hub writes, if any
# This node's beat, before the commit that carries it: a peer reads its age to know this node syncs.
ba="$(beat_age "$NODE")"
# Written beside and moved over: a beat file left owned by another user (a run as root) is replaced,
# not refused. One that cannot be written at all is not silence: peers read this node as dead, so
# the run ends as a failure (exit 8), after the exchange, and names it.
BEAT_FAILED=""
if [ -z "$IS_COLD" ] && { [ "$ba" -lt 0 ] || [ "$ba" -ge $(( BEAT_MIN * 60 )) ]; }; then
  if ! { mkdir -p mesh && printf '%s %s\n' "$NOW_S" "$STAMP" > "mesh/.$NODE.beat.$$" && mv -f "mesh/.$NODE.beat.$$" "mesh/$NODE.beat"; } 2>/dev/null; then
    rm -f "mesh/.$NODE.beat.$$" 2>/dev/null
    BEAT_FAILED="$(ls -ld mesh "mesh/$NODE.beat" 2>/dev/null | awk '{print $3 ":" $4 " " $NF}' | tr '\n' ' ')"
  fi
fi

# NODE STATE OUTSIDE THE BRANCH (see the top).
# state_owner <path> -> "<family> <node>" for a file a node writes about itself; nothing otherwise.
state_owner() {
  case "$1" in
    snapshot.*.json) f=snapshot; n="${1#snapshot.}"; n="${n%.json}" ;;
    logtail.*.txt) f=logtail; n="${1#logtail.}"; n="${n%.txt}"; n="${n%%.*}" ;;
    spend-fleet.*.json) f=spend-fleet; n="${1#spend-fleet.}"; n="${n%.json}" ;;
    presence.*.json) f=presence; n="${1#presence.}"; n="${n%.json}" ;;
    sense.*.json) f=sense; n="${1#sense.}"; n="${n%.json}" ;;
    .sweep/*.json) f=sweep; n="${1#.sweep/}"; n="${n%.json}" ;;
    mesh/*.beat) f=beat; n="${1#mesh/}"; n="${n%.beat}" ;;
    *) return 1 ;;
  esac
  case "$n" in ''|*[./]*) return 1 ;; esac
  echo "$f $(printf '%s' "$n" | tr '[:upper:]' '[:lower:]')"
}
state_on() { sed -e 's/#.*//' state-refs 2>/dev/null | tr -s ' \t\r,' '\n\n\n\n' | grep -E '^(snapshot|logtail|spend-fleet|presence|sense|sweep|beat)$'; }
# own_state -> this node's files of the families that are on, one a line
own_state() {
  on=" $(state_on | tr '\n' ' ') "
  for p in snapshot.*.json logtail.*.txt spend-fleet.*.json presence.*.json sense.*.json .sweep/*.json mesh/*.beat; do
    [ -f "$p" ] || continue
    o="$(state_owner "$p")" || continue
    case "$on" in *" ${o% *} "*) ;; *) continue ;; esac
    case "$OWN" in *" ${o#* } "*) printf '%s\n' "$p" ;; esac
  done
}
# state_blockers -> nodes seen syncing lately that have no state ref: they read state from the branch
state_blockers() {
  for f in mesh/*.beat; do
    [ -f "$f" ] || continue
    p="${f#mesh/}"; p="${p%.beat}"
    case "$OWN" in *" $p "*) continue ;; esac
    a="$(beat_age "$p")"
    [ "$a" -ge 0 ] && [ "$a" -lt $(( ${HUBD_SYNC_STATE_WAIT_DAYS:-7} * 86400 )) ] || continue
    git rev-parse -q --verify "refs/hubd-state/$p" >/dev/null 2>&1 || printf '%s ' "$p"
  done
}
# The lines of .git/info/exclude this script owns: peers' files laid from their refs (never staged,
# and a merge that brings one back into the branch overwrites it) and, while this node's own state
# is out of the branch, this node's files.
PEERS=.git/hubd-state-peers
state_exclude() {
  ex=.git/info/exclude
  { sed '/^# hubd-state begin$/,/^# hubd-state end$/d' "$ex" 2>/dev/null
    if [ -s "$PEERS" ] || [ -n "$STATE_MOVE" ]; then
      echo '# hubd-state begin'
      cat "$PEERS" 2>/dev/null
      if [ -n "$STATE_MOVE" ]; then
        for n in $OWN; do
          for fam in $(state_on); do
            case "$fam" in
              logtail) echo "/logtail.$n.*.txt" ;;
              sweep) echo "/.sweep/$n.json" ;;
              beat) echo "/mesh/$n.beat" ;;
              *) echo "/$fam.$n.json" ;;
            esac
          done
        done
      fi
      echo '# hubd-state end'
    fi
  } > "$ex.hubd"
  if cmp -s "$ex.hubd" "$ex"; then rm -f "$ex.hubd"; else mv -f "$ex.hubd" "$ex"; fi
}

# Personal paths: listed in personal-paths, stored in a separate .personal.git on nodes that keep
# them. The common mesh must never index or carry them. Excluded like state, in its own block.
personal_paths() {
  [ -f personal-paths ] || return 0
  sed -e 's/#.*//' -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' personal-paths | grep -v '^$'
}
personal_exclude() {
  ex=.git/info/exclude
  pp="$(personal_paths)"
  { sed '/^# hubd-personal begin$/,/^# hubd-personal end$/d' "$ex" 2>/dev/null
    echo '# hubd-personal begin'
    echo '/.personal.git'
    if [ -n "$pp" ]; then
      printf '%s
' "$pp" | while IFS= read -r p; do
        [ -n "$p" ] || continue
        case "$p" in /*) echo "$p" ;; *) echo "/$p" ;; esac
      done
    fi
    echo '# hubd-personal end'
  } > "$ex.hubd"
  if cmp -s "$ex.hubd" "$ex"; then rm -f "$ex.hubd"; else mv -f "$ex.hubd" "$ex"; fi
}
# A personal path still tracked in the common mesh index: transfer removes it, not sync.
# Used only as a local sanity check when there is no fetch/merge context.
personal_index_conflicts() {
  pp="$(personal_paths)"
  [ -n "$pp" ] || return 0
  printf '%s\n' "$pp" | while IFS= read -r p; do
    [ -n "$p" ] || continue
    p="${p%/}"
    if git ls-files --error-unmatch -- "$p" >/dev/null 2>&1 || git ls-files -- "$p" "$p/" | grep -q .; then
      printf '%s\n' "$p"
    fi
  done
}

# After fetch, before merge: handle personal paths still in the common mesh index.
# - incoming tip still has it => refuse (transfer not done yet), exit 4
# - incoming tip does not have it, .personal.git exists => verify blob is in
#   .personal.git HEAD under same path, then git rm --cached + commit (file stays on disk)
# - incoming tip does not have it, no .personal.git => allow merge (file will be removed)
personal_transfer() {
  pp="$(personal_paths)"
  [ -n "$pp" ] || return 0
  has_personal=
  [ -d .personal.git ] && has_personal=1
  PERS_XFER_BAD=""
  PERS_XFER_REMOVED=""
  while IFS= read -r p; do
    [ -n "$p" ] || continue
    p="${p%/}"
    # is this path tracked in common mesh index?
    tracked_any=""
    if git ls-files --error-unmatch -- "$p" >/dev/null 2>&1 || git ls-files -- "$p" "$p/" | grep -q .; then
      tracked_any=1
    fi
    [ -n "$tracked_any" ] || continue
    # does incoming tip (FETCH_HEAD) still have it?
    if git ls-tree -r --name-only FETCH_HEAD -- "$p" "$p/" 2>/dev/null | grep -q .; then
      PERS_XFER_BAD="$PERS_XFER_BAD $p"
      continue
    fi
    # incoming tip removed it
    if [ -z "$has_personal" ]; then
      # no .personal.git here: merge will delete from disk, which is right
      continue
    fi
    # verify every tracked blob is present in .personal.git HEAD at same path
    ok=1
    git ls-files -z -- "$p" "$p/" 2>/dev/null > .git/hubd-pers-xfer.$$ || ok=
    if [ -z "$ok" ] || [ ! -s .git/hubd-pers-xfer.$$ ]; then
      : # fallback: single file
    fi
    while IFS= read -r -d '' f; do
      [ -n "$f" ] || continue
      idx_blob="$(git rev-parse --verify ":$f" 2>/dev/null || true)"
      per_blob="$(git --git-dir=.personal.git rev-parse --verify "HEAD:$f" 2>/dev/null || true)"
      if [ -z "$idx_blob" ] || [ -z "$per_blob" ] || [ "$idx_blob" != "$per_blob" ]; then
        echo "mesh-sync: REFUSED — personal path $f is removed from the common mesh, but this node's .personal.git does not hold the same version (index ${idx_blob:-missing}, personal ${per_blob:-missing})" >&2
        rm -f .git/hubd-pers-xfer.$$
        return 4
      fi
    done < .git/hubd-pers-xfer.$$
    rm -f .git/hubd-pers-xfer.$$
    # safe: untrack but keep on disk (working tree may have local edits)
    git rm -q --cached -r --ignore-unmatch -- "$p" "$p/" 2>/dev/null || git rm -q --cached --ignore-unmatch -- "$p" 2>/dev/null || true
    PERS_XFER_REMOVED="$PERS_XFER_REMOVED $p"
  done <<PERS_EOF
$pp
PERS_EOF
  if [ -n "$PERS_XFER_BAD" ]; then
    echo "mesh-sync: REFUSED — personal path(s) are tracked in the common mesh index (transfer removes them, not exchange):" >&2
    printf '    %s\n' $PERS_XFER_BAD >&2
    return 4
  fi
  if [ -n "$PERS_XFER_REMOVED" ]; then
    # commit the untrack so merge sees clean "both deleted" state
    git -c user.name="$NODE" -c user.email="hubd-mesh@$NODE" commit -q -m "mesh-sync: $NODE untracks personal path(s) removed from mesh" >/dev/null 2>&1 || true
    echo "mesh-sync: untracked personal path(s) removed from common mesh (kept on disk):$PERS_XFER_REMOVED" >&2
  fi
  return 0
}

# NODE STATE OUTSIDE THE BRANCH (see the top).
# state_owner <path> -> "<family> <node>" for a file a node writes about itself; nothing otherwise.
state_owner() {
  case "$1" in
    snapshot.*.json) f=snapshot; n="${1#snapshot.}"; n="${n%.json}" ;;
    logtail.*.txt) f=logtail; n="${1#logtail.}"; n="${n%.txt}"; n="${n%%.*}" ;;
    spend-fleet.*.json) f=spend-fleet; n="${1#spend-fleet.}"; n="${n%.json}" ;;
    presence.*.json) f=presence; n="${1#presence.}"; n="${n%.json}" ;;
    sense.*.json) f=sense; n="${1#sense.}"; n="${n%.json}" ;;
    .sweep/*.json) f=sweep; n="${1#.sweep/}"; n="${n%.json}" ;;
    mesh/*.beat) f=beat; n="${1#mesh/}"; n="${n%.beat}" ;;
    *) return 1 ;;
  esac
  case "$n" in ''|*[./]*) return 1 ;; esac
  echo "$f $(printf '%s' "$n" | tr '[:upper:]' '[:lower:]')"
}
state_on() { sed -e 's/#.*//' state-refs 2>/dev/null | tr -s ' \t\r,' '\n\n\n\n' | grep -E '^(snapshot|logtail|spend-fleet|presence|sense|sweep|beat)$'; }
# own_state -> this node's files of the families that are on, one a line
own_state() {
  on=" $(state_on | tr '\n' ' ') "
  for p in snapshot.*.json logtail.*.txt spend-fleet.*.json presence.*.json sense.*.json .sweep/*.json mesh/*.beat; do
    [ -f "$p" ] || continue
    o="$(state_owner "$p")" || continue
    case "$on" in *" ${o% *} "*) ;; *) continue ;; esac
    case "$OWN" in *" ${o#* } "*) printf '%s\n' "$p" ;; esac
  done
}
# state_blockers -> nodes seen syncing lately that have no state ref: they read state from the branch
state_blockers() {
  for f in mesh/*.beat; do
    [ -f "$f" ] || continue
    p="${f#mesh/}"; p="${p%.beat}"
    case "$OWN" in *" $p "*) continue ;; esac
    a="$(beat_age "$p")"
    [ "$a" -ge 0 ] && [ "$a" -lt $(( ${HUBD_SYNC_STATE_WAIT_DAYS:-7} * 86400 )) ] || continue
    git rev-parse -q --verify "refs/hubd-state/$p" >/dev/null 2>&1 || printf '%s ' "$p"
  done
}
# The lines of .git/info/exclude this script owns: peers' files laid from their refs (never staged,
# and a merge that brings one back into the branch overwrites it) and, while this node's own state
# is out of the branch, this node's files.
PEERS=.git/hubd-state-peers
state_exclude() {
  ex=.git/info/exclude
  { sed '/^# hubd-state begin$/,/^# hubd-state end$/d' "$ex" 2>/dev/null
    if [ -s "$PEERS" ] || [ -n "$STATE_MOVE" ]; then
      echo '# hubd-state begin'
      cat "$PEERS" 2>/dev/null
      if [ -n "$STATE_MOVE" ]; then
        for n in $OWN; do
          for fam in $(state_on); do
            case "$fam" in
              logtail) echo "/logtail.$n.*.txt" ;;
              sweep) echo "/.sweep/$n.json" ;;
              beat) echo "/mesh/$n.beat" ;;
              *) echo "/$fam.$n.json" ;;
            esac
          done
        done
      fi
      echo '# hubd-state end'
    fi
  } > "$ex.hubd"
  if cmp -s "$ex.hubd" "$ex"; then rm -f "$ex.hubd"; else mv -f "$ex.hubd" "$ex"; fi
}

# Personal paths: listed in personal-paths, stored in a separate .personal.git on nodes that keep
# them. The common mesh must never index or carry them. Excluded like state, in its own block.
personal_paths() {
  [ -f personal-paths ] || return 0
  sed -e 's/#.*//' -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' personal-paths | grep -v '^$'
}
personal_exclude() {
  ex=.git/info/exclude
  pp="$(personal_paths)"
  { sed '/^# hubd-personal begin$/,/^# hubd-personal end$/d' "$ex" 2>/dev/null
    echo '# hubd-personal begin'
    echo '/.personal.git'
    if [ -n "$pp" ]; then
      printf '%s
' "$pp" | while IFS= read -r p; do
        [ -n "$p" ] || continue
        case "$p" in /*) echo "$p" ;; *) echo "/$p" ;; esac
      done
    fi
    echo '# hubd-personal end'
  } > "$ex.hubd"
  if cmp -s "$ex.hubd" "$ex"; then rm -f "$ex.hubd"; else mv -f "$ex.hubd" "$ex"; fi
}
# A personal path still tracked in the common mesh index: transfer removes it, not sync.
personal_index_conflicts() {
  pp="$(personal_paths)"
  [ -n "$pp" ] || return 0
  bad=""
  printf '%s
' "$pp" | while IFS= read -r p; do
    [ -n "$p" ] || continue
    p="${p%/}"
    if git ls-files --error-unmatch -- "$p" >/dev/null 2>&1 || git ls-files -- "$p" "$p/" | grep -q .; then
      printf '%s
' "$p"
    fi
  done
}
tracked() { git ls-files --error-unmatch -- ":(literal)$1" >/dev/null 2>&1; }
# Peers' files from their refs to the paths they have always had. A file the branch still carries
# is the branch's. A ref older than the one already laid is left alone.
state_apply() {
  for r in $(git for-each-ref --format='%(refname)' refs/hubd-state/ 2>/dev/null); do
    n="${r#refs/hubd-state/}"
    case "$OWN" in *" $n "*) continue ;; esac
    ct="$(git log -1 --format=%ct "$r" 2>/dev/null)" || continue
    seen=".git/hubd-state-applied/$n"
    [ "$ct" -ge "$(head -n 1 "$seen" 2>/dev/null || echo 0)" ] || continue
    list="$(git -c core.quotePath=false ls-tree -r "$r")"
    now_has="$(printf '%s\n' "$list" | cut -f2-)"
    printf '%s\n' "$list" | while read -r _ _ sha p; do
      o="$(state_owner "$p")" || continue
      case "$OWN" in *" ${o#* } "*) continue ;; esac
      tracked "$p" && continue
      grep -qxF "/$p" "$PEERS" 2>/dev/null || { echo "/$p" >> "$PEERS"; state_exclude; }
      [ "$(git hash-object --no-filters "$p" 2>/dev/null)" = "$sha" ] && continue
      case "$p" in */*) mkdir -p "${p%/*}" ;; esac
      git cat-file blob "$sha" > .git/hubd-state.tmp || { rm -f .git/hubd-state.tmp; continue; }
      [ -z "$(find . -maxdepth 0 \( -perm -g+w -o -perm -g+s \) 2>/dev/null)" ] || chmod g+rw .git/hubd-state.tmp
      mv -f .git/hubd-state.tmp "$p"
    done
    # what the node's ref held and holds no more goes here too; an empty ref says nothing was moved
    if [ -n "$now_has" ] && [ -f "$seen" ]; then
      sed 1d "$seen" | while IFS= read -r p; do
        [ -n "$p" ] && ! printf '%s\n' "$now_has" | grep -qxF -- "$p" && state_owner "$p" >/dev/null && ! tracked "$p" && rm -f "./$p"
      done
    fi
    mkdir -p .git/hubd-state-applied && printf '%s\n%s\n' "$ct" "$now_has" > "$seen"
  done
}
# This node's ref: one commit, no parent, its files while they are out of the branch and nothing
# otherwise (which still says that this node reads state refs). Rewritten only when a file changed,
# and dated after the one before it whatever the clock says. It goes out after the branch, so a
# node whose sync is stuck stops looking alive; with `first` it goes out before, and only when it
# carries other files than the last one, so no peer meets a branch without a file and a ref
# without it either.
state_publish() {
  to=origin; git remote | grep -qx origin || to="$R"
  GIT_INDEX_FILE=.git/hubd-state-index; export GIT_INDEX_FILE
  rm -f "$GIT_INDEX_FILE"
  [ -z "$STATE_MOVE" ] || own_state | while IFS= read -r p; do
    sha="$(git hash-object -w --no-filters "$p")" && git update-index --add --cacheinfo "100644,$sha,$p"
  done
  tree="$(git write-tree)"; unset GIT_INDEX_FILE; rm -f .git/hubd-state-index
  [ -n "$tree" ] || return 1
  prev="refs/state/$NODE"
  git rev-parse -q --verify "$prev" >/dev/null 2>&1 || prev="refs/hubd-state/$NODE"
  c="$(git rev-parse -q --verify "$prev" 2>/dev/null)"
  if [ "${1:-}" = first ]; then
    [ "$(git ls-tree -r --name-only "$tree")" != "$([ -z "$c" ] || git ls-tree -r --name-only "$c")" ] || return 0
  fi
  if [ -z "$c" ] || [ "$(git rev-parse -q --verify "$c^{tree}")" != "$tree" ]; then
    d="$NOW_S"; was="$([ -z "$c" ] || git log -1 --format=%ct "$c")"
    [ -z "$was" ] || [ "$d" -gt "$was" ] || d=$(( was + 1 ))
    c="$(GIT_AUTHOR_DATE="@$d +0000" GIT_COMMITTER_DATE="@$d +0000" \
      git -c user.name="$NODE" -c user.email="hubd-mesh@$NODE" commit-tree "$tree" -m "state: $NODE")" || return 1
  fi
  git update-ref "refs/state/$NODE" "$c" || return 1
  [ "$(cat .git/hubd-state-sent 2>/dev/null)" = "$to $c" ] && return 0
  if ! out="$(g push -q "$to" "+refs/state/$NODE:refs/state/$NODE" 2>&1)"; then
    # a shared repository refuses to rewrite a ref: take it away and put it again
    g push -q "$to" ":refs/state/$NODE" >/dev/null 2>&1
    out="$(g push -q "$to" "refs/state/$NODE:refs/state/$NODE" 2>&1)" || { printf '%s\n' "$out" >&2; return 1; }
  fi
  echo "$to $c" > .git/hubd-state-sent
}
STATE_MOVE=""; STATE_FAILED=""
if [ -z "$IS_COLD" ] && git remote | grep -qx origin && [ -n "$(state_on)" ]; then
  BLOCK="$(state_blockers)"
  if [ -z "$BLOCK" ]; then STATE_MOVE=1
  else echo "mesh-sync: state stays in the branch: no state ref from ${BLOCK}(update mesh-sync there)"; fi
fi
if [ -z "$IS_COLD" ]; then
  state_exclude
  personal_exclude
  # this node's state leaves the branch; the files stay on disk
  [ -z "$STATE_MOVE" ] || own_state | while IFS= read -r p; do git rm -q --cached --ignore-unmatch -- ":(literal)$p"; done
fi
# A personal path still tracked in the common mesh index: when there is no remote to
# exchange with, refuse early. When there IS a remote, personal_transfer() runs after
# fetch and before merge (it needs the incoming tip to decide).
if ! (git remote | grep -qx origin || [ -n \"${VIA:-}\" ]); then
  PERS_CONFLICTS="$(personal_index_conflicts 2>/dev/null || true)"
  if [ -n "$PERS_CONFLICTS" ]; then
    echo "mesh-sync: REFUSED — personal path(s) are tracked in the common mesh index (transfer removes them, not exchange):" >&2
    printf '    %s\n' $PERS_CONFLICTS >&2
    exit 4
  fi
fi

# What was staged is compared with what the commit holds, blob by blob: a file written again after
# the add is not "left out", a file a hook unstaged (or a refused commit) is.
LEFT_OUT=""
if [ -n "$(git status --porcelain)" ]; then
  stage
  STAGED="$(git -c core.quotePath=false diff --cached --raw --no-abbrev --diff-filter=AM 2>/dev/null)"
  # nothing staged when all there is to commit is a removal that waits
  { [ -n "$HELD" ] && git diff --cached --quiet; } ||
    git -c user.name="$NODE" -c user.email="hubd-mesh@$NODE" commit -q -m "mesh-sync: $NODE $STAMP" || true
  LEFT_OUT="$(printf '%s\n' "$STAGED" | while IFS= read -r l; do
    [ -n "$l" ] || continue
    f="$(printf '%s\n' "$l" | cut -f2-)"; b="$(printf '%s\n' "$l" | cut -f1 | awk '{print $4}')"
    [ "$(git rev-parse -q --verify "HEAD:$f" 2>/dev/null)" = "$b" ] || printf '%s\n' "$f"
  done)"
fi

# 2. exchange with upstream, if one is configured (the always-on hub has none)
# R is the remote this run exchanges with: HUBD_SYNC_VIA's when it names one here, else origin.
VIA="${HUBD_SYNC_VIA:-}"
if [ -n "$VIA" ] && ! git remote | grep -qx "$VIA"; then
  echo "mesh-sync: HUBD_SYNC_VIA=$VIA is not a remote of this hub; syncing through origin" >&2; VIA=""
fi
R="${VIA:-origin}"
# fall_back <what failed> -> switches R to origin when there is one to fall back to; 1 when not
fall_back() {
  [ "$R" != origin ] && git remote | grep -qx origin || return 1
  echo "mesh-sync: $1 through $R failed; going through origin instead" >&2
  SYNC_FELL_BACK="$R"; R=origin
}
if git remote | grep -qx origin || [ -n "$VIA" ]; then
  # What a fetch cut off leaves behind: git removes a temporary pack only in a prune two weeks on,
  # and a node whose fetches kept failing collected half a gigabyte of them. Two hours is past any
  # fetch this script lets run (HUBD_SYNC_TIMEOUT), so a file that old is no live fetch's.
  find .git/objects/pack -maxdepth 1 -type f \( -name 'tmp_pack_*' -o -name 'tmp_idx_*' -o -name 'tmp_rev_*' \) -mmin +120 -exec rm -f {} + 2>/dev/null
  TRIES="${HUBD_SYNC_PUSH_TRIES:-3}"; TRY=1
  NODE_REF="refs/nodes/$NODE"; git check-ref-format "$NODE_REF" 2>/dev/null || NODE_REF=""
  while :; do
    HEAD_BEFORE="$(git rev-parse HEAD 2>/dev/null)"
    # The branch first, so FETCH_HEAD's first line, the one merged below, is it; then every node's
    # own ref (see the push), into refs/hubd-nodes/, to carry the commits of a node that lost the race.
    FETCH_T0="$(date +%s)"
    FETCH_OK=1; FETCH_OUT="$(g fetch -q "$R" "$BR" '+refs/nodes/*:refs/hubd-nodes/*' '+refs/state/*:refs/hubd-state/*' 2>&1)" || FETCH_OK=""
    # a fetch that takes long is said, not only one that fails: the node's mesh stands still meanwhile
    FETCH_S=$(( $(date +%s) - FETCH_T0 ))
    [ "$FETCH_S" -lt "${HUBD_SYNC_SLOW:-60}" ] || echo "mesh-sync: fetch through $R took ${FETCH_S}s (over ${HUBD_SYNC_SLOW:-60}s)" >&2
    if [ -z "$FETCH_OK" ]; then
      [ -n "$FETCH_OUT" ] && printf '%s\n' "$FETCH_OUT" >&2
      fall_back fetch && continue
      echo "mesh-sync: fetch failed on $BR (output above) — nothing was merged." >&2
      SYNC_WHY="fetch failed: $(printf '%s' "$FETCH_OUT" | tail -1 | cut -c1-120)"
      share_perms; exit 2
    fi
    # git writes every fetched ref with a destination into FETCH_HEAD as one to merge, and a merge
    # of FETCH_HEAD would then be an octopus of the branch and every node's ref. Only the branch is
    # merged here, so only its line stays; the node refs are merged one by one below.
    FH="$(git rev-parse --git-path FETCH_HEAD)"
    { head -1 "$FH" > "$FH.hubd" && mv -f "$FH.hubd" "$FH"; } 2>/dev/null
    # Personal transfer: after fetch, before merge. A personal path removed from the common
    # mesh on the sending node must not be deleted from a node that keeps it.
    if git rev-parse -q --verify FETCH_HEAD >/dev/null 2>&1; then
      personal_transfer || { rc=$?; share_perms; exit $rc; }
    fi
    # The trial merge, outside the working tree: exit 0 clean, 1 conflicted. Anything else is a git
    # without --write-tree (before 2.38), which merges in place below as it always did.
    MT_OUT="$(git merge-tree --write-tree --name-only HEAD FETCH_HEAD 2>&1)"; MT=$?
    if [ "$MT" -eq 1 ]; then
      printf '%s\n' "$MT_OUT" | sed 1d >&2   # line 1 is the tree; then the paths and git's messages
      echo "mesh-sync: real content conflict on $BR — nothing was merged, the hub was not touched; resolve by hand in $DIR" >&2
      SYNC_WHY="a content conflict on $BR: $(printf '%s\n' "$MT_OUT" | sed -n '2,4p' | tr '\n' ' ')"
      share_perms; exit 2
    fi
    # identity injected on the merge too: the merge commit needs a committer, and a
    # node may have no global git user set (fir hit exactly this — reported as a
    # bogus "MERGE CONFLICT" when it was really an identity failure, not a content clash).
    # Not under the timeout: it is local, and a merge killed halfway is the half-merged hub.
    if ! MERGE_OUT="$(git -c user.name="$NODE" -c user.email="hubd-mesh@$NODE" merge --no-edit -q FETCH_HEAD 2>&1)"; then
      git merge --abort 2>/dev/null
      share_perms
      [ -n "$MERGE_OUT" ] && printf '%s\n' "$MERGE_OUT" >&2
      # SAY WHAT ACTUALLY HAPPENED. This message used to read "(real content conflict)"
      # unconditionally, and it was wrong twice. Once for a missing git identity — the scar the
      # comment above describes, where the fix went into the code and the message was left saying
      # the same wrong thing. And once for two tracked paths differing only by case, where git
      # refuses BEFORE merging anything, so there is no conflict to resolve and no amount of
      # resolving by hand will help. One node retried that failure every 60 seconds for 228
      # commits of everyone else's history, and the log said "resolve by hand" each time.
      case "$MERGE_OUT" in
        *"would be overwritten by merge"*)
          # A role wrote between this run's commit and the merge: those writes are this node's,
          # newer than the commit. Commit them too and merge again, once; only a refusal that
          # survives that (two paths differing by case) is exit 5.
          if [ -z "${RECOMMITTED:-}" ] && [ -n "$(git status --porcelain)" ]; then
            RECOMMITTED=1
            stage
            git -c user.name="$NODE" -c user.email="hubd-mesh@$NODE" commit -q -m "mesh-sync: $NODE $STAMP (written during the sync)" || true
            echo "mesh-sync: writes landed during the sync; committed them, merging again" >&2
            continue
          fi
          SYNC_WHY="git refused the merge before merging (local changes or two paths differing only by case)"
          echo "mesh-sync: merge REFUSED on $BR before merging — nothing conflicted." >&2
          echo "  Cause is local changes to a tracked file, or two paths differing only by case" >&2
          echo "  (which a case-insensitive filesystem cannot both check out). Run: hub doctor" >&2
          exit 5 ;;
        *CONFLICT*)
          SYNC_WHY="a content conflict on $BR"
          echo "mesh-sync: real content conflict on $BR — aborted; resolve by hand in $DIR" >&2
          exit 2 ;;
        *)
          echo "mesh-sync: merge failed on $BR (output above) — aborted; nothing was merged." >&2
          exit 2 ;;
      esac
    fi
    # Another node's commits that never made it into the branch: it lost every push race (a slow
    # link loses each one while the fast nodes push every few seconds) and left them on its own ref.
    # Merged here, they go out with this node's push. A conflict is left to that node, whose own
    # merge stops on it and says so.
    for n in $(git for-each-ref --format='%(refname)' refs/hubd-nodes/ 2>/dev/null); do
      [ "$n" != "refs/hubd-nodes/$NODE" ] || continue
      git merge-base --is-ancestor "$n" HEAD 2>/dev/null && continue
      git merge-tree --write-tree --name-only HEAD "$n" >/dev/null 2>&1
      [ $? -ne 1 ] || { echo "mesh-sync: ${n#refs/hubd-nodes/} left commits that conflict with $BR here; not carried" >&2; continue; }
      git -c user.name="$NODE" -c user.email="hubd-mesh@$NODE" merge --no-edit -q \
        -m "mesh-sync: $NODE carries ${n#refs/hubd-nodes/}" "$n" >/dev/null 2>&1 && continue
      git merge --abort 2>/dev/null
      echo "mesh-sync: could not merge the commits ${n#refs/hubd-nodes/} left; not carried" >&2
    done
    if [ -z "$IS_COLD" ]; then
      # another carrier takes the branches only: state comes from origin beside it
      [ "$R" = origin ] || [ -z "$(state_on)" ] || g fetch -q origin '+refs/state/*:refs/hubd-state/*' >/dev/null 2>&1
      state_apply
    fi
    [ "$HEAD_BEFORE" = "$(git rev-parse HEAD 2>/dev/null)" ] || share_perms
    # The branch, and the same commit onto this node's own ref, which only this node writes: that
    # one cannot lose a race, so a node that loses the branch every time still gets its commits out,
    # and the next peer to sync merges them (above).
    [ -n "$IS_COLD" ] || [ -z "$STATE_MOVE" ] || state_publish first || STATE_FAILED=1
    PUSH_OUT="$(g push -q --porcelain "$R" "refs/heads/$BR:refs/heads/$BR" ${NODE_REF:+"+refs/heads/$BR:$NODE_REF"} 2>&1)" && break
    # Another node's push landed after our fetch: fetch it and try again, a bounded number of times.
    case "$PUSH_OUT" in
      *"fetch first"*|*"non-fast-forward"*|*"cannot lock ref"*|*"failed to update ref"*)
        if [ "$TRY" -lt "$TRIES" ]; then
          TRY=$((TRY + 1))
          echo "mesh-sync: another node pushed first — fetching again (try $TRY of $TRIES)"
          continue
        fi
        if [ -n "$NODE_REF" ] && ! printf '%s\n' "$PUSH_OUT" | grep -q "^!	[^	]*:$NODE_REF	"; then
          printf '%s\n' "$PUSH_OUT" | grep '^!' >&2   # git's word for the last refusal
          echo "mesh-sync: other nodes pushed first on every try ($TRIES); this node's commits went out on $NODE_REF, and the next peer to sync carries them into $BR"
          break
        fi ;;
    esac
    [ -n "$PUSH_OUT" ] && printf '%s\n' "$PUSH_OUT" >&2
    # the carrier's push failed: what it fetched is merged already; fetch and push through origin
    fall_back push && continue
    PUSH_FAILED=1; break
  done
  # only after the branch went out: a node whose sync is stuck must not keep looking alive
  [ -n "$IS_COLD" ] || [ -n "${PUSH_FAILED:-}" ] || state_publish || STATE_FAILED=1
fi

# 3. pack, after the push, so it never widens the gap between fetch and push. Also after a failed
#    push: a peer down for days must not leave this node unpacked for days. Not under the timeout:
#    a repack killed halfway has done its work for nothing, and the next run would start it again.
OBJ_BEFORE="$(git count-objects 2>/dev/null)"
nice git -c gc.autoDetach=false gc --auto --quiet ||
  echo "mesh-sync: git gc failed (output above); the sync itself is not affected" >&2
[ "$OBJ_BEFORE" = "$(git count-objects 2>/dev/null)" ] || share_perms

[ -z "${PUSH_FAILED:-}" ] || { echo "mesh-sync: push failed (remote busy/dirty?) — retry next run" >&2; exit 3; }
# Peers that stopped beating: written once to this node's journal, which the next run carries.
for f in mesh/*.beat; do
  [ -f "$f" ] && [ -z "$IS_COLD" ] || continue
  p="${f#mesh/}"; p="${p%.beat}"
  [ "$p" = "$NODE" ] && continue
  a="$(beat_age "$p")"; mark=".git/hubd-quiet-$p"
  if [ "$a" -ge $(( QUIET_MIN * 60 )) ]; then
    if [ ! -f "$mark" ]; then
      : > "$mark"
      m="node $p has not synced for $(( a / 60 )) min (its last beat: $(cut -d' ' -f2- "$f") UTC): its writes do not reach the mesh and its roles do not see the others'. On $p: hub doctor, and its mesh-sync log."
      journal_alarm broken "$m"; alarm_cmd "$m"
      echo "mesh-sync: PEER QUIET - $m" >&2
    fi
  elif [ "$a" -ge 0 ] && [ -f "$mark" ]; then
    rm -f "$mark"; journal_alarm note "node $p syncs again (beat $(cut -d' ' -f2- "$f") UTC)"
  fi
done

if [ -n "$LEFT_OUT" ]; then
  HOOKS="$(ls .git/hooks 2>/dev/null | grep -v '\.sample$' | grep -E '^(pre-commit|commit-msg|prepare-commit-msg)$' | tr '\n' ' ')"
  echo "mesh-sync: LEFT OUT - $(printf '%s\n' "$LEFT_OUT" | wc -l | tr -d ' ') changed file(s) stayed out of the commit, so they do not leave this node:" >&2
  printf '%s\n' "$LEFT_OUT" | head -10 | sed 's/^/    /' >&2
  echo "  Something takes them back out of the commit${HOOKS:+: hook(s) in $DIR/.git/hooks: $HOOKS}." >&2
  SYNC_WHY="changed files stay out of the commit"
  exit 7
fi
if [ -n "$BEAT_FAILED" ]; then
  echo "mesh-sync: BEAT NOT WRITTEN - mesh/$NODE.beat could not be written ($BEAT_FAILED); the exchange went through, but peers read $NODE as not syncing. Make mesh/ writable by the user this runs as." >&2
  SYNC_WHY="this node's beat could not be written"
  exit 8
fi
# A removal that came in with this merge has its lines in cold already (they were sent first), but
# maybe after cold was fetched above: fetch it once more, so this node is not left without them.
if [ -n "${HEAD_BEFORE:-}" ] && [ -n "$(git diff --name-only --diff-filter=D "$HEAD_BEFORE" HEAD -- 'ledger.*.jsonl' 2>/dev/null)" ]; then
  sync_cold
fi
if [ "$COLD_RC" != 0 ]; then
  echo "mesh-sync: COLD NOT SYNCED - the run in $DIR/cold ended with exit $COLD_RC (lines above); the hub itself was exchanged" >&2
  SYNC_WHY="cold/ did not sync (exit $COLD_RC)"
  exit 9
fi
if [ -n "$STATE_FAILED" ] && [ -n "$STATE_MOVE" ]; then
  echo "mesh-sync: STATE NOT SENT - refs/state/$NODE did not reach the mirror (lines above); the hub itself was exchanged" >&2
  SYNC_WHY="this node's state ref was not sent"
  exit 10
fi
THROUGH=""
[ -n "${VIA:-}" ] && THROUGH=", through $VIA"
[ -n "${SYNC_FELL_BACK:-}" ] && THROUGH=", through origin: $SYNC_FELL_BACK failed"
echo "mesh-sync: ok ($NODE $STAMP, $BR$THROUGH)"
