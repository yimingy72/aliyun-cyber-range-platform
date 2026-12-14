import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

import { PrismaClient } from '@aliyun-cyber-range/database/generated/client';

import type { ImageMappingFile, MigrationConflictMode, WorkspaceMigrationReport } from './types';
import { WorkspaceMigrationService, type MigrationPrismaClient } from './workspace-migration.service';

export type ParsedMigrationCliArgs = {
  help: boolean;
  generateMappingTemplate: boolean;
  sourceWorkspaceId: string;
  targetWorkspaceId: string;
  imageMappingPath?: string;
  outputPath?: string;
  previousReportPath?: string;
  dryRun: boolean;
  strict: boolean;
  onConflict: MigrationConflictMode;
  localAttachmentRoot?: string;
  copyLocalAttachments: boolean;
  targetRegionId?: string;
  targetZoneId?: string;
  targetOwnerUserId?: string;
  targetRegistryUrl?: string;
};

export function parseMigrationCliArgs(argv: readonly string[]): ParsedMigrationCliArgs {
  const result: ParsedMigrationCliArgs = {
    help: false,
    generateMappingTemplate: false,
    sourceWorkspaceId: '',
    targetWorkspaceId: '',
    dryRun: false,
    strict: true,
    onConflict: 'skip',
    copyLocalAttachments: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    switch (arg) {
      case '-h':
      case '--help':
        result.help = true;
        break;
      case '--generate-mapping-template':
        result.generateMappingTemplate = true;
        break;
      case '--source-workspace':
        result.sourceWorkspaceId = argv[++i] ?? '';
        break;
      case '--target-workspace':
        result.targetWorkspaceId = argv[++i] ?? '';
        break;
      case '--image-mapping':
        result.imageMappingPath = argv[++i] ?? '';
        break;
      case '--output':
      case '--report':
        result.outputPath = argv[++i] ?? '';
        break;
      case '--previous-report':
        result.previousReportPath = argv[++i] ?? '';
        break;
      case '--dry-run':
        result.dryRun = true;
        break;
      case '--strict':
        result.strict = true;
        break;
      case '--no-strict':
        result.strict = false;
        break;
      case '--on-conflict': {
        const val = argv[++i] ?? '';
        if (val !== 'skip' && val !== 'error') {
          throw new Error(`Invalid --on-conflict value: "${val}" (expected "skip" or "error")`);
        }
        result.onConflict = val;
        break;
      }
      case '--local-attachment-root':
        result.localAttachmentRoot = argv[++i] ?? '';
        break;
      case '--copy-local-attachments':
        result.copyLocalAttachments = true;
        break;
      case '--target-region':
        result.targetRegionId = argv[++i] ?? '';
        break;
      case '--target-zone':
        result.targetZoneId = argv[++i] ?? '';
        break;
      case '--target-owner-user-id':
        result.targetOwnerUserId = argv[++i] ?? '';
        break;
      case '--target-registry-url':
        result.targetRegistryUrl = argv[++i] ?? '';
        break;
      default:
        throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }

  return result;
}

export function formatCliUsage(): string {
  return [
    'Usage:',
    '  # 1) Scan source workspace and generate image-mapping.template.json',
    '  node scripts/openstack/migrate-workspace-data.mjs \\',
    '    --source-workspace <srcWorkspaceId> \\',
    '    --generate-mapping-template \\',
    '    --output ./image-mapping.template.json',
    '',
    '  # 2) Dry-run cross-workspace migration (zero DB writes)',
    '  node scripts/openstack/migrate-workspace-data.mjs \\',
    '    --source-workspace <srcWorkspaceId> \\',
    '    --target-workspace <openstackWorkspaceId> \\',
    '    --image-mapping ./image-mapping.json \\',
    '    --dry-run \\',
    '    --report ./migration-dry-run-report.json',
    '',
    '  # 3) Execute idempotent migration',
    '  node scripts/openstack/migrate-workspace-data.mjs \\',
    '    --source-workspace <srcWorkspaceId> \\',
    '    --target-workspace <openstackWorkspaceId> \\',
    '    --image-mapping ./image-mapping.json \\',
    '    --on-conflict skip \\',
    '    --report ./migration-report.json',
    '',
    'Options:',
    '  --source-workspace <id>        Source workspace ID (Alibaba/Tencent Cloud, read-only during migration)',
    '  --target-workspace <id>        Target writable OpenStack workspace ID',
    '  --generate-mapping-template    Scan source workspace references and emit mapping template JSON',
    '  --image-mapping <path>         Path to image-mapping.json',
    '  --output, --report <path>      Output file path for template or migration-report.json',
    '  --previous-report <path>       Optional prior migration-report.json to seed ID mappings',
    '  --dry-run                      Preview & validate without writing to database or filesystem',
    '  --strict / --no-strict         Fail if any VM/container image ID is unmapped (default: --strict)',
    '  --on-conflict <skip|error>     Handling for already-migrated entities (default: skip)',
    '  --local-attachment-root <dir>  Local attachment storage root (for TEACHING_ATTACHMENT_STORAGE=local)',
    '  --copy-local-attachments       Copy verified local attachment blobs to target workspace namespace',
    '  --target-region <regionId>     Override target OpenStack regionId',
    '  --target-zone <zoneId>         Override target OpenStack availability zone',
    '  --target-owner-user-id <id>    Optional platform manager or target-workspace owner userId for migrated assets/templates',
    '  --target-registry-url <url>    Optional built-in OCI Registry base URL (http:// or https://)',
    '  -h, --help                     Show help',
  ].join('\n');
}

async function readJsonFile<T>(filePath: string): Promise<T> {
  const raw = await readFile(resolve(filePath), 'utf8');
  return JSON.parse(raw) as T;
}

async function writeJsonFile(filePath: string, data: unknown): Promise<string> {
  const abs = resolve(filePath);
  await mkdir(dirname(abs), { recursive: true });
  await writeFile(abs, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  return abs;
}

export async function runMigrationCli(
  argv: readonly string[],
  deps?: {
    prisma?: MigrationPrismaClient;
    stdout?: (line: string) => void;
    stderr?: (line: string) => void;
  },
): Promise<number> {
  const stdout = deps?.stdout ?? ((line: string) => process.stdout.write(`${line}\n`));
  const stderr = deps?.stderr ?? ((line: string) => process.stderr.write(`${line}\n`));

  let parsed: ParsedMigrationCliArgs;
  try {
    parsed = parseMigrationCliArgs(argv);
  } catch (error) {
    stderr(error instanceof Error ? error.message : String(error));
    stderr(formatCliUsage());
    return 1;
  }

  if (parsed.help) {
    stdout(formatCliUsage());
    return 0;
  }

  if (!parsed.sourceWorkspaceId) {
    stderr('Error: --source-workspace is required.');
    return 1;
  }

  const ownedPrisma = deps?.prisma ? null : new PrismaClient();
  const prisma = (deps?.prisma ?? ownedPrisma) as MigrationPrismaClient;
  const service = new WorkspaceMigrationService(prisma);

  try {
    if (parsed.generateMappingTemplate) {
      const result = await service.generateMappingTemplate(parsed.sourceWorkspaceId);
      if (parsed.outputPath) {
        const written = await writeJsonFile(parsed.outputPath, result.mappingTemplate);
        stdout(`Generated image mapping template: ${written}`);
        stdout(
          `Scanned VM images: ${result.references.vmImages.length}, container images: ${result.references.containerImages.length}, instance types: ${result.references.instanceTypes.length}`,
        );
      } else {
        stdout(JSON.stringify(result, null, 2));
      }
      return 0;
    }

    if (!parsed.targetWorkspaceId) {
      stderr('Error: --target-workspace is required when not using --generate-mapping-template.');
      return 1;
    }

    const imageMapping = parsed.imageMappingPath
      ? await readJsonFile<ImageMappingFile>(parsed.imageMappingPath)
      : undefined;
    const previousReport = parsed.previousReportPath
      ? await readJsonFile<WorkspaceMigrationReport>(parsed.previousReportPath)
      : undefined;

    const report = await service.migrateWorkspace({
      sourceWorkspaceId: parsed.sourceWorkspaceId,
      targetWorkspaceId: parsed.targetWorkspaceId,
      imageMapping,
      dryRun: parsed.dryRun,
      strict: parsed.strict,
      onConflict: parsed.onConflict,
      previousReport,
      localAttachmentRoot: parsed.localAttachmentRoot,
      copyLocalAttachments: parsed.copyLocalAttachments,
      targetRegionId: parsed.targetRegionId,
      targetZoneId: parsed.targetZoneId,
      targetOwnerUserId: parsed.targetOwnerUserId,
      targetRegistryUrl: parsed.targetRegistryUrl,
    });

    if (parsed.outputPath) {
      const written = await writeJsonFile(parsed.outputPath, report);
      stdout(`Migration report written to: ${written}`);
    } else {
      stdout(JSON.stringify(report, null, 2));
    }

    if (!report.readyToExecute) {
      stderr(`Migration preflight found ${report.errors.length} error(s): ${report.errors.join(' | ')}`);
      return 2;
    }
    return 0;
  } catch (error) {
    stderr(error instanceof Error ? error.message : String(error));
    return 1;
  } finally {
    if (ownedPrisma) {
      await ownedPrisma.$disconnect().catch(() => undefined);
    }
  }
}

const isDirectExecution =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  process.argv[1] !== undefined &&
  /(?:^|[\\/])cli\.(?:ts|js|mjs|cjs)$/.test(process.argv[1]);

if (isDirectExecution) {
  runMigrationCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
