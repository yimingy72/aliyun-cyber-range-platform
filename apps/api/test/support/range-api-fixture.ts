import { Test, type TestingModuleBuilder } from '@nestjs/testing';
import type { PlatformImageAssetRecord } from '../../src/admin/admin-record.types';
import { SystemConfigService } from '../../src/admin/system-config.service';
import { AppModule } from '../../src/app.module';
import { runInCloudWorkspace } from '../../src/auth/cloud-workspace-scope';
import { configureApp } from '../../src/bootstrap/configure-app';
import { collectPlatformImageAssetQuery } from '../../src/database/admin-queries';
import { AdminTransactionsService } from '../../src/database/admin-transactions.service';
import { PrismaService } from '../../src/database/prisma.service';
import { OperationControlService } from '../../src/operations/operation-control.service';
import { DryRunRangeProvisioner } from '../../src/provisioning/dry-run-range-provisioner';
import { ProvisioningWorkerService } from '../../src/provisioning/provisioning-worker.service';
import { RANGE_PROVISIONER, type RangeProvisioner } from '../../src/provisioning/provisioning.types';
import { createPrismaStub } from './prisma-stub';
import { loginAsStubUser, overrideTestOidc } from './test-oidc';
import { buildCompiledTemplatePayload } from './topology-builder';

export type RangeApiFixtureOptions = {
  provisioner?: RangeProvisioner;
  systemConfig?: Record<string, any>;
  customize?: (builder: TestingModuleBuilder, stub: ReturnType<typeof createPrismaStub>) => void;
};

export async function createRangeApiFixture(
  provisionerOrOpts: RangeProvisioner | RangeApiFixtureOptions = new DryRunRangeProvisioner(),
) {
  const opts: RangeApiFixtureOptions =
    'create' in provisionerOrOpts ? { provisioner: provisionerOrOpts } : provisionerOrOpts;
  process.env.NODE_ENV = 'test';
  process.env.ADMIN_USERNAME = 'admin';
  const stub = createPrismaStub();
  const { prisma, adminTx, store } = stub;
  const config = {
    provider: 'alibaba_cloud' as const,
    defaultRegion: 'cn-hangzhou',
    defaultZoneId: 'cn-hangzhou-h',
    accessKeyId: '',
    accessKeySecret: '',
    imageImportBucket: '',
  };
  const builder = overrideTestOidc(Test.createTestingModule({ imports: [AppModule] }), prisma)
    .overrideProvider(PrismaService)
    .useValue(prisma)
    .overrideProvider(AdminTransactionsService)
    .useValue(adminTx)
    .overrideProvider(RANGE_PROVISIONER)
    .useValue(opts.provisioner ?? new DryRunRangeProvisioner())
    .overrideProvider(SystemConfigService)
    .useValue(
      opts.systemConfig ?? {
        getSnapshot: async () => config,
        getAccountContext: async () => ({ ...config, accountUid: null, accountUidResolved: false }),
        getExecutionAccountContext: async () => ({ ...config, accountUid: null, accountUidResolved: false }),
      },
    );
  opts.customize?.(builder, stub);
  const app = (await builder.compile()).createNestApplication();
  configureApp(app);
  await app.init();
  const operations = app.get(OperationControlService);
  const executeRecovery = operations.executeRangeRecoveryIntake.bind(operations);
  jest
    .spyOn(operations, 'executeRangeRecoveryIntake')
    .mockImplementation((input) =>
      runInCloudWorkspace(
        { cloudWorkspaceId: 'legacy-unbound', provider: 'alibaba_cloud', accountUid: null },
        () => executeRecovery(input),
      ),
    );
  return {
    app,
    prisma,
    adminTx,
    store,
    adminToken: await loginAsStubUser(prisma, 'admin'),
    worker: app.get(ProvisioningWorkerService),
  };
}

export async function collectRangeFixtureImage(
  prisma: PrismaService,
  adminTx = new AdminTransactionsService(prisma),
  opts: {
    imageId?: string;
    displayName?: string;
    accountUid?: string | null;
    scope?: 'custom' | 'public';
    visibility?: 'platform' | 'private';
    ownerUserId?: string;
    osType?: string;
  } = {},
) {
  const imageId = opts.imageId ?? 'm-range-api-fixture',
    displayName = opts.displayName ?? 'Range API fixture image';
  await adminTx.upsertImageSnapshots({
    provider: 'alibaba_cloud',
    accountUid: opts.accountUid ?? null,
    regionId: 'cn-hangzhou',
    scope: opts.scope ?? 'custom',
    snapshots: [
      {
        imageId,
        sourceImageName: displayName,
        ...(opts.osType ? { osType: opts.osType } : {}),
        status: 'Available',
        isAvailable: true,
        lastSyncedAt: new Date(),
      },
    ],
  });
  const [snapshot] = await prisma.cloudImageSnapshot.findMany({ where: { imageId } });
  return collectPlatformImageAssetQuery(prisma, {
    snapshotId: snapshot!.id,
    displayName,
    ownerUserId: opts.ownerUserId ?? 'admin',
    visibility: opts.visibility ?? 'platform',
  });
}

export const rangeTemplatePayload = (
  image: PlatformImageAssetRecord,
  name: string,
  vpcCidr = '10.70.0.0/16',
) => buildCompiledTemplatePayload({ name, vpcCidr, image });
export const futureExpiration = () => new Date(Date.now() + 60 * 60 * 1000).toISOString();
