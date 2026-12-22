/**
 * Reading a nested value of a JSON data row by its path.
 *
 * Bruno's own `interpolate` is the oracle: under `bru run` it is handed the parsed
 * row, so whatever it inserts for a placeholder is what has to go out here.
 */
import { interpolate } from '@usebruno/common';
import { findUnresolvedPlaceholders, substitute } from '../../../src/bruno/env-loader.js';
import { scopeVariables } from '../../../src/bruno/request-vars.js';
import { VariableStore } from '../../../src/bruno/variable-store.js';
import { VariableScope, type DataRow } from '../../../src/bruno/variable-scope.js';
import type { YamlRequest } from '../../../src/bruno/types.js';

const REQUEST = { info: { name: 'r', type: 'http' } } as YamlRequest;

const prepare = (
  row: DataRow,
  environment: Record<string, string> = {},
  store = new VariableStore(),
) => store.merge(scopeVariables(new Map(Object.entries(environment)), REQUEST, undefined, row));

const ROW: DataRow = {
  user: { name: 'alice', 'first name': 'A', tags: ['a', { id: 2 }], gone: null, on: false },
  a: [{ b: [1, 2] }],
  m: [[1, 2], [3, 4]],
  tags: ['x'],
  none: {},
  empty: null,
  count: 14,
  on: true,
  odd: { '1.5': 'decimal', '1.25': 'two places', '-1': 'negative', 'a.b': 1, 'q"q': 2, 'back\\slash': 3 },
  dotted: { 'b.c': 'one key', b: { c: 'two keys' } },
};

describe('a path into a data row', () => {
  it.each([
    'user', 'user.name', 'user.tags', 'user.tags[0]', 'user.tags.0', 'user.tags[1].id',
    'user.gone', 'user.on', 'user["name"]', "user['first name']", 'user[name]',
    'a[0].b.1', 'a.0.b[1]', 'm[0].1', 'm.0[1]', 'm[1]', 'tags.length', 'none', 'dotted.b.c',
    'odd["a.b"]', 'odd["q\\"q"]', 'odd["back\\\\slash"]', 'odd["back\\slash"]', '[[', 'user[]',
    'user.missing', 'tags[4]', 'tags[4].x', 'user.gone.x', 'user..name', '.user', 'user.', 'nobody.name',
    'empty', 'empty[0]', 'count', 'count.length', 'count[0]', 'on', 'on[0]',
    'odd[1.5]', 'odd[1.25]', 'odd[-1]', 'user[', 'user]', 'user[name', '[0]', 'user[[name]]',
  ])('{{%s}} becomes what Bruno makes of it, directly and through a variable', (path) => {
    const template = `<{{${path}}}>`;
    const expected = interpolate(template, ROW);
    const vars = prepare(ROW, { alias: `{{${path}}}` });

    expect(substitute(template, vars)).toBe(expected);
    expect(substitute('<{{alias}}>', vars)).toBe(expected);
    expect(findUnresolvedPlaceholders(template, vars)).toEqual(expected === template ? [path] : []);
  });

  it('never reaches what a value inherits', () => {
    const vars = prepare(ROW);

    expect(substitute('{{user.constructor}}', vars)).toBe('{{user.constructor}}');
  });

  it('yields to a variable of any layer named exactly like the path', () => {
    const environment = { 'user.name': 'flat' };

    expect(substitute('{{user.name}}', prepare(ROW, environment)))
      .toBe(interpolate('{{user.name}}', { ...environment, ...ROW }));
  });

  it('expands a variable inside a nested value, wherever it is read from', () => {
    const row: DataRow = { user: { url: '{{host}}/me' } };
    const environment = { host: 'api', alias: '{{user.url}}' };
    const vars = prepare(row, environment);

    for (const template of ['{{user}}', '{{user.url}}', '{{alias}}']) {
      expect(substitute(template, vars)).toBe(interpolate(template, { ...environment, ...row }));
    }
  });

  it('generates a value once for the row, its paths and what refers to them', () => {
    const vars = prepare({ user: { id: '{{$guid}}' } }, { alias: '{{user.id}}' });
    const id = substitute('{{user.id}}', vars);

    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect(substitute('{{user}}', vars)).toBe(`{"id":"${id}"}`);
    expect(substitute('{{alias}}', vars)).toBe(id);
  });

  it('keeps a generated text that holds line breaks', () => {
    const vars = prepare({ post: { body: '{{$randomLoremParagraphs}}' } });
    const body = substitute('{{post.body}}', vars);

    expect(body).toContain('\n');
    expect(JSON.parse(substitute('{{post}}', vars))).toEqual({ body });
  });

  it('is gone once a script sets the variable it starts from', () => {
    const store = new VariableStore();
    store.set('user', 'bob');
    const vars = prepare(ROW, { alias: '{{user.name}} {{user.length}}' }, store);

    expect(substitute('{{user}} {{user.name}} {{alias}}', vars))
      .toBe('bob {{user.name}} {{user.name}} {{user.length}}');
  });

  it('yields to a variable a script named exactly like the path, through a variable too', () => {
    const store = new VariableStore();
    store.set('user.name', 'set by a script');
    store.set('user.tags[0]', '{{user.on}}');
    const vars = prepare(ROW, { alias: '{{user.name}} {{user.tags[0]}} {{user.on}}' }, store);

    expect(substitute('{{user.name}}', vars)).toBe('set by a script');
    expect(substitute('{{alias}}', vars)).toBe('set by a script {{user.on}} false');
  });

  it('keeps the values it was prepared with when the store changes afterwards', () => {
    const store = new VariableStore();
    store.set('token', 'before');
    const vars = prepare({ user: { auth: 'Bearer {{token}}' } }, {}, store);
    store.set('token', 'after');

    expect(substitute('{{user.auth}} {{token}}', vars)).toBe('Bearer before before');
  });

  it('inserts a value captured at run time as text, never as a template', () => {
    const store = new VariableStore();
    store.set('captured', '{{secret}}');
    const vars = prepare({ user: { note: '{{captured}}' } }, { secret: 's3cret' }, store);

    expect(substitute('{{user.note}} {{user}}', vars)).toBe('{{secret}} {"note":"{{secret}}"}');
  });
});

describe('VariableScope', () => {
  it('holds a nested value as its JSON, until a plain one takes the name', () => {
    const scope = new VariableScope();
    scope.setNested('user', { name: 'alice' });

    expect([scope.get('user'), scope.get('user.name')]).toEqual(['{"name":"alice"}', 'alice']);

    scope.set('user', 'bob');

    expect([scope.get('user'), scope.get('user.name')]).toEqual(['bob', undefined]);
    expect(scope.nestedValues.size).toBe(0);
  });
});
