/**
 * A single read-back shape for a request, built from either on-disk format.
 *
 * The two parsers return different models — `BruFile` splits `meta`/`http` and
 * keeps scripts under `script`, `YamlRequest` splits `info`/`http` and keeps
 * scripts in a `runtime.scripts` array — so returning either one raw would put
 * the format difference back in front of the caller, which is exactly what the
 * read tools exist to hide. Everything here is normalized to the vocabulary the
 * write tools already use, so a read result can be edited and handed straight
 * back to `write_request`.
 */

import { refuseOnTransport, type AuthTransport } from './auth-apply.js';
import { isAutomatableGrant, NO_TOKEN_URL } from './auth-oauth2.js';
import { viewAuthFields } from './auth-writes.js';
import { readOAuth2 } from './oauth2-config.js';
import { transportKindOf } from './transport-writes.js';
import type {
  BruFile,
  BruParam,
  EnvFile,
  MultipartFormPart,
  BruFilePart,
  BruGraphql,
  FormUrlEncodedPart,
  YamlRequest,
  YamlParam,
} from './types.js';
import type { CollectionFormat } from './format-detector.js';

/** A header, query/path parameter, assertion or variable as read back. */
export interface RequestViewEntry {
  name: string;
  value: string;
  /** Present only when the entry is switched off on disk. */
  disabled?: boolean;
}

export interface RequestViewVar extends RequestViewEntry {
  local?: boolean;
}

/**
 * One multipart or form-urlencoded pair as read back.
 *
 * Deliberately not the parsers' own part types: those disagree on how a
 * switched-off pair is spelled and on whether a multipart part carries an
 * explicit kind, so passing either through would let the on-disk format show
 * through the body of an otherwise format-neutral view.
 */
export interface RequestViewPart {
  name: string;
  value: string | string[];
  /** `text` or `file`, for multipart parts only. */
  type?: string;
  contentType?: string;
  disabled?: boolean;
}

export interface RequestViewBody {
  type: string;
  content?: string;
  formData?: RequestViewPart[];
  formUrlEncoded?: RequestViewPart[];
  graphql?: BruGraphql;
  file?: BruFilePart[];
}

export interface RequestViewAuth {
  mode: string;
  config?: Record<string, unknown>;
}

export interface RequestView {
  filePath: string;
  format: CollectionFormat;
  name: string;
  type?: string;
  seq?: number;
  /** Runner tags, omitted when the request has none. */
  tags?: string[];
  /**
   * Absent for a kind that has no http block — grpc, ws. `type` identifies the
   * kind, and the kind's own target is surfaced in its own field.
   */
  method?: string;
  url?: string;
  headers: RequestViewEntry[];
  params: { query: RequestViewEntry[]; path: RequestViewEntry[] };
  body?: RequestViewBody;
  auth?: RequestViewAuth;
  scripts: Record<string, string>;
  assert: RequestViewEntry[];
  vars: { preRequest: RequestViewVar[]; postResponse: RequestViewVar[] };
  /**
   * Present only for the kind that has it. Without these two a gRPC or WebSocket
   * request read back as a name, a kind and nothing else: the http fields are
   * absent because it has no http block, so the target itself was invisible — a
   * silently incomplete answer, which for an agent is worse than the error these
   * files used to produce.
   */
  grpc?: RequestViewGrpc;
  websocket?: RequestViewWebsocket;
  settings?: Record<string, unknown>;
  docs?: string;
  /**
   * What the file says that the runner will not act on. A read tool that showed
   * an `ntlm` block without saying it is never applied would read as a
   * working credential, so the gap is reported rather than left to be inferred
   * from a run that quietly goes out unauthenticated.
   */
  notes: string[];
}

