/**
 * A JSON reader for data rows: a list of objects, one per iteration.
 *
 * A scalar becomes the text Bruno's interpolation inserts for it: `7`, `true`,
 * `null`. An object or a list is kept, so `{{user.name}}` can be read from it.
 *
 * Refusals carry positions and kinds, never content: a row holds the credentials
 * the run is about, and the message `JSON.parse` throws quotes the text around
 * the fault.
 */
import { printParseErrorCode } from 'jsonc-parser';
import { BOM } from './csv-parser.js';
import { firstJsonSyntaxError } from './json-body.js';
import { nameFault } from './runtime-variables.js';
import { asText, type DataRow } from './variable-scope.js';

function kindOf(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'a list';
  return typeof value === 'object' ? 'an object' : `a ${typeof value}`;
}

function syntaxError(text: string): Error {
  // Comments count as errors, as they do for the `JSON.parse` that refused the text.
  const first = firstJsonSyntaxError(text, { disallowComments: true });
  // Only if the two parsers ever disagree.
  if (first === undefined) {
    return new Error('the file is not valid JSON.');
  }
  const before = text.slice(0, first.offset).split(/\r\n|\r|\n/);
  const line = before.length;
  const column = before[line - 1]!.length + 1;
  return new Error(
    `Line ${line}, column ${column}: the file is not valid JSON (${printParseErrorCode(first.error)}).`,
  );
}

/** Parse a data file into rows, or throw saying what has to be repaired. */
export function parseJsonRows(text: string): DataRow[] {
  const source = text.replace(BOM, '');

  let parsed: unknown;
  try {
    parsed = JSON.parse(source);
  } catch {
    throw syntaxError(source);
  }

  if (!Array.isArray(parsed)) {
    throw new Error(
      `the file holds ${kindOf(parsed)}, not a list of rows. `
        + 'Write a list of objects, one per iteration: [{"user": "alice"}, {"user": "bob"}].',
    );
  }
  if (parsed.length === 0) {
    throw new Error('the list is empty, so there are no rows of values to run with.');
  }

  return parsed.map((row: unknown, index): DataRow => {
    if (typeof row !== 'object' || row === null || Array.isArray(row)) {
      throw new Error(
        `row ${index + 1} is ${kindOf(row)}, not an object. `
          + 'Each row is an object whose keys name the variables.',
      );
    }
    // `fromEntries` defines each name as an own property, so `__proto__` is a plain column.
    return Object.fromEntries(Object.entries(row).map(([name, value]) => {
      // The names of inline and CSV rows are checked too: a value nothing can
      // reference leaves the request running with a weaker layer's value.
      const fault = nameFault(name);
      if (fault !== null) {
        throw new Error(`row ${index + 1} has a variable that cannot be used: ${fault}.`);
      }
      return [name, typeof value === 'object' && value !== null ? value : asText(value)];
    }));
  });
}
