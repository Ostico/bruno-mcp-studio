/**
 * `require()` in a script: the libraries it offers, checked against Node's own
 * crypto, and what it refuses.
 */
import vm from 'node:vm';
import { createDecipheriv, createHash, createHmac } from 'node:crypto';
import { sandboxRequireLib } from '../../../src/bruno/sandbox-require';
import { TestRunner } from '../../../src/bruno/test-runner';
import { runTestJob } from '../../../src/bruno/sandbox-worker';

const request = { url: 'https://api.test/', method: 'POST', headers: {}, body: '{"a":"è"}' };
const response = { status: 200, statusText: 'OK', headers: {}, body: { id: 'x' }, responseTime: 1 };

const pre = (script: string) => TestRunner.runPreRequestScript(script, request, {});
async function ask(expression: string): Promise<unknown> {
  const outcome = await pre(`const CryptoJS = require("crypto-js"); bru.setVar("out", ${expression});`);
  expect(outcome.error).toBeUndefined();
  return outcome.variables.out;
}

describe('crypto-js', () => {
  it('signs a request body as Node does', async () => {
    const expected = createHmac('sha256', 'key').update(request.body).digest();
    expect(await ask('CryptoJS.HmacSHA256(req.getBody(), "key").toString()')).toBe(expected.toString('hex'));
    expect(await ask('CryptoJS.enc.Base64.stringify(CryptoJS.HmacSHA256(req.getBody(), "key"))')).toBe(expected.toString('base64'));
  });

  it.each(['MD5', 'SHA1', 'SHA512'])('hashes with %s', async (name) => {
    expect(await ask(`CryptoJS.${name}("text").toString()`)).toBe(createHash(name.toLowerCase()).update('text').digest('hex'));
  });

  it('draws different random values in one script and in the next', async () => {
    const draw = 'JSON.stringify([1, 2, 3].map(function () { return CryptoJS.lib.WordArray.random(16).toString(); }))';
    const drawn = [...JSON.parse(await ask(draw) as string), ...JSON.parse(await ask(draw) as string)];
    expect(new Set(drawn).size).toBe(6);
    for (const value of drawn) expect(value).toMatch(/^[0-9a-f]{32}$/);
  });

  it('makes them from an HMAC keyed with 32 random bytes, new for each job', () => {
    const seeds = [1, 2].map(() => {
      const lib = sandboxRequireLib(['require']);
      const seed = /var seed = "([0-9a-f]{64})";/.exec(lib)![1]!;
      const drawn = vm.runInNewContext(`${lib}; require("crypto-js").lib.WordArray.random(8).toString()`);
      const word = (n: string) => createHmac('sha256', seed).update(n).digest('hex').slice(0, 8);
      expect(drawn).toBe(word('0') + word('1'));
      return seed;
    });
    expect(seeds[0]).not.toBe(seeds[1]);
  });

  it('keeps them random when a script replaces what they are made with', async () => {
    const drawn = await ask(`(String = function () { return "k"; }, CryptoJS.HmacSHA256 = function () { return { words: [0] }; },
      CryptoJS.lib.WordArray.random(8).toString())`) as string;
    expect(drawn.slice(0, 8)).not.toBe(drawn.slice(8));
  });

  it('encrypts with a passphrase so that another program can decrypt it', async () => {
    const data = Buffer.from(await ask('CryptoJS.AES.encrypt("secret", "pass").toString()') as string, 'base64');
    expect(data.subarray(0, 8).toString()).toBe('Salted__');
    // OpenSSL's key derivation, which the format stands for.
    let key = Buffer.alloc(0);
    let block = Buffer.alloc(0);
    while (key.length < 48) {
      block = createHash('md5').update(Buffer.concat([block, Buffer.from('pass'), data.subarray(8, 16)])).digest();
      key = Buffer.concat([key, block]);
    }
    const cipher = createDecipheriv('aes-256-cbc', key.subarray(0, 32), key.subarray(32));
    expect(Buffer.concat([cipher.update(data.subarray(16)), cipher.final()]).toString()).toBe('secret');
  });
});

