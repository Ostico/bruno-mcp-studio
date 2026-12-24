/**
 * Reading a YAML file without changing the values in it.
 */
import { parseDocument, visit, isPair, isScalar, isSeq, type Node, type Document, type Pair } from 'yaml';

/** The fields Bruno counts with. Their value is a number however it is written. */
const COUNTED = [
  'info.seq', 'meta.seq', 'settings.timeout', 'settings.maxRedirects', 'settings.keepAliveInterval',
];

type Ancestors = readonly (Document | Node | Pair)[];

function nameOf(pair: Pair): unknown {
  return isScalar(pair.key) ? pair.key.value : undefined;
}

/** Whether a value is the `name` of a list entry, which an edit looks entries up by. */
function isEntryName(path: Ancestors): boolean {
  const pair = path[path.length - 1];
  return isPair(pair) && nameOf(pair) === 'name' && isSeq(path[path.length - 3]);
}

/** Stands in front of a number kept as the file spells it. No request holds this text. */
const SPELLED = '\uE000number\uE001';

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
 * turns the mark back into the number as it was spelled.
 *
 * What has an anchor is left alone: the field that refers to it may count, or be
 * sent as JSON.
 */
export function parseYamlForEdit(content: string): unknown {
  const document = parsed(content);
  visit(document, {
    Collection(_, node) {
      return node.anchor === undefined ? undefined : visit.SKIP;
    },
    Scalar(_, node, path) {
      if (typeof node.value !== 'number' || node.anchor !== undefined) return;
      if (node.source === undefined || String(node.value) === node.source) return;
      if (COUNTED.includes(path.filter(isPair).map(nameOf).join('.'))) return;
      if (isEntryName(path)) return;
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

/** A text with every number that `parseYamlForEdit` marked as the file spelled it. */
export function withNumbers(yaml: string): string {
  return yaml.replaceAll(SPELLED, '');
}
