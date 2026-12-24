/**
 * AWS Signature v4, from the file to what the server would receive.
 *
 * The signature is recomputed here from the captured request by a verifier that
 * shares no code with the signer, because comparing the library with itself would
 * pass however wrong its input was. AWS's own published example anchors both.
 */
import { promises as fs } from 'fs';
import { createHash, createHmac } from 'node:crypto';
import { tmpdir } from 'os';
import { join } from 'path';
import { awsCredentials, awsScopeWarnings, signAwsRequest } from '../../../src/bruno/auth-aws4';
import { buildFetchOptions } from '../../../src/bruno/fetch-options';
import { createRequestBuilder } from '../../../src/bruno/request';
import { RequestExecutor } from '../../../src/bruno/request-executor';
import { TestRunner } from '../../../src/bruno/test-runner';

const mockFetch = jest.fn();
(global as unknown as { fetch: unknown }).fetch = mockFetch;

jest.mock('../../../src/bruno/url-validator', () => ({
  validateUrl: jest.fn().mockResolvedValue({ valid: true }),
  ssrfRemediation: jest.fn().mockReturnValue(''),
}));

const KEY = 'AKIDEXAMPLE';
const SECRET = 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY';
const credentials = {
  accessKeyId: KEY, secretAccessKey: SECRET, sessionToken: '', service: 'execute-api', region: 'eu-west-1',
};

type Sent = { method: string; headers: Record<string, string>; body?: Uint8Array };

const sha = (data: string | Uint8Array): string => createHash('sha256').update(data).digest('hex');
const hmac = (key: string | Buffer, data: string): Buffer => createHmac('sha256', key).update(data).digest();
const encode = (text: string): string =>
  encodeURIComponent(text).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/** What a server does: rebuild the signature from what arrived. */
function expectSigned(rawUrl: string, sent: Sent, secret = SECRET): { scope: string; names: string[] } {
  const url = new URL(rawUrl);
  const match = /^AWS4-HMAC-SHA256 Credential=([^/]+)\/([^,]+), SignedHeaders=([^,]+), Signature=(\w+)$/
    .exec(sent.headers.authorization ?? sent.headers.Authorization ?? '');
  if (!match) throw new Error('the request carries no AWS signature');
  const [, , scope, signedHeaders, signature] = match;
  const received: Record<string, string> = { host: url.host };
  for (const [name, value] of Object.entries(sent.headers)) received[name.toLowerCase()] = value;
  const names = signedHeaders.split(';');
  const [day, region, service] = scope.split('/');
  const path = service === 's3' ? url.pathname : url.pathname.split('/').map(encode).join('/');
  const query = [...url.searchParams].map(([k, v]) => `${encode(k)}=${encode(v)}`).sort().join('&');
  const canonical = [
    sent.method, path, query,
    ...names.map((name) => `${name}:${received[name].trim().replace(/\s+/g, ' ')}`),
    '', signedHeaders, sha(sent.body ?? ''),
  ].join('\n');
  const toSign = ['AWS4-HMAC-SHA256', received['x-amz-date'], scope, sha(canonical)].join('\n');
  const key = [region, service, 'aws4_request'].reduce(hmac, hmac(`AWS4${secret}`, day));
  expect(signature).toBe(createHmac('sha256', key).update(toSign).digest('hex'));
  return { scope, names };
}

const signAndUrl = async (url: string, options: RequestInit, over = {}): Promise<[string, Sent]> =>
  await signAwsRequest(url, options, { ...credentials, ...over }) as unknown as [string, Sent];
const sign = async (url: string, options: RequestInit, over = {}): Promise<Sent> =>
  (await signAndUrl(url, options, over))[1];

