/**
 * YAML reads an unquoted `0123` as the number 123, and that is what a run sends,
 * as Bruno does. An edit rewrites the whole file, so there the number has to come
 * back as the file spells it, in places the caller never named.
 */
import { promises as fs } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { createEnvironmentManager } from '../../../src/bruno/environment';
import { loadEnvironment } from '../../../src/bruno/env-loader';
import { createRequestBuilder } from '../../../src/bruno/request';
import { injectYamlScript, removeYamlScript } from '../../../src/bruno/yaml-generator';
import { mergeYamlHeaderList } from '../../../src/bruno/request-inputs';
import { parseYamlRequest, parseYamlRequestForEdit } from '../../../src/bruno/yaml-parser';
import { parseYamlForEdit, parseYamlText, plainText, toJsonText, withNumbers } from '../../../src/bruno/yaml-read';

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

/** What an edit reads, with a number that keeps its spelling shown as text. */
const read = (content: string): unknown => JSON.parse(withNumbers(JSON.stringify(parseYamlForEdit(content))));

it.each([['http:\n', 'http:\n  body:\n    type: 1.10\n'], ['type: http', 'type: 1.10']])(
  'an error about a number quotes it as the file spells it', async (from, to) => {
    const root = await fs.mkdtemp(join(tmpdir(), 'yaml-number-'));
    await fs.writeFile(join(root, 'opencollection.yml'), 'opencollection: 1.0.0\ninfo:\n  name: C\n');
    await fs.writeFile(join(root, 'r.yml'), request(BASIC).replace(from, to));
    const { error } = await createRequestBuilder().updateRequest(join(root, 'r.yml'), { url: 'https://api.test/2' });
    expect(error).toContain('"1.10"');
  },
);

describe('parseYamlText', () => {
  it('reads a number as Bruno does, however it is spelled', () => {
    expect(parseYamlText('a: 0123\nb: 1.10\nc: "0123"\n')).toEqual({ a: 123, b: 1.1, c: '0123' });
  });
});

