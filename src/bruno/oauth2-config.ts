/**
 * The oauth2 block of a request file, read and written.
 *
 * A `.bru` file holds the fields flat, under the names of `OAuth2Fields`. In a
 * `.yml` file Bruno calls the grant `flow`, and nests the client, the user and
 * what happens with the token. Everything here goes through the flat names.
 */
import { BrunoError, type AuthConfig, type BruOAuth2AdditionalParam, type BruOAuth2AdditionalParameters } from './types.js';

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

/**
 * The single values of a block as texts. YAML reads an unquoted `12345` as a
 * number and `true` as a switch, and only three of the fields are switches.
 */
function withTexts(fields: Record<string, unknown>): OAuth2Fields {
  return Object.fromEntries(
    Object.entries(fields)
      .filter(([, value]) => ['string', 'number', 'boolean'].includes(typeof value))
      .map(([name, value]) => [name, SWITCHES.includes(name as FieldName) ? value : String(value)]),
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
    pkce: auth.pkce ? !(auth.pkce as { disabled?: boolean }).disabled : undefined,
    credentialsId: tokenConfig.id,
    tokenPlacement: 'header' in placement ? 'header' : 'query' in placement ? 'url' : undefined,
    tokenHeaderPrefix: 'header' in placement ? placement.header ?? '' : undefined,
    tokenQueryKey: placement.query,
    tokenSource: tokenConfig.source,
    autoFetchToken: settings.autoFetchToken,
    autoRefreshToken: settings.autoRefreshToken,
  });
  // A `.bru` block is flat. A `.yml` one written by hand, without `flow`, can have some of both.
  return typeof auth.flow === 'string' ? nested : { ...withTexts(auth), ...nested };
}

/** The lists of extra parameters of an auth block from either file format, under the names of the `.bru` one. */
function readParameters(auth: Record<string, unknown>): BruOAuth2AdditionalParameters {
  const stored = mapping(auth.additionalParameters);
  const lists = Object.entries(LISTS).map(([name, inYaml]): [string, BruOAuth2AdditionalParam[]] => {
    const listed = stored[name] ?? stored[inYaml];
    return [name, (Array.isArray(listed) ? listed : []).map(mapping).filter((parameter) => parameter.name).map((parameter) => {
      const place = String(parameter.sendIn ?? parameter.placement);
      return {
        name: String(parameter.name),
        value: String(parameter.value ?? ''),
        enabled: parameter.enabled !== false && !parameter.disabled,
        sendIn: place.startsWith('header') ? 'headers' : place.startsWith('query') ? 'queryparams' : 'body',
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

/** An auth block from either file format, under the names that `mergeOAuth2` takes. */
export function viewOAuth2(auth: Record<string, unknown>): Record<string, unknown> {
  const { type: _type, ...fields } = readOAuth2(auth) as Record<string, unknown>;
  // The reader of a `.bru` file returns both names, the one that is not used without a value.
  delete fields[unusedTokenName(fields)];
  const additionalParameters = readParameters(auth);
  return { ...fields, ...(Object.keys(additionalParameters).length > 0 && { additionalParameters }) };
}

function unusedTokenName(fields: Record<string, unknown>): 'tokenHeaderPrefix' | 'tokenQueryKey' {
  return fields.tokenPlacement === 'url' ? 'tokenHeaderPrefix' : 'tokenQueryKey';
}

/** The extra parameters a caller gives, in the shape `read_request` shows them. */
function givenParameters(given: unknown, grantType: unknown, taken: string[]): BruOAuth2AdditionalParameters {
  const wrong = typeof given !== 'object' || Array.isArray(given) || Object.entries(mapping(given)).some(([list, listed]) =>
    !taken.includes(list) || !Array.isArray(listed) || listed.map(mapping).some(({ name, value, sendIn, enabled = true, ...rest }) =>
      typeof enabled !== 'boolean' || Object.keys(rest).length > 0 || typeof name !== 'string' || name === '' || typeof value !== 'string'
        || typeof sendIn !== 'string' || !Object.hasOwn(PLACES, sendIn) || (list === 'authorization' && sendIn === 'body')));
  if (wrong) {
    throw new BrunoError(
      `additionalParameters of grant ${grantType} takes the lists ${taken.join(', ')}, each of { name, value, sendIn, enabled }, `
        + `with sendIn one of: ${Object.keys(PLACES).join(', ')}; a name is not empty, and an authorization request has no body`,
      'VALIDATION_ERROR',
    );
  }
  return readParameters({ additionalParameters: given });
}

/** Refuses a value that its field cannot hold. */
function assertValues(config: AuthConfig): void {
  for (const [name, value] of Object.entries(config)) {
    if (name === 'additionalParameters') continue;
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
 * The fields to write: what the caller gave, over what the file has. A block
 * with a new grant starts from what Bruno's editor starts from.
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
  assertValues(config);

  const { tokenPlacement, additionalParameters } = config;
  const merged: Record<string, unknown> = {
    ...(grantType === stored.grantType ? {} : DEFAULTS),
    ...stored,
    // The name of the token in one place means nothing in the other.
    ...(tokenPlacement === undefined || tokenPlacement === stored.tokenPlacement
      ? {}
      : { tokenHeaderPrefix: DEFAULTS.tokenHeaderPrefix, tokenQueryKey: DEFAULTS.tokenQueryKey }),
    ...config,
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
  // Bruno stores a block that is not complete, which is no reason to refuse an edit of another field.
  const complete = grantType === stored.grantType ? Object.keys(config) : grant.required;
  if (grant.required.some((name) => complete.includes(name) && !merged[name])) {
    throw new BrunoError(`${what} needs ${grant.required.join(', ')}; it takes: ${known.join(', ')}`, 'VALIDATION_ERROR');
  }
  return {
    ...Object.fromEntries(
      ['grantType', ...grant.fields].filter((name) => merged[name] !== undefined).map((name) => [name, merged[name]]),
    ),
    ...(additionalParameters !== undefined && { additionalParameters: givenParameters(additionalParameters, grantType, grant.lists) }),
  };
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
  const lost = Object.entries(LISTS).filter(([name]) =>
    !GRANTS.get(after)!.lists.includes(name as keyof BruOAuth2AdditionalParameters)).flat();
  const kept = Object.entries(stored).filter(([name]) => !lost.includes(name));
  return kept.length > 0 ? Object.fromEntries(kept) as T : undefined;
}

/** The extra parameters as a `.yml` file has them. */
function toYamlParameters(parameters: BruOAuth2AdditionalParameters): Record<string, unknown> {
  return Object.fromEntries(Object.entries(parameters).map(([name, listed]) => [
    LISTS[name as keyof typeof LISTS],
    (listed as BruOAuth2AdditionalParam[]).map((parameter) => ({
      name: parameter.name,
      value: parameter.value,
      placement: PLACES[parameter.sendIn],
      ...(!parameter.enabled && { disabled: true }),
    })),
  ]));
}

/** The block Bruno writes to a `.yml` file, keeping what an older one had besides. */
export function toYamlOAuth2(fields: WrittenOAuth2, stored: Record<string, unknown> = {}): Record<string, unknown> {
  const others = besides(stored, [
    ...YAML_KEYS, 'grantType', ...[...GRANTS.values()].flatMap((grant) => grant.fields),
  ]);
  const parameters = fields.additionalParameters
    ? toYamlParameters(fields.additionalParameters)
    : keptParameters(stored.additionalParameters as object | undefined, readOAuth2(stored).grantType, fields.grantType);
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
