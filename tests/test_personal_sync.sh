#!/bin/sh
# Three temp nodes: mac (keeps personal), peer (bare store + keeps personal),
# other (no personal). Covers the 5 checks in .orders/personal-paths.md.
set -eu

PASS=0; FAIL=0
ok() { PASS=$((PASS+1)); echo "PASS $1"; }
bad() { FAIL=$((FAIL+1)); echo "FAIL $1" >&2; }

ROOT="$(mktemp -d "${TMPDIR:-/tmp}/hubd-personal.XXXXXX")"
cleanup() { rm -rf "$ROOT"; }
trap cleanup EXIT INT TERM

REAL_GIT="$(command -v git)"
SYNC="$PWD/scripts/personal-sync.sh"
MESH="$PWD/scripts/mesh-sync.sh"
CLI="$PWD/hub/hub.mjs"

gitc() { "$REAL_GIT" -c user.name=test -c user.email=t@t "$@"; }

new_hub() {
  d="$1"; mkdir -p "$d"
  gitc -C "$d" init -q -b main
  gitc -C "$d" config user.name test
  gitc -C "$d" config user.email t@t
  mkdir -p "$d/projects" "$d/queues" "$d/mesh"
  printf '# hub\n' > "$d/projects/public.md"
  gitc -C "$d" add -A
  gitc -C "$d" commit -q -m init
}

# --- setup three nodes ---
MAC="$ROOT/mac"
FED="$ROOT/peer"
PLK="$ROOT/other"
BARE="$ROOT/peer-bare.git"
ORIGIN="$ROOT/origin.git"   # common mesh origin

gitc init --bare -q -b main "$BARE"
gitc init --bare -q -b main "$ORIGIN"

new_hub "$MAC"
new_hub "$FED"
new_hub "$PLK"

# common mesh origin wired (so mesh-sync has something to do; not required for personal checks but keeps realistic)
for n in "$MAC" "$FED" "$PLK"; do
  gitc -C "$n" remote add origin "$ORIGIN"
  gitc -C "$n" push -q -u origin main
done
# seed common file
printf '# public\n\n## Digest\n\nok\n' > "$MAC/projects/public.md"
gitc -C "$MAC" add -A && gitc -C "$MAC" commit -q -m pub && gitc -C "$MAC" push -q origin main
for n in "$FED" "$PLK"; do gitc -C "$n" pull -q --ff-only origin main; done

# personal setup: mac and peer keep personal, other node does not
printf 'owner/\nprojects/secret.md\n' > "$MAC/personal-paths"
cp "$MAC/personal-paths" "$FED/personal-paths"
cp "$MAC/personal-paths" "$PLK/personal-paths"
# personal-paths must travel by common mesh
for n in "$MAC" "$FED" "$PLK"; do gitc -C "$n" add personal-paths && gitc -C "$n" commit -q -m 'add personal-paths' && gitc -C "$n" pull -q --rebase origin main && gitc -C "$n" push -q origin main || true; done
# sync all to same base
for n in "$MAC" "$FED" "$PLK"; do gitc -C "$n" pull -q --rebase origin main 2>/dev/null || true; done

# mac gets .personal.git store; peer clones after mac seeds it.
gitc clone -q --bare "$BARE" /dev/null 2>/dev/null || true
gitc --git-dir="$MAC/.personal.git" init -q -b main
gitc --git-dir="$MAC/.personal.git" remote add origin "$BARE"

# seed personal content on mac
mkdir -p "$MAC/owner" "$MAC/projects"
printf 'secret-note\n' > "$MAC/owner/notes.txt"
printf '# secret\n\n## Digest\n\nmac-secret\n' > "$MAC/projects/secret.md"

