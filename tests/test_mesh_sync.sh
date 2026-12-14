#!/usr/bin/env bash
# What scripts/mesh-sync.sh says when a pull does not go through.
#
# The script had one message for every failure: "(real content conflict) — resolve by hand".
# It was wrong twice. Once for a missing git identity, and once for two tracked paths differing
# only by case, where git refuses BEFORE merging anything — no conflict exists, and resolving by
# hand cannot help. One node retried that failure every 60 seconds for 228 commits of the other
# nodes' history while its log confidently named the wrong cause.
#
# So the distinction is now behaviour, with its own exit code, and it is tested.
set -u
# A shell that points at a live hub (HUBD_TEAM_DIR, PROJECT_HUB_DIR, HUBD_AGENT ...) must not carry
# it into this suite: the CLI runs below inherit it and wrote into that hub.
for v in $(env | cut -d= -f1 | grep -E '^(HUBD_|PROJECT_HUB_DIR$)' | grep -v '^HUBD_TEST_'); do unset "$v"; done
cd "$(dirname "$0")/.." || exit 1
SCRIPT="$PWD/scripts/mesh-sync.sh"
pass=0; fail=0
ok() { if [ "$1" = 1 ]; then pass=$((pass+1)); echo "PASS $2"; else fail=$((fail+1)); echo "FAIL $2"; fi; }

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
export GIT_CONFIG_NOSYSTEM=1 HOME="$TMP/home"
mkdir -p "$HOME"

# A node whose git answers in Russian. Where this git has no Russian messages, the locale cases
# cannot fail here, and the run says so.
RU='LANG=ru_RU.UTF-8 LC_ALL=ru_RU.UTF-8'
[ "$(env $RU git -C "$HOME" rev-parse 2>&1)" != "$(LC_ALL=C git -C "$HOME" rev-parse 2>&1)" ] ||
  echo "NOTE: git here has no Russian messages; the locale cases pass without testing anything"

mkhub() {    # mkhub <dir> — a hub-shaped git repo with the union attributes the mesh uses
  mkdir -p "$1" && git -C "$1" init -q -b main
  printf 'journal.*.jsonl   merge=union\ntasks.*.events.jsonl merge=union\n' > "$1/.gitattributes"
  printf '{"ts":"2026-09-01 10:00","kind":"note","text":"seed"}\n' > "$1/journal.seed.jsonl"
  git -C "$1" add -A && git -C "$1" -c user.name=t -c user.email=t@t commit -q -m seed
}

# ── exit 0: an ordinary round trip ────────────────────────────────────────────
mkhub "$TMP/origin"
git clone -q "$TMP/origin" "$TMP/a" && git -C "$TMP/a" config receive.denyCurrentBranch ignore
git -C "$TMP/origin" config receive.denyCurrentBranch ignore
printf '{"ts":"2026-09-01 11:00","kind":"note","text":"from a"}\n' >> "$TMP/a/journal.a.jsonl"
HUBD_DIR="$TMP/a" sh "$SCRIPT" >"$TMP/out0" 2>&1; rc=$?
ok "$([ $rc -eq 0 ] && echo 1 || echo 0)" "ok: a clean sync exits 0 (got $rc)"
ok "$(grep -q 'mesh-sync: ok' "$TMP/out0" && echo 1 || echo 0)" "ok: and says so"
# the commit carries HUBD_NODE, normalised as the file names are, so history and files name one node
printf '{"ts":"2026-09-01 11:01","kind":"note","text":"named"}\n' >> "$TMP/a/journal.a.jsonl"
HUBD_NODE='Pine_Box 2.local' HUBD_DIR="$TMP/a" sh "$SCRIPT" >/dev/null 2>&1
cn="$(git -C "$TMP/a" log -1 --format=%cn)"
ok "$([ "$cn" = 'pine_box-2' ] && echo 1 || echo 0)" "node name: commits under HUBD_NODE, normalised like journal.<node>.jsonl (got $cn)"

# ── exit 2: a genuine content clash on a non-union file ───────────────────────
git clone -q "$TMP/origin" "$TMP/b"
# The merge is tried outside the tree first, and a union file written on both sides must still
# merge there: a node that reads it as a conflict would stop syncing for good.
mkdir -p "$TMP/b/queues"; printf '\n## 2026-09-01 12:00 · from b · id 1\nfirst\n' > "$TMP/b/queues/r.b.queue.md"
printf '{"ts":"2026-09-01 12:00","kind":"note","text":"b"}\n' >> "$TMP/b/journal.seed.jsonl"
git -C "$TMP/b" add -A && git -C "$TMP/b" -c user.name=t -c user.email=t@t commit -q -m q && git -C "$TMP/b" push -q origin main
printf '{"ts":"2026-09-01 12:00","kind":"note","text":"a"}\n' >> "$TMP/a/journal.seed.jsonl"
HUBD_DIR="$TMP/a" sh "$SCRIPT" >"$TMP/out1" 2>&1; rc=$?
ok "$([ $rc -eq 0 ] && [ "$(grep -c '"text":"[ab]"' "$TMP/a/journal.seed.jsonl")" = 2 ] && echo 1 || echo 0)" "union: a file both sides appended to merges cleanly (got $rc)"
git -C "$TMP/b" pull -q origin main
printf '\n## 2026-09-01 12:01 · from b · id 2\nsecond\n' >> "$TMP/b/queues/r.b.queue.md"
printf 'b writes here\n' > "$TMP/b/notes.md"
git -C "$TMP/b" add -A && git -C "$TMP/b" -c user.name=t -c user.email=t@t commit -q -m b
git -C "$TMP/b" push -q origin main
printf 'a writes something else\n' > "$TMP/a/notes.md"
# A merge that stood open in the hub put the other side's version of every file it touched there
# until the abort put it back; a queue reader took a block from it, and lost its place when the
# file came back shorter. The file a reader polls must not change at all.
fstat() { node -e 'const s = require("fs").statSync(process.argv[1]); console.log(s.ino, s.mtimeMs, s.ctimeMs)' "$1"; }
qa="$TMP/a/queues/r.b.queue.md"; qbefore="$(fstat "$qa") $(cksum < "$qa")"
HUBD_DIR="$TMP/a" sh "$SCRIPT" >"$TMP/out2" 2>&1; rc=$?
ok "$([ $rc -eq 2 ] && echo 1 || echo 0)" "conflict: a real content clash exits 2 (got $rc)"
ok "$(grep -q 'real content conflict' "$TMP/out2" && echo 1 || echo 0)" "conflict: and is named a content conflict"
ok "$(grep -q 'CONFLICT\|Merge conflict' "$TMP/out2" && echo 1 || echo 0)" "conflict: git's own output is shown, not swallowed"
ok "$([ "$(fstat "$qa") $(cksum < "$qa")" = "$qbefore" ] && echo 1 || echo 0)" \
  "conflict: a queue file the other side appended to is never touched - same inode, times and bytes"
git -C "$TMP/a" checkout -q -- . 2>/dev/null; git -C "$TMP/a" merge --abort 2>/dev/null

# ── exit 5: git refuses before merging, so nothing conflicted ─────────────────
# Built with plumbing, because the filesystem this matters on cannot create the pair: two paths
# differing only by case go into the INDEX, which is where the collision lives.
probe="$TMP/CaseProbe"; : > "$probe"
if [ -e "$TMP/caseprobe" ]; then
  # Stage one: the mesh holds only the LEGACY spelling, and this node checks it out normally.
  mkhub "$TMP/origin2"
  git -C "$TMP/origin2" config receive.denyCurrentBranch ignore
  mkdir -p "$TMP/origin2/queues"
  printf 'legacy spelling\n' > "$TMP/origin2/queues/r.Node.queue.md"
  git -C "$TMP/origin2" add -A && git -C "$TMP/origin2" -c user.name=t -c user.email=t@t commit -q -m legacy
  git clone -q "$TMP/origin2" "$TMP/c"

  # Stage two: hubd starts writing the node name lowercased, so a second path joins the first in
  # the mesh. On a case-sensitive node that is two files and nothing breaks.
  meshadd() {   # meshadd <path> <content> — put a path into origin2's tree without a worktree
    b=$(printf '%s\n' "$2" | git -C "$TMP/origin2" hash-object -w --stdin)
    git -C "$TMP/origin2" update-index --add --cacheinfo 100644,"$b","$1"
    t=$(git -C "$TMP/origin2" write-tree)
    c=$(git -C "$TMP/origin2" -c user.name=t -c user.email=t@t commit-tree "$t" -p HEAD -m "$1")
    git -C "$TMP/origin2" update-ref refs/heads/main "$c"
  }
  meshadd queues/r.node.queue.md 'current spelling'
  git -C "$TMP/c" -c user.name=t -c user.email=t@t pull --no-rebase --no-edit -q origin main

  # This node now holds ONE file for TWO index entries, and that is not a state it can leave.
  # git maps the file on disk to the lowercase entry, which matches; the other entry stays
  # modified with no file that can ever satisfy it. So `git add -A` stages nothing and the commit
  # is empty -- which is exactly why "resolve by hand" was impossible advice, not merely unclear.
  git -C "$TMP/c" add -A
  ok "$(git -C "$TMP/c" diff --cached --quiet && echo 1 || echo 0)" \
    "case: the colliding path cannot be staged away - add -A has nothing to offer it"
  ok "$(git -C "$TMP/c" status --porcelain | grep -q 'r.Node.queue.md' && echo 1 || echo 0)" \
    "case: and the hub stays permanently dirty on that path"

  # Stage three: the far node edits the LEGACY path, so the merge must write the one file this
  # node can never make clean. This is the failure that repeated for 228 commits.
  meshadd queues/r.Node.queue.md 'legacy spelling, updated'
  HUBD_DIR="$TMP/c" sh "$SCRIPT" >"$TMP/out5" 2>&1; rc=$?
  ok "$([ $rc -eq 5 ] && echo 1 || echo 0)" "case: a pull refused before merging exits 5, not 2 (got $rc)"
  ok "$(grep -q 'REFUSED' "$TMP/out5" && grep -q 'nothing conflicted' "$TMP/out5" && echo 1 || echo 0)" \
    "case: and does not tell a human to resolve a conflict that does not exist"
  ok "$(grep -q 'differing only by case' "$TMP/out5" && echo 1 || echo 0)" "case: it names the actual cause"
  ok "$(grep -q 'hub doctor' "$TMP/out5" && echo 1 || echo 0)" "case: and where to see which paths collide"
  # This failure is told apart by git's own words, and on a node whose git speaks Russian those
  # words are translated: the refusal fell through to "merge failed".
  env $RU HUBD_DIR="$TMP/c" sh "$SCRIPT" >"$TMP/out5r" 2>&1; rc=$?
  ok "$([ $rc -eq 5 ] && grep -q 'REFUSED' "$TMP/out5r" && echo 1 || echo 0)" "locale: under a Russian locale the refusal is still exit 5 (got $rc)"

  # doctor is the other half: it must name the pair even though this hub cannot check it out.
  coll=$(HUBD_DIR="$TMP/c" HUBD_TEAM_DIR="$TMP/c" node hub/cli.mjs doctor 2>&1 | grep -c 'r.Node.queue.md')
  ok "$([ "$coll" -ge 1 ] && echo 1 || echo 0)" "doctor: names a case-colliding path that only the REMOTE has"
else
  echo "SKIP case-collision cases (filesystem is case-sensitive; the collision cannot be reproduced here)"
fi

