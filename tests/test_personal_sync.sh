#!/bin/sh
# Personal files of a hub (personal-paths) between nodes: scripts/personal-sync.sh and what
# scripts/mesh-sync.sh does when they leave the common mesh. mac and oak keep them, elm does not.
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
. "$HERE/_tmp.sh"
SYNC="$HERE/../scripts/personal-sync.sh"
MESH="$HERE/../scripts/mesh-sync.sh"
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null HUBD_SYNC_RETRY_WAIT=0
PASS=0; FAIL=0
ok() { PASS=$((PASS+1)); }
bad() { FAIL=$((FAIL+1)); echo "FAIL $1" >&2; printf '%s\n' "${OUT:-}" | tail -8 | sed 's/^/    /' >&2; }
is() { if [ "$2" = "$3" ]; then ok; else bad "$1: '$2', not '$3'"; fi; }
gitc() { git -c user.name=t -c user.email=t@t "$@"; }
must() { "$@" || { echo "setup failed: $*" >&2; exit 1; }; }
mktmp ROOT

# run <node> <script> <expected code> <what>
run() {
  OUT="$(cd "$ROOT/$1" && HUBD_DIR="$ROOT/$1" HUBD_NODE="$1" sh "$2" 2>&1)"; rc=$?
  is "$4" "$rc" "$3"
}
card() { printf '# %s\n\n## Digest\n\n%s\n\n## Facts\n\n%s\n' "$1" "$2" "$3"; }
common() { must gitc -C "$ROOT/$1" add -A && must gitc -C "$ROOT/$1" commit -q -m "$2" && must git -C "$ROOT/$1" push -q origin main; }

# scene: three nodes whose common mesh holds the personal files, as a hub does before the transfer
# (the list itself comes with the transfer); mac and oak have a store of their own for them
scene() {
  rm -rf "${ROOT:?}/common.git" "${ROOT:?}/personal.git" "${ROOT:?}/mac" "${ROOT:?}/oak" "${ROOT:?}/elm"
  for r in common personal; do must git init -q --bare -b main "$ROOT/$r.git"; done
  for n in mac oak elm; do
    must git init -q -b main "$ROOT/$n"
    must git -C "$ROOT/$n" remote add origin "$ROOT/common.git"
    [ "$n" = elm ] || {
      must git --git-dir="$ROOT/$n/.personal.git" init -q -b main
      must git --git-dir="$ROOT/$n/.personal.git" remote add origin "$ROOT/personal.git"
    }
  done
  echo '/.personal.git' >> "$ROOT/mac/.git/info/exclude"
  mkdir -p "$ROOT/mac/projects" "$ROOT/mac/owner/notes"
  card public one two > "$ROOT/mac/projects/public.md"
  card secret one two > "$ROOT/mac/projects/secret.md"
  echo first > "$ROOT/mac/owner/notes/a note.txt"
  common mac init
  for n in oak elm; do must git -C "$ROOT/$n" pull -q origin main; done
}
LIST='owner/
projects/secret.md   # a card'
list_on() { for n in "$@"; do printf '%s\n' "$LIST" > "$ROOT/$n/personal-paths"; done; }
# both keepers hold the files in their own store; the list is not in the common mesh yet
stores() {
  list_on mac oak
  run mac "$SYNC" 0 "mac fills the store"
  must git --git-dir="$ROOT/oak/.personal.git" fetch -q origin
  must git --git-dir="$ROOT/oak/.personal.git" update-ref refs/heads/main "$(git --git-dir="$ROOT/personal.git" rev-parse main)"
  run oak "$SYNC" 0 "oak takes the store"
  rm "$ROOT/oak/personal-paths"
}
# mac takes the files out of the common mesh and brings the list, in one commit
transfer() {
  must git -C "$ROOT/mac" rm -q -r --cached owner projects/secret.md
  must gitc -C "$ROOT/mac" add personal-paths
  must gitc -C "$ROOT/mac" commit -q -m transfer
  must git -C "$ROOT/mac" push -q origin main
}
in_common() { git -C "$ROOT/$1" ls-tree -r --name-only HEAD -- owner projects/secret.md | wc -l | tr -d ' '; }

