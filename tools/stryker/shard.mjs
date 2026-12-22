// Prints the src/ files one job of the full mutation run takes, comma-separated for
// --mutate: `node tools/stryker/shard.mjs 1 4` is the first of four. The largest files are
// dealt first, each to the lightest shard, so that the jobs end at about the same time.
import { execFileSync } from 'node:child_process';
import { statSync } from 'node:fs';

const [index, total] = process.argv.slice(2).map(Number);
if (!Number.isInteger(index) || !Number.isInteger(total) || index < 1 || index > total) {
  console.error('usage: shard.mjs <index from 1> <total>');
  process.exit(2);
}

const files = execFileSync('git', ['ls-files', '-z', 'src/*.ts'], { encoding: 'utf8' })
  .split('\0')
  // The entry point is left out in stryker.config.mjs; a declaration file holds no code.
  .filter((file) => file && file !== 'src/index.ts' && !file.endsWith('.d.ts'))
  .map((file) => ({ file, size: statSync(file).size }))
  .sort((a, b) => b.size - a.size || (a.file < b.file ? -1 : 1));

const shards = Array.from({ length: total }, () => ({ size: 0, files: [] }));
for (const { file, size } of files) {
  const lightest = shards.reduce((min, shard) => (shard.size < min.size ? shard : min));
  lightest.files.push(file);
  lightest.size += size;
}
console.log(shards[index - 1].files.join(','));
