/**
 * A WebSocket request that was never sent still reports its URL, and that URL can
 * hold an API key under a name that only the auth block gives.
 */
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { RequestExecutor } from '../../../src/bruno/request-executor';
import { TestRunner } from '../../../src/bruno/test-runner';
import { validateUrl } from '../../../src/bruno/url-validator';

jest.mock('../../../src/bruno/url-validator', () => ({
  validateUrl: jest.fn().mockReturnValue({ valid: true }),
  ssrfRemediation: jest.fn().mockReturnValue(''),
}));

const SECRET = 'SUPERSECRET';
let root: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'ws-result-url-'));
});

afterEach(() => fs.rm(root, { recursive: true, force: true }));

describe('a WebSocket request that is not sent', () => {
  const AUTH = `auth:
    type: apikey
    key: "{{name}}"
    value: other
    placement: queryparams`;
  const socket = (auth: string, script = '') => `
info:
  name: R
  type: websocket
websocket:
  url: "wss://ws.example.com/?corp_sig={{token}}"
  headers:
    - name: "bad name"
      value: x
  message:
    type: text
    data: hi
  ${auth}
${script}`;
  const before = (code: string) => `runtime:
  scripts:
    - type: before-request
      code: "${code}"
`;
  const ROOT = `opencollection: 1.0.0
info:
  name: C
request:
  ${AUTH}
  variables:
    - name: name
      value: corp_sig
`;

  const run = async (content: string, token: string) => {
    await fs.writeFile(path.join(root, 'opencollection.yml'), ROOT);
    await fs.writeFile(path.join(root, 'R.yml'), content);
    return RequestExecutor.executeCollection(root, { scriptRunner: TestRunner, variables: { token } });
  };

  it.each([
    ['was blocked', '', 'Blocked', false],
    ['had its handshake refused', '', 'handshake was refused', true],
    ['has a script that fails', before("throw new Error('no')"), 'Pre-request script failed: Error: no', true],
    ['was skipped by a script', before('bru.runner.skipRequest()'), undefined, true],
  ])('masks its api key when it %s', async (_label, script, error, valid) => {
    for (const auth of [AUTH, 'auth: inherit']) {
      jest.mocked(validateUrl).mockResolvedValueOnce(
        valid
          ? { valid, normalisedUrl: `wss://ws.example.com/?corp_sig=${SECRET}`, addresses: [] }
          : { valid, reason: 'no' },
      );
      const result = await run(socket(auth, script), SECRET);
      jest.mocked(validateUrl).mockReset().mockReturnValue({ valid: true } as never);

      const shown = result.groups[0]?.results[0];
      expect(shown?.url).toBe('wss://ws.example.com/?corp_sig=REDACTED');
      expect(shown?.error).toEqual(error === undefined ? undefined : expect.stringContaining(error));
      expect(JSON.stringify(result)).not.toContain(SECRET);
    }
  });

  it('masks no parameter for another kind of auth', async () => {
    const result = await run(socket('auth:\n    type: bearer\n    key: corp_sig'), 'plain');

    expect(result.groups[0]?.results[0]?.url).toBe('wss://ws.example.com/?corp_sig=plain');
  });
});
