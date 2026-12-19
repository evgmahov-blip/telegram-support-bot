// Real MongoDB integration suite. Requires MONGOD_BIN and MONGO_TEST_ROOT (a private
// directory for the temporary dbpath). mongod binds only to 127.0.0.1 on a free port.
//
// Standard CI (no second checkout): only the backend gateway suite.
// Paired cross-repo run (scripts/ainok-cross-repo-e2e.sh sets AINOK_COPY and AINOK_CONCLUSION_COPY):
// the gateway suite plus the native AINOK2 run_local_conclusion suite, which needs the AINOK checkout.
const GATEWAY = '<rootDir>/test/mongo/ainok-ticket-gateway.mongo.test.ts';
const NATIVE_CONCLUSION = '<rootDir>/test/mongo/ainok-local-conclusion.mongo.test.ts';
const paired = Boolean(process.env.AINOK_COPY && process.env.AINOK_CONCLUSION_COPY);
// A required paired run (AINOK_E2E_REQUIRED=1) must not silently drop the native suite: fail at config load.
if (process.env.AINOK_E2E_REQUIRED === '1' && !paired) {
    throw new Error('AINOK_E2E_REQUIRED=1 needs both AINOK_COPY and AINOK_CONCLUSION_COPY');
}
// Recorded in the run log either way.
process.stderr.write(`test:mongo: native AINOK2 conclusion suite ${paired ? 'included' : 'excluded (not a paired run)'}\n`);

module.exports = {
    preset: 'ts-jest',
    testEnvironment: 'node',
    transformIgnorePatterns: ['/node_modules/'],
    testMatch: paired ? [GATEWAY, NATIVE_CONCLUSION] : [GATEWAY],
    setupFiles: ['<rootDir>/jest.setup.js'],
    globalSetup: '<rootDir>/test/mongo/global-setup.js',
    globalTeardown: '<rootDir>/test/mongo/global-teardown.js',
    testTimeout: 60000,
};
