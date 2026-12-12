#!/usr/bin/env bash
# BRA-116 OSV gate. Usage: osv-gate.sh <osv-scanner-exit-status> <osv-json-file>
# Fail-closed: exit 0 only when the scanner found nothing, or every finding is
# known and below the blocking line.
# Blocking: CVSS >= 7, database_specific.severity HIGH/CRITICAL, MAL- ids, or
# NO severity information at all (Unknown). Medium/low (score < 7) only reported.
# Exit 1 with unparsable/empty JSON. Triaged findings belong in osv-scanner.toml
# ([[IgnoredVulns]] with reason + ignoreUntil); the scanner drops them upstream.
set -euo pipefail
status="${1:?scanner exit status}"
file="${2:?osv json file}"

if [ "$status" -eq 0 ]; then exit 0; fi
if [ "$status" -ne 1 ]; then
  echo "osv-scanner did not complete (exit $status)"
  exit "$status"
fi

if [ ! -s "$file" ] || ! jq -e . "$file" >/dev/null 2>&1; then
  echo "OSV JSON empty or unparsable while scanner reported findings: failing closed"
  exit 1
fi

rows=$(jq -c '
  [ .results[]?.packages[]? as $p
    | ( ( $p.groups[]? as $g
          | ($p.vulnerabilities // [] | map(select(.id as $i | ($g.ids // []) | index($i)))) as $vs
          | ([ $vs[]?.database_specific.severity // empty | ascii_upcase ]) as $db
          | (try ($g.max_severity | tonumber) catch null) as $score
          | { pkg: $p.package.name, ver: $p.package.version, ids: $g.ids, score: $score, db: $db,
              mal: ([ $g.ids[]? | select(startswith("MAL-")) ] | length > 0) } ),
        # findings that are in no group count as Unknown (fail-closed)
        ( ([ $p.vulnerabilities[]?.id ] - [ $p.groups[]?.ids[]? ]) as $loose
          | select($loose | length > 0)
          | { pkg: $p.package.name, ver: $p.package.version, ids: $loose, score: null, db: [],
              mal: ([ $loose[] | select(startswith("MAL-")) ] | length > 0) } ) )
    | .blocking = ( .mal
                    or (.score != null and .score >= 7)
                    or (.db | any(. == "HIGH" or . == "CRITICAL"))
                    or (.score == null and (.db | length == 0)) )
  ]' "$file" 2>/dev/null) || { echo "jq failed: failing closed"; exit 1; }

total=$(printf '%s' "$rows" | jq 'length' 2>/dev/null) || { echo "jq failed: failing closed"; exit 1; }
if [ "$total" -eq 0 ]; then
  echo "Scanner exit 1 but no findings could be parsed: failing closed"
  exit 1
fi
blocking=$(printf '%s' "$rows" | jq '[.[]|select(.blocking)]|length') || { echo "jq failed: failing closed"; exit 1; }
printf '%s' "$rows" | jq -r '.[] | "\(if .blocking then "BLOCK" else "pass " end) \(.pkg)@\(.ver) \(.ids|join(",")) score=\(.score // "none") db=\(.db|join("/"))"' || { echo "jq failed: failing closed"; exit 1; }
if [ "$blocking" -gt 0 ]; then
  echo "$blocking blocking finding(s)"
  exit 1
fi
echo "No blocking findings; lower-severity findings stay reported only."
exit 0
