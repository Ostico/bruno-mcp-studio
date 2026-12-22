/**
 * Schema fragments shared by more than one tool.
 */

import { z } from 'zod';

export const inlineScriptsSchema = z.object({
  'pre-request': z.string().optional(),
  'post-response': z.string().optional(),
  tests: z.string().optional(),
  'before-request': z.string().optional(),
  'after-response': z.string().optional(),
}).optional().describe(
  'Inline scripts to persist with the request. Keys: pre-request, post-response, tests (aliases ' +
    'before-request/after-response accepted). IMPORTANT for tests/post-response: only assertions inside a ' +
    'test() block are reported. Write test("status is 200", function() { ' +
    'expect(res.getStatus()).to.equal(200); }); — a bare top-level expect() still runs, but a passing one ' +
    'records nothing, so run_collection reports "tests": []. Available: ' +
    'res.getStatus()/getStatusText()/getHeader(name)/getHeaders()/getBody()/getResponseTime(), ' +
    'res.getStopReason()/getCloseCode()/getSessionTruncated() on a websocket request, reporting the same ' +
    'session outcome the result does (all null or false on an HTTP response), bru.setVar(name, ' +
    'value)/getVar(name)/getEnvVar(name)/hasEnvVar(name), and expect(actual) with ' +
    '.to.equal/.contain/.include, .to.have.property/.lengthOf, .to.be.a/.an, ' +
    '.to.be.above/.below/.at.least/.at.most (aliases .gt/.lt/.gte/.lte/.greaterThan/.lessThan), ' +
    '.to.be.within(min, max), .to.be.oneOf([...]), .to.match(/re/), .to.startWith/.endWith, ' +
    '.to.be.true/.false/.null/.undefined/.empty/.json, and .to.not.* negations. VARIABLES: ' +
    'bru.getVar(name) reads every layer; bru.getEnvVar/getCollectionVar/getFolderVar/getRequestVar(name) ' +
    'read one each. bru.deleteVar(name) drops what a script set. There is no setEnvVar. REQUEST: req has ' +
    'Bruno\'s getters in every script, and setters like setMethod/deleteHeader. RETURN TYPE: ' +
    'res.getBody() returns the response already parsed when the Content-Type is application/json or a ' +
    '+json type (raw text otherwise). Access fields directly — res.getBody().field — and do NOT ' +
    'JSON.parse() it, which throws SyntaxError: "[object Object]" is not valid JSON.',
);

/**
 * One declared assertion, shared by write_request.
 *
 * Declared assertions are evaluated after the post-response script, so they can
 * read anything a script or a `vars:post-response` entry set. Unlike a bare
 * `expect()` in a script, they need no `test()` wrapper to be reported.
 */
export const assertionEntrySchema = z.object({
  name: z.string().min(1).describe(
    'Left-hand expression, evaluated against the response. Examples: res.status, ' +
    'res.body.id, res.body.items.length, res.headers["content-type"], ' +
    'res.responseTime, bru.getVar("token").'
  ),
  value: z.string().min(1).describe(
    'Operator plus operand. 28 operators: eq, neq, gt, gte, lt, lte, in, notIn, contains, notContains, ' +
      'length, matches, notMatches, startsWith, endsWith, between, and 12 that take NO operand: isEmpty, ' +
      'isNotEmpty, isNull, isUndefined, isDefined, isTruthy, isFalsy, isJson, isNumber, isString, ' +
      'isBoolean, isArray. Prefix any with "not " to negate. Examples: "eq 200", "between 200, 299", ' +
      '"matches /^v[0-9]+$/", "isNumber". An unrecognised operator becomes an eq against the whole string, ' +
      'matching Bruno.'
  ),
  disabled: z.boolean().optional().describe('Omit to keep the assertion active.'),
});

/** One declared variable, shared by write_request. */
export const varEntrySchema = z.object({
  name: z.string().min(1),
  value: z.string().describe(
    'For preRequest: RAW text, with {{placeholders}} resolved against variables ' +
    'declared earlier. For postResponse: a JS EXPRESSION evaluated against the ' +
    'response, e.g. res.body.id or res.body.items.length * 2.'
  ),
  disabled: z.boolean().optional().describe('Omit to keep the variable active.'),
  local: z.boolean().optional().describe('Pre-request only: keep out of the runtime store.'),
});

