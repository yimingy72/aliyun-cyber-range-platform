import type {
  ProvisionJobRecord,
  ProvisionJobStepLogRecord,
  ProvisionJobTopologySnapshot,
  RangeInstanceRecord,
  RangeResourceSummary,
  RangeTemplateCompiledSpec,
  RangeTemplateRecord,
  RangeTemplateTopologySpec,
  RangeTemplateVersionRecord,
  UpdateRangeInstanceInput,
} from '../admin/admin-record.types';
import { syncRangeInstanceBillingLedger } from '../admin/billing-ledger-sync';
import { buildBillingTags } from '../admin/billing-tagging';
import { FAILED_CREATE_CLEANUP_PROOF_STEP, readFailedCreateCleanupProof } from '../admin/failed-create-cleanup-evidence';
import { buildRangeChangeApproval, type RangeChangeApproval } from '../admin/range-draft-change-policy';
import type { SystemCloudAccountContext } from '../admin/system-config.service';
import { canonicalJson, readRecord } from '../common/value-parsers';
import { getRangeTemplateByIdQuery } from '../database/admin-queries';
import { findVisiblePlatformUserById } from '../database/admin-transactions.service';
import type { PrismaService } from '../database/prisma.service';
import { compiledInstanceTopology } from './compiled-instance-topology';
import {
  assertRangeSnapshotImages,
  captureRangeDisks,
  freezeRangeExecutionZone,
  persistHostCloudReleaseDeadlines,
  persistRangeCreationReceipt,
  syncOpenStackRangePortMappings,
  type RangeWorkerContext,
} from './provisioning-worker-range-ops';
import type { RangeProvisionDestroyInput, RangeProvisionStepReporter } from './provisioning.types';

const SUMMARY_MAP_FIELDS = [
  'hostIds', 'systemDiskIds', 'dataDiskIds', 'unverifiedDiskIds', 'routeTableIds', 'subnetIds',
  'networkAclIds', 'securityGroupIds', 'secondaryNetworkInterfaceIds', 'natGatewayIds',
  'snatEntryIds', 'dnatEntryIds', 'eipAllocationIds',
] as const;

const INVENTORY_FIELDS = [
  'cloudReleaseDeadlines', 'retiredResources', 'vpcId', 'eipAllocationId',
  'diskOwnershipProofs', 'diskInventoryHostIds', ...SUMMARY_MAP_FIELDS,
] as const;

export function rangeSummaryHasIds(summary: RangeResourceSummary | null): boolean {
  return Boolean(
    summary &&
      (rangeSummaryHasIds(summary.retiredResources ?? null) || summary.vpcId || summary.eipAllocationId ||
        SUMMARY_MAP_FIELDS.some((field) => Object.values((summary as any)[field] ?? {}).some(Boolean))),
  );
}

/** Only an unchanged create/retry replay of the already-applied workspace may reuse the original launch as its approval. */
export function resolveReplayCreateApproval(instance: RangeInstanceRecord, snapshot: ProvisionJobTopologySnapshot): RangeChangeApproval | null {
  if (canonicalJson(instance.runtimeTopologyGraph) !== canonicalJson(snapshot.topologyGraph)
    || canonicalJson(instance.runtimeCompiledProvisionSpec) !== canonicalJson(snapshot.compiledProvisionSpec)) return null;
  const candidate = buildRangeChangeApproval(instance, snapshot);
  return candidate.addedHostKeys.length === 0 && candidate.deletedHostKeys.length === 0 && !candidate.allowDnatRemoval && !candidate.allowSnatRemoval
    ? candidate
    : null;
}

