#!/usr/bin/env bash
# Joint, exact-SHA verification of support-bot + AINOK (AINOK2 ticket gateway).
# Needs no repository credentials: both checkouts are supplied by the trusted runner (e.g. the dispatcher's
# isolated namespace). Usage:
#   scripts/ainok-cross-repo-e2e.sh <ainok-checkout> <expected-bot-sha> <expected-ainok-sha> <receipt.json>
# Mongo: TASK_MONGO_URL, or MONGOD_BIN + MONGO_TEST_ROOT (see test/mongo/global-setup.js).
set -euo pipefail
ainok=$(cd "$1" && pwd -P); bot_sha=$2; ainok_sha=$3; receipt=$4
bot=$(cd "$(dirname "$0")/.." && pwd -P)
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
log=$(mktemp); trap 'rm -f "$log" "$log.json"' EXIT
mongo_status=0 ainok_status=0
# Both Mongo suites (jest.mongo.config.js selects the native one only when both copies are set); no skips allowed.
(cd "$bot" && AINOK_COPY="$ainok" AINOK_CONCLUSION_COPY="$ainok" AINOK_E2E_REQUIRED=1 \
  npm run --silent test:mongo -- --json --outputFile="$log.json") || mongo_status=$?
(cd "$ainok" && SUPPORT_BOT_COPY="$bot" PYTHONPATH=src python3 -m unittest \
  tests.test_support_tickets tests.test_organization_private_binding) || ainok_status=$?
node -e '
const [file, out, bot, botSha, ainokSha, vector, mongoStatus, ainokStatus] = process.argv.slice(1);
const r = JSON.parse(require("fs").readFileSync(file, "utf8"));
const suites = r.testResults.map((t) => require("path").relative(bot, t.name)).sort();
const expected = ["test/mongo/ainok-local-conclusion.mongo.test.ts", "test/mongo/ainok-ticket-gateway.mongo.test.ts"];
const receipt = { schema: "ainok-support-cross-repo-e2e-v1", bot_sha: botSha, ainok_sha: ainokSha, contract_vector_sha256: vector,
  mongo: { suites, passed: r.numPassedTests, failed: r.numFailedTests, skipped: r.numPendingTests, total: r.numTotalTests },
  mongo_exit: Number(mongoStatus), ainok_unittest_exit: Number(ainokStatus),
  ok: mongoStatus === "0" && ainokStatus === "0" && r.success && r.numPendingTests === 0 && r.numTodoTests === 0
    && JSON.stringify(suites) === JSON.stringify(expected) };
require("fs").writeFileSync(out, JSON.stringify(receipt, null, 2) + "\n");
console.log(JSON.stringify(receipt));
process.exit(receipt.ok ? 0 : 1);
' "$log.json" "$receipt" "$bot" "$bot_sha" "$ainok_sha" "$vector_bot" "$mongo_status" "$ainok_status"
