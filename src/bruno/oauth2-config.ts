/**
 * The oauth2 block of a request file, read and written.
 *
 * A `.bru` file holds the fields flat, under the names of `OAuth2Fields`. In a
 * `.yml` file Bruno calls the grant `flow`, and nests the client, the user and
 * what happens with the token. Everything here goes through the flat names.
 */
import { BrunoError, type AuthConfig, type BruOAuth2AdditionalParam, type BruOAuth2AdditionalParameters } from './types.js';
import { plainText } from './yaml-read.js';

export interface OAuth2Fields {
  grantType?: string;
  authorizationUrl?: string;
  accessTokenUrl?: string;
  refreshTokenUrl?: string;
  callbackUrl?: string;
  clientId?: string;
  clientSecret?: string;
  username?: string;
  password?: string;
  scope?: string;
  state?: string;
  pkce?: boolean;
  /** Where the client id and secret go in the token request. */
  credentialsPlacement?: string;
  /** The name Bruno stores the token under. */
  credentialsId?: string;
  tokenPlacement?: string;
  tokenHeaderPrefix?: string;
  tokenQueryKey?: string;
  tokenSource?: string;
  autoFetchToken?: boolean;
  autoRefreshToken?: boolean;
}

/** An extra parameter of the token request, and the part of the request it goes in. */
export interface TokenParameter {
  name: string;
  value: string;
  sendIn: 'header' | 'query' | 'body';
}

type FieldName = keyof OAuth2Fields;

/** What Bruno's own editor starts from. Without a token placement the app sends the token in the query. */
const DEFAULTS: OAuth2Fields = {
  credentialsPlacement: 'body',
  credentialsId: 'credentials',
  tokenPlacement: 'header',
  tokenHeaderPrefix: 'Bearer',
  tokenQueryKey: 'access_token',
  tokenSource: 'access_token',
  autoFetchToken: true,
  autoRefreshToken: false,
};

const TOKEN: FieldName[] = [
  'credentialsId', 'tokenPlacement', 'tokenHeaderPrefix', 'tokenQueryKey', 'tokenSource', 'autoFetchToken',
];
const CLIENT: FieldName[] = [
  'accessTokenUrl', 'refreshTokenUrl', 'clientId', 'clientSecret', 'scope', 'credentialsPlacement', 'autoRefreshToken',
];

interface Grant {
  fields: FieldName[];
  /** The fields the grant cannot do without. */
  required: FieldName[];
  /** The requests the grant makes, each with its list of extra parameters. */
  lists: (keyof BruOAuth2AdditionalParameters)[];
}

/** What Bruno writes for each grant. */
const GRANTS = new Map<unknown, Grant>([
  ['client_credentials', {
    fields: [...CLIENT, ...TOKEN], required: ['accessTokenUrl', 'clientId'], lists: ['token', 'refresh'],
  }],
  ['password', {
    fields: [...CLIENT, 'username', 'password', ...TOKEN],
    required: ['accessTokenUrl', 'username', 'password'],
    lists: ['token', 'refresh'],
  }],
  ['authorization_code', {
    fields: ['authorizationUrl', 'callbackUrl', ...CLIENT, 'state', 'pkce', ...TOKEN],
    required: ['authorizationUrl', 'accessTokenUrl', 'clientId'],
    lists: ['authorization', 'token', 'refresh'],
  }],
  ['implicit', {
    fields: ['authorizationUrl', 'callbackUrl', 'clientId', 'scope', 'state', ...TOKEN],
    required: ['authorizationUrl', 'clientId'],
    lists: ['authorization'],
  }],
]);

const ALL_FIELDS = [...new Set([...GRANTS.values()].flatMap(({ fields }) => fields))];

const CHOICES: Partial<Record<FieldName, string[]>> = {
  credentialsPlacement: ['body', 'basic_auth_header'],
  tokenPlacement: ['header', 'url'],
  tokenSource: ['access_token', 'id_token'],
};
const SWITCHES: FieldName[] = ['pkce', 'autoFetchToken', 'autoRefreshToken'];

/** The names Bruno has in a `.yml` file for the three lists of extra parameters, and for where one goes. */
const LISTS = {
  authorization: 'authorizationRequest', token: 'accessTokenRequest', refresh: 'refreshTokenRequest',
} as const;
type ListName = keyof typeof LISTS;
const LIST_NAMES = Object.keys(LISTS) as ListName[];
const PLACES = { headers: 'header', queryparams: 'query', body: 'body' } as const;

/** The name Bruno has for the password grant in a `.yml` file. The others are the same in both. */
const PASSWORD_FLOW = 'resource_owner_password_credentials';

