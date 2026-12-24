import { readFile } from 'node:fs/promises';
import { join, dirname, relative, sep } from 'node:path';
import { collectionBruToJson, dotenvToJson } from '@usebruno/lang';
import { parseYamlFolder } from './yaml-parser.js';
import { bruAuthToYamlAuth } from './bru-to-yaml.js';
import { readOAuth2AdditionalParams } from './bru-parser.js';
import type { BruAuthMode, BruVarSets, YamlAuth, YamlHeader, YamlVar } from './types.js';
import { bruVarSetsToYamlVars } from './request-vars.js';
import { postResponseVarsFromYaml, variablesFromYaml } from './yaml-runtime-blocks.js';
import { scriptFlowFrom, type ScriptFlow, type ScriptLayer } from './script-merge.js';

/**
 * Collection- and folder-level settings, read from the root files.
 *
 * Bruno keeps them in `collection.bru` / `folder.bru` (native) or
 * `opencollection.yml` / `collection.yml` / `folder.yml` (the YAML dialect).
 * Both were previously known here only as files to EXCLUDE from request
 * discovery — their contents were never read, so a collection-wide
 * `Authorization` or `Content-Type`, which is the normal way to write a
 * collection, vanished without a word.
 *
 * What this reads: headers, the auth a request asking for `inherit` should
 * get, pre-request scripts, post-response scripts and tests, which
 * `script-merge.ts` joins onto the request's own, and variables, which
 * `request-vars.ts` layers around the environment. The collection's `.env` is
 * read here too, since it belongs to the collection in the same way.
 */
export interface RootChain {
  /**
   * Headers from the collection root first, then each folder root from the
   * collection downwards. Later entries override earlier ones by name, which is
   * upstream's order (`bruno-cli/src/utils/collection.js` fills a Map in
   * exactly this sequence, so the nearest definition wins).
   */
  headers: YamlHeader[];
  /** Auth for a request set to `inherit`: the nearest root that defines one. */
  auth?: YamlAuth;
  /** Human-readable notes about root settings that could not be applied. */
  unapplied: string[];
  /**
   * Variables the collection root declares. Kept apart from the folders'
   * because the environment sits between the two: it overrides these and is
   * overridden by those.
   */
  collectionVars: YamlVar[];
  /** Variables of every folder root, from the collection downwards. */
  folderVars: YamlVar[];
  /** Post-response variables of every root, collection first. */
  postResponseVars: YamlVar[];
  /** The collection's `.env`, for `{{process.env.X}}`. */
  dotEnv: Record<string, string>;
  /**
   * Root scripts and tests, collection first and then each folder from the
   * collection downwards — the order `mergePreRequest` runs them in, and the
   * order `mergePostResponse` reverses under the default `sandwich` flow.
   */
  scripts: ScriptLayer[];
  /** `scripts.flow` from `bruno.json`; `sandwich` when there is no config. */
  scriptFlow: ScriptFlow;
  /** From `bruno.json`, or from the root file of a `.yml` collection. */
  collectionName?: string;
  collectionPath: string;
}

interface ParsedRoot {
  headers: YamlHeader[];
  auth?: YamlAuth;
  unapplied: string[];
  vars: YamlVar[];
  postResponseVars: YamlVar[];
  scripts?: ScriptLayer;
  /** `info.name`, which only a YAML root holds. */
  name?: string;
}

const EMPTY: ParsedRoot = {
  headers: [], auth: undefined, unapplied: [], vars: [], postResponseVars: [],
};

/** A string slot on a root file, or undefined when it is absent or blank. */
function code(raw: unknown): string | undefined {
  return typeof raw === 'string' && raw.trim().length > 0 ? raw : undefined;
}

/**
 * The scripts a root declares, from whichever spelling it uses.
 *
 * `.bru` roots carry `script.req` / `script.res` / `tests` as plain strings.
 * A YAML root may use the same three, or the typed list its request files use
 * (`scripts: [{ type, code }]`, also reachable as `runtime.scripts`). All three
 * spellings appear in the wild, and the existing unapplied-notes code already
 * probed for two of them, so reading only one would leave a root silently
 * skipped — the exact failure this module was written to end.
 */
function scriptLayer(source: string, raw: RootScriptSource): ScriptLayer | undefined {
  const typed = Array.isArray(raw.scripts)
    ? raw.scripts
    : Array.isArray(raw.runtime?.scripts)
      ? raw.runtime.scripts
      : undefined;

  const fromTyped = (type: string): string | undefined => {
    if (!typed) return undefined;
    const joined = typed
      .filter((entry) => entry && typeof entry === 'object' && entry.type === type)
      .map((entry) => entry.code)
      .filter((value): value is string => typeof value === 'string')
      .join('\n');
    return code(joined);
  };

  const layer: ScriptLayer = {
    source,
    preRequest: code(raw.script?.req) ?? fromTyped('before-request'),
    postResponse: code(raw.script?.res) ?? fromTyped('after-response'),
    tests: code(raw.tests) ?? fromTyped('tests'),
  };

  return layer.preRequest || layer.postResponse || layer.tests ? layer : undefined;
}