describe('signAwsRequest', () => {
  it('produces the signature AWS publishes for its example request', async () => {
    const url = 'https://iam.amazonaws.com/?Action=ListUsers&Version=2010-05-08';
    const sent = await sign(url, {
      method: 'GET',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8', 'X-Amz-Date': '20150830T123600Z' },
    }, { service: 'iam', region: 'us-east-1' });
    expect(sent.headers.Authorization).toBe(
      'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/iam/aws4_request, '
      + 'SignedHeaders=content-type;host;x-amz-date, '
      + 'Signature=5d672d79c15b13162d9279b0855cfba6789a8edb4c82c400e06b5924a6f2b5d7',
    );
    expectSigned(url, sent);
    expect(sent.body).toBeUndefined();
  });

  it('signs the bytes of a body, a query string and an encoded path', async () => {
    const url = 'https://api.test/v1/a%20b?z=1&a=x%20y&a=b';
    const sent = await sign(url, {
      method: 'POST', body: '{"città":"è"}', headers: { 'Content-Type': 'application/json', 'X-Trace': ' a  b ' },
    });
    const { scope, names } = expectSigned(url, sent);
    expect(scope).toMatch(/^\d{8}\/eu-west-1\/execute-api\/aws4_request$/);
    expect(names).toEqual(['content-type', 'host', 'x-amz-date', 'x-trace']);
    expect(Buffer.from(sent.body!).toString()).toBe('{"città":"è"}');
    expect(sent.headers['content-type']).toBe('application/json');
  });

  it('gives a form its boundary before signing it', async () => {
    const form = new FormData();
    form.append('name', 'value');
    const sent = await sign('https://api.test/f', { method: 'POST', body: form, headers: {} });
    expectSigned('https://api.test/f', sent);
    const boundary = /^multipart\/form-data; boundary=(.+)$/.exec(sent.headers['content-type'])![1];
    expect(Buffer.from(sent.body!).toString()).toContain(`--${boundary}`);
  });

  it('names bytes of no known type as such, and not as a form', async () => {
    const sent = await sign('https://api.test/f', { method: 'POST', body: new Uint8Array([1, 2]), headers: {} });
    expectSigned('https://api.test/f', sent);
    const types = Object.entries(sent.headers).filter(([name]) => name.toLowerCase() === 'content-type');
    expect(types).toEqual([['content-type', 'application/octet-stream']]);
  });

  // aws4 escapes these characters in what it signs and nowhere else.
  it.each([
    ['https://api.test/x?f[n]=1&u=a%2Fb', 'https://api.test/x?f%5Bn%5D=1&u=a%2Fb'],
    ['https://api.test/a|b?p=a|b&t=10%3A30', 'https://api.test/a%7Cb?p=a%7Cb&t=10%3A30'],
    ['https://api.test/x?p=[1]&t=%E8', 'https://api.test/x?p=%5B1%5D&t=%E8'],
    ['https://api.test/x?p=100%', 'https://api.test/x?p=100%25'],
    ['https://api.test:8443/x?a=(1)!*\'&b=c;d,e', 'https://api.test:8443/x?a=(1)!*%27&b=c;d,e'],
  ])('sends the URL it signed for %s', async (url, expected) => {
    const [sentUrl, sent] = await signAndUrl(url, { method: 'GET', headers: {} });
    expect(sentUrl).toBe(expected);
    if (!url.includes('%E8')) expectSigned(sentUrl, sent);
  });

  it('signs the host of the URL, and not a header fetch would change', async () => {
    const sent = await sign('https://api.test/f', {
      method: 'GET', headers: { Host: 'other.test', Range: 'bytes=0-1', 'Accept-Encoding': 'gzip' },
    });
    expect(expectSigned('https://api.test/f', sent).names).toEqual(['host', 'x-amz-date']);
    expect(sent.headers['accept-encoding']).toBe('gzip');
    expect(sent.headers).not.toHaveProperty('host');
  });

  it('carries a session token, and the content hash S3 asks for', async () => {
    const url = 'https://bucket.s3.eu-west-1.amazonaws.com/a%20b/c.txt';
    const sent = await sign(url, { method: 'PUT', body: 'x', headers: {} }, { sessionToken: 'TOKEN', service: 's3' });
    const { names } = expectSigned(url, sent);
    expect(names).toEqual(expect.arrayContaining(['x-amz-content-sha256', 'x-amz-security-token']));
    expect(sent.headers['X-Amz-Security-Token']).toBe('TOKEN');
    expect(sent.headers['X-Amz-Content-Sha256']).toBe(sha('x'));
  });

  it('replaces an authored Authorization and leaves what fetch computes to fetch', async () => {
    const options = {
      method: 'POST', body: 'x', headers: { AUTHORIZATION: 'Bearer old', 'Content-Length': '99' },
    };
    const before = structuredClone(options);
    const sent = await sign('https://api.test/f', options);
    expect(expectSigned('https://api.test/f', sent).names).not.toContain('content-length');
    const names = Object.keys(sent.headers).map((name) => name.toLowerCase());
    expect(names.filter((name) => name === 'authorization')).toHaveLength(1);
    expect(names).not.toContain('host');
    expect(options).toEqual(before);
  });

  it('keeps the other options of the request', async () => {
    expect(await sign('https://api.test/f', { method: 'GET', headers: {}, redirect: 'manual' }))
      .toMatchObject({ method: 'GET', redirect: 'manual' });
  });

  it('takes service and region from an AWS host when the file leaves them out', async () => {
    const url = 'https://sqs.ap-south-1.amazonaws.com/';
    const sent = await sign(url, { method: 'GET', headers: {} }, { service: '', region: '' });
    expect(expectSigned(url, sent).scope).toMatch(/\/ap-south-1\/sqs\/aws4_request$/);
  });
});

