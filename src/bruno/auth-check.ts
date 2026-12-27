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
import { ensureRenameTargetFree, resolveRenameTarget, sanitizeRequestFileName } from './request-filename.js';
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
 * other letter case where the disk does not see the difference. A part that is not
 * there yet is compared without case. Where the disk does see case, two of them that
 * differ only by it are judged as one.
 */
async function identityOf(filePath: string): Promise<string> {
  const stats = await fs.lstat(filePath).catch(() => undefined);
  // A write replaces a link to a file with a file, so such a link is a file of its own.
  if (!stats?.isSymbolicLink()) return realPathOf(filePath);
  const folder = path.dirname(filePath);
  return path.join(await realPathOf(folder), await nameInFolder(folder, path.basename(filePath)));
}

/** The name as the folder has it. Only a disk that does not see case finds a file by another spelling. */
async function nameInFolder(folder: string, name: string): Promise<string> {
  const names = await fs.readdir(folder);
  return names.includes(name) ? name : names.find((other) => other.toLowerCase() === name.toLowerCase()) ?? name;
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
  /** What the files of this batch hold after the writes asked about so far. One that a rename moved away holds nothing. */
  private readonly files = new Map<string, AuthInFile | undefined>();

  /** Why the write would refuse this auth, or undefined when it would not. */
  async refusal(target: AuthWriteTarget, auth: CreateRequestInput['auth']): Promise<string | undefined> {
    const [filePath, file] = 'filePath' in target ? await this.existing(target.filePath) : await this.created(target);
    if (!file) return undefined;
    try {
      const after = { ...file, auth: authAfterWrite(file, auth) };
      if (!('filePath' in target)) {
        if (!await this.isThere(filePath)) this.files.set(await identityOf(filePath), after);
      } else if (target.filename !== undefined) {
        await this.rename(filePath, target.filename, after);
      } else {
        this.files.set(await identityOf(filePath), after);
      }
      return undefined;
    } catch (error) {
      return (error as Error).message;
    }
  }

  /** A rename that the write refuses leaves both files as they are. */
  private async rename(filePath: string, filename: string, after: AuthInFile): Promise<void> {
    const renamed = resolveRenameTarget(filePath, filename);
    if (!renamed.ok) return;
    const [from, to] = [await identityOf(filePath), await identityOf(renamed.target)];
    if (from !== to && await this.isThere(renamed.target)) {
      // Two names of one file are free for each other. A write puts a new file in place of
      // a hard link, so the disk answers only for names that no item wrote.
      const [source, taken] = [await this.contentOf(filePath), await this.contentOf(renamed.target)];
      const onDisk = !this.files.has(source) && !this.files.has(taken)
        && await ensureRenameTargetFree(filePath, renamed.target).catch(() => undefined);
      if (source !== taken && !(onDisk && onDisk.ok)) return;
    }
    this.files.set(from, undefined);
    this.files.set(to, after);
  }

  /** The file whose content a path shows: each link is followed, up to one that an item wrote or moved. */
  private async contentOf(filePath: string): Promise<string> {
    const passed = new Set<string>();
    let file = await identityOf(filePath);
    while (!this.files.has(file) && !passed.has(file)) {
      passed.add(file);
      const target = await fs.readlink(file).catch(() => undefined);
      if (target === undefined) break;
      // Joined as text: `path.resolve` would drop `link/..`, and the disk goes through the link first.
      const next = path.isAbsolute(target) ? target : `${path.dirname(file)}${path.sep}${target}`;
      file = await identityOf(path.join(await realPathOf(path.dirname(next)), path.basename(next)));
    }
    return file;
  }

  /** Whether the file is there after the writes asked about so far. */
  private async isThere(filePath: string): Promise<boolean> {
    const known = await this.contentOf(filePath);
    if (this.files.has(known)) return this.files.get(known) !== undefined;
    return fs.access(filePath).then(() => true, () => false);
  }

  private async existing(given: string): Promise<[string, AuthInFile | undefined]> {
    const filePath = path.resolve(given);
    const known = await this.contentOf(filePath);
    return [filePath, this.files.has(known) ? this.files.get(known) : await readAuth(filePath)];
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
