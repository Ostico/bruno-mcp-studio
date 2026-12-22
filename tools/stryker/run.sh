#!/usr/bin/env bash
# Runs stryker.sh, which mutates the changed lines of src/, and settles what the exit code
# of Stryker gets wrong. Every doubtful case fails, so a broken setup cannot pass.
#
# Stryker fails, and this passes: no test reaches the change and it holds nothing to mutate,
# such as an edit to a file of types. When it does hold mutants, the code is untested and
# the failure stands. Stryker's allowEmpty option would pass both. A string literal counts
# as a mutant here, although the config excludes it, so an untested file of strings fails.
#
# Stryker passes, and this fails: too many mutants ended in an error or ran out of time (see
# check-report.mjs), or the change matched no file.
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

# Test-Guard scores errors and timeouts as Stryker does, so it must not get such a report.
reject_unreliable_report() {
    node tools/stryker/check-report.mjs "$report" && return 0
    mv -f -- "$report" "${report%.json}.unreliable.json"
    return 1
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
    # Below the break threshold Stryker fails but still leaves a report.
    [[ ! -f "$report" ]] || reject_unreliable_report
    exit "$status"
fi

if ! grep -Eq 'Instrumented [1-9][0-9]* source file\(s\)' "$log"; then
    echo "run.sh: Stryker matched none of the changed files; see ignorePatterns in stryker.config.mjs" >&2
    exit 1
fi

reject_unreliable_report || exit 1
