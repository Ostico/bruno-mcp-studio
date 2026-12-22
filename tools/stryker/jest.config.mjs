// The unit lane of jest.config.ts as a flat configuration, for StrykerJS. Stryker
// replaces the test environment to learn which test covers which mutant, and does
// not reach into `projects`; it would also run the integration lane, which tests a
// built dist/ that holds no mutant.
//
// Importing the .ts file needs Node 22.18 or later, which strips the types.
import { fileURLToPath } from 'node:url';
import jestConfig from '../../jest.config.ts';

const unit = jestConfig.projects.find((project) => project.displayName === 'unit');

export default {
  ...unit,
  rootDir: fileURLToPath(new URL('../../', import.meta.url)),
  testRunner: fileURLToPath(new URL('./jest-circus-skip.cjs', import.meta.url)),
  // The meta tests read the repository itself, .git included, which Stryker's copy lacks.
  // The surface budget is the exception: it is the only test of surface-metrics.ts.
  testPathIgnorePatterns: ['/node_modules/', '<rootDir>/tests/unit/meta/(?!surface-budget)'],
};
