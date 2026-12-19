// Real MongoDB integration suite. Requires MONGOD_BIN and MONGO_TEST_ROOT (a private
// directory for the temporary dbpath). mongod binds only to 127.0.0.1 on a free port.
module.exports = {
    preset: 'ts-jest',
    testEnvironment: 'node',
    transformIgnorePatterns: ['/node_modules/'],
    testMatch: ['<rootDir>/test/mongo/**/*.mongo.test.ts'],
    setupFiles: ['<rootDir>/jest.setup.js'],
    globalSetup: '<rootDir>/test/mongo/global-setup.js',
    globalTeardown: '<rootDir>/test/mongo/global-teardown.js',
    testTimeout: 60000,
};
