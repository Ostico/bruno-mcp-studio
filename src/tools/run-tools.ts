/**
 * MCP tool registrations: run tools.
 *
 * Moved out of server.ts unchanged apart from `this.` becoming `ctx.`.
 */

import { isAbsolute, resolve, sep } from 'node:path';
import { z } from 'zod';
import { RequestExecutor } from '../bruno/request-executor.js';
import type { GroupInput } from '../bruno/run-plan.js';
import { forkingScriptRunner } from '../bruno/sandbox-host.js';
import { normalizeVariableOverrides } from '../bruno/runtime-variables.js';
import { validateToolPath } from './tool-path.js';
import type { ToolContext } from './context.js';

/**
 * Every sentence marked `// SECURITY: verbatim` states a security consequence and is exempt
 * from every compression rule: the SSRF refusal contract, per-group isolation, what
 * response-header masking does and does not withhold, that run-level variables are never
 * written to a file, and what a report file redacts. A caller who misreads one can leak a
 * credential across identities, write a secret to disk, or read a refusal as a network
 * failure and retry it forever.
 */

// SECURITY: verbatim
const GROUP_ISOLATION =
  'Each group owns its OWN variable store and cookie jar, so nothing a group sets — a bru.setVar, a ' +
    'session cookie — is visible to any other group. That is what makes running the same five requests as ' +
    'alice and as bob in one call safe.';

// SECURITY: verbatim
const RESPONSE_HEADER_MASKING =
  'credential-named values are masked, and set-cookie is a LIST — one entry per cookie — whose entries ' +
    'keep every attribute (HttpOnly, Secure, SameSite, Path, Max-Age) and withhold only the cookie value, ' +
    'so a cookie-flag or HSTS check is one call.';

// SECURITY: verbatim
const SSRF_CONTRACT =
  'Outbound requests are SSRF-filtered: targets resolving to private, loopback, link-local or otherwise ' +
    'reserved addresses are refused unless the server operator has allowlisted them, and a refusal is ' +
    'reported per-request as an "SSRF blocked" error with status 0.';

