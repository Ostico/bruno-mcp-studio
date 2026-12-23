/**
 * `require()` inside the sandbox, for a short list of libraries.
 *
 * As with the query language, a library's own source is compiled in the sandbox:
 * an object handed over from this side would let a script reach the host. That
 * limits the list to packages published as one self-contained file which never
 * makes code from strings. Nothing else is reachable: no Node module, no file and
 * no other package.
 */
import { randomBytes } from 'node:crypto';
import vm from 'node:vm';
import { readPackageSource } from './sandbox-query.js';

/** The name a script asks for, and the file that holds the whole library. */
const LIBRARIES: Record<string, string> = {
  'crypto-js': 'crypto-js/crypto-js.js',
  tv4: 'tv4/tv4.js',
};

const cachedFactories = new Map<string, string>();

/** A library as a function to run on the first `require`, since loading costs time. */
function factory(name: string, read: (file: string) => string): string {
  const cached = cachedFactories.get(name);
  if (cached !== undefined) return cached;
  let built: string;
  try {
    built = `function (module, exports, globalThis, require) {\n${read(LIBRARIES[name]!)}\n}`;
    // A damaged file must fail its own `require`, not every script beside it.
    new vm.Script(`(${built})`);
  } catch (error) {
    const reason = String(error).split('\n')[0]!.replace(/^Error: /, '');
    return `function () { throw new Error(${JSON.stringify(reason)}); }`;
  }
  cachedFactories.set(name, built);
  return built;
}

/**
 * The source that defines `require`, when one of these scripts mentions it.
 *
 * `crypto-js` wants secure random numbers, for the salt of a passphrase, and a bare
 * context has none. It gets a generator made of its own HMAC, keyed with random
 * bytes drawn here for each job.
 */
export function sandboxRequireLib(
  sources: readonly (string | undefined)[],
  read: (file: string) => string = (file) => readPackageSource(file),
): string {
  if (!sources.some((source) => source && /\brequire\b/.test(source))) return '';
  return `
(function () {
  var factories = Object.create(null);
${Object.keys(LIBRARIES).map((name) => `  factories[${JSON.stringify(name)}] = ${factory(name, read)};`).join('\n')}
  var loaded = Object.create(null);
  var seed = ${JSON.stringify(randomBytes(32).toString('hex'))};
  var drawn = 0;
  var hmac;
  var host = { crypto: { getRandomValues: function (values) {
    for (var i = 0; i < values.length; i++) {
      values[i] = hmac('' + drawn++, seed).words[0];
    }
    return values;
  } } };
  require = function (name) {
    if (!(name in factories)) {
      throw new Error('Cannot find module "' + String(name) + '". A script can require: '
        + Object.keys(factories).join(', '));
    }
    if (!loaded[name]) {
      var module = { exports: {} };
      factories[name].call(module.exports, module, module.exports, host, undefined);
      loaded[name] = module;
      // Kept aside, so that a script which replaces the function does not weaken the numbers.
      if (name === 'crypto-js') hmac = module.exports.HmacSHA256;
    }
    return loaded[name].exports;
  };
})();
`;
}
