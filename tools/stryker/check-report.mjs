// Fails when a mutation report cannot be trusted: `node check-report.mjs <report.json>`.
//
// Stryker leaves a mutant whose run ended in an error out of the score, and counts one whose
// run went past the time limit as caught. Many of either mean a broken or overloaded
// machine, not good tests, and the score still looks high.
import { readFileSync } from 'node:fs';

const TOLERATED_SHARE = 0.05;
// A real endless loop runs out of time too, and a small change can hold one or two.
const TOLERATED_TIMEOUTS = 2;

const { files } = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const mutants = Object.values(files).flatMap((file) => file.mutants);
const count = (...names) => mutants.filter(({ status }) => names.includes(status)).length;

// A mutant in code that runs on import can make the import throw. That is the tests noticing
// it, not a broken run, unless the test runner itself crashed.
const errors = mutants.filter(({ status, static: onImport, statusReason = '' }) =>
  status === 'Pending' || status === 'CompileError'
  || (status === 'RuntimeError' && (!onImport || statusReason.startsWith('Test runner crashed')))).length;
// Stryker names a reason when it stopped a loop by counting its passes, and none when the
// clock ran out.
const outOfTime = mutants.filter(({ status, statusReason }) => status === 'Timeout' && !statusReason).length;

const scored = count('Killed', 'Timeout', 'Survived', 'NoCoverage');
const tolerated = TOLERATED_SHARE * (scored + errors);
const problems = [];
if (errors > tolerated) problems.push(`${errors} ended in an error`);
if (outOfTime > Math.max(TOLERATED_TIMEOUTS, tolerated)) problems.push(`${outOfTime} ran out of time`);

if (problems.length > 0) {
  console.error(`check-report: of ${scored + errors} mutants tested, ${problems.join(' and ')}, so the score is not reliable`);
  process.exit(1);
}
if (scored === 0) {
  console.log(`No mutant was scored (${count('Ignored')} ignored, ${count('RuntimeError')} broke an import): this says little about the tests of this change.`);
}
