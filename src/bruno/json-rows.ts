/**
 * A JSON reader for data rows: a list of objects, one per iteration.
 *
 * A row reaches a request as text, so every value is turned into the text
 * Bruno's interpolation would insert for it under `bru run --json-file-path`:
 * `7`, `true`, `null`, and the JSON of an object or a list. A nested value is
 * also reachable by its path, `{{user.name}}` or `{{tags[0]}}`, because upstream
 * looks a placeholder up that way in the parsed row. Rows here are flat maps, so
 * the paths are written out as columns of their own.
 *
 * Refusals carry positions and kinds, never content: a row holds the credentials
 * the run is about, and the message `JSON.parse` throws quotes the text around
 * the fault.
 */
import { printParseErrorCode } from 'jsonc-parser';
import { BOM } from './csv-parser.js';
import { firstJsonSyntaxError } from './json-body.js';

function kindOf(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'a list';
  return typeof value === 'object' ? 'an object' : `a ${typeof value}`;
}

function syntaxError(text: string): Error {
  // Comments count as errors, as they do for the `JSON.parse` that refused the text.
  const first = firstJsonSyntaxError(text, { disallowComments: true });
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

/** Every path below `value`, with list positions written both as `[0]` and as `.0`. */
function* nestedPaths(
  bracketed: string,
  dotted: string,
  value: unknown,
): Generator<[string, string]> {
  if (typeof value !== 'object' || value === null) return;
  for (const [key, child] of Object.entries(value)) {
    const inBrackets = Array.isArray(value) ? `${bracketed}[${key}]` : `${bracketed}.${key}`;
    const inDots = `${dotted}.${key}`;
    const text = asText(child);
    yield [inBrackets, text];
    yield [inDots, text];
    yield* nestedPaths(inBrackets, inDots, child);
  }
}

function asText(value: unknown): string {
  return typeof value === 'object' ? JSON.stringify(value) : String(value);
}

function flatten(row: object): Record<string, string> {
  const columns = Object.entries(row);
  // The row's own columns go last: one literally named `a.b` wins over the path
  // `a.b`, as it does upstream. `fromEntries` defines each name as an own
  // property, so `__proto__` is a plain column.
  return Object.fromEntries([
    ...columns.flatMap(([name, value]) => [...nestedPaths(name, name, value)]),
    ...columns.map(([name, value]) => [name, asText(value)] as const),
  ]);
}

/** Parse a data file into rows, or throw saying what has to be repaired. */
export function parseJsonRows(text: string): Record<string, string>[] {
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

  return parsed.map((row: unknown, index) => {
    if (typeof row !== 'object' || row === null || Array.isArray(row)) {
      throw new Error(
        `row ${index + 1} is ${kindOf(row)}, not an object. `
          + 'Each row is an object whose keys name the variables.',
      );
    }
    return flatten(row);
  });
}
