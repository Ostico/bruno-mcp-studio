/**
 * The `bru` object: its source, what seeds it, and what is read back from it.
 *
 * SANDBOX_BRU_LIB is a template literal, so no backtick can appear inside it, in
 * a comment either, and a dollar brace must stay escaped.
 */
import vm from 'node:vm';
import type { ScriptEffects, ScriptFlow, ScriptScope } from './types.js';
import { readOrReportLost } from './sandbox-json.js';

/**
 * JS source that defines the `bru` variable store INSIDE the sandbox realm.
 *
 * Security-critical. bru.setVar/getVar must NOT be host-realm closures. A
 * function created in the host realm carries host intrinsics on its prototype
 * chain, so from inside the sandbox `bru.setVar.constructor` is the host
 * Function constructor — and codeGeneration.strings:false only governs the
 * context realm, not the host one. That left a full escape:
 *
 *   bru.setVar.constructor("return globalThis")().process.env
 *
 * would hand sandboxed script the host global and read the server's
 * environment. Defining bru in-context makes its .constructor the context's
 * own Function, which strings:false does block.
 *
 * The store itself stays inside a closure so script cannot name it, and it is
 * read back as a JSON string rather than as an object: see extractBruVars for
 * why handing the host a script-controlled object is its own vulnerability.
 */
