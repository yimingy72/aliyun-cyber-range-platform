import { Test } from '@nestjs/testing';

import type { PlatformImageAssetRecord } from '../../src/admin/admin-record.types';
import { SystemConfigService } from '../../src/admin/system-config.service';
import { AppModule } from '../../src/app.module';
import { configureApp } from '../../src/bootstrap/configure-app';
import { collectPlatformImageAssetQuery } from '../../src/database/admin-queries';
import { AdminTransactionsService } from '../../src/database/admin-transactions.service';
import { PrismaService } from '../../src/database/prisma.service';
import { DryRunRangeProvisioner } from '../../src/provisioning/dry-run-range-provisioner';
import { ProvisioningWorkerService } from '../../src/provisioning/provisioning-worker.service';
import { RANGE_PROVISIONER, type RangeProvisioner } from '../../src/provisioning/provisioning.types';
import { createPrismaStub } from './prisma-stub';
import { loginAsStubUser, overrideTestOidc } from './test-oidc';
import { buildCompiledTemplatePayload } from './topology-builder';
import { OperationControlService } from '../../src/operations/operation-control.service';
import { runInCloudWorkspace } from '../../src/auth/cloud-workspace-scope';

export async function createRangeApiFixture(provisioner: RangeProvisioner = new DryRunRangeProvisioner()) {
  process.env.NODE_ENV = 'test';
  process.env.ADMIN_USERNAME = 'admin';
  const { prisma, adminTx, store } = createPrismaStub();
  const config = {
    provider: 'alibaba_cloud' as const,
    defaultRegion: 'cn-hangzhou',
    defaultZoneId: 'cn-hangzhou-h',
    accessKeyId: '',
    accessKeySecret: '',
    imageImportBucket: '',
  };
  const moduleRef = await overrideTestOidc(Test.createTestingModule({ imports: [AppModule] }), prisma)
    .overrideProvider(PrismaService).useValue(prisma)
    .overrideProvider(AdminTransactionsService).useValue(adminTx)
    .overrideProvider(RANGE_PROVISIONER).useValue(provisioner)
    .overrideProvider(SystemConfigService).useValue({
      getSnapshot: async () => config,
      getAccountContext: async () => ({ ...config, accountUid: null, accountUidResolved: false }),
    })
    .compile();
  const app = moduleRef.createNestApplication();
  configureApp(app);
  await app.init();
  const operations = app.get(OperationControlService);
  const executeRecovery = operations.executeRangeRecoveryIntake.bind(operations);
  jest.spyOn(operations, 'executeRangeRecoveryIntake').mockImplementation(input =>
    runInCloudWorkspace({ cloudWorkspaceId: 'legacy-unbound', provider: 'alibaba_cloud', accountUid: null }, () => executeRecovery(input)));
  return {
    app,
    prisma,
    adminTx,
    store,
    adminToken: await loginAsStubUser(prisma, 'admin'),
    worker: app.get(ProvisioningWorkerService),
  };
}

export async function collectRangeFixtureImage(prisma: PrismaService, adminTx = new AdminTransactionsService(prisma)) {
  const imageId = 'm-range-api-fixture';
  await adminTx.upsertImageSnapshots({
    provider: 'alibaba_cloud', accountUid: null, regionId: 'cn-hangzhou', scope: 'custom',
    snapshots: [{
      imageId, sourceImageName: 'Range API fixture image', status: 'Available',
      isAvailable: true, lastSyncedAt: new Date(),
    }],
  });
  const [snapshot] = await prisma.cloudImageSnapshot.findMany({ where: { imageId } });
  return collectPlatformImageAssetQuery(prisma, {
    snapshotId: snapshot!.id, displayName: 'Range API fixture image',
    ownerUserId: 'admin', visibility: 'platform',
  });
}

export function rangeTemplatePayload(image: PlatformImageAssetRecord, name: string, vpcCidr = '10.70.0.0/16') {
  return buildCompiledTemplatePayload({ name, vpcCidr, image });
}

export function futureExpiration() {
  return new Date(Date.now() + 60 * 60 * 1000).toISOString();
}
