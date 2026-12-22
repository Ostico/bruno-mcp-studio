// StrykerJS, mutation testing. Run it with `npm run mutation`, which goes through
// tools/stryker/run.sh and mutates only the lines of src/ changed since
// origin/main. A bare `stryker run` would mutate everything, which takes hours.
/** @type {import('@stryker-mutator/api/core').PartialStrykerOptions} */
export default {
  packageManager: 'npm',
  testRunner: 'jest',
  jest: {
    projectType: 'custom',
    configFile: 'tools/stryker/jest.config.mjs',
    // Only the tests that import the mutated file run against it.
    enableFindRelatedTests: true,
  },
  coverageAnalysis: 'perTest',
  // Each runner is one jest process on one core. Four fill the CI machine; one per
  // core on a larger one makes mutants time out from contention.
  concurrency: 4,
  // Otherwise a failed run leaves its copy of the project behind.
  cleanTempDir: 'always',
  // On top of 1.5 times the duration of the tests and the start-up time of the first run.
  // That run had the machine to itself; the mutant runs share it.
  timeoutMS: 30000,
  // Module-level code runs once, on import, so testing a mutant there means running
  // the whole suite again.
  ignoreStatic: true,
  // A reworded message is not behaviour a test should pin.
  mutator: { excludedMutations: ['StringLiteral'] },
  // Left out of the copy Stryker works on. The entry point is there because the jest
  // runtime cannot load it, which is why coverage leaves it out too.
  ignorePatterns: ['.*', '/dist', '/coverage', '/reports', '/docs/superpowers', '/src/index.ts'],
  // The run of the whole project publishes its score and fails for none.
  thresholds: { high: 80, low: 60, break: process.env.MUTATION_NO_BREAK ? null : 50 },
};
