import type { CreateBillingLedgerResourceInput } from '../../src/admin/admin-record.types';
import { createBillingLedgerResourceQuery } from '../../src/database/admin-queries';
import { AdminTransactionsService } from '../../src/database/admin-transactions.service';
import type { PrismaService } from '../../src/database/prisma.service';

export async function createProvenBillingLedger(prisma: PrismaService, input: CreateBillingLedgerResourceInput) {
  const adminTx = new AdminTransactionsService(prisma);
  const instance = await adminTx.createRangeInstance({ name: `source-${input.cloudResourceId}`,
    ownerUserId: input.ownerUserId, resourceSummary: { mode: 'opentofu', executionContext: { cloudAccountUid: input.cloudAccountUid!, regionId: input.regionId, zoneId: `${input.regionId}-h`, cloudAccountContextId: 'test-context' } } });
  const job = await prisma.provisionJob.create({ data: { rangeInstanceId: instance.id, jobType: 'create', triggeredBy: input.ownerUserId ?? 'admin' } });
  const ledger = await createBillingLedgerResourceQuery(prisma, { ...input, sourceProvisionJobId: job.id, rangeInstanceId: instance.id });
  return { instance, job, ledger };
}
