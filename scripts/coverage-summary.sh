#!/bin/sh
# Coverage report for the lcov file `npm run test:coverage` writes
# (coverage/lcov.info, Node's built-in test coverage; checks.yml's coverage step).
#
#   coverage-summary.sh <lcov.info>          markdown, for the run page and the PR comment
#   coverage-summary.sh <lcov.info> notice   one `::notice` workflow command
#
# The notice puts the totals on the PR's Checks page; the markdown renders on
# the run page and, via checks.yml's coverage-comment job, as a PR comment. Both
# come from the same totals below.
#
# Node reports only the files some test loads, so the totals cover those. The
# source files no test loads (tracked .ts under src/, tests and fixtures left
# out) are listed by name instead, so a module without tests shows up rather
# than vanishing from the count.
set -eu
lcov="$1"
mode="${2:-summary}"

# A git pathspec `*` crosses `/`, so 'src/*.ts' takes every folder under src/.
untested=$(git ls-files 'src/*.ts' | grep -v -e '\.test\.ts$' -e '\.fixture\.ts$' \
  | awk -v lcov="$lcov" 'BEGIN { while ((getline line < lcov) > 0) if (line ~ /^SF:/) seen[substr(line, 4)] = 1 } !($0 in seen)')
untested_count=$(printf '%s\n' "$untested" | grep -c . || true)

awk -F: -v mode="$mode" -v untested="$untested_count" '
  /^SF:/  { files++ }
  /^LF:/  { lf += $2 } /^LH:/  { lh += $2 }
  /^BRF:/ { bf += $2 } /^BRH:/ { bh += $2 }
  /^FNF:/ { ff += $2 } /^FNH:/ { fh += $2 }
  function pct(hit, found) { return found ? sprintf("%.2f%%", 100 * hit / found) : "n/a" }
  END {
    if (mode == "notice") {
      printf "::notice title=Coverage::%s of lines, %s of branches, %s of functions across the %d source files tests load; %d more no test loads\n", pct(lh, lf), pct(bh, bf), pct(fh, ff), files, untested
      exit
    }
    print "### Test coverage"
    print ""
    print "| | covered | total | % |"
    print "|---|---:|---:|---:|"
    printf "| lines | %d | %d | %s |\n", lh, lf, pct(lh, lf)
    printf "| branches | %d | %d | %s |\n", bh, bf, pct(bh, bf)
    printf "| functions | %d | %d | %s |\n", fh, ff, pct(fh, ff)
    print ""
    printf "Across the %d source files under src/ that tests load; %d more no test loads%s.\n", files, untested, untested ? " (below)" : ""
  }
' "$lcov"
[ "$mode" = notice ] && exit 0

if [ "$untested_count" -gt 0 ]; then
  echo ""
  echo "<details><summary>Source files no test loads</summary>"
  echo ""
  printf '%s\n' "$untested" | sed 's/.*/- `&`/'
  echo ""
  echo "</details>"
fi
echo ""
echo "<details><summary>Least-covered tested files (lines)</summary>"
echo ""
echo "| % lines | file |"
echo "|---:|---|"
awk -F: '
  /^SF:/ { file = $2; lf = 0; lh = 0 }
  /^LF:/ { lf = $2 } /^LH:/ { lh = $2 }
  /^end_of_record/ { if (lf) printf "| %.1f | `%s` |\n", 100 * lh / lf, file }
' "$lcov" | sort -t'|' -k2,2n | head -15
echo ""
echo "</details>"
