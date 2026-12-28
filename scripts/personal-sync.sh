#!/bin/sh
# personal-sync.sh — exchange the personal files of a hub (personal-paths) through a repository of
# their own, .personal.git, whose working tree is the hub folder. Runs on the nodes that keep them.
#
#   sh personal-sync.sh             # uses $HUBD_DIR, else ~/.hubd
#
# One lock with mesh-sync.sh: both read and write the same files.
# exit: 0 the remote holds what this node holds; 1 not a node that keeps personal files, or another
# sync runs; 2 both sides changed one place, nothing merged, the files are as they were; 5 the remote
# was not reached, the commit waits here.
set -eu
export LC_ALL=C
SCRIPTS="$(cd "$(dirname "$0")" && pwd)"
DIR="${HUBD_DIR:-$HOME/.hubd}"
say() { echo "personal-sync: $*" >&2; }
cd "$DIR" 2>/dev/null || { say "missing $DIR"; exit 1; }
[ -d .personal.git ] || { say "no .personal.git in $DIR: this node keeps no personal files"; exit 1; }
[ -f personal-paths ] || { say "no personal-paths in $DIR"; exit 1; }

NODE="$(printf '%s' "${HUBD_NODE:-$(hostname | cut -d. -f1)}" | tr '[:upper:]' '[:lower:]' | sed -e 's/[^a-z0-9_-][^a-z0-9_-]*/-/g' -e 's/^-*//' -e 's/-*$//' | cut -c1-40)"
[ -n "$NODE" ] || NODE=node
pg() { git --git-dir=.personal.git --work-tree=. -c user.name="$NODE" -c user.email="hubd-mesh@$NODE" "$@"; }
BR="$(pg symbolic-ref --short HEAD)"

LOCK=.git/hubd-sync.lock
if ! mkdir "$LOCK" 2>/dev/null; then
  holder="$(cat "$LOCK/pid" 2>/dev/null || true)"
  if [ -z "$holder" ] || kill -0 "$holder" 2>/dev/null; then say "another sync (pid ${holder:-unknown}) holds the lock"; exit 1; fi
  rm -rf "$LOCK"; mkdir "$LOCK" || exit 1
fi
trap 'rm -rf "$LOCK"' EXIT
trap 'exit 1' HUP INT TERM
echo "$$" > "$LOCK/pid"; date -u '+%Y-%m-%d %H:%M personal' > "$LOCK/since"

# Cards merge by section, as in the common mesh (hub/lib/cardmerge.mjs).
mkdir -p .personal.git/info
printf '%s\n' 'projects/*.md merge=hubd-card' 'resources/*.md merge=hubd-card' > .personal.git/info/attributes
pg config merge.hubd-card.driver "node '$SCRIPTS/card-merge.mjs' %O %A %B || git merge-file --union %A %O %B"

# personal/ holds the journals of the projects on the list
{ cat personal-paths; echo personal; } | sed -e 's/#.*//' -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' -e 's|/*$||' | grep -v '^$' |
  while IFS= read -r p; do
    # neither here nor ever committed: nothing to add
    [ -e "$p" ] || [ -n "$(GIT_LITERAL_PATHSPECS=1 pg ls-files -- "$p")" ] || continue
    GIT_LITERAL_PATHSPECS=1 pg add -A -f -- "$p"
  done
pg diff --cached --quiet || pg commit -q -m "personal-sync: $NODE $(date -u '+%Y-%m-%d %H:%M')"
done_ok() { date -u +%s > .personal.git/hubd-synced; echo "personal-sync: ok"; exit 0; }
pg remote | grep -qx origin || done_ok

# exchange -> 0 the remote confirmed this commit, 1 try again, 2 conflict
exchange() {
  if [ -n "$(pg ls-remote origin "refs/heads/$BR")" ]; then
    pg fetch -q origin "+refs/heads/$BR:refs/remotes/origin/$BR" || return 1
    if ! pg merge --no-edit -q "origin/$BR" >&2; then
      if pg rev-parse -q --verify MERGE_HEAD >/dev/null; then pg merge --abort; fi
      return 2
    fi
  fi
  pg push -q origin "HEAD:refs/heads/$BR" || return 1
  [ "$(pg ls-remote origin "refs/heads/$BR" | cut -f1)" = "$(pg rev-parse HEAD)" ]
}
WAIT="${HUBD_SYNC_RETRY_WAIT:-5}"; TRY=1
while :; do
  rc=0; exchange || rc=$?
  case "$rc" in
    0) done_ok ;;
    2) say "both sides changed one place; nothing was merged, the files are as they were"; exit 2 ;;
  esac
  [ "$TRY" -lt 3 ] || { say "the remote was not reached; the commit waits here"; exit 5; }
  say "try $TRY of 3 failed, again in ${WAIT}s"
  sleep "$WAIT"; TRY=$((TRY + 1)); WAIT=$((WAIT * 3))
done