const RUN_COLLECTION_DESCRIPTION = [
  'Execute requests in a Bruno collection and run their test scripts.',
  'SUBSET: requests is an ORDERED list of .yml/.bru paths, absolute or relative to collectionPath; a ' +
    'directory expands recursively. Duplicates allowed, and run twice. Omit to run the whole collection. ' +
    'Pass requests OR groups, never both.',
  `GROUPS: one call, more than one identity or configuration. ${GROUP_ISOLATION}`,
  'ITERATIONS: data or dataFile runs a group once per row, the row bound as variables. Each row is its ' +
    'own group — same name, own index, own iterationIndex — with that same isolation. Rows are ' +
    'independent: a failing row does not stop later rows. Ceiling 1000 rows per scope.',
  'PARALLELISM: parallel on the run fans groups out; parallel on a group fans that group\'s requests ' +
    'out. A group is serial unless it says otherwise, whatever the run does. seq no longer constrains ' +
    'execution — default order and reporting order only — so two requests in one parallel group run at the ' +
    'same moment and may contend on the store they share. startAfter holds a group until a named group has ' +
    'completed a given number of its requests, connecting a listener before a trigger fires; needs ' +
    'parallel on the run. Chains allowed; cycles, and gates that can never open, are ' +
    'refused before anything runs. If the group waited on ends early, the waiting group reports that as ' +
    'its error instead of starting.',
  'RESULTS are group-shaped: each groups[] entry carries its own summary, results, capturedVariableNames ' +
    'and capturedVariables; the top-level summary is the run. Run-wide warnings are top-level, so a ' +
    'captureVariables name is reported unset only when NO group set it. There is no top-level results ' +
    'array, not even with no groups. A crashed group reports ' +
    'error and counts as one failure.',
  `RESPONSE DATA: every result carries the response body (response_body, response_content_type, ` +
    `response_body_truncated) unless includeResponseBody is false; maxResponseBodyBytes caps it. Every ` +
    `result also carries response_headers, no test script needed; includeResponseHeaders false omits them, ` +
    `maxResponseHeaderBytes bounds one value, and includeResponseBody false bounds the body only, never ` +
    `the headers: ${RESPONSE_HEADER_MASKING} A websocket result's response_headers hold its handshake ` +
    `response (the 101), the only place a session cookie or a negotiated sec-websocket-protocol is visible ` +
    `for that transport; a gRPC result reports metadata under grpc instead.`,
  'ORDER: within a group, the order given; a directory expands by seq scoped to its own folder, ' +
    'subfolders before that folder\'s loose requests, ties by filename. An unparseable file is skipped ' +
    'when DISCOVERED (whole collection, or directory expansion): parseErrors counts them, parseFailures ' +
    'names each with its reason. A file you NAMED is not skipped: it fails the group that named it, ' +
    'reported as that group\'s error, and other groups still run. A named request that does not exist goes ' +
    'to that group\'s missingRequests and fails nothing.',
  'TRANSPORTS: http, graphql, grpc, websocket. Any other kind is refused per-request with status 0 and a ' +
    'named reason, leaving the rest of the group alone. A gRPC result carries grpc: status code (0 is OK ' +
    'and is NOT the refusal sentinel — status 0 with an error and no grpc detail is a refusal), method, ' +
    'redacted metadata. A websocket result carries websocket: transcript, stop_reason (count, timeout, ' +
    'bytes, closed, error) and truncated, true for the three that cut a session short. Frame contents are ' +
    'recorded only when websocket.includePayloads is on.',
  'ASSERTING ON A TRANSPORT: on a websocket result res.getBody() IS the transcript array and ' +
    'res.getStatus() is ALWAYS 0 — a session has no status, so a test on it asserts a constant and cannot ' +
    'fail. The outcome is res.getStopReason() (also res.stopReason and res.statusText, same string), ' +
    'res.getCloseCode() for the peer\'s close code (null when it sent none, ordinary for a session stopped ' +
    'by its own bound), and res.getSessionTruncated(). Each returns what that result\'s websocket detail ' +
    'reports. On a gRPC result ' +
    'res.getStatus() is the gRPC code, res.statusText the server details or code name, res.getBody() the ' +
    'parsed message.',
  'SIMULTANEITY IS PER CALL: groups plus parallel are the only way to make two things happen at the same ' +
    'moment. Two separate calls are not serialised by this server, and nothing here decides when the ' +
    'second starts: that is the client\'s scheduling, typically seconds apart. One identity listening ' +
    'while another triggers must be ONE call with parallel groups.',
  'Every result carries the path of the request file it came from.',
  'STOPPING EARLY: bail stops the run at the first request that fails or whose tests fail. Everything ' +
    'after comes back skipped: true, skipReason "bail", counted in summary.skipped and in neither passed nor ' +
    'failed; the run carries a bail object naming the reason, the request it stopped at and how many were ' +
    'skipped. Nothing cancels a request in flight, so under parallel the ones already started still finish ' +
    'and are reported normally. One a script skipped or jumped over has skipReason "script".',
  'REPORT FILES: report also writes the run to disk — JUnit XML for CI, HTML for a person — at a path ' +
    'inside the collection; what was written comes back under reports.',
  `${SSRF_CONTRACT}`,
].join(' ');