# ── exit 4: the append-only guard still fires before anything else ────────────
printf '{"ts":"2026-09-01 10:00","ev":"add","id":"n-1"}\n' > "$TMP/a/tasks.n.events.jsonl"
git -C "$TMP/a" add -A && git -C "$TMP/a" -c user.name=t -c user.email=t@t commit -q -m ev
: > "$TMP/a/tasks.n.events.jsonl"
HUBD_DIR="$TMP/a" sh "$SCRIPT" >"$TMP/out4" 2>&1; rc=$?
ok "$([ $rc -eq 4 ] && echo 1 || echo 0)" "append-only: a truncated event log still refuses with 4 (got $rc)"

git -C "$TMP/a" checkout -q -- . 2>/dev/null

# ── a DELETED log file is put back from HEAD, not stood on ─────────────────────
# A queue file removed on one node held it 2.5 hours on exit 4 until someone ran the checkout.
# (This hub has a conflict waiting at the merge, so the run ends there, not on the guard.)
seed_before="$(git -C "$TMP/a" rev-parse HEAD:journal.seed.jsonl)"
rm -f "$TMP/a/journal.seed.jsonl"
HUBD_DIR="$TMP/a" sh "$SCRIPT" >"$TMP/out6" 2>&1; rc=$?
ok "$([ $rc -ne 4 ] && [ "$(git -C "$TMP/a" hash-object "$TMP/a/journal.seed.jsonl")" = "$seed_before" ] && echo 1 || echo 0)" "deleted log: HEAD's copy is put back, no exit 4 (got $rc)"
ok "$(grep -q 'healed - journal.seed.jsonl was deleted here' "$TMP/out6" && echo 1 || echo 0)" "deleted log: it says so"
ok "$(cat "$TMP/a"/journal.*.jsonl | grep -q 'journal.seed.jsonl was deleted on' && cat "$TMP/a"/journal.*.jsonl | grep -q 'gc --apply' && echo 1 || echo 0)" "deleted log: the node's journal gets a line naming the proper way to retire a queue"
git -C "$TMP/a" checkout -q -- . 2>/dev/null

# ── the one accepted deletion: a move into an archive, bytes intact ───────────
# hub gc (and hub queue gc) retire a queue by moving it to queues/archive/. The guard used to
# refuse exactly the operation its own message recommended.
mkdir -p "$TMP/a/queues"
printf '\n## 2026-01-01 00:00 · from x\nold order\n' > "$TMP/a/queues/dead.n.queue.md"
git -C "$TMP/a" add -A && git -C "$TMP/a" -c user.name=t -c user.email=t@t commit -q -m q
mkdir -p "$TMP/a/queues/archive" && mv "$TMP/a/queues/dead.n.queue.md" "$TMP/a/queues/archive/"
HUBD_DIR="$TMP/a" sh "$SCRIPT" >"$TMP/out9" 2>&1; rc=$?
ok "$([ $rc -ne 4 ] && echo 1 || echo 0)" "archive: a queue moved to queues/archive/ with its bytes intact is accepted (got $rc)"
ok "$([ -z "$(git -C "$TMP/a" status --porcelain)" ] && git -C "$TMP/a" cat-file -e HEAD:queues/archive/dead.n.queue.md 2>/dev/null && echo 1 || echo 0)" "archive: and the move is committed as a move"
printf '\n## 2026-01-01 00:00 · from x\nanother\n' > "$TMP/a/queues/dead2.n.queue.md"
git -C "$TMP/a" add -A && git -C "$TMP/a" -c user.name=t -c user.email=t@t commit -q -m q2
mv "$TMP/a/queues/dead2.n.queue.md" "$TMP/a/queues/archive/" && printf 'edited\n' >> "$TMP/a/queues/archive/dead2.n.queue.md"
HUBD_DIR="$TMP/a" sh "$SCRIPT" >"$TMP/out10" 2>&1; rc=$?
ok "$([ $rc -ne 4 ] && grep -q 'healed - queues/dead2.n.queue.md was deleted' "$TMP/out10" && [ -f "$TMP/a/queues/dead2.n.queue.md" ] && echo 1 || echo 0)" "archive: a moved copy whose bytes changed is no move: the original is put back (got $rc)"
rm -f "$TMP/a/queues/archive/dead2.n.queue.md"; git -C "$TMP/a" checkout -q -- . 2>/dev/null

# ── hub gc on two nodes: A archives its own shard while B appends to its own ──
# A shard has one writer, the node in its name. gc once archived other nodes' shards too, and the
# owner node, appending meanwhile, was left with a modify/delete conflict and a stopped sync. So gc
# moves only this node's shards, and the two nodes' changes never touch one file.
CLI="node $PWD/hub/cli.mjs"
mkhub "$TMP/origin4"; git -C "$TMP/origin4" config receive.denyCurrentBranch ignore
mkdir -p "$TMP/origin4/queues"
printf '\n## 2026-01-01 00:00 · from x\nold order to w on na\n' > "$TMP/origin4/queues/w.na.queue.md"
printf '\n## 2026-01-01 00:00 · from x\nold order to w on nb\n' > "$TMP/origin4/queues/w.nb.queue.md"
git -C "$TMP/origin4" add -A && git -C "$TMP/origin4" -c user.name=t -c user.email=t@t commit -q -m queues
git clone -q "$TMP/origin4" "$TMP/na"; git clone -q "$TMP/origin4" "$TMP/nb"
HUBD_DIR="$TMP/na" HUBD_TEAM_DIR="$TMP/na" HUBD_NODE=na $CLI resource set live --type role --attr rank=worker --attr project=p --by t >/dev/null 2>&1
# nb is a live node: it publishes its presence snapshot, as every heartbeating node does
printf '{"node":"nb","written":"%s","agents":[]}\n' "$(date -u '+%Y-%m-%d %H:%M')" > "$TMP/nb/presence.nb.json"
HUBD_DIR="$TMP/na" sh "$SCRIPT" >/dev/null 2>&1; HUBD_DIR="$TMP/nb" sh "$SCRIPT" >/dev/null 2>&1; HUBD_DIR="$TMP/na" sh "$SCRIPT" >/dev/null 2>&1
HUBD_DIR="$TMP/na" HUBD_TEAM_DIR="$TMP/na" HUBD_NODE=na $CLI gc --apply --by t >"$TMP/out11" 2>&1
ok "$([ -f "$TMP/na/queues/archive/w.na.queue.md" ] && [ -f "$TMP/na/queues/w.nb.queue.md" ] && echo 1 || echo 0)" "gc two nodes: A archives its own shard and leaves B's where it is"
printf '\n## 2026-09-30 12:00 · from x\nnew order to w on nb\n' >> "$TMP/nb/queues/w.nb.queue.md"
HUBD_DIR="$TMP/nb" sh "$SCRIPT" >"$TMP/out12" 2>&1; rcb=$?
HUBD_DIR="$TMP/na" sh "$SCRIPT" >"$TMP/out13" 2>&1; rca=$?
HUBD_DIR="$TMP/nb" sh "$SCRIPT" >"$TMP/out14" 2>&1; rcb2=$?
ok "$([ $rcb -eq 0 ] && [ $rca -eq 0 ] && [ $rcb2 -eq 0 ] && echo 1 || echo 0)" "gc two nodes: both sync cleanly across the archive and the append (got B $rcb, A $rca, B $rcb2)"
ok "$(grep -q 'new order to w on nb' "$TMP/na/queues/w.nb.queue.md" && [ ! -e "$TMP/nb/queues/w.na.queue.md" ] && [ -f "$TMP/nb/queues/archive/w.na.queue.md" ] && echo 1 || echo 0)" "gc two nodes: A has B's append, B has A's archive"

# ── project cards: a conflict in any locale, and a merge by section ───────────
# A card is the file several nodes rewrite within the same minute. One node appends to the card's
# last section, the other adds a section after it: for git's text merge that is one clash.
card() { printf -- '---\nslug: p\n---\n# p\n\n- slug: p\n- set: 2026-09-01 10:00 by t\n\n## Digest\n\nwhat p is\n\n## Facts\n\n- one\n- two\n\n## Next step\n\n- ship it\n'; }
mkcards() {   # mkcards <origin> <node1> <node2> — one card in the mesh, two nodes holding it
  mkhub "$1"; git -C "$1" config receive.denyCurrentBranch ignore
  mkdir -p "$1/projects"; card > "$1/projects/p.md"
  git -C "$1" add -A && git -C "$1" -c user.name=t -c user.email=t@t commit -q -m card
  git clone -q "$1" "$2"; git clone -q "$1" "$3"
}
edit_sections() {   # edit_sections <node1> <node2> — two different sections, both at the end of the card
  printf -- '- later, from the first node\n' >> "$1/projects/p.md"
  printf -- '\n## Notes\n\n- from the second node\n' >> "$2/projects/p.md"
}
subst() { node -e 'const fs = require("fs"), [f, a, b] = process.argv.slice(1); fs.writeFileSync(f, fs.readFileSync(f, "utf8").replace(a, b))' "$@"; }
markers() { grep -cE '^(<<<<<<<|=======|>>>>>>>)' "$1"; }

# Without the driver, and with no union attribute for cards: a real conflict, named as one in
# Russian too. The measured node said "pull failed" here, and its mesh stood for 2.5 and 4.5 hours.
mkcards "$TMP/oc" "$TMP/c1" "$TMP/c2"
edit_sections "$TMP/c1" "$TMP/c2"
HUBD_DIR="$TMP/c1" sh "$SCRIPT" >/dev/null 2>&1
env $RU HUBD_DIR="$TMP/c2" sh "$SCRIPT" >"$TMP/out15" 2>&1; rc=$?
ok "$([ $rc -eq 2 ] && echo 1 || echo 0)" "locale: a card conflict under a Russian locale exits 2 (got $rc)"
ok "$(grep -q 'real content conflict' "$TMP/out15" && echo 1 || echo 0)" "locale: and is named a content conflict, not a failed pull"

# With the driver, installed on each node by hubd: the same two edits converge.
mkcards "$TMP/od" "$TMP/d1" "$TMP/d2"
for n in d1 d2; do HUBD_DIR="$TMP/$n" HUBD_TEAM_DIR="$TMP/$n" HUBD_NODE=$n $CLI card merge-driver >"$TMP/out-$n" 2>&1; done
ok "$(grep -qx 'projects/\*.md merge=hubd-card' "$TMP/d2/.git/info/attributes" && ! grep -q hubd-card "$TMP/d2/.gitattributes" && echo 1 || echo 0)" \
  "driver: hub card merge-driver installs it in the node's own .git, not in the shared attributes"
edit_sections "$TMP/d1" "$TMP/d2"
HUBD_DIR="$TMP/d1" sh "$SCRIPT" >/dev/null 2>&1; r1=$?
HUBD_DIR="$TMP/d2" sh "$SCRIPT" >"$TMP/out16" 2>&1; r2=$?
HUBD_DIR="$TMP/d1" sh "$SCRIPT" >/dev/null 2>&1; r3=$?
ok "$([ $r1 -eq 0 ] && [ $r2 -eq 0 ] && [ $r3 -eq 0 ] && echo 1 || echo 0)" "driver: two nodes editing different sections of one card both sync cleanly (got $r1 $r2 $r3)"
ok "$(cmp -s "$TMP/d1/projects/p.md" "$TMP/d2/projects/p.md" && grep -q 'later, from the first node' "$TMP/d1/projects/p.md" && grep -q 'from the second node' "$TMP/d1/projects/p.md" && ! grep -q '<!-- hubd:' "$TMP/d1/projects/p.md" && echo 1 || echo 0)" \
  "driver: and converge on one card holding both edits, nothing marked"
