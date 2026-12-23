/**
 * URL redaction before a URL crosses back to the caller.
 *
 * The substituted URL is returned in result.url and embedded in error strings.
 * A query api-key or userinfo substituted from an env file would otherwise be
 * disclosed to the MCP caller. redactUrl strips userinfo and masks known
 * secret query-parameter values, while leaving ordinary URLs byte-for-byte
 * unchanged so reported URLs stay useful.
 */

import { redactUrl } from '../../../src/bruno/request-executor';

describe('redactUrl', () => {
  it('strips userinfo (user:pass@host)', () => {
    expect(redactUrl('https://alice:s3cr3t@api.test/path')).toBe('https://api.test/path');
  });

  it('masks a secret query parameter value but keeps the rest', () => {
    expect(redactUrl('https://api.test/p?token=abc123&page=2')).toBe(
      'https://api.test/p?token=REDACTED&page=2',
    );
  });

  it('masks common api-key parameter names', () => {
    expect(redactUrl('https://api.test/p?api_key=xyz')).toBe('https://api.test/p?api_key=REDACTED');
    expect(redactUrl('https://api.test/p?apikey=xyz')).toBe('https://api.test/p?apikey=REDACTED');
    expect(redactUrl('https://api.test/p?x-api-key=xyz')).toBe('https://api.test/p?x-api-key=REDACTED');
  });

  it('matches the parameter name case-insensitively', () => {
    expect(redactUrl('https://api.test/p?Token=abc')).toBe('https://api.test/p?Token=REDACTED');
  });

  it('redacts both userinfo and a secret query param together', () => {
    expect(redactUrl('https://u:p@api.test/p?access_token=T&q=1')).toBe(
      'https://api.test/p?access_token=REDACTED&q=1',
    );
  });

  it('returns an ordinary URL byte-for-byte unchanged (no normalization)', () => {
    const url = 'https://api.test/search?page=1&sort=asc';
    expect(redactUrl(url)).toBe(url);
  });

  it('leaves a bare-origin URL untouched (no added trailing slash)', () => {
    expect(redactUrl('https://api.test')).toBe('https://api.test');
  });

  it('returns an unparseable value as-is', () => {
    expect(redactUrl('not a url')).toBe('not a url');
  });

  describe('a URL that does not parse', () => {
    it.each([
      // A password holding a character that ends the authority.
      ['https://u:SEC/RET@api.test/p', 'https://api.test/p'],
      ['https://u:SEC?RET@api.test/p', 'https://api.test/p'],
      ['https://u:SEC#RET@api.test/p', 'https://api.test/p'],
      ['https://u:S/CR@ET@api.test/p', 'https://api.test/p'],
      ['ws://u:SECRET@api.test:99999/p', 'ws://api.test:99999/p'],
      // A variable that has no value.
      ['http://u:SECRET@api.test:{{port}}/p', 'http://api.test:{{port}}/p'],
      ['http://api.test:{{port}}/p?a=1&token=SECRET&b=2', 'http://api.test:{{port}}/p?a=1&token=REDACTED&b=2'],
      ['http://api.test:{{port}}/p?Api%2DKey=SECRET#x', 'http://api.test:{{port}}/p?Api%2DKey=REDACTED#x'],
      ['http://api.test:{{port}}/p?=1&page=2', 'http://api.test:{{port}}/p?=1&page=2'],
      ['{{host}}:{{port}}/p?token=SECRET', '{{host}}:{{port}}/p?token=REDACTED'],
    ])('masks %s', (raw, shown) => {
      expect(redactUrl(raw)).toBe(shown);
    });

    it('masks the parameter an api key was sent under', () => {
      expect(redactUrl('http://api.test:{{port}}/p?CustKey=SECRET', ['custkey']))
        .toBe('http://api.test:{{port}}/p?CustKey=REDACTED');
    });

    it.each([
      'https://{{host}}:{{port}}/users/a@b.test',
      'https://{{host}}:{{port}}/users/a@b.test?page=1',
      'http://a b/users/a@b.test',
    ])('keeps the path of %s', (raw) => {
      expect(redactUrl(raw)).toBe(raw);
    });
  });

  describe('a URL with no scheme', () => {
    it.each([
      ['u:SECRET@api.test/p', 'api.test/p'],
      ['u:SECRET@api.test:50051', 'api.test:50051'],
      ['SECRET:x@api.test:443', 'api.test:443'],
      ['u:SEC/RET@api.test:50051', 'api.test:50051'],
      ['10.0.0.5/ws?token=SECRET', '10.0.0.5/ws?token=REDACTED'],
      ['api.test:8080/ws?token=SECRET', 'api.test:8080/ws?token=REDACTED'],
      ['  u:SECRET@api.test/p', 'api.test/p'],
      ['{{baseUrl}}/p?api_key=SECRET', '{{baseUrl}}/p?api_key=REDACTED'],
    ])('masks %s', (raw, shown) => {
      expect(redactUrl(raw)).toBe(shown);
    });

    it.each(['localhost:3000/users/a@b.test', '{{baseUrl}}/users/a@b.test', 'api.test:50051', ''])(
      'returns %s unchanged', (raw) => {
        expect(redactUrl(raw)).toBe(raw);
      },
    );
  });

  it.each(['https://api.test/{{id}}?token={{token}}', 'https://api.test:{{port}}/?token={{token}}'])(
    'keeps a placeholder, which is not a secret, in %s', (raw) => {
      expect(redactUrl(raw)).toBe(raw);
    },
  );

  it.each(['https://api.test/?token=a{{b}}', 'https://api.test/?token={{b}}a'])(
    'masks a value that only holds a placeholder, in %s', (raw) => {
      expect(redactUrl(raw)).toBe('https://api.test/?token=REDACTED');
    },
  );
});
