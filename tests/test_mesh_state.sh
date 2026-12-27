#!/usr/bin/env bash
# What scripts/mesh-sync.sh moves aside after a node died under git, and how the files a node
# rewrites about itself travel on refs/state/<node> instead of the branch.
set -u
for v in $(env | cut -d= -f1 | grep -E '^(HUBD_|PROJECT_HUB_DIR$)' | grep -v '^HUBD_TEST_'); do unset "$v"; done
. "$(dirname "$0")/_tmp.sh"
cd "$(dirname "$0")/.." || exit 1
SCRIPT="$PWD/scripts/mesh-sync.sh"
pass=0; fail=0
ok() { if [ "$1" = 1 ]; then pass=$((pass+1)); echo "PASS $2"; else fail=$((fail+1)); echo "FAIL $2"; fi; }
is() { if "$@"; then echo 1; else echo 0; fi; }

mktmp TMP
HOLD=""
T_END='[ -z "$HOLD" ] || kill "$HOLD" 2>/dev/null'
export GIT_CONFIG_NOSYSTEM=1 HOME="$TMP/home"
mkdir -p "$HOME"

# mkmesh <name> [git init args] — a bare mirror seeded with a hub, and three nodes of it
mkmesh() {
  m="$TMP/$1"; shift
  mkdir -p "$m" && git init -q -b main --bare "$@" "$m/mirror"
  git init -q -b main "$m/seed"
  printf 'journal.*.jsonl merge=union\n' > "$m/seed/.gitattributes"
  printf '{"ts":"2026-09-01 10:00","kind":"note","text":"seed"}\n' > "$m/seed/journal.seed.jsonl"
  git -C "$m/seed" add -A && git -C "$m/seed" -c user.name=t -c user.email=t@t commit -q -m seed
  git -C "$m/seed" push -q "$m/mirror" main
  for n in fir pine maple; do
    git init -q -b main "$m/$n"
    git -C "$m/$n" remote add origin "$m/mirror"
    git -C "$m/$n" fetch -q origin && git -C "$m/$n" reset -q --hard origin/main
  done
}
run() { n="$1"; shift; env "$@" HUBD_NODE="$n" HUBD_DIR="$M/$n" sh "$SCRIPT" >"$TMP/out" 2>&1; }
snap() { printf '{"node":"%s","at":"%s"}\n' "$1" "$2" > "$M/$1/snapshot.$1.json"; }
intree() { git -C "$M/mirror" ls-tree -r --name-only main | grep -qx "$1"; }
reads() { grep -q "\"at\":\"$3\"" "$M/$1/snapshot.$2.json" 2>/dev/null; }

# ── what a node that died under git left behind ───────────────────────────────
mkmesh dead; M="$TMP/dead"
run fir; run pine
printf '{"ts":"2026-09-01 11:00","kind":"note","text":"from pine"}\n' >> "$M/pine/journal.pine.jsonl"; run pine
# the case itself: an empty ORIG_HEAD and its lock, written before the machine came back up
: > "$M/fir/.git/ORIG_HEAD"; : > "$M/fir/.git/ORIG_HEAD.lock"
touch -t 202001010000 "$M/fir/.git/ORIG_HEAD" "$M/fir/.git/ORIG_HEAD.lock"
run fir; rc=$?
ok "$(is test $rc -eq 0)" "leftovers: an abandoned lock and an empty ORIG_HEAD do not stop the next run (got $rc)"
ok "$(is grep -q 'from pine' "$M/fir/journal.pine.jsonl")" "leftovers: the merge went through"
q="$(echo "$M"/fir/.git/hubd-quarantine/*)"
ok "$(is test -f "$q/.git/ORIG_HEAD.lock" -a -f "$q/.git/ORIG_HEAD")" "leftovers: both are kept in the quarantine, not deleted"
ok "$(is grep -q 'moved aside what a killed git left' "$M/fir/journal.fir.jsonl")" "leftovers: and the journal says so"

# a lock with a git at work in this hub is that git's, however old the setting calls it
: > "$M/fir/.git/refs/heads/held.lock"
mkfifo "$TMP/fifo"; ( cd "$M/fir" && exec git cat-file --batch < "$TMP/fifo" >/dev/null ) & HOLD=$!
exec 9>"$TMP/fifo"; sleep 1
run fir HUBD_SYNC_LOCK_AGE=0; rc=$?
ok "$(is test -f "$M/fir/.git/refs/heads/held.lock")" "leftovers: a lock is left alone while a git process works in the hub (run exit $rc)"
exec 9>&-; wait "$HOLD"; HOLD=""
run fir
ok "$(is test -f "$M/fir/.git/refs/heads/held.lock")" "leftovers: a lock younger than the age is left alone"
# a git that has ended and was not waited for by its parent holds nothing
sh -c 'git version >/dev/null & exec sleep 60' & HOLD=$!; sleep 1
run fir HUBD_SYNC_LOCK_AGE=0
ok "$(is test ! -e "$M/fir/.git/refs/heads/held.lock")" "leftovers: an old lock nobody holds is moved aside, an ended git beside it or not"
kill "$HOLD"; wait "$HOLD" 2>/dev/null; HOLD=""