/**
 * One stored message of a gRPC or WebSocket request.
 *
 * The payloads themselves, not a count of them. For these two kinds the messages
 * ARE the request — the way a body is for an http one — so a read that returned
 * only how many there were could not answer whether the request says what its
 * author meant, which is the question this tool exists for. The count used to be
 * all that was reported, on the reasoning that inlining every message would make
 * reading a whole collection expensive; nothing reads this view but `read_request`,
 * which is asked about one named request at a time.
 *
 * `title` rather than `name` because that is what `write_request` accepts, so
 * the value reads back under the key it was written
 * with and a message can be edited by copying it out of here.
 */
export interface RequestViewMessage {
  /** Bruno defaults an untitled message to "message N" by position. */
  title?: string;
  content: string;
  /** WebSocket only, and editor-facing: text, json or xml. Nothing validates it. */
  type?: string;
  /**
   * WebSocket only. Whether the runner will send this message — resolved, not
   * copied, because the two dialects express the same fact differently: `.bru`
   * can only say "selected" by carrying the flag, so an omitted flag there means
   * not sent, while a `.yml` message is sent unless it states `selected: false`.
   * Reporting the key exactly as the file spells it would make the same request
   * read differently in each format, which is the difference this layer hides.
   */
  selected?: boolean;
}

/** What a gRPC request holds, as read back. */
export interface RequestViewGrpc {
  url: string;
  method?: string;
  protoPath?: string;
  methodType?: string;
  /** The stored request messages, in order. A unary call uses the first. */
  messages: RequestViewMessage[];
  /** gRPC's own credential block. Only this kind has one. */
  metadata?: RequestViewEntry[];
}

/**
 * What a WebSocket request holds. No method, proto path or metadata: it has one
 * target, no service definition, and its credentials are ordinary headers, which
 * the view already reports under `headers`.
 */
export interface RequestViewWebsocket {
  url: string;
  /** The messages sent in order once the socket is open. */
  messages: RequestViewMessage[];
}

/** Every auth mode a run acts on, but for oauth2, where the grant decides. Any other is kept in the file and not applied. */
const APPLIED_AUTH_MODES = new Set([
  'none', 'inherit', 'bearer', 'basic', 'api-key', 'apikey', 'digest', 'awsv4',
]);

/**
 * A message as either dialect's model holds it. Both spell the payload `content`
 * and the label `name`; only the WebSocket half of either carries the other two.
 */
interface StoredMessage {
  name?: string;
  content?: string;
  type?: string;
  selected?: boolean;
}

/**
 * One message, as read back.
 *
 * `selectedWhenUnstated` is the dialect's answer to a message that says nothing
 * about being selected, and it differs by format rather than by preference — see
 * `RequestViewMessage.selected`. Passing it in keeps the resolution here, beside
 * the field it resolves, instead of at each caller.
 */
function message(stored: StoredMessage, selectedWhenUnstated?: boolean): RequestViewMessage {
  const view: RequestViewMessage = { content: stored.content ?? '' };
  // An empty name is how a `.yml` file spells "untitled" — the flat single-message
  // shape this server writes has no title at all, and the parser fills in `''`.
  // The runner reads that the same way, labelling such a message by position, so
  // reporting `title: ""` would be a title where the file has none.
  if (stored.name !== undefined && stored.name.length > 0) view.title = stored.name;
  if (stored.type !== undefined) view.type = stored.type;
  if (selectedWhenUnstated !== undefined) {
    view.selected = stored.selected ?? selectedWhenUnstated;
  }
  return view;
}

function entry(name: string, value: string, disabled?: boolean): RequestViewEntry {
  return disabled ? { name, value, disabled: true } : { name, value };
}