describe('parseYamlForEdit', () => {
  it.each([LONG, '0123', '1.10', '+5', '0xff', '1e3', '-0'])('keeps %s as it is written', (text) => {
    expect(read(`value: ${text}`)).toEqual({ value: text });
  });

  it.each([['12', 12], ['-3', -3], ['1.5', 1.5], ['9007199254740991', 9007199254740991], ['true', true], ['"5"', '5'], ['abc', 'abc']])(
    'reads %s as before', (text, value) => {
      expect(read(`value: ${text}`)).toEqual({ value });
    },
  );

  it('leaves the numbers that Bruno counts with as numbers', () => {
    const content = 'info:\n  seq: 01\nmeta:\n  seq: 02\n'
      + 'settings:\n  timeout: 1e3\n  maxRedirects: 05\n  keepAliveInterval: 1.0\n  other: 06\n';
    expect(read(content)).toEqual({
      info: { seq: 1 }, meta: { seq: 2 }, settings: { timeout: 1000, maxRedirects: 5, keepAliveInterval: 1, other: '06' },
    });
  });

  it('keeps the same names as text anywhere else', () => {
    expect(read('timeout: 01\nx:\n  seq: 02\n  settings:\n    timeout: 03\n')).toEqual({
      timeout: '01', x: { seq: '02', settings: { timeout: '03' } },
    });
  });

  it('leaves a number that another field refers to', () => {
    expect(read('a: &t 5e3\nsettings:\n  timeout: *t\n')).toEqual({ a: 5000, settings: { timeout: 5000 } });
  });

  it('leaves the numbers of a mapping that another field refers to', () => {
    expect(read('a: &p { b: 1.10 }\ntype: json\ndata: *p\n')).toEqual({
      a: { b: 1.1 }, type: 'json', data: { b: 1.1 },
    });
  });

  // These become JSON, where 1.10 is a number and 0123 is not valid.
  it.each(['data', 'value'])('keeps the numbers inside a mapping or a list under %s', (name) => {
    expect(read(`type: json\n${name}:\n  a: 1.10\n  b: [1.0, { c: 1e3 }]\n`)).toEqual({
      type: 'json', [name]: { a: '1.10', b: ['1.0', { c: '1e3' }] },
    });
    expect(read(`${name}: [1.10]`)).toEqual({ [name]: ['1.10'] });
  });

  it('keeps the numbers of a gRPC message and of the data of a WebSocket one', () => {
    expect(read('grpc:\n  message:\n    - title: 01\n      message:\n        a: 1.10\n')).toEqual({
      grpc: { message: [{ title: '01', message: { a: '1.10' } }] },
    });
    expect(read('websocket:\n  message:\n    title: 01\n    type: text\n    data:\n      a: 1.10\n')).toEqual({
      websocket: { message: { title: '01', type: 'text', data: { a: '1.10' } } },
    });
  });

  it.each(['form-urlencoded', 'form-data', 'multipart-form', 'file'])('keeps the value of a %s field as it is written', (type) => {
    expect(read(`type: ${type}\ndata:\n  - name: pin\n    value: 1.10\n`)).toEqual({
      type, data: [{ name: 'pin', value: '1.10' }],
    });
  });

  it('keeps the text of a value that names its type', () => {
    expect(read('value:\n  type: string\n  data: 0123\n')).toEqual({ value: { type: 'string', data: '0123' } });
  });

  it('keeps a number in a list, and at the top', () => {
    expect(read('- 01\n- 2\n')).toEqual(['01', 2]);
    expect(read('01')).toBe('01');
  });

  it('reads an empty text as null', () => {
    expect(read('')).toBeNull();
  });

  it.each(['a: [', 'a: 1\n---\nb: 2\n'])('throws the error of the yaml library for %j', (content) => {
    expect(() => read(content)).toThrow(expect.objectContaining({ name: 'YAMLParseError' }));
  });

  it('writes the numbers of a JSON payload as the file spells them, and one that JSON cannot spell by its value', () => {
    const { data } = parseYamlForEdit('type: json\ndata: { a: 1.10, b: [0123, 1e3], c: "1.10" }\n') as { data: object };
    expect(toJsonText(data)).toBe('{"a":1.10,"b":[123,1e3],"c":"1.10"}');
  });

  it('keeps every digit of a whole number JSON writes another way', () => {
    const data = parseYamlForEdit('{ a: 00012345678901234567890, b: +9007199254740993, c: -007, d: 0x1F, e: .inf, 9007199254740993: x, -0: y }');
    expect(toJsonText(data as object)).toBe('{"a":12345678901234567890,"b":9007199254740993,"c":-7,"d":31,"e":null,"9007199254740993":"x","0":"y"}');
  });

  it('leaves a number that is a key of a JSON payload, where a key is always text', () => {
    const { data } = parseYamlForEdit('type: json\ndata: { 1.10: 01, 2: { 0123: z } }\n') as { data: object };
    expect(JSON.parse(toJsonText(data))).toEqual({ '1.1': 1, 2: { 123: 'z' } });
  });

  it('gives the value of a marked name to who looks entries up by it', () => {
    const [entry] = parseYamlForEdit('- name: 01\n') as [{ name: string }];
    expect([entry.name, 'x'].map(plainText)).toEqual(['1', 'x']);
  });
});

it('changes no number of a request that the edit does not name', async () => {
  const written = await edited(request(BASIC), { url: 'https://api.test/2' });

  for (const line of ['value: 0123', 'value: 1.10', `username: ${LONG}`, 'password: 0123']) {
    expect(written).toMatch(new RegExp(`${line}$`, 'm'));
  }
  expect(parseYamlRequest(written).settings).toMatchObject({ timeout: 1000, maxRedirects: 5 });
});

it('changes no number of an oauth2 block when an edit names the scope', async () => {
  const written = await edited(request(OAUTH2), { auth: { type: 'oauth2', config: { scope: 'write' } } });

  expect(written).toContain(`clientId: ${LONG}`);
  expect(written).toContain('clientSecret: 007');
  expect(written).toContain('scope: write');
});

