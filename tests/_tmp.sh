# _tmp.sh — the one place a shell suite gets a temporary directory: it goes when the suite ends,
# pass or fail, and when a signal stops it. Source it, then: mktmp NAME sets $NAME to a new
# directory. T_END holds a command to run before the removal. tests/logic/tmp.mjs holds the suites
# to it.
T_DIRS=""
T_END=:
mktmp() {
  eval "$1=\$(mktemp -d \"\${TMPDIR:-/tmp}/hubd-t.XXXXXX\")" || exit 1
  eval "T_DIRS=\"\$T_DIRS \$$1\""
}
t_cleanup() {
  eval "$T_END"
  for d in $T_DIRS; do rm -rf "$d"; done
}
trap t_cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
