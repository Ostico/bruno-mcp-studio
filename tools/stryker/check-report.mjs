// Fails when a mutation report cannot be trusted: `node check-report.mjs <report.json>`.
//
// Stryker leaves a mutant whose run ended in an error out of the score, and counts one whose
// run went past the time limit as caught. Many of either mean a broken or overloaded
// machine, not good tests, and the score still looks high.
//
// It names the mutants it holds against a report. A small change can fail here for a sound
// reason, such as a mutant that really loops for ever, and only a reader can tell.
import { readFileSync } from 'node:fs';

const TOLERATED_SHARE = 0.05;
// A real endless loop runs out of time too, and a small change can hold one or two. They
// must not be most of the mutants the tests reached, though, which is what Test-Guard scores.
const TOLERATED_TIMEOUTS = 2;
const TOLERATED_TIMEOUT_SHARE = 0.5;
const LISTED = 20;

const { files } = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const mutants = Object.entries(files).flatMap(([file, { mutants: found }]) =>
  found.map((mutant) => ({ file, ...mutant })));
const count = (...names) => mutants.filter(({ status }) => names.includes(status)).length;

// A mutant in code that runs on import can make the import throw. That is the tests noticing
// it, not a broken run, unless the test runner itself crashed.
const errors = mutants.filter(({ status, static: onImport, statusReason = '' }) =>
  status === 'Pending' || status === 'CompileError'
  || (status === 'RuntimeError' && (!onImport || statusReason.startsWith('Test runner crashed'))));
// Stryker names a reason when it stopped a loop by counting its passes, and none when the
// clock ran out.
const outOfTime = mutants.filter(({ status, statusReason }) => status === 'Timeout' && !statusReason);

const scored = count('Killed', 'Timeout', 'Survived', 'NoCoverage');
const tested = scored + errors.length;
const tolerated = TOLERATED_SHARE * tested;
const unreliable = errors.length > tolerated
  || outOfTime.length > Math.max(TOLERATED_TIMEOUTS, tolerated)
  || outOfTime.length > TOLERATED_TIMEOUT_SHARE * (scored - count('NoCoverage'));

if (errors.length + outOfTime.length > 0) {
  const verdict = unreliable ? 'the score is not reliable' : 'few enough to trust the score';
  console.log(`check-report: of ${tested} mutants tested, ${errors.length} ended in an error and ${outOfTime.length} ran out of time: ${verdict}`);
  const listed = [...errors, ...outOfTime];
  for (const { file, location, mutatorName, status, statusReason } of listed.slice(0, LISTED)) {
    const [reason] = (statusReason || 'out of time').split('\n');
    console.log(`check-report:   ${file}:${location.start.line} ${mutatorName} ${status}: ${reason.slice(0, 200)}`);
  }
  if (listed.length > LISTED) console.log(`check-report:   and ${listed.length - LISTED} more`);
}
if (unreliable) process.exit(1);
if (scored === 0) {
  console.log(`No mutant was scored (${count('Ignored')} ignored, ${count('RuntimeError')} broke an import): this says little about the tests of this change.`);
}
