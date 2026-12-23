import { resolveMaxRedirects, resolveTimeout } from '../../../src/bruno/request-limits';

const WINS = (setting: string, call: string) =>
  `settings.${setting} in the request file takes precedence over ${call}, which was not applied`;

describe('resolveTimeout with a value from a script', () => {
  it.each([
    [undefined, undefined, { timeoutMs: 30000 }],
    [undefined, 250, { timeoutMs: 250 }],
    ['inherit' as const, 250, { timeoutMs: 250 }],
    // The .bru parser writes 0 into every settings block, so it is not a choice.
    [0, 250, { timeoutMs: 250 }],
    [0, undefined, { timeoutMs: 0 }],
    [undefined, 0, { timeoutMs: 0 }],
    [undefined, -5, { timeoutMs: 0 }],
    [-5, undefined, { timeoutMs: 0 }],
    [1000, undefined, { timeoutMs: 1000 }],
    [1000, 250, { timeoutMs: 1000, warning: WINS('timeout', 'req.setTimeout()') }],
  ])('settings %s, script %s', (authored, scripted, expected) => {
    expect(resolveTimeout(authored, scripted)).toEqual(expected);
  });

  it('names the source of a value no timer can hold', () => {
    expect(resolveTimeout(undefined, 2 ** 31).warning).toContain('req.setTimeout() (2147483648) is above');
    expect(resolveTimeout(2 ** 31).warning).toContain('settings.timeout (2147483648) is above');
  });
});

describe('resolveMaxRedirects', () => {
  it.each([
    [undefined, undefined, { maxRedirects: 5 }],
    [undefined, 0, { maxRedirects: 0 }],
    [undefined, -1, { maxRedirects: 5 }],
    [{ maxRedirects: 2 }, undefined, { maxRedirects: 2 }],
    [{ maxRedirects: -2 }, undefined, { maxRedirects: 5 }],
    [{ maxRedirects: 0 }, 9, { maxRedirects: 0, warning: WINS('maxRedirects', 'req.setMaxRedirects()') }],
  ])('settings %j, script %s', (settings, scripted, expected) => {
    expect(resolveMaxRedirects(settings, scripted)).toEqual(expected);
  });

  it.each([
    [50, 50],
    [51, 50],
    [1e20, 50],
    [Number.POSITIVE_INFINITY, 50],
    [1.5, 1],
    [Number.NaN, 5],
    ['many', 5],
    ['3', 3],
  ])('reads %p from the file as %d', (authored, expected) => {
    expect(resolveMaxRedirects({ maxRedirects: authored as number }).maxRedirects).toBe(expected);
  });

  it('says when it lowered the number, and who asked for it', () => {
    expect(resolveMaxRedirects({ maxRedirects: 50 }).warning).toBeUndefined();
    expect(resolveMaxRedirects({ maxRedirects: 51 }).warning).toBe(
      'settings.maxRedirects (51) is above the maximum of 50; 50 was used instead',
    );
    expect(resolveMaxRedirects(undefined, 1000).warning).toBe(
      'req.setMaxRedirects() (1000) is above the maximum of 50; 50 was used instead',
    );
  });

  it('reports both when the file wins and is too high as well', () => {
    const { warning } = resolveMaxRedirects({ maxRedirects: 99 }, 3);
    expect(warning).toContain(WINS('maxRedirects', 'req.setMaxRedirects()'));
    expect(warning).toContain('settings.maxRedirects (99) is above the maximum of 50');
  });
});