interface RootScriptSource {
  script?: { req?: unknown; res?: unknown };
  tests?: unknown;
  scripts?: { type?: unknown; code?: unknown }[];
  runtime?: { scripts?: { type?: unknown; code?: unknown }[] };
}

/** Root basenames, nearest-format-first within each kind. */
const COLLECTION_ROOTS = ['collection.bru', 'opencollection.yml', 'collection.yml'];
const FOLDER_ROOTS = ['folder.bru', 'folder.yml'];

function headerList(raw: unknown): YamlHeader[] {
  if (!Array.isArray(raw)) {
    return [];
  }

  const headers: YamlHeader[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') {
      continue;
    }
    const { name, value, enabled, disabled } = entry as Record<string, unknown>;
    if (typeof name !== 'string' || name.length === 0) {
      continue;
    }
    // `.bru` says `enabled: false`, the YAML dialect says `disabled: true`.
    // Upstream drops a disabled header rather than sending it.
    if (enabled === false || disabled === true) {
      continue;
    }
    headers.push({ name, value: value == null ? '' : String(value) });
  }
  return headers;
}

interface BruRootJson {
  headers?: unknown;
  auth?: { mode?: unknown };
  vars?: BruVarSets;
  script?: { req?: unknown; res?: unknown };
  tests?: unknown;
}

/**
 * Normalise a root file's auth into the shape a request's auth already has.
 *
 * A `.bru` root parses to `{ mode, [mode]: {...} }`. Bruno writes a `.yml` root
 * the way it writes a request, `{ type, ... }`, and that is already the shape
 * wanted here; the `mode` spelling is read from `.yml` as well.
 *
 * The mode is deliberately not validated against the union: a root file uses
 * Bruno's own vocabulary, and `bruAuthToYamlAuth` already warns about a mode it
 * cannot apply. Rejecting an unknown mode here would drop it in silence, which
 * is the defect this module exists to close.
 */
function normalizeRootAuth(raw: unknown): YamlAuth | undefined {
  if (!raw || typeof raw !== 'object') {
    return undefined;
  }
  const { mode, type } = raw as { mode?: unknown; type?: unknown };
  if (mode === undefined && typeof type === 'string') {
    return type === 'none' ? undefined : raw as YamlAuth;
  }
  if (typeof mode !== 'string' || mode === 'none') {
    return undefined;
  }
  return bruAuthToYamlAuth(
    { ...(raw as object), type: mode } as never,
    mode as BruAuthMode,
  );
}

function parseBruRoot(content: string, source: string): ParsedRoot {
  const raw = collectionBruToJson(content) as BruRootJson;
  const vars = bruVarSetsToYamlVars(raw.vars);
  // Bruno's reader returns these beside the auth block they belong to.
  const additionalParameters = readOAuth2AdditionalParams(raw as Record<string, unknown>);
  const oauth2 = (raw.auth as { oauth2?: object } | undefined)?.oauth2;
  if (oauth2 && additionalParameters) Object.assign(oauth2, { additionalParameters });

  return {
    headers: headerList(raw.headers),
    auth: normalizeRootAuth(raw.auth),
    unapplied: [],
    vars: vars?.preRequest ?? [],
    postResponseVars: vars?.postResponse ?? [],
    scripts: scriptLayer(source, raw as RootScriptSource),
  };
}

function parseYamlRoot(content: string, source: string): ParsedRoot {
  // Both YAML root kinds carry the same `request:` section as a folder file, so
  // the folder parser reads either.
  const parsed = parseYamlFolder(content);
  const request = (parsed.request ?? {}) as Record<string, unknown>;

  return {
    headers: headerList(request.headers),
    auth: normalizeRootAuth(request.auth),
    unapplied: [],
    vars: variablesFromYaml(request.variables),
    postResponseVars: postResponseVarsFromYaml(request.actions),
    scripts: scriptLayer(source, request as RootScriptSource),
    name: parsed.info?.name,
  };
}

async function readFirst(
  dir: string,
  basenames: string[],
  displayDir: string,
): Promise<ParsedRoot> {
  for (const basename of basenames) {
    let content: string;
    try {
      content = await readFile(join(dir, basename), 'utf-8');
    } catch {
      continue;
    }

    // Named by path, not basename: every folder root is called `folder.bru`, so
    // a failure attributed to the basename alone names five files at once.
    const source = displayDir.length > 0 ? `${displayDir}/${basename}` : basename;
    try {
      return basename.endsWith('.bru')
        ? parseBruRoot(content, source)
        : parseYamlRoot(content, source);
    } catch (error) {
      // A root file that will not parse must not take the run down with it: the
      // requests are still runnable, they just do not get its settings.
      const reason = error instanceof Error ? error.message.split('\n', 1)[0] : String(error);
      return {
        ...EMPTY,
        unapplied: [`${source} could not be parsed, so its settings were skipped: ${reason}`],
      };
    }
  }
  return EMPTY;
}