it('changes no number when a script is added or removed', () => {
  const withScript = injectYamlScript(request(BASIC), 'tests', 'x', 'append');
  for (const content of [withScript, removeYamlScript(withScript, 'tests'), removeYamlScript(request(BASIC), 'tests')]) {
    expect(content).toContain(`username: ${LONG}`);
    expect(content).toContain('password: 0123');
  }
});

it('changes no number of an environment when another variable is set', async () => {
  const root = await fs.mkdtemp(join(tmpdir(), 'yaml-number-env-'));
  await fs.writeFile(join(root, 'opencollection.yml'), 'opencollection: 1.0.0\ninfo:\n  name: C\n');
  await fs.mkdir(join(root, 'environments'));
  const path = join(root, 'environments', 'dev.yml');
  await fs.writeFile(path, `name: dev\nvariables:\n  - name: pin\n    value: 0123\n  - name: id\n    value: ${LONG}\n`);

  await createEnvironmentManager().setEnvironmentVariable(root, 'dev', 'other', '2');

  const written = await fs.readFile(path, 'utf8');
  expect(written).toContain('value: 0123');
  expect(written).toContain(`value: ${LONG}`);
  // A run reads the number, before the edit and after it.
  expect((await loadEnvironment(root, 'dev')).get('pin')).toBe('123');
});

it('changes no number of a body or a variable that holds a structure', async () => {
  const content = request(BASIC).replace('settings:', '  body:\n    type: json\n    data:\n      zip: 0123\n      price: 1.10\n'
    + 'runtime:\n  variables:\n    - name: o\n      value: { price: 1.10, zip: 0123 }\nsettings:');

  // This edit keeps the body as YAML.
  expect(injectYamlScript(content, 'tests', 'x', 'append')).toMatch(/zip: 0123\n\s*price: 1\.10\n/);
  const written = await edited(content, { url: 'https://api.test/2' });
  expect(written.match(/"price": 1\.10\b/g)).toHaveLength(2);
  expect(written.match(/"zip": 123\b/g)).toHaveLength(2);
});

it('sends the numbers of a JSON body written as a mapping as numbers', () => {
  const body = '  body:\n    type: json\n    data:\n      price: 1.10\n      qty: 1.0\nsettings:';
  const parsed = parseYamlRequest(request(BASIC).replace('settings:', body));
  expect(JSON.parse(parsed.http!.body!.data as string)).toEqual({ price: 1.1, qty: 1 });
});

describe('an entry of a list whose name is an unquoted number', () => {
  const ENV = 'name: dev\nvariables:\n  - name: 1.10\n    value: old\n    description: keep\n  - name: other\n    value: x\n';
  const env = async (): Promise<[string, string]> => {
    const root = await fs.mkdtemp(join(tmpdir(), 'entry-name-'));
    await fs.writeFile(join(root, 'opencollection.yml'), 'opencollection: 1.0.0\ninfo:\n  name: c\n');
    await fs.mkdir(join(root, 'environments'));
    const path = join(root, 'environments', 'dev.yml');
    await fs.writeFile(path, ENV);
    return [root, path];
  };

  it.each<[string, (root: string) => Promise<{ success: boolean }>]>([
    ['set', (root) => createEnvironmentManager().setEnvironmentVariable(root, 'dev', '1.1', 'new')],
    ['merge', (root) => createEnvironmentManager().mergeEnvironment(root, 'dev', { '1.1': 'new' })],
  ])('is found by its value and keeps its spelling (%s)', async (_label, change) => {
    const [root, path] = await env();
    expect(await change(root)).toMatchObject({ success: true });
    expect(await fs.readFile(path, 'utf-8')).toBe(ENV.replace('old', 'new'));
  });

  it('is removed by its value', async () => {
    const [root, path] = await env();
    await createEnvironmentManager().removeEnvironmentVariable(root, 'dev', '1.1');
    expect(await fs.readFile(path, 'utf-8')).toBe('name: dev\nvariables:\n  - name: other\n    value: x\n');
  });

  it('is listed by its value when the environment is already there', async () => {
    const [root] = await env();
    const result = await createEnvironmentManager().createEnvironment({ collectionPath: root, name: 'dev', variables: { '1.1': 'a' } });
    expect(result.conflict).toMatchObject({ alreadyPresent: ['1.1'], wouldBeLost: ['other'] });
    expect(result.error).toContain('1.1, other');
    expect(result.error).not.toMatch(/[\uE000\uE001]/);
  });

  it('is the header that an edit of that header changes', () => {
    const { headers } = parseYamlRequestForEdit('info:\n  name: r\n  type: http\nhttp:\n  method: GET\n  url: https://a.test\n  headers:\n    - name: 1.10\n      value: old\n').http!;
    expect(mergeYamlHeaderList(headers, { '1.1': 'new' })).toHaveLength(1);
  });
});

