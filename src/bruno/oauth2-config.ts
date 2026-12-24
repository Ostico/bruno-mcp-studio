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

/** The entries that hold a value, or nothing when there are none. */
function present<T extends object>(entries: T): T | undefined {
  const kept = Object.entries(entries).filter(([, value]) => value !== undefined && value !== null);
  return kept.length > 0 ? Object.fromEntries(kept) as T : undefined;
}

/** The oauth2 fields of an auth block from either file format. */
export function readOAuth2(auth: Record<string, unknown>): OAuth2Fields {
  if (typeof auth.flow !== 'string') return auth;

  const part = (name: string): Record<string, unknown> => (auth[name] ?? {}) as Record<string, unknown>;
  const { credentials, resourceOwner, tokenConfig, settings } = {
    credentials: part('credentials'),
    resourceOwner: part('resourceOwner'),
    tokenConfig: part('tokenConfig'),
    settings: part('settings'),
  };
  const placement = tokenConfig.placement as { header?: unknown; query?: unknown } | undefined;

  return present({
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
    tokenPlacement: placement && ('query' in placement ? 'url' : 'header'),
    tokenHeaderPrefix: placement?.header,
    tokenQueryKey: placement?.query,
    tokenSource: tokenConfig.source,
    autoFetchToken: settings.autoFetchToken,
    autoRefreshToken: settings.autoRefreshToken,
  }) as OAuth2Fields;
}

/**
 * The fields to write: what the caller gave, over what the file has, over what
 * Bruno's editor starts from.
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

  const merged: Record<string, unknown> = { ...DEFAULTS, ...present(stored), ...config };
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
  const owned = new Set([...YAML_KEYS, 'grantType', ...[...GRANTS.values()].flatMap((grant) => grant.fields)]);
  const others = Object.fromEntries(Object.entries(stored).filter(([name]) => !owned.has(name)));

  return present({
    type: 'oauth2',
    flow: fields.grantType === 'password' ? PASSWORD_FLOW : fields.grantType,
    authorizationUrl: fields.authorizationUrl,
    accessTokenUrl: fields.accessTokenUrl,
    refreshTokenUrl: fields.refreshTokenUrl,
    callbackUrl: fields.callbackUrl,
    credentials: present({
      clientId: fields.clientId, clientSecret: fields.clientSecret, placement: fields.credentialsPlacement,
    }),
    resourceOwner: present({ username: fields.username, password: fields.password }),
    scope: fields.scope,
    state: fields.state,
    ...others,
    pkce: fields.pkce === undefined ? undefined : fields.pkce ? {} : { disabled: true },
    tokenConfig: {
      id: fields.credentialsId,
      placement: fields.tokenPlacement === 'url'
        ? { query: fields.tokenQueryKey }
        : { header: fields.tokenHeaderPrefix },
      source: fields.tokenSource,
    },
    settings: present({ autoFetchToken: fields.autoFetchToken, autoRefreshToken: fields.autoRefreshToken }),
  })!;
}
