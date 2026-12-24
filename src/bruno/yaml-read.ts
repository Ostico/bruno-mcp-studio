/**
 * Reading a YAML file without changing the values in it.
 */
import { parseDocument, visit, isCollection, isMap, isPair, isScalar, type Node, type Document, type Pair } from 'yaml';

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
    case 'message':
      // A gRPC message has no envelope. A WebSocket one keeps its payload in `data`.
      return isMap(value) && path.filter(isPair).map(nameOf).includes('grpc');
    default:
      return false;
  }
}

/**
 * The plain value of a YAML text, with a number kept as text when it would come
 * back different: `0123` is the number 123, `1.10` is 1.1, and a whole number
 * above 2^53 loses its last digits.
 *
 * An edit rewrites the whole file, so a header value or a password read as such
 * a number is changed on disk by an edit of something else.
 *
 * What has an anchor is left alone: the field that refers to it may count, or be
 * sent as JSON.
 *
 * Throws the error of the library for a text that is not valid YAML. Its warnings
 * are not printed: they repeat the source line, which can hold a credential.
 */
export function parseYamlText(content: string): unknown {
  const document = parseDocument(content);
  if (document.errors.length > 0) throw document.errors[0];

  visit(document, {
    Pair(_, pair, path) {
      return isJsonPayload(pair, path) ? visit.SKIP : undefined;
    },
    Collection(_, node) {
      return node.anchor === undefined ? undefined : visit.SKIP;
    },
    Scalar(_, node, path) {
      if (typeof node.value !== 'number' || node.anchor !== undefined) return;
      if (node.source === undefined || String(node.value) === node.source) return;
      if (COUNTED.includes(path.filter(isPair).map(nameOf).join('.'))) return;
      node.value = node.source;
    },
  });
  return document.toJS();
}
