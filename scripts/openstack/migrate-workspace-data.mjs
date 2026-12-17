#!/usr/bin/env node
/**
 * Cross-workspace OpenStack data migration CLI entry point.
 *
 * Uses the compiled apps/api/dist/apps/api/src/migration/cli.js when available,
 * and falls back to running apps/api/src/migration/cli.ts through tsx when
 * executing directly from a source checkout.
 */
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDir, '../..');
const compiledCliPath = resolve(repoRoot, 'apps/api/dist/apps/api/src/migration/cli.js');
const sourceCliPath = resolve(repoRoot, 'apps/api/src/migration/cli.ts');
const tsxBinPath = resolve(repoRoot, 'apps/api/node_modules/.bin/tsx');
const cliArgs = process.argv.slice(2);

if (existsSync(compiledCliPath)) {
  const mod = await import(pathToFileURL(compiledCliPath).href);
  const exitCode = await mod.runMigrationCli(cliArgs);
  process.exit(typeof exitCode === 'number' ? exitCode : 0);
}

if (existsSync(tsxBinPath)) {
  const child = spawnSync(tsxBinPath, [sourceCliPath, ...cliArgs], {
    cwd: repoRoot,
    stdio: 'inherit',
    env: process.env,
  });
  process.exit(child.status ?? 1);
}

const fallback = spawnSync(
  'pnpm',
  ['--filter', '@aliyun-cyber-range/api', 'exec', 'tsx', sourceCliPath, ...cliArgs],
  {
    cwd: repoRoot,
    stdio: 'inherit',
    env: process.env,
  },
);
process.exit(fallback.status ?? 1);