/**
 * Reads root files once per directory and assembles the chain for a request.
 *
 * Cached per loader, so a run over a hundred requests in one folder reads that
 * folder's root once. A loader belongs to a single run — the cache is not
 * shared, so a collection edited between runs is picked up.
 */
export function createRootLoader(collectionPath: string) {
  const cache = new Map<string, Promise<ParsedRoot>>();
  let config: Promise<{ flow: ScriptFlow; name?: string }> | undefined;
  let env: ReturnType<typeof dotEnv> | undefined;

  /**
   * `bruno.json` names the collection and decides the post-response order. It
   * belongs to the collection, so it is read once per run. Absent or unreadable means the default: a `.yml`
   * collection has no `bruno.json` at all, and that is not a fault to report.
   */
  function brunoConfig(): Promise<{ flow: ScriptFlow; name?: string }> {
    config ??= readFile(join(collectionPath, 'bruno.json'), 'utf-8')
      .then((raw) => {
        const parsed = JSON.parse(raw);
        return { flow: scriptFlowFrom(parsed), name: parsed.name };
      })
      .catch(() => ({ flow: 'sandwich' as const }));
    return config;
  }

  /**
   * The collection's own `.env`, and only that. `bru run` also exposes the
   * environment of the process it runs in, which for a terminal is the user's
   * own shell; here it would be this server's, and a request an agent wrote
   * could then post any secret in it to any host. No file is not a fault: a
   * `{{process.env.X}}` it leaves unresolved is reported like any other name. A
   * file that is there and cannot be read is one, and is said by error code
   * only, so no content reaches a report.
   */
  function dotEnv(): Promise<{ values: Record<string, string>; notes: string[] }> {
    env ??= readFile(join(collectionPath, '.env'), 'utf-8').then(
      (content) => ({ values: dotenvToJson(content), notes: [] }),
      ({ code }: NodeJS.ErrnoException) => ({
        values: {},
        notes: code === 'ENOENT'
          ? []
          : [`.env could not be read (${code}), so {{process.env.X}} does not resolve from it`],
      }),
    );
    return env;
  }

  function at(dir: string, basenames: string[]): Promise<ParsedRoot> {
    const key = `${dir} ${basenames[0]}`;
    let pending = cache.get(key);
    if (!pending) {
      // Posix separators in the display path: it is shown to a caller rather
      // than fed back to the filesystem, and it reads the same either way.
      pending = readFirst(dir, basenames, relative(collectionPath, dir).split(sep).join('/'));
      cache.set(key, pending);
    }
    return pending;
  }

  return {
    async forRequest(requestFilePath: string): Promise<RootChain> {
      const roots = [await at(collectionPath, COLLECTION_ROOTS)];

      // Every folder from the collection root down to the request's own
      // directory, so a nested folder's settings beat its parent's.
      const rel = relative(collectionPath, dirname(requestFilePath));
      if (rel.length > 0 && !rel.startsWith('..')) {
        let dir = collectionPath;
        // No empty-segment guard: `relative()` never yields one, so a guard here
        // would only be an uncoverable branch.
        for (const segment of rel.split(sep)) {
          dir = join(dir, segment);
          roots.push(await at(dir, FOLDER_ROOTS));
        }
      }

      const headers: YamlHeader[] = [];
      const unapplied: string[] = [];
      const scripts: ScriptLayer[] = [];
      let auth: YamlAuth | undefined;
      for (const root of roots) {
        headers.push(...root.headers);
        unapplied.push(...root.unapplied);
        if (root.scripts) {
          scripts.push(root.scripts);
        }
        // Later roots are nearer the request, so each one that defines auth
        // replaces the one above it.
        if (root.auth) {
          auth = root.auth;
        }
      }

      const [collectionRoot, ...folders] = roots;
      const { values, notes } = await dotEnv();
      const { flow, name } = await brunoConfig();
      return {
        headers,
        auth,
        unapplied: [...unapplied, ...notes],
        collectionVars: collectionRoot.vars,
        folderVars: folders.flatMap((folder) => folder.vars),
        postResponseVars: roots.flatMap((root) => root.postResponseVars),
        dotEnv: values,
        scripts,
        scriptFlow: flow,
        collectionName: name ?? collectionRoot.name,
        collectionPath,
      };
    },
  };
}

export type RootLoader = ReturnType<typeof createRootLoader>;