# the same in the mirror every node goes through: a push cut off there
note() { printf '{"ts":"2026-09-01 12:00","kind":"note","text":"%s"}\n' "$1" >> "$M/fir/journal.fir.jsonl"; }
sent() { git -C "$M/mirror" show main:journal.fir.jsonl 2>/dev/null | grep -q "\"$1\""; }
: > "$M/mirror/refs/heads/main.lock"; touch -t 202001010000 "$M/mirror/refs/heads/main.lock"
note one; run fir; rc=$?
ok "$(is test $rc -eq 0)" "mirror: an abandoned lock in it does not stop a push (got $rc)"
ok "$(is sent one)" "mirror: the commit is in the branch"
ok "$(is test -f "$(echo "$M"/mirror/hubd-quarantine/*)/refs/heads/main.lock")" "mirror: the lock is kept in its quarantine"

# a receive-pack at work in the mirror keeps the lock
: > "$M/mirror/refs/heads/main.lock"
mkfifo "$TMP/fifo2"; git receive-pack "$M/mirror" < "$TMP/fifo2" >/dev/null 2>&1 & HOLD=$!
exec 8>"$TMP/fifo2"; sleep 1
note two; run fir HUBD_SYNC_LOCK_AGE=0 HUBD_SYNC_PUSH_TRIES=1
ok "$(is test -f "$M/mirror/refs/heads/main.lock")" "mirror: a lock is left alone while receive-pack works there"
exec 8>&-; wait "$HOLD"; HOLD=""
run fir HUBD_SYNC_LOCK_AGE=0; rc=$?
ok "$(is test ! -e "$M/mirror/refs/heads/main.lock")" "mirror: and moved aside once nothing works there"
ok "$(is sent two)" "mirror: then the push goes through (exit $rc)"

# ── node state on refs/state ──────────────────────────────────────────────────
mkmesh s; M="$TMP/s"
for n in fir pine maple; do snap $n t1; run $n; done
ok "$(is intree snapshot.fir.json)" "state: with no state-refs file the branch carries the state, as before"
ok "$(is test "$(git -C "$M/mirror" ls-tree -r refs/state/fir | wc -l)" -eq 0)" "state: and each node already says it reads state refs, with an empty one"

printf 'snapshot\n' > "$M/fir/state-refs"; run fir
for n in pine maple fir; do run $n; done
for n in pine maple fir; do snap $n t2; run $n; done
for n in fir pine maple; do run $n; done
ok "$(is test -z "$(git -C "$M/mirror" ls-tree -r --name-only main | grep '^snapshot')")" "state: turned on, the branch carries none of those files"
all=1; for n in fir pine maple; do for o in fir pine maple; do reads $n $o t2 || all=0; done; done
ok $all "state: every node has every node's fresh state at the same paths"
ok "$(is test "$(git -C "$M/mirror" rev-list --count refs/state/fir)" -eq 1)" "state: a node's ref is one commit with no parent"
before="$(git -C "$M/mirror" rev-parse main)"
for i in 1 2 3; do for n in fir pine maple; do snap $n "u$i"; run $n; done; done
ok "$(is test "$(git -C "$M/mirror" rev-parse main)" = "$before")" "state: a pass where only state changed adds nothing to the branch"
ok "$(is test -z "$(git -C "$M/pine" status --porcelain)")" "state: and leaves nothing to commit"

# a ref older than what was laid does not overwrite it
sleep 1
old="$(git -C "$M/mirror" rev-parse refs/state/fir)"; snap fir v1; run fir; run pine
git -C "$M/mirror" update-ref refs/state/fir "$old"; run pine
ok "$(is reads pine fir v1)" "state: a ref that went back does not take a newer file back"
snap fir v2; run fir; run pine
ok "$(is reads pine fir v2)" "state: the next one is laid"

# a file the owner removed goes from the peers too
printf 'x\n' > "$M/fir/logtail.fir.unit.txt"; printf 'snapshot logtail\n' > "$M/fir/state-refs"; run fir; run pine; run pine
ok "$(is test -f "$M/pine/logtail.fir.unit.txt")" "state: a family added later travels too"
rm "$M/fir/logtail.fir.unit.txt"; run fir; run pine
ok "$(is test ! -e "$M/pine/logtail.fir.unit.txt")" "state: a file its owner removed goes from a peer"

# turned off again: everything is back in the branch
: > "$M/fir/state-refs"; run fir
for n in pine maple fir pine maple; do run $n; done
ok "$(is intree snapshot.pine.json)" "state: turned off, the files are back in the branch"
ok "$(is reads fir pine u3)" "state: with their contents"

# ── a node without state refs holds the move back ─────────────────────────────
mkmesh o; M="$TMP/o"
for n in fir pine maple; do snap $n t1; run $n; done
for n in fir pine; do run $n; done
git -C "$M/mirror" update-ref -d refs/state/maple
git -C "$M/fir" update-ref -d refs/hubd-state/maple
printf 'snapshot\n' > "$M/fir/state-refs"; run fir
ok "$(is grep -q 'state stays in the branch: no state ref from maple' "$TMP/out")" "state: a node that syncs without a state ref is named"
ok "$(is intree snapshot.fir.json)" "state: and nothing is moved while it does"

# ── a mirror that refuses to rewrite a ref (a shared repository) ──────────────
mkmesh sh --shared=group; M="$TMP/sh"
for n in fir pine maple; do snap $n t1; run $n; done
printf 'snapshot\n' > "$M/fir/state-refs"; run fir
for n in pine maple fir; do run $n; done
snap fir t2; run fir; rc=$?; run pine
ok "$(is test $rc -eq 0)" "state: a shared mirror takes the rewrite (got $rc)"
ok "$(is reads pine fir t2)" "state: and the peer reads it"

echo ""
echo "$pass pass, $fail fail"
[ "$fail" -eq 0 ] || exit 1
