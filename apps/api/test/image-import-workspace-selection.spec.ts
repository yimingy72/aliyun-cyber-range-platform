import 'reflect-metadata';

import { BadRequestException, NotFoundException, ValidationPipe } from '@nestjs/common';

import { CloudAccountContextsService } from '../src/admin/cloud-account-contexts.service';
import { CreateImageImportDto } from '../src/admin/dto/image-import.dto';
import { ImageImportsService } from '../src/admin/image-imports.service';
import { runInCloudWorkspace, runInSystemCloudWorkspaceScope } from '../src/auth/cloud-workspace-scope';
import { PrismaService } from '../src/database/prisma.service';
import { createMemoryAdminRepository } from './support/create-memory-admin-repository';

const user = { id: 'author-a', username: 'author-a', role: 'user' as const };
const scopeA = { cloudWorkspaceId: 'workspace-a', provider: 'alibaba_cloud' as const, accountUid: 'account-a' };
const input: CreateImageImportDto = {
  displayName: 'Scoped import', osType: 'linux', architecture: 'x86_64', bootMode: 'BIOS',
  imageFormat: 'qcow2', systemDiskSize: 40, sourceFileName: 'image.qcow2', sourceSizeBytes: 4096,
};

function fixture(activeContextId: string | null = 'context-a') {
  const spaces = new Map([
    ['workspace-a', { id: 'workspace-a', activeCloudAccountContextId: activeContextId, archivedAt: null }],
    ['workspace-b', { id: 'workspace-b', activeCloudAccountContextId: 'context-b', archivedAt: null }],
  ]);
  const baseContext = {
    provider: 'alibaba_cloud' as const, regionId: 'cn-hangzhou', zoneId: 'cn-hangzhou-h',
    accessKeyId: 'mock-access-key', accessKeySecret: 'mock-access-secret',
    status: 'ready' as const, bucketStatus: 'ready',
  };
  const contexts = new Map([
    ['context-a', { ...baseContext, id: 'context-a', cloudWorkspaceId: 'workspace-a', accountUid: 'account-a', imageImportBucket: 'mock-bucket-a', isActive: false }],
    ['context-b', { ...baseContext, id: 'context-b', cloudWorkspaceId: 'workspace-b', accountUid: 'account-b', imageImportBucket: 'mock-bucket-b', isActive: true }],
  ]);
  const db = {
    cloudWorkspace: { findUnique: jest.fn(async ({ where }: { where: { id: string } }) => spaces.get(where.id) ?? null) },
    cloudAccountContext: { findUnique: jest.fn(async ({ where }: { where: { id: string } }) => contexts.get(where.id) ?? null) },
    imageImportJob: { create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => ({ id: 'mock-import-job', ...data })) },
  };
  const prisma = db as unknown as PrismaService;
  const contextService = new CloudAccountContextsService(prisma);
  const getCredentials = jest.spyOn(contextService, 'getCredentials');
  const service = new ImageImportsService(createMemoryAdminRepository(), prisma, contextService);
  return { db, service, getCredentials };
}

