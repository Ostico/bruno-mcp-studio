import { promises as fs } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import {
  loadEnvironment,
  substitute,
  findUnresolvedPlaceholders,
} from '../../../src/bruno/env-loader.js';
import { generateBruEnvironmentFull } from '../../../src/bruno/bru-parser.js';

describe('Environment Loader', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(join(tmpdir(), 'bruno-env-test-'));
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  describe('loadEnvironment — a name is a name, not a path', () => {
    // An environment name indexes `environments/<name>.yml` inside the
    // collection. Anything that can leave that directory is refused before a
    // path is built from it: the file that gets read becomes the run's
    // variables, so a name that escapes reads a YAML file the caller was never
    // given access to and substitutes its values into outbound requests.
    it.each([
      ['a parent traversal', '../../../../etc/hosts'],
      ['a traversal in the middle', 'dev/../../../secrets/prod'],
      ['a posix separator', 'nested/dev'],
      ['an absolute path', '/etc/hosts'],
      ['a null byte', 'dev\0.yml'],
    ])('refuses %s', async (_label, name) => {
      await expect(loadEnvironment(tempDir, name)).rejects.toThrow(/environment name/i);
    });

    it.each([['the current directory', '.'], ['the parent directory', '..']])(
      'refuses %s, which names a directory rather than an environment',
      async (_label, name) => {
        // No separator to catch these on: `..` would resolve to
        // `environments/...yml`, which is a nonsense read rather than a
        // dangerous one, but it is still not an environment.
        await expect(loadEnvironment(tempDir, name)).rejects.toThrow(/directory, not an environment/);
      },
    );

    it('refuses a Windows separator on every platform', async () => {
      // The server may run on Windows, and a name is not portable state: a
      // backslash reaching a POSIX host is still an attempt to leave.
      await expect(loadEnvironment(tempDir, 'nested\\dev')).rejects.toThrow(/environment name/i);
    });

    it('still accepts the ordinary names Bruno collections use', async () => {
      // The guard must not cost dots and dashes, which real environment files
      // are full of.
      const envDir = join(tempDir, 'environments');
      await fs.mkdir(envDir, { recursive: true });
      await fs.writeFile(join(envDir, 'dev.eu-west-1.yml'), 'name: dev\nvariables:\n  - name: url\n    value: https://dev.test\n');

      const vars = await loadEnvironment(tempDir, 'dev.eu-west-1');

      expect(vars.get('url')).toBe('https://dev.test');
    });
  });

  describe('loadEnvironment', () => {
    it('should load a YAML environment file and return a Map of active variables', async () => {
      const envDir = join(tempDir, 'environments');
      await fs.mkdir(envDir, { recursive: true });
      await fs.writeFile(join(envDir, 'dev.yml'), `name: dev\nvariables:\n  - name: url\n    value: https://dev.matecat.com\n  - name: api-key\n    value: a87ff679a2f3e71d9181a67b7542122c\n  - name: token\n    value: srrzdz7us9x47v6c936i\n`);

      const vars = await loadEnvironment(tempDir, 'dev');
      expect(vars).toBeInstanceOf(Map);
      expect(vars.size).toBe(3);
      expect(vars.get('url')).toBe('https://dev.matecat.com');
      expect(vars.get('api-key')).toBe('a87ff679a2f3e71d9181a67b7542122c');
      expect(vars.get('token')).toBe('srrzdz7us9x47v6c936i');
    });

    it('should skip variables with disabled: true', async () => {
      const envDir = join(tempDir, 'environments');
      await fs.mkdir(envDir, { recursive: true });
      await fs.writeFile(join(envDir, 'dev.yml'), `name: dev\nvariables:\n  - name: url\n    value: https://dev.matecat.com\n  - name: api-key-airbnb\n    value: MTg1ZjZjMyMDYmI4MjMD\n    disabled: true\n  - name: token\n    value: srrzdz7us9x47v6c936i\n`);

      const vars = await loadEnvironment(tempDir, 'dev');
      expect(vars.size).toBe(2);
      expect(vars.has('url')).toBe(true);
      expect(vars.has('token')).toBe(true);
      expect(vars.has('api-key-airbnb')).toBe(false);
    });

    it('should include variables with disabled: false', async () => {
      const envDir = join(tempDir, 'environments');
      await fs.mkdir(envDir, { recursive: true });
      await fs.writeFile(join(envDir, 'dev.yml'), `name: dev\nvariables:\n  - name: url\n    value: https://dev.matecat.com\n    disabled: false\n`);

      const vars = await loadEnvironment(tempDir, 'dev');
      expect(vars.size).toBe(1);
      expect(vars.get('url')).toBe('https://dev.matecat.com');
    });

    it('leaves a .yml secret with no value key unbound', async () => {
      // `.yml` stores a secret as `secret: true` with no `value` key, because the
      // value lives outside the file. Binding the name to '' would resolve
      // `{{token}}` to nothing and suppress the unresolved-variable warning.
      const envDir = join(tempDir, 'environments');
      await fs.mkdir(envDir, { recursive: true });
      await fs.writeFile(join(envDir, 'dev.yml'), `name: dev\nvariables:\n  - name: url\n    value: https://dev.matecat.com\n  - name: token\n    secret: true\n`);

      const vars = await loadEnvironment(tempDir, 'dev');
      expect(vars.size).toBe(1);
      expect(vars.has('token')).toBe(false);
      expect(vars.get('url')).toBe('https://dev.matecat.com');
    });

    it('leaves a .yml secret whose value is an empty string unbound', async () => {
      const envDir = join(tempDir, 'environments');
      await fs.mkdir(envDir, { recursive: true });
      await fs.writeFile(join(envDir, 'dev.yml'), `name: dev\nvariables:\n  - name: token\n    value: ''\n    secret: true\n`);

      const vars = await loadEnvironment(tempDir, 'dev');
      expect(vars.size).toBe(0);
    });

    it('binds a .yml secret that does carry a value', async () => {
      // The file wins: a secret written with a value is bound to that value.
      const envDir = join(tempDir, 'environments');
      await fs.mkdir(envDir, { recursive: true });
      await fs.writeFile(join(envDir, 'dev.yml'), `name: dev\nvariables:\n  - name: token\n    value: on-disk\n    secret: true\n`);

      const vars = await loadEnvironment(tempDir, 'dev');
      expect(vars.get('token')).toBe('on-disk');
    });

    it('still binds a NON-secret variable with no value to an empty string', async () => {
      // The change is scoped to secrets: for a plain variable an absent value is
      // a declared-but-empty value, not a value withheld by the format.
      const envDir = join(tempDir, 'environments');
      await fs.mkdir(envDir, { recursive: true });
      await fs.writeFile(join(envDir, 'dev.yml'), `name: dev\nvariables:\n  - name: blank\n`);

      const vars = await loadEnvironment(tempDir, 'dev');
      expect(vars.get('blank')).toBe('');
    });

    it('refuses an environment with no file, saying where it looked', async () => {
      await expect(loadEnvironment(tempDir, 'stagin')).rejects.toThrow(
        'Environment "stagin" does not exist: there is no environments/stagin.yml or '
          + `environments/stagin.bru in ${tempDir}`,
      );
    });

    it('refuses it the same way when there is no environments directory', async () => {
      await expect(loadEnvironment('/tmp/no-such-collection-path-xyz', 'dev')).rejects.toThrow(
        /Environment "dev" does not exist/,
      );
    });

    it('should return an empty map when YAML has no variables array', async () => {
      const envDir = join(tempDir, 'environments');
      await fs.mkdir(envDir, { recursive: true });
      await fs.writeFile(join(envDir, 'empty.yml'), `name: empty\n`);

      const vars = await loadEnvironment(tempDir, 'empty');
      expect(vars).toBeInstanceOf(Map);
      expect(vars.size).toBe(0);
    });

    it('should handle numeric values by converting them to strings', async () => {
      const envDir = join(tempDir, 'environments');
      await fs.mkdir(envDir, { recursive: true });
      await fs.writeFile(join(envDir, 'dev.yml'), `name: dev\nvariables:\n  - name: port\n    value: 8080\n  - name: timeout\n    value: 30000\n`);

      const vars = await loadEnvironment(tempDir, 'dev');
      expect(vars.size).toBe(2);
      expect(vars.get('port')).toBe('8080');
      expect(vars.get('timeout')).toBe('30000');
    });

    it('should handle empty string values', async () => {
      const envDir = join(tempDir, 'environments');
      await fs.mkdir(envDir, { recursive: true });
      await fs.writeFile(join(envDir, 'dev.yml'), `name: dev\nvariables:\n  - name: empty-var\n    value: ""\n  - name: another\n    value: ""\n`);

      const vars = await loadEnvironment(tempDir, 'dev');
      expect(vars.size).toBe(2);
      expect(vars.get('empty-var')).toBe('');
      expect(vars.get('another')).toBe('');
    });

    it('should handle variables with no value field gracefully', async () => {
      const envDir = join(tempDir, 'environments');
      await fs.mkdir(envDir, { recursive: true });
      await fs.writeFile(join(envDir, 'dev.yml'), `name: dev\nvariables:\n  - name: no-value-var\n  - name: with-value\n    value: hello\n`);

      const vars = await loadEnvironment(tempDir, 'dev');
      expect(vars.get('no-value-var')).toBe('');
      expect(vars.get('with-value')).toBe('hello');
    });

    describe('a file that is there but cannot be used', () => {
      const write = async (file: string, content: string) => {
        const envDir = join(tempDir, 'environments');
        await fs.mkdir(envDir, { recursive: true });
        await fs.writeFile(join(envDir, file), content);
      };

      it('refuses malformed YAML, naming the file and the position', async () => {
        await write('broken.yml', 'variables:\n  - name: token\n    value: "abc" def\n');

        await expect(loadEnvironment(tempDir, 'broken')).rejects.toThrow(
          'Environment "broken" could not be loaded: environments/broken.yml is not valid YAML '
            + '(UNEXPECTED_TOKEN at line 3, column 18)',
        );
      });

      // The library puts part of the source in its message for both of these.
      it.each([
        ['an alias', '*hunter2', 'is not valid YAML'],
        ['a block header', '|hunter2', 'is not valid YAML (UNEXPECTED_TOKEN at line 3, column 13)'],
      ])('does not repeat a value read as %s', async (_label, value, expected) => {
        await write('broken.yml', `variables:\n  - name: password\n    value: ${value}\n`);

        const error = await loadEnvironment(tempDir, 'broken').catch((e: Error) => e);
        expect((error as Error).message).toContain(expected);
        expect((error as Error).message).not.toContain('hunter2');
      });

      it('prints no line of the file as a warning', async () => {
        const warn = jest.spyOn(process, 'emitWarning').mockImplementation(() => {});
        try {
          await write('dev.yml', 'variables:\n  - name: password\n    value: !hunter2 x\n');
          expect((await loadEnvironment(tempDir, 'dev')).get('password')).toBe('x');
          expect(warn).not.toHaveBeenCalled();
        } finally {
          warn.mockRestore();
        }
      });

      it.each([
        ['a mapping', 'variables:\n  token: abc\n'],
        ['a string', 'variables: token\n'],
        ['an empty string', 'variables: ""\n'],
        ['a number', 'variables: 5\n'],
        ['a boolean', 'variables: false\n'],
      ])('refuses variables written as %s', async (_label, content) => {
        await write('dev.yml', content);
        await expect(loadEnvironment(tempDir, 'dev')).rejects.toThrow(/"variables" is not a list/);
      });

      it.each([
        ['a list', '- name: token\n  value: abc\n'],
        ['plain text', 'token=abc\n'],
      ])('refuses a file that holds %s', async (_label, content) => {
        await write('dev.yml', content);
        await expect(loadEnvironment(tempDir, 'dev')).rejects.toThrow(/does not hold an environment/);
      });

      it.each([
        ['an empty file', ''],
        ['a null list', 'name: dev\nvariables:\n'],
        ['an empty mapping', 'variables: {}\n'],
      ])('reads %s as no variables', async (_label, content) => {
        await write('dev.yml', content);
        expect((await loadEnvironment(tempDir, 'dev')).size).toBe(0);
      });

      // A directory in place of the file fails to read with a code that is not
      // "absent", on every system and for every user.
      it.each(['yml', 'bru'])('refuses a .%s file it cannot read', async (ext) => {
        await fs.mkdir(join(tempDir, 'environments', `dev.${ext}`), { recursive: true });
        await expect(loadEnvironment(tempDir, 'dev')).rejects.toThrow(
          `Environment "dev" could not be loaded: environments/dev.${ext} could not be read (EISDIR)`,
        );
      });

      it('does not fall back to the .bru file when the .yml cannot be read', async () => {
        await write('dev.bru', 'vars {\n  token: abc\n}\n');
        await fs.mkdir(join(tempDir, 'environments', 'dev.yml'));
        await expect(loadEnvironment(tempDir, 'dev')).rejects.toThrow(/dev\.yml could not be read/);
      });

      it('reads a path that runs through a file as an absent environment', async () => {
        await fs.writeFile(join(tempDir, 'environments'), '');
        await expect(loadEnvironment(tempDir, 'dev')).rejects.toThrow(/does not exist/);
      });
    });

    // The value sits next to the missing name, so the message must not carry it.
    it.each([
      ['null', '- null'],
      ['plain text', '- hunter2'],
      ['a mapping without a name', '- token: hunter2'],
      ['a value without a name', '- value: hunter2'],
      ['a name that is a number', '- name: 123\n    value: hunter2'],
    ])('refuses an entry that is %s', async (_label, entry) => {
      await fs.mkdir(join(tempDir, 'environments'), { recursive: true });
      await fs.writeFile(
        join(tempDir, 'environments', 'dev.yml'),
        `name: dev\nvariables:\n  - name: good\n    value: yes\n  ${entry}\n`,
      );

      await expect(loadEnvironment(tempDir, 'dev')).rejects.toThrow(
        /^Environment "dev" could not be loaded: environments\/dev\.yml cannot be used: entry 2 of its "variables" has no text "name"\. No request was sent with it, because its variables would have gone out as literal {{name}} text\.$/,
      );
    });

    it('ignores a disabled entry, with or without a name', async () => {
      await fs.mkdir(join(tempDir, 'environments'), { recursive: true });
      await fs.writeFile(
        join(tempDir, 'environments', 'dev.yml'),
        'variables:\n  - value: x\n    disabled: true\n  - name: good\n    value: yes\n',
      );

      expect([...await loadEnvironment(tempDir, 'dev')]).toEqual([['good', 'yes']]);
    });

    it('accepts the empty name Bruno writes for a row left unnamed', async () => {
      await fs.mkdir(join(tempDir, 'environments'), { recursive: true });
      await fs.writeFile(
        join(tempDir, 'environments', 'dev.yml'),
        "variables:\n  - name: ''\n    value: ''\n  - name: good\n    value: yes\n",
      );

      expect((await loadEnvironment(tempDir, 'dev')).get('good')).toBe('yes');
    });
  });

  describe('loadEnvironment — native .bru format', () => {
    it('should load variables from a native .bru environment file when no .yml exists', async () => {
      const envDir = join(tempDir, 'environments');
      await fs.mkdir(envDir, { recursive: true });
      await fs.writeFile(
        join(envDir, 'dev.bru'),
        `vars {\n  base_url: https://api.example.com\n  api_key: secret123\n}\n`,
      );

      const vars = await loadEnvironment(tempDir, 'dev');
      expect(vars).toBeInstanceOf(Map);
      expect(vars.size).toBe(2);
      expect(vars.get('base_url')).toBe('https://api.example.com');
      expect(vars.get('api_key')).toBe('secret123');
    });

    it('should skip disabled (~-prefixed) variables in a .bru environment', async () => {
      const envDir = join(tempDir, 'environments');
      await fs.mkdir(envDir, { recursive: true });
      await fs.writeFile(
        join(envDir, 'dev.bru'),
        `vars {\n  base_url: https://api.example.com\n  ~disabled_var: old_value\n}\n`,
      );

      const vars = await loadEnvironment(tempDir, 'dev');
      expect(vars.size).toBe(1);
      expect(vars.has('base_url')).toBe(true);
      expect(vars.has('disabled_var')).toBe(false);
    });

    it('leaves a valueless secret unbound rather than binding it to an empty string', async () => {
      // The serializer drops a secret's value, so this fixture round-trips to a
      // `vars:secret [...]` entry carrying the NAME only — which is the point.
      // Binding the name to '' would make it indistinguishable from a resolved
      // empty value: `{{apiKey}}` would expand to nothing, go out on the wire,
      // and be reported as resolved. Unbound keeps it diagnosable.
      const envDir = join(tempDir, 'environments');
      await fs.mkdir(envDir, { recursive: true });
      const content = generateBruEnvironmentFull([
        { name: 'apiKey', value: 's3cret', secret: true },
        { name: 'plain', value: 'visible' },
      ]);
      await fs.writeFile(join(envDir, 'prod.bru'), content);

      const vars = await loadEnvironment(tempDir, 'prod');
      expect(vars.size).toBe(1);
      expect(vars.has('apiKey')).toBe(false);
      expect(vars.get('plain')).toBe('visible');
    });

    it('binds a .bru secret that does carry a value on disk', async () => {
      // The `vars` block wins over the assumption that secrets are never
      // value-bearing: a name listed there with a value is bound to it, even
      // when the file also flags it secret.
      const envDir = join(tempDir, 'environments');
      await fs.mkdir(envDir, { recursive: true });
      await fs.writeFile(
        join(envDir, 'prod.bru'),
        `vars {\n  token: on-disk\n}\nvars:secret [\n  other\n]\n`,
      );

      const vars = await loadEnvironment(tempDir, 'prod');
      expect(vars.get('token')).toBe('on-disk');
      expect(vars.has('other')).toBe(false);
    });

    it('should prefer the .yml file when both .yml and .bru exist', async () => {
      const envDir = join(tempDir, 'environments');
      await fs.mkdir(envDir, { recursive: true });
      await fs.writeFile(
        join(envDir, 'dev.yml'),
        `name: dev\nvariables:\n  - name: source\n    value: yml\n`,
      );
      await fs.writeFile(
        join(envDir, 'dev.bru'),
        `vars {\n  source: bru\n  bru_only: present\n}\n`,
      );

      const vars = await loadEnvironment(tempDir, 'dev');
      expect(vars.size).toBe(1);
      expect(vars.get('source')).toBe('yml');
      expect(vars.has('bru_only')).toBe(false);
    });

    it('refuses a malformed .bru file, naming the position and no value', async () => {
      const envDir = join(tempDir, 'environments');
      await fs.mkdir(envDir, { recursive: true });
      await fs.writeFile(join(envDir, 'broken.bru'), 'vars {\n  password: hunter2\n');

      const error = await loadEnvironment(tempDir, 'broken').catch((e: Error) => e);
      expect((error as Error).message).toMatch(
        /^Environment "broken" could not be loaded: environments\/broken\.bru is not a valid \.bru file \(Line \d+, col \d+/,
      );
      expect((error as Error).message).not.toContain('hunter2');
    });
  });

  describe('substitute', () => {
    it('should replace {{variable}} placeholders with values', () => {
      const vars = new Map<string, string>([['url', 'https://dev.matecat.com']]);
      const result = substitute('{{url}}/api/v3/test', vars);
      expect(result).toBe('https://dev.matecat.com/api/v3/test');
    });

    it('should replace multiple variables in a single string', () => {
      const vars = new Map<string, string>([['url', 'https://dev.matecat.com'], ['api-key', 'abc123']]);
      const result = substitute('{{url}}/api?key={{api-key}}', vars);
      expect(result).toBe('https://dev.matecat.com/api?key=abc123');
    });

    it('should leave unresolved variables as-is', () => {
      const vars = new Map<string, string>([['url', 'https://x.com']]);
      const result = substitute('{{url}}/{{missing}}', vars);
      expect(result).toBe('https://x.com/{{missing}}');
    });

    it('should return the original string when no variables are provided', () => {
      const vars = new Map<string, string>();
      const result = substitute('{{url}}/api/v3', vars);
      expect(result).toBe('{{url}}/api/v3');
    });

    it('should handle strings with no placeholders', () => {
      const vars = new Map<string, string>([['url', 'https://dev.matecat.com']]);
      const result = substitute('https://literal-url.com/api', vars);
      expect(result).toBe('https://literal-url.com/api');
    });

    it('should handle empty string input', () => {
      const vars = new Map<string, string>([['url', 'https://x.com']]);
      const result = substitute('', vars);
      expect(result).toBe('');
    });

    it('should replace the same variable used multiple times', () => {
      const vars = new Map<string, string>([['host', 'example.com']]);
      const result = substitute('https://{{host}}/api and https://{{host}}/web', vars);
      expect(result).toBe('https://example.com/api and https://example.com/web');
    });

    it('should handle variable names with hyphens and underscores', () => {
      const vars = new Map<string, string>([['api-key', 'key123'], ['base_url', 'https://example.com']]);
      const result = substitute('{{base_url}}/api?key={{api-key}}', vars);
      expect(result).toBe('https://example.com/api?key=key123');
    });

    it('should not perform nested/recursive substitution', () => {
      const vars = new Map<string, string>([['inner', 'world'], ['outer', '{{inner}}']]);
      const result = substitute('hello {{outer}}', vars);
      expect(result).toBe('hello {{inner}}');
    });
  });

  describe('findUnresolvedPlaceholders', () => {
    it('returns an empty array for an empty template', () => {
      expect(findUnresolvedPlaceholders('', new Map())).toEqual([]);
    });

    it('returns an empty array when there are no placeholders', () => {
      expect(findUnresolvedPlaceholders('https://api.test/x', new Map())).toEqual([]);
    });

    it('reports a placeholder that vars cannot resolve', () => {
      expect(findUnresolvedPlaceholders('Bearer {{token}}', new Map())).toEqual(['token']);
    });

    it('does not report a placeholder that vars resolves', () => {
      const vars = new Map([['token', 'abc']]);
      expect(findUnresolvedPlaceholders('Bearer {{token}}', vars)).toEqual([]);
    });

    it('reports only the unresolved names, mixed with resolved ones', () => {
      const vars = new Map([['a', '1']]);
      expect(findUnresolvedPlaceholders('{{a}}/{{b}}/{{c}}', vars)).toEqual(['b', 'c']);
    });

    it('de-duplicates repeated placeholders, preserving first-seen order', () => {
      expect(findUnresolvedPlaceholders('{{b}} {{a}} {{b}} {{a}}', new Map())).toEqual(['b', 'a']);
    });

    it('does not re-flag a resolved value that itself contains a placeholder (single-pass mitigation)', () => {
      // `outer` resolves to a literal that looks like `{{inner}}`. Because
      // detection runs on the ORIGINAL template — not the substituted output —
      // and substitution is single-pass, `inner` is NOT reported as unresolved.
      const vars = new Map([['outer', '{{inner}}']]);
      expect(findUnresolvedPlaceholders('hello {{outer}}', vars)).toEqual([]);
    });
  });
});

