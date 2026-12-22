import { readdirSync, readFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Must stay aligned with apps/api/jest.config.js (`testRegex: 'test/.*\\.(e2e-)?spec\\.ts$'`).
const API_JEST_TEST_REGEX = /^test\/.*\.(?:e2e-)?spec\.ts$/;

// Unit specs that reference process.env.DATABASE_URL purely as a string fixture (no DB connection).
const NON_POSTGRES_ALLOWLIST = new Set([
  'test/platform-port-mapping.spec.ts',
]);

function walkSpecFiles(apiDir, currentDir, out = []) {
  for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist') continue;
    const fullPath = resolve(currentDir, entry.name);
    if (entry.isDirectory()) {
      walkSpecFiles(apiDir, fullPath, out);
      continue;
    }
    const rel = relative(apiDir, fullPath).replaceAll('\\', '/');
    if (API_JEST_TEST_REGEX.test(rel)) {
      out.push(rel);
    }
  }
  return out;
}

export function isPostgresApiSpec(relPath, content) {
  if (NON_POSTGRES_ALLOWLIST.has(relPath)) return false;
  return (
    /process\.env\.[A-Z0-9_]*DATABASE_URL\b/.test(content) ||
    /process\.env\.RESOURCE_PATROL_DATABASE_TEST\b/.test(content) ||
    /\bnew\s+PrismaClient\s*\(/.test(content)
  );
}

export function partitionApiTests(repoRoot) {
  const apiDir = resolve(repoRoot, 'apps/api');
  const testDir = resolve(apiDir, 'test');
  const all = walkSpecFiles(apiDir, testDir).sort();
  const unit = [];
  const postgres = [];

  for (const rel of all) {
    const content = readFileSync(resolve(apiDir, rel), 'utf8');
    if (isPostgresApiSpec(rel, content)) {
      postgres.push(rel);
    } else {
      unit.push(rel);
    }
  }

  return { all, unit, postgres };
}

export function verifyApiTestPartition(partition) {
  const unitSet = new Set(partition.unit);
  const postgresSet = new Set(partition.postgres);
  const overlap = partition.unit.filter((file) => postgresSet.has(file));
  const missing = partition.all.filter((file) => !unitSet.has(file) && !postgresSet.has(file));
  const extra = [...partition.unit, ...partition.postgres].filter((file) => !partition.all.includes(file));
  if (overlap.length || missing.length || extra.length || partition.all.length === 0) {
    throw new Error(
      `Invalid API test partition: total=${partition.all.length}, overlap=${overlap.length}, missing=${missing.length}, extra=${extra.length}`,
    );
  }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
  const args = process.argv.slice(2);
  const modeArg = args.find((arg) => arg.startsWith('--mode='));
  const mode = modeArg ? modeArg.slice('--mode='.length) : 'verify-partition';
  const asJson = args.includes('--json');

  const partition = partitionApiTests(repoRoot);
  verifyApiTestPartition(partition);

  if (mode === 'verify-partition') {
    if (asJson) {
      process.stdout.write(`${JSON.stringify({
        total: partition.all.length,
        unit: partition.unit.length,
        postgres: partition.postgres.length,
      })}\n`);
    } else {
      process.stdout.write(
        `API test partition valid: ${partition.all.length} total = ${partition.unit.length} unit + ${partition.postgres.length} postgres (disjoint & exhaustive).\n`,
      );
    }
    process.exit(0);
  }

  if (mode !== 'unit' && mode !== 'postgres') {
    console.error(`Unsupported --mode=${mode}. Expected unit, postgres, or verify-partition.`);
    process.exit(2);
  }

  const selected = partition[mode];
  if (asJson) {
    process.stdout.write(`${JSON.stringify(selected, null, 2)}\n`);
  } else {
    process.stdout.write(`${selected.join('\n')}\n`);
  }
}
