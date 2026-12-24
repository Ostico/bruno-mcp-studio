/**
 * Writing the credential of a request, the same way for a new request and for an
 * edit, in both file formats and for every kind of request.
 *
 * An edit changes the fields it names. A field the auth type does not have is
 * refused, and so is a credential that is not complete: the file would look
 * right and the request would go out without it.
 */
import { assertFields, keptParameters, mergeOAuth2, readOAuth2, toYamlOAuth2 } from './oauth2-config.js';
import {
  BrunoError,
  type AuthConfig,
  type AuthType,
  type BruAuth,
  type CreateRequestInput,
  type YamlAuth,
} from './types.js';
import { toBruApiKeyPlacement, toBrunoAuthMode, toYamlApiKeyPlacement } from './request-inputs.js';

const USER = { fields: ['username', 'password'], required: ['username', 'password'] };

/** The fields of each type that holds a flat list of texts, and those it cannot do without. */
const FIELDS = new Map<AuthType, { fields: string[]; required: string[] }>([
  ['bearer', { fields: ['token'], required: ['token'] }],
  ['basic', USER],
  ['digest', USER],
  ['api-key', { fields: ['key', 'value', 'placement', 'in'], required: ['key', 'value'] }],
  ['awsv4', {
    fields: ['accessKeyId', 'secretAccessKey', 'sessionToken', 'service', 'region', 'profileName'],
    required: ['accessKeyId', 'secretAccessKey'],
  }],
]);

/** The credential to write: what the caller gave, over `stored`, the block of the same type in the file. */
function mergeFields(type: AuthType, config: AuthConfig, stored?: Record<string, unknown>): Record<string, unknown> {
  const { fields, required } = FIELDS.get(type)!;
  assertFields(`${type} auth`, config, fields);
  const notText = Object.keys(config).find((name) => typeof config[name] !== 'string');
  if (notText !== undefined) throw new BrunoError(`${notText} must be a text`, 'VALIDATION_ERROR');

  // Bruno stores a blank password, so a field the file has blank is no reason to refuse an edit.
  if (required.some((name) => !config[name] && (!stored || name in config))) {
    throw new BrunoError(
      `${required.join(' and ')} ${required.length > 1 ? 'are' : 'is'} required for ${type} auth; `
        + `it takes: ${fields.join(', ')}`,
      'VALIDATION_ERROR',
    );
  }
  return { ...stored, ...config };
}

/** Refuses at write time the auth a run would refuse to send on this kind of request. */
export function assertAuthFitsKind(kind: string | undefined, auth: CreateRequestInput['auth']): void {
  if (auth?.type === 'awsv4' && (kind === 'grpc' || kind === 'ws')) {
    throw new BrunoError(`awsv4 auth signs HTTP requests and does not apply to kind \`${kind}\``, 'VALIDATION_ERROR');
  }
}

/** The name of the first text with a line break in it, at any depth. */
function brokenField(fields: object): string | undefined {
  for (const [name, value] of Object.entries(fields)) {
    if (typeof value === 'string' && /[\r\n]/.test(value)) return name;
    const inner = typeof value === 'object' && value !== null ? brokenField(value) : undefined;
    if (inner !== undefined) return inner;
  }
  return undefined;
}

/** Refuses a credential that would end its line early and leave a file nobody can parse. */
export function assertFitsBru(fields: object): void {
  const broken = brokenField(fields);
  if (broken !== undefined) {
    throw new BrunoError(`${broken} has a line break in it, which a .bru file cannot hold`, 'VALIDATION_ERROR');
  }
}

/** The `.bru` auth block for an authored or edited credential. `stored` is the block already in the file. */
export function buildBruAuthBlock(type: AuthType, config: AuthConfig = {}, stored?: BruAuth): BruAuth {
  assertFitsBru(config);
  if (type === 'oauth2') {
    const merged = mergeOAuth2(config, stored?.oauth2);
    const names = Object.values(merged.additionalParameters ?? {}).flat().map(({ name }) => name);
    if (names.some((name) => name.startsWith('~') || name.includes('\t'))) {
      throw new BrunoError('a .bru file cannot hold a parameter name with a tab, or with ~ in front', 'VALIDATION_ERROR');
    }
    const additionalParameters = merged.additionalParameters
      ?? keptParameters(stored?.oauth2?.additionalParameters, stored?.oauth2?.grantType, merged.grantType);
    return { type, oauth2: { ...merged, ...(additionalParameters && { additionalParameters }) } };
  }
  if (!FIELDS.has(type)) return { type };

  const key = type === 'api-key' ? 'apikey' : type as 'bearer' | 'basic' | 'digest' | 'awsv4';
  const { in: _in, ...fields } = mergeFields(type, config, stored?.[key] as Record<string, unknown> | undefined);
  if (type === 'api-key') {
    fields.placement = toBruApiKeyPlacement({ placement: config.placement ?? config.in ?? fields.placement });
  }
  if (type === 'awsv4') {
    // Bruno's own editor writes all six, an unset one as an empty text.
    for (const name of FIELDS.get(type)!.fields) fields[name] ??= '';
  }
  return { type, [key]: fields };
}

/**
 * The `.yml` auth mapping for an authored or edited credential.
 *
 * Only for the types that carry one: `inherit` is the bare token and `none` is the
 * absence of the key, both of which the callers handle before reaching here.
 *
 * The placement of an API key is written only when it is known, because Bruno
 * leaves it out when it was not expressed.
 */
export function buildYamlAuthValue(type: AuthType, config: AuthConfig = {}, stored?: YamlAuth): YamlAuth {
  const mode = toBrunoAuthMode(type);
  const kept = typeof stored === 'object' && (stored.type === type || stored.type === mode) ? stored : undefined;
  if (type === 'oauth2') return toYamlOAuth2(mergeOAuth2(config, kept && readOAuth2(kept)), kept) as YamlAuth;

  const { in: legacy, type: _type, ...fields } = mergeFields(type, config, kept);
  if (type === 'api-key') {
    const placement = config.placement ?? config.in ?? fields.placement ?? legacy;
    if (placement !== undefined) fields.placement = toYamlApiKeyPlacement({ placement });
  }
  if (type === 'awsv4') {
    for (const name of FIELDS.get(type)!.fields) fields[name] ??= '';
  }
  return { type: mode, ...fields } as YamlAuth;
}