/** The keys of a `.yml` block that `toYamlOAuth2` writes. Any other is carried through an edit. */
const YAML_KEYS = [
  'type', 'flow', 'authorizationUrl', 'accessTokenUrl', 'refreshTokenUrl', 'callbackUrl', 'credentials',
  'resourceOwner', 'scope', 'state', 'pkce', 'tokenConfig', 'settings',
];

/** What a part of a stored block holds besides the keys written here. */
function besides(stored: unknown, written: string[]): Record<string, unknown> {
  return Object.fromEntries(Object.entries(mapping(stored)).filter(([name]) => !written.includes(name)));
}

/** The entries that hold a value. Bruno leaves an empty text or mapping out of a `.yml` file too. */
function filled(entries: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(entries).filter(
    ([, value]) => value !== undefined && value !== '' && (typeof value !== 'object' || Object.keys(value ?? {}).length > 0),
  ));
}

/** A nested part of a block, empty when the file has something else in its place. */
function mapping(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : {};
}

/** Whether a switch of a stored block is on. */
function isOn(name: string, value: unknown): boolean {
  // Bruno fetches the token for any other value a hand-written file has here, `yes` or a placeholder too.
  return name === 'autoFetchToken' ? !['false', '0', ''].includes(plainText(String(value))) : String(value) === 'true';
}

/**
 * The single values of a block as texts. YAML reads an unquoted `12345` as a
 * number and `true` as a switch, and only three of the fields are switches.
 */
function withTexts(fields: Record<string, unknown>): OAuth2Fields {
  return Object.fromEntries(
    Object.entries(fields)
      .filter(([, value]) => ['string', 'number', 'boolean'].includes(typeof value))
      .map(([name, value]) => [name, SWITCHES.includes(name as FieldName) ? isOn(name, value) : String(value)]),
  );
}

/** The oauth2 fields of an auth block from either file format. */
export function readOAuth2(auth: Record<string, unknown>): OAuth2Fields {
  const credentials = mapping(auth.credentials);
  const resourceOwner = mapping(auth.resourceOwner);
  const tokenConfig = mapping(auth.tokenConfig);
  const settings = mapping(auth.settings);
  const placement = mapping(tokenConfig.placement);

  const nested = withTexts({
    grantType: auth.flow === PASSWORD_FLOW ? 'password' : auth.flow,
    authorizationUrl: auth.authorizationUrl,
    accessTokenUrl: auth.accessTokenUrl,
    refreshTokenUrl: auth.refreshTokenUrl,
    callbackUrl: auth.callbackUrl,
    clientId: credentials.clientId,
    clientSecret: credentials.clientSecret,
    credentialsPlacement: credentials.placement,
    username: resourceOwner.username,
    password: resourceOwner.password,
    scope: auth.scope,
    state: auth.state,
    pkce: typeof auth.pkce === 'object' && auth.pkce ? !mapping(auth.pkce).disabled : undefined,
    credentialsId: tokenConfig.id,
    tokenPlacement: 'header' in placement ? 'header' : 'query' in placement ? 'url' : undefined,
    tokenHeaderPrefix: 'header' in placement ? placement.header ?? '' : undefined,
    tokenQueryKey: 'query' in placement ? placement.query ?? '' : undefined,
    tokenSource: tokenConfig.source,
    // Bruno fetches no token when the key is there without a value.
    autoFetchToken: settings.autoFetchToken === null ? false : settings.autoFetchToken,
    autoRefreshToken: settings.autoRefreshToken,
  });
  // A `.bru` block is flat. A `.yml` one written by hand can have some of both, and Bruno reads the nested ones.
  return { ...withTexts(auth), ...nested };
}

/** The lists of extra parameters of an auth block from either file format, under the names of the `.bru` one. */
function readParameters(auth: Record<string, unknown>): BruOAuth2AdditionalParameters {
  const stored = mapping(auth.additionalParameters);
  const lists = Object.entries(LISTS).map(([name, inYaml]): [string, BruOAuth2AdditionalParam[]] => {
    const listed = stored[name] ?? stored[inYaml];
    return [name, (Array.isArray(listed) ? listed : []).map(mapping).filter((parameter) => parameter.name).map((parameter) => {
      const place = parameter.sendIn ?? parameter.placement;
      return {
        name: String(parameter.name),
        value: String(parameter.value ?? ''),
        // A `.yml` file has no way to switch a parameter off: Bruno sends every one it has.
        enabled: parameter.sendIn === undefined || parameter.enabled !== false,
        // Bruno puts a parameter without a known place in the headers.
        sendIn: place === 'body' ? 'body' : place === 'query' || place === 'queryparams' ? 'queryparams' : 'headers',
      };
    })];
  });
  return Object.fromEntries(lists.filter(([, listed]) => listed.length > 0));
}

