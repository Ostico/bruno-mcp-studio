/**
 * A YAML list can hold itself through an anchor. As the text of a header, a parameter
 * or an assertion, the inner list is empty, as JavaScript joins such a list.
 */
import { promises as fs } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { createRequestBuilder } from '../../../src/bruno/request';
import { parseYamlRequest } from '../../../src/bruno/yaml-parser';

const file = (value: string): string => `info:
  name: A
  type: http
  seq: 1
http:
  method: GET
  url: https://a.test
  headers:
    - name: X
      value: ${value}
  params:
    - name: q
      type: query
      value: ${value}
runtime:
  assertions:
    - expression: res.status
      operator: eq
      value: ${value}
`;

const values = (content: string): Array<string | undefined> => {
  const request = parseYamlRequest(content);
  return [
    request.http?.headers?.[0]?.value, request.http?.params?.[0]?.value, request.assert?.[0]?.value,
  ];
};

let dir: string;
beforeEach(async () => {
  dir = await fs.mkdtemp(join(tmpdir(), 'yaml-list-'));
  await fs.writeFile(join(dir, 'opencollection.yml'), 'opencollection: 1.0.0\ninfo:\n  name: C\n');
});
afterEach(() => fs.rm(dir, { recursive: true, force: true }));

it.each([
  ['a list that holds itself', '&a [1, *a]', '1,'],
  ['a list that holds itself further down', '&a [1, [2, *a], 3]', '1,2,,3'],
  ['a list used twice', '[&b [1, 2], *b]', '1,2,1,2'],
])('%s is read, and an edit of the URL goes through', async (_, value, text) => {
  expect(values(file(value))).toEqual([text, text, `eq ${text}`]);

  const path = join(dir, 'a.yml');
  await fs.writeFile(path, file(value));
  const result = await createRequestBuilder().updateRequest(path, { url: 'https://b.test' });

  expect(result).toMatchObject({ success: true });
  const written = await fs.readFile(path, 'utf8');
  expect(written).toContain('url: https://b.test');
  expect(values(written)).toEqual([text, text, `eq ${text}`]);
});
