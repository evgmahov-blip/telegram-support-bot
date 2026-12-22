#!/usr/bin/env bash
# Joint, exact-SHA verification of support-bot + AINOK (AINOK2 ticket gateway).
# Needs no repository credentials: both checkouts are supplied by the trusted runner (e.g. the dispatcher's
# isolated namespace). Usage:
#   scripts/ainok-cross-repo-e2e.sh <ainok-checkout> <expected-bot-sha> <expected-ainok-sha> <receipt.json>
# Mongo: TASK_MONGO_URL, or MONGOD_BIN + MONGO_TEST_ROOT (see test/mongo/global-setup.js).
# Required: AINOC_1174_TREE = the exact pinned AINOC #1174 tree (supplied by the runner, no secrets). Its pins are
# verified with AINOK spikes.runtime.workspace_support.verify_pins and tests.test_workspace_support_staff_permissions
# must run with zero skips. The receipt must be written outside both checkouts.
# Required too (jest.mongo.config.js fails at load otherwise): AINOK2_TEST_PG_BIN (initdb/pg_ctl) and psycopg, from
# the system or AINOK2_TEST_PSYCOPG_PATH (+ LD_LIBRARY_PATH for libpq), for the PG authority + relay chain test.
set -euo pipefail
ainok=$(cd "$1" && pwd -P); bot_sha=$2; ainok_sha=$3; receipt=$4
bot=$(cd "$(dirname "$0")/.." && pwd -P)
[[ -n ${AINOC_1174_TREE:-} && -d $AINOC_1174_TREE ]] || { echo "AINOC_1174_TREE (exact pinned #1174 tree) is required" >&2; exit 2; }
tree=$(cd "$AINOC_1174_TREE" && pwd -P)
receipt_dir=$(cd "$(dirname "$receipt")" && pwd -P); receipt="$receipt_dir/$(basename "$receipt")"
for dir in "$bot" "$ainok"; do
  if [[ $receipt_dir/ == "$dir"/* ]]; then echo "receipt must be outside $dir" >&2; exit 2; fi
done
for pair in "$bot:$bot_sha" "$ainok:$ainok_sha"; do
  dir=${pair%%:*}; want=${pair##*:}
  [[ $want =~ ^[0-9a-f]{40}$ ]] || { echo "expected full SHA for $dir" >&2; exit 2; }
  [[ $(git -C "$dir" rev-parse HEAD) == "$want" ]] || { echo "SHA mismatch in $dir" >&2; exit 3; }
  # Clean means no tracked changes and no untracked (non-ignored) files either.
  [[ -z $(git -C "$dir" status --porcelain --untracked-files=all) ]] || { echo "changes or untracked files in $dir" >&2; exit 3; }
done
vector_bot=$(sha256sum "$bot/test/fixtures/support-ticket-gateway-v1.json" | cut -d' ' -f1)
vector_ainok=$(sha256sum "$ainok/tests/fixtures/support-ticket-gateway-v1.json" | cut -d' ' -f1)
[[ $vector_bot == "$vector_ainok" ]] || { echo "contract vector differs" >&2; exit 4; }
[[ -f "$ainok/tests/local_support_conclusion_e2e_driver.py" ]] || { echo "AINOK native conclusion driver missing" >&2; exit 4; }
log=$(mktemp); trap 'rm -f "$log" "$log.json" "$log.staff.json"' EXIT
mongo_status=0 ainok_status=0 pins_status=0 staff_status=0
# Pinned #1174 sources, byte for byte, through the existing AINOK verifier (exit 78 = mismatch).
(cd "$ainok" && PYTHONPATH=src python3 -B -c 'import sys; from pathlib import Path
from spikes.runtime import workspace_support as ws
ws.verify_pins(Path(sys.argv[1]))' "$tree") || pins_status=$?
# Real staff-permission extension test against that tree; counts are recorded, skips are failures.
(cd "$ainok" && AINOC_1174_TREE="$tree" PYTHONPATH=src:tests python3 -B -c 'import json, sys, unittest
suite = unittest.defaultTestLoader.loadTestsFromName("tests.test_workspace_support_staff_permissions")
r = unittest.TextTestRunner(stream=sys.stderr, verbosity=1).run(suite)
failed = len(r.failures) + len(r.errors) + len(r.unexpectedSuccesses)
json.dump({"total": r.testsRun, "passed": r.testsRun - failed - len(r.skipped) - len(r.expectedFailures),
  "failed": failed, "skipped": len(r.skipped) + len(r.expectedFailures)}, open(sys.argv[1], "w"))
sys.exit(0 if r.wasSuccessful() and not r.skipped and not r.expectedFailures and r.testsRun > 0 else 1)' "$log.staff.json") || staff_status=$?
# All paired Mongo suites (jest.mongo.config.js selects the native one only when both copies are set); no skips allowed.
(cd "$bot" && AINOK_COPY="$ainok" AINOK_CONCLUSION_COPY="$ainok" AINOK_E2E_REQUIRED=1 \
  npm run --silent test:mongo -- --json --outputFile="$log.json") || mongo_status=$?
(cd "$ainok" && SUPPORT_BOT_COPY="$bot" PYTHONPATH=src python3 -m unittest \
  tests.test_support_tickets tests.test_organization_private_binding) || ainok_status=$?
node -e '
const [file, out, bot, botSha, ainokSha, vector, mongoStatus, ainokStatus, pinsStatus, staffStatus, staffFile] = process.argv.slice(1);
const fs = require("fs");
let r = { testResults: [], success: false, numPendingTests: -1, numTodoTests: -1 };
try { r = JSON.parse(fs.readFileSync(file, "utf8")); } catch {}
let staff = null;
try { staff = JSON.parse(fs.readFileSync(staffFile, "utf8")); } catch {}
const count = (t, s) => t.assertionResults.filter((a) => a.status === s).length;
const perSuite = Object.fromEntries(r.testResults.map((t) => [require("path").relative(bot, t.name), {
  passed: count(t, "passed"), failed: count(t, "failed"), skipped: count(t, "pending") + count(t, "skipped") + count(t, "todo"),
  total: t.assertionResults.length, status: t.status }]));
const suites = r.testResults.map((t) => require("path").relative(bot, t.name)).sort();
// Independent manifest of the paired suites. A missing file or an empty suite still fails acceptance.
const expected = [
  "test/mongo/ainok-local-conclusion.mongo.test.ts",
  "test/mongo/ainok-private-result-view.mongo.test.ts",
  "test/mongo/ainok-retained-result-view.mongo.test.ts",
  "test/mongo/ainok-telegram-handoff.mongo.test.ts",
  "test/mongo/ainok-ticket-gateway.mongo.test.ts",
  "test/mongo/default-service-team.mongo.test.ts",
  "test/mongo/ticket-client-link.mongo.test.ts",
  "test/mongo/ticket-organization.mongo.test.ts",
].sort();
const receipt = { schema: "ainok-support-cross-repo-e2e-v1", bot_sha: botSha, ainok_sha: ainokSha, contract_vector_sha256: vector,
  mongo: { suites, per_suite: perSuite, passed: r.numPassedTests, failed: r.numFailedTests, skipped: r.numPendingTests,
    total: r.numTotalTests },
  mongo_exit: Number(mongoStatus), ainok_unittest_exit: Number(ainokStatus),
  ainoc_1174: { pins: pinsStatus === "0" ? "verified" : pinsStatus === "78" ? "mismatch" : "error", pins_exit: Number(pinsStatus),
    staff_permissions: staff, staff_permissions_exit: Number(staffStatus) },
  ok: mongoStatus === "0" && ainokStatus === "0" && r.success && r.numPendingTests === 0 && r.numTodoTests === 0
    && JSON.stringify(suites) === JSON.stringify(expected)
    && expected.every((s) => perSuite[s] && perSuite[s].failed === 0 && perSuite[s].skipped === 0 && perSuite[s].passed > 0)
    && pinsStatus === "0" && staffStatus === "0" && !!staff && staff.failed === 0 && staff.skipped === 0 && staff.passed > 0 };
fs.writeFileSync(out, JSON.stringify(receipt, null, 2) + "\n");
console.log(JSON.stringify(receipt));
process.exit(receipt.ok ? 0 : 1);
' "$log.json" "$receipt" "$bot" "$bot_sha" "$ainok_sha" "$vector_bot" "$mongo_status" "$ainok_status" \
  "$pins_status" "$staff_status" "$log.staff.json"
