const buildConfig = require("../../jest.base.config")

// The mixed-versions/state-sharing group exercises the built bundles and
// asserts on the shared `__mobxGlobals` instance count across two bundles.
// The base test setup preloads the TypeScript sources of MobX, which would
// register one extra global instance and skew those counts, so this project
// runs without that setup.
module.exports = buildConfig(__dirname, {
    testRegex: "__tests__/mixed-versions/.*\\.(t|j)sx?$",
    setupFilesAfterEnv: []
})
