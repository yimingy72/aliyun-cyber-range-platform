import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { partitionApiTests, verifyApiTestPartition } from './select-api-tests.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const args = process.argv.slice(2);

const modeArg = args.find((arg) => arg.startsWith('--mode='));
const mode = modeArg ? modeArg.slice('--mode='.length) : '';
const maxWorkersArg = args.find((arg) => arg.startsWith('--max-workers='));
const dryRun = args.includes('--dry-run');

if (mode !== 'unit' && mode !== 'postgres') {
  console.error('Usage: node scripts/ci/run-api-jest.mjs --mode=<unit|postgres> [--max-workers=50%] [--dry-run]');
  process.exit(2);
}

const partition = partitionApiTests(repoRoot);
verifyApiTestPartition(partition);

const selected = partition[mode];
if (selected.length === 0) {
  console.error(`No API tests selected for mode=${mode}`);
  process.exit(1);
}

const jestArgs = ['--filter', '@aliyun-cyber-range/api', 'exec', 'jest', '--runTestsByPath', '--forceExit'];
if (mode === 'postgres') {
  jestArgs.push('--runInBand');
} else {
  const maxWorkers = maxWorkersArg ? maxWorkersArg.slice('--max-workers='.length) : '50%';
  jestArgs.push(`--maxWorkers=${maxWorkers}`);
}
jestArgs.push(...selected);

console.log(
  `[run-api-jest] mode=${mode} suites=${selected.length}/${partition.all.length} (${mode === 'postgres' ? 'serial --runInBand' : `parallel --maxWorkers=${maxWorkersArg ? maxWorkersArg.slice('--max-workers='.length) : '50%'}`})`,
);

if (dryRun) {
  console.log(`[run-api-jest] dry-run command: pnpm ${jestArgs.slice(0, 8).join(' ')} <${selected.length} test files>`);
  process.exit(0);
}

const result = spawnSync('pnpm', jestArgs, {
  cwd: repoRoot,
  stdio: 'inherit',
  env: process.env,
});

if (result.error) {
  console.error(result.error);
  process.exit(1);
}

process.exit(result.status ?? 1);