/** The extra parameters of the token request that are switched on, from either file format. */
export function readTokenParameters(auth: Record<string, unknown>): TokenParameter[] {
  return (readParameters(auth).token ?? []).filter(({ enabled }) => enabled)
    .map(({ name, value, sendIn }) => ({ name, value, sendIn: PLACES[sendIn] }));
}

/**
 * An auth block from either file format, with the fields and the lists that
 * `mergeOAuth2` takes for its grant. Another one stays in the file, but a caller could not write it.
 */
export function viewOAuth2(auth: Record<string, unknown>): Record<string, unknown> {
  const stored = readOAuth2(auth);
  const known = GRANTS.get(stored.grantType)?.fields ?? ALL_FIELDS;
  const fields: Record<string, unknown> = Object.fromEntries(
    Object.entries(stored).filter(([name]) => name === 'grantType' || known.includes(name as FieldName)),
  );
  // The reader of a `.bru` file returns both names, the one that is not used without a value.
  delete fields[unusedTokenName(fields)];
  const lists = GRANTS.get(stored.grantType)?.lists ?? LIST_NAMES;
  const additionalParameters = Object.fromEntries(
    Object.entries(readParameters(auth)).filter(([name]) => lists.includes(name as ListName)),
  );
  return { ...fields, ...(Object.keys(additionalParameters).length > 0 && { additionalParameters }) };
}

function unusedTokenName(fields: Record<string, unknown>): 'tokenHeaderPrefix' | 'tokenQueryKey' {
  return fields.tokenPlacement === 'url' ? 'tokenHeaderPrefix' : 'tokenQueryKey';
}

/** What is wrong with one extra parameter a caller gives, or undefined when nothing is. */
function wrongParameter(parameter: unknown, places: string[]): string | undefined {
  const { name, value, sendIn, enabled = true, ...rest } = mapping(parameter);
  if (typeof name !== 'string' || name === '') return 'needs a name, a text that is not empty';
  if (typeof value !== 'string') return 'needs a value, a text';
  if (!places.includes(sendIn as string)) return `needs sendIn, one of: ${places.join(', ')}`;
  if (typeof enabled !== 'boolean') return 'takes true or false for enabled';
  const [unknown] = Object.keys(rest);
  return unknown === undefined ? undefined : `has no field \`${unknown}\`; it takes: name, value, sendIn, enabled`;
}

/** The lists of extra parameters a caller gives, in the shape `read_request` shows them. An empty list is kept. */
function givenParameters(given: unknown, what: string, taken: ListName[]): BruOAuth2AdditionalParameters {
  const refuse = (reason: string): never => {
    throw new BrunoError(`additionalParameters of ${what}: ${reason}`, 'VALIDATION_ERROR');
  };
  if (typeof given !== 'object' || given === null || Array.isArray(given)) {
    return refuse(`must hold lists, any of: ${taken.join(', ')}`);
  }
  for (const [list, listed] of Object.entries(given)) {
    if (!taken.includes(list as ListName)) refuse(`there is no list \`${list}\`; it takes: ${taken.join(', ')}`);
    if (!Array.isArray(listed)) return refuse(`${list} must be a list of { name, value, sendIn, enabled }`);
    // An authorization request is a page the browser opens, so it has no body.
    const places = Object.keys(PLACES).filter((place) => place !== 'body' || list !== 'authorization');
    for (const [index, parameter] of listed.entries()) {
      const wrong = wrongParameter(parameter, places);
      if (wrong) refuse(`${list}[${index}] ${wrong}`);
    }
  }
  const read = readParameters({ additionalParameters: given });
  return Object.fromEntries(Object.keys(given).map((list) => [list, read[list as ListName] ?? []]));
}

/** Refuses a value that its field cannot hold. */
function assertValues(config: AuthConfig, stored: OAuth2Fields): void {
  for (const [name, value] of Object.entries(config)) {
    if (name === 'additionalParameters') continue;
    // A caller can pass back what the file has, also when a caller could not choose it.
    if (value === stored[name as FieldName]) continue;
    if (SWITCHES.includes(name as FieldName)) {
      if (!['true', 'false'].includes(String(value))) {
        throw new BrunoError(`${name} must be true or false`, 'VALIDATION_ERROR');
      }
    } else if (typeof value !== 'string') {
      throw new BrunoError(`${name} must be a text`, 'VALIDATION_ERROR');
    }
    const choices = CHOICES[name as FieldName];
    if (choices && !choices.includes(value as string)) {
      throw new BrunoError(`${name} must be one of: ${choices.join(', ')}`, 'VALIDATION_ERROR');
    }
  }
}