echo "== check 1: mac -> peer and back =="
(cd "$MAC" && HUBD_DIR="$MAC" HUBD_NODE=mac sh "$SYNC" >/dev/null 2>&1) && ok "mac personal-sync push" || bad "mac personal-sync push"
gitc --git-dir="$FED/.personal.git" init -q -b main
gitc --git-dir="$FED/.personal.git" remote add origin "$BARE"
gitc --git-dir="$FED/.personal.git" fetch -q origin main
gitc --git-dir="$FED/.personal.git" update-ref HEAD FETCH_HEAD
(cd "$FED" && git --git-dir=.personal.git --work-tree=. read-tree --reset -u FETCH_HEAD)
(cd "$FED" && HUBD_DIR="$FED" HUBD_NODE=peer sh "$SYNC" >/dev/null 2>&1) && ok "peer personal-sync pull" || bad "peer personal-sync pull"
if [ "$(cat "$FED/owner/notes.txt" 2>/dev/null)" = "secret-note" ]; then ok "peer sees mac note"; else bad "peer sees mac note ($(cat "$FED/owner/notes.txt" 2>/dev/null || echo missing))"; fi
if grep -q mac-secret "$FED/projects/secret.md" 2>/dev/null; then ok "peer sees mac secret card"; else bad "peer sees mac secret card"; fi

# peer edits note back
printf 'peer-note\n' > "$FED/owner/notes.txt"
(cd "$FED" && HUBD_DIR="$FED" HUBD_NODE=peer sh "$SYNC" >/dev/null 2>&1) && ok "peer personal-sync push back" || bad "peer personal-sync push back"
(cd "$MAC" && HUBD_DIR="$MAC" HUBD_NODE=mac sh "$SYNC" >/dev/null 2>&1) && ok "mac personal-sync pull back" || bad "mac personal-sync pull back"
if [ "$(cat "$MAC/owner/notes.txt" 2>/dev/null)" = "peer-note" ]; then ok "mac sees peer note"; else bad "mac sees peer note"; fi

# concurrent edits to different files merge cleanly
printf 'mac-two\n' > "$MAC/owner/notes.txt"
printf '# secret-fed\n\n## Digest\n\npeer-secret\n' > "$FED/projects/secret.md"
(cd "$MAC" && HUBD_DIR="$MAC" HUBD_NODE=mac sh "$SYNC" >/dev/null 2>&1) || true
(cd "$FED" && HUBD_DIR="$FED" HUBD_NODE=peer sh "$SYNC" >/dev/null 2>&1) || true
(cd "$MAC" && HUBD_DIR="$MAC" HUBD_NODE=mac sh "$SYNC" >/dev/null 2>&1) || true
(cd "$FED" && HUBD_DIR="$FED" HUBD_NODE=peer sh "$SYNC" >/dev/null 2>&1) || true
if [ "$(cat "$MAC/owner/notes.txt" 2>/dev/null)" = "mac-two" ] && grep -q peer-secret "$MAC/projects/secret.md" 2>/dev/null; then ok "concurrent different-file edits converge"; else bad "concurrent different-file edits converge"; fi

echo "== check 2: other has no personal, common mesh works =="
# other node should not have personal files on disk
if [ ! -e "$PLK/owner/notes.txt" ] && [ ! -e "$PLK/projects/secret.md" ]; then ok "other has no personal files"; else bad "other has personal files"; fi
# common mesh still works on other
printf '# public\n\n## Digest\n\nother-ok\n' > "$PLK/projects/public.md"
gitc -C "$PLK" add projects/public.md && gitc -C "$PLK" commit -q -m other-pub && gitc -C "$PLK" push -q origin main
(cd "$MAC" && gitc pull -q --rebase origin main)
if grep -q other-ok "$MAC/projects/public.md"; then ok "common mesh works other->mac"; else bad "common mesh works"; fi

