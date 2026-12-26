/**
 * How `.yml` files are read: what `read_request` says about them, what an edit
 * leaves alone, and what must never reach the log.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
jest.mock('@modelcontextprotocol/sdk/server/mcp.js', () => ({
  McpServer: jest.fn().mockImplementation(() => {
    const tools = new Map();
    return {
      registerTool: (name: string, config: unknown, handler: unknown) => { tools.set(name, { config, handler }); },
      connect: jest.fn(),
      _tools: tools,
    };
  }),
}));
jest.mock('@modelcontextprotocol/sdk/server/stdio.js', () => ({ StdioServerTransport: jest.fn() }));

import { promises as fs } from 'fs';
import { join } from 'path';
import { BrunoMcpServer } from '../../../src/server';
import { toolCalls } from '../../helpers/tool-calls';
import {
  FORMATS, FULL_OAUTH2, brunoItem, brunoRead, brunoText, cleanUp, collection, oauth2Auth, read, seed, seedText,
} from '../../helpers/bruno-files';

afterAll(cleanUp);

const { attempt, ok, view } = toolCalls(new BrunoMcpServer());
const CC = FULL_OAUTH2.client_credentials!;

describe('what read_request says about oauth2', () => {
  it('a parameter with disabled: true in a .yml file is shown switched on, and is accepted back', async () => {
    const auth = oauth2Auth({ ...CC, additionalParameters: { token: [{ name: 'audience', value: 'api', enabled: true, sendIn: 'body' }] } });
    const source = brunoText('yml', brunoItem('http', auth)).replace('- name: audience', '- name: audience\n          disabled: true');
    expect(brunoRead('yml', source).request.auth.oauth2.additionalParameters.token[0].enabled).toBe(true);
    const filePath = await seedText(await collection('yml'), 'yml', source);
    const shown = (await view(filePath)).auth;

    expect(shown.config.additionalParameters.token).toEqual([expect.objectContaining({ name: 'audience', enabled: true })]);
    await ok('write_request', { filePath, auth: { type: 'oauth2', config: shown.config } });
  });

  it.each(FORMATS)('a note says that a run fetches the token although autoFetchToken is false (.%s)', async (fmt) => {
    const root = await collection(fmt);
    const notes = async (autoFetchToken: boolean): Promise<string> => {
      const path = await seed(root, fmt, brunoItem('http', oauth2Auth({ ...CC, autoFetchToken })), String(autoFetchToken));
      return ((await view(path)).notes ?? []).join('\n');
    };

    expect(await notes(false)).toContain('autoFetchToken');
    expect(await notes(true)).toBe('');
  });
});

it('the notes of a .yml request with an http and a grpc block are about http', async () => {
  const filePath = await seedText(await collection('yml'), 'yml', [
    'info:', '  name: Both',
    'grpc:', '  url: grpc://api.test:50051', '  method: /greet.Greeter/Hello',
    'http:', '  method: GET', '  url: https://api.test/items', '  auth:', '    type: digest', '    username: ada', '    password: pw', '',
  ].join('\n'));

  // A run answers a digest challenge over http, and refuses the mode over grpc.
  expect((await view(filePath)).notes ?? []).toEqual([]);
});

describe('an edit of a .yml file leaves the rest as it is written', () => {
  const EDITS: Array<[string, (path: string) => Promise<string>]> = [
    ['the url', (filePath) => ok('write_request', { filePath, url: 'https://changed.test' })],
    ['a script', (path) => ok('add_test_script', { bruFilePath: path, scriptType: 'pre-request', script: 'const added = 1;' })],
  ];

  describe.each(EDITS)('an edit of %s', (_label, change) => {
    it('a text with any character in it', async () => {
      // Characters of the private use area are legal in a text, also around the word `number`.
      const texts = ['\uE000number\uE00112', 'a\uE000b\uE001c', '\uE0000123', '0123', '1.10', 'tab\there', '\u00a0x\u2028y', '\u{1F600}'];
      const headers = texts.map((value, index) => ({ name: `X-${index}`, value, enabled: true }));
      const path = await seed(await collection('yml'), 'yml', brunoItem('http', { mode: 'none' }, { headers }));
      const values = async () => brunoRead('yml', await read(path)).request.headers.map((header: any) => header.value);
      expect(await values()).toEqual(texts);
      await change(path);

      expect(await values()).toEqual(texts);
    });

    it.each([
      ['as a value', 'value: keep-me', 'value: 0123', /value: 0123$/m],
      ['as the name of a list entry', 'name: X-Trace', 'name: 1.10', /name: 1\.10$/m],
      ['with an anchor', 'value: keep-me', 'value: &pin 1.10', /value: (&\w+ )?1\.10$/m],
    ])('an unquoted number %s', async (_what, from, to, expected) => {
      const source = brunoText('yml', brunoItem('http', { mode: 'none' })).replace(from, to);
      expect(source).toContain(to);
      const path = await seedText(await collection('yml'), 'yml', source);
      await change(path);

      expect(await read(path)).toMatch(expected);
    });
  });
});

describe('no line of a .yml file reaches the log', () => {
  /** Everything printed while `work` runs. */
  async function printed(work: () => Promise<unknown>): Promise<string> {
    const out: string[] = [];
    const keep = (...args: unknown[]): any => {
      out.push(args.map((arg) => (arg instanceof Error ? `${arg.message}\n${arg.stack}` : String(arg))).join(' '));
      return true;
    };
    const spies = [
      jest.spyOn(process, 'emitWarning').mockImplementation(keep as any),
      jest.spyOn(process.stderr, 'write').mockImplementation(keep as any),
      ...(['warn', 'error', 'log', 'info'] as const).map((name) => jest.spyOn(console, name).mockImplementation(keep)),
    ];
    try { await work(); } finally { spies.forEach((spy) => spy.mockRestore()); }
    return out.join('\n');
  }

  const VALUES: Array<[string, string]> = [['an unknown tag', '!vault S3CRET'], ['a quote that is not closed', '"S3CRET']];
  const FILES: Array<[string, string, (value: string) => string]> = [
    ['an environment', 'environments/dev.yml', (value) => `name: dev\nvariables:\n  - name: token\n    value: ${value}\n`],
    ['a folder file', 'sub/folder.yml', (value) => `info:\n  name: sub\n  type: folder\n  seq: 1\nextra: ${value}\n`],
    ['opencollection.yml', 'opencollection.yml', (value) => `opencollection: "1.0"\ninfo:\n  name: Sample\nextra: ${value}\n`],
    ['a workspace file', 'workspace.yml', (value) => `opencollection: 1.0.0\ncollections:\n  - name: a\n    path: /nowhere\nextra: ${value}\n`],
  ];

  describe.each(VALUES)('%s', (_label, value) => {
    it.each(FILES)('in %s', async (_what, file, text) => {
      const root = await collection('yml');
      const requestPath = await seed(root, 'yml', brunoItem('http', { mode: 'inherit' }, { url: 'http://127.0.0.1:1/x' }), 'sub/seeded');
      await fs.mkdir(join(root, 'environments'));
      await fs.writeFile(join(root, file), text(value));
      const workspacePath = join(root, 'workspace.yml');

      // A tool may refuse a file it cannot read. Printing a line of it is what is wrong.
      const out = await printed(async () => {
        for (const [tool, args] of [
          ['get_collection_stats', { collectionPath: root }],
          ['list_requests', { collectionPath: root }],
          ['read_request', { filePath: requestPath }],
          ['write_request', { collectionPath: root, name: 'made', folder: 'sub', method: 'GET', url: 'https://api.test' }],
          ['run_collection', { collectionPath: root, environment: 'dev' }],
          ['list_collections', { workspacePath }],
          ['unregister_collection', { collectionPath: '/nowhere', workspacePath }],
        ] as Array<[string, Record<string, unknown>]>) {
          await attempt(tool, args);
        }
      });

      expect(out).not.toContain('S3CRET');
    });
  });
});
