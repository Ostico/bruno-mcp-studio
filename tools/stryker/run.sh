#!/usr/bin/env bash
# Runs stryker.sh, which mutates the changed lines of src/, and settles what the exit code
# of Stryker gets wrong. Every doubtful case fails, so a broken setup cannot pass.
#
# Stryker fails, and this passes: no test reaches the change and it holds nothing to mutate,
# such as an edit to a file of types. When it does hold mutants, the code is untested and
# the failure stands. Stryker's allowEmpty option would pass both. A string literal counts
# as a mutant here, although the config excludes it, so an untested file of strings fails.
#
# Stryker passes, and this fails: a mutant ended in an error, usually a crashed test runner.
# Stryker leaves it out of the score, and a score with nothing in it passes any threshold.
# The same goes for a change that matched no file.
set -uo pipefail
cd "$(git rev-parse --show-toplevel)" || exit 1

export MUTATION_BASE="${MUTATION_BASE:-origin/main}"
report=reports/mutation/mutation.json

# Test-Guard reads a missing report as a failed run, so a pass always leaves one.
nothing_to_mutate() {
    echo "$1: nothing to mutate."
    mkdir -p "$(dirname "$report")"
    echo '{"schemaVersion": "2", "thresholds": {"high": 80, "low": 60}, "files": {}}' > "$report"
    exit 0
}

merge_base="$(git merge-base "$MUTATION_BASE" HEAD)" || exit 1
changed="$(git diff --no-renames --numstat "$merge_base" -- src | awk -F '\t' '$1 != "0" { print $3 }')" || exit 1

command=(tools/stryker/stryker.sh)
# stryker.config.mjs leaves the entry point out, and with no file left Stryker would run
# every test for nothing.
if [[ -z "$changed" || "$changed" == 'src/index.ts' ]]; then
    rm -f -- "$report"
    if git diff --quiet "$merge_base" -- \
        stryker.config.mjs tools/stryker jest.config.ts package.json package-lock.json; then
        nothing_to_mutate "No line of src/ to mutate was added since $MUTATION_BASE"
    fi
    # Without this, a change that breaks the setup would show on the next pull request.
    echo "Only the setup changed: trying it on src/tools/surface-metrics.ts."
    command=(node_modules/.bin/stryker run --mutate src/tools/surface-metrics.ts
        --reporters "${STRYKER_REPORTERS:-json,clear-text}")
fi

log="$(mktemp)" || exit 1
trap 'rm -f -- "$log"' EXIT

"${command[@]}" "$@" 2>&1 | tee "$log"
status="${PIPESTATUS[0]}"

if ((status != 0)); then
    if grep -q 'No tests were executed' "$log" \
        && grep -Eq 'Instrumented [1-9][0-9]* source file\(s\) with 0 mutant\(s\)' "$log"; then
        nothing_to_mutate "The changed lines hold no code a mutation could break"
    fi
    exit "$status"
fi

if ! grep -Eq 'Instrumented [1-9][0-9]* source file\(s\)' "$log"; then
    echo "run.sh: Stryker matched none of the changed files; see ignorePatterns in stryker.config.mjs" >&2
    exit 1
fi

if ! node - "$report" <<'JS'
const { readFileSync } = require('node:fs');
const { files } = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const mutants = Object.values(files).flatMap((file) => file.mutants);
const count = (...names) => mutants.filter(({ status }) => names.includes(status)).length;

// A mutant in code that runs on import can make the import throw. That is the tests noticing
// it, not a broken run, unless the test runner itself crashed.
const broken = mutants.filter(({ status, static: onImport, statusReason = '' }) =>
  status === 'Pending' || status === 'CompileError'
  || (status === 'RuntimeError' && (!onImport || statusReason.startsWith('Test runner crashed'))));
if (broken.length > 0) {
  console.error(`run.sh: ${broken.length} mutant(s) ended in an error, so the score is not reliable`);
  process.exit(1);
}
if (count('Killed', 'Timeout', 'Survived', 'NoCoverage') === 0) {
  console.log(`No mutant was scored (${count('Ignored')} ignored, ${count('RuntimeError')} broke an import): this says little about the tests of this change.`);
}
JS
then
    # Test-Guard leaves errors out of the score too, so it must not judge this report.
    mv -f -- "$report" "${report%.json}.unreliable.json"
    exit 1
fi
