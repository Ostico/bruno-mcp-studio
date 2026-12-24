/**
 * YAML reads an unquoted `0123` as the number 123. An edit rewrites the whole
 * file, so what the reader changes is changed on disk, in places the caller
 * never named.
 */
import { promises as fs } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { createEnvironmentManager } from '../../../src/bruno/environment';
import { loadEnvironment } from '../../../src/bruno/env-loader';
import { createRequestBuilder } from '../../../src/bruno/request';
import { injectYamlScript, removeYamlScript } from '../../../src/bruno/yaml-generator';
import { parseYamlRequest } from '../../../src/bruno/yaml-parser';
import { parseYamlText } from '../../../src/bruno/yaml-read';

const LONG = '12345678901234567890';
const request = (auth: string): string => `info:
  name: r
  type: http
  seq: 1
http:
  method: GET
  url: https://api.test/
  headers:
    - name: x-pin
      value: 0123
    - name: x-version
      value: 1.10
  auth:
    ${auth}
settings:
  timeout: 1e3
  maxRedirects: 05
`;
const BASIC = `type: basic\n    username: ${LONG}\n    password: 0123`;
const OAUTH2 = `type: oauth2
    flow: client_credentials
    accessTokenUrl: https://id.test/token
    credentials:
      clientId: ${LONG}
      clientSecret: 007
    scope: read`;

async function edited(content: string, change: object): Promise<string> {
  const root = await fs.mkdtemp(join(tmpdir(), 'yaml-number-'));
  await fs.writeFile(join(root, 'opencollection.yml'), 'opencollection: 1.0.0\ninfo:\n  name: C\n');
  const path = join(root, 'r.yml');
  await fs.writeFile(path, content);
  const result = await createRequestBuilder().updateRequest(path, change as never);
  expect(result.success).toBe(true);
  return fs.readFile(path, 'utf8');
}

describe('parseYamlText', () => {
  it.each([LONG, '0123', '1.10', '+5', '0xff', '1e3', '-0'])('keeps %s as it is written', (text) => {
    expect(parseYamlText(`value: ${text}`)).toEqual({ value: text });
  });

  it.each([['12', 12], ['-3', -3], ['1.5', 1.5], ['9007199254740991', 9007199254740991], ['true', true], ['"5"', '5'], ['abc', 'abc']])(
    'reads %s as before', (text, value) => {
      expect(parseYamlText(`value: ${text}`)).toEqual({ value });
    },
  );

  it('leaves the numbers that Bruno counts with as numbers', () => {
    const content = 'info:\n  seq: 01\nmeta:\n  seq: 02\n'
      + 'settings:\n  timeout: 1e3\n  maxRedirects: 05\n  keepAliveInterval: 1.0\n  other: 06\n';
    expect(parseYamlText(content)).toEqual({
      info: { seq: 1 }, meta: { seq: 2 }, settings: { timeout: 1000, maxRedirects: 5, keepAliveInterval: 1, other: '06' },
    });
  });

  it('keeps the same names as text anywhere else', () => {
    expect(parseYamlText('timeout: 01\nx:\n  seq: 02\n  settings:\n    timeout: 03\n')).toEqual({
      timeout: '01', x: { seq: '02', settings: { timeout: '03' } },
    });
  });

  it('leaves a number that another field refers to', () => {
    expect(parseYamlText('a: &t 5e3\nsettings:\n  timeout: *t\n')).toEqual({ a: 5000, settings: { timeout: 5000 } });
  });

  it('leaves the numbers of a mapping that another field refers to', () => {
    expect(parseYamlText('a: &p { b: 1.10 }\ntype: json\ndata: *p\n')).toEqual({
      a: { b: 1.1 }, type: 'json', data: { b: 1.1 },
    });
  });

  // These become JSON, where 1.10 is a number and "1.10" is not.
  it.each(['data', 'value'])('leaves the numbers inside a mapping or a list under %s', (name) => {
    expect(parseYamlText(`type: json\n${name}:\n  a: 1.10\n  b: [1.0, { c: 1e3 }]\n`)).toEqual({
      type: 'json', [name]: { a: 1.1, b: [1, { c: 1000 }] },
    });
    expect(parseYamlText(`${name}: [1.10]`)).toEqual({ [name]: [1.1] });
  });

  it('leaves the numbers of a gRPC message and of the data of a WebSocket one', () => {
    expect(parseYamlText('grpc:\n  message:\n    - title: 01\n      message:\n        a: 1.10\n')).toEqual({
      grpc: { message: [{ title: '01', message: { a: 1.1 } }] },
    });
    expect(parseYamlText('websocket:\n  message:\n    title: 01\n    type: text\n    data:\n      a: 1.10\n')).toEqual({
      websocket: { message: { title: '01', type: 'text', data: { a: 1.1 } } },
    });
  });

  it.each(['form-urlencoded', 'form-data', 'multipart-form', 'file'])('keeps a %s field as it is written', (type) => {
    expect(parseYamlText(`type: ${type}\ndata:\n  - name: 01\n    value: 1.10\n`)).toEqual({
      type, data: [{ name: '01', value: '1.10' }],
    });
  });

  it('keeps the text of a value that names its type', () => {
    expect(parseYamlText('value:\n  type: string\n  data: 0123\n')).toEqual({ value: { type: 'string', data: '0123' } });
  });

  it('keeps a number in a list, and at the top', () => {
    expect(parseYamlText('- 01\n- 2\n')).toEqual(['01', 2]);
    expect(parseYamlText('01')).toBe('01');
  });

  it('reads an empty text as null', () => {
    expect(parseYamlText('')).toBeNull();
  });

  it.each(['a: [', 'a: 1\n---\nb: 2\n'])('throws the error of the yaml library for %j', (content) => {
    expect(() => parseYamlText(content)).toThrow(expect.objectContaining({ name: 'YAMLParseError' }));
  });
});

