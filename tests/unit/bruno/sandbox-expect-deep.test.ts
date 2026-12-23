/**
 * Deep comparison in `expect`: each case says what chai answers for it.
 */
import { runTestJob } from '../../../src/bruno/sandbox-worker';

const response = { status: 200, statusText: 'OK', headers: {}, body: null, responseTime: 1 };
const check = (body: string) => runTestJob(`test("t", function () { ${body} });`, response, 5000).results[0]!;

const equal: Array<[string, string]> = [
  ['{ a: [1, { b: null }] }', '{ a: [1, { b: null }] }'],
  ['{ a: 1, b: 2 }', '{ b: 2, a: 1 }'],
  ['NaN', 'NaN'],
  ['[1, , 3]', '[1, undefined, 3]'],
  ['[NaN]', '[NaN]'],
  ['new Date(5)', 'new Date(5)'],
  ['/a/g', '/a/g'],
  ['new Map([["a", { b: 1 }], ["c", 2]])', 'new Map([["c", 2], ["a", { b: 1 }]])'],
  ['new Set([1, 2])', 'new Set([2, 1])'],
  ['new String("a")', 'new String("a")'],
  ['new Error("a")', 'new Error("a")'],
  ['(function () { var a = { n: 1 }; a.self = a; return a; })()', '(function () { var a = { n: 1 }; a.self = a; return a; })()'],
];
const different: Array<[string, string]> = [
  ['{ a: 1 }', '{ a: "1" }'],
  ['{ a: 1 }', '{ a: 1, b: undefined }'],
  ['{ a: undefined }', '{ b: undefined }'],
  ['[1, 2]', '[2, 1]'],
  ['[1]', '[1, 2]'],
  ['new Array(1)', 'new Array(2)'],
  ['[]', '{}'],
  ['0', '-0'],
  ['null', '{}'],
  ['{}', 'null'],
  ['1', '"1"'],
  ['NaN', '1'],
  ['new Date(5)', 'new Date(6)'],
  ['/a/g', '/a/i'],
  ['new Map([["a", 1]])', 'new Map([["a", 2]])'],
  ['new Set([1])', 'new Set([1, 2])'],
  ['new Number(1)', 'new Number(2)'],
  ['new Boolean(true)', 'new Boolean(false)'],
  ['new Error("a")', 'new Error("b")'],
  ['new Error("a")', 'new TypeError("a")'],
  ['Promise.resolve(1)', 'Promise.resolve(1)'],
];

describe('deep equality', () => {
  it.each(equal)('%s equals %s', (a, b) => {
    for (const chain of ['to.deep.equal', 'to.eql', 'to.eqls']) {
      expect(check(`expect(${a}).${chain}(${b});`).status).toBe('pass');
    }
    for (const chain of ['to.not.deep.equal', 'to.not.eql']) {
      expect(check(`expect(${a}).${chain}(${b});`).error).toContain('to not deeply equal');
    }
  });

  it.each(different)('%s does not equal %s', (a, b) => {
    expect(check(`expect(${a}).to.deep.equal(${b});`).error).toContain('to deeply equal');
    expect(check(`expect(${a}).to.not.deep.equal(${b});`).status).toBe('pass');
  });

  it('shows both values, and cuts long ones', () => {
    expect(check('expect({ a: [1] }).to.deep.equal({ a: [2] });').error)
      .toContain('expected {"a":[1]} to deeply equal {"a":[2]}');
    expect(check('expect([undefined, NaN][1]).to.eql(undefined);').error).toContain('expected NaN to deeply equal undefined');
    const long = check('expect("x".repeat(400)).to.eql("y");').error!;
    expect(long).toContain(`${'x'.repeat(299)}... to deeply equal "y"`);
  });

  it('refuses a matcher that does not exist', () => {
    expect(check('expect(1).to.deep.equals(1);').status).toBe('fail');
    expect(check('expect(1).to.not.deep.nope(1);').status).toBe('fail');
  });
});

describe('deep inclusion', () => {
  it.each([
    ['[{ a: 1 }, { b: 2 }]', '{ b: 2 }'],
    ['{ a: { b: 1 }, c: 2 }', '{ a: { b: 1 } }'],
  ])('%s includes %s', (whole, part) => {
    expect(check(`expect(${whole}).to.deep.include(${part});`).status).toBe('pass');
    expect(check(`expect(${whole}).to.deep.contain(${part});`).status).toBe('pass');
    expect(check(`expect(${whole}).to.not.deep.include(${part});`).error).toContain('to not deeply include');
  });

  it.each([
    ['[{ a: 1 }]', '{ a: 2 }'],
    ['{ a: { b: 1 } }', '{ a: { b: 2 } }'],
    ['{ a: 1 }', '{ z: undefined }'],
  ])('%s does not include %s', (whole, part) => {
    expect(check(`expect(${whole}).to.deep.include(${part});`).error).toContain('to deeply include');
    expect(check(`expect(${whole}).to.not.deep.include(${part});`).status).toBe('pass');
  });

  it('needs a list or an object, and an object to look for in one', () => {
    expect(check('expect(5).to.deep.include(5);').error).toContain('to be an array or an object for deep.include');
    expect(check('expect({ a: 1 }).to.deep.include("a");').status).toBe('fail');
  });
});