describe('generators in templates', () => {
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

  it('substitute expands a generator with no variables in play', () => {
    // The early return used to be `vars.size === 0`, which sent `{{$guid}}`
    // through untouched and put the literal text on the wire.
    expect(substitute('{{$guid}}', new Map())).toMatch(UUID);
  });

  it('substitute expands generators alongside variables', () => {
    const result = substitute('{{host}}/{{$guid}}', new Map([['host', 'api.test']]));
    expect(result.startsWith('api.test/')).toBe(true);
    expect(result.slice('api.test/'.length)).toMatch(UUID);
  });

  it('substitute escapes a generated value when the target is JSON', () => {
    const escaped = substitute('{"t":"{{$randomLoremParagraphs}}"}', new Map(), {
      escapeJSONStrings: true,
    });
    expect(escaped).toContain('\\n');
    expect(escaped).not.toContain('{{$');
    expect(() => JSON.parse(escaped) as unknown).not.toThrow();
  });

  it('leaves a generator that arrives inside a variable value alone', () => {
    // Substitution stays single-pass: a value captured from a response is never
    // re-scanned, so a generator it happens to contain is not run.
    const vars = new Map([['echoed', '{{$guid}}']]);
    expect(substitute('{{echoed}}', vars)).toBe('{{$guid}}');
  });

  it('does not report a generator as an unresolved variable', () => {
    expect(findUnresolvedPlaceholders('{{$guid}}/{{$timestamp}}', new Map())).toEqual([]);
  });

  it('still reports a keyword no generator answers to', () => {
    expect(findUnresolvedPlaceholders('{{$gid}}', new Map())).toEqual(['$gid']);
  });
});
