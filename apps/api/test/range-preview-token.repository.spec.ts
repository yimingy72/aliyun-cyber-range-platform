import { randomUUID } from 'node:crypto';
import type { ApplyRangeInstanceDraftInput } from '../src/admin/admin-record.types';
import { rangeDraftSourceDigest } from '../src/admin/range-draft-change-policy';
import { createOperationConfirmationQuery, getOperationConfirmationByIdQuery } from '../src/database/admin-queries';
import { AdminTransactionsService, rangeInstanceUpdateData } from '../src/database/admin-transactions.service';
import { PrismaService } from '../src/database/prisma.service';
import { runInCloudWorkspace, runInSystemCloudWorkspaceScope } from '../src/auth/cloud-workspace-scope';
import { createPrismaStub } from './support/prisma-stub';

const url = process.env.RUNTIME_PREVIEW_TEST_DATABASE_URL;
for (const mode of ['memory', 'postgres'] as const) {
 const suite = mode === 'memory' || url ? describe : describe.skip;
 suite(`atomic preview token + update admission (${mode})`, () => {
  let prisma: PrismaService; let adminTx: AdminTransactionsService; let pgPrisma: PrismaService | undefined; let scope: { cloudWorkspaceId: string; provider: 'alibaba_cloud'; accountUid: string };
  beforeEach(async () => {
   scope = { cloudWorkspaceId: `preview-${randomUUID()}`, provider: 'alibaba_cloud', accountUid: 'fixture' };
   if (mode === 'memory') { const stub = createPrismaStub(); prisma = stub.prisma; adminTx = stub.adminTx; }
   else { pgPrisma = new PrismaService({ datasourceUrl: url }); await pgPrisma.$connect(); prisma = pgPrisma; adminTx = new AdminTransactionsService(pgPrisma); await runInSystemCloudWorkspaceScope(() => pgPrisma!.cloudWorkspace.create({ data: { id: scope.cloudWorkspaceId, provider: scope.provider, accountUid: scope.accountUid, displayName: 'isolated preview test' } })); }
  });
  afterEach(async () => { if (pgPrisma) { await runInSystemCloudWorkspaceScope(async () => { await pgPrisma!.operationConfirmation.deleteMany({ where: { cloudWorkspaceId: scope.cloudWorkspaceId } }); await pgPrisma!.rangeInstance.deleteMany({ where: { cloudWorkspaceId: scope.cloudWorkspaceId } }); await pgPrisma!.cloudWorkspace.delete({ where: { id: scope.cloudWorkspaceId } }); }); await pgPrisma.$disconnect(); pgPrisma = undefined; } });
  const run = <T>(work: () => T) => runInCloudWorkspace(scope, work);
  async function fixture() {
   const instance = await adminTx.createRangeInstance({ name: 'running fixture', status: 'running', instanceMode: 'range', expiresAt: '2099-01-01T00:00:00Z', draftRevision: 1, runtimeTopologyGraph: { nodes: [] }, runtimeCompiledProvisionSpec: {}, draftTopologyGraph: { nodes: [] }, draftTopologySpec: {}, draftScenarioTemplateSpec: {}, draftCompiledProvisionSpec: {} });
   const expectedSourceDigest = rangeDraftSourceDigest(instance, 'actor', scope.cloudWorkspaceId);
   const preview = await createOperationConfirmationQuery(prisma, { actorUserId: 'actor', oauthClientId: 'range-preview', toolName: 'range_instance_topology_preview', argumentsHash: expectedSourceDigest, targetSnapshot: { rangeInstanceId: instance.id }, idempotencyKey: randomUUID(), expiresAt: new Date(Date.now() + 300_000) });
   const input: ApplyRangeInstanceDraftInput = { rangeInstanceId: instance.id, expectedDraftRevision: 1, triggeredBy: 'actor', previewToken: preview.id, expectedSourceDigest, topologySnapshot: { operation: 'update', draftRevision: 1, topologyGraph: { nodes: [] }, topologySpec: {}, scenarioTemplateSpec: {}, compiledProvisionSpec: {}, compiledSpec: {}, templateModulePath: 'fixture' } };
   return { instance, preview, input };
  }
  it('allows one concurrent enqueue and consumes exactly its preview', () => run(async () => {
   const f = await fixture(); const results = await Promise.allSettled([adminTx.applyRangeInstanceDraft(f.input), adminTx.applyRangeInstanceDraft(f.input)]);
   expect(results.filter(result => result.status === 'fulfilled' && result.value)).toHaveLength(1);
   expect(await prisma.provisionJob.findMany()).toHaveLength(1); expect(Number.isFinite((await getOperationConfirmationByIdQuery(prisma, f.preview.id))!.consumedAt!.getTime())).toBe(true);
  }));
  it.each(['resource', 'expiry', 'actor', 'expired-token'] as const)('rejects stale %s without consuming token or creating orphan job', cause => run(async () => {
   const f = await fixture();
   if (cause === 'resource') await prisma.rangeInstance.update({ where: { id: f.instance.id }, data: rangeInstanceUpdateData({ resourceSummary: { mode: 'opentofu', hostIds: { entry: 'i-changed' } } }) });
   if (cause === 'expiry') await prisma.rangeInstance.update({ where: { id: f.instance.id }, data: { expiresAt: new Date('2098-01-01') } });
   if (cause === 'expired-token') {
    const receipt = await createOperationConfirmationQuery(prisma, { actorUserId: 'actor', oauthClientId: 'range-preview', toolName: 'range_instance_topology_preview', argumentsHash: f.input.expectedSourceDigest, targetSnapshot: null, idempotencyKey: randomUUID(), expiresAt: new Date(0) }); f.input.previewToken = receipt.id;
   }
   const outcome = await Promise.allSettled([adminTx.applyRangeInstanceDraft({ ...f.input, ...(cause === 'actor' ? { triggeredBy: 'other' } : {}) })]);
   expect(outcome[0].status === 'rejected' || outcome[0].status === 'fulfilled' && outcome[0].value === null).toBe(true);
   expect(await prisma.provisionJob.findMany()).toHaveLength(0); expect((await getOperationConfirmationByIdQuery(prisma, f.preview.id))!.consumedAt).toBeNull();
  }));
 });
}
