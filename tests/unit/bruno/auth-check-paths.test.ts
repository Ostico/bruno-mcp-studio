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

  it('an edit through a link to a file starts from what an earlier item left in that file', async () => {
    const { path } = await twoPaths();
    const link = join(path, '..', `other.${fmt}`);
    await fs.symlink(path, link);
    const check = new AuthCheck();
    await check.refusal({ filePath: path }, NONE);
    expect(await check.refusal({ filePath: link }, PARTIAL)).toContain('are required');
    await check.refusal({ filePath: path }, FULL);
    expect(await check.refusal({ filePath: link }, PARTIAL)).toBeUndefined();
  });

  it('an edit through a link to a link starts from what an earlier item left in any of them', async () => {
    for (const written of ['inner', 'seeded']) {
      const { path } = await twoPaths();
      const [inner, outer] = ['inner', 'outer'].map((name) => join(path, '..', `${name}.${fmt}`));
      await fs.symlink(path, inner!);
      await fs.symlink(`inner.${fmt}`, outer!);
      const check = new AuthCheck();
      await check.refusal({ filePath: join(path, '..', `${written}.${fmt}`) }, NONE);
      expect(await check.refusal({ filePath: outer! }, PARTIAL)).toContain('are required');
    }
  });

  it('a file that an item wrote can take the name of a link to it', async () => {
    const { path } = await twoPaths();
    const link = join(path, '..', `other.${fmt}`);
    await fs.symlink(path, link);
    const check = new AuthCheck();
    await check.refusal({ filePath: path }, FULL);
    await check.refusal({ filePath: path, filename: 'other' }, NONE);
    expect(await check.refusal({ filePath: link }, PARTIAL)).toContain('are required');
  });

  it('a link whose target leaves a linked folder is followed as the disk follows it', async () => {
    const { path } = await twoPaths();
    const root = join(path, '..');
    await fs.mkdir(join(root, 'p', 'q'), { recursive: true });
    const real = await seed(join(root, 'p'), fmt, brunoItem('http', { mode: 'digest', digest: { username: 'ada', password: 'pw' } }));
    await fs.symlink(join('p', 'q'), join(root, 'dq'));
    const link = join(root, `away.${fmt}`);
    await fs.symlink(`dq/../seeded.${fmt}`, link);
    const check = new AuthCheck();
    await check.refusal({ filePath: real }, NONE);
    expect(await check.refusal({ filePath: link }, PARTIAL)).toContain('are required');
  });

  it('links that go round in a circle are left to the write', async () => {
    const root = await collection(fmt);
    const [one, two] = ['one', 'two'].map((name) => join(root, `${name}.${fmt}`));
    await fs.symlink(two!, one!);
    await fs.symlink(one!, two!);
    expect(await new AuthCheck().refusal({ filePath: one! }, PARTIAL)).toBeUndefined();
  });

  it('a link to a file is found in other letter case', async () => {
    const { path } = await twoPaths();
    const link = join(path, '..', `Other.${fmt}`);
    await fs.symlink(path, link);
    // A disk that sees case has no file of the other name, so it gets a link of its own.
    const other = join(path, '..', `other.${fmt}`);
    const seesCase = await fs.symlink(path, other).then(() => true, () => false);
    const check = new AuthCheck();
    await check.refusal({ filePath: link }, NONE);
    const refusal = await check.refusal({ filePath: other }, PARTIAL);
    expect(refusal === undefined).toBe(seesCase);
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

  describe('an operation that the write refuses changes nothing for the items after it', () => {
    /** `seeded` with digest auth, and `taken` without auth, in one folder. */
    async function twoFiles(): Promise<{ root: string; path: string; taken: string }> {
      const { path } = await twoPaths();
      const root = join(path, '..');
      return { root, path, taken: await seed(root, fmt, brunoItem('http', { mode: 'none' }), 'taken') };
    }

    it('a rename to a name that is taken', async () => {
      const { path, taken } = await twoFiles();
      const check = new AuthCheck();
      expect(await check.refusal({ filePath: path, filename: 'taken' }, NONE)).toBeUndefined();
      expect(await check.refusal({ filePath: taken }, PARTIAL)).toContain('are required');
      expect(await check.refusal({ filePath: path }, PARTIAL)).toBeUndefined();
    });

    it('a rename to the name of a file that an item created', async () => {
      const { root, path } = await twoFiles();
      const check = new AuthCheck();
      await check.refusal({ collectionPath: root, name: 'fresh', kind: 'http' }, NONE);
      await check.refusal({ filePath: path, filename: 'fresh' }, undefined);
      expect(await check.refusal({ filePath: join(root, `fresh.${fmt}`) }, PARTIAL)).toContain('are required');
    });

    it('a rename to a name that no file can have', async () => {
      const { path } = await twoFiles();
      const check = new AuthCheck();
      await check.refusal({ filePath: path, filename: 'a/b' }, NONE);
      expect(await check.refusal({ filePath: path }, PARTIAL)).toBeUndefined();
    });

    it('a rename to an empty name', async () => {
      const { path } = await twoFiles();
      const check = new AuthCheck();
      expect(await check.refusal({ filePath: path, filename: '' }, NONE)).toBeUndefined();
      expect(await check.refusal({ filePath: path }, PARTIAL)).toBeUndefined();
    });

    it('a rename to a hard link of the file, once an item wrote one of the two', async () => {
      for (const written of ['seeded', 'linked']) {
        const { path } = await twoPaths();
        const linked = join(path, '..', `linked.${fmt}`);
        await fs.link(path, linked);
        const check = new AuthCheck();
        await check.refusal({ filePath: join(path, '..', `${written}.${fmt}`) }, FULL);
        await check.refusal({ filePath: path, filename: 'linked' }, NONE);
        expect(await check.refusal({ filePath: linked }, PARTIAL)).toBeUndefined();
        expect(await check.refusal({ filePath: path }, PARTIAL)).toBeUndefined();
      }
    });

    it('a rename to a link that an item wrote', async () => {
      const { path } = await twoPaths();
      const link = join(path, '..', `other.${fmt}`);
      await fs.symlink(path, link);
      const check = new AuthCheck();
      await check.refusal({ filePath: link }, FULL);
      await check.refusal({ filePath: path, filename: 'other' }, NONE);
      expect(await check.refusal({ filePath: link }, PARTIAL)).toBeUndefined();
    });

    it('a rename of a file that an item created, to a name that is taken', async () => {
      const { root, path } = await twoFiles();
      const check = new AuthCheck();
      await check.refusal({ collectionPath: root, name: 'fresh', kind: 'http' }, NONE);
      await check.refusal({ filePath: join(root, `fresh.${fmt}`), filename: 'seeded' }, undefined);
      expect(await check.refusal({ filePath: path }, PARTIAL)).toBeUndefined();
    });

    it('a creation of a file that is there', async () => {
      const { root, path } = await twoFiles();
      const check = new AuthCheck();
      expect(await check.refusal({ collectionPath: root, name: 'Seeded', kind: 'http' }, NONE)).toBeUndefined();
      expect(await check.refusal({ filePath: path }, PARTIAL)).toBeUndefined();
    });
  });

  it('a name that a rename left free can be used again', async () => {
    const { path } = await twoPaths();
    const root = join(path, '..');
    const check = new AuthCheck();
    await check.refusal({ filePath: path, filename: 'moved' }, undefined);
    await check.refusal({ collectionPath: root, name: 'seeded', kind: 'http' }, NONE);
    expect(await check.refusal({ filePath: path }, PARTIAL)).toContain('are required');
    expect(await check.refusal({ filePath: join(root, `moved.${fmt}`) }, PARTIAL)).toBeUndefined();
    await check.refusal({ filePath: join(root, `moved.${fmt}`), filename: 'again' }, NONE);
    expect(await check.refusal({ filePath: join(root, `again.${fmt}`) }, PARTIAL)).toContain('are required');
  });

  it('a rename that changes only the letter case keeps the credential', async () => {
    const { path } = await twoPaths();
    const check = new AuthCheck();
    await check.refusal({ filePath: path, filename: 'SEEDED' }, NONE);
    expect(await check.refusal({ filePath: join(path, '..', `SEEDED.${fmt}`) }, PARTIAL)).toContain('are required');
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
