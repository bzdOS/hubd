#!/bin/sh
# pack-release.sh <tag> [outdir] — the assets of a GitHub release, built from the tag itself:
# bzdos-hubd-<version>.tgz (what `npm pack` makes of the tagged tree; the same file npm would publish)
# and SHA256SUMS, which `hub self-update` checks the tarball against.
#   sh scripts/pack-release.sh v0.9.89 dist
#   gh release create v0.9.89 dist/bzdos-hubd-0.9.89.tgz dist/SHA256SUMS --notes-file ...
set -eu
tag=${1:?usage: pack-release.sh <tag> [outdir]}
out=${2:-dist}
v=${tag#v}
git rev-parse -q --verify "refs/tags/$tag" >/dev/null || { echo "no tag $tag" >&2; exit 1; }
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
git archive "$tag" | tar -x -C "$tmp"
pv=$(node -p "require('$tmp/package.json').version")
[ "$pv" = "$v" ] || { echo "tag $tag but package.json says $pv" >&2; exit 1; }
mkdir -p "$out"
out=$(cd "$out" && pwd)
f="bzdos-hubd-$v.tgz"
rm -f "$out/$f" "$out/SHA256SUMS"
(cd "$tmp" && npm pack --silent --pack-destination "$out" >/dev/null)
[ -f "$out/$f" ] || { echo "npm pack made no $f" >&2; exit 1; }
cd "$out"
if command -v sha256sum >/dev/null 2>&1; then sha256sum "$f"; else shasum -a 256 "$f"; fi > SHA256SUMS
cat SHA256SUMS