describe('awsScopeWarnings', () => {
  const SERVICE = 'awsv4 auth has no service and the host does not name one, so the server will refuse the signature';
  const REGION = 'awsv4 auth has no region and the host does not name one; the request was signed for us-east-1';
  it.each([
    ['https://api.test/', '', '', [SERVICE, REGION]],
    ['https://api.test/', 'execute-api', 'eu-west-1', []],
    ['https://x.lambda-url.eu-west-1.on.aws/', 'lambda', '', [REGION]],
    ['https://s3.amazonaws.com.evil.test/', 's3', '', [REGION]],
    ['https://sqs.eu-west-1.amazonaws.com:443/', '', '', []],
    ['https://iam.amazonaws.com/', '', '', []],
    ['https://sqs.cn-north-1.amazonaws.com.cn/', '', '', []],
  ])('%s with service "%s" and region "%s"', (url, service, region, expected) => {
    expect(awsScopeWarnings(url, { ...credentials, service, region })).toEqual(expected);
  });
});

describe('awsCredentials', () => {
  const read = (auth: Record<string, unknown>) => {
    const warnings: string[] = [];
    const found = awsCredentials({ type: 'awsv4', ...auth }, (v) => v.replace('{{k}}', 'K'), warnings);
    return { found, warnings };
  };
  const UNSIGNED = 'awsv4 auth has no accessKeyId or no secretAccessKey; the request was sent without a signature';
  const PROFILE = 'awsv4 auth names an AWS profile, and this server does not read the AWS configuration of the machine. ';

  it('expands variables in every field', () => {
    const v = '{{k}}';
    expect(read({ accessKeyId: v, secretAccessKey: v, sessionToken: v, service: v, region: v })).toEqual({
      found: { accessKeyId: 'K', secretAccessKey: 'K', sessionToken: 'K', service: 'K', region: 'K' }, warnings: [],
    });
  });

  it.each([[{ accessKeyId: 'a' }], [{ secretAccessKey: 'b' }], [{ accessKeyId: '', secretAccessKey: '' }]])(
    'has none to give for %j, and says so', (auth) => {
      expect(read(auth)).toEqual({ found: undefined, warnings: [UNSIGNED] });
    },
  );

  it('drops the line break of a paste, and refuses one inside without quoting it', () => {
    expect(read({ accessKeyId: 'a\n', secretAccessKey: ' b ' })).toMatchObject({
      found: { accessKeyId: 'a', secretAccessKey: 'b' }, warnings: [],
    });
    expect(read({ accessKeyId: 'a', secretAccessKey: 's\nx', sessionToken: 't\u007fy' })).toEqual({
      found: undefined,
      warnings: ['awsv4 auth has a line break or control character in secretAccessKey, sessionToken; '
        + 'the request was sent without a signature'],
    });
  });

  it('does not read a profile, and says which keys were used', () => {
    expect(read({ profileName: 'prod' })).toEqual({
      found: undefined,
      warnings: [`${PROFILE}Set accessKeyId and secretAccessKey from run-level variables.`, UNSIGNED],
    });
    const { found, warnings } = read({ accessKeyId: 'a', secretAccessKey: 'b', profileName: 'prod' });
    expect(found).toMatchObject({ accessKeyId: 'a', secretAccessKey: 'b' });
    expect(warnings).toEqual([`${PROFILE}The keys in the file were used.`]);
  });
});