export function readUpdateTopologySnapshot(value: unknown): ProvisionJobTopologySnapshot | null {
  const snapshot = readRecord(value);
  if (!snapshot) return null;
  const { draftRevision } = snapshot;
  const topologyGraph = readRecord(snapshot.topologyGraph);
  const topologySpec = readRecord(snapshot.topologySpec);
  const scenarioTemplateSpec = readRecord(snapshot.scenarioTemplateSpec);
  const compiledProvisionSpec = readRecord(snapshot.compiledProvisionSpec);
  const compiledSpec = readRecord(snapshot.compiledSpec);
  const templateModulePath = typeof snapshot.templateModulePath === 'string' ? snapshot.templateModulePath.trim() : '';

  if (
    typeof draftRevision !== 'number' || !Number.isInteger(draftRevision) || draftRevision < 1 ||
    !topologyGraph || !topologySpec || !scenarioTemplateSpec || !compiledProvisionSpec || !compiledSpec || !templateModulePath ||
    !Array.isArray(topologyGraph.nodes) || !Array.isArray(topologyGraph.edges) ||
    typeof topologySpec.vpcCidr !== 'string' ||
    !Array.isArray(topologySpec.networkZones) ||
    !Array.isArray(topologySpec.hosts) ||
    !readRecord(topologySpec.publicEntry) ||
    !readRecord(scenarioTemplateSpec.metadata) ||
    !readRecord(scenarioTemplateSpec.topology) ||
    !Array.isArray(scenarioTemplateSpec.networkZones) ||
    !Array.isArray(scenarioTemplateSpec.hosts) ||
    !readRecord(compiledProvisionSpec.topology) ||
    !Array.isArray(compiledProvisionSpec.networkZones) ||
    !Array.isArray(compiledProvisionSpec.hosts) ||
    !Array.isArray(compiledSpec.resources) || !readRecord(compiledSpec.topology)
  ) return null;

  return {
    draftRevision, topologyGraph, topologySpec, scenarioTemplateSpec, compiledProvisionSpec, compiledSpec, templateModulePath,
    ...(snapshot.runtimeCredentials ? { runtimeCredentials: snapshot.runtimeCredentials as ProvisionJobTopologySnapshot['runtimeCredentials'] } : {}),
    ...(snapshot.operation === 'update' ? { operation: 'update' as const } : {}),
    ...(snapshot.changeApproval ? { changeApproval: snapshot.changeApproval as RangeChangeApproval } : {}),
  };
}

export async function rangeHasApplyEvidence(prisma: PrismaService, instance: RangeInstanceRecord): Promise<boolean> {
  if (instance.resourceSummary?.mode === 'dry-run') return false;
  if (instance.resourceSummary?.creationAttempted || rangeSummaryHasIds(instance.resourceSummary)) return true;
  const jobs = (await prisma.provisionJob.findMany({ where: { rangeInstanceId: instance.id }, orderBy: { createdAt: 'desc' } })) as unknown as ProvisionJobRecord[];
  const logsByJob = new Map(
    await Promise.all(jobs.map(async (prev) => [
      prev.id,
      (await prisma.provisionJobStepLog.findMany({ where: { jobId: prev.id }, orderBy: { createdAt: 'asc' } })) as unknown as ProvisionJobStepLogRecord[],
    ] as const)),
  );
  const destroyedThrough = Math.max(
    0,
    ...jobs
      .filter((p) => (
        p.status === 'succeeded' &&
        ['destroy', 'retry'].includes(p.jobType) &&
        p.finishedAt &&
        logsByJob.get(p.id)!.some((l) => l.stepName === 'verify_destroy' && l.status === 'succeeded')
      ))
      .map((p) => p.finishedAt!.getTime()),
  );
  for (const prev of jobs) {
    if (prev.finishedAt && prev.finishedAt.getTime() <= destroyedThrough) continue;
    const logs = logsByJob.get(prev.id)!;
    const cleanup = logs.find((log) => {
      const proof = readFailedCreateCleanupProof(log.message);
      return log.stepName === FAILED_CREATE_CLEANUP_PROOF_STEP && log.status === 'succeeded'
        && proof?.rangeInstanceId === instance.id && proof.provisionJobId === prev.id && proof.claimStartedAt === prev.startedAt?.toISOString();
    });
    if (!cleanup && logs.some((l) => l.stepName === 'tofu_apply' && !l.message?.startsWith('Dry-run'))) return true;
  }
  return false;
}

export async function recordRangeResourceInventory(prisma: PrismaService, job: ProvisionJobRecord, summary: RangeResourceSummary): Promise<void> {
  const inventory = Object.fromEntries(INVENTORY_FIELDS.filter((k) => (summary as any)[k] != null).map((k) => [k, (summary as any)[k]]));
  const now = new Date();
  await prisma.provisionJobStepLog.create({
    data: {
      jobId: job.id, stepName: 'range_resource_inventory', status: 'succeeded',
      message: JSON.stringify({ version: 1, rangeInstanceId: job.rangeInstanceId, executionContext: summary.executionContext, resources: inventory }),
      startedAt: now, finishedAt: now, stdoutExcerpt: null, stderrExcerpt: null,
    },
  });
}

async function shouldAllowTemplateFallback(prisma: PrismaService, instance: RangeInstanceRecord, template: RangeTemplateRecord, triggeredBy: string): Promise<boolean> {
  const actor = await findVisiblePlatformUserById(prisma, triggeredBy);
  return !actor || actor.role === 'admin' || template.ownerUserId === actor.id || instance.ownerUserId === template.ownerUserId;
}