export const SANDBOX_BRU_LIB = `
(function() {
  // Two stores, deliberately separate:
  //   store   - everything the script can READ via getVar: the external
  //             env/collection variables seeded by __bruSeed PLUS the script's
  //             own writes.
  //   written - only what the script itself set via setVar.
  // __bruDump returns 'written', never the seeds, so an external variable a
  // script merely read is not echoed back as if the script had produced it.
  // That keeps a seeded secret out of the propagated result set, and stops a
  // read-only script from silently re-emitting the whole environment.
  var store = Object.create(null);
  var written = Object.create(null);
  //   envStore - the environment layer alone, read by getEnvVar/hasEnvVar.
  // Its values are also in 'store', because this server's getVar deliberately
  // resolves the environment too. It is kept apart so a runtime variable that
  // shadows an environment variable of the same name cannot change what
  // getEnvVar answers, which is how Bruno's two stores behave.
  var envStore = Object.create(null);
  var api = Object.create(null);
  //   runtime  - what scripts have set: in earlier requests, seeded by
  //              __bruSeedScope, and in this one.
  //   hidden   - the authored value a runtime one of the same name covers, so
  //              that deleting the runtime one brings it back.
  //   scope    - the other layers and the names of things, one object each.
  //   effects  - what the script did besides runtime variables: the environment
  //              and collection variables it wrote, null for a removed one, and
  //              where it sent the run. Read back by the host in one piece.
  var runtime = Object.create(null);
  var hidden = Object.create(null);
  var scope = {};
  var effects = { environment: Object.create(null), collection: Object.create(null), flow: {} };
  function own(object, name) { return Object.prototype.hasOwnProperty.call(object, name); }
  function layer(name) { return scope[name] || {}; }
  function read(from, name) { return own(layer(from), name) ? layer(from)[name] : undefined; }
  api.setVar = function(name, value) {
    if (!own(runtime, name) && own(store, name)) { hidden[name] = store[name]; }
    store[name] = value;
    runtime[name] = value;
    // JSON drops undefined, and then a variable set from a field the response
    // does not have would keep the value an earlier request gave it.
    written[name] = value === undefined ? null : value;
  };
  api.hasVar = function(name) { return own(runtime, name); };
  // Written as null, which is how the run's store spells a removal.
  api.deleteVar = function(name) {
    if (!own(runtime, name)) { return; }
    delete runtime[name];
    delete store[name];
    if (own(hidden, name)) { store[name] = hidden[name]; }
    written[name] = null;
  };
  api.deleteAllVars = function() { Object.keys(runtime).forEach(api.deleteVar); };
  api.getAllVars = function() { return Object.assign({}, runtime); };
  api.getVar = function(name) { return store[name]; };
  api.getEnvVar = function(name) { return envStore[name]; };
  // Distinguishes an environment variable set to an empty string from one that
  // was never set, which getEnvVar alone cannot: both read back as falsy.
  api.hasEnvVar = function(name) { return own(envStore, name); };
  api.getAllEnvVars = function() { return Object.assign({}, envStore); };
  // One layer each, whatever overrides it for this request.
  api.getCollectionVar = function(name) { return read('collection', name); };
  api.hasCollectionVar = function(name) { return own(layer('collection'), name); };
  api.getAllCollectionVars = function() { return Object.assign({}, layer('collection')); };
  api.getFolderVar = function(name) { return read('folder', name); };
  api.getRequestVar = function(name) { return read('request', name); };
  // The collection's own .env file, not the environment of this process.
  api.getProcessEnv = function(name) { return read('processEnv', name); };
  api.getEnvName = function() { return scope.environmentName; };
  api.getCollectionName = function() { return scope.collectionName; };
  api.cwd = function() { return scope.collectionPath; };
  // Bruno's name for a sandbox with no access to files or to Node.
  api.isSafeMode = function() { return true; };
  // What a name stands for once an authored layer changed. The data row, the
  // request and the folder go over both layers a script can write, and a runtime
  // variable goes over everything, so either can leave the answer as it was.
  function refresh(name) {
    if (own(layer('request'), name) || own(layer('folder'), name)) { return; }
    if (own((scope.iteration || {}).data || {}, name)) { return; }
    var target = own(runtime, name) ? hidden : store;
    if (own(envStore, name)) { target[name] = envStore[name]; }
    else if (own(layer('collection'), name)) { target[name] = layer('collection')[name]; }
    else { delete target[name]; }
  }
  // Both write the run, never a file: the value holds for the rest of the group.
  function writer(kind, values, emptyName) {
    return {
      set: function(name, value) {
        if (!name) { throw new Error(emptyName); }
        if (!/^[\\w-.]*$/.test(name)) {
          throw new Error('Variable name: "' + name + '" contains invalid characters!'
            + ' Names must only contain alpha-numeric characters, "-", "_", "."');
        }
        // Throws here, where the script can see it, for a value JSON cannot hold.
        // One found only when the effects are read back would lose all of them.
        var kept = JSON.stringify(value) === undefined ? null : value;
        values()[name] = value;
        effects[kind][name] = kept;
        refresh(name);
      },
      remove: function(name) {
        if (!own(values(), name)) { return; }
        delete values()[name];
        effects[kind][name] = null;
        refresh(name);
      }
    };
  }
  var environment = writer('environment', function() { return envStore; },
    'Creating a env variable without specifying a name is not allowed.');
  var collection = writer('collection', function() { return scope.collection || (scope.collection = {}); },
    'Creating a variable without specifying a name is not allowed.');
  api.setEnvVar = environment.set;
  api.deleteEnvVar = environment.remove;
  api.deleteAllEnvVars = function() { Object.keys(envStore).forEach(environment.remove); };
  api.setCollectionVar = collection.set;
  api.deleteCollectionVar = collection.remove;
  api.deleteAllCollectionVars = function() { Object.keys(layer('collection')).forEach(collection.remove); };
  // Where the run goes next. Recorded here and acted on by the group's loop.
  api.setNextRequest = function(name) {
    effects.flow.nextRequest = name === null || name === undefined ? name : String(name);
  };
  api.runner = {
    setNextRequest: api.setNextRequest,
    skipRequest: function() { effects.flow.skip = true; },
    stopExecution: function() { effects.flow.stop = true; },
    iterationIndex: 0,
    totalIterations: 1,
    iterationData: {
      get: function(name) {
        var row = scope.iteration ? scope.iteration.data : {};
        if (!name) { return Object.assign({}, row); }
        return own(row, name) ? row[name] : undefined;
      },
      has: function(name) { return own(scope.iteration ? scope.iteration.data : {}, name); },
      stringify: function() { return JSON.stringify(this.get()); }
    }
  };
  // The text a value takes inside a string: an object or a list is its JSON.
  function asText(value) {
    return value !== null && typeof value === 'object' ? JSON.stringify(value) : String(value);
  }
  function lookup(path) {
    if (own(store, path)) { return store[path]; }
    // A path into a value: user.name, tags[0], user["first name"].
    var keys = path.replace(/\\[(?:(\\d+)|"([^"]*)"|'([^']*)')\\]/g, function(all, index, dq, sq) {
      return '.' + (index !== undefined ? index : dq !== undefined ? dq : sq);
    }).split('.');
    var root = keys.shift();
    var row = (scope.iteration || {}).data || {};
    var fromRow = !own(runtime, root) && own(row, root);
    var value = own(runtime, root) ? runtime[root]
      : fromRow ? row[root]
      : own(layer('request'), root) || own(layer('folder'), root) ? undefined
      : own(envStore, root) ? envStore[root] : read('collection', root);
    var found = walk(value, keys);
    if (!fromRow || found === undefined) { return found; }
    // A data row is authored, so its nested values hold placeholders of their own.
    var text = asText(found);
    if (text.indexOf('{{$') !== -1) {
      // The generators have run in the text of the whole value, and the request
      // was sent with what they gave.
      try { return asText(walk(JSON.parse(store[root]), keys)); } catch (e) { return text; }
    }
    return text.replace(/\\{\\{([^}]+)\\}\\}/g, function(all, name) {
      return own(store, name) ? asText(store[name]) : all;
    });
  }
  function walk(value, keys) {
    if (value === null || typeof value !== 'object') { return undefined; }
    for (var i = 0; i < keys.length; i++) {
      if (value === null || value === undefined || !own(Object(value), keys[i])) { return undefined; }
      value = value[keys[i]];
    }
    return value;
  }
  // One pass, as the request itself is filled: a generator in the script's own
  // text runs, and a value goes in as it is, whatever braces it holds.
  api.interpolate = function(input) {
    if (!input) { return input; }
    var isObject = typeof input === 'object';
    if (!isObject && typeof input !== 'string') { return input; }
    // Inside JSON a value is escaped, so that a quote in it stays text.
    var insert = function(value) {
      return isObject ? JSON.stringify(asText(value)).slice(1, -1) : asText(value);
    };
    var text = (isObject ? JSON.stringify(input) : input)
      .replace(/\\{\\{\\$(\\w+)\\}\\}/g, function(all, name) {
        return typeof __bruGenerators === 'object' && own(__bruGenerators, name)
          ? insert(__bruGenerators[name]()) : all;
      })
      .replace(/\\{\\{([^}]+)\\}\\}/g, function(all, path) {
        // Inside JSON the quotes of a path like user["a b"] arrive escaped.
        var value = lookup(isObject ? path.replace(/\\\\"/g, '"') : path);
        return value === undefined ? all : insert(value);
      });
    return isObject ? JSON.parse(text) : text;
  };
  // Seed external variables the script may read. Populates 'store' only. Values
  // arrive as a JSON string embedded in the per-job prelude source (see
  // buildSeedVarsScript) and are parsed in-context, so no host object crosses
  // the realm boundary. __proto__ is skipped so a hostile key cannot reshape
  // the store's prototype. Malformed input is ignored rather than throwing,
  // matching how the rest of the prelude degrades.
  __bruSeed = function(json) {
    var parsed;
    try { parsed = JSON.parse(json); } catch (e) { return; }
    if (parsed === null || typeof parsed !== 'object') { return; }
    var keys = Object.keys(parsed);
    for (var i = 0; i < keys.length; i++) {
      if (keys[i] !== '__proto__') { store[keys[i]] = parsed[keys[i]]; }
    }
  };
  // The same, for the environment layer. Populates 'envStore' only: the merged
  // seed above already put these values within getVar's reach, and seeding them
  // twice would say nothing new.
  __bruSeedEnv = function(json) {
    var parsed;
    try { parsed = JSON.parse(json); } catch (e) { return; }
    if (parsed === null || typeof parsed !== 'object') { return; }
    var keys = Object.keys(parsed);
    for (var i = 0; i < keys.length; i++) {
      if (keys[i] !== '__proto__') { envStore[keys[i]] = parsed[keys[i]]; }
    }
  };
  // The rest of what a script can ask about where it runs. Seeded after the
  // merged variables, which already hold the runtime ones.
  __bruSeedScope = function(json) {
    scope = JSON.parse(json);
    Object.assign(runtime, scope.runtime);
    Object.assign(hidden, scope.hidden);
    if (scope.iteration) {
      api.runner.iterationIndex = scope.iteration.index;
      api.runner.totalIterations = scope.iteration.total;
    }
  };
  // Plain assignment, deliberately not "var". A top-level var creates a
  // non-configurable global binding, which makes a user-level "let bru" a
  // redeclaration SyntaxError; assignment creates a configurable property that
  // user code can shadow, matching how bru behaved as a sandbox property.
  bru = api;
  __bruDump = function() { return JSON.stringify(written); };
  __bruEffects = function() { return JSON.stringify(effects); };
})();
`;