describe('Image import workspace context selection', () => {
  beforeEach(() => {
    jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected provider request'));
  });
  afterEach(() => {
    expect(globalThis.fetch).not.toHaveBeenCalled();
    jest.restoreAllMocks();
  });

  it('accepts an omitted context ID through the HTTP validation pipe', async () => {
    const pipe = new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true });
    await expect(pipe.transform(input, { type: 'body', metatype: CreateImageImportDto })).resolves.toMatchObject(input);
  });

  it.each([null, '', ' '])('rejects an explicit invalid context ID %p with HTTP 400', async cloudContextId => {
    const pipe = new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true });
    await expect(pipe.transform({ ...input, cloudContextId }, { type: 'body', metatype: CreateImageImportDto }))
      .rejects.toMatchObject({ status: 400 });
  });

  it('selects the fixed workspace active context without consulting the globally active context', async () => {
    const { db, service, getCredentials } = fixture();
    const result = await runInCloudWorkspace(scopeA, () => service.createUpload(input, user));

    expect(db.cloudWorkspace.findUnique).toHaveBeenNthCalledWith(1, {
      where: { id: scopeA.cloudWorkspaceId }, select: { activeCloudAccountContextId: true },
    });
    expect(getCredentials).toHaveBeenNthCalledWith(1, 'context-a', { requireReady: true, requireActive: true });
    expect(getCredentials).toHaveBeenNthCalledWith(2, 'context-a', { requireReady: true, requireActive: true, requireImageImportBucket: true });
    expect(db.cloudAccountContext.findUnique.mock.calls.every(([query]) => query.where.id === 'context-a')).toBe(true);
    expect(db.imageImportJob.create).toHaveBeenCalledWith({ data: expect.objectContaining({
      cloudAccountContextId: 'context-a', cloudAccountUid: 'account-a', ownerUserId: user.id, creatorUserId: user.id,
    }) });
    expect(new URL(result.upload.url).hostname).toBe('mock-bucket-a.oss-cn-hangzhou.aliyuncs.com');
    expect(result.upload.url).not.toContain('mock-access-secret');
  });

  it('rejects an omitted context when there is no verified workspace scope', async () => {
    const { db, service, getCredentials } = fixture();
    await expect(service.createUpload(input, user)).rejects.toBeInstanceOf(BadRequestException);
    expect(db.cloudWorkspace.findUnique).not.toHaveBeenCalled();
    expect(getCredentials).not.toHaveBeenCalled();
    expect(db.imageImportJob.create).not.toHaveBeenCalled();
  });

  it('rejects an omitted context under system scope', async () => {
    const { db, service, getCredentials } = fixture();
    await expect(runInSystemCloudWorkspaceScope(() => service.createUpload(input, user))).rejects.toBeInstanceOf(BadRequestException);
    expect(db.cloudWorkspace.findUnique).not.toHaveBeenCalled();
    expect(getCredentials).not.toHaveBeenCalled();
    expect(db.imageImportJob.create).not.toHaveBeenCalled();
  });

  it('rejects a fixed workspace without an active context despite another global active context', async () => {
    const { db, service, getCredentials } = fixture(null);
    await expect(runInCloudWorkspace(scopeA, () => service.createUpload(input, user))).rejects.toBeInstanceOf(BadRequestException);
    expect(getCredentials).not.toHaveBeenCalled();
    expect(db.cloudAccountContext.findUnique).not.toHaveBeenCalled();
    expect(db.imageImportJob.create).not.toHaveBeenCalled();
  });

  it('retains the original credential service cross-workspace rejection for an explicit context', async () => {
    const { db, service, getCredentials } = fixture();
    await expect(runInCloudWorkspace(scopeA, () => service.createUpload({ ...input, cloudContextId: 'context-b' }, user)))
      .rejects.toBeInstanceOf(NotFoundException);
    expect(getCredentials).toHaveBeenCalledTimes(1);
    expect(getCredentials).toHaveBeenCalledWith('context-b', { requireReady: true, requireActive: true });
    expect(db.imageImportJob.create).not.toHaveBeenCalled();
  });

  it('retains explicit same-workspace context requests and their active-context checks', async () => {
    const { db, service, getCredentials } = fixture();
    await expect(runInCloudWorkspace(scopeA, () => service.createUpload({ ...input, cloudContextId: 'context-a' }, user)))
      .resolves.toMatchObject({ job: { cloudAccountContextId: 'context-a' } });
    expect(getCredentials).toHaveBeenCalledTimes(2);
    expect(db.cloudWorkspace.findUnique.mock.calls[0][0]).toEqual({ where: { id: 'workspace-a' } });

    const inactive = fixture(null);
    await expect(runInCloudWorkspace(scopeA, () => inactive.service.createUpload({ ...input, cloudContextId: 'context-a' }, user)))
      .rejects.toBeInstanceOf(BadRequestException);
    expect(inactive.db.imageImportJob.create).not.toHaveBeenCalled();
  });
});