ok "$([ "$(git -C "$TMP/d1" rev-parse 'HEAD^{tree}')" = "$(git -C "$TMP/d2" rev-parse 'HEAD^{tree}')" ] && echo 1 || echo 0)" "driver: the two nodes hold the same tree"

# One section, changed on both nodes: both versions are kept and marked, and nothing stops.
subst "$TMP/d1/projects/p.md" '- ship it' '- ship it today'
subst "$TMP/d2/projects/p.md" '- ship it' '- wait for review'
HUBD_DIR="$TMP/d1" sh "$SCRIPT" >/dev/null 2>&1; r1=$?
HUBD_DIR="$TMP/d2" sh "$SCRIPT" >"$TMP/out17" 2>&1; r2=$?
ok "$([ $r1 -eq 0 ] && [ $r2 -eq 0 ] && grep -q 'ship it today' "$TMP/d2/projects/p.md" && grep -q 'wait for review' "$TMP/d2/projects/p.md" && echo 1 || echo 0)" \
  "driver: the same section changed on both nodes keeps both versions (got $r1 $r2)"
ok "$(grep -q '<!-- hubd: two nodes changed this section' "$TMP/d2/projects/p.md" && [ "$(markers "$TMP/d2/projects/p.md")" = 0 ] && echo 1 || echo 0)" \
  "driver: marked for a person to look at, with no conflict markers in the card"

# hubd moved and the driver's path went stale: the merge falls back to a union, and goes on.
for n in d1 d2; do git -C "$TMP/$n" config merge.hubd-card.driver "$(git -C "$TMP/$n" config merge.hubd-card.driver | sed 's#card-merge\.mjs#card-merge-moved.mjs#')"; done
HUBD_DIR="$TMP/d1" sh "$SCRIPT" >/dev/null 2>&1
subst "$TMP/d1/projects/p.md" '- one' '- one, from the first node'
subst "$TMP/d2/projects/p.md" '- one' '- one, from the second node'
HUBD_DIR="$TMP/d1" sh "$SCRIPT" >/dev/null 2>&1; r1=$?
HUBD_DIR="$TMP/d2" sh "$SCRIPT" >"$TMP/out18" 2>&1; r2=$?
ok "$([ $r1 -eq 0 ] && [ $r2 -eq 0 ] && grep -q 'one, from the first node' "$TMP/d2/projects/p.md" && grep -q 'one, from the second node' "$TMP/d2/projects/p.md" && [ "$(markers "$TMP/d2/projects/p.md")" = 0 ] && echo 1 || echo 0)" \
  "driver: a stale driver path falls back to a union merge; the mesh does not stop (got $r1 $r2)"

# ── a file one node rewrites whole: the newer version, in a merge and a rebase ──
# One node's snapshot, rewritten in two clones at once: history repaired so that its writes sit on
# both sides, or one node name in two clones. Every line with a time differs, and git stops.
snap() { printf '{\n "v": 1,\n "node": "fir",\n "ts": "%s",\n "sessions": [{"session": "s", "state": "%s"}]\n}\n' "$1" "$2"; }
mksnaps() {   # mksnaps <origin> <clone1> <clone2> — one snapshot in the mesh, two clones holding it
  mkhub "$1"; git -C "$1" config receive.denyCurrentBranch ignore
  snap 2026-10-05T14:00:00Z IDLE > "$1/snapshot.fir.json"
  git -C "$1" add -A && git -C "$1" -c user.name=t -c user.email=t@t commit -q -m snap
  git clone -q "$1" "$2"; git clone -q "$1" "$3"
}
put() { snap "$2" "$3" > "$1/snapshot.fir.json" && git -C "$1" -c user.name=t -c user.email=t@t commit -qam "snap $2"; }
newer() { grep -q '"ts": "2026-10-05T14:06:30Z"' "$1/snapshot.fir.json" && [ "$(markers "$1/snapshot.fir.json")" = 0 ]; }

mksnaps "$TMP/osn" "$TMP/sn1" "$TMP/sn2"
put "$TMP/sn1" 2026-10-05T14:05:00Z WORKING && git -C "$TMP/sn1" push -q origin main
put "$TMP/sn2" 2026-10-05T14:06:30Z DOWN
git -C "$TMP/sn2" -c user.name=t -c user.email=t@t pull -q --rebase origin main >/dev/null 2>&1; rc=$?
git -C "$TMP/sn2" rebase --abort >/dev/null 2>&1
ok "$([ $rc -ne 0 ] && echo 1 || echo 0)" "state: without the driver, two rewrites of one snapshot stop a pull --rebase (got $rc)"

mksnaps "$TMP/ost" "$TMP/st1" "$TMP/st2"
for n in st1 st2; do HUBD_DIR="$TMP/$n" HUBD_TEAM_DIR="$TMP/$n" HUBD_NODE=$n $CLI card merge-driver >/dev/null 2>&1; done
put "$TMP/st1" 2026-10-05T14:05:00Z WORKING && git -C "$TMP/st1" push -q origin main
put "$TMP/st2" 2026-10-05T14:06:30Z DOWN
git -C "$TMP/st2" -c user.name=t -c user.email=t@t pull -q --rebase origin main >"$TMP/out-st1" 2>&1; rc=$?
ok "$([ $rc -eq 0 ] && newer "$TMP/st2" && echo 1 || echo 0)" "state: with the driver, pull --rebase goes through and keeps the newer snapshot, the replayed one (got $rc)"
git -C "$TMP/st2" push -q origin main
put "$TMP/st1" 2026-10-05T14:06:00Z IDLE
git -C "$TMP/st1" -c user.name=t -c user.email=t@t pull -q --rebase origin main >"$TMP/out-st2" 2>&1; rc=$?
ok "$([ $rc -eq 0 ] && newer "$TMP/st1" && echo 1 || echo 0)" "state: and keeps upstream's when the replayed one is older (got $rc)"

put "$TMP/st1" 2026-10-05T14:07:00Z WORKING
put "$TMP/st2" 2026-10-05T14:08:00Z DOWN
HUBD_DIR="$TMP/st1" sh "$SCRIPT" >/dev/null 2>&1; r1=$?
HUBD_DIR="$TMP/st2" sh "$SCRIPT" >"$TMP/out-st3" 2>&1; r2=$?
HUBD_DIR="$TMP/st1" sh "$SCRIPT" >/dev/null 2>&1; r3=$?
ok "$([ $r1 -eq 0 ] && [ $r2 -eq 0 ] && [ $r3 -eq 0 ] && grep -q '14:08:00Z' "$TMP/st1/snapshot.fir.json" && cmp -s "$TMP/st1/snapshot.fir.json" "$TMP/st2/snapshot.fir.json" && echo 1 || echo 0)" \
  "state: mesh-sync merges the two rewrites and both clones hold the newer one (got $r1 $r2 $r3)"

# hubd moved and the driver's path went stale: the file keeps git's ours, and the mesh goes on.
for n in st1 st2; do git -C "$TMP/$n" config merge.hubd-state.driver "$(git -C "$TMP/$n" config merge.hubd-state.driver | sed 's#state-merge\.mjs#state-merge-moved.mjs#')"; done
put "$TMP/st1" 2026-10-05T14:10:00Z WORKING
put "$TMP/st2" 2026-10-05T14:09:00Z DOWN
HUBD_DIR="$TMP/st1" sh "$SCRIPT" >/dev/null 2>&1; r1=$?
HUBD_DIR="$TMP/st2" sh "$SCRIPT" >"$TMP/out-st4" 2>&1; r2=$?
ok "$([ $r1 -eq 0 ] && [ $r2 -eq 0 ] && grep -q '14:09:00Z' "$TMP/st2/snapshot.fir.json" && [ "$(markers "$TMP/st2/snapshot.fir.json")" = 0 ] && echo 1 || echo 0)" \
  "state: a stale driver path keeps ours, whole; the mesh does not stop (got $r1 $r2)"

# ── a shared hub stays group-writable after a pull ────────────────────────────
# The fleet case: this script runs as root, the roles run as another user in the group. Anything
# a pull creates is the puller's, and a role then reads everything and writes nothing.
mkhub "$TMP/origin3"; git -C "$TMP/origin3" config receive.denyCurrentBranch ignore
git clone -q "$TMP/origin3" "$TMP/s"; chmod 2775 "$TMP/s"
mkdir -p "$TMP/origin3/queues" && printf 'x\n' > "$TMP/origin3/queues/r.n.queue.md"
git -C "$TMP/origin3" add -A && git -C "$TMP/origin3" -c user.name=t -c user.email=t@t commit -q -m q
HUBD_DIR="$TMP/s" sh "$SCRIPT" >"$TMP/out7" 2>&1
gw() {   # gw <path> -> 1 when the group-write bit is set
  case "$(ls -ld "$1" | cut -c1-10)" in
    ?????w*) echo 1 ;;
    *) echo 0 ;;
  esac
}
perm=$(ls -ld "$TMP/s/queues" | cut -c1-10)
ok "$(gw "$TMP/s/queues")" "shared hub: a directory the pull created is group-writable ($perm)"
ok "$(gw "$TMP/s/queues/r.n.queue.md")" "shared hub: so is the file in it"
# A sync that stops still wrote: the commit and the fetch put objects into .git.
git clone -q "$TMP/origin3" "$TMP/s2"; chmod 2775 "$TMP/s2"
printf 'mesh side\n' > "$TMP/origin3/notes.md"
git -C "$TMP/origin3" add -A && git -C "$TMP/origin3" -c user.name=t -c user.email=t@t commit -q -m notes
printf 'node side\n' > "$TMP/s2/notes.md"
(umask 022; HUBD_DIR="$TMP/s2" sh "$SCRIPT" >"$TMP/out19" 2>&1); rc=$?
nw=$(find "$TMP/s2/.git" -type d ! -perm -g+w | wc -l | tr -d ' ')
ok "$([ $rc -eq 2 ] && [ "$nw" = 0 ] && echo 1 || echo 0)" "shared hub: a sync that stops on a conflict still leaves .git group-writable (got $rc, $nw dirs without g+w)"
# A shared hub whose dir lost group write (2755, setgid kept) is repaired, dir included.
git clone -q "$TMP/origin3" "$TMP/s3"; chmod 2755 "$TMP/s3"
printf 'z\n' > "$TMP/s3/local.md"; chmod 644 "$TMP/s3/local.md"
printf 'w\n' > "$TMP/origin3/queues/r3.n.queue.md"
git -C "$TMP/origin3" add -A && git -C "$TMP/origin3" -c user.name=t -c user.email=t@t commit -q -m q3
HUBD_DIR="$TMP/s3" sh "$SCRIPT" >"$TMP/out8b" 2>&1
ok "$([ "$(gw "$TMP/s3")" = 1 ] && [ "$(gw "$TMP/s3/local.md")" = 1 ] && echo 1 || echo 0)" \
  "shared hub that lost g+w on its dir (setgid kept): the sync restores group write ($(ls -ld "$TMP/s3" | cut -c1-10))"
