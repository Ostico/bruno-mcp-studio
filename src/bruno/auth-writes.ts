/**
 * Writing the credential of a request, the same way for a new request and for an
 * edit, in both file formats and for every kind of request.
 *
 * An edit changes the fields it names. A field the auth type does not have is
 * refused, and so is a credential that is not complete: the file would look
 * right and the request would go out without it.
 */
import { assertFitsBru } from './bru-auth-text.js';
import {
  asStored, assertFields, keptParameters, mergeOAuth2, mergeParameters, readOAuth2, toYamlOAuth2, viewOAuth2,
} from './oauth2-config.js';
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

const API_KEY_PLACES = ['header', 'query', 'queryparams'];

/** The credential to write: what the caller gave, over `stored`, the block of the same type in the file. */
function mergeFields(type: AuthType, config: AuthConfig, stored?: Record<string, unknown>): Record<string, unknown> {
  const { fields, required } = FIELDS.get(type)!;
  assertFields(`${type} auth`, config, fields);
  const notText = Object.keys(config).find((name) => typeof config[name] !== 'string');
  if (notText !== undefined) throw new BrunoError(`${notText} must be a text`, 'VALIDATION_ERROR');
  if (type === 'api-key') {
    for (const name of ['placement', 'in']) {
      // Blank is how a block without a placement is read back.
      if (config[name] && !API_KEY_PLACES.includes(config[name] as string)) {
        throw new BrunoError(`${name} must be one of: ${API_KEY_PLACES.join(', ')}`, 'VALIDATION_ERROR');
      }
    }
    if (config.placement && config.in
      && toBruApiKeyPlacement({ placement: config.placement }) !== toBruApiKeyPlacement({ placement: config.in })) {
      throw new BrunoError('placement and in are two names of one field, and they differ', 'VALIDATION_ERROR');
    }
  }

  const merged: Record<string, unknown> = { ...stored, ...asStored(config, stored) };
  // Bruno stores a blank password, so a field the file has blank is no reason to refuse an edit.
  // The number 0 and `false` of a YAML file are texts like any other.
  const isBlank = (value: unknown): boolean => value === undefined || value === null || value === '';
  const blankInFile = (name: string): boolean => stored !== undefined && name in stored && isBlank(stored[name]);
  if (required.some((name) => isBlank(merged[name]) && !blankInFile(name))) {
    throw new BrunoError(
      `${required.join(' and ')} ${required.length > 1 ? 'are' : 'is'} required for ${type} auth; `
        + `it takes: ${fields.join(', ')}`,
      'VALIDATION_ERROR',
    );
  }
  if (type === 'awsv4') {
    // Bruno's own editor writes all six, an unset one as an empty text.
    for (const name of fields) merged[name] ??= '';
  }
  return merged;
}

/** The fields of a stored credential that a write takes. A type that cannot be written is shown whole. */
export function viewAuthFields(mode: string, stored: Record<string, unknown>): Record<string, unknown> {
  if (mode === 'oauth2') return viewOAuth2(stored);
  const known = FIELDS.get((mode === 'apikey' ? 'api-key' : mode) as AuthType);
  if (!known) return stored;
  return Object.fromEntries(
    Object.entries(stored)
      .filter(([name]) => known.fields.includes(name) && !(name === 'in' && stored.placement))
      // YAML reads an unquoted `12345` as a number and a key without a value as null, and a write takes only texts.
      .map(([name, value]) => [name, value === null ? '' : typeof value === 'number' || typeof value === 'boolean' ? String(value) : value]),
  );
}

/** Refuses the auth that no file could hold, or that a run would refuse to send on this kind of request. */
export function assertAuthFitsKind(kind: string | undefined, auth: CreateRequestInput['auth']): void {
  if (auth?.type === 'awsv4' && (kind === 'grpc' || kind === 'ws')) {
    throw new BrunoError(`awsv4 auth signs HTTP requests and does not apply to kind \`${kind}\``, 'VALIDATION_ERROR');
  }
  if ((auth?.type === 'none' || auth?.type === 'inherit') && Object.keys(auth.config ?? {}).length > 0) {
    throw new BrunoError(`auth type ${auth.type} has no fields of its own; pass an empty config`, 'VALIDATION_ERROR');
  }
}

/**
 * The `.bru` auth block for an authored or edited credential. `stored` is the
 * auth of the file, which can have a leftover block of a type it does not use;
 * only the block in use is a base for an edit.
 */
export function buildBruAuthBlock(type: AuthType, config: AuthConfig = {}, stored?: BruAuth): BruAuth {
  const kept = stored && toBrunoAuthMode(stored.type as AuthType) === toBrunoAuthMode(type) ? stored : undefined;
  const key = type === 'api-key' ? 'apikey' : type as 'bearer' | 'basic' | 'digest' | 'awsv4' | 'oauth2';
  const before = kept?.[key] as Record<string, unknown> | undefined;
  // What the file has already is judged when the whole file is written.
  assertFitsBru(Object.fromEntries(
    Object.entries(config).filter(([name, value]) => value !== before?.[name] && name !== 'additionalParameters'),
  ));
  if (type === 'oauth2') {
    const { additionalParameters: given, ...merged } = mergeOAuth2(config, kept?.oauth2);
    const inFile = new Set(Object.values(kept?.oauth2?.additionalParameters ?? {}).flat().map(({ value }) => value));
    assertFitsBru({
      additionalParameters: Object.values(given ?? {}).flat()
        .map(({ value, ...rest }) => (inFile.has(value) ? rest : { ...rest, value })),
    });
    const additionalParameters = mergeParameters(
      keptParameters(kept?.oauth2?.additionalParameters, kept?.oauth2?.grantType, merged.grantType), given,
    );
    return { type, oauth2: { ...merged, ...(additionalParameters && { additionalParameters }) } };
  }
  if (!FIELDS.has(type)) return { type };

  const { in: _in, ...fields } = mergeFields(type, config, before);
  if (type === 'api-key') {
    fields.placement = toBruApiKeyPlacement({ placement: config.placement || config.in || fields.placement });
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
    // A blank placement says nothing where `in` says the place.
    const placement = config.placement || config.in || fields.placement || legacy || fields.placement;
    if (typeof placement === 'string') fields.placement = toYamlApiKeyPlacement({ placement });
  }
  return { type: mode, ...fields } as YamlAuth;
}

/** What a file says about the auth of its request. */
export interface AuthInFile {
  isYaml: boolean;
  kind?: string;
  auth?: unknown;
}

/** The auth a file has after a write. Throws when the write would be refused. */
export function authAfterWrite(file: AuthInFile, auth: CreateRequestInput['auth']): unknown {
  if (!auth) return file.auth;
  assertAuthFitsKind(file.kind, auth);
  if (auth.type === 'none' || auth.type === 'inherit') return undefined;
  return file.isYaml
    ? buildYamlAuthValue(auth.type, auth.config, file.auth as YamlAuth | undefined)
    : buildBruAuthBlock(auth.type, auth.config, file.auth as BruAuth | undefined);
}