# hub commands refuse personal on other (no .personal.git)
set +e
OUT="$(cd "$PLK" && HUBD_DIR="$PLK" HUBD_TEAM_DIR="" HUBD_QUEUE_DIR="" node "$CLI" card show secret 2>&1)"; RC=$?
set -e
if [ "$RC" -ne 0 ] && echo "$OUT" | grep -q "personal, not kept on this node"; then ok "other refuses hub get/card show secret"; else bad "other refuses secret (rc=$RC out=$OUT)"; fi
set +e
OUT="$(cd "$PLK" && HUBD_DIR="$PLK" HUBD_TEAM_DIR="" HUBD_QUEUE_DIR="" node "$CLI" report -p secret --agent tester -m 'FACT: x' 2>&1)"; RC=$?
set -e
if [ "$RC" -ne 0 ] && echo "$OUT" | grep -q "personal, not kept on this node"; then ok "other refuses report secret"; else bad "other refuses report secret (rc=$RC)"; fi
set +e
OUT="$(cd "$PLK" && HUBD_DIR="$PLK" HUBD_TEAM_DIR="" HUBD_QUEUE_DIR="" node "$CLI" card secret -m 'new' --by tester 2>&1)"; RC=$?
set -e
if [ "$RC" -ne 0 ] && echo "$OUT" | grep -q "personal, not kept on this node"; then ok "other refuses card set secret"; else bad "other refuses card set secret (rc=$RC out=$OUT)"; fi

echo "== check 3: push failure retries, then exit 5 but local commit kept =="
# retry-then-succeed: break origin, fix it after first retry window (5s)
printf 'retry-note\n' > "$MAC/owner/notes.txt"
gitc --git-dir="$MAC/.personal.git" remote set-url origin "$ROOT/no-such-bare.git"
(
  sleep 7
  gitc --git-dir="$MAC/.personal.git" remote set-url origin "$BARE"
) &
FIXER=$!
set +e
OUT="$(cd "$MAC" && HUBD_DIR="$MAC" HUBD_NODE=mac sh "$SYNC" 2>&1)"; RC=$?
set -e
wait "$FIXER" 2>/dev/null || true
if [ "$RC" -eq 0 ]; then ok "push retry eventually succeeded"; else bad "push retry eventually succeeded (rc=$RC out=$(echo "$OUT" | tail -5))"; fi

# always fails: bad origin, keep local commit
gitc --git-dir="$MAC/.personal.git" remote set-url origin "$ROOT/no-such-bare.git"
printf 'fail-note\n' > "$MAC/owner/notes.txt"
set +e
OUT="$(cd "$MAC" && HUBD_DIR="$MAC" HUBD_NODE=mac sh "$SYNC" 2>&1)"; RC=$?
set -e
# restore origin for any later use
gitc --git-dir="$MAC/.personal.git" remote set-url origin "$BARE"
if [ "$RC" -eq 5 ]; then ok "always-fail push exits 5"; else bad "always-fail push exits 5 (rc=$RC out=$(echo "$OUT" | tail -5))"; fi
# local commit kept
if (cd "$MAC" && "$REAL_GIT" --git-dir=.personal.git log --oneline -1 | grep -q personal-sync); then ok "local commit kept after push failure"; else bad "local commit kept"; fi

echo "== check 4: real mesh-sync transfer (personal removed from common mesh) =="
# Fresh, isolated state: make all three share a common-mesh tracked secret2.
for n in "$MAC" "$FED" "$PLK"; do
  (cd "$n" && gitc pull -q --rebase origin main 2>/dev/null || true)
done
# ensure personal-paths includes secret2
for n in "$MAC" "$FED" "$PLK"; do
  printf 'owner/\nprojects/secret.md\nprojects/secret2.md\n' > "$n/personal-paths"
  gitc -C "$n" add personal-paths && gitc -C "$n" commit -q -m 'pp secret2' 2>/dev/null || true
done
(cd "$MAC" && gitc pull -q --rebase origin main 2>/dev/null || true; gitc push -q origin main 2>/dev/null || true) || true
(cd "$FED" && gitc pull -q --rebase origin main 2>/dev/null || true; gitc push -q origin main 2>/dev/null || true) || true
(cd "$PLK" && gitc pull -q --rebase origin main 2>/dev/null || true) || true
for n in "$MAC" "$FED" "$PLK"; do (cd "$n" && gitc pull -q --rebase origin main 2>/dev/null || true); done

# Put secret2 into common mesh on all nodes (today's state), and into personal stores on mac/fed.
for n in "$MAC" "$FED" "$PLK"; do
  mkdir -p "$n/projects"
  printf '# secret2\n\n## Digest\n\ncommon-secret2\n' > "$n/projects/secret2.md"
  gitc -C "$n" add projects/secret2.md
  gitc -C "$n" commit -q -m 'add secret2 common' 2>/dev/null || true
