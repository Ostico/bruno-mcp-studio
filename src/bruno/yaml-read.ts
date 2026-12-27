/**
 * Reading a YAML file without changing the values in it.
 */
import { randomUUID } from 'node:crypto';

import { parseDocument, visit, isCollection, isPair, isScalar, type Node, type Document, type Pair } from 'yaml';

/** The fields Bruno counts with. Their value is a number however it is written. */
const COUNTED = [
  'info.seq', 'meta.seq', 'settings.timeout', 'settings.maxRedirects', 'settings.keepAliveInterval',
];

type Ancestors = readonly (Document | Node | Pair)[];

function nameOf(pair: Pair): unknown {
  return isScalar(pair.key) ? pair.key.value : undefined;
}

/** Whether a value at this place is one of the fields Bruno counts with. */
function isCounted(path: Ancestors): boolean {
  return COUNTED.includes(path.filter(isPair).map(nameOf).join('.'));
}

/** Whether a value in a collection with an anchor is a counted field where that collection is used. */
function canBeCounted(path: Ancestors): boolean {
  const pair = path.filter(isPair).at(-1);
  if (!pair) return false;
  const field = nameOf(pair);
  return COUNTED.some((counted) => counted.endsWith(`.${field}`))
    && path.some((part) => isCollection(part) && part.anchor !== undefined);
}

/**
 * Stands in front of a number kept as the file spells it. Random, so that no file
 * has it as a text, and short, because an error message quotes only the start of a
 * value.
 */
const SPELLED = `\uE000${randomUUID().slice(0, 8)}\uE001`;

const JSON_NUMBER = /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?$/;

/**
 * The parsed document. A file that is not valid YAML throws the error of the
 * library.
 *
 * At its default level the library prints a warning with the source line in it,
 * and here that line can hold a credential.
 */
function parsed(content: string): Document {
  const document = parseDocument(content, { logLevel: 'error' });
  if (document.errors.length > 0) throw document.errors[0];
  return document;
}

/** The plain value of a YAML text. An unquoted `0123` is the number 123, as it is for Bruno. */
export function parseYamlText(content: string): unknown {
  return parsed(content).toJS();
}

/**
 * The value of a YAML text that is about to be written back.
 *
 * An edit rewrites the whole file, and a number that JavaScript spells another
 * way (`0123`, `1.10`, a whole number above 2^53) would be changed on disk by an
 * edit of something else. Such a number is a marked text here, and `withNumbers`
 * turns the mark back into the number as it was spelled. The types do not show
 * the mark: a value from here is only for the YAML writer or for `toJsonText`, and
 * must not be shown, compared or sent. `plainText` gives the value of one text.
 *
 * A number that a counted field refers to by its anchor is left alone, and so is
 * what is in a collection with an anchor, which can stand in any place. In a file
 * of YAML 1.1 no number is marked: `0123` is 83 there, and the writer writes YAML 1.2.
 */
export function parseYamlForEdit(content: string): unknown {
  const document = parsed(content);
  if (document.directives?.yaml.version === '1.1') return document.toJS();
  const countedAnchors = new Set<string>();
  visit(document, {
    Alias(_, node, path) {
      if (isCounted(path) || canBeCounted(path)) countedAnchors.add(node.source);
    },
  });
  visit(document, {
    Collection(_, node) {
      return node.anchor === undefined ? undefined : visit.SKIP;
    },
    Scalar(_, node, path) {
      if (typeof node.value !== 'number' || (node.anchor !== undefined && countedAnchors.has(node.anchor))) return;
      if (node.source === undefined || String(node.value) === node.source) return;
      if (isCounted(path)) return;
      node.value = SPELLED + node.source;
    },
  });
  return document.toJS();
}

/** A number as JSON writes it: as the file spells it, or else its value. JSON has no `0123`, no `+5` and no `0xff`. */
function jsonNumber(source: string): string {
  // Not through a JavaScript number, which rounds a whole number above 2^53.
  const bare = source.replace(/^\+/, '').replace(/^(-?)0+(?=\d)/, '$1');
  return JSON_NUMBER.test(bare) ? bare : JSON.stringify(parseYamlText(source));
}

/**
 * A structure as JSON text, with every number that `parseYamlForEdit` marked as
 * the file spelled it. A key of a JSON object is always a text.
 */
export function toJsonText(value: object, indent?: number): string {
  return JSON.stringify(value, null, indent).replace(
    new RegExp(`"${SPELLED}([^"]*)"(:?)`, 'g'),
    (_, source: string, colon: string) => {
      const number = jsonNumber(source);
      if (!colon) return number;
      return /^-?[1-9]\d*$/.test(number) ? `"${number}":` : `${JSON.stringify(String(parseYamlText(source)))}:`;
    },
  );
}

/** A text from `parseYamlForEdit` as a reader of the file has it: a marked number is its value, as a text. */
export function plainText(text: string): string {
  return text.startsWith(SPELLED) ? String(parseYamlText(text.slice(SPELLED.length))) : text;
}

/**
 * A value as the one text a reader of the file has for it: a list is `1,3`. A marked
 * number that stands alone keeps its mark, because it is written back as a number.
 * A list that holds itself through an anchor is empty inside, as `Array.join` has it.
 */
export function textOf(value: unknown, within: readonly unknown[] = []): string {
  if (Array.isArray(value)) {
    return within.includes(value) ? '' : value.map((item) => plainText(textOf(item, [...within, value]))).join(',');
  }
  try {
    return String(value ?? '');
  } catch {
    // A mapping that has a key `toString`.
    return '[object Object]';
  }
}

/** A text with every number that `parseYamlForEdit` marked as the file spelled it. */
export function withNumbers(yaml: string): string {
  return yaml.replaceAll(SPELLED, '');
}
