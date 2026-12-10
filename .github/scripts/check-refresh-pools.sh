#!/usr/bin/env bash
# Refresh-pools policy for .github/workflows/stock-recs.yml, the only publish
# workflow. Checks every `node ... fetchStockInfo.js` call in its run blocks:
#   a. a call with --refresh-pools must sit in a step whose `if:` contains
#      github.event.schedule == '30 23 * * *' (the daily run)
#   b. at least one such daily refresh call must exist
#   c. a call without --refresh-pools must not be guarded by that daily
#      expression. It may run unconditionally or be guarded by
#      github.event.schedule != '30 23 * * *'.
# Parsing: python3 with PyYAML when it imports, otherwise an awk reader for the
# step layout GitHub Actions uses. Both feed the same rule checker. No new
# dependencies, and nothing here depends on any other workflow file.
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
display=".github/workflows/stock-recs.yml"
workflow="$repo_root/$display"
daily_expr="github.event.schedule == '30 23 * * *'"

if [ ! -f "$workflow" ]; then
  echo "❌ $display not found"
  exit 1
fi

# Reader 1: PyYAML. Emits "@@STEP<TAB>name<TAB>if" for each step, then its run lines.
read -r -d '' py_reader <<'PY' || true
import sys
import yaml

with open(sys.argv[1], encoding="utf-8") as fh:
    doc = yaml.safe_load(fh) or {}
for job in (doc.get("jobs") or {}).values():
    for step in (job or {}).get("steps") or []:
        name = str(step.get("name", step.get("uses", "unnamed step")))
        cond = step.get("if")
        cond = "" if cond is None else str(cond)
        print("@@STEP\t" + name.replace("\t", " ") + "\t" + cond.replace("\t", " "))
        run = step.get("run")
        if run is not None:
            for line in str(run).splitlines():
                print(line)
PY

# Reader 2 (fallback, no PyYAML): "- key:" opens a step, its keys sit at the
# column after "- ", and a `run: |` block holds every more-indented line below it.
read -r -d '' awk_reader <<'AWK' || true
function unquote(s) {
  sub(/^[[:space:]]+/, "", s); sub(/[[:space:]]+$/, "", s)
  if (s ~ /^".*"$/ || s ~ /^'.*'$/) s = substr(s, 2, length(s) - 2)
  return s
}
function flush() {
  if (have) { printf "@@STEP\t%s\t%s\n", s_name, s_if; printf "%s", s_run }
  have = 0; in_run = 0; s_name = ""; s_if = ""; s_run = ""
}
function handle(text,    k, v) {
  k = text; sub(/:.*$/, "", k)
  v = text; sub(/^[^:]*:/, "", v)
  if (k == "name") s_name = unquote(v)
  else if (k == "if") s_if = unquote(v)
  else if (k == "run") {
    v = unquote(v)
    if (v ~ /^[|>][-+0-9]*$/) in_run = 1
    else s_run = s_run v "\n"
  }
}
BEGIN { have = 0; in_run = 0; dash_col = -1; key_col = -1 }
/^[[:space:]]*$/ { if (in_run) s_run = s_run "\n"; next }
{
  ind = match($0, /[^ ]/) - 1
  if (in_run) {
    if (ind > key_col) { s_run = s_run $0 "\n"; next }
    in_run = 0
  }
  if ($0 ~ /^ *- +(name|uses|run|if|shell|id|env|with|working-directory|continue-on-error|timeout-minutes):/) {
    flush()
    match($0, /^ *- +/)
    key_col = RLENGTH; dash_col = ind; have = 1
    handle(substr($0, key_col + 1))
    next
  }
  if (!have) next
  if (ind <= dash_col) { flush(); next }
  if (ind == key_col && $0 ~ /^ *[A-Za-z_-]+:/) handle(substr($0, ind + 1))
}
END { flush() }
AWK

# Rule checker, fed by either reader.
read -r -d '' rule_checker <<'AWK' || true
function norm(s) { gsub(/[[:space:]]/, "", s); return s }
function fail(msg) { violations++; printf "❌ %s\n", msg }
BEGIN { want = norm(daily); seen = 0; violations = 0; daily_refresh = 0; pending = "" }
/^@@STEP\t/ {
  split($0, parts, "\t")
  seen = 1; cur_name = parts[2]
  cur_daily = (index(norm(parts[3]), want) > 0)
  pending = ""
  next
}
!seen { next }
{
  line = $0
  if (line ~ /^[[:space:]]*#/) next
  if (line ~ /\\[[:space:]]*$/) { sub(/\\[[:space:]]*$/, "", line); pending = pending " " line; next }
  full = pending " " line
  pending = ""
  if (full !~ /node[[:space:]].*fetchStockInfo\.js/) next
  shown = full; sub(/^[[:space:]]+/, "", shown)
  if (full ~ /--refresh-pools/) {
    if (cur_daily) daily_refresh++
    else fail(display ": step \"" cur_name "\" forces --refresh-pools outside the daily branch (rule a): " shown)
  } else if (cur_daily) {
    fail(display ": step \"" cur_name "\" runs fetchStockInfo.js without --refresh-pools on the daily branch (rule c): " shown)
  }
}
END {
  if (daily_refresh == 0) fail(display ": no daily refresh call; expected fetchStockInfo.js --refresh-pools in a step whose if: contains " daily " (rule b)")
  if (violations > 0) { printf "Found %d refresh-pools rule violation(s).\n", violations; exit 1 }
  printf "✅ refresh-pools usage complies with the rules.\n"
}
AWK

if python3 -c 'import yaml' >/dev/null 2>&1; then
  parser="python3 with PyYAML"
  records="$(python3 -c "$py_reader" "$workflow")"
else
  parser="awk step reader (PyYAML not importable)"
  records="$(awk "$awk_reader" "$workflow")"
fi
echo "refresh-pools check: $display parsed with $parser" >&2

printf '%s\n' "$records" | awk -v daily="$daily_expr" -v display="$display" "$rule_checker"
