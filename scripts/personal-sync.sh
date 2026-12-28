#!/bin/sh
# personal-sync.sh — sync personal hub paths through a separate git dir (.personal.git).
# Runs only on a node that keeps personal data (has .personal.git). Uses the same lock as mesh-sync.
# Success is reported only when ls-remote origin main equals local HEAD.
set -eu
export PATH="/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:$PATH"
export LC_ALL=C

DIR="${HUBD_DIR:-$HOME/.hubd}"
cd "$DIR" 2>/dev/null || { echo "personal-sync: missing $DIR" >&2; exit 1; }
[ -d .personal.git ] || { echo "personal-sync: no .personal.git in $DIR (not a personal node)" >&2; exit 1; }
[ -f personal-paths ] || { echo "personal-sync: no personal-paths in $DIR" >&2; exit 1; }

NODE="$(printf '%s' "${HUBD_NODE:-$(hostname 2>/dev/null | cut -d. -f1)}" | tr '[:upper:]' '[:lower:]' | sed -e 's/[^a-z0-9_-][^a-z0-9_-]*/-/g' -e 's/^-*//' -e 's/-*$//' | cut -c1-40)"; [ -n "$NODE" ] || NODE=node
STAMP="$(date -u '+%Y-%m-%d %H:%M')"
GIT="git --git-dir=.personal.git --work-tree=."
BR="$($GIT symbolic-ref --short -q HEAD 2>/dev/null || echo main)"

# shared lock with mesh-sync
LOCK=".git/hubd-sync.lock"
if ! mkdir "$LOCK" 2>/dev/null; then
  holder="$(cat "$LOCK/pid" 2>/dev/null)"
  if [ -n "$holder" ] && kill -0 "$holder" 2>/dev/null; then
    echo "personal-sync: another sync (pid $holder) holds the lock; leaving" >&2; exit 1
  fi
  rm -rf "$LOCK"; mkdir "$LOCK" 2>/dev/null || { echo "personal-sync: cannot take lock" >&2; exit 1; }
fi
echo "$$" > "$LOCK/pid"; echo "$STAMP personal" > "$LOCK/since"
trap 'rm -rf "$LOCK"' EXIT HUP INT TERM

# gather personal paths
paths() {
  sed -e 's/#.*//' -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' personal-paths | grep -v '^$'
}

# configure the same card merge driver as common mesh, stored in .personal.git
setup_merge_driver() {
  mkdir -p .personal.git/info
  if [ ! -f .personal.git/info/attributes ] || ! grep -q 'projects/\*\.md merge=hub-card' .personal.git/info/attributes 2>/dev/null; then
    { [ -f .personal.git/info/attributes ] && cat .personal.git/info/attributes; echo 'projects/*.md merge=hub-card'; } > .personal.git/info/attributes.tmp
    mv -f .personal.git/info/attributes.tmp .personal.git/info/attributes
  fi
  # resolve cardmerge driver command: prefer local hub checkout's cardmerge.mjs
  driver=""
  if [ -n "${HUBD_CLI:-}" ] && [ -f "${HUBD_CLI%/hub.mjs}/cardmerge.mjs" ]; then
    driver="node ${HUBD_CLI%/hub.mjs}/cardmerge.mjs %O %A %B %L %P"
  elif [ -f "$DIR/hub/lib/cardmerge.mjs" ]; then
    driver="node $DIR/hub/lib/cardmerge.mjs %O %A %B %L %P"
  elif command -v hub >/dev/null 2>&1; then
    # best-effort: hub card merge-driver config not available for separate gitdir; skip
    driver=""
  fi
  if [ -n "$driver" ]; then
    $GIT config merge.hub-card.name 'hub card section merge' 2>/dev/null || true
    $GIT config merge.hub-card.driver "$driver" 2>/dev/null || true
  fi
}

setup_merge_driver

# stage listed paths (force to include even if ignored elsewhere)
# A listed path that does not exist and is not tracked is skipped by a test, not by hiding errors.
PP="$(paths)"
if [ -n "$PP" ]; then
  TMPP="$(mktemp "${TMPDIR:-/tmp}/hubd-personal-paths.XXXXXX")"
  printf '%s\n' "$PP" > "$TMPP"
  while IFS= read -r p; do
    [ -n "$p" ] || continue
    if [ -e "$p" ] || $GIT ls-files --error-unmatch -- "$p" >/dev/null 2>&1 || [ -n "$($GIT ls-files -- "$p" 2>/dev/null)" ]; then
      $GIT add -A -f -- "$p"
    fi
  done < "$TMPP"
  rm -f "$TMPP"
fi

# commit staged personal changes only when something is staged
if ! $GIT diff --cached --quiet 2>/dev/null; then
  $GIT -c user.name="$NODE" -c user.email="hubd-mesh@$NODE" commit -q -m "personal-sync: $NODE $STAMP"
fi

# no remote => local-only store, success if commit is consistent
if ! $GIT remote | grep -qx origin 2>/dev/null; then
  echo "personal-sync: ok (no origin, local only)"
  date -u +%s > .personal.git/hubd-synced 2>/dev/null || true
  exit 0
fi

retry_push() { n=0; max=3; delay=5; while :; do
  rc=0
  "$@" || rc=$?
  if [ "$rc" -eq 0 ]; then return 0; fi
  if [ "$rc" -eq 2 ]; then return 2; fi
  n=$((n+1)); [ "$n" -ge "$max" ] && return 1
  echo "personal-sync: retry $n/$max after ${delay}s" >&2
  sleep "$delay"; delay=$((delay*3))
done; }

sync_once() {
  $GIT fetch -q origin "$BR" 2>/dev/null || $GIT fetch -q origin 2>/dev/null || return 1
  # merge origin/BR if exists
  if $GIT rev-parse -q --verify "refs/remotes/origin/$BR" >/dev/null 2>&1; then
    if ! $GIT merge-base --is-ancestor "refs/remotes/origin/$BR" HEAD 2>/dev/null; then
      if ! $GIT -c user.name="$NODE" -c user.email="hubd-mesh@$NODE" merge --no-edit -q "refs/remotes/origin/$BR" >/dev/null 2>&1; then
        $GIT merge --abort >/dev/null 2>&1 || true
        echo "personal-sync: merge conflict" >&2
        return 2
      fi
    fi
  fi
  $GIT push -q origin "HEAD:$BR" 2>/dev/null || return 1
  # verify
  local_head="$($GIT rev-parse HEAD 2>/dev/null)"
  remote_head="$($GIT ls-remote origin "refs/heads/$BR" 2>/dev/null | awk '{print $1}')"
  [ -n "$local_head" ] && [ "$local_head" = "$remote_head" ]
}

rc=0
retry_push sync_once || rc=$?
if [ "$rc" -eq 0 ]; then
  echo "personal-sync: ok"
  date -u +%s > .personal.git/hubd-synced 2>/dev/null || true
  exit 0
fi
if [ "$rc" -eq 2 ]; then
  exit 2
fi
local_head="$($GIT rev-parse HEAD 2>/dev/null || true)"
remote_head="$($GIT ls-remote origin "refs/heads/$BR" 2>/dev/null | awk '{print $1}' || true)"
if [ -n "$local_head" ] && [ "$local_head" = "$remote_head" ]; then
  echo "personal-sync: ok"
  date -u +%s > .personal.git/hubd-synced 2>/dev/null || true
  exit 0
fi
echo "personal-sync: FAILED (local commit kept; remote not confirmed)" >&2
exit 5