# A private hub is left exactly as it was.
git clone -q "$TMP/origin3" "$TMP/p"; chmod 700 "$TMP/p"
printf 'y\n' > "$TMP/origin3/queues/r2.n.queue.md"
git -C "$TMP/origin3" add -A && git -C "$TMP/origin3" -c user.name=t -c user.email=t@t commit -q -m q2
HUBD_DIR="$TMP/p" sh "$SCRIPT" >"$TMP/out8" 2>&1
ok "$([ "$(gw "$TMP/p")" = 0 ] && echo 1 || echo 0)" "private hub: modes are not touched"

# ── packing: one gc a run, in the foreground ──────────────────────────────────
# git's own gc forks into the background. On macOS the forked process crashed and left
# .git/gc.log.lock, and every background gc after it stopped on that lock without a word: one hub
# went seven weeks unpacked. Two packs and gc.autoPackLimit=1 make a gc due here; the stale lock is
# the one that hub had. The origin packs on its own after a push (receive.autogc); that is the
# peer's housekeeping, not this node's, so it is off here and the trace counts only the node.
mkhub "$TMP/origin5"; git -C "$TMP/origin5" config receive.denyCurrentBranch ignore
git -C "$TMP/origin5" config receive.autogc false
git clone -q "$TMP/origin5" "$TMP/h" && git -C "$TMP/h" repack -q
printf 'more\n' > "$TMP/h/notes.md"
git -C "$TMP/h" add -A && git -C "$TMP/h" -c user.name=t -c user.email=t@t commit -q -m more
git -C "$TMP/h" repack -q && git -C "$TMP/h" config gc.autoPackLimit 1
: > "$TMP/h/.git/gc.log.lock"
printf '{"ts":"2026-09-01 13:00","kind":"note","text":"h"}\n' >> "$TMP/h/journal.h.jsonl"
GIT_TRACE="$TMP/trace" HUBD_DIR="$TMP/h" sh "$SCRIPT" >"$TMP/out9" 2>&1; rc=$?
packs=$(ls "$TMP/h/.git/objects/pack" | grep -c '\.pack$')
ok "$([ $rc -eq 0 ] && [ "$packs" = 1 ] && echo 1 || echo 0)" "gc: a gc that is due packs, past a stale gc.log.lock (got $rc, $packs packs)"
gcs=$(grep -c 'built-in: git gc ' "$TMP/trace"); mnt=$(grep -c 'maintenance run' "$TMP/trace")
ok "$([ "$gcs" = 1 ] && [ "$mnt" = 0 ] && echo 1 || echo 0)" \
  "gc: one gc a run, none started by the commit, fetch or merge (got $gcs gc, $mnt maintenance)"
# A failed push still packs: a peer down for days must not leave the node unpacked for days.
git -C "$TMP/h" config remote.origin.pushurl "$TMP/nowhere"
printf '{"ts":"2026-09-01 13:01","kind":"note","text":"h2"}\n' >> "$TMP/h/journal.h.jsonl"
: > "$TMP/trace"
GIT_TRACE="$TMP/trace" HUBD_DIR="$TMP/h" sh "$SCRIPT" >"$TMP/out10" 2>&1; rc=$?
gcs=$(grep -c 'built-in: git gc ' "$TMP/trace")
ok "$([ $rc -eq 3 ] && [ "$gcs" = 1 ] && grep -q 'push failed' "$TMP/out10" && echo 1 || echo 0)" \
  "gc: a failed push still packs, and still exits 3 and says so (got $rc, $gcs gc)"
ok "$(grep -q 'fetching again' "$TMP/out10" && echo 0 || echo 1)" "push: a peer it cannot reach is not tried again in the same run"

# ── a push that lost a race to another node's push: fetched again, in the same run ──
# Every node pushes to one mirror about once a minute. A push that landed between this node's fetch
# and its push failed the run, one run in six on a measured node, and the next run a minute later
# went through. git tells the race two ways: the branch moved before our push looked ("fetch
# first"), or while the mirror was taking it in (it cannot lock the branch). A hook in the node
# pushes another node's commit at exactly that moment: post-merge after the fetch, pre-push after
# the look. RACES says how many runs of the hook race; the rest let the push through.
mkhub "$TMP/origin6"; git -C "$TMP/origin6" config receive.denyCurrentBranch ignore
git clone -q "$TMP/origin6" "$TMP/other"
cat > "$TMP/race.sh" <<EOF
#!/bin/sh
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_PREFIX
n=\$(cat "$TMP/races" 2>/dev/null || echo 0)
[ "\$n" -lt "\${RACES:-1}" ] || exit 0
echo \$((n + 1)) > "$TMP/races"
printf '{"ts":"2026-09-01 14:00","kind":"note","text":"other %s"}\n' "\$n" >> "$TMP/other/journal.other.jsonl"
git -C "$TMP/other" add -A && git -C "$TMP/other" -c user.name=o -c user.email=o@o commit -q -m "other \$n" &&
  git -C "$TMP/other" -c user.name=o -c user.email=o@o pull -q --no-rebase --no-edit origin main && git -C "$TMP/other" push -q origin main
EOF
chmod +x "$TMP/race.sh"
racer() {   # racer <node> <hook> — a clone of the mirror whose <hook> pushes another node's commit
  git clone -q "$TMP/origin6" "$TMP/$1" && cp "$TMP/race.sh" "$TMP/$1/.git/hooks/$2"
  printf '{"ts":"2026-09-01 14:01","kind":"note","text":"from %s"}\n' "$1" >> "$TMP/$1/journal.$1.jsonl"
  rm -f "$TMP/races"
  # post-merge runs only after a merge: the mirror moves once before the run, so there is one
  printf '{"ts":"2026-09-01 14:02","kind":"note","text":"before %s"}\n' "$1" >> "$TMP/other/journal.before.jsonl"
  git -C "$TMP/other" add -A && git -C "$TMP/other" -c user.name=o -c user.email=o@o commit -q -m "before $1" &&
    git -C "$TMP/other" -c user.name=o -c user.email=o@o pull -q --no-rebase --no-edit origin main && git -C "$TMP/other" push -q origin main
}
landed() {   # landed <node> -> 1 when the mirror is the node's HEAD and holds its line and the other node's
  git -C "$TMP/origin6" show main:"journal.$1.jsonl" 2>/dev/null | grep -q "from $1" &&
    git -C "$TMP/origin6" merge-base --is-ancestor "$(git -C "$TMP/other" rev-parse HEAD)" main &&
    [ "$(git -C "$TMP/$1" rev-parse HEAD)" = "$(git -C "$TMP/origin6" rev-parse main)" ] && echo 1 || echo 0
}
for hook in pre-push post-merge; do
  case $hook in pre-push) why='cannot lock ref|failed to update ref'; what='the mirror could not lock the branch';;
    *) why='fetch first'; what='the branch moved after the fetch';; esac
  # One push a run, as before: the hook does make the race it is meant to, in git's words.
  racer "o$hook" $hook
  HUBD_SYNC_PUSH_TRIES=1 HUBD_NODE="o$hook" HUBD_DIR="$TMP/o$hook" sh "$SCRIPT" >"$TMP/out-o$hook" 2>&1; rc=$?
  ok "$([ $rc -eq 0 ] && grep -qE "$why" "$TMP/out-o$hook" && ! grep -q 'fetching again' "$TMP/out-o$hook" &&
        grep -q "went out on refs/nodes/o$hook" "$TMP/out-o$hook" &&
        git -C "$TMP/origin6" show "refs/nodes/o$hook:journal.o$hook.jsonl" 2>/dev/null | grep -q "from o$hook" && echo 1 || echo 0)" \
    "push race ($hook): HUBD_SYNC_PUSH_TRIES=1 - git says '$why', and the commit went out on the node's own ref (got $rc)"
  racer "n$hook" $hook
  HUBD_DIR="$TMP/n$hook" sh "$SCRIPT" >"$TMP/out-n$hook" 2>&1; rc=$?
  ok "$([ $rc -eq 0 ] && [ "$(landed "n$hook")" = 1 ] && grep -q 'another node pushed first' "$TMP/out-n$hook" && echo 1 || echo 0)" \
    "push race ($hook): $what - fetched, merged and pushed again in the same run (got $rc)"
  ok "$(grep -qE "$why|rejected" "$TMP/out-n$hook" && echo 0 || echo 1)" "push race ($hook): and git's refusal is not left in the log of a run that went through"
done
# A race lost every time: three tries in all, then the failed push it always was, git's words kept.
racer ra pre-push
RACES=99 HUBD_NODE=ra HUBD_DIR="$TMP/ra" sh "$SCRIPT" >"$TMP/out13" 2>&1; rc=$?
tries=$(grep -c 'fetching again' "$TMP/out13")
ok "$([ $rc -eq 0 ] && [ "$tries" = 2 ] && grep -q 'pushed first on every try (3)' "$TMP/out13" && grep -q 'rejected' "$TMP/out13" &&
      git -C "$TMP/origin6" show refs/nodes/ra:journal.ra.jsonl 2>/dev/null | grep -q 'from ra' && echo 1 || echo 0)" \
  "push race: lost every time, it stops after 3 tries, keeps git's reason, and its commit is on refs/nodes/ra (got $rc, $tries retries)"
# The next node to sync carries it into the branch.
git clone -q "$TMP/origin6" "$TMP/carrier"
HUBD_NODE=carrier HUBD_DIR="$TMP/carrier" sh "$SCRIPT" >"$TMP/out13c" 2>&1; rc=$?
ok "$([ $rc -eq 0 ] && git -C "$TMP/origin6" show main:journal.ra.jsonl 2>/dev/null | grep -q 'from ra' &&
      git -C "$TMP/origin6" log -1 --format=%s main | grep -q 'carries ra' && echo 1 || echo 0)" \
  "push race: the next node to sync merges what the loser left on its ref and pushes it into the branch (got $rc)"

# ── a slow node among fast ones ───────────────────────────────────────────────
# Two fast nodes push every 2 s; every connection the third makes to the mirror waits 3 s first, so
# the mirror always moves between its fetch and its push and it loses every race: before refs/nodes
# it sent nothing at all. Ten of its runs: every one of its lines in the branch.
mkhub "$TMP/origin9"; git -C "$TMP/origin9" config receive.denyCurrentBranch ignore
for n in fa fb slow; do git clone -q "$TMP/origin9" "$TMP/$n"; done
printf '#!/bin/sh\nsleep 3\nfor a; do last=$a; done\nexec sh -c "$last"\n' > "$TMP/slowssh"; chmod +x "$TMP/slowssh"
git -C "$TMP/slow" remote set-url origin "ssh://slowhost$TMP/origin9"
git -C "$TMP/slow" config core.sshCommand "$TMP/slowssh"
# A fast node's push, as git does it: a full run of the script here takes longer than a real one on
# a fast link, and would leave the mirror still for longer than the slow node's window.
fast() { i=0; while [ ! -e "$TMP/stop9" ]; do i=$((i + 1))
    printf '{"ts":"2026-12-06 10:00","kind":"note","text":"%s %s"}\n' "$1" "$i" >> "$TMP/$1/journal.$1.jsonl"
    git -C "$TMP/$1" add -A && git -C "$TMP/$1" -c user.name=$1 -c user.email=$1@t commit -q -m "$1 $i" >/dev/null 2>&1
    git -C "$TMP/$1" -c user.name=$1 -c user.email=$1@t pull -q --no-rebase --no-edit origin main >/dev/null 2>&1
    git -C "$TMP/$1" push -q origin main >/dev/null 2>&1; sleep 2; done; }
