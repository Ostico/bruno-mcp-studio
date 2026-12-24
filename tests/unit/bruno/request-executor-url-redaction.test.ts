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

  describe('a password that ends the authority early', () => {
    it.each([
      ['https://u:SEC/RET@api.test/p', 'https://REDACTED@api.test/p'],
      ['https://u:SEC?RET@api.test/p', 'https://REDACTED@api.test/p'],
      ['https://u:SEC#RET@api.test/p', 'https://REDACTED@api.test/p'],
      ['https://u:SEC\\RET@api.test/p', 'https://REDACTED@api.test/p'],
      ['https://u:S/CR@ET@api.test/p', 'https://REDACTED@api.test/p'],
      ['u:SEC/RET@api.test:50051', 'REDACTED@api.test:50051'],
      ['{{scheme}}://u:SEC/RET@api.test', '{{scheme}}://REDACTED@api.test'],
      ['https://:#SECRET@h', 'https://REDACTED@h'],
      ['https://u:SEC?a=RET@h/?token=SECRET', 'https://REDACTED@h/?token=REDACTED'],
      ['https://u:{{a}}1SEC/RET@h', 'https://REDACTED@h'],
      ['https://u:1SEC/RET@h', 'https://REDACTED@h'],
      ['https://u:SEC{{a}}/RET@h', 'https://REDACTED@h'],
      ['http://u:SEC\\RET@h', 'http://REDACTED@h'],
      // Digits alone can be a password too.
      ['https://u:65536/RET@api.test', 'https://REDACTED@api.test'],
      ['https://u:{{a}}SEC/RET@api.test', 'https://REDACTED@api.test'],
      // As settings.encodeUrl leaves them.
      ['https://u:SEC/RET%40api.test/p', 'https://REDACTED@api.test/p'],
      ['http://{{scheme}}://u%3ASEC/RET%40api.test/p', 'http://{{scheme}}://REDACTED@api.test/p'],
    ])('masks %s', (raw, shown) => {
      expect(redactUrl(raw)).toBe(shown);
    });
  });

  describe('a URL the parser refuses or misreads', () => {
    it.each([
      ['ws://u:SECRET@api.test:99999/p', 'ws://api.test:99999/p'],
      ['http://u:SECRET@api.test:{{port}}/p', 'http://api.test:{{port}}/p'],
      ['http://api.test:{{port}}/p?a=1&token=SECRET&b=2', 'http://api.test:{{port}}/p?a=1&token=REDACTED&b=2'],
      ['http://api.test:{{port}}/p?Api%2DKey=SECRET', 'http://api.test:{{port}}/p?Api%2DKey=REDACTED'],
      ['{{host}}:{{port}}/p?token=SECRET', '{{host}}:{{port}}/p?token=REDACTED'],
      ['{{scheme}}://u:SECRET@{{host}}/x', '{{scheme}}://{{host}}/x'],
      ['http://{{scheme}}://u%3ASECRET%40api.test/p', 'http://{{scheme}}://api.test/p'],
      ['{{scheme}}//u:SECRET@h/x', '{{scheme}}//h/x'],
      ['//u:SECRET@h/x', '//h/x'],
      ['/u:SECRET@h/x', '/h/x'],
      ['https:///u:SECRET@h:{{port}}/x', 'https:///h:{{port}}/x'],
      ['https:/u:SECRET@h:{{port}}/x', 'https:/h:{{port}}/x'],
      ['grpc://u%3ASECRET%40h', 'grpc://h'],
      ['https;//u:SECRET@h', 'https;//h'],
      ['http://http://u:SECRET@h', 'http://http://h'],
      ['https:u:SECRET@h/x', 'https:h/x'],
      ['https:u:SEC/RET@h/x', 'https:REDACTED@h/x'],
      ['http:h.test/p?token=SEC@RET', 'http:h.test/p?token=REDACTED'],
      ['grpc:/u:SECRET@h:50051', 'grpc:/h:50051'],
      ['https//u:SECRET@h', 'https//h'],
      ['HTTPS//u:SECRET@h', 'HTTPS//h'],
      // `&token=` here is a part of the password, not a parameter.
      ['https://u:SEC&token=RET@h/p', 'https://h/p'],
      ['ws://u:SEC&key=RET@h/p?token=SECRET&a=1', 'ws://h/p?token=REDACTED&a=1'],
      ['https://u:SEC/a&token=RET@h/p', 'https://REDACTED@h/p'],
      ['https://u:SEC%23token%3DRET@h/p', 'https://h/p'],
      ['https://h/p&token=SECRET', 'https://h/p&token=REDACTED'],
      ['//DOM\\u:SECRET@h/x', '//h/x'],
      ['https ://u:SECRET@h', 'https ://h'],
      ['\u00a0https://u:SECRET@h', '\u00a0https://h'],
      ['"https://u:SECRET@h"', '"https://h"'],
      ['1http://u:SECRET@h', '1http://h'],
      ['http{{s}}://u:SECRET@h/p', 'http{{s}}://h/p'],
      ['{{a}}{{b}}://u:SECRET@h', '{{a}}{{b}}://h'],
      ['http://http{{s}}://u%3ASECRET%40h/p', 'http://http{{s}}://h/p'],
      ['grpc://DOM\\\\SECRET:x@h', 'grpc://h'],
      ['grpc://u:\\SEC\\\\RET@h', 'grpc://h'],
      ['https://h:99999/?token=SEC@RET', 'https://h:99999/?token=REDACTED'],
      ['https://h:abc/?a=1&token=SEC%40RET&b=2', 'https://h:abc/?a=1&token=REDACTED&b=2'],
      ['ht\ttps://u:SECRET@h:{{port}}', 'https://h:{{port}}'],
      ['\u0001 https://u:SECRET@h:{{port}}', 'https://h:{{port}}'],
      ['https://h:{{port}}/?to\tken=SECRET', 'https://h:{{port}}/?token=REDACTED'],
      // A backslash is data in the authority of these, so the user name goes on.
      ['grpc://u:12\\SECRET@h:50051', 'grpc://h:50051'],
      // No scheme: `u:` reads as one.
      ['u:SECRET@api.test/p', 'api.test/p'],
      ['SECRET:x@api.test:443', 'api.test:443'],
      ['10.0.0.5/ws?token=SECRET', '10.0.0.5/ws?token=REDACTED'],
      ['api.test:8080/ws?token=SECRET', 'api.test:8080/ws?token=REDACTED'],
    ])('masks %j', (raw, shown) => {
      expect(redactUrl(raw)).toBe(shown);
    });

    it('masks the parameter an api key was sent under', () => {
      expect(redactUrl('http://api.test:{{port}}/p?custKey=SECRET', ['CustKey']))
        .toBe('http://api.test:{{port}}/p?custKey=REDACTED');
    });

    it.each([
      ['auth[token]', 'auth%5Btoken%5D'],
      ['auth[token]', 'auth%255Btoken%255D'],
      ['api key', 'api+key'],
      ['api key', 'api%2Bkey'],
    ])('knows the parameter %j when it is written as %s', (name, written) => {
      expect(redactUrl(`https://h/p?${written}=SECRET&a=1`, [name])).toBe(`https://h/p?${written}=REDACTED&a=1`);
    });
  });

  it.each([
    'https://{{host}}:{{port}}/users/a@b.test',
    'https://h:80{{q}}/?email=a@b.test',
    'https://h:{{p}}{{q}}/?email=a%40b.test',
    'http://[::1]:{{port}}/u/a@b.test',
    'http://{{scheme}}://%7B%7Bhost%7D%7D%3A%7B%7Bport%7D%7D/users/a%40b.test',
    'https://h/?a=1%23top%3D2',
    'https://h/%23token%3D%7B%7Bt%7D%7D',
    'http://[::1]/u/a@b.test',
    'http://h:65535/u/a@b.test',
    'http://h:{{p}}/u?a=65536@b.test',
    'http://h:/u/a@b.test',
    'https://h\\a@b.test',
    'https://h:abc/p',
    'https://h.test//me@x.test',
    'https://h.test//a%40b/c',
    'https://h.test//x:y/me@x.test',
    'https://http:80/u/me@x.test',
    'http:h.test/u/me@x.test',
    '{{base}}//me@x.test',
    '{{base}}//a/b:c/me@x.test',
    '/me@x.test',
    'h.test//me@x.test',
    'http://a b/users/a@b.test',
    'localhost:3000/users/a@b.test',
    '{{baseUrl}}/users/a@b.test',
    ' https://api.test/a\tb',
    'https://api.test/p?=1&page=2#top',
    'https://api.test/a/../b?tokens=1',
    'https://{{user}}:{{pw}}@h/x',
    '{{token}}@{{host}}',
    'api.test:50051',
    '',
  ])('returns %j unchanged, with no secret in it', (raw) => {
    expect(redactUrl(raw)).toBe(raw);
  });

  it('changes nothing but the secret', () => {
    expect(redactUrl('{{base}}/a/../{{id}}?token=SECRET&x={{y}}&x=b c'))
      .toBe('{{base}}/a/../{{id}}?token=REDACTED&x={{y}}&x=b c');
  });

  it.each([
    ['https://h/#access_token=SECRET&a=1', 'https://h/#access_token=REDACTED&a=1'],
    ['https://h/#/route?token=SECRET', 'https://h/#/route?token=REDACTED'],
    ['https://h/?a=1#token=SECRET', 'https://h/?a=1#token=REDACTED'],
    // As settings.encodeUrl leaves a fragment.
    ['https://h/%23access_token%3DSECRET%26a%3D1', 'https://h/%23access_token%3DREDACTED%26a%3D1'],
    ['https://h/%23a%3D1%26access_token%3DSECRET', 'https://h/%23a%3D1%26access_token%3DREDACTED'],
    ['https://h/?a=1%23token%3DSEC%2FRET&b=2', 'https://h/?a=1%23token%3DREDACTED&b=2'],
    ['https://h/?x%23token=SECRET&b=2', 'https://h/?x%23token=REDACTED&b=2'],
    ['https://h/%23token%3DSEC%25RET%2', 'https://h/%23token%3DREDACTED'],
    // The `#` can be a character of the secret.
    ['https://h/?token=SEC#RET', 'https://h/?token=REDACTED#REDACTED'],
    ['https://h/?token=SECRET&a=1#top', 'https://h/?token=REDACTED&a=1#top'],
  ])('masks what a fragment holds, in %s', (raw, shown) => {
    expect(redactUrl(raw)).toBe(shown);
  });

  it.each([
    '?', '#', '&', '@', '%40', ':', '%3A', '//', '{{', 'a', 'a:', '{{a}}', '1', ' ', '[',
    '\\', '/\\', '://', '%23', '%26', '%26a', '%3D', '%7B%7B', '%7B%7Ba%7D%7D', '&a=',
  ])(
    'reads a long run of %j without slowing down', (piece) => {
      const start = Date.now();
      redactUrl(`https://h:{{p}}/${piece.repeat(50_000)}`);
      redactUrl(piece.repeat(50_000));
      redactUrl(`{{a}}${piece.repeat(50_000)}`);
      redactUrl(`https://u:${piece.repeat(50_000)}/@h`);
      expect(Date.now() - start).toBeLessThan(1000);
    },
  );

  it('masks a value of many megabytes', () => {
    expect(redactUrl(`https://h/%23token%3D${'a'.repeat(1e7)}`)).toBe('https://h/%23token%3DREDACTED');
  });

  it.each(['https://api.test/{{id}}?token={{token}}', 'https://api.test:{{port}}/?token={{token}}', 'https://h/?token=%7B%7Btoken%7D%7D'])(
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

describe('redactUrl, on a secret that looks like another part of a URL', () => {
  it.each([
    ['https://u:SEC://RET@api.test/p', 'https://REDACTED@api.test/p'],
    ['https://u:SE://C://RET@api.test/p', 'https://REDACTED@api.test/p'],
  ])('keeps no start of the password in %s', (url, shown) => {
    expect(redactUrl(url)).toBe(shown);
  });

  it.each([
    ['http://myscheme://u:p@api.test/p', 'http://myscheme://api.test/p'],
    ['{{scheme}}://u:p@api.test/p', '{{scheme}}://api.test/p'],
  ])('still keeps the scheme of %s', (url, shown) => {
    expect(redactUrl(url)).toBe(shown);
  });

  it.each([
    'https://api.test/?page=REDACTED#top',
    'https://api.test/?token=REDACTED&page=REDACTED#top',
  ])('keeps the fragment after a value that only reads as masked, in %s', (url) => {
    expect(redactUrl(url)).toBe(url);
  });

  it.each([
    ['https://api.test/?token=SEC#RET', 'https://api.test/?token=REDACTED#REDACTED'],
    ['https://api.test/?token=SEC&x#top', 'https://api.test/?token=REDACTED&x#top'],
  ])('replaces the fragment only right after a secret, in %s', (url, shown) => {
    expect(redactUrl(url)).toBe(shown);
  });

  it.each([
    ['https://api.test/?a=1%23%2574oken%3DSECRET', 'https://api.test/?a=1%23%2574oken%3DREDACTED'],
    ['https://api.test/?a=1%23corp%2520sig%3DSECRET', 'https://api.test/?a=1%23corp%2520sig%3DREDACTED'],
    ['https://api.test/?a=1%23x%3D1%26corp%2520sig%3DSECRET', 'https://api.test/?a=1%23x%3D1%26corp%2520sig%3DREDACTED'],
  ])('reads an encoded name in the encoded fragment of %s', (url, shown) => {
    expect(redactUrl(url, ['corp sig'])).toBe(shown);
  });
});
