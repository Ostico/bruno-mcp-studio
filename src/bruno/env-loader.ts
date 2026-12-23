import { readFile } from 'node:fs/promises';
import { join } from 'path';
import { parse as parseYaml, type YAMLParseError } from 'yaml';
import type { EnvFile, EnvVariable } from './types.js';
import { parseBruEnvironmentRaw } from './bru-parser.js';
import { describeParseFailure } from './parse-failure.js';
import { expandDynamicVariables, isDynamicVariable } from './dynamic-variables.js';

/**
 * Whether this variable is a secret with no value available to bind.
 *
 * Neither on-disk format persists a secret's VALUE: `.bru` lists the bare name
 * in `vars:secret [...]`, `.yml` writes `secret: true` with no `value` key. So
 * a secret read back off disk usually has nothing to bind, and binding it to
 * `''` is worse than leaving it out. Empty string is a RESOLVED value here:
 * `substitute` expands `{{token}}` to nothing and puts `Authorization: Bearer `
 * on the wire, and `findUnresolvedPlaceholders` applies the same `undefined`
 * test, so it reports nothing wrong. The run then fails on a 401 with no
 * diagnostic pointing at the missing secret. Leaving the name unbound keeps the
 * placeholder literal and gets it named in the run's unresolved warnings.
 *
 * Which arm fires depends on the format: `.yml` reaches here with `value`
 * absent, while `parseBruEnvironmentRaw` already coerces a secret's value to
 * `''`, so `.bru` cannot be told apart by absence alone.
 *
 * A secret that DOES carry a value is bound to it — the file wins over the
 * assumption that secrets are never value-bearing.
 */
function isUnavailableSecret(entry: EnvVariable): boolean {
  if (entry.secret !== true) {
    return false;
  }
  return entry.value === undefined || entry.value === null || String(entry.value) === '';
}

/**
 * An environment name indexes `environments/<name>` inside the collection. It
 * is a name, never a path, and this is where that is enforced.
 *
 * The name arrives from the caller — `run_collection` takes one per run and one
 * per group — and `join` will happily follow `../..` out of the collection. The
 * file it lands on becomes the run's variables, so a name that escapes reads
 * any YAML on the host the process can open and substitutes its values into
 * outbound requests. That is a read primitive with a delivery mechanism
 * attached, not a mis-resolved path.
 *
 * Refused rather than sanitised: a caller who wrote a separator meant something
 * this tool does not do, and quietly running a different environment than the
 * one they named is its own failure.
 */
export function assertPlainEnvironmentName(envName: string): void {
  if (envName.includes('/') || envName.includes('\\') || envName.includes('\0')) {
    throw new Error(
      `Invalid environment name "${envName}": an environment name is a name, not a path. ` +
        'Environments live in the collection\'s environments/ directory and are named ' +
        'without separators.',
    );
  }
  // Caught by the separator test on every real traversal, but a bare `..` names
  // the environments directory itself and is still not an environment.
  if (envName === '.' || envName === '..') {
    throw new Error(`Invalid environment name "${envName}": that is a directory, not an environment.`);
  }
}

/**
 * An environment file that is there but gives no variables it can vouch for.
 *
 * Thrown rather than read as an empty environment: every `{{token}}` would then
 * go out as those literal characters, which is a run against the wrong inputs
 * that looks like one against the right ones.
 */
function environmentFailure(envName: string, file: string, reason: string): Error {
  return new Error(
    `Environment "${envName}" could not be loaded: environments/${file} ${reason}. `
      + 'No request was sent with it, because its variables would have gone out as literal {{name}} text.',
  );
}

/**
 * The file's text, or undefined when there is no such file. ENOTDIR is absence
 * too: the path runs through something that is not a directory.
 */