function authNotes(
  mode: string | undefined,
  config: Record<string, unknown> | undefined,
  transport: AuthTransport,
): string[] {
  if (!mode || mode === 'inherit') return [];
  const refused = refuseOnTransport({ ...config, type: mode }, transport);
  if (refused?.outcome === 'refused') return [`a run refuses to send this request: ${refused.reason}`];
  if (mode === 'oauth2') {
    const { grantType: grant, accessTokenUrl, autoFetchToken } = readOAuth2(config ?? {});
    if (!isAutomatableGrant(grant)) {
      return [`oauth2 grant "${grant ?? 'unset'}" is stored in the file but not applied at run time; only client_credentials and password are`];
    }
    if (!accessTokenUrl) return [`a run refuses to send this request: ${NO_TOKEN_URL}`];
    return autoFetchToken === false
      ? ['autoFetchToken is false, so a run does not fetch the token; it sends the request without one unless an earlier request of the group fetched it']
      : [];
  }
  if (APPLIED_AUTH_MODES.has(mode)) return [];
  return [`auth mode "${mode}" is stored in the file but not applied at run time; the request is sent without that credential`];
}

/** A `.bru` file names the mode and holds the credential in two places, and can have the first alone. */
function bruAuthNotes(mode: string | undefined, config: Record<string, unknown> | undefined, type: string | undefined): string[] {
  if (!config && mode && mode !== 'none' && mode !== 'inherit') {
    return [`the file has no auth:${mode === 'api-key' ? 'apikey' : mode} block; a run sends the request without a credential`];
  }
  return authNotes(mode, config, transportKindOf(type) ?? 'http');
}

/**
 * Drop the empty containers so a request without a body, auth or docs reads as
 * absent rather than as an empty one. `headers`, `params`, `assert`, `vars` and
 * `scripts` always appear: an empty list there is a fact about the request, and
 * an agent checking "does this send an Authorization header" should not have to
 * distinguish a missing key from an empty one.
 */
function compact(view: RequestView): RequestView {
  if (view.body && view.body.type === 'none') delete view.body;
  if (view.settings && Object.keys(view.settings).length === 0) delete view.settings;
  if (view.docs === undefined || view.docs === '') delete view.docs;
  if (view.type === undefined) delete view.type;
  if (view.seq === undefined) delete view.seq;
  // Absent rather than empty, so a request with no tags does not read as one
  // whose tags were removed.
  if (view.tags === undefined) delete view.tags;
  // Absent for the kinds that have no such block, so an http request's view is
  // exactly what it was before these two fields existed.
  if (view.grpc === undefined) delete view.grpc;
  if (view.websocket === undefined) delete view.websocket;
  return view;
}

/**
 * The gRPC summary, built from either dialect's model.
 *
 * The two callers differ only in how they spell the switched-off flag on a
 * metadata entry — `.bru` records `enabled: false`, the run model `disabled: true`
 * — so each passes an already-normalised list rather than this function learning
 * both polarities.
 */
function grpcSummary(
  block: {
    url: string;
    method?: string;
    protoPath?: string;
    methodType?: string;
    messages?: StoredMessage[];
  },
  metadata: RequestViewEntry[] | undefined,
): RequestViewGrpc {
  const summary: RequestViewGrpc = {
    url: block.url,
    // No `selected` and no `type`: a gRPC message has neither in either dialect.
    messages: (block.messages ?? []).map((m) => message(m)),
  };
  if (block.method !== undefined) summary.method = block.method;
  if (block.protoPath !== undefined) summary.protoPath = block.protoPath;
  if (block.methodType !== undefined) summary.methodType = block.methodType;
  if (metadata?.length) summary.metadata = metadata;
  return summary;
}

function websocketSummary(
  block: { url: string; messages?: StoredMessage[] },
  selectedWhenUnstated: boolean,
): RequestViewWebsocket {
  return {
    url: block.url,
    messages: (block.messages ?? []).map((m) => message(m, selectedWhenUnstated)),
  };
}