it('a number that a counted field refers to stays a number', async () => {
  const doc = parseYamlForEdit('runtime:\n  a: &t 1.0e3\n  b: &u 1.10\nsettings:\n  timeout: *t\n') as any;
  expect(doc.settings.timeout).toBe(1000);
  expect(withNumbers(doc.runtime.b)).toBe('1.10');
  const used = parseYamlForEdit('n: &t 05000\ndefs: &d\n  timeout: *t\nsettings: *d\n') as any;
  expect(used.settings.timeout).toBe(5000);
  const inside = parseYamlForEdit('a: &t 1.10\nb: &h\n  value: *t\n') as any;
  expect(withNumbers(inside.b.value)).toBe('1.10');
  const free = parseYamlForEdit('a: &t 1.10\nb: *t\n') as any;
  expect([free.a, free.b].map(withNumbers)).toEqual(['1.10', '1.10']);
});

it('a file that is a list with an alias in it is read', () => {
  expect(parseYamlForEdit('- &a x\n- *a\n')).toEqual(['x', 'x']);
});

it('an entry whose name is a number stays through an edit', async () => {
  const root = await fs.mkdtemp(join(tmpdir(), 'number-name-'));
  const path = join(root, 'r.yml');
  await fs.writeFile(path, [
    'info:', '  name: r', '  type: http', 'http:', '  method: GET', '  url: https://a.test?123=q', '  params:',
    '    - name: 123', '      value: q', '      type: query', 'runtime:', '  variables:', '    - name: 456', '      value: v',
    '  actions:', '    - type: set-variable', '      phase: after-response', '      selector:', '        expression: res.body.id',
    '        method: jsonq', '      variable:', '        name: 789', '        scope: runtime', '',
  ].join('\n'));
  expect(await createRequestBuilder().updateRequest(path, { method: 'POST' })).toMatchObject({ success: true });
  const text = await fs.readFile(path, 'utf-8');
  for (const name of ['123', '456', '789']) expect(text).toMatch(new RegExp(`name: "?${name}"?$`, 'm'));
});

it('an assertion and a variable of the older layout keep a name that is a number', () => {
  const request = parseYamlRequestForEdit([
    'info:', '  name: r', '  type: http', 'http:', '  method: GET', '  url: https://a.test',
    'assert:', '  - name: 5', '    value: eq 1', 'vars:', '  preRequest:', '    - name: 6', '      value: v', '',
  ].join('\n'));
  expect(JSON.stringify(request)).toContain('"name":"5"');
  expect(JSON.stringify(request)).toContain('"name":"6"');
});

it('a file of YAML 1.1 keeps the value of a number, which its spelling alone does not tell', async () => {
  const request = parseYamlRequestForEdit([
    '%YAML 1.1', '---', 'info:', '  name: r', '  type: http', 'http:', '  method: GET', '  url: https://a.test',
    '  headers:', '    - name: &n 0123', '      value: old', '',
  ].join('\n'));
  expect(mergeYamlHeaderList(request.http!.headers, { '83': 'new' })).toHaveLength(1);
  expect(parseYamlForEdit('%YAML 1.1\n---\na: 0123\n')).toEqual({ a: 83 });
  expect(withNumbers((parseYamlForEdit('%YAML 1.2\n---\na: 0123\n') as any).a)).toBe('0123');
});