async function readEnvironmentFile(
  collectionPath: string,
  envName: string,
  file: string,
): Promise<string | undefined> {
  try {
    return await readFile(join(collectionPath, 'environments', file), 'utf-8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
    throw environmentFailure(envName, file, `could not be read (${code ?? 'unknown error'})`);
  }
}

/**
 * Where a YAML error is, without its message.
 *
 * The message can repeat the source: `*secret` is reported as an unresolved
 * alias by name, `|secret` as a bad block header in full. In this file those are
 * credentials.
 */
function yamlErrorPosition(error: unknown): string {
  const { code, linePos } = error as Partial<YAMLParseError>;
  const start = linePos?.[0];
  return start === undefined ? '' : ` (${code} at line ${start.line}, column ${start.col})`;
}

/**
 * The variables of one environment.
 *
 * Throws when it has no file, or one that cannot be read or parsed: whoever named
 * it expects its variables, and a misspelled name gives none of them.
 */
export async function loadEnvironment(
  collectionPath: string,
  envName: string,
): Promise<Map<string, string>> {
  assertPlainEnvironmentName(envName);
  const file = `${envName}.yml`;
  const content = await readEnvironmentFile(collectionPath, envName, file);
  if (content === undefined) {
    // A `.bru` collection keeps its environments as `.bru` files.
    return loadBruEnvironment(collectionPath, envName);
  }

  let parsed: unknown;
  try {
    // At its default level the library prints a warning with the source line in
    // it, and here that line can hold a credential.
    parsed = parseYaml(content, { logLevel: 'error' });
  } catch (error) {
    throw environmentFailure(envName, file, `is not valid YAML${yamlErrorPosition(error)}`);
  }

  // An empty file, or one that names no variables, is an environment without any.
  if (parsed === null) {
    return new Map();
  }
  if (typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw environmentFailure(envName, file, 'does not hold an environment');
  }
  const { variables } = parsed as Partial<EnvFile>;
  // Bruno reads `variables: {}` as none too.
  if (
    variables === undefined
    || variables === null
    || (typeof variables === 'object' && Object.keys(variables).length === 0)
  ) {
    return new Map();
  }
  if (!Array.isArray(variables)) {
    throw environmentFailure(envName, file, 'cannot be used: its "variables" is not a list');
  }

  const vars = new Map<string, string>();

  for (const [index, entry] of variables.entries()) {
    if (entry?.disabled === true) {
      continue;
    }

    // Skipping it would send the placeholder of a variable the file does hold.
    // The message gives its position only: the entry can hold a credential.
    if (typeof entry?.name !== 'string') {
      throw environmentFailure(
        envName,
        file,
        `cannot be used: entry ${index + 1} of its "variables" has no text "name"`,
      );
    }

    if (isUnavailableSecret(entry)) {
      continue;
    }

    const value = entry.value === undefined || entry.value === null
      ? ''
      : String(entry.value);

    vars.set(entry.name, value);
  }

  return vars;
}

/**
 * Load a native Bruno `.bru` environment file. Reuses
 * `parseBruEnvironmentRaw` and maps its output to the same `name -> value`
 * shape the `.yml` loader returns: disabled variables are dropped, as are
 * secrets with no value to bind (see `isUnavailableSecret`), and every other
 * enabled variable is kept with its value. Precedence lives in
 * `loadEnvironment`: `.yml` wins when present, `.bru` is the fallback.
 */
async function loadBruEnvironment(
  collectionPath: string,
  envName: string,
): Promise<Map<string, string>> {
  const file = `${envName}.bru`;
  const content = await readEnvironmentFile(collectionPath, envName, file);
  if (content === undefined) {
    throw new Error(
      `Environment "${envName}" does not exist: there is no environments/${envName}.yml or `
        + `environments/${file} in ${collectionPath}. To run a subfolder with an environment `
        + 'of its collection, pass the collection as collectionRoot.',
    );
  }

  let variables: EnvVariable[];
  try {
    variables = parseBruEnvironmentRaw(content);
  } catch (error) {
    // Safe to quote here: what is kept is a position and the tokens the grammar
    // expected, never the source.
    const { message } = describeParseFailure(file, error);
    const position = message.replace('Failed to parse .bru environment: ', '');
    throw environmentFailure(envName, file, `is not a valid .bru file (${position})`);
  }

  const vars = new Map<string, string>();
  for (const entry of variables) {
    if (entry.disabled === true) {
      continue;
    }
    if (isUnavailableSecret(entry)) {
      continue;
    }
    vars.set(entry.name, String(entry.value ?? ''));
  }

  return vars;
}

export function substitute(
  template: string,
  vars: Map<string, string>,
  options: { escapeJSONStrings?: boolean } = {},
): string {
  if (template.length === 0) {
    return template;
  }

  // Generators run first, and on the template rather than on substituted output:
  // that is the order upstream uses, and it keeps a `{{$guid}}` that arrives
  // inside a response-captured value literal, like every other placeholder does.
  const expanded = expandDynamicVariables(template, options.escapeJSONStrings === true);
  if (vars.size === 0) {
    return expanded;
  }

  return expanded.replace(/\{\{([^}]+)\}\}/g, (match, name: string) => {
    const value = vars.get(name);
    return value !== undefined ? value : match;
  });
}

/**
 * Report the distinct `{{name}}` placeholders in `template` that `vars` does
 * not resolve.
 *
 * Detection runs against the ORIGINAL template and mirrors `substitute`'s rule
 * exactly: a placeholder is unresolved when `vars.get(name)` is `undefined`. It
 * deliberately does NOT scan substituted output — substitution is single-pass
 * (a template-injection mitigation), so a resolved value that itself contains
 * `{{...}}` is never re-expanded and must not be mis-reported as unresolved.
 * Names are de-duplicated, preserving first-seen order.
 *
 * Generators (`{{$guid}}` and the rest of Bruno's table) are not variables and
 * are skipped: they resolve, just not from `vars`. A near miss like `{{$gid}}`
 * names no generator, so it is still reported — which is the point of the report.
 */
export function findUnresolvedPlaceholders(
  template: string,
  vars: Map<string, string>,
): string[] {
  if (template.length === 0) {
    return [];
  }

  const unresolved: string[] = [];
  const seen = new Set<string>();
  const pattern = /\{\{([^}]+)\}\}/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(template)) !== null) {
    const name = match[1];
    if (isDynamicVariable(name)) {
      continue;
    }
    if (vars.get(name) === undefined && !seen.has(name)) {
      seen.add(name);
      unresolved.push(name);
    }
  }
  return unresolved;
}