rm -f "$TMP/stop9"; fast fa & FA=$!; fast fb & FB=$!
for i in 1 2 3 4 5 6 7 8 9 10; do
  printf '{"ts":"2026-12-06 10:00","kind":"note","text":"slow %s"}\n' "$i" >> "$TMP/slow/journal.slow.jsonl"
  HUBD_SYNC_PUSH_TRIES=1 HUBD_NODE=slow HUBD_DIR="$TMP/slow" sh "$SCRIPT" >>"$TMP/out9" 2>&1
done
: > "$TMP/stop9"; wait $FA $FB
HUBD_NODE=fa HUBD_DIR="$TMP/fa" sh "$SCRIPT" >/dev/null 2>&1   # one last run of a fast node, as the timer would
got=$(git -C "$TMP/origin9" show main:journal.slow.jsonl 2>/dev/null | grep -c '"slow [0-9]*"')
lost=$(grep -c 'pushed first' "$TMP/out9")
ok "$([ "$got" = 10 ] && echo 1 || echo 0)" "slow node: all 10 of its runs reach the branch among two fast nodes (got $got, races lost: $lost)"

# ── a node that died mid-commit ───────────────────────────────────────────────
# One node's kernel panicked inside a commit: empty object files, the branch naming an empty one,
# every run after it failing on "bad object". Repaired by hand, the tree was still the one from
# before the panic, and the sync committed it over the fresh branch: the other nodes' lines rolled
# back. Here pine commits its own line and dies; elm meanwhile appends to its journal, queue and
# acks, rewrites a shared note and archives a queue.
cm() { git -C "$1" add -A && git -C "$1" -c user.name=t -c user.email=t@t commit -q -m "${2:-x}"; }
empty_obj() {   # empty_obj <repo> <sha> — the object file a panic left at zero bytes
  o="$1/.git/objects/$(printf %s "$2" | cut -c1-2)/$(printf %s "$2" | cut -c3-)"
  chmod u+w "$o" && : > "$o"
}
crashed() {   # crashed <node> — a clone of origin7 whose last commit, of its own line, died half-written
  git clone -q "$TMP/origin7" "$TMP/$1"
  printf '{"ts":"2026-10-05 16:30","kind":"note","text":"%s before"}\n' "$1" >> "$TMP/$1/journal.$1.jsonl"
  cm "$TMP/$1" "$1 own" && git -C "$TMP/$1" push -q origin main
  printf '{"ts":"2026-10-05 16:34","kind":"note","text":"%s at the panic"}\n' "$1" >> "$TMP/$1/journal.$1.jsonl"
  cm "$TMP/$1" "mesh-sync: $1"
  blob="$(git -C "$TMP/$1" rev-parse HEAD:journal.$1.jsonl)"
  empty_obj "$TMP/$1" "$blob" && empty_obj "$TMP/$1" "$(git -C "$TMP/$1" rev-parse HEAD)"
}
elm_writes() {   # elm_writes <n> — elm appends to its files, rewrites the note, and pushes
  printf '{"ts":"2026-10-05 17:0%s","kind":"note","text":"elm %s"}\n' "$1" "$1" >> "$TMP/elm/journal.elm.jsonl"
  printf '\n## 2026-10-05 17:0%s · from elm · id %s\nwork %s\n' "$1" "$1" "$1" >> "$TMP/elm/queues/w.elm.queue.md"
  printf '{"id":%s,"status":"delivered"}\n' "$1" >> "$TMP/elm/queues/w.elm.acks"
  printf 'note %s\n' "$1" > "$TMP/elm/notes.md"
  cm "$TMP/elm" "elm $1" && git -C "$TMP/elm" -c user.name=t -c user.email=t@t pull -q --no-rebase --no-edit origin main && git -C "$TMP/elm" push -q origin main
}
mkhub "$TMP/origin7"; git -C "$TMP/origin7" config receive.denyCurrentBranch ignore
git clone -q "$TMP/origin7" "$TMP/elm"; mkdir -p "$TMP/elm/queues"
printf 'old queue\n' > "$TMP/elm/queues/w2.elm.queue.md"
elm_writes 0
crashed pine
mv "$TMP/elm/queues/w2.elm.queue.md" "$TMP/elm/queues/archive-w2" 2>/dev/null || true
mkdir -p "$TMP/elm/queues/archive" && mv "$TMP/elm/queues/archive-w2" "$TMP/elm/queues/archive/w2.elm.queue.md"
elm_writes 1; elm_writes 2
mkdir -p "$TMP/pine/queues"; printf '\n## 2026-10-05 17:10 · from pine · id 1\nafter the panic\n' > "$TMP/pine/queues/w.pine.queue.md"
before="$(git -C "$TMP/origin7" rev-parse main)"
HUBD_NODE=pine HUBD_DIR="$TMP/pine" sh "$SCRIPT" >"$TMP/out20" 2>&1; rc=$?
ok "$([ $rc -eq 0 ] && grep -q 'damaged' "$TMP/out20" && grep -q 'repaired' "$TMP/out20" && echo 1 || echo 0)" \
  "crash: a branch naming an empty object is repaired in the run, which goes through (got $rc)"
changed="$(git -C "$TMP/origin7" diff --name-only "$before" main | tr '\n' ' ')"
ok "$([ "$changed" = 'journal.pine.jsonl mesh/pine.beat queues/w.pine.queue.md ' ] && echo 1 || echo 0)" \
  "crash: the mirror gets this node's files and nothing else (got: $changed)"
ok "$([ "$(git -C "$TMP/origin7" rev-parse main^1)" = "$before" ] && echo 1 || echo 0)" "crash: on top of origin's branch, not beside it"
ok "$(git -C "$TMP/origin7" show main:journal.pine.jsonl | grep -q 'pine at the panic' && echo 1 || echo 0)" \
  "crash: the line of the commit that died reaches the mirror, its object written again"
lost="$(git -C "$TMP/origin7" diff "$before" main -- journal.elm.jsonl queues notes.md | grep -c '^-[^-]')"
ok "$([ "$lost" = 0 ] && [ ! -e "$TMP/pine/queues/w2.elm.queue.md" ] && echo 1 || echo 0)" \
  "crash: not one of the other node's lines is removed, and a queue it archived stays archived (got $lost)"
ok "$([ "$(cat "$TMP/pine/notes.md")" = 'note 2' ] && cmp -s "$TMP/pine/journal.elm.jsonl" "$TMP/elm/journal.elm.jsonl" && echo 1 || echo 0)" \
  "crash: the tree holds origin's version of every file not this node's"
Q="$(ls -d "$TMP/pine/.git/hubd-quarantine/"*/ 2>/dev/null | head -n 1)"
qobj=$(find "$Q.git/objects" -type f 2>/dev/null | wc -l | tr -d ' ')
ok "$([ "$qobj" = 2 ] && [ -f "$Q/tree/notes.md" ] && [ -f "$Q/tree/journal.elm.jsonl" ] && [ -f "$Q/tree/queues/w2.elm.queue.md" ] && echo 1 || echo 0)" \
  "crash: nothing is deleted - the empty objects and the tree's old copies are in the quarantine (got $qobj objects)"
ok "$([ ! -e "$TMP/pine/.git/hubd-repair-pending" ] && [ -f "$Q/repair-done" ] && git -C "$TMP/pine" gc -q 2>/dev/null &&
  git -C "$TMP/pine" fsck --no-progress >/dev/null 2>&1 && echo 1 || echo 0)" \
  "crash: the repair is marked done, and git gc and fsck run clean after it"
HUBD_NODE=pine HUBD_DIR="$TMP/pine" sh "$SCRIPT" >"$TMP/out21" 2>&1; rc=$?
ok "$([ $rc -eq 0 ] && ! grep -q 'damaged' "$TMP/out21" && echo 1 || echo 0)" "crash: the next run is an ordinary one (got $rc)"

# A repair that stops on a failed fetch is finished by the next run, not committed onto no branch.
crashed ash
elm_writes 3
git -C "$TMP/ash" remote set-url origin "$TMP/nowhere"
HUBD_NODE=ash HUBD_DIR="$TMP/ash" sh "$SCRIPT" >"$TMP/out22" 2>&1; rc=$?
ok "$([ $rc -eq 2 ] && [ -f "$TMP/ash/.git/hubd-repair-pending" ] && echo 1 || echo 0)" "crash: a fetch that fails stops the repair halfway, marked (got $rc)"
HUBD_NODE=ash HUBD_DIR="$TMP/ash" sh "$SCRIPT" >"$TMP/out23" 2>&1
git -C "$TMP/ash" remote set-url origin "$TMP/origin7"
before="$(git -C "$TMP/origin7" rev-parse main)"
HUBD_NODE=ash HUBD_DIR="$TMP/ash" sh "$SCRIPT" >"$TMP/out24" 2>&1; rc=$?
changed="$(git -C "$TMP/origin7" diff --name-only "$before" main | tr '\n' ' ')"
ok "$([ $rc -eq 0 ] && [ "$changed" = 'journal.ash.jsonl mesh/ash.beat ' ] && [ "$(git -C "$TMP/origin7" rev-parse main^1)" = "$before" ] && echo 1 || echo 0)" \
  "crash: the next run that reaches origin finishes it - origin's branch and this node's files (got $rc: $changed)"

# A branch file the panic left at zero bytes: git ignores it when listing refs, and cannot delete it.
crashed yew
: > "$TMP/yew/.git/refs/heads/main"
elm_writes 4
before="$(git -C "$TMP/origin7" rev-parse main)"
HUBD_NODE=yew HUBD_DIR="$TMP/yew" sh "$SCRIPT" >"$TMP/out25" 2>&1; rc=$?
changed="$(git -C "$TMP/origin7" diff --name-only "$before" main | tr '\n' ' ')"
ok "$([ $rc -eq 0 ] && [ "$changed" = 'journal.yew.jsonl mesh/yew.beat ' ] && grep -q '^refs/heads/main' "$TMP/yew/.git/hubd-quarantine/"*/bad-refs.txt && echo 1 || echo 0)" \
  "crash: an empty branch file is moved aside and the branch set to origin's (got $rc: $changed)"

# An empty object nothing reachable needs (a write the panic cut off before any ref named it): it
# goes to the quarantine, the branch stays, the run is an ordinary one.
git clone -q "$TMP/origin7" "$TMP/bay"
mkdir -p "$TMP/bay/.git/objects/ee"; : > "$TMP/bay/.git/objects/ee/0000000000000000000000000000000000000e"
printf '{"ts":"2026-10-05 19:00","kind":"note","text":"bay"}\n' > "$TMP/bay/journal.bay.jsonl"
before="$(git -C "$TMP/bay" rev-parse HEAD)"
HUBD_NODE=bay HUBD_DIR="$TMP/bay" sh "$SCRIPT" >"$TMP/out26" 2>&1; rc=$?
ok "$([ $rc -eq 0 ] && grep -q 'was whole, and stays' "$TMP/out26" && [ "$(git -C "$TMP/bay" rev-parse HEAD^1)" = "$before" ] &&
  [ ! -e "$TMP/bay/.git/objects/ee/0000000000000000000000000000000000000e" ] && echo 1 || echo 0)" \
  "crash: an empty object no ref needs is moved aside, and the branch stays (got $rc)"

# A hub that has no commit yet is not a damaged one.
mkdir -p "$TMP/new"; git -C "$TMP/new" init -q -b main; printf 'x\n' > "$TMP/new/journal.new.jsonl"
HUBD_NODE=new HUBD_DIR="$TMP/new" sh "$SCRIPT" >"$TMP/out27" 2>&1; rc=$?
ok "$([ $rc -eq 0 ] && ! grep -q 'damaged' "$TMP/out27" && git -C "$TMP/new" rev-parse -q --verify HEAD >/dev/null && echo 1 || echo 0)" \
  "crash: a hub with no commit yet is not taken for a damaged one (got $rc)"

