// The jest-circus test runner, minus the test files that cannot matter to a mutant.
//
// Stryker knows which tests reach a mutant, but its jest plugin passes them on by name only.
// Jest then loads every test file that imports the mutated one, about 90 here for a central
// module, to run the tests of a few. On a CI machine the loading alone went past the time
// limit, and Stryker counts a run that is out of time as a mutant the tests caught.
//
// The initial run has no name filter: it records the test names of each file. A mutant run
// then skips a file when no recorded name matches the filter, and every file that comes
// after a failed one, because one failure settles the mutant. A file with no record is run.
//
// Stryker accepts a runner for its coverage analysis only with "jest-circus" in the path.
const { createHash } = require('node:crypto');
const { mkdirSync, readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const circus = require('jest-circus/runner');

let settledMutant;

function skipped(testPath) {
  const now = Date.now();
  return {
    leaks: false,
    numFailingTests: 0,
    numPassingTests: 0,
    numPendingTests: 1,
    numTodoTests: 0,
    openHandles: [],
    perfStats: { start: now, end: now, runtime: 0, slow: false },
    skipped: false,
    snapshot: {
      added: 0, fileDeleted: false, matched: 0, unchecked: 0, uncheckedKeys: [], unmatched: 0, updated: 0,
    },
    testFilePath: testPath,
    // Jest reports a file without any test as an error.
    testResults: [{
      ancestorTitles: [],
      duration: null,
      failureDetails: [],
      failureMessages: [],
      fullName: `skipped file ${testPath}`,
      invocations: 0,
      location: null,
      numPassingAsserts: 0,
      retryReasons: [],
      status: 'pending',
      title: `skipped file ${testPath}`,
    }],
  };
}

function recordedNames(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
}

module.exports = async function run(globalConfig, config, environment, runtime, testPath, sendMessage) {
  // Under Stryker, rootDir is its copy of the project, which goes away with the run. Jest
  // started by hand with this configuration writes to the repository instead; git ignores it.
  const folder = join(config.rootDir, '.stryker-test-names');
  const record = join(folder, `${createHash('sha256').update(testPath).digest('hex')}.json`);
  const mutant = process.env.__STRYKER_ACTIVE_MUTANT__;
  const filter = globalConfig.testNamePattern;

  if (mutant !== undefined) {
    if (settledMutant === mutant) return skipped(testPath);
    const names = filter ? recordedNames(record) : undefined;
    const pattern = names && new RegExp(filter, 'i');
    if (names && !names.some((name) => pattern.test(name))) return skipped(testPath);
  }

  const result = await circus(globalConfig, config, environment, runtime, testPath, sendMessage);
  if (mutant !== undefined) {
    if (result.numFailingTests > 0) settledMutant = mutant;
  } else if (!filter && !result.testExecError) {
    mkdirSync(folder, { recursive: true });
    writeFileSync(record, JSON.stringify(result.testResults.map(({ fullName }) => fullName)));
  }
  return result;
};
