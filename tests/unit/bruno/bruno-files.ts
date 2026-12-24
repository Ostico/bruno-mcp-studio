/**
 * Request files as Bruno writes and reads them, for tests of whole edits and runs.
 *
 * Files on disk are written or read back by Bruno's own packages
 * (`@usebruno/filestore`), so an expectation never rests on this project's
 * parser agreeing with this project's writer.
 */
/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-var-requires */
import { promises as fs } from 'fs';
import { dirname, join } from 'path';
import { tmpdir } from 'os';
import { parse as parseYaml } from 'yaml';
import { createRequestBuilder } from '../../../src/bruno/request';

const filestore = require('@usebruno/filestore');

export type Fmt = 'bru' | 'yml';
export type Kind = 'http' | 'graphql' | 'ws' | 'grpc';
export const FORMATS: Fmt[] = ['bru', 'yml'];
export const builder = createRequestBuilder();

/** One sample per writer: each kind of request once, each format twice. */
export const SAMPLES: Array<[Kind, Fmt]> = [['http', 'bru'], ['graphql', 'yml'], ['ws', 'bru'], ['grpc', 'yml']];

export const TOKEN_URL = 'https://idp.test/token';

/** Every field Bruno's writers emit for each grant, with names as `@usebruno/lang` gives them. */
export const FULL_OAUTH2: Record<string, Record<string, string | boolean>> = {
  client_credentials: {
    grantType: 'client_credentials',
    accessTokenUrl: TOKEN_URL,
    refreshTokenUrl: 'https://idp.test/refresh',
    clientId: 'my-client',
    clientSecret: 'my-secret',
    scope: 'read write',
    credentialsPlacement: 'basic_auth_header',
    credentialsId: 'cred-7',
    tokenSource: 'id_token',
    tokenPlacement: 'header',
    tokenHeaderPrefix: 'JWT',
    autoFetchToken: false,
    autoRefreshToken: true,
  },
  password: {
    grantType: 'password',
    accessTokenUrl: TOKEN_URL,
    refreshTokenUrl: 'https://idp.test/refresh',
    username: 'ada',
    password: 'p4ss: #1',
    clientId: 'my-client',
    clientSecret: 'my-secret',
    scope: 'read',
    credentialsPlacement: 'body',
    credentialsId: 'cred-7',
    tokenSource: 'access_token',
    tokenPlacement: 'url',
    tokenQueryKey: 'tkn',
    autoFetchToken: true,
    autoRefreshToken: true,
  },
  authorization_code: {
    grantType: 'authorization_code',
    callbackUrl: 'https://app.test/cb',
    authorizationUrl: 'https://idp.test/authorize',
    accessTokenUrl: TOKEN_URL,
    refreshTokenUrl: 'https://idp.test/refresh',
    clientId: 'my-client',
    clientSecret: 'my-secret',
    scope: 'read',
    state: 'st-1',
    pkce: true,
    credentialsPlacement: 'basic_auth_header',
    credentialsId: 'cred-7',
    tokenSource: 'id_token',
    tokenPlacement: 'header',
    tokenHeaderPrefix: 'JWT',
    autoFetchToken: false,
    autoRefreshToken: true,
  },
  implicit: {
    grantType: 'implicit',
    callbackUrl: 'https://app.test/cb',
    authorizationUrl: 'https://idp.test/authorize',
    clientId: 'my-client',
    scope: 'read',
    state: 'st-1',
    credentialsId: 'cred-7',
    tokenSource: 'id_token',
    tokenPlacement: 'header',
    tokenHeaderPrefix: 'JWT',
    autoFetchToken: false,
  },
};

const madeRoots: string[] = [];

/** An empty collection of the given dialect, with the proto file gRPC requests name. */
export async function collection(fmt: Fmt): Promise<string> {
  const root = await fs.mkdtemp(join(tmpdir(), `bruno-files-${fmt}-`));
  madeRoots.push(root);
  if (fmt === 'bru') {
    await fs.writeFile(
      join(root, 'bruno.json'),
      JSON.stringify({ version: '1', name: 'Sample', type: 'collection' }),
    );
  } else {
    await fs.writeFile(join(root, 'opencollection.yml'), 'opencollection: "1.0"\ninfo:\n  name: Sample\n');
  }
  await fs.mkdir(join(root, 'protos'));
  await fs.writeFile(
    join(root, 'protos', 'greet.proto'),
    'syntax = "proto3";\npackage greet;\nservice Greeter { rpc Hello (Msg) returns (Msg); }\nmessage Msg { string text = 1; }\n',
  );
  return root;
}

