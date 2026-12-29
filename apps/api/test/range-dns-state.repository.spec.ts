import type { RangeResourceSummary } from '../src/admin/admin-record.types';
import type { RangeDnsVerification } from '../src/admin/range-dns-types';
import { runInCloudWorkspace, runInSystemCloudWorkspaceScope } from '../src/auth/cloud-workspace-scope';
import {
  AdminTransactionsService,
  rangeInstanceUpdateData,
} from '../src/database/admin-transactions.service';
import { PrismaService } from '../src/database/prisma.service';
import { createPrismaStub } from './support/prisma-stub';

const scopes = [
  { cloudWorkspaceId: 'dns-cas-test-a', provider: 'alibaba_cloud' as const, accountUid: '100001' },
  { cloudWorkspaceId: 'dns-cas-test-b', provider: 'tencent_cloud' as const, accountUid: '100001' },
];
function entry(
  instanceId = 'ins-host',
  claimId = 'claim-1',
  status: RangeDnsVerification['status'] = 'checking',
): RangeDnsVerification {
  return {
    instanceId,
    claimId,
    status,
    method: 'readback',
    expected: [{ nicId: 'nic-1', privateIp: '10.0.0.10', servers: ['10.0.0.1'] }],
    actual: [],
    resolutionStatus: 'not_requested',
    policyHash: 'fixture-policy',
    expiresAt: '2099-01-01T00:00:00Z',
  };
}
const url = process.env.DNS_STATE_TEST_DATABASE_URL ?? process.env.WORKSPACE_TEST_DATABASE_URL;
for (const mode of ['memory', 'postgres'] as const) {
  (mode === 'memory' || url ? describe : describe.skip)(`atomic guest DNS state (${mode})`, () => {
    let prisma: PrismaService,
      adminTx: AdminTransactionsService,
      second: AdminTransactionsService,
      firstPrisma: PrismaService | undefined,
      secondPrisma: PrismaService | undefined;
    const scoped = <T>(work: () => T, index = 0) => runInCloudWorkspace(scopes[index], work);
    const create = (
      summary: RangeResourceSummary = {
        mode: 'opentofu',
        vpcId: 'vpc-preserve',
        hostIds: { host: 'ins-host', other: 'ins-other' },
        eipAllocationIds: { egress: 'eip-preserve' },
      },
    ) =>
      scoped(() =>
        adminTx.createRangeInstance({ name: 'DNS fixture', status: 'running', resourceSummary: summary }),
      );
    const readSummary = async (id: string) =>
      ((await scoped(() => prisma.rangeInstance.findUnique({ where: { id } }))) as any)!.resourceSummary!;

    beforeAll(async () => {
      if (mode !== 'postgres') return;
      firstPrisma = new PrismaService({ datasourceUrl: url });
      secondPrisma = new PrismaService({ datasourceUrl: url });
      await runInSystemCloudWorkspaceScope(async () => {
        await firstPrisma!.rangeInstance.deleteMany({
          where: { cloudWorkspaceId: { in: scopes.map((s) => s.cloudWorkspaceId) } },
        });
        for (const { cloudWorkspaceId, ...identity } of scopes)
          await firstPrisma!.cloudWorkspace.upsert({
            where: { id: cloudWorkspaceId },
            create: { id: cloudWorkspaceId, ...identity, displayName: cloudWorkspaceId },
            update: {},
          });
      });
    });
    beforeEach(() => {
      if (mode === 'memory') {
        const stub = createPrismaStub();
        prisma = stub.prisma;
        adminTx = stub.adminTx;
        second = stub.adminTx;
      } else {
        prisma = firstPrisma!;
        adminTx = new AdminTransactionsService(firstPrisma!);
        second = new AdminTransactionsService(secondPrisma!);
      }
    });
    afterEach(async () => {
      if (mode === 'postgres')
        await runInSystemCloudWorkspaceScope(() =>
          firstPrisma!.rangeInstance.deleteMany({
            where: { cloudWorkspaceId: { in: scopes.map((s) => s.cloudWorkspaceId) } },
          }),
        );
    });
    afterAll(async () => {
      if (mode !== 'postgres') return;
      await runInSystemCloudWorkspaceScope(() =>
        firstPrisma!.cloudWorkspace.deleteMany({
          where: { id: { in: scopes.map((s) => s.cloudWorkspaceId) } },
        }),
      );
      await firstPrisma!.$disconnect();
      await secondPrisma!.$disconnect();
    });

    it('writes one JSON key, preserves other state, handles concurrent claims & multi-host writes cleanly', async () => {
      const other = entry('ins-other', 'other-claim');
      const inst = await create({
        mode: 'opentofu',
        hostIds: { host: 'ins-host', other: 'ins-other' },
        vpcId: 'vpc-preserve',
        eipAllocationIds: { egress: 'eip-preserve' },
        dnsVerification: { other },
      });
      const upd = entry();
      expect(
        await scoped(() => adminTx.updateRangeInstanceDnsState(inst.id, 'host', 'ins-host', null, upd)),
      ).toBe(true);
      upd.expected[0].servers.push('1.1.1.1');
      expect(await readSummary(inst.id)).toMatchObject({
        vpcId: 'vpc-preserve',
        hostIds: { host: 'ins-host', other: 'ins-other' },
        eipAllocationIds: { egress: 'eip-preserve' },
        dnsVerification: { host: { claimId: 'claim-1', expected: [{ servers: ['10.0.0.1'] }] }, other },
      });

      const raceInst = await create();
      const results = await scoped(() =>
        Promise.all([
          adminTx.updateRangeInstanceDnsState(
            raceInst.id,
            'host',
            'ins-host',
            null,
            entry('ins-host', 'first'),
          ),
          second.updateRangeInstanceDnsState(
            raceInst.id,
            'host',
            'ins-host',
            null,
            entry('ins-host', 'second'),
          ),
        ]),
      );
      expect(results.filter(Boolean)).toHaveLength(1);
      const winner = (await readSummary(raceInst.id)).dnsVerification!.host.claimId,
        loser = winner === 'first' ? 'second' : 'first';
      expect([
        await scoped(() =>
          second.updateRangeInstanceDnsState(
            raceInst.id,
            'host',
            'ins-host',
            loser,
            entry('ins-host', loser, 'verified'),
          ),
        ),
        await scoped(() =>
          adminTx.updateRangeInstanceDnsState(
            raceInst.id,
            'host',
            'ins-host',
            winner,
            entry('ins-host', winner, 'verified'),
          ),
        ),
      ]).toEqual([false, true]);

      const multiInst = await create();
      expect(
        await scoped(() =>
          Promise.all([
            adminTx.updateRangeInstanceDnsState(multiInst.id, 'host', 'ins-host', null, entry()),
            second.updateRangeInstanceDnsState(
              multiInst.id,
              'other',
              'ins-other',
              null,
              entry('ins-other', 'other-claim'),
            ),
          ]),
        ),
      ).toEqual([true, true]);
      expect((await readSummary(multiInst.id)).dnsVerification).toMatchObject({
        host: { claimId: 'claim-1' },
        other: { claimId: 'other-claim' },
      });
    });

    it('rejects stale/cross-workspace/unscoped/readonly/malformed/proto updates and safely stores quoted host keys', async () => {
      const inst = await create();
      await scoped(() =>
        prisma.rangeInstance.update({ where: { id: inst.id }, data: { status: 'pending_destroy' } }),
      );
      expect(
        await scoped(() => second.updateRangeInstanceDnsState(inst.id, 'host', 'ins-host', null, entry())),
      ).toBe(false);
      await scoped(() =>
        prisma.rangeInstance.update({
          where: { id: inst.id },
          data: rangeInstanceUpdateData({
            status: 'running',
            resourceSummary: { mode: 'opentofu', hostIds: { host: 'ins-replacement' } },
          }),
        }),
      );
      expect(
        await scoped(() => second.updateRangeInstanceDnsState(inst.id, 'host', 'ins-host', null, entry())),
      ).toBe(false);
      expect((await readSummary(inst.id)).hostIds).toEqual({ host: 'ins-replacement' });

      const wsInst = await create(),
        foreign = await scoped(
          () =>
            adminTx.createRangeInstance({
              name: 'Foreign DNS fixture',
              status: 'running',
              resourceSummary: { mode: 'opentofu', hostIds: { host: 'ins-host' } },
            }),
          1,
        );
      expect([
        await scoped(
          () => second.updateRangeInstanceDnsState(wsInst.id, 'host', 'ins-host', null, entry()),
          1,
        ),
        await scoped(() => second.updateRangeInstanceDnsState(foreign.id, 'host', 'ins-host', null, entry())),
        await scoped(
          () => second.updateRangeInstanceDnsState(foreign.id, 'host', 'ins-host', null, entry()),
          1,
        ),
      ]).toEqual([false, false, true]);
      expect(await readSummary(wsInst.id)).not.toHaveProperty('dnsVerification');

      await expect(
        adminTx.updateRangeInstanceDnsState(wsInst.id, 'host', 'ins-host', null, entry()),
      ).rejects.toThrow('scope');
      await expect(
        runInSystemCloudWorkspaceScope(() =>
          adminTx.updateRangeInstanceDnsState(wsInst.id, 'host', 'ins-host', null, entry()),
        ),
      ).rejects.toThrow('scope');
      await expect(
        runInCloudWorkspace({ ...scopes[0], isReadOnly: true }, () =>
          adminTx.updateRangeInstanceDnsState(wsInst.id, 'host', 'ins-host', null, entry()),
        ),
      ).rejects.toThrow('read-only');
      expect(
        await scoped(() =>
          adminTx.updateRangeInstanceDnsState(wsInst.id, 'host', 'ins-host', null, entry('ins-foreign')),
        ),
      ).toBe(false);

      const mal = await create({
        mode: 'opentofu',
        hostIds: { host: 'ins-host' },
        dnsVerification: { host: { ...entry(), claimId: undefined } },
      } as any);
      expect(
        await scoped(() => adminTx.updateRangeInstanceDnsState(mal.id, 'host', 'ins-host', null, entry())),
      ).toBe(false);
      await scoped(() =>
        prisma.rangeInstance.update({
          where: { id: mal.id },
          data: rangeInstanceUpdateData({
            resourceSummary: {
              mode: 'opentofu',
              hostIds: { host: 'ins-host' },
              dnsVerification: null,
            } as any,
          }),
        }),
      );
      expect(
        await scoped(() => adminTx.updateRangeInstanceDnsState(mal.id, 'host', 'ins-host', null, entry())),
      ).toBe(false);

      const protoInst = await create({ mode: 'opentofu', hostIds: {} });
      expect(
        await scoped(() =>
          adminTx.updateRangeInstanceDnsState(protoInst.id, '__proto__', 'ins-host', null, entry()),
        ),
      ).toBe(false);

      const hostKey = "host.with'quote",
        qInst = await create({ mode: 'opentofu', hostIds: { [hostKey]: 'ins-host' } });
      expect((await readSummary(qInst.id)).hostIds).toEqual({ [hostKey]: 'ins-host' });
      expect(
        await scoped(() => adminTx.updateRangeInstanceDnsState(qInst.id, hostKey, 'ins-host', null, entry())),
      ).toBe(true);
      const summary = await readSummary(qInst.id);
      expect([
        Object.prototype.hasOwnProperty.call(summary.dnsVerification, hostKey),
        summary.dnsVerification![hostKey].claimId,
      ]).toEqual([true, 'claim-1']);
    });
  });
}