export function registerRunCollectionTool(ctx: ToolContext): void {
  ctx.server.registerTool(
    'run_collection',
    {
      title: 'Run Collection',
      description: RUN_COLLECTION_DESCRIPTION,
      inputSchema: {
        collectionPath: z.string().min(1, 'Collection path is required').describe('Absolute path to collection root directory. Use the path returned by list_collections.'),
        environment: z.string().optional().describe('Environment name to use (e.g. "dev", "staging"). Get available names from get_collection_stats.'),
        collectionRoot: z.string().optional().describe('The collection that collectionPath belongs to, when running a subfolder of one: environments ' +
          'and the collection- and folder-level scripts are resolved from here. Must be collectionPath ' +
          'itself or an ancestor of it — a root that does not contain the collection is rejected.'),
        requests: z.array(z.string().min(1, 'A request entry must not be empty')).optional().describe('The requests to run, IN THE ORDER GIVEN. Each entry is a .yml or .bru request file, or a directory, which expands to every request under it, recursively. Absolute, or relative to collectionPath. Get paths from list_requests or get_collection_stats. Duplicates are allowed and run twice. Omit to run every request in the collection; an empty [] is a selection of nothing and runs nothing. Cannot be combined with groups; to run a subset per identity, put the paths in each group\'s own requests. An entry naming nothing is reported in missingRequests rather than failing the run.'),
        groups: z.array(z.object({
          name: z.string().optional().describe('Your label for this group, echoed back on its result. Omit and the group is addressed by its index.'),
          requests: z.array(z.string().min(1, 'A request entry must not be empty')).optional().describe('This group\'s requests, in the order given. Same forms as the top-level requests: a file, or a directory that expands. Duplicates allowed. OMIT to run the whole collection under this group\'s identity — that is how one collection runs as two users. An empty [] is not the same thing: it is a selection of nothing, and runs nothing.'),
          environment: z.string().optional().describe('Environment file for this group, REPLACING the run-level environment rather than merging with it. Bruno\'s UI runs one environment per run; here two groups can run two.'),
          variables: z.record(z.union([z.string(), z.number(), z.boolean()])).optional().describe('Variables for this group, MERGED over the run-level variables with this group winning per name. So a run-level baseUrl survives a group that only overrides user.'),
          parallel: z.boolean().optional().describe('Run this group\'s own requests concurrently. Default false, whatever the run-level parallel ' +
            'says. Two concurrent requests in one group share that group\'s store, so they can genuinely ' +
            'contend on a bru.setVar.'),
          startAfter: z.object({
            group: z.string().min(1, 'startAfter.group cannot be empty').describe('The name of the group to wait on. It must be a group in this same call, it must be named, and it must not iterate over rows — several groups under one name give the gate no single position to watch.'),
            requestsCompleted: z.number().int().min(1, 'requestsCompleted must be at least 1').optional().describe('How many of that group\'s requests must have finished. Default 1, which is the usual meaning of "once it is up". A request that failed still counts: the gate marks a position in the group, not a verdict on it, and waiting for a verdict would hang the run rather than report the failure.'),
          }).optional().describe('Hold this group until another group has got that far — the barrier for a listener that must be connected before a trigger fires. Needs parallel: true on the run. Chains are allowed (A waits on B waits on C); cycles, self-references and gates that could never open are refused before anything runs. If the group being waited on ends early — a crash, or bail — the waiting group does not start and reports that as its error, naming what it was still waiting for, rather than hanging. Use this instead of bru.sleep.'),
          data: z.array(z.record(z.union([z.string(), z.number(), z.boolean()]))).min(1, 'data needs at least one row').optional().describe('Rows to iterate this group over: run it once per row, with the row\'s columns bound as variables over this group\'s own. Each iteration is reported as its own group, same name, own index and iterationIndex, and is a separate run with a separate store, cookie jar and OAuth2 token cache, so two rows differing only in a password authenticate separately. Mutually exclusive with dataFile. A row overrides both the run-level and the group-level variables per name.'),
          dataFile: z.string().min(1, 'dataFile cannot be empty').optional().describe('A CSV or JSON file inside the collection holding this group\'s rows, as data but read from disk. Relative to the collection root. CSV: the header line names the variables. .json: a list of objects; {{user.name}} reads a nested value. Mutually exclusive with data. Rows are not echoed back in the result, since a column named password is file content this tool will not copy into a transcript; an iteration is identified by its iterationIndex, counting from 0 in file order.'),
        })).optional().describe('Run the same collection under more than one identity or configuration in one call. Each group owns its OWN variable store and cookie jar: nothing a group sets is visible to any other group, in either direction, at any parallel setting. Groups are reported in the order given. The same request may appear in several groups. Cannot be combined with requests; omit both to run the whole collection as one group.'),
        data: z.array(z.record(z.union([z.string(), z.number(), z.boolean()]))).min(1, 'data needs at least one row').optional().describe('Rows every group iterates over, as the group-level data but applied to all of them. A group that gives its own data or dataFile REPLACES this rather than adding to it, the same rule environment follows. With no groups given, the run is one group and these rows are its iterations. Mutually exclusive with dataFile.'),
        dataFile: z.string().min(1, 'dataFile cannot be empty').optional().describe('A CSV or JSON file inside the collection whose rows every group iterates over. Same rules as the group-level dataFile, and likewise replaced by a group that names its own rows. Ceiling of 1000 rows, because every row runs every request in the group and a spreadsheet passed by mistake is an outbound request storm; slice the file and run it in parts.'),
        parallel: z.boolean().optional().default(false).describe('Fan out. At the run level this runs the GROUPS concurrently; a group\'s own requests are serial unless that group sets its own parallel. With no groups given the run is one group, so parallel here runs every selected request concurrently. Reporting order is the listed order regardless. Default: false.'),
        maxConcurrency: z.number().int().min(0).optional().describe('Ceiling on requests in flight across the whole run. Omit to derive one from this machine\'s cores and memory, held below capacity. 0 lifts it entirely, at your own risk. Applies to THIS run and is given back when it ends, so it neither re-caps another run already in flight nor outlives the call that asked for it. A ceiling below the number of requests you meant to run at once silently serialises them.'),
        bail: z.boolean().optional().default(false).describe('Stop at the first request that errors or fails a test, instead of running the rest. Bruno\'s --bail. Requests not yet started come back as results with skipped:true, in the failing group and every group after it. Requests already in flight are NOT cancelled, so under parallel this skips the tail rather than the remainder, and the run warns that it did. A skipped request counts in summary.skipped and in neither passed nor failed. The result\'s bail field says where the run stopped. Default: false.'),
        includeResponseBody: z.boolean().optional().default(true).describe('Include the response body of each request in the results. Default: true.'),
        maxResponseBodyBytes: z.number().optional().default(10240).describe('Maximum response body size (bytes) to return per request; longer bodies are truncated and response_body_truncated is set. Default: 10240.'),
        includeResponseHeaders: z.boolean().optional().default(true).describe('Include the response headers of each request in the results, credential values masked. Default: true. Turn it OFF for a run whose results you read in bulk: the same headers repeat per result and a few dozen requests can spend more output on them than on what you asked about. A test script is unaffected: res.getHeader() always reads the real headers.'),
        maxResponseHeaderBytes: z.number().int().min(1, 'maxResponseHeaderBytes must be at least 1').optional().default(2048).describe('Maximum size (bytes) of one header VALUE to return; a longer value is cut and response_headers_truncated is set on that result. Default: 2048. Per value, not per map, so it never changes which headers are reported. set-cookie is a list and each cookie is capped on its own.'),
        // SECURITY: verbatim
        variables: z.record(z.union([z.string(), z.number(), z.boolean()])).optional().describe('Variables for this run only, as {name: value}. They override the environment file and work without one. Held in memory and never written to any file — this is the only correct way to supply a secret, because neither Bruno file format stores a secret value. Referenced as {{name}} in urls, headers, bodies and auth. A folder variable, a request-level vars:pre-request entry or a bru.setVar in a script still overrides these, matching Bruno\'s --env-var precedence.'),
        captureVariables: z.array(z.string()).optional().describe('Names of variables set by bru.setVar during the run whose values you want back, e.g. ["token"]. This is the only way to see one: without it the value exists only inside the run. Every name a script set is listed in capturedVariableNames on every run, so run once to see what is there. Values come back only for names you list here, verbatim. Nothing is captured from the environment file or from variables you supplied, only what a script set.'),
        websocket: z.object({
          maxMessages: z.number().int().min(1, 'maxMessages must be at least 1').max(1000, 'maxMessages must be at most 1000').optional().default(50).describe('Inbound frames to record before the session stops, per request. Default: 50. A session that stops here reports stop_reason "count" and truncated true, so a transcript cut short always says so.'),
          maxDurationMs: z.number().int().min(100, 'maxDurationMs must be at least 100').max(60000, 'maxDurationMs must be at most 60000').optional().default(5000).describe('Wall-clock ceiling for one session, in milliseconds. Default: 5000. A socket has no natural end, so this is what makes a silent server finish rather than hold the call open; stop_reason is "timeout".'),
          idleTimeoutMs: z.number().int().min(0).max(60000, 'idleTimeoutMs must be at most 60000').optional().default(1500).describe('End a session after this much silence, in milliseconds. Default: 1500. Reports stop_reason "idle", which is NOT truncated, because no cap bit. The clock starts at the first frame, so a listen-only request that authors no messages still waits out maxDurationMs. Set 0 to wait for the ceiling, which is what a protocol whose gaps are longer than this needs.'),
          sendIntervalMs: z.number().int().min(0).max(60000, 'sendIntervalMs must be at most 60000').optional().default(0).describe('Wait this long between the messages a request sends, in milliseconds. Default: 0, which sends them all in one tick — right for a stream, useless for a protocol that answers. With a gap the transcript carries the replies interleaved with the sends, at the offsets they arrived. maxDurationMs has to cover the whole paced sequence, and a session stopped part way through reports which messages never went out, by name. The idle bound is not armed while the sequence is still going out, so sendIntervalMs above idleTimeoutMs is safe.'),
          includePayloads: z.boolean().optional().default(false).describe('Record frame CONTENTS, not just direction, timing and size. Default: false, and the default is a security property: outbound frames are recorded after {{var}} interpolation, so a transcript that included them by default would write every secret you passed in variables into a result that is returned by default. A test script does NOT need it: res.getBody() always carries the real payloads. So includePayloads=false with content assertions is the intended CI shape, not a workaround.'),
          maxFrameBytes: z.number().int().min(1, 'maxFrameBytes must be at least 1').max(1048576, 'maxFrameBytes must be at most 1048576').optional().default(65536).describe('Per-frame ceiling on recorded payload, in bytes. Default: 65536. Only affects what is KEPT: a longer frame is truncated rather than dropped, and its entry still reports the full wire size. No effect unless includePayloads is on.'),
          maxTranscriptBytes: z.number().int().min(1, 'maxTranscriptBytes must be at least 1').max(8388608, 'maxTranscriptBytes must be at most 8388608').optional().default(1048576).describe('Cumulative ceiling for one session, in bytes. Default: 1048576. Counted from wire sizes, not from what was recorded, so turning includePayloads off does not quietly raise it; stop_reason is "bytes".'),
          engineIoKeepalive: z.boolean().optional().default(false).describe('Answer an engine.io PING (the frame "2") with a PONG ("3"), which is what a socket.io server needs to not disconnect you at pingTimeout. Default: false, because it puts a frame on the wire the request did not author, and it is only ever sent after an OPEN frame has been seen. This is the whole of the socket.io support: there is no socketio request kind, and the handshake and event frames are yours to write as ordinary messages.'),
        // Strict on purpose. Every key above rejects an out-of-range value BY
        // NAME, so a caller gets told precisely what it got wrong — except for
        // a misspelled key, which was accepted and then ignored, silently
        // restoring the default. `maxMessage` for `maxMessages` is one
        // character from a bound that looks applied and is not.
        }).strict().optional().describe('Bounds for every websocket request in this call; there is no per-request form. Omit for the defaults below. A session always ends on one of these bounds or on the peer closing, and nothing is held open past the call. Each transcript entry carries its frame type ("text", "binary", "ping", "pong" or "close"), the authored title of a message the session sent, and on a close frame the close_code the peer gave — 1000 an ordinary goodbye, 1006 a peer that vanished, 1008 a refusal, 1011 a server error. Control frames do not count toward maxMessages. A binary frame\'s payload is base64; bytes is the true wire size for every kind. A subprotocol is not a bound and is not set here: author it as a Sec-WebSocket-Protocol header on the request, comma-separated for more than one. It is negotiated at the handshake, and the one the server agreed to comes back in that result\'s response_headers.'),
        // SECURITY: verbatim
        report: z.object({
          junit: z.string().min(1, 'junit must name a file').optional().describe('Path for a JUnit XML report, relative to collectionPath or absolute inside it, e.g. "reports/junit.xml". One testsuite per request, one testcase per assertion or test, a request that errored reported as a suite error. What a run could not do is in the file too: an unparseable request file, a named request that resolved to nothing and a group that crashed each get their own suite, so the report never says a subset ran without saying it was a subset. A request that ran and verified nothing is one SKIPPED testcase, not an empty suite, which a CI summary reads as a pass.'),
          html: z.string().min(1, 'html must name a file').optional().describe('Path for a self-contained HTML report, relative to collectionPath or absolute inside it, e.g. "reports/run.html". For a person to open: around 30 KB, with execution groups as its iterations, so a two-identity run reads as two sections. Two limits: the request pane is empty, because a result does not retain the request as it was sent, and assertions and script tests share one list, because a result does not tell them apart.'),
        // No `.refine()` for "name at least one": a refinement wraps the object
        // in a ZodEffects, and the tool-surface contract snapshot then records
        // the whole argument as an opaque effect instead of its two keys — so a
        // later change to either one would move nothing. The check lives in the
        // handler, where the other cross-key rules already are.
        }).strict().optional().describe('Write the run to a file as well as returning it here. Name at least one format. Paths are CONFINED TO THE COLLECTION: a path resolving outside it is refused, with the reason as a run warning, because writing wherever a caller points is a far bigger authorization than running its requests. Missing parent directories inside the collection are created, and an existing report is overwritten. Each file written is reported under reports with its absolute path and size; a report that could not be written never fails the run, it adds a warning naming the format and the reason. A report holds what the results hold — response bodies included, response headers masked exactly as they are here — so it lands on disk with whatever the run saw.'),
        cookieJar: z.boolean().optional().default(true).describe('Keep cookies from each response and send them on later requests in the same run, so a login carries into the requests after it. Scoped to the group — nothing crosses from one group to another, at any parallel setting — held in memory, never written to disk, and matched by host/path/expiry, so a cookie set by one host is not sent to another. Precedence, per cookie name: a Cookie header the request writes itself WINS over the jar, which only adds names the request did not set. This diverges from Bruno\'s CLI, where the stored value wins the clash; a warning names any cookie whose stored value was dropped. Default: true. Set false to send only the Cookie headers a request writes itself.')
      }
    },
    async (args) => {
      try {
        // Validate collectionPath (no traversal, no null bytes)
        const collectionCheck = validateToolPath(args.collectionPath);
        if (!collectionCheck.valid) {
          return {
            content: [{ type: 'text', text: `Invalid collectionPath: ${collectionCheck.reason}` }],
            isError: true,
          };
        }

        // Every reference must stay under the collection. `buildRunPlan` will
        // happily open an absolute path anywhere, so containment is enforced
        // here, at the boundary where the caller's string first arrives.
        const escaped = [
          ...(args.requests ?? []),
          ...(args.groups ?? []).flatMap((group) => group.requests ?? []),
        ]
          .map((reference) => ({
            reference,
            check: validateToolPath(
              isAbsolute(reference) ? reference : resolve(args.collectionPath, reference),
              args.collectionPath,
            ),
          }))
          .filter(({ check }) => !check.valid);
        if (escaped.length > 0) {
          return {
            content: [{
              type: 'text',
              text: `Invalid requests: ${escaped
                .map(({ reference, check }) => `"${reference}": ${check.reason}`)
                .join('; ')}`,
            }],
            isError: true,
          };
        }

        // Refused rather than resolved by a precedence rule: the two express
        // different intentions and silently honouring one drops the other.
        //
        // Presence, not length. An empty `requests` array beside `groups` is
        // still a caller who wrote both keys, and the likeliest reason the array
        // is empty is that whatever built it found nothing — running the groups
        // anyway answers a question that was never asked.
        if (args.requests !== undefined && args.groups !== undefined) {
          return {
            content: [{
              type: 'text',
              text: 'Pass `requests` or `groups`, not both. `requests` runs one ordered '
                + 'selection; `groups` runs several isolated ones. There is no correct '
                + 'way to pick one for you.',
            }],
            isError: true,
          };
        }

        // An empty `report` object asks for a file without saying which kind,
        // and silently writing nothing would look exactly like a run that never
        // asked for a report.
        if (args.report && args.report.junit === undefined && args.report.html === undefined) {
          return {
            content: [{
              type: 'text',
              text: 'Invalid report: name at least one of `junit` or `html`, each a path '
                + 'inside the collection.',
            }],
            isError: true,
          };
        }

        // Validate collectionRoot if provided (no traversal, no null bytes)
        if (args.collectionRoot) {
          const rootCheck = validateToolPath(args.collectionRoot);
          if (!rootCheck.valid) {
            return {
              content: [{ type: 'text', text: `Invalid collectionRoot: ${rootCheck.reason}` }],
              isError: true,
            };
          }

          // And it has to be the root OF THIS COLLECTION. The argument exists so
          // a run scoped to a subfolder still resolves the collection's
          // environments, which means the collection path sits underneath it.
          // Pointed anywhere else it is a different collection, whose
          // collection- and folder-level SCRIPTS are then executed against
          // these requests — the one input here that runs code the caller did
          // not name — and whose environment files are read and substituted in.
          const root = resolve(args.collectionRoot);
          const target = resolve(args.collectionPath);
          if (target !== root && !target.startsWith(root + sep)) {
            return {
              content: [{
                type: 'text',
                text: `Invalid collectionRoot: ${args.collectionRoot} does not contain ${args.collectionPath}. `
                  + 'collectionRoot names the collection that collectionPath belongs to, so it must be that path or an ancestor of it.',
              }],
              isError: true,
            };
          }
        }

        // Rejected rather than dropped: an override under a name no
        // {{placeholder}} can reference would be accepted and then silently
        // never applied, which looks identical to the request being wrong.
        // A data row is a set of variable values, so its names go through the
        // same gate rather than a laxer one of their own: a column heading no
        // {{placeholder}} can reference would bind nothing, and a run that
        // iterated 200 times over a name nothing reads is indistinguishable from
        // one where the requests were wrong.
        const normalizeRows = (
          rows: Record<string, string | number | boolean>[] | undefined,
          label: string,
          into: string[],
        ): Record<string, string>[] | undefined => rows?.map((row, rowIndex) => {
          const normalized = normalizeVariableOverrides(row);
          if (normalized.errors.length > 0) {
            into.push(`${label} row ${rowIndex}: ${normalized.errors.join('; ')}`);
          }
          return normalized.variables;
        });

        const { variables, errors } = normalizeVariableOverrides(args.variables);
        const rowErrors: string[] = [];
        const data = normalizeRows(args.data, 'data', rowErrors);
        if (rowErrors.length > 0) {
          return {
            content: [{ type: 'text', text: `Invalid variables: ${rowErrors.join('; ')}` }],
            isError: true,
          };
        }
        if (errors.length > 0) {
          return {
            content: [{ type: 'text', text: `Invalid variables: ${errors.join('; ')}` }],
            isError: true,
          };
        }

        // A group's variables go through the same gate as the run's, and the
        // error names the group: "Invalid variables" alone would leave a caller
        // with five groups reading all five.
        const groupErrors: string[] = [];
        const groups: GroupInput[] | undefined = args.groups?.map((group, index) => {
          const { variables: supplied, data: rows, ...rest } = group;
          const normalized = normalizeVariableOverrides(supplied);
          if (normalized.errors.length > 0) {
            groupErrors.push(`group ${group.name ?? index}: ${normalized.errors.join('; ')}`);
          }
          const normalizedRows = normalizeRows(rows, `group ${group.name ?? index} data`, groupErrors);
          // Only when the caller supplied some: adding an empty map would put a
          // key on a group the caller left plain, and an explicit `data:
          // undefined` is a key that reads as "this group has its own rows" to
          // the replace-or-inherit rule in `buildRunPlan`.
          return {
            ...rest,
            ...(supplied ? { variables: normalized.variables } : {}),
            ...(normalizedRows ? { data: normalizedRows } : {}),
          };
        });
        if (groupErrors.length > 0) {
          return {
            content: [{ type: 'text', text: `Invalid variables: ${groupErrors.join('; ')}` }],
            isError: true,
          };
        }

        const result = await RequestExecutor.executeCollection(
          args.collectionPath,
          {
            environment: args.environment,
            collectionRoot: args.collectionRoot,
            ...(args.requests ? { requests: args.requests } : {}),
            ...(groups ? { groups } : {}),
            maxConcurrency: args.maxConcurrency,
            parallel: args.parallel,
            bail: args.bail,
            includeResponseBody: args.includeResponseBody,
            maxResponseBodyBytes: args.maxResponseBodyBytes,
            includeResponseHeaders: args.includeResponseHeaders,
            maxResponseHeaderBytes: args.maxResponseHeaderBytes,
            variables,
            // Absent rather than undefined for the same reason a group's are: a
            // present key means "this scope has its own rows".
            ...(data ? { data } : {}),
            ...(args.dataFile ? { dataFile: args.dataFile } : {}),
            captureVariables: args.captureVariables,
            cookieJar: args.cookieJar,
            // Only when the caller supplied some. Passing an empty object would
            // be harmless today, but the transport reads each bound with `??`,
            // so an absent key and a key set to its default must stay the same
            // thing here too.
            ...(args.websocket ? { websocket: args.websocket } : {}),
            // Same rule as `websocket`: absent means "write nothing", so an
            // empty object must not be manufactured here.
            ...(args.report ? { report: args.report } : {}),
            // Production runs untrusted scripts behind the process boundary.
            // Named explicitly even though it is now the executor's default: a
            // security property this entry point depends on should be readable
            // here, not inferred from a default someone could change.
            scriptRunner: forkingScriptRunner,
          },
        );

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(result, null, 2)
            }
          ]
        };
      } catch (error) {
        return {
          content: [
            {
              type: 'text',
              text: `Error running collection: ${error instanceof Error ? error.message : 'Unknown error'}`
            }
          ],
          isError: true
        };
      }
    }
  );
}
