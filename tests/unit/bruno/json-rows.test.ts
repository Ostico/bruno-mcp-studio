/**
 * The JSON reader for data rows.
 *
 * Values reach a request as text, so what is asserted is the text Bruno's own
 * interpolation would insert: `bru run --json-file-path` hands it the parsed row,
 * and it stringifies an object, prints null and follows a path into a nested value.
 */
import { interpolate } from '@usebruno/common';
import { parseJsonRows } from '../../../src/bruno/json-rows.js';

const messageOf = (text: string): string => {
  try {
    parseJsonRows(text);
  } catch (reason) {
    return (reason as Error).message;
  }
  throw new Error('expected a refusal');
};

describe('reading rows from JSON', () => {
  it('reads one row per object, in file order, every value as text', () => {
    expect(parseJsonRows('[{"user":"alice","id":7},{"user":"bob","admin":true,"note":null}]'))
      .toEqual([
        { user: 'alice', id: '7' },
        { user: 'bob', admin: 'true', note: 'null' },
      ]);
  });

  it('inserts what Bruno inserts for every way of naming a nested value', () => {
    const row = { user: { name: 'alice', tags: ['a', { id: 2 }] }, list: [1, 2], none: {} };
    const [read] = parseJsonRows(JSON.stringify([row]));

    for (const name of [
      'user', 'user.name', 'user.tags', 'user.tags[0]', 'user.tags.0',
      'user.tags[1].id', 'user.tags.1.id', 'list', 'list[1]', 'none',
    ]) {
      expect([name, read![name]]).toEqual([name, interpolate(`{{${name}}}`, row)]);
    }
  });

  it('lets a column spelled like a path win over the path, whichever comes first', () => {
    expect(parseJsonRows('[{"a.b":"column","a":{"b":"nested"}}]')[0]!['a.b']).toBe('column');
    expect(parseJsonRows('[{"a":{"b":"nested"},"a.b":"column"}]')[0]!['a.b']).toBe('column');
  });

  it('keeps a column named __proto__ as a column', () => {
    const [row] = parseJsonRows('[{"__proto__":"x"}]');

    expect(Object.keys(row!)).toEqual(['__proto__']);
    expect(Object.getPrototypeOf(row)).toBe(Object.prototype);
  });

  it('ignores a byte order mark', () => {
    expect(parseJsonRows('\uFEFF[{"a":"1"}]')).toEqual([{ a: '1' }]);
  });
});

describe('refusing what is not a list of rows', () => {
  it('names the line and column of a syntax error, and none of the content', () => {
    const message = messageOf('[\n  {"password": hunter2}\n]');

    expect(message).toContain('Line 2, column 16');
    expect(message).not.toContain('hunter2');
  });

  it('refuses comments and a trailing comma, which Bruno refuses too', () => {
    expect(messageOf('[{"a":"1"}, // note\n{"a":"2"}]')).toContain('Line 1, column 13');
    expect(messageOf('[{"a":"1"},]')).toContain('Line 1, column 12');
  });

  it('refuses an empty file', () => {
    expect(messageOf('')).toContain('Line 1, column 1');
  });

  it.each([
    ['{"user":"alice"}', 'an object'],
    ['"alice"', 'a string'],
    ['null', 'null'],
  ])('refuses %s at the top level', (text, kind) => {
    expect(messageOf(text)).toContain(`the file holds ${kind}, not a list of rows`);
  });

  it('refuses an empty list', () => {
    expect(messageOf('[]')).toContain('no rows of values');
  });

  it.each([
    ['"hunter2"', 'a string'],
    ['["hunter2"]', 'a list'],
    ['null', 'null'],
    ['5', 'a number'],
  ])('refuses the row %s, by position and kind only', (row, kind) => {
    const message = messageOf(`[{"a":"1"},${row}]`);

    expect(message).toContain(`row 2 is ${kind}, not an object`);
    expect(message).not.toContain('hunter2');
  });
});