function bruAuthConfig(bru: BruFile): Record<string, unknown> | undefined {
  const auth = bru.auth;
  if (!auth) return undefined;
  // The mode names its own sub-object; anything else on the block belongs to a
  // different mode and would be misleading to report as this one's config.
  const config = (auth as unknown as Record<string, unknown>)[
    auth.type === 'api-key' ? 'apikey' : auth.type
  ];
  if (!config || typeof config !== 'object') return undefined;
  return viewAuthFields(auth.type, config as Record<string, unknown>);
}

/** A form-urlencoded pair, in the view's own vocabulary. */
function pairPart(p: FormUrlEncodedPart): RequestViewPart {
  const part: RequestViewPart = { name: p.name, value: p.value };
  if (p.enabled === false) part.disabled = true;
  return part;
}

/**
 * A multipart part. The kind defaults to `text` because only one of the two
 * parsers fills it in, and a part whose kind is absent in one format and
 * `text` in the other would read as a difference between the requests rather
 * than a difference between the files they came from.
 */
function multipartPart(p: MultipartFormPart): RequestViewPart {
  const part: RequestViewPart = { name: p.name, value: p.value, type: p.type ?? 'text' };
  if (p.contentType !== undefined) part.contentType = p.contentType;
  if (p.enabled === false) part.disabled = true;
  return part;
}

function bruParams(params: BruParam[] | undefined, kind: 'query' | 'path'): RequestViewEntry[] {
  return (params ?? [])
    .filter((p) => p.type === kind)
    .map((p) => entry(p.name, p.value, p.enabled === false));
}

function fromBru(bru: BruFile, filePath: string): RequestView {
  // `headersList` carries the enabled flag; `headers` is the flattened map kept
  // for callers that only want name/value. Preferring the list means a disabled
  // header is reported as disabled instead of as an active one.
  const headers: RequestViewEntry[] = bru.headersList
    ? bru.headersList.map((h) => entry(h.name, h.value, h.enabled === false))
    : Object.entries(bru.headers ?? {}).map(([name, value]) => entry(name, value));

  const scripts: Record<string, string> = {};
  const preRequest = bru.script?.['pre-request']?.exec;
  const postResponse = bru.script?.['post-response']?.exec;
  const tests = bru.tests?.exec;
  if (preRequest?.length) scripts['pre-request'] = preRequest.join('\n');
  if (postResponse?.length) scripts['post-response'] = postResponse.join('\n');
  if (tests?.length) scripts.tests = tests.join('\n');

  const body: RequestViewBody = { type: bru.body?.type ?? bru.http?.body ?? 'none' };
  if (bru.body?.content !== undefined) body.content = bru.body.content;
  if (bru.body?.formData) body.formData = bru.body.formData.map(multipartPart);
  if (bru.body?.formUrlEncoded) body.formUrlEncoded = bru.body.formUrlEncoded.map(pairPart);
  if (bru.body?.graphql) body.graphql = bru.body.graphql;
  if (bru.body?.file) body.file = bru.body.file;

  // A credential has a block of its own; `inherit` is only a word in the block of the kind.
  const mode = bru.auth?.type ?? bru.http?.auth ?? bru.ws?.auth ?? bru.grpc?.auth;

  return compact({
    filePath,
    format: 'bru',
    name: bru.meta.name,
    type: bru.meta.type,
    seq: bru.meta.seq,
    tags: bru.meta.tags,
    // Absent for a grpc or ws request; `type` above is what identifies it, and
    // its own target is surfaced separately.
    method: bru.http?.method,
    url: bru.http?.url,
    // `.bru` records `enabled: false` and omits the key when enabled; the view
    // reports `disabled: true` and omits it when enabled. Forwarding the flag
    // unchanged would show a switched-off credential as live.
    grpc: bru.grpc
      ? grpcSummary(
        bru.grpc,
        bru.metadata?.map((m) => entry(m.name, m.value, m.enabled === false)),
      )
      : undefined,
    // `.bru` selects a message only by carrying the flag, so an omitted one is
    // a message the runner will not send.
    websocket: bru.ws ? websocketSummary(bru.ws, false) : undefined,
    headers,
    params: {
      query: bruParams(bru.params, 'query'),
      path: bruParams(bru.params, 'path'),
    },
    body,
    auth: mode && mode !== 'none' ? { mode, config: bruAuthConfig(bru) } : undefined,
    scripts,
    assert: (bru.assertions ?? []).map((a) => entry(a.name, a.value, a.enabled === false)),
    vars: {
      preRequest: (bru.varSets?.req ?? []).map((v) => ({
        ...entry(v.name, v.value, v.enabled === false),
        ...(v.local ? { local: true } : {}),
      })),
      postResponse: (bru.varSets?.res ?? []).map((v) => ({
        ...entry(v.name, v.value, v.enabled === false),
        ...(v.local ? { local: true } : {}),
      })),
    },
    settings: bru.settings as Record<string, unknown> | undefined,
    docs: bru.docs,
    notes: bruAuthNotes(mode, bruAuthConfig(bru), bru.meta.type),
  });
}

