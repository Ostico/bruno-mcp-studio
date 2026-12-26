/**
 * Whether the auth of each write of a batch would be accepted, answered without
 * writing.
 *
 * A batch asks this for every item before its first write: a refusal found
 * halfway would leave some of the files written and the others not. An item is
 * judged against what the items before it leave in its file.
 */
import { promises as fs } from 'fs';
import path from 'path';

import { authAfterWrite, type AuthInFile } from './auth-writes.js';
import { parseBruRequest } from './bru-parser.js';
import { detectFormat } from './format-detector.js';
import { isYamlRequestFile } from './request-extensions.js';
import { resolveRenameTarget, sanitizeRequestFileName } from './request-filename.js';
import { transportKindOf } from './transport-writes.js';
import type { CreateRequestInput } from './types.js';
import { parseYamlRequest } from './yaml-parser.js';

/** What the write is about: a new request, or a file that is already there. */
export type AuthWriteTarget =
  | { collectionPath: string; name: string; folder?: string; kind?: string }
  | { filePath: string; filename?: string };

async function readAuth(filePath: string): Promise<AuthInFile | undefined> {
  try {
    const content = await fs.readFile(filePath, 'utf-8');
    if (isYamlRequestFile(filePath)) {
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

/**
 * One name for a file however its path is spelled: through a link to a folder, or in
 * other letter case where the disk does not see the difference. A link to a file, and a
 * part that is not there yet, are compared without case. Where the disk does see case,
 * two of them that differ only by it are judged as one.
 */
async function identityOf(filePath: string): Promise<string> {
  const stats = await fs.lstat(filePath).catch(() => undefined);
  // A write replaces a link to a file with a file, so such a link is a file of its own.
  if (stats?.isSymbolicLink()) return path.join(await realPathOf(path.dirname(filePath)), path.basename(filePath).toLowerCase());
  return realPathOf(filePath);
}

async function realPathOf(filePath: string): Promise<string> {
  try {
    return await fs.realpath(filePath);
  } catch {
    const folder = path.dirname(filePath);
    return folder === filePath ? filePath : path.join(await realPathOf(folder), path.basename(filePath).toLowerCase());
  }
}

/** Answers for the writes of one batch, asked in the order they are made. */
export class AuthCheck {
  /** What the files of this batch hold after the writes asked about so far. */
  private readonly files = new Map<string, AuthInFile | undefined>();

  /** Why the write would refuse this auth, or undefined when it would not. */
  async refusal(target: AuthWriteTarget, auth: CreateRequestInput['auth']): Promise<string | undefined> {
    const [filePath, file] = 'filePath' in target ? await this.existing(target.filePath) : await this.created(target);
    if (!file) return undefined;
    try {
      const after = { ...file, auth: authAfterWrite(file, auth) };
      this.files.set(await identityOf(filePath), after);
      if ('filePath' in target && target.filename) {
        const renamed = resolveRenameTarget(filePath, target.filename);
        if (renamed.ok) this.files.set(await identityOf(renamed.target), after);
      }
      return undefined;
    } catch (error) {
      return (error as Error).message;
    }
  }

  private async existing(given: string): Promise<[string, AuthInFile | undefined]> {
    const filePath = path.resolve(given);
    return [filePath, this.files.get(await identityOf(filePath)) ?? await readAuth(filePath)];
  }

  private async created(
    { collectionPath, name, folder = '', kind }: Extract<AuthWriteTarget, { name: string }>,
  ): Promise<[string, AuthInFile | undefined]> {
    try {
      const isYaml = (await detectFormat(collectionPath)).format === 'yaml';
      const fileName = sanitizeRequestFileName(name) + (isYaml ? '.yml' : '.bru');
      return [path.resolve(collectionPath, folder, fileName), { isYaml, kind }];
    } catch {
      // No collection there: the write reports it.
      return ['', undefined];
    }
  }
}
