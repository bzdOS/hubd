#!/bin/sh
# Three temp nodes: mac (keeps personal, syncs to fedora by path), fedora (bare store + keeps personal),
# planck (no personal). Covers the 5 checks in .orders/personal-paths.md.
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
FED="$ROOT/fedora"
PLK="$ROOT/planck"
BARE="$ROOT/fedora-bare.git"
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

# personal setup: mac and fedora keep personal, planck does not
printf 'owner/\nprojects/secret.md\n' > "$MAC/personal-paths"
cp "$MAC/personal-paths" "$FED/personal-paths"
cp "$MAC/personal-paths" "$PLK/personal-paths"
# personal-paths must travel by common mesh
for n in "$MAC" "$FED" "$PLK"; do gitc -C "$n" add personal-paths && gitc -C "$n" commit -q -m 'add personal-paths' && gitc -C "$n" pull -q --rebase origin main && gitc -C "$n" push -q origin main || true; done
# sync all to same base
for n in "$MAC" "$FED" "$PLK"; do gitc -C "$n" pull -q --rebase origin main 2>/dev/null || true; done

# mac/fedora get .personal.git stores
gitc clone -q --bare "$BARE" /dev/null 2>/dev/null || true
gitc --git-dir="$MAC/.personal.git" init -q -b main
gitc --git-dir="$MAC/.personal.git" remote add origin "$BARE"
gitc --git-dir="$FED/.personal.git" init -q -b main
gitc --git-dir="$FED/.personal.git" remote add origin "$BARE"

# seed personal content on mac
mkdir -p "$MAC/owner" "$MAC/projects"
printf 'secret-note\n' > "$MAC/owner/notes.txt"
printf '# secret\n\n## Digest\n\nmac-secret\n' > "$MAC/projects/secret.md"

echo "== check 1: mac -> fedora and back =="
(cd "$MAC" && HUBD_DIR="$MAC" HUBD_NODE=mac sh "$SYNC" >/dev/null 2>&1) && ok "mac personal-sync push" || bad "mac personal-sync push"
(cd "$FED" && HUBD_DIR="$FED" HUBD_NODE=fedora sh "$SYNC" >/dev/null 2>&1) && ok "fedora personal-sync pull" || bad "fedora personal-sync pull"
if [ "$(cat "$FED/owner/notes.txt" 2>/dev/null)" = "secret-note" ]; then ok "fedora sees mac note"; else bad "fedora sees mac note ($(cat "$FED/owner/notes.txt" 2>/dev/null || echo missing))"; fi
if grep -q mac-secret "$FED/projects/secret.md" 2>/dev/null; then ok "fedora sees mac secret card"; else bad "fedora sees mac secret card"; fi

# fedora edits back
printf 'fedora-note\n' > "$FED/owner/notes.txt"
(cd "$FED" && HUBD_DIR="$FED" HUBD_NODE=fedora sh "$SYNC" >/dev/null 2>&1) && ok "fedora personal-sync push back" || bad "fedora personal-sync push back"
(cd "$MAC" && HUBD_DIR="$MAC" HUBD_NODE=mac sh "$SYNC" >/dev/null 2>&1) && ok "mac personal-sync pull back" || bad "mac personal-sync pull back"
if [ "$(cat "$MAC/owner/notes.txt" 2>/dev/null)" = "fedora-note" ]; then ok "mac sees fedora note"; else bad "mac sees fedora note"; fi

# concurrent edits to different files merge cleanly
printf 'mac-two\n' > "$MAC/owner/notes.txt"
printf '# secret-fed\n\n## Digest\n\nfed-secret\n' > "$FED/projects/secret.md"
(cd "$MAC" && HUBD_DIR="$MAC" HUBD_NODE=mac sh "$SYNC" >/dev/null 2>&1) || true
(cd "$FED" && HUBD_DIR="$FED" HUBD_NODE=fedora sh "$SYNC" >/dev/null 2>&1) || true
(cd "$MAC" && HUBD_DIR="$MAC" HUBD_NODE=mac sh "$SYNC" >/dev/null 2>&1) || true
(cd "$FED" && HUBD_DIR="$FED" HUBD_NODE=fedora sh "$SYNC" >/dev/null 2>&1) || true
if [ "$(cat "$MAC/owner/notes.txt" 2>/dev/null)" = "mac-two" ] && grep -q fed-secret "$MAC/projects/secret.md" 2>/dev/null; then ok "concurrent different-file edits converge"; else bad "concurrent different-file edits converge"; fi