# Without an origin there is nothing to repair from: exit 6, what was broken kept.
mkhub "$TMP/solo"; printf 'x\n' >> "$TMP/solo/journal.seed.jsonl"; cm "$TMP/solo"
empty_obj "$TMP/solo" "$(git -C "$TMP/solo" rev-parse HEAD)"
HUBD_DIR="$TMP/solo" sh "$SCRIPT" >"$TMP/out31" 2>&1; rc=$?
ok "$([ $rc -eq 6 ] && grep -q 'no origin to repair it from' "$TMP/out31" && echo 1 || echo 0)" "crash: no origin - exit 6, and it says why (got $rc)"

# ── another node's lines removed here: refused, whatever the cause ────────────
# The general case of the crash above: a tree older than HEAD in a file only its node writes.
git clone -q "$TMP/origin7" "$TMP/fir"
HUBD_NODE=fir HUBD_DIR="$TMP/fir" sh "$SCRIPT" >/dev/null 2>&1
head -n 1 "$TMP/fir/journal.elm.jsonl" > "$TMP/elm-old" && cp "$TMP/elm-old" "$TMP/fir/journal.elm.jsonl"
before="$(git -C "$TMP/fir" rev-parse HEAD)"
HUBD_NODE=fir HUBD_DIR="$TMP/fir" sh "$SCRIPT" >"$TMP/out32" 2>&1; rc=$?
ok "$([ $rc -eq 0 ] && grep -q 'healed - journal.elm.jsonl had lost lines here' "$TMP/out32" && echo 1 || echo 0)" \
  "lost lines: another node's journal shorter here is healed, and the run goes through (got $rc)"
ok "$([ "$(git -C "$TMP/fir" show HEAD:journal.elm.jsonl)" = "$(git -C "$TMP/fir" show "$before":journal.elm.jsonl)" ] && echo 1 || echo 0)" "lost lines: no line of it left the mesh"
ok "$(ls "$TMP/fir/.git/hubd-heal/"*/journal.elm.jsonl >/dev/null 2>&1 && grep -q 'journal.elm.jsonl had lost lines on fir' "$TMP/fir/journal.fir.jsonl" && echo 1 || echo 0)" "lost lines: the tree's copy is kept and the node's journal says so"
full="$(cat "$TMP/fir/journal.elm.jsonl")"
extra='{"ts":"2026-10-05 20:00","kind":"note","text":"written here after the old copy"}'
{ head -n 1 "$TMP/fir/journal.elm.jsonl"; printf '%s\n' "$extra"; } > "$TMP/elm-old"
cp "$TMP/elm-old" "$TMP/fir/journal.elm.jsonl"
HUBD_NODE=fir HUBD_DIR="$TMP/fir" sh "$SCRIPT" >"$TMP/out32b" 2>&1; rc=$?
ok "$([ $rc -eq 0 ] && [ "$(git -C "$TMP/fir" show HEAD:journal.elm.jsonl)" = "$(printf '%s\n%s' "$full" "$extra")" ] && echo 1 || echo 0)" \
  "lost lines: an old copy with a line added here becomes HEAD's lines followed by that line (got $rc)"
# Acks this node's reader appends to another node's shard are additions, and go through.
printf '{"id":3,"status":"acked"}\n' >> "$TMP/fir/queues/w.elm.acks"
HUBD_NODE=fir HUBD_DIR="$TMP/fir" sh "$SCRIPT" >"$TMP/out33" 2>&1; rc=$?
ok "$([ $rc -eq 0 ] && echo 1 || echo 0)" "lost lines: an ack appended to another node's shard is not a loss (got $rc)"
# A block folded out of another node's shard into its archive is moved, not lost (hub queue dedupe).
awk '/id 1$/ { skip = 1 } /id 2$/ { skip = 0 } !skip' "$TMP/fir/queues/w.elm.queue.md" > "$TMP/folded" && cp "$TMP/folded" "$TMP/fir/queues/w.elm.queue.md"
mkdir -p "$TMP/fir/queues/archive"
printf '\n## 2026-10-05 17:01 · from elm · id 1\nwork 1\n' > "$TMP/fir/queues/archive/w.elm.folded-20261005-1800.md"
HUBD_NODE=fir HUBD_DIR="$TMP/fir" sh "$SCRIPT" >"$TMP/out34" 2>&1; rc=$?
ok "$([ $rc -eq 0 ] && echo 1 || echo 0)" "lost lines: a block folded into the shard's archive goes through (got $rc)"
# A hub several node names write into: HUBD_SYNC_OWN makes them this node's own.
printf '{"ts":"2026-10-05 18:00","kind":"note","text":"carried"}\n' > "$TMP/fir/journal.oak.jsonl"; cm "$TMP/fir"
printf '{"ts":"2026-10-05 18:01","kind":"note","text":"rewritten"}\n' > "$TMP/fir/journal.oak.jsonl"
HUBD_NODE=fir HUBD_DIR="$TMP/fir" sh "$SCRIPT" >"$TMP/out35" 2>&1; rc1=$?
ok "$([ $rc1 -eq 0 ] && [ "$(git -C "$TMP/fir" show HEAD:journal.oak.jsonl | wc -l | tr -d ' ')" = 2 ] && echo 1 || echo 0)" "lost lines: another node's line changed here keeps both lines (got $rc1)"
printf '{"ts":"2026-10-05 18:02","kind":"note","text":"rewritten again"}\n' > "$TMP/fir/journal.oak.jsonl"
HUBD_SYNC_OWN='Oak, ivy' HUBD_NODE=fir HUBD_DIR="$TMP/fir" sh "$SCRIPT" >"$TMP/out36" 2>&1; rc2=$?
ok "$([ $rc2 -eq 0 ] && [ "$(git -C "$TMP/fir" show HEAD:journal.oak.jsonl | wc -l | tr -d ' ')" = 1 ] && echo 1 || echo 0)" "lost lines: a node name in HUBD_SYNC_OWN is this node's own, its rewrite is not healed (got $rc2)"
# Names written before node names were lowercased are the same node.
printf 'a\nb\n' > "$TMP/fir/queues/r.Fir.queue.md"; cm "$TMP/fir"; printf 'b\n' > "$TMP/fir/queues/r.Fir.queue.md"
HUBD_NODE=fir HUBD_DIR="$TMP/fir" sh "$SCRIPT" >"$TMP/out37" 2>&1; rc=$?
ok "$([ $rc -eq 0 ] && echo 1 || echo 0)" "lost lines: a file named after this node in capitals is its own (got $rc)"

# A hook that takes files back out of the sync commit: the run does not say ok, names them, exits 7.
printf '#!/bin/sh\ngit reset -q -- queues/ 2>/dev/null\nexit 0\n' > "$TMP/fir/.git/hooks/pre-commit"; chmod +x "$TMP/fir/.git/hooks/pre-commit"
printf 'a reply that must leave this node\n' >> "$TMP/fir/queues/r.fir.queue.md"
printf '{"ts":"2026-10-05 19:00","kind":"note","text":"carried"}\n' >> "$TMP/fir/journal.fir.jsonl"
HUBD_NODE=fir HUBD_DIR="$TMP/fir" sh "$SCRIPT" >"$TMP/out38" 2>&1; rc=$?
ok "$([ $rc -eq 7 ] && grep -q 'LEFT OUT - 1 changed file' "$TMP/out38" && grep -qi 'queues/r.fir.queue.md' "$TMP/out38" && grep -q 'hooks: pre-commit' "$TMP/out38" && ! grep -q 'mesh-sync: ok' "$TMP/out38" && echo 1 || echo 0)" \
  "left out: a hook that unstages queues/ is named, the run exits 7 and does not say ok (got $rc)"
ok "$(git -C "$TMP/fir" show --name-only --format= HEAD | grep -q journal.fir.jsonl && echo 1 || echo 0)" "left out: what the hook let through is still committed"
rm -f "$TMP/fir/.git/hooks/pre-commit"
HUBD_NODE=fir HUBD_DIR="$TMP/fir" sh "$SCRIPT" >"$TMP/out39" 2>&1; rc=$?
ok "$([ $rc -eq 0 ] && grep -q 'mesh-sync: ok' "$TMP/out39" && echo 1 || echo 0)" "left out: hook gone, the next run carries it and says ok (got $rc)"

# A node that stops syncing is seen by its peers: its beat ages, a peer writes it to its own journal, once.
printf '%s 2026-10-05 09:00\n' "$(( $(date -u +%s) - 3600 ))" > "$TMP/fir/mesh/oak.beat"
HUBD_NODE=fir HUBD_DIR="$TMP/fir" sh "$SCRIPT" >"$TMP/out40" 2>&1; rc=$?
ok "$([ $rc -eq 0 ] && grep -q 'PEER QUIET - node oak has not synced for 60 min' "$TMP/out40" && grep -q '"kind":"broken","text":"node oak has not synced for 60 min' "$TMP/fir/journal.fir.jsonl" && echo 1 || echo 0)" \
  "beat: a peer quiet over 30 min is written to this node's journal as broken (got $rc)"
HUBD_NODE=fir HUBD_DIR="$TMP/fir" sh "$SCRIPT" >"$TMP/out41" 2>&1
ok "$([ "$(grep -c 'node oak has not synced' "$TMP/fir/journal.fir.jsonl")" = 1 ] && echo 1 || echo 0)" "beat: once, not every run"
printf '%s 2026-10-05 10:00\n' "$(date -u +%s)" > "$TMP/fir/mesh/oak.beat"
HUBD_NODE=fir HUBD_DIR="$TMP/fir" sh "$SCRIPT" >"$TMP/out42" 2>&1
ok "$(grep -q '"kind":"note","text":"node oak syncs again' "$TMP/fir/journal.fir.jsonl" && echo 1 || echo 0)" "beat: and once more when it beats again"
ok "$(git -C "$TMP/fir" ls-files mesh | grep -q 'mesh/fir.beat' && echo 1 || echo 0)" "beat: this node's own beat travels with the sync"
# A stuck node counts its failed runs and says STUCK; HUBD_SYNC_ALARM_CMD hears it.
# a task event log rewritten here: every run refuses (exit 4), and STUCK names why
printf '{"ts":"2026-10-05 09:00","ev":"add","id":"fir-1"}\n' > "$TMP/fir/tasks.fir.events.jsonl"; cm "$TMP/fir"
: > "$TMP/fir/tasks.fir.events.jsonl"
for i in 1 2; do HUBD_SYNC_ALARM_AFTER=2 HUBD_SYNC_ALARM_CMD="printf '%s' \"\$MESH_SYNC_ALARM\" > '$TMP/alarm.txt'" HUBD_NODE=fir HUBD_DIR="$TMP/fir" sh "$SCRIPT" >"$TMP/out43" 2>&1; done
ok "$(grep -q 'mesh-sync: STUCK - 2 runs in a row failed on fir' "$TMP/out43" && grep -q 'STUCK - 2 runs' "$TMP/alarm.txt" && echo 1 || echo 0)" "stuck: the second failed run says STUCK and runs the alarm command"
ok "$(grep -q 'last exit 4: a task event log lost or changed lines' "$TMP/out43" && echo 1 || echo 0)" "stuck: and names the cause"
git -C "$TMP/fir" checkout -q -- tasks.fir.events.jsonl
HUBD_NODE=fir HUBD_DIR="$TMP/fir" sh "$SCRIPT" >"$TMP/out44" 2>&1; rc=$?
ok "$([ $rc -eq 0 ] && [ ! -f "$TMP/fir/.git/hubd-sync-fails" ] && echo 1 || echo 0)" "stuck: a run that goes through clears the count (got $rc)"
# A card history every node appends to is append-only too: lines gone from it are refused.
mkdir -p "$TMP/fir/projects/history"; printf 'one\ntwo\n' > "$TMP/fir/projects/history/app.md"; cm "$TMP/fir" hist
printf 'one\n' > "$TMP/fir/projects/history/app.md"
HUBD_NODE=fir HUBD_DIR="$TMP/fir" sh "$SCRIPT" >"$TMP/out45" 2>&1; rc=$?
ok "$([ $rc -eq 0 ] && grep -q 'healed - projects/history/app.md' "$TMP/out45" && [ "$(git -C "$TMP/fir" show HEAD:projects/history/app.md)" = "$(printf 'one\ntwo')" ] && echo 1 || echo 0)" "history: a card history that lost lines is healed, both lines kept (got $rc)"