it('changes no number of a request that the edit does not name', async () => {
  const written = parseYamlRequest(await edited(request(BASIC), { url: 'https://api.test/2' }));

  expect(written.http!.headers!.map(({ value }) => value)).toEqual(['0123', '1.10']);
  expect(written.http!.auth).toEqual({ type: 'basic', username: LONG, password: '0123' });
  expect(written.settings).toMatchObject({ timeout: 1000, maxRedirects: 5 });
});

it('changes no number of an oauth2 block when an edit names the scope', async () => {
  const written = await edited(request(OAUTH2), { auth: { type: 'oauth2', config: { scope: 'write' } } });

  expect(written).toContain(`clientId: "${LONG}"`);
  expect(written).toContain('clientSecret: "007"');
  expect(written).toContain('scope: write');
});

it('changes no number when a script is added or removed', () => {
  const withScript = injectYamlScript(request(BASIC), 'tests', 'x', 'append');
  for (const content of [withScript, removeYamlScript(withScript, 'tests'), removeYamlScript(request(BASIC), 'tests')]) {
    expect(content).toContain(`username: "${LONG}"`);
    expect(content).toContain('password: "0123"');
  }
});

it('changes no number of an environment when another variable is set, and a run gets the same', async () => {
  const root = await fs.mkdtemp(join(tmpdir(), 'yaml-number-env-'));
  await fs.writeFile(join(root, 'opencollection.yml'), 'opencollection: 1.0.0\ninfo:\n  name: C\n');
  await fs.mkdir(join(root, 'environments'));
  const path = join(root, 'environments', 'dev.yml');
  await fs.writeFile(path, `name: dev\nvariables:\n  - name: pin\n    value: 0123\n  - name: id\n    value: ${LONG}\n`);

  const before = await loadEnvironment(root, 'dev');
  await createEnvironmentManager().setEnvironmentVariable(root, 'dev', 'other', '2');

  const written = await fs.readFile(path, 'utf8');
  expect(written).toContain('value: "0123"');
  expect(written).toContain(`value: "${LONG}"`);
  expect(before.get('pin')).toBe('0123');
  expect(before.get('id')).toBe(LONG);
});

it('sends the numbers of a JSON body written as a mapping as numbers', () => {
  const body = '  body:\n    type: json\n    data:\n      price: 1.10\n      qty: 1.0\nsettings:';
  const parsed = parseYamlRequest(request(BASIC).replace('settings:', body));
  expect(JSON.parse(parsed.http!.body!.data as string)).toEqual({ price: 1.1, qty: 1 });
});
