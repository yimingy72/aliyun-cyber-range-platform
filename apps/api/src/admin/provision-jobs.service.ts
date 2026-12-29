import { ForbiddenException, Injectable, NotFoundException, Optional } from '@nestjs/common';

import type { BillingLedgerResourceRecord, ProvisionJobRecord, ProvisionJobStepLogRecord, RangeInstanceRecord } from './admin-record.types';
import { PrismaService } from '../database/prisma.service';
import type { SessionUserProfile } from '../auth/admin-auth.types';
import { canAccessAllInstanceOwners, hasWorkspaceInstanceReadAll } from './instance-list-owner';
import { isTeachingRange } from './instance-list-source';
import { buildProvisionJobEvidence } from './provision-job-evidence';
import { SystemConfigService } from './system-config.service';
import { sanitizeAliyunErrorCode } from './aliyun-error-code';
import { readAliyunResourceCloudEvents } from './aliyun-resource-cloud-events';
import { isPlatformCreatedLedger, loadPlatformBillingProof } from './billing-platform-scope';

@Injectable()
export class ProvisionJobsService {
  constructor(private readonly prisma: PrismaService,
    @Optional() private readonly systemConfigService?: SystemConfigService) {}

  async list(currentUser: SessionUserProfile, instanceMode?: 'single' | 'range') {
    const jobs = await this.prisma.provisionJob.findMany({ orderBy: { createdAt: 'desc' } }) as unknown as ProvisionJobRecord[];
    const admin = canAccessAllInstanceOwners(currentUser);
    if (admin && !instanceMode) return jobs.map(redactJobSecrets);
    const instances = await this.prisma.rangeInstance.findMany({ orderBy: { createdAt: 'desc' } }) as unknown as RangeInstanceRecord[];
    const access = new Map(instances
      .filter(instance => !instanceMode || instance.instanceMode === instanceMode)
      .map(instance => [instance.id, this.jobAccess(instance, currentUser)]));
    return jobs.flatMap(job => {
      const scope = access.get(job.rangeInstanceId);
      return scope === 'full' ? [redactJobSecrets(job)] : scope === 'summary' ? [jobSummary(job)] : [];
    });
  }

  async getById(id: string, currentUser: SessionUserProfile, includeEvidence = false, includeCloudEvents = false, cloudResourceIds?: string[]) {
    const job = await this.prisma.provisionJob.findUnique({ where: { id } }) as unknown as ProvisionJobRecord | null;

    if (!job) {
      throw new NotFoundException('Provision job not found');
    }

    if (await this.requireJobAccess(job.rangeInstanceId, currentUser) === 'summary') return jobSummary(job);

    includeEvidence ||= includeCloudEvents;
    if (!includeEvidence && (job.status !== 'failed' || !this.systemConfigService)) return redactJobSecrets(job);
    const steps = await this.prisma.provisionJobStepLog.findMany({ where: { jobId: id }, orderBy: { createdAt: 'asc' } }) as unknown as ProvisionJobStepLogRecord[];
    const cloudErrorSummary = job.status === 'failed' ? await this.readCloudErrorSummary(job, steps) : null;
    if (!includeEvidence) return { ...redactJobSecrets(job), ...(cloudErrorSummary ? { errorSummary: `${job.errorSummary ?? ''}\n${cloudErrorSummary}` } : {}) };
    const [jobs, ledgers, instance] = await Promise.all([
      this.prisma.provisionJob.findMany({ where: { rangeInstanceId: job.rangeInstanceId }, orderBy: { createdAt: 'desc' } }) as unknown as Promise<ProvisionJobRecord[]>,
      this.prisma.billingLedgerResource.findMany({ where: { rangeInstanceId: job.rangeInstanceId }, orderBy: { createdAt: 'desc' } }) as unknown as Promise<BillingLedgerResourceRecord[]>,
      this.prisma.rangeInstance.findUnique({ where: { id: job.rangeInstanceId } }) as unknown as Promise<RangeInstanceRecord | null>,
    ]);
    const cloudEvents = includeCloudEvents ? await this.readCloudEvents(job, ledgers, cloudResourceIds) : undefined;
    return { id: job.id, rangeInstanceId: job.rangeInstanceId, jobType: job.jobType, status: job.status,
      createdAt: job.createdAt, startedAt: job.startedAt, finishedAt: job.finishedAt, retryCount: job.retryCount,
      ...(cloudErrorSummary ? { errorSummary: cloudErrorSummary } : {}),
      evidence: { ...buildProvisionJobEvidence(job, steps, jobs, ledgers, instance), ...(cloudEvents ? { cloudEvents } : {}) } };
  }