# A branch that went back in time: its loose ref gone, packed-refs names a months-old commit, the
# tree is today's. The run must not keep that branch: it goes to origin's, other nodes' files take
# origin's version, this node's own new lines stay.
back_case() {   # back_case <node> <how: gone|broken>
  git clone -q "$TMP/origin7" "$TMP/$1"
  HUBD_NODE=$1 HUBD_DIR="$TMP/$1" sh "$SCRIPT" >/dev/null 2>&1
  git -C "$TMP/$1" pack-refs --all                       # packed-refs: main at this early commit
  for i in 1 2 3; do printf '{"ts":"2026-10-07 0%s:00","kind":"note","text":"own %s"}\n' "$i" "$i" >> "$TMP/$1/journal.$1.jsonl"; HUBD_NODE=$1 HUBD_DIR="$TMP/$1" sh "$SCRIPT" >/dev/null 2>&1; done
  git -C "$TMP/$1" fetch -q origin main                  # what the last run saw of origin
  printf '{"ts":"2026-10-07 05:00","kind":"note","text":"own, not yet synced"}\n' >> "$TMP/$1/journal.$1.jsonl"
  if [ "$2" = gone ]; then rm -f "$TMP/$1/.git/refs/heads/main"; else printf '%040d\n' 7 > "$TMP/$1/.git/refs/heads/main"; fi
}
for how in gone broken; do
  n="back$how"; back_case "$n" "$how"
  old="$(git -C "$TMP/$n" rev-parse -q HEAD 2>/dev/null)"
  HUBD_NODE=$n HUBD_DIR="$TMP/$n" sh "$SCRIPT" >"$TMP/out47$how" 2>&1; rc=$?
  ok "$([ $rc -eq 0 ] && grep -q "repaired: main set to origin's" "$TMP/out47$how" && ! grep -q 'was whole, and stays' "$TMP/out47$how" && echo 1 || echo 0)" \
    "branch back ($how ref): the run does not keep the old branch, it goes to origin's (got $rc)"
  ok "$(git -C "$TMP/$n" show HEAD:journal.$n.jsonl | grep -q 'own 3' && git -C "$TMP/$n" show HEAD:journal.$n.jsonl | grep -q 'own, not yet synced' && echo 1 || echo 0)" \
    "branch back ($how ref): this node's pushed lines and its new one are all there"
  ok "$([ "$(git -C "$TMP/origin7" show main:journal.elm.jsonl | wc -l)" -le "$(git -C "$TMP/$n" show HEAD:journal.elm.jsonl | wc -l)" ] && echo 1 || echo 0)" \
    "branch back ($how ref): another node's journal lost no line"
done
[ -n "$(grep -l 'went back to' "$TMP"/out47gone)" ] && ok 1 "branch back: the gone ref is named as such" || ok 0 "branch back: the gone ref is named as such"

# The node's own ssh transport is used as it is; without one, a connection with no multiplexer.
mkhub "$TMP/sshorigin"; git -C "$TMP/sshorigin" config receive.denyCurrentBranch ignore
git clone -q "$TMP/sshorigin" "$TMP/sshnode"
git -C "$TMP/sshnode" remote set-url origin "ssh://fakehost$TMP/sshorigin"
# a fake ssh: writes its argv, then runs the remote git command here
printf '#!/bin/sh\nprintf "%%s\\n" "$*" >> "%s/ssh-argv"\nfor a; do last=$a; done\nexec sh -c "$last"\n' "$TMP" > "$TMP/fakessh"; chmod +x "$TMP/fakessh"
git -C "$TMP/sshnode" config core.sshCommand "$TMP/fakessh -o FromRepo=yes"
printf '{"ts":"2026-10-08 10:00","kind":"note","text":"over ssh"}\n' >> "$TMP/sshnode/journal.sshnode.jsonl"
HUBD_NODE=sshnode HUBD_DIR="$TMP/sshnode" sh "$SCRIPT" >"$TMP/out48" 2>&1; rc=$?
ok "$([ $rc -eq 0 ] && grep -q 'FromRepo=yes' "$TMP/ssh-argv" && git -C "$TMP/sshorigin" show main:journal.sshnode.jsonl | grep -q 'over ssh' && echo 1 || echo 0)" \
  "ssh: the repo's core.sshCommand is the one called, and the sync goes through it (got $rc)"
git -C "$TMP/sshnode" config --unset core.sshCommand
: > "$TMP/ssh-argv"
GIT_TRACE="$TMP/trace48" HUBD_SYNC_TIMEOUT=20 HUBD_NODE=sshnode HUBD_DIR="$TMP/sshnode" sh "$SCRIPT" >/dev/null 2>&1
ok "$(grep 'fakehost' "$TMP/trace48" | grep -q 'ControlPath=none' && grep 'fakehost' "$TMP/trace48" | grep -q 'ServerAliveInterval' && echo 1 || echo 0)" \
  "ssh: without one, the default has no multiplexer and keeps the channel alive"
GIT_SSH_COMMAND="$TMP/fakessh -o FromEnv=yes" HUBD_NODE=sshnode HUBD_DIR="$TMP/sshnode" sh "$SCRIPT" >/dev/null 2>&1
ok "$(grep -q 'FromEnv=yes' "$TMP/ssh-argv" && echo 1 || echo 0)" "ssh: a GIT_SSH_COMMAND from the timer's environment is kept"

# A role that writes between the sync's commit and its merge: git refuses the merge over that file
# ("would be overwritten"). The run commits the late write and merges again, in the same run.
git clone -q "$TMP/origin7" "$TMP/late"; git clone -q "$TMP/origin7" "$TMP/peer"
HUBD_NODE=late HUBD_DIR="$TMP/late" sh "$SCRIPT" >/dev/null 2>&1; HUBD_NODE=peer HUBD_DIR="$TMP/peer" sh "$SCRIPT" >/dev/null 2>&1
HUBD_NODE=late HUBD_DIR="$TMP/late" sh "$SCRIPT" >/dev/null 2>&1
printf '{"ts":"2026-10-06 08:00","kind":"note","text":"from peer"}\n' >> "$TMP/peer/journal.shared.jsonl"
HUBD_NODE=peer HUBD_DIR="$TMP/peer" sh "$SCRIPT" >/dev/null 2>&1
printf '#!/bin/sh\n[ -e .git/late-done ] && exit 0\n: > .git/late-done\nprintf %%s\\\\n "{\\"ts\\":\\"2026-10-06 08:01\\",\\"kind\\":\\"note\\",\\"text\\":\\"written during the sync\\"}" >> journal.shared.jsonl\n' > "$TMP/late/.git/hooks/post-commit"
chmod +x "$TMP/late/.git/hooks/post-commit"
printf '{"ts":"2026-10-06 07:59","kind":"note","text":"local before"}\n' >> "$TMP/late/journal.late.jsonl"
HUBD_NODE=late HUBD_DIR="$TMP/late" sh "$SCRIPT" >"$TMP/out46" 2>&1; rc=$?
ok "$([ $rc -eq 0 ] && grep -q 'writes landed during the sync; committed them, merging again' "$TMP/out46" && git -C "$TMP/late" show HEAD:journal.shared.jsonl | grep -q 'written during the sync' && git -C "$TMP/late" show HEAD:journal.shared.jsonl | grep -q 'from peer' && echo 1 || echo 0)" \
  "late write: a write between the commit and the merge is committed and merged in the same run, both sides kept (got $rc)"
rm -f "$TMP/late/.git/hooks/post-commit"

# HUBD_SYNC_VIA: a carrier remote goes first, origin stays behind it; unset, nothing changes.
mkhub "$TMP/viaorigin"; git -C "$TMP/viaorigin" config receive.denyCurrentBranch ignore
git clone -q --bare "$TMP/viaorigin" "$TMP/carrier.git"
git clone -q "$TMP/viaorigin" "$TMP/vn"
git -C "$TMP/vn" remote add carrier "$TMP/carrier.git"
printf '{"ts":"2026-10-09 09:00","kind":"note","text":"through the carrier"}\n' >> "$TMP/vn/journal.vn.jsonl"
HUBD_SYNC_VIA=carrier HUBD_NODE=vn HUBD_DIR="$TMP/vn" sh "$SCRIPT" >"$TMP/out50" 2>&1; rc=$?
ok "$([ $rc -eq 0 ] && git -C "$TMP/carrier.git" show main:journal.vn.jsonl 2>/dev/null | grep -q 'through the carrier' && ! git -C "$TMP/viaorigin" show main:journal.vn.jsonl >/dev/null 2>&1 && grep -q 'through carrier)' "$TMP/out50" && echo 1 || echo 0)" \
  "via: with HUBD_SYNC_VIA the run goes through the carrier, not origin, and says so (got $rc)"
git -C "$TMP/vn" remote set-url carrier "$TMP/no-such-carrier.git"
printf '{"ts":"2026-10-09 09:01","kind":"note","text":"carrier down"}\n' >> "$TMP/vn/journal.vn.jsonl"
HUBD_SYNC_VIA=carrier HUBD_NODE=vn HUBD_DIR="$TMP/vn" sh "$SCRIPT" >"$TMP/out51" 2>&1; rc=$?
ok "$([ $rc -eq 0 ] && git -C "$TMP/viaorigin" show main:journal.vn.jsonl 2>/dev/null | grep -q 'carrier down' && grep -q 'fetch through carrier failed; going through origin' "$TMP/out51" && grep -q 'through origin: carrier failed' "$TMP/out51" && echo 1 || echo 0)" \
  "via: a carrier whose fetch fails falls back to origin in the same run, nothing lost (got $rc)"
# a carrier that refuses a push: a hook says no, which holds for any user (a read-only mode does not, for root)
git clone -q --bare "$TMP/viaorigin" "$TMP/ro.git"; printf '#!/bin/sh\necho "carrier is read-only" >&2\nexit 1\n' > "$TMP/ro.git/hooks/pre-receive"; chmod +x "$TMP/ro.git/hooks/pre-receive"
git -C "$TMP/vn" remote set-url carrier "$TMP/ro.git"
printf '{"ts":"2026-10-09 09:02","kind":"note","text":"carrier refuses push"}\n' >> "$TMP/vn/journal.vn.jsonl"
HUBD_SYNC_VIA=carrier HUBD_NODE=vn HUBD_DIR="$TMP/vn" sh "$SCRIPT" >"$TMP/out52" 2>&1; rc=$?
ok "$([ $rc -eq 0 ] && git -C "$TMP/viaorigin" show main:journal.vn.jsonl 2>/dev/null | grep -q 'carrier refuses push' && grep -q 'push through carrier failed; going through origin' "$TMP/out52" && echo 1 || echo 0)" \
  "via: a carrier whose push fails falls back to origin in the same run (got $rc)"