/**
 * Per-job JS source that seeds the sandbox variable store with external
 * (env/collection) variables so a script's bru.getVar can read them.
 * Emitted AFTER SANDBOX_BRU_LIB so __bruSeed is defined, and BEFORE the
 * user script so reads see the values.
 *
 * The variables cross as a JSON string literal, double-encoded: the inner
 * JSON.stringify produces the payload, the outer one turns it into a safely
 * escaped JS string literal. Even a value containing `");evil(` therefore stays
 * inside the string argument rather than becoming source. (Belt and braces: the
 * only realm it could reach is the already-locked sandbox.) Returns '' when
 * there is nothing to seed so the prelude is byte-identical to before for
 * scripts that need no variables.
 *
 * Built by the caller inside its try: JSON.stringify can throw on a BigInt or
 * circular value, which must surface as a failed script, not a rejected call.
 */
export function buildSeedVarsScript(variables?: Record<string, unknown>): string {
  return buildSeedCall('__bruSeed', variables);
}

/**
 * The same for the environment layer, which `bru.getEnvVar` reads.
 *
 * A separate call rather than a second argument to the one above, so a job that
 * seeds no environment emits no environment seed at all and the prelude stays
 * byte-identical to what it was.
 */
export function buildSeedEnvVarsScript(envVariables?: Record<string, unknown>): string {
  return buildSeedCall('__bruSeedEnv', envVariables);
}

