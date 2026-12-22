#!/bin/sh
# device-inbox.sh — the checked way from a device's inbox into the hub mesh.
#
#   sh device-inbox.sh <inbox.git> <common.git>
#
# A device (an application that carries its own hub) has no way into the common bare repository.
# The node that talks to it puts its commits on refs/heads/device/<node> of a separate bare
# repository, the inbox. This script checks each such head and, when it passes, moves it to
# refs/nodes/<node> of the common repository, from where every node's mesh-sync merges it like the
# commits of any node. Nothing of a head that fails is moved.
#
# A head passes when
#   * <node> is bc-<8 of a-z0-9> and no node of the hub goes by that name;
#   * since its common ancestor with the common branch it changed only the files written under its
#     own name (list: allowed, below), each a plain file, or added the card of a project the hub
#     does not have (projects/<slug>.md);
#   * the files that are appended to only grew (a full log moved aside into its month segment
#     counts, as it does for mesh-sync);
#   * it descends from what was accepted from this device before.
# A merge of the common branch inside the device's history is ordinary: the two ends are compared,
# not each commit. A shallow device (depth 1) is ordinary too: its parents are looked up in the
# common repository.
#
# The device learns the outcome from refs/heads/verdict/<node> of the inbox: a commit with one file,
# verdict.json {"node","head","ok","reason"}. A run with nothing new writes and prints nothing.
# Exit: 0, or 1 when this run refused something for the first time or could not move it.
set -u
export LC_ALL=C GIT_NO_REPLACE_OBJECTS=1
[ $# -eq 2 ] || { echo "usage: device-inbox.sh <inbox.git> <common.git>" >&2; exit 2; }
IN="$(git -C "$1" rev-parse --absolute-git-dir 2>/dev/null)" || { echo "device-inbox: $1 is not a git repository" >&2; exit 2; }
COMMON="$(git -C "$2" rev-parse --absolute-git-dir 2>/dev/null)" || { echo "device-inbox: $2 is not a git repository" >&2; exit 2; }
MAIN="$(git --git-dir="$COMMON" symbolic-ref -q HEAD || echo refs/heads/main)"
MAIN_AT="$(git --git-dir="$COMMON" rev-parse -q --verify "$MAIN^{commit}")" || { echo "device-inbox: $2 has no $MAIN" >&2; exit 2; }

# The checks run in a scratch repository that reads the objects of both and owns neither: a shallow
# inbox is no obstacle there, and nothing lands in the common repository before the head passed.
T="$(mktemp -d "${TMPDIR:-/tmp}/device-inbox.XXXXXX")" || exit 2
trap 'rm -rf "$T"' EXIT
git init -q --bare "$T/scratch" || exit 2
printf '%s\n' "$COMMON/objects" "$IN/objects" > "$T/scratch/objects/info/alternates"
# A common repository that is itself a slice of history: its boundary holds in the scratch one too.
[ ! -f "$COMMON/shallow" ] || cp "$COMMON/shallow" "$T/scratch/shallow"
s() { git --git-dir="$T/scratch" -c core.quotePath=false "$@"; }

# allowed <node> <path> -> "log" (appended to, and may be moved into a segment), "append", "state"
# (rewritten whole) or "card" (may only be added); nothing when the path is not one this node
# writes. The names are the ones hub/lib builds from the node's name. mesh/<node>.beat is left out
# on purpose: a device runs no mesh-sync, and a beat would make every peer report it broken each
# time the phone sleeps. presence/ is left out too: it is each node's local state, never synced;
# what travels is presence.<node>.json.
allowed() {
  seg='(-[0-9]{4}-[0-9]{2}(\.[0-9]+)?)?'
  if printf '%s\n' "$2" | grep -Eqx "journal\.$1$seg\.jsonl|tasks\.$1$seg\.events\.jsonl"; then echo log
  elif printf '%s\n' "$2" | grep -Eqx "(cards|usage|prices)\.$1\.jsonl|queues/[^./][^/.]*\.$1\.(queue\.md|acks)"; then echo append
  elif printf '%s\n' "$2" | grep -Eqx "(presence|sense)\.$1\.json|queues/read/[^./][^/.]*\.$1\.json"; then echo state
  elif printf '%s\n' "$2" | grep -Eqx 'projects/[^./"][^/"]*\.md'; then echo card
  fi
}

# grew <old blob> <new blob> -> the new one is the old one, whole lines of it, and maybe more
grew() {
  s cat-file blob "$1" > "$T/old" && s cat-file blob "$2" > "$T/new" || return 1
  n="$(wc -c < "$T/old" | tr -d ' ')"
  [ "$n" -eq 0 ] && return 0
  [ "$(wc -c < "$T/new" | tr -d ' ')" -ge "$n" ] && head -c "$n" "$T/new" | cmp -s - "$T/old" || return 1
  [ -z "$(tail -c 1 "$T/old")" ]
}

# moved_aside <node> <old blob> <path> <head> -> a month segment of the same log starts with the old bytes
moved_aside() {
  case "$3" in
    journal.*) pre="journal.$1-"; suf=".jsonl" ;;
    *) pre="tasks.$1-"; suf=".events.jsonl" ;;
  esac
  for a in $(s ls-tree --name-only "$4" | grep "^$pre.*$suf\$"); do
    [ "$(allowed "$1" "$a")" = log ] && grew "$2" "$(s rev-parse "$4:$a")" && return 0
  done
  return 1
}