done
(cd "$MAC" && gitc pull -q --rebase origin main 2>/dev/null || true; gitc push -q origin main 2>/dev/null || true) || true
(cd "$FED" && gitc pull -q --rebase origin main 2>/dev/null || true; gitc push -q origin main 2>/dev/null || true) || true
(cd "$PLK" && gitc pull -q --rebase origin main 2>/dev/null || true) || true
for n in "$MAC" "$FED" "$PLK"; do (cd "$n" && gitc pull -q --rebase origin main 2>/dev/null || true); done

# mac/peer have secret2 in personal.git too
(cd "$MAC" && HUBD_DIR="$MAC" HUBD_NODE=mac HUBD_CLI="$CLI" sh "$SYNC" >/dev/null 2>&1)
(cd "$FED" && HUBD_DIR="$FED" HUBD_NODE=peer HUBD_CLI="$CLI" sh "$SYNC" >/dev/null 2>&1)

# Transfer on mac: remove from common mesh index, commit, push
(cd "$MAC" && gitc rm --cached -q -- projects/secret2.md && gitc commit -q -m 'transfer: remove secret2 from common mesh' && gitc push -q origin main)

# peer has .personal.git with same blob: real mesh-sync.sh must keep file on disk
FED_BEFORE="$(cat "$FED/projects/secret2.md")"
set +e
OUT="$(cd "$FED" && HUBD_DIR="$FED" HUBD_NODE=peer sh "$MESH" 2>&1)"; RC=$?
set -e
if [ "$RC" -eq 0 ]; then ok "peer real mesh-sync exits 0 on transfer"; else bad "peer real mesh-sync exits 0 on transfer (rc=$RC out=$(echo "$OUT" | tail -8))"; fi
if [ -f "$FED/projects/secret2.md" ] && [ "$(cat "$FED/projects/secret2.md")" = "$FED_BEFORE" ]; then ok "peer keeps personal file bytes after transfer"; else bad "peer keeps personal file bytes after transfer"; fi

# other has no .personal.git: real mesh-sync.sh removes it (that's right)
set +e
OUT="$(cd "$PLK" && HUBD_DIR="$PLK" HUBD_NODE=other sh "$MESH" 2>&1)"; RC=$?
set -e
if [ "$RC" -eq 0 ]; then ok "other real mesh-sync exits 0 on transfer"; else bad "other real mesh-sync exits 0 on transfer (rc=$RC out=$(echo "$OUT" | tail -8))"; fi
if [ ! -e "$PLK/projects/secret2.md" ]; then ok "other file removed after transfer"; else bad "other file removed after transfer"; fi
if (cd "$PLK" && gitc ls-tree -r HEAD -- projects/secret2.md | grep -q .); then bad "other index still has secret2"; else ok "other index has no secret2"; fi

echo "== check 4b: peer .personal.git lacks blob => exit 4, file kept =="
# Fresh scenario for secret3
for n in "$MAC" "$FED" "$PLK"; do (cd "$n" && gitc pull -q --rebase origin main 2>/dev/null || true); done
for n in "$MAC" "$FED" "$PLK"; do
  printf 'owner/\nprojects/secret.md\nprojects/secret2.md\nprojects/secret3.md\n' > "$n/personal-paths"
  gitc -C "$n" add personal-paths && gitc -C "$n" commit -q -m 'pp secret3' 2>/dev/null || true
done
(cd "$MAC" && gitc pull -q --rebase origin main 2>/dev/null || true; gitc push -q origin main 2>/dev/null || true) || true
(cd "$FED" && gitc pull -q --rebase origin main 2>/dev/null || true; gitc push -q origin main 2>/dev/null || true) || true
(cd "$PLK" && gitc pull -q --rebase origin main 2>/dev/null || true) || true
for n in "$MAC" "$FED" "$PLK"; do (cd "$n" && gitc pull -q --rebase origin main 2>/dev/null || true); done
for n in "$MAC" "$FED" "$PLK"; do
  mkdir -p "$n/projects"
  printf '# secret3\n\n## Digest\n\ncommon-secret3\n' > "$n/projects/secret3.md"
  gitc -C "$n" add projects/secret3.md
  gitc -C "$n" commit -q -m 'add secret3 common' 2>/dev/null || true
