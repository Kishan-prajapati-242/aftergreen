#!/bin/sh
# Runs the three context methods on every LogDx-CI case, one after another,
# then selection v2 a second time on the tuning cases, as a noise estimate.
#
#   rag/scripts/run-methods.sh STAMP
#
# The runs are named <method>-STAMP and aftergreen-select-v2-noise-STAMP.
# Rerunning with the same STAMP resumes them.
set -u
cd "$(dirname "$0")/.." || exit 1
stamp=${1:?usage: run-methods.sh STAMP}
status=0
for m in aftergreen-tail aftergreen-select-v1 aftergreen-select-v2; do
  echo "=== $m $(date)"
  node cli/run-logdx.ts --method "$m" --run "$m-$stamp" || { echo "=== $m failed with status $?"; status=1; }
done
echo "=== aftergreen-select-v2 noise run $(date)"
node cli/run-logdx.ts --method aftergreen-select-v2 --split tuning --run "aftergreen-select-v2-noise-$stamp" || { echo "=== noise run failed with status $?"; status=1; }
echo "=== finished $(date), status $status"
exit $status
