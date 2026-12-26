/**
 * Which credentials a `.bru` file can hold.
 *
 * Bruno writes most fields of an auth block as they are, one line each. Only the
 * OAuth1 private key and the value of an extra oauth2 parameter have a form for
 * several lines, a block between two lines of `'''`.
 */
import { BrunoError } from './types.js';

const QUOTES = "'''";

/**
 * Whether `'''` at the start of a value opens a block. For Bruno's reader it does
 * when another `'''` follows, in the value or in what the file has after it.
 */
function opensBlock(value: string, file: string | undefined): boolean {
  const text = value.trim();
  if (!text.startsWith(QUOTES)) return false;
  if (file === undefined) return true;
  // The same text can be in a header, which the file has before its auth, or in the
  // description of a parameter, which has no colon in front of it.
  const start = file.indexOf(`: ${text}`, file.search(/^auth:/m));
  return file.includes(QUOTES, start + 2 + QUOTES.length);
}

/** Why the text would not come back from the file, or undefined when it would. */
function problem(name: string, value: string, canBeBlock: boolean, file?: string): string | undefined {
  if (opensBlock(value, file)) return `${name} starts with ${QUOTES}`;
  // Bruno trims every value. A password is the one where the spaces can count.
  if (name === 'password' && value !== value.trim()) return `${name} starts or ends with a space`;
  if (!/[\r\n]/.test(value)) return undefined;
  if (!canBeBlock) return `${name} has a line break in it`;
  return value.includes(QUOTES) ? `${name} has both a line break and ${QUOTES} in it` : undefined;
}

/**
 * Refuses a credential that Bruno would read back as something else, or that
 * would leave a file nobody can parse. The error names the field and never shows
 * its value.
 *
 * `file` is the text about to be written. Without it the rest of the file is not
 * known, and a value that could be a problem in some file is refused.
 */
export function assertFitsBru(fields: object, file?: string, inParameter = false): void {
  for (const [name, value] of Object.entries(fields)) {
    // Bruno has its own escapes for the description and the annotations of a parameter.
    if (inParameter && (name === 'description' || name === 'annotations')) continue;
    if (typeof value === 'object' && value !== null) {
      assertFitsBru(value, file, inParameter || name === 'additionalParameters');
    } else if (typeof value === 'string') {
      const found = problem(name, value, name === 'privateKey' || (inParameter && name === 'value'), file);
      if (found) throw new BrunoError(`${found}, which a .bru file cannot hold`, 'VALIDATION_ERROR');
      if (inParameter && name === 'name' && (value.startsWith('~') || value.includes('\t'))) {
        throw new BrunoError('a .bru file cannot hold a parameter name with a tab, or with ~ in front', 'VALIDATION_ERROR');
      }
    }
  }
}
