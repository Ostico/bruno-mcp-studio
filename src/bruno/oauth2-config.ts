/**
 * The oauth2 block of a request file, read and written.
 *
 * A `.bru` file holds the fields flat, under the names of `OAuth2Fields`. In a
 * `.yml` file Bruno calls the grant `flow`, and nests the client, the user and
 * what happens with the token. Everything here goes through the flat names.
 */
import { BrunoError } from './types.js';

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

/** The fields Bruno writes for each grant, and those the grant cannot do without. */
const GRANTS = new Map<unknown, { fields: FieldName[]; required: FieldName[] }>([
  ['client_credentials', { fields: [...CLIENT, ...TOKEN], required: ['accessTokenUrl', 'clientId'] }],
  ['password', {
    fields: [...CLIENT, 'username', 'password', ...TOKEN],
    required: ['accessTokenUrl', 'username', 'password'],
  }],
  ['authorization_code', {
    fields: ['authorizationUrl', 'callbackUrl', ...CLIENT, 'state', 'pkce', ...TOKEN],
    required: ['authorizationUrl', 'accessTokenUrl', 'clientId'],
  }],
  ['implicit', {
    fields: ['authorizationUrl', 'callbackUrl', 'clientId', 'scope', 'state', ...TOKEN],
    required: ['authorizationUrl', 'clientId'],
  }],
]);

const CHOICES: Partial<Record<FieldName, string[]>> = {
  credentialsPlacement: ['body', 'basic_auth_header'],
  tokenPlacement: ['header', 'url'],
  tokenSource: ['access_token', 'id_token'],
};
const SWITCHES: FieldName[] = ['pkce', 'autoFetchToken', 'autoRefreshToken'];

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

/** The entries that hold a value. Bruno leaves an empty text out of a `.yml` file too. */
function filled(entries: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(entries).filter(([, value]) => value !== undefined && value !== ''));
}

/** A nested part of a block, empty when the file has something else in its place. */
function mapping(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : {};
}

/** A value as the file has it, except that YAML reads an unquoted `12345` as a number. */
function withTexts(fields: Record<string, unknown>): OAuth2Fields {
  return Object.fromEntries(
    Object.entries(fields)
      .filter(([, value]) => value !== undefined && value !== null)
      .map(([name, value]) => [name, typeof value === 'number' ? String(value) : value]),
  );
}