/** The fields to write, with the extra parameters when the caller gave them. */
type WrittenOAuth2 = OAuth2Fields & { additionalParameters?: BruOAuth2AdditionalParameters };

/**
 * The fields to write: what the caller gave, over what the file has. With a new
 * grant, a field that neither of them has starts from what Bruno's editor starts
 * from. An empty prefix in the file is a choice, and stays.
 *
 * A field the grant does not have is refused. The `.bru` writer would leave it
 * out, and the caller would be told that it was stored.
 */
export function mergeOAuth2(config: AuthConfig, stored: OAuth2Fields = {}): WrittenOAuth2 {
  const grantType = config.grantType ?? stored.grantType;
  const grant = GRANTS.get(grantType);
  if (!grant) {
    throw new BrunoError(
      `oauth2 auth needs grantType, one of: ${[...GRANTS.keys()].join(', ')}; the grants without a browser take: `
        + `${GRANTS.get('password')!.fields.join(', ')}`,
      'VALIDATION_ERROR',
    );
  }
  const what = `oauth2 auth with grant ${grantType}`;
  const known = ['grantType', ...grant.fields, 'additionalParameters'];
  assertFields(what, config, known);
  assertValues(config, stored);

  const { tokenPlacement, additionalParameters } = config;
  const merged: Record<string, unknown> = {
    ...(grantType === stored.grantType ? {} : DEFAULTS),
    ...stored,
    // The name of the token in one place means nothing in the other.
    ...(tokenPlacement === undefined || tokenPlacement === stored.tokenPlacement
      ? {}
      : { tokenHeaderPrefix: DEFAULTS.tokenHeaderPrefix, tokenQueryKey: DEFAULTS.tokenQueryKey }),
    ...asStored(config, stored),
  };
  const unused = unusedTokenName(merged);
  if (config[unused] !== undefined) {
    throw new BrunoError(
      `${unused} is for tokenPlacement ${unused === 'tokenQueryKey' ? 'url' : 'header'}`, 'VALIDATION_ERROR',
    );
  }
  for (const name of SWITCHES) {
    if (config[name] !== undefined) merged[name] = String(config[name]) === 'true';
  }
  // Bruno stores a block that is not complete, which is no reason to refuse an edit that leaves the blank as it is.
  const blankInFile = (name: FieldName): boolean =>
    grantType === stored.grantType && !stored[name] && !config[name];
  if (grant.required.some((name) => !merged[name] && !blankInFile(name))) {
    throw new BrunoError(`${what} needs ${grant.required.join(', ')}; it takes: ${known.join(', ')}`, 'VALIDATION_ERROR');
  }
  return {
    ...Object.fromEntries(
      ['grantType', ...grant.fields].filter((name) => merged[name] !== undefined).map((name) => [name, merged[name]]),
    ),
    ...(additionalParameters !== undefined && { additionalParameters: givenParameters(additionalParameters, what, grant.lists) }),
  };
}

/**
 * What a caller gives, with each value that the file already has as the file has
 * it. A caller sees an unquoted number by its value, and passing that back must not
 * change how the file spells it.
 */
export function asStored(config: AuthConfig, stored: object = {}): Record<string, unknown> {
  const inFile = stored as Record<string, unknown>;
  // An empty field is not the text `null`, and a list is not the text of its entries.
  const isSame = (kept: unknown, value: unknown): boolean =>
    ['string', 'number', 'boolean'].includes(typeof kept) && plainText(String(kept)) === value;
  return Object.fromEntries(Object.entries(config).map(([name, value]) => [
    name, isSame(inFile[name], value) ? inFile[name] : value,
  ]));
}

/** Refuses a field the auth mode has no place for, which would be lost without a word. */
export function assertFields(what: string, config: AuthConfig, known: string[]): void {
  const unknown = Object.keys(config).find((name) => !known.includes(name));
  if (unknown !== undefined) {
    throw new BrunoError(`${what} has no field \`${unknown}\`; it takes: ${known.join(', ')}`, 'VALIDATION_ERROR');
  }
}

/** The stored lists, without those of requests that a new grant does not make. */
export function keptParameters<T extends object>(stored: T | undefined, before: unknown, after: unknown): T | undefined {
  if (!stored || before === after) return stored;
  const lost = LIST_NAMES.filter((name) => !GRANTS.get(after)!.lists.includes(name));
  return notEmpty(besides(stored, inEitherFormat(lost))) as T | undefined;
}

