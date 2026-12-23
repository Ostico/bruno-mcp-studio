/**
 * `{{$guid}}` and Bruno's other generators, inside the sandbox, for `bru.interpolate`.
 *
 * As with the query language, the package's own source is compiled in the sandbox:
 * a function handed over from this side would let a script reach the host. The
 * bundle is large, about 10 ms to load, so only a job that mentions `interpolate`
 * carries it.
 */
import { readPackageSource } from './sandbox-query.js';

const GENERATORS_PACKAGE = '@usebruno/common';

/**
 * The bundle expects a few things a bare context lacks. It finds the global object
 * through `self`, since code from strings is off, and reads `crypto` and
 * `TextEncoder` while loading or for one image generator. Nothing here signs or
 * encrypts, so an empty `crypto` is enough.
 */
export function buildGeneratorsLib(source: string): string {
  return `
var __bruGenerators = (function (self, globalThis, TextEncoder) {
  var module = { exports: {} };
  var exports = module.exports;
${source}
  return module.exports.mockDataFunctions;
})(globalThis, { crypto: {} }, function () {
  this.encode = function (text) {
    return Array.from(unescape(encodeURIComponent(text)), function (c) { return c.charCodeAt(0); });
  };
});
`;
}

let cachedLib: string | undefined;

/**
 * The generators, when one of these sources can use them. Without the package a
 * generator stays as written and the rest of `bru.interpolate` still works.
 */
export function sandboxGeneratorsLib(
  sources: readonly (string | undefined)[],
  read: () => string = () => readPackageSource(GENERATORS_PACKAGE),
): string {
  if (!sources.some((source) => source?.includes('interpolate'))) return '';
  if (cachedLib === undefined) {
    try {
      cachedLib = buildGeneratorsLib(read());
    } catch {
      return '';
    }
  }
  return cachedLib;
}
