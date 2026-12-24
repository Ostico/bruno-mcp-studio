/**
 * Reading a YAML file without changing the values in it.
 */
import { parseDocument, visit, isCollection, isMap, isPair, isScalar, isSeq, type Node, type Document, type Pair } from 'yaml';

/** The fields Bruno counts with. Their value is a number however it is written. */
const COUNTED = [
  'info.seq', 'meta.seq', 'settings.timeout', 'settings.maxRedirects', 'settings.keepAliveInterval',
];

/** The bodies whose `data` is a list of fields. Any other list or mapping there is a JSON payload. */
const FORMS: unknown[] = ['form-urlencoded', 'form-data', 'multipart-form', 'file'];

type Ancestors = readonly (Document | Node | Pair)[];

function nameOf(pair: Pair): unknown {
  return isScalar(pair.key) ? pair.key.value : undefined;
}

/**
 * Whether a field holds structure that is sent as JSON, where `1.10` is a number
 * and `"1.10"` is not.
 */
function isJsonPayload(pair: Pair, path: Ancestors): boolean {
  const { value } = pair;
  if (!isCollection(value)) return false;
  switch (nameOf(pair)) {
    case 'data': {
      const owner = path[path.length - 1];
      return !(isMap(owner) && FORMS.includes(owner.get('type')));
    }
    case 'value':
      // `{ type: string, data: ... }` is one typed value, not a structure.
      return !(isMap(value) && value.has('type') && value.has('data'));
    case 'message': {
      // A gRPC message has no envelope. A WebSocket one keeps its payload in `data`.
      // The outer `message` of a gRPC request is the list of its messages.
      const outer = path.filter(isPair).map(nameOf);
      return outer.includes('grpc') && (isMap(value) || outer.includes('message'));
    }
    default:
      return false;
  }
}

function inJsonPayload(path: Ancestors): boolean {
  return path.some((node, index) => isPair(node) && isJsonPayload(node, path.slice(0, index)));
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
      // JSON has no way to write `0123`, so there the payload keeps the value and not the spelling.
      if (inJsonPayload(path) && !JSON_NUMBER.test(node.source)) return;
      node.value = SPELLED + node.source;
    },
  });
  return document.toJS();
}

/** A structure as JSON text, with every number that `parseYamlForEdit` marked as the file spelled it. */
export function toJsonText(value: object, indent?: number): string {
  return JSON.stringify(value, null, indent).replace(new RegExp(`"${SPELLED}([^"]*)"`, 'g'), '$1');
}

/** A written YAML text with every number that `parseYamlForEdit` marked as the file spelled it. */
export function withNumbers(yaml: string): string {
  return yaml.replaceAll(SPELLED, '');
}
