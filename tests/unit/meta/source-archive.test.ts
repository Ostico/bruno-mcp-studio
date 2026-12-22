/**
 * What `git archive` puts in a source archive.
 *
 * The `export-ignore` attributes in `.gitattributes` decide what GitHub serves as
 * "Download ZIP" and as the source tarball on every release. Two things can quietly
 * undo them: the repository's `.gitignore` starts with `.*`, so an un-ignored
 * `.gitattributes` is not an error but simply never takes effect; and a new top-level
 * directory is included by default, so the archive grows without anybody deciding it
 * should. Both are silent, and neither shows up anywhere except in an archive nobody
 * builds locally — hence these tests.
 */
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

const repoRoot = join(__dirname, '../../..');

/**
 * Run git, and report a failure as a plain message.
 *
 * The rewrap is not decoration. When `spawnSync` cannot start a process at all —
 * EAGAIN, which is what a machine running the whole suite in parallel workers hands
 * back — the error it throws has `.error` pointing at itself, and jest's worker
 * cannot serialise a cycle. The suite then reports "Test suite failed to run" with a
 * `Converting circular structure to JSON` in place of any diagnosis, and passes
 * locally, where nothing else is competing for processes.
 */
function run(
  command: string,
  args: string[],
  options: Parameters<typeof execFileSync>[2] = {},
): string | Buffer {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return execFileSync(command, args, { cwd: repoRoot, ...options });
    } catch (reason) {
      const failure = reason as { code?: string; message?: string; status?: number; stderr?: string };
      // EAGAIN is the machine refusing to fork right now, not an answer about the
      // archive, so it is worth asking again. A real non-zero exit is not retried.
      if (failure.code === 'EAGAIN' && attempt < 4) {
        continue;
      }
      throw new Error(
        `${command} ${args.join(' ')} failed: ${failure.message ?? String(reason)}`
          + `${failure.status === undefined ? '' : ` (exit ${failure.status})`}`
          + `${failure.stderr ? `\n${String(failure.stderr)}` : ''}`,
      );
    }
  }
}

const git = (...args: string[]): string =>
  String(run('git', args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }));

/** The top-level entries an archive is meant to carry: enough to build and run. */
const SHIPPED = [
  'CHANGELOG.md',
  'INTEGRATION.md',
  'LICENSE',
  'README.md',
  'package-lock.json',
  'package.json',
  'server.json',
  'src',
  'tsconfig.json',
];

/**
 * Every path in a source archive of HEAD.
 *
 * The top-level view below is blind to a directory excluded from inside `src`, which is
 * how the whole of `src/tools` went missing from every archive: an `export-ignore`
 * pattern with a trailing slash and no leading one matches a directory of that name at
 * ANY depth, so a rule meant for the repository's own `tools` took `src/tools` with it.
 */
function archivePaths(): Set<string> {
  const tar = run('git', ['archive', '--worktree-attributes', '--format=tar', 'HEAD'], {
    maxBuffer: 128 * 1024 * 1024,
  });
  const listed = String(
    run('tar', ['tf', '-'], {
      input: tar,
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
    }),
  );

  return new Set(listed.split('\n').filter((path) => path !== ''));
}

/**
 * The paths of a source archive of HEAD, top level only.
 *
 * Attributes are read from the working tree rather than from HEAD so that an edit to
 * `.gitattributes` is what this test measures. The file contents still come from HEAD,
 * which is why a newly added and uncommitted file will not appear here.
 */
function archiveTopLevel(): Set<string> {
  const tar = run('git', ['archive', '--worktree-attributes', '--format=tar', 'HEAD'], {
    maxBuffer: 128 * 1024 * 1024,
  });
  const listed = String(
    run('tar', ['tf', '-'], {
      input: tar,
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
    }),
  );

  return new Set(
    listed
      .split('\n')
      .filter((path) => path !== '')
      .map((path) => path.split('/')[0]),
  );
}

describe('the source archive', () => {
  it('is not silently disarmed by the `.*` rule in .gitignore', () => {
    // `git check-ignore` exits 0 when a path is ignored and 1 when it is not, so the
    // absence of output is the assertion. An ignored `.gitattributes` still sits in the
    // working tree and still reads correctly — it just governs nothing.
    let ignored = '';
    try {
      ignored = git('check-ignore', '--no-index', '--', '.gitattributes');
    } catch {
      ignored = '';
    }

    expect(ignored).toBe('');
    expect(git('ls-files', '--', '.gitattributes').trim()).toBe('.gitattributes');
  });

  it('carries what it takes to build and run the server', () => {
    const shipped = archiveTopLevel();

    for (const entry of SHIPPED) {
      expect([entry, [...shipped].includes(entry)]).toEqual([entry, true]);
    }
  });

  it('leaves out the repository-only material', () => {
    const shipped = archiveTopLevel();

    // Listed individually rather than as "everything not in SHIPPED", because the point
    // of each of these is different: the test suite is the bulk, `docs` and `SPEC.md` are
    // for whoever changes the server, `tools` measures the server rather than building
    // it, and `.github` cannot act from inside an archive.
    for (const entry of [
      'tests', 'docs', 'examples', 'tools', '.github',
      'CLAUDE.md', 'CONTRIBUTING.md', 'SPEC.md', 'jest.config.ts', 'stryker.config.mjs',
    ]) {
      expect([entry, [...shipped].includes(entry)]).toEqual([entry, false]);
    }
  });

  it('carries every tracked source file, not just the top of src', () => {
    // A build needs all of them, and an archive missing one fails at compile time for
    // whoever downloaded it and nowhere else. Asserted per file so the failure names it.
    const shipped = archivePaths();
    const tracked = git('ls-files', '--', 'src')
      .split('\n')
      .filter((path) => path !== '');

    expect(tracked.length).toBeGreaterThan(100);
    const missing = tracked.filter((path) => !shipped.has(path));
    expect(missing).toEqual([]);
  });

  it('classifies every tracked top-level entry one way or the other', () => {
    // The guard that matters over time: a directory added later is shipped by default,
    // and nothing else would ever say so. Failing here is a prompt to decide, not a bug.
    const tracked = new Set(
      git('ls-files')
        .split('\n')
        .filter((path) => path !== '')
        .map((path) => path.split('/')[0]),
    );
    const shipped = archiveTopLevel();
    const excluded = new Set(
      git('check-attr', 'export-ignore', '--', ...[...tracked].map((entry) => `${entry}/`), ...tracked)
        .split('\n')
        .filter((line) => line.endsWith(': export-ignore: set'))
        .map((line) => line.slice(0, line.indexOf(': export-ignore: set')).replace(/\/$/, '')),
    );

    const unclassified = [...tracked].filter(
      (entry) => !SHIPPED.includes(entry) && !excluded.has(entry),
    );

    expect(unclassified).toEqual([]);
    // And the two agree: nothing is marked excluded yet present in the archive.
    expect([...excluded].filter((entry) => shipped.has(entry))).toEqual([]);
  });
});