/**
 * Declared `vars` blocks. The two halves are asymmetric on purpose, matching
 * Bruno: pre-request values are raw text folded into interpolation BEFORE the
 * request is built, post-response values are expressions evaluated against the
 * response and stored with bru.setVar.
 */
export const requestVarsSchema = z.object({
  preRequest: z.array(varEntrySchema).optional(),
  postResponse: z.array(varEntrySchema).optional(),
}).optional();

/**
 * The request-level `settings` block, as write_request accepts it. Transport
 * behaviour, not payload.
 *
 * Every field is optional and omitting one writes no key for it, leaving the
 * runtime fallback described in each field below. On write_request the fields
 * are merged one by one over what the file already had, so setting one does not
 * clear the others.
 */
export const requestSettingsSchema = z.object({
  timeout: z.number().int().nonnegative().optional().describe(
    'Milliseconds, capping two separate things, and 0 does not mean the same to both. The request ' +
      'itself: 0 means no deadline at all, and the 30000ms default is reached only by a request whose file ' +
      'carries no timeout key, which a .yml request written here never does — that dialect always writes a ' +
      'fully resolved settings block, and an unset timeout is written as 0. So pass a positive value for a ' +
      'deadline on a .yml request. The per-script budget shared by pre-request, post-response and tests, ' +
      'including time spent in bru.sleep, setTimeout and setInterval, cannot be switched off: 0 and an ' +
      'unset timeout both leave it at its 5000ms default, and only a positive value raises it. A script ' +
      'that waits longer than its budget is aborted.'
  ),
  followRedirects: z.boolean().optional().describe(
    'Whether a 3xx Location is followed. REDIRECTS ARE FOLLOWED WHEN THIS IS UNSET. Set false to receive ' +
      'the 3xx response itself. This matters for more than the status code: a Set-Cookie issued on the 3xx ' +
      'is consumed by the redirect hop and is not visible on the final response, so a login or ' +
      'password-reset endpoint that returns its session cookie alongside a 302 looks like it issued no ' +
      'cookie at all, and the following request fails as unauthenticated.'
  ),
  maxRedirects: z.number().int().nonnegative().optional().describe(
    'Maximum redirect hops to follow. Defaults to 5 when unset, as it does in Bruno. Irrelevant once ' +
    'followRedirects is false; 0 likewise stops the first hop being followed.'
  ),
  encodeUrl: z.boolean().optional().describe(
    'Whether the URL and query string are percent-encoded before the request is sent. The default is ' +
      'two-valued, reproducing upstream Bruno: a request with NO settings block sends its URL raw (off), ' +
      'but a request that HAS a settings block not mentioning encodeUrl encodes it (on). So adding a ' +
      'settings block for some other reason — say timeout on a request that had none — turns URL encoding ' +
      'on as a side effect. Pass encodeUrl: false alongside to keep the URL raw.'
  ),
  keepAliveInterval: z.number().int().nonnegative().optional().describe(
    'WebSocket requests only: milliseconds between the pings Bruno sends to hold the connection open, ' +
      'where 0 means never. A .yml WebSocket request always carries the key and records an unset value as ' +
      '0, so this is how you change it; on .bru it is written only when you supply it. read_request reads ' +
      'it back either way. This server\'s own runner sends no periodic pings — it answers a ping the peer ' +
      'sends and records both frames — so the value is carried for Bruno rather than acted on here.'
  ),
}).optional().describe(
  'Request-level settings: transport behaviour (timeouts, redirects, URL encoding), not payload. What ' +
    'reaches the file depends on the dialect, because Bruno\'s own two writers differ: a .yml request ' +
    'always carries a fully resolved settings block whether or not you pass one, while a .bru request ' +
    'carries only what you supply. Fields are merged individually over the existing block, so setting one ' +
    'does not clear the rest. Note encodeUrl: in .bru, creating a block at all changes the URL-encoding ' +
    'default.'
);

/**
 * A request body, shared by every tool that accepts one.
 *
 * One definition on purpose. The tools that write a body each carried their own
 * copy and they drifted: one of them offered six body types and no parts at all,
 * so a request could name a multipart body and then have no way to say what was
 * in it. The type list here is the full `BodyType` union the writers support,
 * not a subset of it.
 */
