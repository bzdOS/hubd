#!/bin/sh
# device-gate.sh — how a device (an application that carries its own hub) uses the hub's common
# bare repository over ssh: it reads everything and writes one ref, after a check.
#
#   sh device-gate.sh add <common.git> <ssh url> <host key file> <authorized_keys> <out.json>
#   sh device-gate.sh revoke <authorized_keys> <node>
#   sh device-gate.sh serve <common.git> <node>      the forced command of the device's key
#
# add makes a node name and a key pair, puts the public half into authorized_keys with serve as its
# forced command and writes what the device needs to connect, {"url","host_key","node","key"}, to
# out.json (mode 600, must not exist). The private half is kept nowhere else. It prints the name.
#
# serve lets the key run git-upload-pack and git-receive-pack on that one repository. A push goes
# through scripts/device-hooks/pre-receive (check, below); the hooks and the configuration of the
# repository itself are not touched, so the pushes of the fleet's nodes are as before. What is
# accepted lands on refs/nodes/<node>, from where every node's mesh-sync merges it like the commits
# of any node.
#
# A push passes when
#   * it is one update, of refs/nodes/<node>, and descends from what was accepted before;
#   * every commit in it that is not the device's own is in the common branch already;
#   * since its common ancestor with the common branch it changed only the files written under its
#     own name (list: allowed, below), each a plain file, or added the card of a project the hub
#     does not have (projects/<slug>.md);
#   * the files that are appended to only grew (a full log moved aside into its month segment
#     counts, as it does for mesh-sync).
# A merge of the common branch inside the device's history is ordinary: the two ends are compared,
# not each commit. A refusal is one line on the device's side: "device: <reason>".
set -u
export LC_ALL=C GIT_NO_REPLACE_OBJECTS=1
HERE="$(cd "$(dirname "$0")" && pwd)"
s() { git -c core.quotePath=false "$@"; }
die() { echo "device-gate: $1" >&2; exit "${2:-1}"; }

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

# check <node> <old> <new> -> nothing when it may be accepted, else one line saying why not. Runs
# inside receive-pack: the new objects are visible there and in no other process.
check() {
  main="$(s rev-parse -q --verify HEAD^{commit})" || { echo "the hub has no common branch"; return; }
  [ "$(s cat-file -t "$3" 2>/dev/null)" = commit ] || { echo "the head is not a commit"; return; }
  base="$(s merge-base --all "$main" "$3" 2>/dev/null)" || { echo "no common ancestor with the hub"; return; }
  # A merge starts from every best common ancestor: two of them are merged first, and so they are here.
  case "$(printf '%s\n' "$base" | wc -l | tr -d ' ')" in
    1) ;;
    2) base="$(s merge-tree --write-tree $base 2>/dev/null)" || { echo "it branched off in two places; take what is new and send again"; return; } ;;
    *) echo "it branched off in several places; take what is new and send again"; return ;;
  esac
  prev="$(s rev-parse -q --verify "refs/nodes/$1")"
  [ -z "$prev" ] || s merge-base --is-ancestor "$prev" "$3" || { echo "it does not descend from what was accepted before"; return; }
  # Commits of other nodes come to a device through the common branch only: what is compared below is the
  # device's change as long as the rest of its history is the hub's already.
  [ "$(s rev-list --count "$3" --not "$main" $prev)" = "$(s rev-list --count "$3" --not "$main" $prev --exclude="refs/nodes/$1" --all)" ] ||
    { echo "it carries commits of another node the hub does not have yet"; return; }
  T="$(mktemp -d "${TMPDIR:-/tmp}/device-gate.XXXXXX")" || { echo "no room for the check"; return; }
  trap 'rm -rf "$T"' EXIT
  trap 'exit 1' HUP INT TERM
  s diff-tree -r --no-renames --raw --no-abbrev "$base" "$3" > "$T/diff" || { echo "the changes cannot be read"; return; }
  set -- "$1" "$3"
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
      elif s ls-tree --name-only "$main" projects/ | tr '[:upper:]' '[:lower:]' |
             grep -qxF -- "$(printf '%s' "$path" | tr '[:upper:]' '[:lower:]')"; then
        echo "adds $path, a card the hub already has"; return
      fi
      continue
    fi
    [ "$7" != A ] && [ "$kind" != state ] || continue
    grew "$5" "$6" || { [ "$kind" = log ] && moved_aside "$1" "$5" "$path" "$2"; } || { echo "rewrites lines of $path"; return; }
  done < "$T/diff"
}


