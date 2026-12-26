/**
 * A batch judges the auth of an edit against what the items before it leave in
 * the same file, however the two items spell its path.
 */
import { promises as fs } from 'fs';
import { join } from 'path';
import { AuthCheck } from '../../../src/bruno/auth-check';
import { brunoItem, cleanUp, collection, FORMATS, seed } from '../../helpers/bruno-files';

afterAll(cleanUp);

const FULL = { type: 'digest' as const, config: { username: 'ada', password: 'pw' } };
const PARTIAL = { type: 'digest' as const, config: { password: 'new' } };
const NONE = { type: 'none' as const, config: {} };

describe.each(FORMATS)('.%s', (fmt) => {
  /** One file with digest auth, and its path through a link to its folder. */
  async function twoPaths(): Promise<{ path: string; linked: string }> {
    const root = await collection(fmt);
    const path = await seed(root, fmt, brunoItem('http', { mode: 'digest', digest: { username: 'ada', password: 'pw' } }));
    const link = join(await collection(fmt), 'link');
    await fs.symlink(root, link);
    return { path, linked: path.replace(root, link) };
  }

  it('an edit through a link sees the credential that an earlier item removed', async () => {
    const { path, linked } = await twoPaths();
    const check = new AuthCheck();
    expect(await check.refusal({ filePath: path }, NONE)).toBeUndefined();
    expect(await check.refusal({ filePath: linked }, PARTIAL)).toContain('username and password are required');
  });

  it('an edit through a link sees the credential that an earlier item set', async () => {
    const { path, linked } = await twoPaths();
    const check = new AuthCheck();
    await check.refusal({ filePath: path }, NONE);
    await check.refusal({ filePath: linked }, FULL);
    expect(await check.refusal({ filePath: path }, PARTIAL)).toBeUndefined();
  });

  it.each([undefined, 'New Folder'])('a file that an item creates is found in other letter case (folder %s)', async (folder) => {
    const collectionPath = await collection(fmt);
    const check = new AuthCheck();
    expect(await check.refusal({ collectionPath, name: 'First', folder, kind: 'http' }, NONE)).toBeUndefined();
    const filePath = join(collectionPath, folder ?? '', `First.${fmt}`);
    expect(await check.refusal({ filePath }, PARTIAL)).toContain('username and password are required');
  });

  it('a link to a file is a file of its own, because a write replaces the link', async () => {
    const { path } = await twoPaths();
    const link = join(path, '..', `other.${fmt}`);
    await fs.symlink(path, link);
    const check = new AuthCheck();
    await check.refusal({ filePath: link }, NONE);
    expect(await check.refusal({ filePath: path }, PARTIAL)).toBeUndefined();
    expect(await check.refusal({ filePath: link }, PARTIAL)).toContain('are required');
  });

  it('a link to a file is found in other letter case', async () => {
    const { path } = await twoPaths();
    const link = join(path, '..', `Other.${fmt}`);
    await fs.symlink(path, link);
    // A disk that sees case has no file of the other name, so it gets a link of its own.
    await fs.symlink(path, join(path, '..', `other.${fmt}`)).catch(() => undefined);
    const check = new AuthCheck();
    await check.refusal({ filePath: link }, NONE);
    expect(await check.refusal({ filePath: join(path, '..', `other.${fmt}`) }, PARTIAL)).toContain('are required');
  });

  it('a file that an item renames is found through a link', async () => {
    const { path, linked } = await twoPaths();
    const check = new AuthCheck();
    await check.refusal({ filePath: path, filename: 'renamed' }, NONE);
    expect(await check.refusal({ filePath: join(linked, '..', `renamed.${fmt}`) }, PARTIAL)).toContain('are required');
  });

  it('two files whose names differ only in case are two files where the disk sees case', async () => {
    const { path } = await twoPaths();
    const other = join(path, '..', `SEEDED.${fmt}`);
    const seesCase = await fs.copyFile(path, other, fs.constants.COPYFILE_EXCL).then(() => true, () => false);
    const check = new AuthCheck();
    await check.refusal({ filePath: path }, NONE);
    const refusal = await check.refusal({ filePath: other }, PARTIAL);
    expect(refusal === undefined).toBe(seesCase);
  });

  it('a file that is not there is left to the write, whatever the items before it did', async () => {
    const collectionPath = await collection(fmt);
    const check = new AuthCheck();
    await check.refusal({ collectionPath, name: 'First', kind: 'http' }, NONE);
    expect(await check.refusal({ filePath: join(collectionPath, `absent.${fmt}`) }, PARTIAL)).toBeUndefined();
  });

  it('a new name that no file can have is left to the write', async () => {
    const { path } = await twoPaths();
    expect(await new AuthCheck().refusal({ filePath: path, filename: 'a/b' }, FULL)).toBeUndefined();
  });
});

it('a request for a folder that is no collection is left to the write', async () => {
  const collectionPath = join(await collection('bru'), 'absent');
  expect(await new AuthCheck().refusal({ collectionPath, name: 'First' }, FULL)).toBeUndefined();
});