done
(cd "$MAC" && gitc pull -q --rebase origin main 2>/dev/null || true; gitc push -q origin main 2>/dev/null || true) || true
(cd "$FED" && gitc pull -q --rebase origin main 2>/dev/null || true; gitc push -q origin main 2>/dev/null || true) || true
(cd "$PLK" && gitc pull -q --rebase origin main 2>/dev/null || true) || true
for n in "$MAC" "$FED" "$PLK"; do (cd "$n" && gitc pull -q --rebase origin main 2>/dev/null || true); done
# mac has secret3 in personal store, peer does NOT
(cd "$MAC" && HUBD_DIR="$MAC" HUBD_NODE=mac HUBD_CLI="$CLI" sh "$SYNC" >/dev/null 2>&1)
# transfer on mac
(cd "$MAC" && gitc rm --cached -q -- projects/secret3.md && gitc commit -q -m 'transfer: remove secret3 from common mesh' && gitc push -q origin main)
FED3_BEFORE="$(cat "$FED/projects/secret3.md")"
set +e
OUT="$(cd "$FED" && HUBD_DIR="$FED" HUBD_NODE=peer sh "$MESH" 2>&1)"; RC=$?
set -e
if [ "$RC" -eq 4 ]; then ok "peer missing personal blob => exit 4"; else bad "peer missing personal blob => exit 4 (rc=$RC out=$(echo "$OUT" | tail -8))"; fi
if [ -f "$FED/projects/secret3.md" ] && [ "$(cat "$FED/projects/secret3.md")" = "$FED3_BEFORE" ]; then ok "peer keeps file when personal blob missing"; else bad "peer keeps file when personal blob missing"; fi

echo "== check 4c: peer edited file, not yet synced to personal => edit kept after mesh-sync =="
# fresh scenario for secret4
for n in "$MAC" "$FED" "$PLK"; do (cd "$n" && gitc pull -q --rebase origin main 2>/dev/null || true); done
for n in "$MAC" "$FED" "$PLK"; do
  printf 'owner/\nprojects/secret.md\nprojects/secret2.md\nprojects/secret3.md\nprojects/secret4.md\n' > "$n/personal-paths"
  gitc -C "$n" add personal-paths && gitc -C "$n" commit -q -m 'pp secret4' 2>/dev/null || true
done
(cd "$MAC" && gitc pull -q --rebase origin main 2>/dev/null || true; gitc push -q origin main 2>/dev/null || true) || true
(cd "$FED" && gitc pull -q --rebase origin main 2>/dev/null || true; gitc push -q origin main 2>/dev/null || true) || true
(cd "$PLK" && gitc pull -q --rebase origin main 2>/dev/null || true) || true
for n in "$MAC" "$FED" "$PLK"; do (cd "$n" && gitc pull -q --rebase origin main 2>/dev/null || true); done
for n in "$MAC" "$FED" "$PLK"; do
  mkdir -p "$n/projects"
  printf '# secret4\n\n## Digest\n\ncommon-secret4\n' > "$n/projects/secret4.md"
  gitc -C "$n" add projects/secret4.md
  gitc -C "$n" commit -q -m 'add secret4 common' 2>/dev/null || true