echo "== check 2: planck has no personal, common mesh works =="
# planck should not have personal files on disk
if [ ! -e "$PLK/owner/notes.txt" ] && [ ! -e "$PLK/projects/secret.md" ]; then ok "planck has no personal files"; else bad "planck has personal files"; fi
# common mesh still works on planck
printf '# public\n\n## Digest\n\nplanck-ok\n' > "$PLK/projects/public.md"
gitc -C "$PLK" add projects/public.md && gitc -C "$PLK" commit -q -m planck-pub && gitc -C "$PLK" push -q origin main
(cd "$MAC" && gitc pull -q --rebase origin main)
if grep -q planck-ok "$MAC/projects/public.md"; then ok "common mesh works planck->mac"; else bad "common mesh works"; fi

# hub commands refuse personal on planck (no .personal.git)
CLI="$PWD/hub/hub.mjs"
set +e
OUT="$(cd "$PLK" && HUBD_DIR="$PLK" HUBD_TEAM_DIR="" HUBD_QUEUE_DIR="" node "$CLI" card show secret 2>&1)"; RC=$?
set -e
if [ "$RC" -ne 0 ] && echo "$OUT" | grep -q "personal, not kept on this node"; then ok "planck refuses hub get/card show secret"; else bad "planck refuses secret (rc=$RC out=$OUT)"; fi
set +e
OUT="$(cd "$PLK" && HUBD_DIR="$PLK" HUBD_TEAM_DIR="" HUBD_QUEUE_DIR="" node "$CLI" report -p secret --agent tester -m 'FACT: x' 2>&1)"; RC=$?
set -e
if [ "$RC" -ne 0 ] && echo "$OUT" | grep -q "personal, not kept on this node"; then ok "planck refuses report secret"; else bad "planck refuses report secret (rc=$RC)"; fi
set +e
OUT="$(cd "$PLK" && HUBD_DIR="$PLK" HUBD_TEAM_DIR="" HUBD_QUEUE_DIR="" node "$CLI" card secret -m 'new' --by tester 2>&1)"; RC=$?
set -e
if [ "$RC" -ne 0 ] && echo "$OUT" | grep -q "personal, not kept on this node"; then ok "planck refuses card set secret"; else bad "planck refuses card set secret (rc=$RC out=$OUT)"; fi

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

echo "== check 4: personal path removed from common mesh does not delete local file where .personal.git exists =="
# ensure mac/fedora personal files exist
[ -f "$MAC/projects/secret.md" ] || printf '# secret\n\n## Digest\n\nmac-secret\n' > "$MAC/projects/secret.md"
[ -f "$FED/projects/secret.md" ] || printf '# secret\n\n## Digest\n\nmac-secret\n' > "$FED/projects/secret.md"
# On planck (no personal), remove a personal file from common mesh index if somehow present is blocked by mesh-sync.
# The actual case: delete from common mesh on a node that doesn't keep personal shouldn't touch other nodes.
# Simulate: planck gets a common-mesh commit that removes personal-paths? No - order says "удаление личного пути из общего меша на планке не удаляет файл ни на маке, ни на федоре"
# So on planck, someone removes the personal path entry/file from common mesh; mac/fedora must keep file.
# Since personal files are excluded from common mesh index, they can't be in common mesh. The risk is personal-paths list change.
# Let's test: remove projects/secret.md from personal-paths on planck and commit via common mesh; mac/fedora still have files.
printf 'owner/\n' > "$PLK/personal-paths"
gitc -C "$PLK" add personal-paths && gitc -C "$PLK" commit -q -m 'shrink personal-paths' && gitc -C "$PLK" push -q origin main
(cd "$MAC" && gitc pull -q --rebase origin main)
(cd "$FED" && gitc pull -q --rebase origin main)
if [ -f "$MAC/projects/secret.md" ] && [ -f "$FED/projects/secret.md" ]; then ok "mac/fedora keep personal files after mesh change"; else bad "personal file deleted"; fi

echo "== check 5: hub without personal-paths behaves as before =="
CLEAN="$ROOT/clean"
new_hub "$CLEAN"
set +e
OUT="$(cd "$CLEAN" && HUBD_DIR="$CLEAN" HUBD_TEAM_DIR="" HUBD_QUEUE_DIR="" node "$CLI" status 2>&1)"; RC=$?
set -e
if [ "$RC" -eq 0 ]; then ok "hub without personal-paths: status ok"; else bad "hub without personal-paths: status failed (rc=$RC out=$OUT)"; fi

echo ""
echo "RESULT: $PASS pass, $FAIL fail"
[ "$FAIL" -eq 0 ]
