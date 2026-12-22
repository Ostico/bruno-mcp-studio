import { applyHeaderChanges, transportHeaders } from '../../../src/bruno/header-changes';

describe('applyHeaderChanges', () => {
  const apply = (changes: Parameters<typeof applyHeaderChanges>[1]) => {
    const headers: Record<string, string> = { 'Content-Type': 'text/plain', 'X-Own': '1' };
    applyHeaderChanges(headers, changes);
    return headers;
  };

  it.each([
    ['nothing', {}, { 'Content-Type': 'text/plain', 'X-Own': '1' }],
    ['a header in another case', { headers: { 'content-type': 'a/b' } }, { 'X-Own': '1', 'content-type': 'a/b' }],
    ['a removal in another case', { deletedHeaders: ['X-OWN'] }, { 'Content-Type': 'text/plain' }],
    ['a removal and then a value', { deletedHeaders: ['X-Own'], headers: { 'X-Own': '2' } }, { 'Content-Type': 'text/plain', 'X-Own': '2' }],
    ['the whole set', { replaceHeaders: true as const, headers: { A: '1' } }, { A: '1' }],
  ])('applies %s', (_name, changes, expected) => {
    expect(apply(changes)).toEqual(expected);
  });
});

describe('transportHeaders', () => {
  const own = { 'x-own': '1' };
  const auth = { Authorization: 'Bearer t' };

  it('puts auth over the request\'s own, and the script over both', () => {
    expect(transportHeaders(own, auth)).toEqual({ ...own, ...auth });
    expect(transportHeaders(own, auth, { headers: { authorization: 'mine' } })).toEqual({ ...own, authorization: 'mine' });
    expect(transportHeaders(own, auth, { deletedHeaders: ['authorization'] })).toEqual(own);
  });

  it('keeps the credential when the script replaces the whole set', () => {
    expect(transportHeaders(own, auth, { replaceHeaders: true, headers: { a: '1' } })).toEqual({ ...auth, a: '1' });
  });

  it('leaves its inputs alone', () => {
    transportHeaders(own, auth, { deletedHeaders: ['x-own', 'authorization'] });
    expect([own, auth]).toEqual([{ 'x-own': '1' }, { Authorization: 'Bearer t' }]);
  });
});