printf '{"ts":"2026-10-09 09:03","kind":"note","text":"no flag"}\n' >> "$TMP/vn/journal.vn.jsonl"
HUBD_NODE=vn HUBD_DIR="$TMP/vn" sh "$SCRIPT" >"$TMP/out53" 2>&1; rc=$?
ok "$([ $rc -eq 0 ] && git -C "$TMP/viaorigin" show main:journal.vn.jsonl | grep -q 'no flag' && ! grep -q 'carrier' "$TMP/out53" && grep -q 'mesh-sync: ok (vn [^,]*, main)$' "$TMP/out53" && echo 1 || echo 0)" \
  "via: unset, origin alone, as before, the carrier remote untouched (got $rc)"
HUBD_SYNC_VIA=nosuch HUBD_NODE=vn HUBD_DIR="$TMP/vn" sh "$SCRIPT" >"$TMP/out54" 2>&1; rc=$?
ok "$([ $rc -eq 0 ] && grep -q 'HUBD_SYNC_VIA=nosuch is not a remote of this hub; syncing through origin' "$TMP/out54" && echo 1 || echo 0)" \
  "via: a carrier that is not a remote here is said, and origin is used (got $rc)"

# A fetch: no forced-update check on any node, and a slow one is said. One run at a time.
mkhub "$TMP/lkorigin"; git -C "$TMP/lkorigin" config receive.denyCurrentBranch ignore
git clone -q "$TMP/lkorigin" "$TMP/lk"
# git's own trace says which value of the setting each git it ran read
printf '{"ts":"2026-10-10 09:00","kind":"note","text":"lk"}\n' >> "$TMP/lk/journal.lk.jsonl"
GIT_TRACE2_EVENT="$TMP/t2" GIT_TRACE2_CONFIG_PARAMS=fetch.showForcedUpdates HUBD_SYNC_SLOW=0 HUBD_NODE=lk HUBD_DIR="$TMP/lk" sh "$SCRIPT" >"$TMP/out60" 2>&1; rc=$?
ok "$([ $rc -eq 0 ] && [ "$(grep '"event":"cmd_name".*"name":"fetch"' "$TMP/t2" | sed 's/.*"sid":"\([^"]*\)".*/\1/' | while read -r sid; do grep "\"sid\":\"$sid\"" "$TMP/t2" | grep -q '"param":"fetch.showforcedupdates","value":"false"' || echo no; done | wc -l | tr -d ' ')" = 0 ] && grep -q '"event":"cmd_name".*"name":"fetch"' "$TMP/t2"  && echo 1 || echo 0)" \
  "fetch: every fetch runs with fetch.showForcedUpdates=false, set by the script, not by hand (got $rc)"
ok "$(grep -q 'mesh-sync: fetch through origin took [0-9]*s (over 0s)' "$TMP/out60" && echo 1 || echo 0)" "fetch: a fetch over HUBD_SYNC_SLOW seconds is said"
ok "$([ ! -e "$TMP/lk/.git/hubd-sync.lock" ] && echo 1 || echo 0)" "lock: a run leaves no lock behind"
sleep 300 & LIVE=$!
mkdir "$TMP/lk/.git/hubd-sync.lock"; echo "$LIVE" > "$TMP/lk/.git/hubd-sync.lock/pid"; echo "2026-10-10 09:01" > "$TMP/lk/.git/hubd-sync.lock/since"
printf '{"ts":"2026-10-10 09:02","kind":"note","text":"while locked"}\n' >> "$TMP/lk/journal.lk.jsonl"
HUBD_NODE=lk HUBD_DIR="$TMP/lk" sh "$SCRIPT" >"$TMP/out61" 2>&1; rc=$?
ok "$([ $rc -eq 0 ] && grep -q "another run (pid $LIVE, since 2026-10-10 09:01) is syncing this hub; this one leaves it" "$TMP/out61" && ! git -C "$TMP/lkorigin" show main:journal.lk.jsonl | grep -q 'while locked' && [ -d "$TMP/lk/.git/hubd-sync.lock" ] && echo 1 || echo 0)" \
  "lock: a second run beside a live one leaves the hub alone, and the holder's lock stays (got $rc)"
kill "$LIVE" 2>/dev/null; wait "$LIVE" 2>/dev/null
HUBD_NODE=lk HUBD_DIR="$TMP/lk" sh "$SCRIPT" >"$TMP/out62" 2>&1; rc=$?
ok "$([ $rc -eq 0 ] && grep -q 'left its lock; taking it over' "$TMP/out62" && git -C "$TMP/lkorigin" show main:journal.lk.jsonl | grep -q 'while locked' && [ ! -e "$TMP/lk/.git/hubd-sync.lock" ] && echo 1 || echo 0)" \
  "lock: the lock of a run that is gone is taken over and the sync goes through (got $rc)"

# A task log rotated a minute after a write: the segment is HEAD's bytes and then the new events,
# the live file holds only what came after. That is a move, not a rewrite.
mkhub "$TMP/rtorigin"; git -C "$TMP/rtorigin" config receive.denyCurrentBranch ignore
git clone -q "$TMP/rtorigin" "$TMP/rt"
for i in 1 2 3; do printf '{"ts":"2026-12-11 09:0%s","ev":"add","id":"rt-%s"}\n' "$i" "$i" >> "$TMP/rt/tasks.rt.events.jsonl"; done
HUBD_NODE=rt HUBD_DIR="$TMP/rt" sh "$SCRIPT" >/dev/null 2>&1
printf '{"ts":"2026-12-11 09:16","ev":"set","id":"rt-1"}\n{"ts":"2026-12-11 09:16","ev":"set","id":"rt-2"}\n' >> "$TMP/rt/tasks.rt.events.jsonl"
mv "$TMP/rt/tasks.rt.events.jsonl" "$TMP/rt/tasks.rt-2026-12.6.events.jsonl"
printf '{"ts":"2026-12-11 09:18","ev":"add","id":"rt-4"}\n' > "$TMP/rt/tasks.rt.events.jsonl"
HUBD_NODE=rt HUBD_DIR="$TMP/rt" sh "$SCRIPT" >"$TMP/out70" 2>&1; rc=$?
ok "$([ $rc -eq 0 ] && git -C "$TMP/rtorigin" show main:tasks.rt-2026-12.6.events.jsonl | grep -c '"id":"rt-' | grep -qx 5 && git -C "$TMP/rtorigin" show main:tasks.rt.events.jsonl | grep -q 'rt-4' && echo 1 || echo 0)" \
  "rotation: a segment holding HEAD's log and then new events is a move; the sync goes through (got $rc)"
# rotated with nothing written after: the live file is gone until the next write
printf '{"ts":"2026-12-11 09:20","ev":"set","id":"rt-4"}\n' >> "$TMP/rt/tasks.rt.events.jsonl"
HUBD_NODE=rt HUBD_DIR="$TMP/rt" sh "$SCRIPT" >/dev/null 2>&1
printf '{"ts":"2026-12-11 09:21","ev":"set","id":"rt-3"}\n' >> "$TMP/rt/tasks.rt.events.jsonl"
mv "$TMP/rt/tasks.rt.events.jsonl" "$TMP/rt/tasks.rt-2026-12.7.events.jsonl"
HUBD_NODE=rt HUBD_DIR="$TMP/rt" sh "$SCRIPT" >"$TMP/out71" 2>&1; rc=$?
ok "$([ $rc -eq 0 ] && ! grep -q healed "$TMP/out71" && [ ! -e "$TMP/rt/tasks.rt.events.jsonl" ] && git -C "$TMP/rtorigin" show main:tasks.rt-2026-12.7.events.jsonl | grep -c '"id":"rt-' | grep -qx 3 && echo 1 || echo 0)" \
  "rotation: a log moved whole after a write, nothing after it, is a move too: not put back, no line twice (got $rc)"
# a rewrite is still refused: the segment does not start with HEAD's bytes
printf '{"ts":"2026-12-11 09:22","ev":"add","id":"rt-5"}\n{"ts":"2026-12-11 09:23","ev":"add","id":"rt-6"}\n' > "$TMP/rt/tasks.rt.events.jsonl"
HUBD_NODE=rt HUBD_DIR="$TMP/rt" sh "$SCRIPT" >/dev/null 2>&1
sed 's/rt-5/rt-X/' "$TMP/rt/tasks.rt.events.jsonl" > "$TMP/rt/tasks.rt-2026-12.8.events.jsonl"; : > "$TMP/rt/tasks.rt.events.jsonl"
HUBD_NODE=rt HUBD_DIR="$TMP/rt" sh "$SCRIPT" >"$TMP/out72" 2>&1; rc=$?
ok "$([ $rc -eq 4 ] && grep -q 'REFUSED' "$TMP/out72" && echo 1 || echo 0)" "rotation: a segment that changed HEAD's lines is still refused (got $rc)"
git -C "$TMP/rt" checkout -q -- tasks.rt.events.jsonl; rm -f "$TMP/rt/tasks.rt-2026-12.8.events.jsonl"

# A beat file left owned by someone else is replaced; one that cannot be written is exit 8.
if [ "$(id -u)" != 0 ]; then
  mkhub "$TMP/btorigin"; git -C "$TMP/btorigin" config receive.denyCurrentBranch ignore
  git clone -q "$TMP/btorigin" "$TMP/bt"
  mkdir -p "$TMP/bt/mesh"; printf '1 2026-12-09 07:09\n' > "$TMP/bt/mesh/bt.beat"; chmod a-w "$TMP/bt/mesh/bt.beat"
  HUBD_NODE=bt HUBD_DIR="$TMP/bt" sh "$SCRIPT" >"$TMP/out73" 2>&1; rc=$?
  ok "$([ $rc -eq 0 ] && ! grep -q '2026-12-09 07:09' "$TMP/bt/mesh/bt.beat" && echo 1 || echo 0)" "beat: a beat file this run cannot write into is replaced (got $rc)"
  printf '1 2026-12-09 07:09\n' > "$TMP/bt/mesh/.old"; mv -f "$TMP/bt/mesh/.old" "$TMP/bt/mesh/bt.beat"; chmod a-w "$TMP/bt/mesh"
  printf '{"ts":"2026-12-11 09:30","kind":"note","text":"bt"}\n' >> "$TMP/bt/journal.bt.jsonl"
  HUBD_NODE=bt HUBD_DIR="$TMP/bt" sh "$SCRIPT" >"$TMP/out74" 2>&1; rc=$?
  chmod u+w "$TMP/bt/mesh"
  ok "$([ $rc -eq 8 ] && grep -q 'BEAT NOT WRITTEN - mesh/bt.beat' "$TMP/out74" && git -C "$TMP/btorigin" show main:journal.bt.jsonl | grep -q '"text":"bt"' && echo 1 || echo 0)" \
    "beat: a beat that cannot be written ends the run as exit 8, named, after the exchange went through (got $rc)"
fi

echo ""
echo "$pass pass, $fail fail"
[ "$fail" -eq 0 ] || exit 1