/** The oauth2 fields of an auth block from either file format. */
export function readOAuth2(auth: Record<string, unknown>): OAuth2Fields {
  if (typeof auth.flow !== 'string') return withTexts(auth);

  const credentials = mapping(auth.credentials);
  const resourceOwner = mapping(auth.resourceOwner);
  const tokenConfig = mapping(auth.tokenConfig);
  const settings = mapping(auth.settings);
  const placement = mapping(tokenConfig.placement);

  return withTexts({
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
}

/** The extra parameters of the token request that are switched on, from either file format. */
export function readTokenParameters(auth: Record<string, unknown>): TokenParameter[] {
  const { token, accessTokenRequest } = mapping(auth.additionalParameters);
  const listed = token ?? accessTokenRequest;
  if (!Array.isArray(listed)) return [];

  const sent = listed.map(mapping).filter(({ name, enabled, disabled }) => name && enabled !== false && !disabled);
  return sent.map((parameter) => {
    const target = String(parameter.sendIn ?? parameter.placement);
    return {
      name: String(parameter.name),
      value: String(parameter.value ?? ''),
      sendIn: target.startsWith('header') ? 'header' : target.startsWith('query') ? 'query' : 'body',
    };
  });
}

/**
 * The fields to write: what the caller gave, over what the file has. A block
 * with a new grant starts from what Bruno's editor starts from.
 *
 * A field the grant does not have is refused. The `.bru` writer would leave it
 * out, and the caller would be told that it was stored.
 */
export function mergeOAuth2(config: Record<string, string>, stored: OAuth2Fields = {}): OAuth2Fields {
  const grantType = config.grantType ?? stored.grantType;
  const grant = GRANTS.get(grantType);
  if (!grant) {
    throw new BrunoError(`oauth2 auth needs grantType, one of: ${[...GRANTS.keys()].join(', ')}`, 'VALIDATION_ERROR');
  }
  assertFields(`oauth2 auth with grant ${grantType}`, config, ['grantType', ...grant.fields]);
  for (const [name, choices] of Object.entries(CHOICES)) {
    if (config[name] !== undefined && !choices.includes(config[name])) {
      throw new BrunoError(`${name} must be one of: ${choices.join(', ')}`, 'VALIDATION_ERROR');
    }
  }

  const { tokenPlacement } = config;
  const merged: Record<string, unknown> = {
    ...(grantType === stored.grantType ? {} : DEFAULTS),
    ...stored,
    // The name of the token in one place means nothing in the other.
    ...(tokenPlacement === undefined || tokenPlacement === stored.tokenPlacement
      ? {}
      : { tokenHeaderPrefix: DEFAULTS.tokenHeaderPrefix, tokenQueryKey: DEFAULTS.tokenQueryKey }),
    ...config,
  };
  const unused = merged.tokenPlacement === 'url' ? 'tokenHeaderPrefix' : 'tokenQueryKey';
  if (config[unused] !== undefined) {
    throw new BrunoError(
      `${unused} is for tokenPlacement ${unused === 'tokenQueryKey' ? 'url' : 'header'}`, 'VALIDATION_ERROR',
    );
  }
  for (const name of SWITCHES) {
    if (config[name] === undefined) continue;
    if (!['true', 'false'].includes(config[name])) {
      throw new BrunoError(`${name} must be true or false`, 'VALIDATION_ERROR');
    }
    merged[name] = config[name] === 'true';
  }
  if (grant.required.some((name) => !merged[name])) {
    throw new BrunoError(
      `oauth2 auth with grant ${grantType} needs ${grant.required.join(', ')}`, 'VALIDATION_ERROR',
    );
  }
  return Object.fromEntries(
    ['grantType', ...grant.fields].filter((name) => merged[name] !== undefined).map((name) => [name, merged[name]]),
  );
}

/** Refuses a field the auth mode has no place for, which would be lost without a word. */
export function assertFields(what: string, config: Record<string, string>, known: string[]): void {
  const unknown = Object.keys(config).find((name) => !known.includes(name));
  if (unknown !== undefined) {
    throw new BrunoError(`${what} has no field \`${unknown}\`; it takes: ${known.join(', ')}`, 'VALIDATION_ERROR');
  }
}

/** The block Bruno writes to a `.yml` file, keeping what an older one had besides. */
export function toYamlOAuth2(fields: OAuth2Fields, stored: Record<string, unknown> = {}): Record<string, unknown> {
  const others = besides(stored, [
    ...YAML_KEYS, 'grantType', ...[...GRANTS.values()].flatMap((grant) => grant.fields),
  ]);
  const pkce = besides(stored.pkce, ['disabled']);

  return filled({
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
    ...others,
    pkce: fields.pkce === undefined ? undefined : fields.pkce ? pkce : { ...pkce, disabled: true },
    tokenConfig: {
      id: fields.credentialsId,
      placement: {
        ...(fields.tokenPlacement === 'url' ? { query: fields.tokenQueryKey } : { header: fields.tokenHeaderPrefix }),
        ...besides(mapping(stored.tokenConfig).placement, ['header', 'query']),
      },
      source: fields.tokenSource,
      ...besides(stored.tokenConfig, ['id', 'placement', 'source']),
    },
    settings: filled({
      autoFetchToken: fields.autoFetchToken, autoRefreshToken: fields.autoRefreshToken,
      ...besides(stored.settings, ['autoFetchToken', 'autoRefreshToken']),
    }),
  });
}
