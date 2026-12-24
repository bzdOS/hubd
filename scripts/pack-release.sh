#!/bin/sh
# pack-release.sh <tag|ref> [outdir] — the assets of a GitHub release, packed from the tree it is run in:
# bzdos-hubd-<version>.tgz (what `npm pack` makes; the same file npm would publish) and SHA256SUMS,
# which `hub self-update` checks the tarball against. The tree must hold exactly <ref>: nothing is
# copied aside, and the test suites that `npm pack` runs first need the repository around them.
#   sh scripts/pack-release.sh v0.9.89 dist
#   gh release create v0.9.89 dist/bzdos-hubd-0.9.89.tgz dist/SHA256SUMS --notes-file ...
set -eu
ref=${1:?usage: pack-release.sh <tag|ref> [outdir]}
out=${2:-dist}
cd "$(dirname "$0")/.."
git rev-parse -q --verify "$ref^{commit}" >/dev/null || { echo "no commit $ref" >&2; exit 1; }
[ "$(git rev-parse "$ref^{tree}")" = "$(git rev-parse 'HEAD^{tree}')" ] && git diff --quiet HEAD ||
  { echo "the working tree is not $ref: switch to it first" >&2; exit 1; }
v=$(node -p "require('./package.json').version")
case "$ref" in v[0-9]*) [ "$ref" = "v$v" ] || { echo "tag $ref but package.json says $v" >&2; exit 1; } ;; esac
mkdir -p "$out"
out=$(cd "$out" && pwd)
f="bzdos-hubd-$v.tgz"
rm -f "$out/$f" "$out/SHA256SUMS"
npm pack --silent --pack-destination "$out" >&2
[ -f "$out/$f" ] || { echo "npm pack made no $f" >&2; exit 1; }
# a file that git does not track (ignored, forgotten) must not ride along in a release
extra=$(tar -tzf "$out/$f" | sed 's|^package/||' | while IFS= read -r p; do
  git ls-files --error-unmatch -- "$p" >/dev/null 2>&1 || printf '%s\n' "$p"; done)
[ -z "$extra" ] || { rm -f "$out/$f"; printf 'not in git, refused:\n%s\n' "$extra" >&2; exit 1; }
cd "$out"
if command -v sha256sum >/dev/null 2>&1; then sha256sum "$f"; else shasum -a 256 "$f"; fi > SHA256SUMS
cat SHA256SUMS
