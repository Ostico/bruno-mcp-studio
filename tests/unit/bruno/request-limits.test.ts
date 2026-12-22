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
});
