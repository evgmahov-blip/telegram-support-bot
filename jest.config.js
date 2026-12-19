module.exports = {
    preset: 'ts-jest',
    testEnvironment: 'node',
    transformIgnorePatterns: ['/node_modules/'],
    // Real-MongoDB integration runs only via `npm run test:mongo` (jest.mongo.config.js).
    testPathIgnorePatterns: ['/node_modules/', '<rootDir>/test/mongo/'],
    setupFiles: ['<rootDir>/jest.setup.js', '<rootDir>/test/mocks.ts'],
    testTimeout: 10000,
};