// The `.yml` runtime slots use the executor's vocabulary; the MCP surface uses
// the `.bru` names, and the write tools already accept both. Reading back under
// one set of names is what keeps a read/edit/write round-trip from renaming a
// script's slot.
const YAML_SCRIPT_SLOTS: Record<string, string> = {
  'before-request': 'pre-request',
  'after-response': 'post-response',
  tests: 'tests',
};

function yamlParams(params: YamlParam[] | undefined, kind: 'query' | 'path'): RequestViewEntry[] {
  return (params ?? [])
    // `type` is optional in the format and defaults to a query parameter.
    .filter((p) => (p.type ?? 'query') === kind)
    .map((p) => entry(p.name, p.value, p.disabled === true));
}

function fromYaml(yaml: YamlRequest, filePath: string): RequestView {
  const scripts: Record<string, string> = {};
  for (const script of yaml.runtime?.scripts ?? []) {
    const slot = YAML_SCRIPT_SLOTS[script.type];
    if (slot) scripts[slot] = script.code;
  }

  let body: RequestViewBody | undefined;
  const raw = yaml.http?.body;
  if (raw) {
    body = { type: raw.type };
    const data = raw.data;
    if (typeof data === 'string') {
      body.content = data;
    } else if (Array.isArray(data)) {
      if (raw.type === 'form-urlencoded') {
        body.formUrlEncoded = (data as FormUrlEncodedPart[]).map(pairPart);
      } else {
        body.formData = (data as MultipartFormPart[]).map(multipartPart);
      }
    } else if (data) {
      body.graphql = data;
    }
  }

  // The parser refuses a request without any of the three.
  const auth = (yaml.http ?? yaml.grpc ?? yaml.websocket!).auth;
  const mode = typeof auth === 'string' ? auth : auth?.type;
  let config: Record<string, unknown> | undefined;
  if (auth && typeof auth !== 'string') {
    const { type: _type, ...rest } = auth;
    if (Object.keys(rest).length > 0) config = viewAuthFields(mode!, rest);
  }

  return compact({
    filePath,
    format: 'yaml',
    name: yaml.info.name,
    type: yaml.info.type,
    seq: yaml.info.seq,
    tags: yaml.info.tags,
    // Absent for a grpc or ws request; `type` above identifies the kind, and the
    // block below carries the target.
    method: yaml.http?.method,
    url: yaml.http?.url,
    grpc: yaml.grpc
      ? grpcSummary(
        yaml.grpc,
        yaml.grpc.metadata?.map((m) => entry(m.name, m.value, m.disabled === true)),
      )
      : undefined,
    // `.yml` states the flag either way when this server writes it, and the
    // runner skips only on an explicit `selected: false`, so a hand-written file
    // that omits it has a message that IS sent.
    websocket: yaml.websocket ? websocketSummary(yaml.websocket, true) : undefined,
    // A WebSocket request's credentials are ordinary headers, but `.yml` nests
    // them inside the `websocket` block while `.bru` puts them in the top-level
    // `headers` block the http path already reads. Without this fallback the same
    // request read back with its headers from one dialect and without them from
    // the other — which is exactly the format difference this layer exists to
    // hide. gRPC is not here: its credentials are a `metadata` block of its own,
    // reported under `grpc` in both dialects.
    headers: (yaml.http?.headers ?? yaml.websocket?.headers ?? [])
      .map((h) => entry(h.name, h.value, h.disabled === true)),
    params: {
      query: yamlParams(yaml.http?.params, 'query'),
      path: yamlParams(yaml.http?.params, 'path'),
    },
    body,
    auth: mode && mode !== 'none' ? { mode, config } : undefined,
    scripts,
    assert: (yaml.assert ?? []).map((a) => entry(a.name, a.value, a.disabled === true)),
    vars: {
      preRequest: (yaml.vars?.preRequest ?? []).map((v) => ({
        ...entry(v.name, v.value, v.disabled === true),
        ...(v.local ? { local: true } : {}),
      })),
      postResponse: (yaml.vars?.postResponse ?? []).map((v) => ({
        ...entry(v.name, v.value, v.disabled === true),
        ...(v.local ? { local: true } : {}),
      })),
    },
    settings: yaml.settings as Record<string, unknown> | undefined,
    docs: yaml.docs,
    notes: authNotes(mode, config, yaml.http ? 'http' : yaml.grpc ? 'grpc' : 'ws'),
  });
}

