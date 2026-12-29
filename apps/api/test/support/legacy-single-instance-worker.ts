import type { RangeInstanceRecord } from '../../src/admin/admin-record.types';
import { rangeInstanceUpdateData } from '../../src/database/admin-transactions.service';
import type { PrismaService } from '../../src/database/prisma.service';
import type { ProvisioningWorkerService } from '../../src/provisioning/provisioning-worker.service';

export async function markQueuedInstancesAsLegacyNative(prisma: PrismaService, ids: string[]) {
  for (const id of ids) {
    const instance = await prisma.rangeInstance.findUnique({ where: { id } }) as unknown as RangeInstanceRecord | null;
    if (instance?.instanceMode !== 'single' || instance.status !== 'pending_create' || !instance.singleInstanceConfig)
      throw new Error('Legacy fixture requires an explicitly selected queued single instance');
    await prisma.rangeInstance.update({ where: { id }, data: rangeInstanceUpdateData({ singleInstanceConfig: { ...instance.singleInstanceConfig, executionBackend: 'ecs-native' } }) });
  }
}

export async function pumpLegacySingleInstanceWorker(worker: ProvisioningWorkerService, prisma: PrismaService) {
  const scheduling = worker as unknown as { startEligiblePendingJobs(): Promise<number>; activeTasks: Set<Promise<void>> };
  for (let round = 0; round < 10; round++) {
    const pending = (await prisma.provisionJob.findMany()).filter(job => job.status === 'pending');
    if (!pending.length && !scheduling.activeTasks.size) return;
    for (const job of pending) {
      const instance = await prisma.rangeInstance.findUnique({ where: { id: job.rangeInstanceId } }) as unknown as RangeInstanceRecord | null;
      if (instance?.instanceMode !== 'single' || instance.singleInstanceConfig?.executionBackend !== 'ecs-native')
        throw new Error('Native compatibility tests must explicitly label every queued fixture ecs-native');
    }
    const started = await scheduling.startEligiblePendingJobs();
    while (scheduling.activeTasks.size) await Promise.all([...scheduling.activeTasks]);
    if (!started && pending.length) {
      const latest = (await prisma.provisionJob.findMany()).filter(job => job.status === 'pending');
      if (!latest.length) continue;
      const delay = Math.min(...latest.map(job => (job.availableAt ?? job.createdAt).getTime())) - Date.now();
      await new Promise(resolve => setTimeout(resolve, Math.max(1, delay)));
    }
  }
  throw new Error('Legacy fixture exceeded bounded worker scheduling rounds');
}

export async function seedLegacyNativeCreateJob(prisma: PrismaService, instanceId: string) {
  const instance = await prisma.rangeInstance.findUnique({ where: { id: instanceId } }) as unknown as RangeInstanceRecord | null;
  if (!instance || instance.instanceMode !== 'single' || !instance.singleInstanceConfig)
    throw new Error('Legacy fixture requires a single instance before seeding its creation origin');
  if (instance.singleInstanceConfig.nativeCreateJobId) return instance.singleInstanceConfig.nativeCreateJobId;
  const startedAt = new Date(Date.now() - 60_000);
  const job = await prisma.provisionJob.create({ data: { rangeInstanceId: instanceId, jobType: 'create', triggeredBy: 'legacy-fixture', status: 'succeeded', startedAt, finishedAt: new Date() } });
  await prisma.rangeInstance.update({ where: { id: instanceId }, data: rangeInstanceUpdateData({ singleInstanceConfig: { ...instance.singleInstanceConfig, nativeCreateJobId: job.id } }) });
  return job.id;
}