  private async readCloudEvents(job: ProvisionJobRecord, ledgers: BillingLedgerResourceRecord[], ids?: string[]) {
    if (!this.systemConfigService) throw new ForbiddenException('Cloud event evidence is unavailable');
    const proof = await loadPlatformBillingProof(this.prisma);
    const candidates = ledgers.filter(row => row.cloudWorkspaceId === job.cloudWorkspaceId && row.rangeInstanceId === job.rangeInstanceId
      && ['ecs', 'disk', 'eip', 'nat_gateway'].includes(row.cloudResourceType) && isPlatformCreatedLedger(row, proof));
    if (ids && (ids.some(id => !candidates.some(row => row.cloudResourceId === id)) || new Set(ids).size !== ids.length))
      throw new ForbiddenException('Cloud resource is outside the recorded creation inventory');
    const selected = ids ? candidates.filter(row => ids.includes(row.cloudResourceId)) : candidates;
    if (!selected.length || selected.length > 20) throw new ForbiddenException('Select between 1 and 20 recorded cloud resources');
    const contexts = new Map<string, Awaited<ReturnType<SystemConfigService['getAccountContextById']>>>();
    const result = [];
    for (const row of selected) {
      const id = String(row.tagsSnapshot.CloudAccountContextId ?? '');
      if (!id) throw new ForbiddenException('Original cloud account context is unverified');
      if (!contexts.has(id)) contexts.set(id, await this.systemConfigService.getAccountContextById(id));
      result.push(await readAliyunResourceCloudEvents(contexts.get(id)!, row));
    }
    return result;
  }

  private async readCloudErrorSummary(job: ProvisionJobRecord, steps: ProvisionJobStepLogRecord[]) {
    if (!this.systemConfigService) return null;
    const range = await this.prisma.rangeInstance.findUnique({ where: { id: job.rangeInstanceId } }) as unknown as RangeInstanceRecord | null;
    const source = range?.resourceSummary?.executionContext;
    if (!source?.cloudAccountContextId || source.provider !== 'alibaba_cloud' || range?.cloudWorkspaceId !== job.cloudWorkspaceId) return null;
    let account;
    try { account = await this.systemConfigService.getAccountContextById(source.cloudAccountContextId); }
    catch { return null; }
    if (account.provider !== source.provider || account.accountUid !== source.cloudAccountUid || account.defaultRegion !== source.regionId) return null;
    const secrets = [account.accessKeyId, account.accessKeySecret, ...Object.values(range?.runtimeCredentials ?? {}).map(value => value.password)].filter(Boolean);
    const codes = new Set<string>();
    for (const step of steps.filter(step => step.jobId === job.id && step.cloudWorkspaceId === job.cloudWorkspaceId && step.status === 'failed')) {
      for (const match of `${step.stdoutExcerpt ?? ''}\n${step.stderrExcerpt ?? ''}`.matchAll(/\bCode:\s*([A-Za-z][A-Za-z0-9._-]{0,127})/g)) {
        const code = sanitizeAliyunErrorCode(match[1], secrets);
        if (code) codes.add(code);
      }
    }
    return codes.size ? `Alibaba cloud error codes: ${[...codes].join(', ')}` : null;
  }

  async listSteps(id: string, currentUser: SessionUserProfile) {
    const job = await this.prisma.provisionJob.findUnique({ where: { id } }) as unknown as ProvisionJobRecord | null;

    if (!job) {
      throw new NotFoundException('Provision job not found');
    }

    const access = await this.requireJobAccess(job.rangeInstanceId, currentUser);
    const steps = await this.prisma.provisionJobStepLog.findMany({ where: { jobId: id }, orderBy: { createdAt: 'asc' } }) as unknown as ProvisionJobStepLogRecord[];
    return access === 'full' ? steps : steps.map(step => ({
      id: step.id, jobId: step.jobId, stepName: step.stepName, status: step.status, createdAt: step.createdAt,
    }));
  }

  private async requireJobAccess(rangeInstanceId: string, currentUser: SessionUserProfile) {
    if (canAccessAllInstanceOwners(currentUser)) return 'full';
    const access = this.jobAccess(await this.prisma.rangeInstance.findUnique({ where: { id: rangeInstanceId } }) as unknown as RangeInstanceRecord | null, currentUser);
    if (!access) throw new ForbiddenException('Provision job access denied');
    return access;
  }

  private jobAccess(instance: RangeInstanceRecord | null, currentUser: SessionUserProfile) {
    if (!instance) return null;
    const ownsInstance = instance.ownerUserId === currentUser.id
      || (currentUser.rbacMode === 'enforce' ? !instance.ownerUserId : true) && instance.createdBy === currentUser.id;
    if (canAccessAllInstanceOwners(currentUser) || ownsInstance && !isTeachingRange(instance)) return 'full';
    return currentUser.permissions?.includes('range.job.read') && hasWorkspaceInstanceReadAll(currentUser, instance.instanceMode)
      ? 'summary' : null;
  }
}

function jobSummary(job: ProvisionJobRecord): ProvisionJobRecord {
  return {
    id: job.id, rangeInstanceId: job.rangeInstanceId, jobType: job.jobType, status: job.status,
    createdAt: job.createdAt, startedAt: job.startedAt, finishedAt: job.finishedAt, retryCount: job.retryCount,
    updatedAt: job.updatedAt, triggeredBy: job.triggeredBy, topologySnapshot: null, errorSummary: null,
  };
}

function redactJobSecrets<T>(value: T): T {
  if (value instanceof Date) return value;
  if (Array.isArray(value)) return value.map(redactJobSecrets) as T;
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value as Record<string, unknown>)
    .filter(([key]) => !['runtimecredentials', 'password', 'custompassword', 'defaultpassword'].includes(key.toLowerCase()))
    .map(([key, child]) => [key, redactJobSecrets(child)])) as T;
}
