#!/usr/bin/env bash
# What scripts/mesh-sync.sh moves aside after a node died under git.
set -u
for v in $(env | cut -d= -f1 | grep -E '^(HUBD_|PROJECT_HUB_DIR$)' | grep -v '^HUBD_TEST_'); do unset "$v"; done
cd "$(dirname "$0")/.." || exit 1
SCRIPT="$PWD/scripts/mesh-sync.sh"
pass=0; fail=0
ok() { if [ "$1" = 1 ]; then pass=$((pass+1)); echo "PASS $2"; else fail=$((fail+1)); echo "FAIL $2"; fi; }
is() { if "$@"; then echo 1; else echo 0; fi; }

TMP="$(mktemp -d)"
HOLD=""
trap '[ -z "$HOLD" ] || kill "$HOLD" 2>/dev/null; rm -rf "$TMP"' EXIT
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
run fir HUBD_SYNC_LOCK_AGE=0
ok "$(is test ! -e "$M/fir/.git/refs/heads/held.lock")" "leftovers: an old lock nobody holds is moved aside"

echo ""
echo "$pass pass, $fail fail"
[ "$fail" -eq 0 ] || exit 1