done
(cd "$MAC" && gitc pull -q --rebase origin main 2>/dev/null || true; gitc push -q origin main 2>/dev/null || true) || true
(cd "$FED" && gitc pull -q --rebase origin main 2>/dev/null || true; gitc push -q origin main 2>/dev/null || true) || true
(cd "$PLK" && gitc pull -q --rebase origin main 2>/dev/null || true) || true
for n in "$MAC" "$FED" "$PLK"; do (cd "$n" && gitc pull -q --rebase origin main 2>/dev/null || true); done
# both have secret4 in personal
(cd "$MAC" && HUBD_DIR="$MAC" HUBD_NODE=mac HUBD_CLI="$CLI" sh "$SYNC" >/dev/null 2>&1)
(cd "$FED" && HUBD_DIR="$FED" HUBD_NODE=peer HUBD_CLI="$CLI" sh "$SYNC" >/dev/null 2>&1)
# ensure peer personal blob matches common index for secret4
FED_IDX="$(cd "$FED" && git rev-parse :projects/secret4.md)"
FED_PER="$(cd "$FED" && git --git-dir=.personal.git rev-parse HEAD:projects/secret4.md 2>/dev/null || true)"
if [ "$FED_IDX" != "$FED_PER" ]; then
  # bring personal up to date for this file
  (cd "$FED" && HUBD_DIR="$FED" HUBD_NODE=peer HUBD_CLI="$CLI" sh "$SYNC" >/dev/null 2>&1)
fi
# peer edits locally but does NOT personal-sync
printf '# secret4\n\n## Digest\n\npeer-local-edit\n' > "$FED/projects/secret4.md"
# mac transfers secret4 out of common mesh
(cd "$MAC" && gitc rm --cached -q -- projects/secret4.md && gitc commit -q -m 'transfer: remove secret4' && gitc push -q origin main)
set +e
OUT="$(cd "$FED" && HUBD_DIR="$FED" HUBD_NODE=peer sh "$MESH" 2>&1)"; RC=$?
set -e
if [ "$RC" -eq 0 ]; then ok "peer edited-unsynced transfer exits 0"; else bad "peer edited-unsynced transfer exits 0 (rc=$RC out=$(echo "$OUT" | tail -8))"; fi
if grep -q peer-local-edit "$FED/projects/secret4.md" 2>/dev/null; then ok "peer local edit preserved after transfer"; else bad "peer local edit preserved after transfer ($(cat "$FED/projects/secret4.md" 2>/dev/null))"; fi

echo "== check 4d: nobody made transfer => exit 4 on each =="
# clean up any leftover conflict state from previous scenarios
for n in "$MAC" "$FED" "$PLK"; do
  (cd "$n" && gitc merge --abort >/dev/null 2>&1 || true)
  (cd "$n" && gitc reset -q --hard HEAD >/dev/null 2>&1 || true)
  (cd "$n" && gitc pull -q --rebase origin main 2>/dev/null || true)
done
for n in "$MAC" "$FED" "$PLK"; do
  printf 'owner/\nprojects/secret.md\nprojects/secret2.md\nprojects/secret3.md\nprojects/secret4.md\nprojects/secret5.md\n' > "$n/personal-paths"
  gitc -C "$n" add personal-paths && gitc -C "$n" commit -q -m 'pp secret5' 2>/dev/null || true
done
(cd "$MAC" && gitc pull -q --rebase origin main 2>/dev/null || true; gitc push -q origin main 2>/dev/null || true) || true
(cd "$FED" && gitc pull -q --rebase origin main 2>/dev/null || true; gitc push -q origin main 2>/dev/null || true) || true
(cd "$PLK" && gitc pull -q --rebase origin main 2>/dev/null || true) || true
for n in "$MAC" "$FED" "$PLK"; do (cd "$n" && gitc pull -q --rebase origin main 2>/dev/null || true); done
# secret5 tracked in common mesh on all, no transfer
for n in "$MAC" "$FED" "$PLK"; do
  mkdir -p "$n/projects"
  printf '# secret5\n\n## Digest\n\ncommon-secret5\n' > "$n/projects/secret5.md"
  gitc -C "$n" add projects/secret5.md
  gitc -C "$n" commit -q -m 'add secret5 common' 2>/dev/null || true
