import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Prisma } from '@aliyun-cyber-range/database';
import { runInSystemCloudWorkspaceScope } from '../src/auth/cloud-workspace-scope';
import { PrismaService } from '../src/database/prisma.service';

const databaseUrl = process.env.R05_CREATOR_PROVENANCE_TEST_DATABASE_URL;
const models = ['PlatformImageAsset', 'RangeTemplate', 'RangeInstance', 'ImageImportJob', 'PackedImageArtifact', 'SingleInstanceBatch'] as const;
type Model = typeof models[number];
const createdAt = new Date('2026-07-01T00:00:00.000Z');
const quote = (name: string) => `"${name.replace(/"/g, '""')}"`;
const jsonFields = new Set(['variableSchema', 'outputSchema', 'sourceDiskIds']);

(databaseUrl ? describe : describe.skip)('R0.5 creator migration on isolated PostgreSQL', () => {
  let db: PrismaService;
  const schema = `r05_provenance_${randomUUID().replace(/-/g, '')}`;
  let schemaCreated = false;
  const run = <T>(work: (tx: Prisma.TransactionClient) => Promise<T>) => runInSystemCloudWorkspaceScope(() =>
    db.$transaction(async tx => {
      await tx.$executeRawUnsafe(`SET LOCAL search_path TO ${quote(schema)}`);
      return work(tx);
    }));

  async function insert(tx: Prisma.TransactionClient, model: Model, id: string, creatorUserId?: string) {
    const fixtures: Record<Model, Record<string, unknown>> = {
      SingleInstanceBatch: { name: '批次', createdBy: 'admin', platformImageAssetId: 'asset', imageId: 'img', imageDisplayName: 'image', cpu: 1, memory: 2, systemDiskSize: 40, quantity: 2 },
      PlatformImageAsset: { accountScopeKey: 'account', regionId: 'cn-hangzhou', sourceScope: 'custom', imageId: `m-${id}`, displayName: 'Original image' },
      RangeTemplate: { name: 'Original template', createdBy: 'admin', slug: id, version: 'v1', modulePathOrRef: 'fixture', variableSchema: '{}', outputSchema: '{}' },
      RangeInstance: { name: 'Original instance', createdBy: 'admin' },
      ImageImportJob: { cloudAccountContextId: 'original-context', displayName: 'Original import', osType: 'linux', architecture: 'x86_64',
        bootMode: 'BIOS', imageFormat: 'qcow2', systemDiskSize: 40, sourceFileName: 'fixture.qcow2', sourceContentType: 'application/octet-stream',
        sourceSizeBytes: '4096', objectKey: id, uploadExpiresAt: new Date('2099-01-01') },
      PackedImageArtifact: { cloudAccountContextId: 'original-context', cloudAccountUid: 'account', regionId: 'cn-hangzhou',
        sourceRangeInstanceId: 'source-instance', sourceHostKey: 'host', sourceInstanceId: 'i-original', sourceDiskIds: '["d-original"]' },
    };
    const data = { id, cloudWorkspaceId: 'original-workspace', ownerUserId: 'original-owner', createdAt, updatedAt: createdAt,
      ...fixtures[model], ...(creatorUserId === undefined ? {} : { creatorUserId }) };
    const fields = Object.keys(data);
    await tx.$executeRawUnsafe(`INSERT INTO ${quote(model)} (${fields.map(quote).join(', ')}) VALUES (${fields
      .map((field, index) => `$${index + 1}${jsonFields.has(field) ? '::jsonb' : ''}`).join(', ')})`, ...Object.values(data));
  }

  beforeAll(async () => {
    db = new PrismaService({ datasources: { db: { url: databaseUrl! } } });
    const [{ sourceSchema }] = await runInSystemCloudWorkspaceScope(() => db.$queryRawUnsafe<Array<{ sourceSchema: string }>>('SELECT current_schema() AS "sourceSchema"'));
    await runInSystemCloudWorkspaceScope(() => db.$executeRawUnsafe(`CREATE SCHEMA ${quote(schema)}`));
    schemaCreated = true;
    await run(async tx => {
      for (const model of models) {
        // LIKE copies actual column/default/check contracts, while foreign keys remain in the source schema.
        await tx.$executeRawUnsafe(`CREATE TABLE ${quote(model)} (LIKE ${quote(sourceSchema)}.${quote(model)} INCLUDING DEFAULTS INCLUDING CONSTRAINTS)`);
        await tx.$executeRawUnsafe(`ALTER TABLE ${quote(model)} DROP COLUMN "creatorUserId"`);
        await insert(tx, model, 'legacy');
      }
      const migration = readFileSync(resolve(__dirname, '../../../packages/database/prisma/migrations/20261115030000_resource_creator_provenance/migration.sql'), 'utf8');
      const functionStart = migration.indexOf('CREATE FUNCTION ');
      const functionEnd = migration.indexOf('$$;', functionStart) + 3;
      expect(functionStart).toBeGreaterThan(0);
      expect(functionEnd).toBeGreaterThan(functionStart);
      for (const statement of migration.slice(0, functionStart).replace(/^--.*$/gm, '').split(';').filter(value => value.trim())) await tx.$executeRawUnsafe(statement);
      await tx.$executeRawUnsafe(migration.slice(functionStart, functionEnd));
      for (const statement of migration.slice(functionEnd).replace(/^--.*$/gm, '').split(';').filter(value => value.trim())) await tx.$executeRawUnsafe(statement);
      const batchMigration = readFileSync(resolve(__dirname, '../../../packages/database/prisma/migrations/20261120010000_single_batch_creator/migration.sql'), 'utf8');
      for (const statement of batchMigration.split(';').filter(value => value.trim())) await tx.$executeRawUnsafe(statement);
      for (const model of models) await insert(tx, model, 'new', 'authenticated-initiator');
    });
  });

  afterAll(async () => {
    if (schemaCreated) await runInSystemCloudWorkspaceScope(() => db.$executeRawUnsafe(`DROP SCHEMA ${quote(schema)} CASCADE`));
    await db?.$disconnect();
  });

  it.each(models)('preserves historical identity/owner and unknown creator on %s', async model => {
    const [row] = await run(tx => tx.$queryRawUnsafe<Array<Record<string, unknown>>>(`SELECT * FROM ${quote(model)} WHERE id = 'legacy'`));
    expect(row).toMatchObject({ id: 'legacy', cloudWorkspaceId: 'original-workspace', ownerUserId: 'original-owner', creatorUserId: null, createdAt });
    if (model === 'RangeTemplate' || model === 'RangeInstance') expect(row.createdBy).toBe('admin');
    await expect(run(tx => tx.$executeRawUnsafe(`UPDATE ${quote(model)} SET "creatorUserId" = 'later-admin' WHERE id = 'legacy'`)))
      .rejects.toThrow('Resource creator identity is immutable');
    const [after] = await run(tx => tx.$queryRawUnsafe<Array<Record<string, unknown>>>(`SELECT * FROM ${quote(model)} WHERE id = 'legacy'`));
    expect(after).toEqual(row);
  });

  it.each(models)('keeps the initiating creator through ordinary updates and rejects reassignment on %s', async model => {
    await run(tx => tx.$executeRawUnsafe(`UPDATE ${quote(model)} SET "updatedAt" = NOW(), "creatorUserId" = 'authenticated-initiator' WHERE id = 'new'`));
    await expect(run(tx => tx.$executeRawUnsafe(`UPDATE ${quote(model)} SET "creatorUserId" = 'later-admin' WHERE id = 'new'`)))
      .rejects.toThrow('Resource creator identity is immutable');
    await expect(run(tx => tx.$executeRawUnsafe(`UPDATE ${quote(model)} SET "creatorUserId" = NULL WHERE id = 'new'`)))
      .rejects.toThrow('Resource creator identity is immutable');
    const [row] = await run(tx => tx.$queryRawUnsafe<Array<Record<string, unknown>>>(`SELECT * FROM ${quote(model)} WHERE id = 'new'`));
    expect(row).toMatchObject({ id: 'new', cloudWorkspaceId: 'original-workspace', ownerUserId: 'original-owner', creatorUserId: 'authenticated-initiator', createdAt });
  });
});