# 1. the transfer reaches a node that keeps the files, one with a newer edit, and one that does not
scene; stores; transfer
card secret one "edited on oak" > "$ROOT/oak/projects/secret.md"
run oak "$MESH" 0 "oak takes the transfer"
is "oak keeps its edit" "$(tail -1 "$ROOT/oak/projects/secret.md")" "edited on oak"
is "oak keeps the note" "$(cat "$ROOT/oak/owner/notes/a note.txt")" first
is "oak's common tree is without them" "$(in_common oak)" 0
run elm "$MESH" 0 "elm takes the transfer"
is "elm has none of them" "$(ls -d "$ROOT/elm/owner" "$ROOT/elm/projects/secret.md" 2>/dev/null)" ""
# and they never come back by the common mesh
echo second > "$ROOT/oak/owner/notes/b.txt"
card public one "from oak" > "$ROOT/oak/projects/public.md"
run oak "$MESH" 0 "oak goes on"
run mac "$MESH" 0 "mac goes on"
is "the common mesh works" "$(tail -1 "$ROOT/mac/projects/public.md")" "from oak"
is "the common mesh carries none" "$(git --git-dir="$ROOT/common.git" ls-tree -r --name-only main | grep -c -e owner -e secret)" 0
# they go by their own exchange
run oak "$SYNC" 0 "oak sends its edit"
run mac "$SYNC" 0 "mac takes it"
is "mac has the edit" "$(tail -1 "$ROOT/mac/projects/secret.md")" "edited on oak"
is "mac has the new note" "$(cat "$ROOT/mac/owner/notes/b.txt")" second

# 2. a version that the store of a keeper lacks, edited there by the common mesh, stays as well
scene; stores
card secret one "only here" > "$ROOT/oak/projects/secret.md"; echo '/.personal.git' >> "$ROOT/oak/.git/info/exclude"
common oak "an edit by the common mesh"
must gitc -C "$ROOT/mac" pull -q --no-rebase origin main; transfer
run oak "$MESH" 0 "oak takes the transfer of what its store lacks"
is "the file stays" "$(tail -1 "$ROOT/oak/projects/secret.md")" "only here"
run oak "$SYNC" 0 "its store takes it"
is "the store holds it" "$(git --git-dir="$ROOT/personal.git" show main:projects/secret.md | tail -1)" "only here"

# 3. the list came first, nobody has made the transfer: every node refuses and loses nothing
scene; stores
must gitc -C "$ROOT/mac" add personal-paths; must gitc -C "$ROOT/mac" commit -q -m list; must git -C "$ROOT/mac" push -q origin main
for n in mac oak elm; do
  run "$n" "$MESH" 4 "$n waits for the transfer"
  is "$n keeps the card" "$(tail -1 "$ROOT/$n/projects/secret.md")" two
done

# 4. personal-sync: two edits at once
scene; stores; list_on oak
card secret "digest of mac" two > "$ROOT/mac/projects/secret.md"
card secret one "fact of oak" > "$ROOT/oak/projects/secret.md"
run mac "$SYNC" 0 "mac sends one section"
run oak "$SYNC" 0 "oak merges the other"
is "both sections" "$(cat "$ROOT/oak/projects/secret.md")" "$(card secret "digest of mac" "fact of oak")"
run mac "$SYNC" 0 "mac takes both"
# one section on both sides: a card keeps both versions and says so, as in the common mesh
card secret "mac again" "fact of oak" > "$ROOT/mac/projects/secret.md"
card secret "oak again" "fact of oak" > "$ROOT/oak/projects/secret.md"
run mac "$SYNC" 0 "mac sends the section"
run oak "$SYNC" 0 "oak merges the same section"
is "both versions" "$(grep -c -e 'mac again' -e 'oak again' -e 'both versions are kept' "$ROOT/oak/projects/secret.md")" 3
# a plain file has no sections: exit 2 with the files as they were, and no try after it
run mac "$SYNC" 0 "mac takes the merge"
echo "by mac" > "$ROOT/mac/owner/notes/a note.txt"; echo "by oak" > "$ROOT/oak/owner/notes/a note.txt"
run mac "$SYNC" 0 "mac sends the note"
run oak "$SYNC" 2 "oak stops on the note"
is "one try" "$(printf '%s\n' "$OUT" | grep -c "again in")" 0
is "oak's note is as it was" "$(cat "$ROOT/oak/owner/notes/a note.txt")" "by oak"
is "no merge is left open" "$(ls "$ROOT/oak/.personal.git/MERGE_HEAD" 2>/dev/null)" ""

# 5. the remote is away: three tries, exit 5, the commit waits; back again, it goes
scene; stores; list_on oak
mv "$ROOT/personal.git" "$ROOT/away.git"
echo later > "$ROOT/mac/owner/notes/a note.txt"
run mac "$SYNC" 5 "no remote"
is "three tries" "$(printf '%s\n' "$OUT" | grep -c "again in")" 2
mv "$ROOT/away.git" "$ROOT/personal.git"
run mac "$SYNC" 0 "the remote is back"
run oak "$SYNC" 0 "oak takes the note"
is "the note arrived" "$(cat "$ROOT/oak/owner/notes/a note.txt")" later
run elm "$SYNC" 1 "elm keeps no personal files"

echo "RESULT: $PASS pass, $FAIL fail"
[ "$FAIL" -eq 0 ]