done
(cd "$MAC" && gitc pull -q --rebase origin main 2>/dev/null || true; gitc push -q origin main 2>/dev/null || true) || true
(cd "$FED" && gitc pull -q --rebase origin main 2>/dev/null || true; gitc push -q origin main 2>/dev/null || true) || true
(cd "$PLK" && gitc pull -q --rebase origin main 2>/dev/null || true) || true
for n in "$MAC" "$FED" "$PLK"; do (cd "$n" && gitc pull -q --rebase origin main 2>/dev/null || true); done
# create a remote change so mesh-sync does fetch+merge
printf 'bump\n' > "$MAC/projects/public.md"
gitc -C "$MAC" add projects/public.md && gitc -C "$MAC" commit -q -m 'bump public' && gitc -C "$MAC" push -q origin main
for name in peer other; do
  case "$name" in peer) D="$FED";; other) D="$PLK";; esac
  (cd "$D" && gitc merge --abort >/dev/null 2>&1 || true; gitc reset -q --hard HEAD >/dev/null 2>&1 || true)
  set +e
  OUT="$(cd "$D" && HUBD_DIR="$D" HUBD_NODE="$name" sh "$MESH" 2>&1)"; RC=$?
  set -e
  if [ "$RC" -eq 4 ]; then ok "$name refuses when transfer not made (exit 4)"; else bad "$name refuses when transfer not made (rc=$RC out=$(echo "$OUT" | tail -8))"; fi
done
printf 'bump2\n' > "$FED/projects/public.md"
gitc -C "$FED" add projects/public.md && gitc -C "$FED" commit -q -m 'bump public 2'
gitc -C "$FED" pull -q --rebase origin main >/dev/null 2>&1 || true
gitc -C "$FED" push -q origin main >/dev/null 2>&1 || true
(cd "$MAC" && gitc merge --abort >/dev/null 2>&1 || true; gitc reset -q --hard HEAD >/dev/null 2>&1 || true)
set +e
OUT="$(cd "$MAC" && HUBD_DIR="$MAC" HUBD_NODE=mac sh "$MESH" 2>&1)"; RC=$?
set -e
if [ "$RC" -eq 4 ]; then ok "mac refuses when transfer not made (exit 4)"; else bad "mac refuses when transfer not made (rc=$RC out=$(echo "$OUT" | tail -8))"; fi
(cd "$MAC" && gitc merge --abort >/dev/null 2>&1 || true; gitc reset -q --hard HEAD >/dev/null 2>&1 || true)
(cd "$FED" && gitc merge --abort >/dev/null 2>&1 || true; gitc reset -q --hard HEAD >/dev/null 2>&1 || true)
(cd "$PLK" && gitc merge --abort >/dev/null 2>&1 || true; gitc reset -q --hard HEAD >/dev/null 2>&1 || true)
(cd "$MAC" && gitc pull -q --rebase origin main >/dev/null 2>&1 || true; gitc push -q origin main >/dev/null 2>&1 || true)
(cd "$FED" && gitc pull -q --rebase origin main >/dev/null 2>&1 || true)
(cd "$PLK" && gitc pull -q --rebase origin main >/dev/null 2>&1 || true)

echo "== check 5: personal-sync conflict behavior =="
# ensure personal-paths includes sections.md and repos are in sync
for n in "$MAC" "$FED" "$PLK"; do
  printf 'owner/\nprojects/secret.md\nprojects/secret2.md\nprojects/secret3.md\nprojects/secret4.md\nprojects/secret5.md\nprojects/sections.md\n' > "$n/personal-paths"
done
mkdir -p "$MAC/projects" "$FED/projects"
cat > "$MAC/projects/sections.md" <<'MD'
# sections

## Digest

seed

## A

alpha

## B

beta
MD
cp "$MAC/projects/sections.md" "$FED/projects/sections.md"
(cd "$MAC" && HUBD_DIR="$MAC" HUBD_NODE=mac HUBD_CLI="$CLI" sh "$SYNC" >/tmp/pers-mac.log 2>&1) && ok "seed sections sync mac" || bad "seed sections sync mac (out=$(tail -5 /tmp/pers-mac.log))"
(cd "$FED" && HUBD_DIR="$FED" HUBD_NODE=peer HUBD_CLI="$CLI" sh "$SYNC" >/tmp/pers-peer.log 2>&1) && ok "seed sections sync peer" || bad "seed sections sync peer (out=$(tail -5 /tmp/pers-peer.log))"