export function buildSeedScopeScript(scope?: ScriptScope): string {
  return buildSeedCall('__bruSeedScope', scope);
}

function buildSeedCall(fn: string, variables?: object): string {
  if (!variables) {
    return '';
  }
  const keys = Object.keys(variables);
  if (keys.length === 0) {
    return '';
  }
  return `${fn}(${JSON.stringify(JSON.stringify(variables))});`;
}

/**
 * Read the sandbox variable store.
 *
 * Security-critical, and the reason this does not simply read the object out
 * and spread it: any property access the host performs on a script-controlled
 * object runs script-supplied code — getters and Proxy traps — on the HOST
 * stack, after runInContext has returned and the V8 interrupt that implements
 * the timeout is no longer armed. A one-line spinning getter would hang the
 * process forever, with no timeout able to stop it.
 *
 * So the serialisation happens in-context, under the timeout, where a hostile
 * getter is interruptible; only a JSON string crosses back. JSON.parse then
 * yields plain data with no accessors, so nothing the caller does with the
 * result can execute sandbox code either.
 *
 * Safe on every exit path: a syntax error means the prelude never ran (returns
 * {}), while a runtime error or timeout leaves the store populated with
 * whatever was set before the throw, which the "preserve variables set before
 * an error" contract requires. A script that breaks __bruDump loses its own
 * variables, and `lost` gets an entry that says so.
 */
export function extractBruVars(
  context: vm.Context,
  timeout: number,
  lost: string[],
): Record<string, unknown> {
  return plainEntries(readOrReportLost(context, '__bruDump()', timeout, 'the variables', lost));
}

/** The entries of an object, skipping `__proto__` so that merging them stays harmless. */
function plainEntries(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return {};
  }
  return Object.fromEntries(Object.entries(value).filter(([key]) => key !== '__proto__'));
}

/**
 * What the script did besides setting runtime variables and changing the request.
 *
 * Each part is checked rather than trusted, because a script can replace
 * `__bruEffects`, and a part with nothing in it is left out.
 */
export function extractBruEffects(
  context: vm.Context,
  timeout: number,
  lost: string[],
): ScriptEffects {
  const raw = plainEntries(readOrReportLost(
    context, '__bruEffects()', timeout, 'the environment and flow changes', lost,
  ));
  const environment = plainEntries(raw.environment);
  const collection = plainEntries(raw.collection);
  const { nextRequest, stop, skip } = plainEntries(raw.flow);
  const flow: ScriptFlow = {
    ...(nextRequest === undefined ? {} : { nextRequest: nextRequest === null ? null : String(nextRequest) }),
    ...(stop === true ? { stop: true } : {}),
    ...(skip === true ? { skip: true } : {}),
  };
  return {
    ...(Object.keys(environment).length > 0 ? { environment } : {}),
    ...(Object.keys(collection).length > 0 ? { collection } : {}),
    ...(Object.keys(flow).length > 0 ? { flow } : {}),
  };
}