export async function executeRangeCreateJob(params: {
  ctx: RangeWorkerContext;
  job: ProvisionJobRecord;
  instance: RangeInstanceRecord;
  rangeContext: SystemCloudAccountContext;
  reportStep: RangeProvisionStepReporter;
  signal?: AbortSignal;
  failJob: (job: ProvisionJobRecord, instance: RangeInstanceRecord, message: string) => Promise<void>;
  onCleanupTarget: (cleanupInput: RangeProvisionDestroyInput, cleanupContext: { id: string; accountUid: string; regionId: string } | null) => void;
  onApplyStart: () => Promise<void>;
  onSucceeded: () => Promise<void>;
}): Promise<void> {
  const { ctx, job, instance, rangeContext, reportStep, signal } = params;
  const frozen = job.topologySnapshot?.operation === 'create' ? job.topologySnapshot : null;
  const template = !frozen && instance.templateId ? await getRangeTemplateByIdQuery(ctx.prisma, instance.templateId) : null;
  if (!frozen && (!instance.templateId || !template)) {
    await params.failJob(job, instance, 'Template not found');
    return;
  }

  const sourceVersion = frozen
    ? null
    : instance.sourceTemplateVersionId
      ? ((await ctx.prisma.rangeTemplateVersion.findUnique({ where: { id: instance.sourceTemplateVersionId } })) as unknown as RangeTemplateVersionRecord | null)
      : template?.currentDraftVersion ?? template?.currentPublishedVersion;
  if (!frozen && instance.sourceTemplateVersionId && !sourceVersion) {
    await params.failJob(job, instance, 'Template source version not found');
    return;
  }

  const allowTemplateFallback = Boolean(
    !frozen &&
      !instance.sourceTemplateVersionId &&
      template &&
      (await shouldAllowTemplateFallback(ctx.prisma, instance, template, job.triggeredBy)),
  );
  const templateModulePath =
    frozen?.templateModulePath ?? sourceVersion?.modulePathOrRef ?? (allowTemplateFallback ? template?.modulePathOrRef : null);
  const compiledProvisionSpec =
    frozen?.compiledProvisionSpec ??
    sourceVersion?.compiledProvisionSpec ??
    (allowTemplateFallback ? template?.compiledProvisionSpec : null) ??
    instance.runtimeCompiledProvisionSpec ??
    null;
  const compiledSpec =
    ((frozen?.compiledSpec ??
      sourceVersion?.compiledSpec ??
      (allowTemplateFallback ? template?.compiledSpec : null)) as RangeTemplateCompiledSpec | null) ?? null;
  const topologyGraph =
    frozen?.topologyGraph ??
    sourceVersion?.topologyGraph ??
    (allowTemplateFallback ? template?.topologyGraph : null) ??
    instance.runtimeTopologyGraph ??
    null;
  const topologySpec =
    (frozen ? (frozen.topologySpec as RangeTemplateTopologySpec) : null) ??
    compiledInstanceTopology(compiledProvisionSpec, compiledSpec) ??
    sourceVersion?.topologySpec ??
    (allowTemplateFallback ? template?.topologySpec : null);

  if (!templateModulePath) {
    await params.failJob(job, instance, 'Template module path not found');
    return;
  }
  if (!topologySpec && !compiledSpec && !compiledProvisionSpec) {
    await params.failJob(job, instance, 'Template provisioning blueprint not found');
    return;
  }

  await ctx.runWorkerStep(reportStep, 'prepare', async () => { await ctx.updateRangeForClaim(job, { status: 'creating' }); });
  const billingTags = buildBillingTags({
    billingScope: instance.ownerUserId ? 'user' : 'platform', ownerUserId: instance.ownerUserId,
    rangeInstanceId: instance.id, singleInstanceBatchId: instance.singleInstanceBatchId ?? null,
    platformResourceType: 'range', billingStartAt: new Date(),
  });
  const cleanupContext = rangeContext.cloudAccountContextId && rangeContext.accountUid
    ? { id: rangeContext.cloudAccountContextId, accountUid: rangeContext.accountUid, regionId: rangeContext.defaultRegion }
    : null;
  const cleanupInput: RangeProvisionDestroyInput = {
    rangeInstanceId: instance.id, expiresAt: instance.expiresAt?.toISOString(), templateModulePath,
    allocatedCidr: instance.allocatedCidr, runtimeConfig: rangeContext,
    runtimeCredentials: frozen?.runtimeCredentials ?? instance.runtimeCredentials ?? undefined,
    topologyGraph, topologySpec, compiledProvisionSpec, compiledSpec,
    billingTags: {
      ...billingTags,
      PlatformCreateJobId: job.id,
      CloudProvider: rangeContext.provider,
      ...(rangeContext.cloudAccountContextId
        ? {
            CloudAccountContextId: rangeContext.cloudAccountContextId,
            CloudAccountUid: rangeContext.accountUid!,
            ExecutionBackend: 'opentofu',
          }
        : {}),
    },
    requirePersistedState: await rangeHasApplyEvidence(ctx.prisma, instance),
    signal,
  };
  params.onCleanupTarget(cleanupInput, cleanupContext);

  if (!(await ctx.ownsClaim(job, instance.instanceMode))) return;
  if (instance.teachingAttemptId || frozen?.teachingRangeLaunchRequestId) {
    if (!instance.teachingAttemptId || !frozen?.teachingRangeLaunchRequestId || !ctx.teachingClosures) {
      throw new Error('Teaching range launch requires its published-task source verifier');
    }
  } else if (frozen) {
    await assertRangeSnapshotImages(ctx, instance, frozen);
  }
  const replayApproval =
    (job.jobType === 'retry' || job.retryCount > 0) && topologyGraph && compiledProvisionSpec
      ? resolveReplayCreateApproval(instance, {
          topologyGraph: topologyGraph as Record<string, unknown>,
          compiledProvisionSpec: compiledProvisionSpec as Record<string, unknown>,
        } as ProvisionJobTopologySnapshot)
      : null;

  const result = await ctx.rangeProvisioner.create({
    ...cleanupInput,
    knownResourceSummary: ((await ctx.prisma.rangeInstance.findUnique({ where: { id: instance.id } })) as unknown as RangeInstanceRecord | null)?.resourceSummary ?? undefined,
    preserveWorkspaceState: job.jobType === 'retry' || job.retryCount > 0,
    ...(replayApproval ? { changeApproval: replayApproval } : {}),
    onExecutionZoneSelected: (zoneId) => freezeRangeExecutionZone(ctx, job, rangeContext, zoneId, signal),
    onHostCreationPhase: (deadlines) => persistHostCloudReleaseDeadlines(ctx, job, deadlines, signal),
    onResourceCreated: (event) => persistRangeCreationReceipt(ctx, job, instance, rangeContext, event, signal),
    onApplyStart: async () => {
      if (instance.teachingAttemptId && (await ctx.teachingClosures?.stopUnneededCreate(job, true))) {
        await ctx.finalizeDispatchedOperation(job, 'failed', 'TEACHING_ATTEMPT_CLOSED');
        throw new Error('Teaching attempt closed before range apply');
      }
      await params.onApplyStart();
      cleanupInput.requirePersistedState = true;
    },
    reportStep,
  });
  if (!(await ctx.ownsClaim(job, instance.instanceMode))) return;

  await ctx.runWorkerStep(reportStep, 'persist_access_entry', async () => {
    const current = (await ctx.prisma.rangeInstance.findUnique({ where: { id: instance.id } })) as unknown as RangeInstanceRecord | null;
    const mergedSummary: RangeResourceSummary = {
      ...result.resourceSummary, creationAttempted: current?.resourceSummary?.creationAttempted, executionContext: current?.resourceSummary?.executionContext,
    };
    const capturedDisks = mergedSummary.mode !== 'dry-run' && Object.keys(mergedSummary.hostIds ?? {}).length > 0;
    const resourceSummary = await captureRangeDisks(ctx, job, instance, mergedSummary, rangeContext, false);
    const runtimePayload: UpdateRangeInstanceInput = {
      runtimeTopologyGraph: topologyGraph,
      runtimeScenarioTemplateSpec:
        frozen?.scenarioTemplateSpec ??
        sourceVersion?.scenarioTemplateSpec ??
        (allowTemplateFallback ? template?.scenarioTemplateSpec : null) ??
        instance.runtimeScenarioTemplateSpec ??
        null,
      runtimeCompiledProvisionSpec: compiledProvisionSpec,
      runtimeCredentials: frozen?.runtimeCredentials ?? instance.runtimeCredentials ?? null,
      accessEntry: result.accessEntry, resourceSummary, errorSummary: null,
    };
    if (!capturedDisks) {
      await ctx.updateRangeForClaim(job, { status: 'creating', ...runtimePayload });
      await recordRangeResourceInventory(ctx.prisma, job, resourceSummary);
      await syncRangeInstanceBillingLedger({
        prisma: ctx.prisma, adminTx: ctx.adminTx, instance, regionId: rangeContext.defaultRegion,
        cloudAccountUid: rangeContext.accountUid, resourceSummary, sourceProvisionJobId: job.id, billingStartAt: instance.createdAt,
      });
      await ctx.updateRangeForClaim(job, { status: 'running' });
    } else {
      await ctx.updateRangeForClaim(job, { status: 'running', ...runtimePayload });
    }
    await syncOpenStackRangePortMappings(ctx, {
      instance, current, accountContext: rangeContext, accessEntry: result.accessEntry, resourceSummary,
      runtimeCredentials: frozen?.runtimeCredentials ?? instance.runtimeCredentials ?? null, phase: 'create',
    });
  });

  await params.onSucceeded();
}
