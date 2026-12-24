/**
 * Whether the auth of a write would be accepted, answered without writing.
 *
 * A batch asks this for every item before its first write: a refusal found
 * halfway would leave some of the files written and the others not.
 */
import { promises as fs } from 'fs';

import { assertAuthFitsKind, buildBruAuthBlock, buildYamlAuthValue } from './auth-writes.js';
import { parseBruRequest } from './bru-parser.js';
import { detectFormat } from './format-detector.js';
import { isYamlRequestFile } from './request-extensions.js';
import { transportKindOf } from './transport-writes.js';
import type { BruAuth, CreateRequestInput, YamlAuth } from './types.js';
import { parseYamlRequest } from './yaml-parser.js';

/** What the write is about: a new request, or a file that is already there. */
export type AuthWriteTarget = { collectionPath: string; kind?: string } | { filePath: string };

interface Stored {
  isYaml: boolean;
  kind?: string;
  auth?: unknown;
}

async function readStored(target: AuthWriteTarget): Promise<Stored | undefined> {
  try {
    if ('collectionPath' in target) {
      return { isYaml: (await detectFormat(target.collectionPath)).format === 'yaml', kind: target.kind };
    }
    const content = await fs.readFile(target.filePath, 'utf-8');
    if (isYamlRequestFile(target.filePath)) {
      const request = parseYamlRequest(content);
      const block = request.http ?? request.grpc ?? request.websocket;
      return { isYaml: true, kind: transportKindOf(request.info.type), auth: block?.auth };
    }
    const request = parseBruRequest(content);
    return { isYaml: false, kind: transportKindOf(request.meta.type), auth: request.auth };
  } catch {
    // Not an auth problem, and the write itself reports it against its own item.
    return undefined;
  }
}

/** Why the write would refuse this auth, or undefined when it would not. */
export async function authRefusal(
  target: AuthWriteTarget,
  auth: CreateRequestInput['auth'],
): Promise<string | undefined> {
  if (!auth || auth.type === 'none' || auth.type === 'inherit') return undefined;
  const stored = await readStored(target);
  if (!stored) return undefined;
  try {
    assertAuthFitsKind(stored.kind, auth);
    if (stored.isYaml) buildYamlAuthValue(auth.type, auth.config, stored.auth as YamlAuth | undefined);
    else buildBruAuthBlock(auth.type, auth.config, stored.auth as BruAuth | undefined);
    return undefined;
  } catch (error) {
    return (error as Error).message;
  }
}