/** The names of some lists in a `.bru` block and in a `.yml` one. */
function inEitherFormat(lists: ListName[]): string[] {
  return lists.flatMap((name) => [name, LISTS[name]]);
}

/** The mapping without its empty lists, or undefined when nothing is left of it. */
function notEmpty(parameters: Record<string, unknown>): Record<string, unknown> | undefined {
  const left = Object.entries(parameters).filter(([, listed]) => !Array.isArray(listed) || listed.length > 0);
  return left.length > 0 ? Object.fromEntries(left) : undefined;
}

/**
 * The lists to write: each one the caller gave in the place of the stored one,
 * and the others as they are. An empty mapping removes them all.
 */
export function mergeParameters<T extends object>(
  stored: T | undefined,
  given: BruOAuth2AdditionalParameters | undefined,
  asWritten: (lists: BruOAuth2AdditionalParameters) => object = (lists) => lists,
): T | undefined {
  if (!given) return stored;
  const named = Object.keys(given) as ListName[];
  if (named.length === 0) return undefined;
  return notEmpty({ ...besides(stored, inEitherFormat(named)), ...asWritten(given) }) as T | undefined;
}

/** The extra parameters as a `.yml` file has them. Bruno would send one that is switched off, so none can be. */
function toYamlParameters(parameters: BruOAuth2AdditionalParameters): Record<string, unknown> {
  const off = Object.values(parameters).flat().find(({ enabled }) => !enabled);
  if (off) {
    throw new BrunoError(
      `the additional parameter ${off.name} has enabled: false, which a .yml file cannot hold; leave the parameter out`,
      'VALIDATION_ERROR',
    );
  }
  return Object.fromEntries(Object.entries(parameters).map(([name, listed]) => [
    LISTS[name as keyof typeof LISTS],
    (listed as BruOAuth2AdditionalParam[]).map((parameter) => ({
      name: parameter.name,
      value: parameter.value,
      placement: PLACES[parameter.sendIn],
    })),
  ]));
}

/** The block Bruno writes to a `.yml` file, keeping what an older one had besides. */
export function toYamlOAuth2(fields: WrittenOAuth2, stored: Record<string, unknown> = {}): Record<string, unknown> {
  const others = besides(stored, [
    ...YAML_KEYS, 'grantType', ...ALL_FIELDS,
  ]);
  const parameters = mergeParameters(
    keptParameters(stored.additionalParameters as object | undefined, readOAuth2(stored).grantType, fields.grantType),
    fields.additionalParameters,
    toYamlParameters,
  );
  if (parameters) others.additionalParameters = parameters;
  else delete others.additionalParameters;
  const pkce = besides(stored.pkce, ['disabled']);
  const token = fields.tokenPlacement === 'url' ? { query: fields.tokenQueryKey } : { header: fields.tokenHeaderPrefix };
  // An empty prefix is a token without one, so it stays in the file.
  const placement = {
    ...(Object.values(token)[0] === undefined ? {} : token),
    ...besides(mapping(stored.tokenConfig).placement, ['header', 'query']),
  };

  return {
    ...filled({
      type: 'oauth2',
      flow: fields.grantType === 'password' ? PASSWORD_FLOW : fields.grantType,
      authorizationUrl: fields.authorizationUrl,
      accessTokenUrl: fields.accessTokenUrl,
      refreshTokenUrl: fields.refreshTokenUrl,
      callbackUrl: fields.callbackUrl,
      credentials: filled({
        clientId: fields.clientId, clientSecret: fields.clientSecret, placement: fields.credentialsPlacement,
        ...besides(stored.credentials, ['clientId', 'clientSecret', 'placement']),
      }),
      resourceOwner: filled({
        username: fields.username, password: fields.password, ...besides(stored.resourceOwner, ['username', 'password']),
      }),
      scope: fields.scope,
      state: fields.state,
    }),
    ...others,
    // An empty mapping is how Bruno writes PKCE that is on.
    ...(fields.pkce !== undefined && { pkce: fields.pkce ? pkce : { ...pkce, disabled: true } }),
    ...filled({
      tokenConfig: filled({
        id: fields.credentialsId, placement, source: fields.tokenSource,
        ...besides(stored.tokenConfig, ['id', 'placement', 'source']),
      }),
      settings: filled({
        autoFetchToken: fields.autoFetchToken,
        // A grant without this field may still have it in the file.
        autoRefreshToken: fields.autoRefreshToken ?? mapping(stored.settings).autoRefreshToken,
        ...besides(stored.settings, ['autoFetchToken', 'autoRefreshToken']),
      }),
    }),
  };
}
