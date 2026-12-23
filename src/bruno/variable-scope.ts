/**
 * The variables of one request, by name, able to answer for a path into a data row.
 *
 * A JSON data row can hold an object or a list. Bruno keeps those as values and
 * resolves `{{user.name}}` by walking them, so the walk is done here too, when a
 * placeholder is looked up. Writing every path out as a variable of its own would
 * miss the spellings nobody listed (`a[0].b.1`, `tags.length`), override a variable
 * literally named `user.name`, and fill the map with hundreds of entries.
 */

/** One iteration's values: text from a CSV file or the caller, any JSON value from a JSON file. */
export type DataRow = Record<string, unknown>;

/** The row as plain variables, each the text Bruno inserts for it: an object or a list is its JSON. */
export function rowAsText(row: DataRow): Record<string, string> {
  return Object.fromEntries(Object.entries(row).map(([name, value]) => [name, asText(value)]));
}

export function asText(value: unknown): string {
  return typeof value === 'object' ? JSON.stringify(value) : String(value);
}

/** Text with neither a dot nor a closed bracket is one key, however odd: `user[`. */
const IS_PATH = /\.|\[(?:[^[\]]*|(["'])(?:(?!\1)[^\\]|\\.)*?\1)\]/;

/**
 * The keys a path is made of, split as lodash's `get` does, which is what Bruno
 * looks a placeholder up with: `.key`, `[0]`, `["key"]`, and an empty key where
 * two separators meet.
 */
function pathKeys(path: string): string[] {
  if (!IS_PATH.test(path)) return [path];
  const segment =
    /[^.[\]]+|\[(?:(-?\d+(?:\.\d+)?)|(["'])((?:(?!\2)[^\\]|\\.)*?)\2)\]|(?=(?:\.|\[\])(?:\.|\[\]|$))/g;
  const keys = Array.from(path.matchAll(segment), ([whole, index, quote, quoted]) =>
    (quote ? quoted!.replace(/\\(\\)?/g, '$1') : index ?? whole));
  return path.startsWith('.') ? ['', ...keys] : keys;
}

export class VariableScope extends Map<string, string> {
  private readonly nested = new Map<string, unknown>();
  private readonly verbatim = new Set<string>();

  /** What each file layer declared, also where a stronger layer covers it. */
  readonly layers = {
    collection: new Map<string, string>(),
    folder: new Map<string, string>(),
    request: new Map<string, string>(),
  };

  /** `expand` resolves the placeholders inside a nested value once it is read. */
  constructor(private readonly expand: (text: string) => string = (text) => text) {
    super();
  }

  /**
   * The variables that are not text, by name. A `null` or a number is one too: a
   * path into its text would find a character, `n` for `{{tags[0]}}`.
   */
  get nestedValues(): ReadonlyMap<string, unknown> {
    return this.nested;
  }

  setNested(name: string, value: unknown): void {
    this.set(name, this.expand(asText(value)));
    this.nested.set(name, value);
  }

  /** A plain value replaces a nested one whole: its paths go with it. */
  override set(name: string, value: string): this {
    this.nested.delete(name);
    this.verbatim.delete(name);
    return super.set(name, value);
  }

  /**
   * A value a script gave, often out of a response. It is text to insert and never
   * a template, so nothing may expand the placeholders it holds. An object can
   * still be read by path.
   */
  setVerbatim(name: string, value: unknown): void {
    this.set(name, asText(value));
    if (typeof value !== 'string') this.nested.set(name, value);
    this.verbatim.add(name);
  }

  /** What scripts gave, by name, with objects as they are. */
  get verbatimValues(): [string, unknown][] {
    return Array.from(this.verbatim, (name) => [name, this.nested.get(name) ?? super.get(name)]);
  }

  /** Whether `get` answers with something a script gave, a path into an object included. */
  isVerbatim(name: string): boolean {
    return this.verbatim.has(super.has(name) ? name : pathKeys(name)[0]!);
  }

  override delete(name: string): boolean {
    this.nested.delete(name);
    this.verbatim.delete(name);
    return super.delete(name);
  }

  /** An exact name first, as upstream does, then a path into a nested value. */
  override get(name: string): string | undefined {
    return super.get(name) ?? this.readPath(name);
  }

  private readPath(path: string): string | undefined {
    const [root, ...keys] = pathKeys(path);
    let value: unknown = this.nested.get(root!);
    for (const key of keys) {
      // Own properties only: `length` is one, `constructor` is not.
      if (!Object.hasOwn(Object(value), key)) return undefined;
      value = (value as Record<string, unknown>)[key];
    }
    if (value === undefined) return undefined;
    return this.verbatim.has(root!) ? asText(value) : this.expand(asText(value));
  }
}
