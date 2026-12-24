// Real MongoDB integration suite. Requires MONGOD_BIN and MONGO_TEST_ROOT (a private
// directory for the temporary dbpath). mongod binds only to 127.0.0.1 on a free port.
//
// Standard CI (no second checkout): only the backend gateway suite.
// Paired cross-repo run (scripts/ainok-cross-repo-e2e.sh sets AINOK_COPY and AINOK_CONCLUSION_COPY):
// the gateway suite plus the native AINOK2 run_local_conclusion suite, which needs the AINOK checkout.
const GATEWAY = '<rootDir>/test/mongo/ainok-ticket-gateway.mongo.test.ts';
const TICKET_ORGANIZATION = '<rootDir>/test/mongo/ticket-organization.mongo.test.ts';
const TICKET_CLIENT_LINK = '<rootDir>/test/mongo/ticket-client-link.mongo.test.ts';
const DEFAULT_SERVICE_TEAM = '<rootDir>/test/mongo/default-service-team.mongo.test.ts';
const TELEGRAM_HANDOFF = '<rootDir>/test/mongo/ainok-telegram-handoff.mongo.test.ts';
const PRIVATE_RESULT = '<rootDir>/test/mongo/ainok-private-result-view.mongo.test.ts';
const RETAINED_RESULT = '<rootDir>/test/mongo/ainok-retained-result-view.mongo.test.ts';
const NATIVE_CONCLUSION = '<rootDir>/test/mongo/ainok-local-conclusion.mongo.test.ts';
const ORGANIZATION_REGISTRATION = '<rootDir>/test/mongo/organization-registration-route.mongo.test.ts';
const paired = Boolean(process.env.AINOK_COPY && process.env.AINOK_CONCLUSION_COPY);
// A required paired run (AINOK_E2E_REQUIRED=1) must not silently drop the native suite: fail at config load.
if (process.env.AINOK_E2E_REQUIRED === '1' && !paired) {
    throw new Error('AINOK_E2E_REQUIRED=1 needs both AINOK_COPY and AINOK_CONCLUSION_COPY');
}
// The production model chain inside the native suite (host v2 -> PG authority -> relay) needs a disposable PostgreSQL.
// Required paired runs (AINOK_E2E_REQUIRED=1, or AINOK2_REQUIRE_PG_TESTS=1) must not skip it: fail at config load.
const pgChain = paired && Boolean(process.env.AINOK2_TEST_PG_BIN);
if (paired && !pgChain && (process.env.AINOK_E2E_REQUIRED === '1' || process.env.AINOK2_REQUIRE_PG_TESTS === '1')) {
    throw new Error('a required paired run needs AINOK2_TEST_PG_BIN (and psycopg via AINOK2_TEST_PSYCOPG_PATH or the system)');
}
// Recorded in the run log either way.
process.stderr.write(`test:mongo: native AINOK2 conclusion suite ${paired ? 'included' : 'excluded (not a paired run)'}\n`);
if (paired) process.stderr.write(`test:mongo: PG authority + relay chain ${pgChain ? 'included' : 'skipped (no AINOK2_TEST_PG_BIN)'}\n`);

module.exports = {
    preset: 'ts-jest',
    testEnvironment: 'node',
    transformIgnorePatterns: ['/node_modules/'],
    testMatch: paired ? [GATEWAY, TICKET_ORGANIZATION, TICKET_CLIENT_LINK, DEFAULT_SERVICE_TEAM, PRIVATE_RESULT, RETAINED_RESULT, TELEGRAM_HANDOFF, ORGANIZATION_REGISTRATION, NATIVE_CONCLUSION] : [GATEWAY, TICKET_ORGANIZATION, TICKET_CLIENT_LINK, DEFAULT_SERVICE_TEAM, PRIVATE_RESULT, RETAINED_RESULT, TELEGRAM_HANDOFF, ORGANIZATION_REGISTRATION],
    setupFiles: ['<rootDir>/jest.setup.js'],
    globalSetup: '<rootDir>/test/mongo/global-setup.js',
    globalTeardown: '<rootDir>/test/mongo/global-teardown.js',
    testTimeout: 60000,
};