# check <node> <head> -> nothing when it may be moved, else one line saying why not
check() {
  printf '%s\n' "$1" | grep -Eqx 'bc-[a-z0-9]{8}' || { echo "'$1' is not a device node name (bc- and 8 of a-z0-9)"; return; }
  [ "$(s cat-file -t "$2" 2>/dev/null)" = commit ] || { echo "the head is not a commit"; return; }
  if ! git --git-dir="$COMMON" rev-parse -q --verify "refs/device-nodes/$1" >/dev/null; then
    if git --git-dir="$COMMON" rev-parse -q --verify "refs/nodes/$1" >/dev/null ||
       git --git-dir="$COMMON" ls-tree -r --name-only "$MAIN_AT" |
         grep -Eq "(^|/)[^/]*\.$1(\.|-[0-9]{4}-[0-9]{2})|^mesh/$1\.beat\$"; then
      echo "the hub already has a node named $1"; return
    fi
  fi
  s rev-list --objects "$2" --not "$MAIN_AT" >/dev/null 2>&1 || { echo "part of the history is not in the common repository yet"; return; }
  base="$(s merge-base "$MAIN_AT" "$2" 2>/dev/null)" || { echo "no common ancestor with the hub"; return; }
  prev="$(git --git-dir="$COMMON" rev-parse -q --verify "refs/nodes/$1")"
  [ -z "$prev" ] || s merge-base --is-ancestor "$prev" "$2" || { echo "it does not descend from what was accepted before"; return; }
  s diff-tree -r --no-renames --raw --no-abbrev "$base" "$2" > "$T/diff" || { echo "the changes cannot be read"; return; }
  tab="$(printf '\t')"
  while IFS="$tab" read -r meta path; do
    set -- "$1" "$2" $meta        # node head :oldmode newmode oldsha newsha status
    kind="$(allowed "$1" "$path")"
    [ -n "$kind" ] || { echo "changes $path, which is not a file of $1"; return; }
    if [ "$7" = D ]; then
      [ "$kind" = log ] && moved_aside "$1" "$5" "$path" "$2" || { echo "removes $path"; return; }
      continue
    fi
    [ "$4" = 100644 ] || [ "$4" = 100755 ] || { echo "$path is not a plain file"; return; }
    if [ "$kind" = card ]; then
      [ "$7" = A ] || { echo "changes $path, a card the hub already has"; return; }
      # added by this device and accepted before: unchanged since. Else: new to the hub, in any case
      # of letters (two cards differing by case stop the sync of a Mac).
      if [ -n "$prev" ] && was="$(s rev-parse -q --verify "$prev:$path")"; then
        [ "$was" = "$6" ] || { echo "changes $path, a card the hub already has"; return; }
      elif s ls-tree --name-only "$MAIN_AT" projects/ | tr '[:upper:]' '[:lower:]' |
             grep -qxF -- "$(printf '%s' "$path" | tr '[:upper:]' '[:lower:]')"; then
        echo "adds $path, a card the hub already has"; return
      fi
      continue
    fi
    [ "$7" != A ] && [ "$kind" != state ] || continue
    grew "$5" "$6" || { [ "$kind" = log ] && moved_aside "$1" "$5" "$path" "$2"; } || { echo "rewrites lines of $path"; return; }
  done < "$T/diff"
}

json() { printf '%s' "$1" | tr -d '\000-\037' | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g'; }
# verdict <node> <head> <ok> <reason> -> publishes it in the inbox; 1 when it is already there
verdict() {
  body="$(printf '{"node":"%s","head":"%s","ok":%s,"reason":"%s"}' "$(json "$1")" "$2" "$3" "$(json "$4")")"
  [ "$(git --git-dir="$IN" cat-file blob "refs/heads/verdict/$1:verdict.json" 2>/dev/null)" != "$body" ] || return 1
  blob="$(printf '%s\n' "$body" | git --git-dir="$IN" hash-object -w --stdin)" &&
    tree="$(printf '100644 blob %s\tverdict.json\n' "$blob" | git --git-dir="$IN" mktree)" &&
    commit="$(git --git-dir="$IN" -c user.name=device-inbox -c user.email=device-inbox@hub commit-tree -m verdict "$tree")" &&
    git --git-dir="$IN" update-ref "refs/heads/verdict/$1" "$commit" ||
    echo "device-inbox: could not write the verdict for $1 into the inbox" >&2
}

RC=0
git --git-dir="$IN" for-each-ref --format='%(objectname) %(refname)' refs/heads/device/ > "$T/heads"
while read -r head ref; do
  node="${ref#refs/heads/device/}"
  if [ "$(git --git-dir="$COMMON" rev-parse -q --verify "refs/nodes/$node")" = "$head" ] &&
     git --git-dir="$COMMON" rev-parse -q --verify "refs/device-nodes/$node" >/dev/null; then
    verdict "$node" "$head" true "" || :
    continue
  fi
  why="$(check "$node" "$head" </dev/null)"
  if [ -n "$why" ]; then
    if verdict "$node" "$head" false "$why"; then echo "device-inbox: $node refused: $why"; RC=1; fi
    continue
  fi
  # the marker first: a run cut between the two must not take this device's own name for another's
  if out="$(git --git-dir="$COMMON" rev-parse -q --verify "refs/device-nodes/$node" 2>&1 ||
        s push -q "$COMMON" "$head:refs/device-nodes/$node" 2>&1)" &&
     out="$(s push -q "$COMMON" "$head:refs/nodes/$node" 2>&1)"; then
    verdict "$node" "$head" true "" || :
    echo "device-inbox: $node accepted $head"
  else
    echo "device-inbox: $node passed but could not be moved: $(printf '%s' "$out" | tail -1)" >&2
    RC=1
  fi
done < "$T/heads"
exit "$RC"