awk 'BEGIN{done=0} /^alpha$/{print "alpha-mac"; done=1; next} {print}' "$MAC/projects/sections.md" > "$MAC/projects/sections.md.tmp" && mv "$MAC/projects/sections.md.tmp" "$MAC/projects/sections.md"
awk 'BEGIN{done=0} /^beta$/{print "beta-fed"; done=1; next} {print}' "$FED/projects/sections.md" > "$FED/projects/sections.md.tmp" && mv "$FED/projects/sections.md.tmp" "$FED/projects/sections.md"
(cd "$MAC" && HUBD_DIR="$MAC" HUBD_NODE=mac HUBD_CLI="$CLI" sh "$SYNC" >/tmp/pers-mac2.log 2>&1) && ok "mac syncs section A edit" || bad "mac syncs section A edit"
(cd "$FED" && HUBD_DIR="$FED" HUBD_NODE=peer HUBD_CLI="$CLI" sh "$SYNC" >/tmp/pers-peer2.log 2>&1) && ok "peer merges different section" || bad "peer merges different section (out=$(tail -5 /tmp/pers-peer2.log))"
(cd "$MAC" && HUBD_DIR="$MAC" HUBD_NODE=mac HUBD_CLI="$CLI" sh "$SYNC" >/tmp/pers-mac3.log 2>&1) && ok "mac pulls merged sections" || bad "mac pulls merged sections"
if grep -q alpha-mac "$FED/projects/sections.md" && grep -q beta-fed "$FED/projects/sections.md"; then ok "different sections merged"; else bad "different sections merged"; fi

# same section edited -> conflict exits 2 quickly, files unchanged by sync
awk 'BEGIN{done=0} /^alpha-mac$/{print "alpha-mac-2"; done=1; next} {print}' "$MAC/projects/sections.md" > "$MAC/projects/sections.md.tmp" && mv "$MAC/projects/sections.md.tmp" "$MAC/projects/sections.md"
awk 'BEGIN{done=0} /^alpha-mac$/{print "alpha-fed-2"; done=1; next} {print}' "$FED/projects/sections.md" > "$FED/projects/sections.md.tmp" && mv "$FED/projects/sections.md.tmp" "$FED/projects/sections.md"
cp "$MAC/projects/sections.md" "$ROOT/mac-before"
cp "$FED/projects/sections.md" "$ROOT/fed-before"
(cd "$MAC" && HUBD_DIR="$MAC" HUBD_NODE=mac HUBD_CLI="$CLI" sh "$SYNC" >/tmp/pers-mac4.log 2>&1) && ok "mac syncs conflicting base" || bad "mac syncs conflicting base"
T0=$(date +%s)
set +e
(cd "$FED" && HUBD_DIR="$FED" HUBD_NODE=peer HUBD_CLI="$CLI" sh "$SYNC" >/tmp/pers-peer4.log 2>&1); RC=$?
set -e
T1=$(date +%s)
ELAPSED=$((T1-T0))
if [ "$RC" -eq 2 ]; then ok "same-section conflict exits 2"; else bad "same-section conflict exits 2 (rc=$RC out=$(tail -5 /tmp/pers-peer4.log))"; fi
if [ "$ELAPSED" -lt 3 ]; then ok "conflict exits quickly (${ELAPSED}s)"; else bad "conflict exits quickly (${ELAPSED}s)"; fi
if cmp -s "$FED/projects/sections.md" "$ROOT/fed-before"; then ok "peer file unchanged after conflict"; else bad "peer file unchanged after conflict"; fi

echo "== check 6: hub without personal-paths behaves as before =="
CLEAN="$ROOT/clean"
new_hub "$CLEAN"
set +e
OUT="$(cd "$CLEAN" && HUBD_DIR="$CLEAN" HUBD_TEAM_DIR="" HUBD_QUEUE_DIR="" node "$CLI" status 2>&1)"; RC=$?
set -e
if [ "$RC" -eq 0 ]; then ok "hub without personal-paths: status ok"; else bad "hub without personal-paths: status failed (rc=$RC out=$OUT)"; fi

echo ""
echo "RESULT: $PASS pass, $FAIL fail"
[ "$FAIL" -eq 0 ]