# taken <common.git> <node> -> true when the hub already has a node of that name
taken() {
  s --git-dir="$1" rev-parse -q --verify "refs/nodes/$2" >/dev/null ||
    s --git-dir="$1" ls-tree -r --name-only HEAD | grep -Eq "(^|/)[^/]*\.$2(\.|-[0-9]{4}-[0-9]{2})|^mesh/$2\.beat\$"
}
valid() { printf '%s\n' "$1" | grep -Eqx 'bc-[a-z0-9]{8}'; }

case "${1:-}" in
  pre-receive)
    node="${HUBD_DEVICE:-}"
    valid "$node" || { echo "device: no device name" >&2; exit 1; }
    read -r old new ref || exit 0
    if read -r more; then why="one update at a time"
    elif [ "$ref" != "refs/nodes/$node" ]; then why="it may write refs/nodes/$node, not $ref"
    elif [ -z "$(printf '%s' "$new" | tr -d 0)" ]; then why="it may not delete $ref"
    else why="$(check "$node" "$old" "$new" </dev/null)"; fi
    [ -z "$why" ] || { echo "device: $why" >&2; exit 1; } ;;
  serve)
    [ $# -eq 3 ] && valid "$3" || die "usage: device-gate.sh serve <common.git> <node>" 2
    cmd="${SSH_ORIGINAL_COMMAND:-}"; arg="${cmd#* }"
    case "$arg" in "'"*"'") arg="${arg#?}"; arg="${arg%?}" ;; esac
    [ "$arg" = "$2" ] || die "this key may only read and write the hub"
    case "${cmd%% *}" in
      git-upload-pack) exec git-upload-pack --strict "$2" ;;
      git-receive-pack)
        HUBD_DEVICE="$3"; export HUBD_DEVICE
        exec git -c core.hooksPath="$HERE/device-hooks" -c receive.maxInputSize=64m \
          -c receive.fsckObjects=true -c receive.autogc=false receive-pack "$2" ;;
    esac
    die "this key may only read and write the hub" ;;
  add)
    [ $# -eq 6 ] || die "usage: device-gate.sh add <common.git> <ssh url> <host key file> <authorized_keys> <out.json>" 2
    common="$(git -C "$2" rev-parse --absolute-git-dir 2>/dev/null)" || die "$2 is not a git repository" 2
    [ ! -e "$6" ] || die "$6 exists"
    host="$(awk 'NR==1 {print $1" "$2}' "$4")"
    # the only host key algorithm the device's own ssh knows
    case "$host" in "ssh-ed25519 "?*) ;; *) die "$4 is not an ssh-ed25519 host key" ;; esac
    case "$common$HERE$3" in *[\"\\\ ]*) die "a path or the url holds a quote or a space" ;; esac
    while :; do
      node="bc-$(od -An -N16 -tx1 /dev/urandom | tr -dc a-z0-9 | cut -c1-8)"
      valid "$node" && ! taken "$common" "$node" && break
    done
    umask 077
    T="$(mktemp -d "${TMPDIR:-/tmp}/device-gate.XXXXXX")" || exit 1
    trap 'rm -rf "$T"' EXIT
    trap 'exit 1' HUP INT TERM
    ssh-keygen -q -t ed25519 -N '' -C "$node" -f "$T/k" || die "no key was made"
    { printf '{"url":"%s","host_key":"%s","node":"%s","key":"' "$3" "$host" "$node"
      awk '{printf "%s\\n", $0}' "$T/k"; printf '"}\n'; } > "$6" || die "could not write $6"
    printf 'restrict,command="sh %s/device-gate.sh serve %s %s" %s\n' "$HERE" "$common" "$node" "$(cat "$T/k.pub")" >> "$5" ||
      { rm -f "$6"; die "could not write $5"; }
    echo "$node" ;;
  revoke)
    [ $# -eq 3 ] && valid "$3" || die "usage: device-gate.sh revoke <authorized_keys> <node>" 2
    grep -q "device-gate.sh serve [^ ]* $3\"" "$2" || die "$2 has no key of $3"
    umask 077
    grep -v "device-gate.sh serve [^ ]* $3\"" "$2" > "$2.new.$$"; [ $? -le 1 ] || die "could not write $2"
    cat "$2.new.$$" > "$2" && rm -f "$2.new.$$"
    echo "$3 revoked" ;;
  *) sed -n '2,9p' "$0" >&2; exit 2 ;;
esac