const reply = (status = 200, headers: Record<string, string> = {}): Response => new Response(
  status === 200 ? '{}' : null, { status, headers: { 'content-type': 'application/json', ...headers } },
);

describe('buildFetchOptions', () => {
  const build = (auth: Record<string, string>) => buildFetchOptions({
    info: { name: 'r', type: 'http' }, http: { method: 'GET', url: 'https://api.test/', auth },
  } as never, {}, '/c');

  it('hands back credentials to sign with for awsv4, and for nothing else', async () => {
    expect((await build({ type: 'awsv4', accessKeyId: 'a', secretAccessKey: 'b' })).aws)
      .toEqual({ accessKeyId: 'a', secretAccessKey: 'b', sessionToken: '', service: '', region: '' });
    expect(await build({ type: 'bearer', token: 't' })).not.toHaveProperty('aws');
  });
});

describe('awsv4 through a run', () => {
  beforeEach(() => mockFetch.mockReset());

  const auth = (indent: string, extra = ''): string => [
    'auth:', '  type: awsv4', '  accessKeyId: AKIDEXAMPLE', '  secretAccessKey: "{{secret}}"',
    '  service: execute-api', '  region: eu-west-1', extra,
  ].filter(Boolean).map((line) => indent + line).join('\n');
  const request = (tail: string, method = 'GET'): string => `info:
  name: R
  type: http
http:
  method: ${method}
  url: "https://api.test/start"
${tail}
`;

  async function run(files: Record<string, string>) {
    const root = await fs.mkdtemp(join(tmpdir(), 'awsv4-'));
    for (const [name, content] of Object.entries(files)) await fs.writeFile(join(root, name), content);
    const result = await RequestExecutor.executeCollection(root, {
      scriptRunner: TestRunner, variables: { secret: SECRET },
    });
    return result.groups[0].results![0]!;
  }
  const sentTo = (n: number): [string, Sent] => mockFetch.mock.calls[n] as [string, Sent];

  it('signs what a pre-request script left, and shows the signature to nobody', async () => {
    mockFetch.mockResolvedValue(reply());
    const result = await run({
      'r.yml': `${request(auth('  '), 'POST')}  body:
    type: json
    data: '{"a":1}'
runtime:
  scripts:
    - type: before-request
      code: |
        req.setBody('{"a":2}');
        req.setHeader('X-Extra', '1');
        req.setUrl('https://api.test/moved?q=1');
`,
    });
    const [url, sent] = sentTo(0);
    expect(url).toBe('https://api.test/moved?q=1');
    expect(Buffer.from(sent.body!).toString()).toBe('{"a":2}');
    expect(expectSigned(url, sent).names).toContain('x-extra');
    expect(result.status).toBe(200);
    expect(result.warnings).toBeUndefined();
    expect(JSON.stringify(result)).not.toMatch(/AWS4-HMAC|wJalr/);
  });

  it.each([
    ['opencollection.yml', `opencollection: 1.0.0\ninfo:\n  name: C\nrequest:\n${auth('  ')}\n`, 'r.yml',
      request('  auth: inherit')],
    ['collection.bru', 'auth {\n  mode: awsv4\n}\n\nauth:awsv4 {\n  accessKeyId: AKIDEXAMPLE\n'
      + '  secretAccessKey: {{secret}}\n  sessionToken: \n  service: execute-api\n  region: eu-west-1\n  profileName: \n}\n',
    'r.bru', 'meta {\n  name: R\n  type: http\n}\n\nget {\n  url: https://api.test/start\n  body: none\n  auth: inherit\n}\n'],
  ])('signs with auth inherited from %s', async (rootName, rootFile, name, file) => {
    mockFetch.mockResolvedValue(reply());
    const result = await run({
      ...(rootName === 'collection.bru' ? { 'bruno.json': '{"version":"1","name":"C","type":"collection"}' } : {}),
      [rootName]: rootFile, [name]: file,
    });
    expect(result.warnings).toBeUndefined();
    expect(expectSigned(...sentTo(0)).scope).toContain('/eu-west-1/execute-api/');
  });

  it('signs each hop on the same origin, and none once the chain has left it', async () => {
    mockFetch
      .mockResolvedValueOnce(reply(307, { location: '/second' }))
      .mockResolvedValueOnce(reply(307, { location: 'https://other.test/x' }))
      .mockResolvedValueOnce(reply(307, { location: 'https://api.test/back' }))
      .mockResolvedValueOnce(reply());
    await run({ 'r.yml': request(auth('  ')) });
    expect(mockFetch).toHaveBeenCalledTimes(4);
    expectSigned(...sentTo(0));
    expectSigned(...sentTo(1));
    expect(sentTo(1)[0]).toBe('https://api.test/second');
    for (const n of [2, 3]) expect(JSON.stringify(sentTo(n)[1].headers)).not.toMatch(/aws4|x-amz/i);
  });

  it.each([[303, 'GET', ''], [307, 'POST', 'ciao']])('signs what a %i leaves of a POST', async (status, method, body) => {
    mockFetch.mockResolvedValueOnce(reply(status, { location: '/second?f[n]=a%2Fb' })).mockResolvedValueOnce(reply());
    await run({ 'r.yml': `${request(auth('  '), 'POST')}  body:\n    type: text\n    data: ciao\n` });
    const [url, sent] = sentTo(1);
    expect(url).toBe('https://api.test/second?f%5Bn%5D=a%2Fb');
    expect([sent.method, Buffer.from(sent.body ?? []).toString()]).toEqual([method, body]);
    expectSigned(url, sent);
  });

  it('signs a cookie set on the way', async () => {
    mockFetch
      .mockResolvedValueOnce(reply(307, { location: '/second', 'set-cookie': 'sid=1; Path=/' }))
      .mockResolvedValueOnce(reply());
    await run({ 'r.yml': request(auth('  ')) });
    expect(expectSigned(...sentTo(1)).names).toContain('cookie');
  });

  it('warns and sends a request without keys unsigned', async () => {
    mockFetch.mockResolvedValue(reply());
    const result = await run({ 'r.yml': request('  auth:\n    type: awsv4\n    service: s3') });
    expect(sentTo(0)[1].headers).not.toHaveProperty('Authorization');
    expect(result.warnings).toEqual([expect.stringContaining('sent without a signature')]);
  });

  it('reports a service nobody named', async () => {
    mockFetch.mockResolvedValue(reply());
    const file = request(auth('  ')).replace('execute-api', '""');
    expect((await run({ 'r.yml': file })).warnings).toEqual([expect.stringContaining('has no service')]);
  });
});