export const requestBodySchema = z.object({
  type: z.enum([
    'none', 'json', 'text', 'xml', 'sparql', 'graphql',
    'form-data', 'multipart-form', 'form-urlencoded', 'file', 'binary',
  ]),
  content: z.string().optional()
    .describe(
      'The payload as text. For graphql this is the query; for file it is the one-file ' +
      'shorthand for files[0].filePath.',
    ),
  formData: z.array(z.object({
    name: z.string(),
    value: z.union([z.string(), z.array(z.string())]),
    type: z.enum(['text', 'file']).optional(),
    contentType: z.string().optional(),
  })).optional()
    .describe(
      'Key/value parts, and the only field here that carries them: multipart/form-data parts for ' +
        'body.type "form-data" or "multipart-form", and the pairs of a "form-urlencoded" body, which ' +
        'read_request returns under formUrlEncoded rather than here (a form-urlencoded body can also be ' +
        'given as an encoded string in `content`). The per-entry type and contentType describe a multipart ' +
        'part and are rejected on a form-urlencoded body, where every pair is text and neither field is ' +
        'stored.',
    ),
  variables: z.string().optional()
    .describe(
      'GraphQL variables, as raw JSON text. Kept as text end to end, so a {{placeholder}} ' +
      'inside it survives to substitution time.',
    ),
  files: z.array(z.object({
    filePath: z.string(),
    contentType: z.string().optional(),
    selected: z.boolean().optional(),
  })).optional()
    .describe(
      'File body parts. `content` is the one-file shorthand; use this to set a content type, deselect an ' +
        'entry, or send more than one. Only the first selected entry is sent, which is what Bruno does; an ' +
        'entry defaults to selected, and the flag is always written, because a .yml entry without it is ' +
        'one Bruno sends no body for.',
    ),
}).optional();

/**
 * The WebSocket-only half of an authoring input, shared by the tools that write
 * requests.
 *
 * A nested object rather than more flat arguments, matching `run_collection`:
 * a caller who never authors a WebSocket request never sees a WebSocket field.
 */
export const websocketAuthoringSchema = z.object({
  messages: z.array(z.object({
    title: z.string().optional()
      .describe('Name of the message. Defaults to "message N" by position, as Bruno does.'),
    type: z.string().optional()
      .describe(
        'How Bruno\'s editor should treat the payload: text, json or xml. Nothing validates ' +
        'it, and every frame is sent as text — there is no binary send path.',
      ),
    content: z.string()
      .describe('The payload, sent verbatim after variable substitution.'),
    selected: z.boolean().optional()
      .describe(
        'Whether the message is sent. Defaults to true, and is written for every message ' +
        'that is sent, because a message without it is one Bruno will not send. A false is ' +
        'written as such in .yml; .bru can only record it by omitting the flag, which reads ' +
        'back as absent rather than false.',
      ),
  })).optional()
    .describe('Messages sent in order once the socket is open.'),
}).optional()
  .describe('WebSocket-only fields. Applies to kind "websocket" and is refused otherwise.');

export const grpcAuthoringSchema = z.object({
  method: z.string().optional()
    .describe(
      'The fully qualified RPC method, e.g. "/greet.Greeter/SayHello". Not an HTTP verb, ' +
      'which is why it is here and not in the top-level method argument.',
    ),
  // SECURITY: verbatim
  protoPath: z.string().optional()
    .describe(
      'The .proto file describing the service, relative to the collection. Must already ' +
      'exist inside the collection: a path resolving outside it is refused, symlinks ' +
      'included, as is one whose imports leave it however many hops in. Stored relative ' +
      'to the collection whichever spelling is given, so the request survives being ' +
      'cloned elsewhere.',
    ),
  methodType: z.enum(['unary', 'client-streaming', 'server-streaming', 'bidi-streaming']).optional()
    .describe(
      'The RPC shape. All four are written, because Bruno writes all four; note that this ' +
      'server can only run "unary" today, so the others author a request Bruno can send ' +
      'and run_collection will refuse.',
    ),
  messages: z.array(z.object({
    title: z.string().optional()
      .describe('Name of the message. Defaults to "message N" by position, as Bruno does.'),
    content: z.string()
      .describe('The payload as JSON text. Empty content is written as {}, as Bruno writes it.'),
  })).optional()
    .describe('Request messages. A unary call uses the first.'),
}).optional()
  .describe(
    'gRPC-only fields. Applies to kind "grpc" and is refused otherwise. Headers given for a ' +
    'gRPC request are written as metadata, which is that transport\'s only header surface.',
  );