/**
 * Normalize a parsed request into the shared read-back shape.
 *
 * @param parsed    What the format's reader returned for this file
 * @param format    The collection format the file was parsed as
 * @param filePath  Echoed back so the caller can feed it to write_request
 */
export function toRequestView(
  parsed: BruFile | YamlRequest,
  format: CollectionFormat,
  filePath: string,
): RequestView {
  return format === 'yaml'
    ? fromYaml(parsed as YamlRequest, filePath)
    : fromBru(parsed as BruFile, filePath);
}

export interface EnvironmentViewVariable {
  name: string;
  /**
   * Absent for a secret. Neither file format stores a secret's value — `.bru`
   * writes the name alone under `vars:secret`, `.yml` writes `secret: true`
   * with no `value` key — so there is no value on disk to return, and emitting
   * an empty string here would read as "the secret is blank".
   */
  value?: string | number | boolean;
  disabled?: boolean;
  secret?: boolean;
}

export interface EnvironmentView {
  collectionPath: string;
  name: string;
  variables: EnvironmentViewVariable[];
  /** Top-level keys the model does not name, e.g. Bruno's `color`. */
  extra?: Record<string, unknown>;
  notes: string[];
}

/**
 * Normalize a parsed environment file into the read-back shape.
 *
 * Values are returned as stored. Only secrets are withheld, and only because
 * nothing was stored for them in the first place.
 */
export function toEnvironmentView(
  envFile: EnvFile,
  collectionPath: string,
  name: string,
): EnvironmentView {
  const variables: EnvironmentViewVariable[] = (envFile.variables ?? []).map((v) => {
    const out: EnvironmentViewVariable = { name: v.name };
    if (v.secret) {
      out.secret = true;
    } else if (v.value !== undefined) {
      out.value = v.value;
    }
    if (v.disabled) out.disabled = true;
    return out;
  });

  const notes: string[] = [];
  const secretCount = variables.filter((v) => v.secret).length;
  if (secretCount > 0) {
    notes.push(
      `${secretCount} variable(s) are marked secret. Bruno stores only the name for a secret, never the value, so no value is available to return.`,
    );
  }

  const view: EnvironmentView = { collectionPath, name, variables, notes };
  if (envFile.extra && Object.keys(envFile.extra).length > 0) view.extra = envFile.extra;
  return view;
}