export async function cleanUp(): Promise<void> {
  await Promise.all(madeRoots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
}

export const URLS: Record<Kind, string> = {
  http: 'https://api.test/items',
  graphql: 'https://api.test/graphql',
  ws: 'ws://api.test/feed',
  grpc: 'grpc://api.test:50051',
};

/** The request model Bruno's app hands to its own writer. */
export function brunoItem(kind: Kind, auth: Record<string, unknown>, request: Record<string, unknown> = {}): any {
  const perKind: Record<Kind, Record<string, unknown>> = {
    http: { method: 'POST', body: { mode: 'json', json: '{"a":1}' } },
    graphql: {
      method: 'POST',
      body: { mode: 'graphql', graphql: { query: 'query Me { me { id } }', variables: '{"v":1}' } },
    },
    ws: { body: { mode: 'ws', ws: [{ name: 'hello', type: 'json', content: '{"hi":1}', selected: true }] } },
    grpc: {
      method: '/greet.Greeter/Hello',
      methodType: 'unary',
      protoPath: 'protos/greet.proto',
      body: { mode: 'grpc', grpc: [{ name: 'hello', content: '{"text":"hi"}' }] },
    },
  };
  return {
    type: { http: 'http-request', graphql: 'graphql-request', ws: 'ws-request', grpc: 'grpc-request' }[kind],
    name: 'Seeded',
    seq: 1,
    settings: {},
    request: {
      url: URLS[kind],
      headers: [{ name: 'X-Trace', value: 'keep-me', enabled: true }],
      params: [],
      vars: { req: [], res: [] },
      script: {},
      assertions: [],
      tests: '',
      docs: '',
      ...perKind[kind],
      auth,
      ...request,
    },
  };
}

export const oauth2Auth = (config: Record<string, unknown>): Record<string, unknown> => ({
  mode: 'oauth2',
  oauth2: config,
});

/** What Bruno itself writes for this request. */
export const brunoText = (fmt: Fmt, item: any): string => filestore.stringifyRequest(item, { format: fmt });

/** What Bruno reads from this text. Throws when Bruno cannot open the file. */
export const brunoRead = (fmt: Fmt, text: string): any => filestore.parseRequest(text, { format: fmt });

/** What Bruno writes for a collection or folder root that carries this auth. */
export function brunoRoot(fmt: Fmt, level: 'collection' | 'folder', auth: Record<string, unknown>): string {
  const model = {
    meta: { name: 'Root', seq: 1 },
    request: { auth, headers: [], vars: { req: [], res: [] }, script: {}, tests: '' },
    docs: '',
  };
  return level === 'folder'
    ? filestore.stringifyFolder(model, { format: fmt })
    : filestore.stringifyCollection(model, { name: 'Sample', version: '1', type: 'collection', opencollection: '1.0.0' }, { format: fmt });
}

/** Bruno's auth for the mode the file names, without the fields it has no value for. */
export function brunoAuth(fmt: Fmt, text: string): { mode: string; config: Record<string, any> } {
  const { auth } = brunoRead(fmt, text).request;
  const config = Object.fromEntries(
    Object.entries(auth[auth.mode] ?? {}).filter(([, value]) => value !== null && value !== undefined && value !== ''),
  );
  return { mode: auth.mode, config };
}

/** The raw `auth` value of a `.yml` request, wherever its kind keeps it. */
export function ymlAuthNode(text: string): any {
  const doc = parseYaml(text);
  return (doc.http ?? doc.graphql ?? doc.websocket ?? doc.grpc)?.auth;
}

/** The auth blocks of a `.bru` file. */
export function bruAuthBlocks(text: string): string {
  return (text.match(/^auth:[^\n]*\{\n[\s\S]*?^\}/gm) ?? []).join('\n');
}

/** Bruno's reader gives each entry a fresh `uid`. */
export function withoutUids(value: any): any {
  if (Array.isArray(value)) return value.map(withoutUids);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).filter(([key]) => key !== 'uid').map(([key, inner]) => [key, withoutUids(inner)]),
    );
  }
  return value;
}

export async function seedText(root: string, fmt: Fmt, text: string, name = 'seeded'): Promise<string> {
  const path = join(root, `${name}.${fmt}`);
  await fs.mkdir(dirname(path), { recursive: true });
  await fs.writeFile(path, text);
  return path;
}

/** Put a file written by Bruno in the collection. */
export async function seed(root: string, fmt: Fmt, item: any, name = 'seeded'): Promise<string> {
  return seedText(root, fmt, brunoText(fmt, item), name);
}

export const read = (path: string): Promise<string> => fs.readFile(path, 'utf8');

/** `createRequest` input for a kind, with the parts that kind requires. */
export function createInput(root: string, kind: Kind, auth?: unknown, more: Record<string, unknown> = {}): any {
  const perKind: Record<Kind, Record<string, unknown>> = {
    http: { method: 'POST', body: { type: 'json', content: '{"a":1}' } },
    graphql: { method: 'POST', body: { type: 'graphql', content: 'query Me { me { id } }' } },
    ws: { kind: 'ws', websocket: { messages: [{ title: 'hello', content: '{"hi":1}', type: 'json' }] } },
    grpc: {
      kind: 'grpc',
      grpc: {
        method: '/greet.Greeter/Hello',
        methodType: 'unary',
        protoPath: 'protos/greet.proto',
        messages: [{ title: 'hello', content: '{"text":"hi"}' }],
      },
    },
  };
  return { collectionPath: root, name: 'Made', url: URLS[kind], ...perKind[kind], ...(auth ? { auth } : {}), ...more };
}

export async function create(
  root: string, kind: Kind, auth?: unknown, more: Record<string, unknown> = {},
): Promise<{ path: string; text: string }> {
  const result = await builder.createRequest(createInput(root, kind, auth, more));
  if (!result.success || !result.path) throw new Error(`create was refused: ${result.error}`);
  return { path: result.path, text: await read(result.path) };
}

/** Edit a request and return the new text; a refusal fails the test with its reason. */
export async function edit(path: string, updates: any): Promise<string> {
  const result = await builder.updateRequest(path, updates);
  if (!result.success) throw new Error(`edit was refused: ${result.error}`);
  return read(result.path ?? path);
}

/** Every file and folder below a root, for "nothing was written". */
export async function tree(root: string): Promise<string[]> {
  const entries = await fs.readdir(root, { recursive: true });
  return entries.map(String).sort();
}