describe('awsv4 written by this server', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { parseRequest } = require('@usebruno/filestore');
  const config = { accessKeyId: '{{id}}', secretAccessKey: '{{secret}}', service: 's3', region: 'eu-west-1' };
  const roots = {
    bru: ['bruno.json', '{"version":"1","name":"C","type":"collection"}'],
    yml: ['opencollection.yml', 'opencollection: 1.0.0\ninfo:\n  name: C\n'],
  } as const;

  const collection = async (format: 'bru' | 'yml'): Promise<string> => {
    const root = await fs.mkdtemp(join(tmpdir(), 'awsv4-write-'));
    await fs.writeFile(join(root, roots[format][0]), roots[format][1]);
    return root;
  };
  const readByBruno = async (path: string, format: 'bru' | 'yml') =>
    (await parseRequest(await fs.readFile(path, 'utf8'), { format })).request.auth;

  it.each(['bru', 'yml'] as const)('is what Bruno reads from a .%s file, created and edited', async (format) => {
    const builder = createRequestBuilder();
    const created = await builder.createRequest({
      collectionPath: await collection(format), name: 'r', method: 'GET', url: 'https://api.test/',
      auth: { type: 'awsv4', config },
    });
    const read = await readByBruno(created.path!, format);
    expect(read.mode).toBe('awsv4');
    expect(read.awsv4).toMatchObject(config);

    // Only the field that changes: the keys already there must survive.
    const edit = { auth: { type: 'awsv4' as const, config: { region: 'us-east-1' } } };
    expect(await builder.updateRequest(created.path!, edit)).toMatchObject({ success: true });
    expect((await readByBruno(created.path!, format)).awsv4).toMatchObject({ ...config, region: 'us-east-1' });

    await builder.updateRequest(created.path!, { auth: { type: 'bearer', config: { token: 't' } } });
    const before = await fs.readFile(created.path!, 'utf8');
    expect(before).not.toContain('accessKeyId');
    expect(await builder.updateRequest(created.path!, edit)).toMatchObject({
      success: false, error: expect.stringContaining('accessKeyId and secretAccessKey are required'),
    });
    expect(await fs.readFile(created.path!, 'utf8')).toBe(before);
  });

  it.each(['bru', 'yml'] as const)('can be added to a .%s request that had no auth', async (format) => {
    const builder = createRequestBuilder();
    const { path } = await builder.createRequest({
      collectionPath: await collection(format), name: 'r', method: 'GET', url: 'https://api.test/',
    });
    expect(await builder.updateRequest(path!, { auth: { type: 'awsv4', config } })).toMatchObject({ success: true });
    expect((await readByBruno(path!, format)).awsv4).toMatchObject(config);
  });

  it.each(['grpc', 'ws'] as const)('is refused for a %s request, new or existing', async (kind) => {
    const builder = createRequestBuilder();
    const base = { collectionPath: await collection('yml'), name: 'r', kind, url: `${kind}://api.test` };
    const refusal = { success: false, error: expect.stringContaining(`does not apply to kind \`${kind}\``) };
    expect(await builder.createRequest({ ...base, auth: { type: 'awsv4', config } } as never)).toMatchObject(refusal);
    const { path } = await builder.createRequest({
      ...base, ...(kind === 'grpc' ? { grpc: { method: '/a.B/C' } } : {}),
    } as never);
    expect(await builder.updateRequest(path!, { auth: { type: 'awsv4', config } })).toMatchObject(refusal);
  });

  it('writes all six fields, the unset ones empty', async () => {
    const { path } = await createRequestBuilder().createRequest({
      collectionPath: await collection('yml'), name: 'r', method: 'GET', url: 'https://api.test/',
      auth: { type: 'awsv4', config: { accessKeyId: 'a', secretAccessKey: 'b' } },
    });
    expect(await fs.readFile(path!, 'utf8')).toMatch(
      /type: awsv4\n +accessKeyId: a\n +secretAccessKey: b\n +sessionToken: ""\n +service: ""\n +region: ""\n +profileName: ""\n/,
    );
  });

  it('writes AWS fields for awsv4 alone', async () => {
    const { path } = await createRequestBuilder().createRequest({
      collectionPath: await collection('yml'), name: 'r', method: 'GET', url: 'https://api.test/',
      auth: { type: 'digest', config: { username: 'u', password: 'p' } },
    });
    expect(await fs.readFile(path!, 'utf8')).not.toContain('accessKeyId');
  });

  it.each([[{ accessKeyId: 'a' }], [{ secretAccessKey: 'b' }]])('refuses %j', async (incomplete) => {
    const collectionPath = await collection('bru');
    expect(await createRequestBuilder().createRequest({
      collectionPath, folder: 'new', name: 'r', method: 'GET', url: 'https://api.test/',
      auth: { type: 'awsv4', config: incomplete as Record<string, string> },
    })).toEqual({ success: false, error: expect.stringContaining('accessKeyId and secretAccessKey are required for awsv4 auth') });
    expect(await fs.readdir(collectionPath)).toEqual(['bruno.json']);
  });
});