describe('tv4', () => {
  it('checks a response against a JSON Schema and names what is wrong', () => {
    const { results } = runTestJob(`const tv4 = require("tv4");
      const schema = { type: "object", properties: { id: { type: "number" } } };
      test("bad", function () { expect(tv4.validate(res.getBody(), schema), tv4.error && tv4.error.message).to.be.true; });
      test("why", function () { expect(tv4.validateResult(res.getBody(), schema).error.dataPath).to.equal("/id"); });
      test("good", function () { expect(tv4.validate({ id: 1 }, schema)).to.be.true; });`, response, 5000);
    expect(results.map((r) => r.status)).toEqual(['fail', 'pass', 'pass']);
  });
});

describe('require', () => {
  it('gives the same object each time', async () => {
    expect(await ask('require("crypto-js") === CryptoJS && require("tv4") === require("tv4")')).toBe(true);
  });

  it.each(['fs', 'child_process', 'crypto', 'axios', './helper.js', '../../etc/passwd', '__proto__', 'constructor', ''])(
    'refuses %p and says what there is', async (name) => {
      const outcome = await pre(`require(${JSON.stringify(name)});`);
      expect(outcome.error).toContain(`Cannot find module "${name}". A script can require: crypto-js, tv4`);
    });

  const digest = 'require("crypto-js").MD5("a").toString()';

  it('works in a declared assertion', () => {
    const { results } = runTestJob('', response, 5000, undefined, [{ name: `${digest}.length`, value: 'eq 32' }]);
    expect(results).toEqual([expect.objectContaining({ status: 'pass' })]);
  });

  it('works in a post-response variable', () => {
    const { variables } = runTestJob('', response, 5000, undefined, undefined, [{ name: 'digest', value: digest }]);
    expect(variables.digest).toBe(createHash('md5').update('a').digest('hex'));
  });

  it('lets a script use the name for itself', async () => {
    const outcome = await pre('const require = 5; bru.setVar("out", require);');
    expect(outcome.variables.out).toBe(5);
  });

  it('gives a script no way to the host', async () => {
    for (const target of ['require', 'require("crypto-js").SHA1', 'require("crypto-js").lib.WordArray.random', 'require("tv4").validate']) {
      const outcome = await pre(`${target}.constructor("return process")();`);
      expect(outcome.error).toMatch(/Code generation from strings disallowed/);
    }
  });

  it('is left out of a script that does not mention it', async () => {
    const read = jest.fn();
    expect(sandboxRequireLib(['bru.setVar("a", "is required");', undefined], read)).toBe('');
    expect(read).not.toHaveBeenCalled();
  });

  it('names the reason when a library cannot be read, and only when it is asked for', async () => {
    await jest.isolateModulesAsync(async () => {
      const fresh = await import('../../../src/bruno/sandbox-require');
      const lib = fresh.sandboxRequireLib(['require'], () => { throw new Error('not installed\nRequire stack:\n- /home/me'); });
      const context = vm.createContext({});
      vm.runInContext(lib, context);
      expect(() => vm.runInContext('require("tv4")', context)).toThrow(/^not installed$/);
      vm.runInContext(fresh.sandboxRequireLib(['require'], () => 'var a = ;'), context);
      expect(() => vm.runInContext('require("tv4")', context)).toThrow(/^SyntaxError: Unexpected token/);
      const read = jest.fn(() => 'module.exports = 7;');
      vm.runInContext(fresh.sandboxRequireLib(['require'], read), context);
      expect(vm.runInContext('require("tv4")', context)).toBe(7);
      fresh.sandboxRequireLib(['require'], read);
      expect(read).toHaveBeenCalledTimes(2);
    });
  });
});
