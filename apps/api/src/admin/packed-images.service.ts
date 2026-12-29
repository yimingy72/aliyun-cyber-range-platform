import { Injectable, ConflictException, ForbiddenException, NotFoundException, Optional } from '@nestjs/common';
import { getCurrentCloudWorkspaceId, runInSystemCloudWorkspaceScope } from '../auth/cloud-workspace-scope';
import { listExecutionCloudWorkspaces, runInExecutionCloudWorkspace } from '../auth/background-cloud-workspace';
import { SystemConfigService } from './system-config.service';
import type { BillingLedgerResourceRecord, CloudImageSnapshotRecord, PackedImageArtifactRecord, PlatformImageAssetRecord, ProvisionJobRecord, RangeInstanceRecord, UpdatePackedImageArtifactInput } from './admin-record.types';
import { PrismaService } from '../database/prisma.service';
import { AdminTransactionsService, listPlatformImageAssetsQuery, PLATFORM_IMAGE_ASSET_TAG_INCLUDE, toPlatformImageAssetRecord } from '../database/admin-transactions.service';
import { collectPlatformImageAssetQuery, createBillingLedgerResourceQuery, findBillingLedgerResourceQuery, getPlatformImageAssetByIdQuery, updateBillingLedgerResourceQuery } from '../database/admin-queries';
import { CloudAccountContextsService, type CloudAccountContextCredentials } from './cloud-account-contexts.service';
import { buildAliyunTagParameters, buildBillingTags } from './billing-tagging';
import type { SessionUserProfile } from '../auth/admin-auth.types';
import { imageRpc, cloudItems, cloudTags, cloudTotal, cloudPage } from './aliyun-image-rpc';
import { isImageDeletionRejection } from './image-deletion-rejection';
import { randomUUID } from 'node:crypto';
import { PackedImageCloudError, safePackedCloudCode, packedImageDiagnostic, readPackedImageDiagnostic, encodePackedImageDiagnostic, type PackedImagePhase } from './packed-image-diagnostic';
import { collectAliyunPackSnapshotBaseline } from './aliyun-snapshot-ecs-evidence';
import { encryptPackedImageAssetConfig, readPackedImageAssetConfig, type PackedImageAssetConfig } from './packed-image-asset-config';
import { readAliyunPackedImageRejection } from './aliyun-packed-image-rejection';
import { packedImageTaskView } from './packed-image-task-view';
import { assertPowerAllowsMutation } from './instance-power-types';
import { OpenStackRequestError } from './openstack-client';
import { isOpenStackIdentifier } from './openstack-types';
import {
  createOpenStackImageClient,
  isOpenStackImageActiveStatus,
  isOpenStackImageCreatingStatus,
  isOpenStackImageFailedStatus,
  mapOpenStackImageToSnapshot,
  parseOpenStackBlockDeviceMapping,
} from './openstack-image-helpers';

type Image = { ImageType?: string; ImageSize?: number | null; ImageId: string; ImageName?: string; Status: string; Progress?: string; Tags?: unknown; DiskDeviceMappings?: { DiskDeviceMapping?: Array<{ SnapshotId?: string }> } };
type Snapshot = { SnapshotId: string; SourceDiskId?: string; SourceSnapshotId?: string; RegionId?: string; CreationTime?: string; Usage?: string; Tags?: unknown };
const ACTIVE = ['pending', 'creating', 'deleting'];
type LeasedContext = CloudAccountContextCredentials & { artifactLease?: { id: string; token: string } };
type TaskReader = Pick<SessionUserProfile, 'id' | 'role'>;

@Injectable()
export class PackedImagesService {
  private readonly rejectionChecks = new Map<string, number>();
  private readonly adminTx: AdminTransactionsService;
  constructor(private readonly prisma: PrismaService, private readonly contexts: CloudAccountContextsService,
    @Optional() private readonly systemConfigService?: SystemConfigService, @Optional() adminTx?: AdminTransactionsService) {
    this.adminTx = adminTx ?? new AdminTransactionsService(prisma);
  }

  async listTasks(user: TaskReader, sourceId?: string) {
    const all = await this.prisma.packedImageArtifact.findMany({ orderBy: { createdAt: 'desc' } }) as unknown as PackedImageArtifactRecord[];
    const rows = all.filter(row => this.canReadTask(row, user)
      && (!sourceId || row.sourceRangeInstanceId === sourceId)).sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    return Promise.all(rows.map(row => this.taskView(row)));
  }

  async getTask(id: string, user: TaskReader) {
    return this.taskView(await this.accessibleTask(id, user));
  }

  async verifyTask(id: string, user: TaskReader) {
    const task = await this.accessibleTask(id, user);
    // Reconciliation never submits CreateImage or starts/resumes a deletion.
    if (['pending', 'creating'].includes(task.status) || task.status === 'failed' && task.imageId) {
      await this.withClaim(id, true, token => this.refreshClaimed(id, token, true));
    }
    return this.getTask(id, user);
  }

  private canReadTask(row: PackedImageArtifactRecord, user: TaskReader) {
    return (row.cloudWorkspaceId ?? 'legacy-unbound') === (getCurrentCloudWorkspaceId() ?? 'legacy-unbound')
      && (user.role === 'admin' || row.ownerUserId === user.id);
  }

  private async accessibleTask(id: string, user: TaskReader) {
    const row = await this.require(id);
    if (!this.canReadTask(row, user)) throw new NotFoundException('打包任务不存在或无权访问。');
    return row;
  }

  private async taskView(row: PackedImageArtifactRecord) {
    const [asset, source, snapshot] = await Promise.all([
      row.platformImageAssetId ? getPlatformImageAssetByIdQuery(this.prisma, row.platformImageAssetId) : null,
      this.prisma.rangeInstance.findUnique({ where: { id: row.sourceRangeInstanceId } }) as unknown as Promise<RangeInstanceRecord | null>,
      row.sourceSnapshotId ? this.prisma.cloudImageSnapshot.findUnique({ where: { id: row.sourceSnapshotId } }) as unknown as Promise<CloudImageSnapshotRecord | null> : null,
    ]);
    return packedImageTaskView(row, asset, source, snapshot);
  }

  async begin(input: { cloudAccountContextId: string; cloudAccountUid: string; regionId: string; ownerUserId: string; sourceRangeInstanceId: string; sourceHostKey: string; sourceInstanceId: string }, context: CloudAccountContextCredentials, assetConfig?: PackedImageAssetConfig, actor?: Pick<SessionUserProfile, 'id'>) {
    this.assertContext(input, context);
    if (context.provider === 'openstack') {
      return this.beginOpenStack(input, context, assetConfig, actor);
    }
    const body = await imageRpc(context, 'DescribeDisks', { InstanceId: input.sourceInstanceId, PageNumber: '1', PageSize: '100' });
    const disks = cloudItems<{ DiskId?: string }>(body, 'Disks', 'Disk');
    const sourceDiskIds = disks.map(item => item.DiskId ?? '');
    if (!sourceDiskIds.length || sourceDiskIds.some(id => !/^d-/.test(id)) || new Set(sourceDiskIds).size !== sourceDiskIds.length || cloudTotal(body) !== sourceDiskIds.length) {
      throw new ConflictException('无法确认源实例的完整磁盘清单，未提交镜像打包。');
    }
    const submissionToken = randomUUID();
    const artifact = await this.adminTx.withSingleInstanceControlLock(async () => {
      const existing = (await this.prisma.packedImageArtifact.findMany({ where: { cloudAccountUid: input.cloudAccountUid, regionId: input.regionId,
        sourceInstanceId: input.sourceInstanceId }, orderBy: { createdAt: 'desc' } }) as unknown as PackedImageArtifactRecord[]).find(item => (item.cloudProvider ?? 'alibaba_cloud') === context.provider && ACTIVE.includes(item.status));
      if (existing) throw new ConflictException({ message: '该实例已有尚未确认或清理中的打包任务，请先核验原任务，避免重复生成计费快照。', packedImageArtifactId: existing.id });
      const source = await this.prisma.rangeInstance.findUnique({ where: { id: input.sourceRangeInstanceId } }) as unknown as RangeInstanceRecord | null;
      if (source) {
        assertPowerAllowsMutation(source);
        const job = source.lastJobId && await this.prisma.provisionJob.findUnique({ where: { id: source.lastJobId } });
        if (job && job.rangeInstanceId === source.id && job.jobType === 'change_expiry' && ['pending', 'running'].includes(job.status))
          throw new ConflictException('实例正在修改回收时间，请等待完成后打包镜像。');
      }
      const identity = { ...input, creatorUserId: actor?.id ?? null, id: randomUUID(), cloudProvider: context.provider, cloudWorkspaceId: source?.cloudWorkspaceId ?? getCurrentCloudWorkspaceId() ?? 'legacy-unbound', sourceDiskIds };
      const assetConfigCiphertext = assetConfig ? encryptPackedImageAssetConfig(identity, assetConfig) : undefined;
      const sourceSnapshotBaseline = await collectAliyunPackSnapshotBaseline({ ...context, cloudAccountContextId: context.id }, identity);
      // Missing audit permissions or inventory cannot block a pack or trigger another create.
      // Keep the artifact; source-ECS billing remains pending without this historical baseline.
      return this.prisma.packedImageArtifact.create({ data: { ...identity,
        ...(sourceSnapshotBaseline ? { sourceSnapshotBaseline: sourceSnapshotBaseline as any } : {}), ...(assetConfigCiphertext ? { assetConfigCiphertext } : {}),
        leaseToken: submissionToken, leaseExpiresAt: new Date(Date.now() + 300_000) } }) as unknown as Promise<PackedImageArtifactRecord>;
    });
    return { ...artifact, submissionToken };
  }

  endSubmission(id: string, token: string) { return this.adminTx.releasePackedImageArtifactClaim(id, token); }
  updateClaimed(id: string, token: string, input: UpdatePackedImageArtifactInput) {
    return this.adminTx.withPackedImageArtifactClaim(id, token, tx => tx.packedImageArtifact.update({ where: { id }, data: input }) as unknown as Promise<PackedImageArtifactRecord>);
  }

  async persistAsset(artifact: PackedImageArtifactRecord, snapshotId: string, db: PrismaService, available: boolean) {
    const source = await db.cloudImageSnapshot.findUnique({ where: { id: snapshotId } }) as unknown as CloudImageSnapshotRecord | null;
    if (!source || source.provider !== (artifact.cloudProvider ?? 'alibaba_cloud') || source.accountUid !== artifact.cloudAccountUid
      || source.regionId !== artifact.regionId || (source.cloudWorkspaceId ?? 'legacy-unbound') !== (artifact.cloudWorkspaceId ?? 'legacy-unbound')
      || source.scope !== 'custom' || source.imageId !== artifact.imageId || available && !source.isAvailable) throw new ConflictException('打包资产的镜像来源或冻结上下文不匹配。');
    const config = readPackedImageAssetConfig(artifact, artifact.assetConfigCiphertext);
    const existing = (await listPlatformImageAssetsQuery(db, { provider: source.provider, accountUid: artifact.cloudAccountUid, regionId: artifact.regionId }))
      .find(asset => asset.imageId === source.imageId);
    if (existing && (existing.ownerUserId !== artifact.ownerUserId
      || (existing.cloudWorkspaceId ?? 'legacy-unbound') !== (artifact.cloudWorkspaceId ?? 'legacy-unbound')
      || existing.sourceSnapshotId && existing.sourceSnapshotId !== source.id)) throw new ConflictException('打包镜像资产的 owner、工作空间或来源不匹配，拒绝接管。');
    if (artifact.platformImageAssetId && existing?.id !== artifact.platformImageAssetId) throw new ConflictException('打包资产关联不匹配，拒绝替换原归属。');
    const legacyIncomplete = !config && !existing?.defaultHostName && !existing?.defaultPassword;
    const asset = await collectPlatformImageAssetQuery(db, { preserveExisting: true, snapshotId: source.id,
      ...(config ?? { displayName: source.sourceImageName || source.imageId }), ownerUserId: artifact.ownerUserId, creatorUserId: artifact.creatorUserId ?? null, visibility: 'private' });
    // Legacy missing defaults remain NULL and disabled until an owner explicitly reviews them.
    const rawEnabled = await db.platformImageAsset.update({ where: { id: asset.id }, data: { enabled: available && (!legacyIncomplete || Boolean(existing?.enabled)) }, include: PLATFORM_IMAGE_ASSET_TAG_INCLUDE });
    const platformImageAsset = toPlatformImageAssetRecord(rawEnabled as any);
    return { platformImageAsset, legacyIncomplete };
  }

  async restoreAsset(id: string, snapshotId: string, displayName: string) {
    return this.withClaim(id, true, token => this.adminTx.withPackedImageArtifactClaim(id, token, async tx => {
      const artifact = (await tx.packedImageArtifact.findUnique({ where: { id } }) as unknown as PackedImageArtifactRecord)!;
      const source = await tx.cloudImageSnapshot.findUnique({ where: { id: snapshotId } }) as unknown as CloudImageSnapshotRecord | null;
      if (artifact.status !== 'available' || !source?.isAvailable || source.imageId !== artifact.imageId) throw new ConflictException('打包镜像尚不可用或已进入清理，不能重新收录。');
      const asset = await collectPlatformImageAssetQuery(tx, { preserveExisting: true, snapshotId, displayName, ownerUserId: artifact.ownerUserId, creatorUserId: artifact.creatorUserId ?? null, visibility: 'private' });
      await tx.packedImageArtifact.update({ where: { id }, data: { platformImageAssetId: asset.id } });
      // Recollecting a catalog asset does not restart billing or change the resource's creator.
      const ledgers = await tx.billingLedgerResource.findMany({ orderBy: { createdAt: 'desc' } }) as unknown as BillingLedgerResourceRecord[];
      for (const ledger of ledgers) {
        if (ledger.cloudAccountUid === artifact.cloudAccountUid && ledger.regionId === artifact.regionId
          && ledger.ownerUserId === artifact.ownerUserId && ledger.tagsSnapshot.PlatformPackedImageArtifactId === artifact.id
          && (ledger.cloudResourceType === 'image' && ledger.cloudResourceId === artifact.imageId
            || ledger.cloudResourceType === 'snapshot' && artifact.backingSnapshotIds.includes(ledger.cloudResourceId))) {
          await updateBillingLedgerResourceQuery(tx, ledger.id, { platformImageAssetId: asset.id });
        }
      }
      return asset;
    }));
  }

  async hasPending(input: { regionId?: string; imageId?: string | null; sourceSnapshotId?: string | null; platformImageAssetId?: string | null }) {
    const all = await this.prisma.packedImageArtifact.findMany({ where: input.regionId ? { regionId: input.regionId } : {}, orderBy: { createdAt: 'desc' } }) as unknown as PackedImageArtifactRecord[];
    return all.some(item => ACTIVE.includes(item.status) && ((input.imageId && item.imageId === input.imageId) || (input.sourceSnapshotId && item.sourceSnapshotId === input.sourceSnapshotId) || (input.platformImageAssetId && item.platformImageAssetId === input.platformImageAssetId)));
  }

  async refreshPending() {
    const spaces = await runInSystemCloudWorkspaceScope(() => listExecutionCloudWorkspaces(this.systemConfigService));
    const allowed = spaces ? new Set(spaces.map(space => space.id)) : null;
    const rows = ((await runInSystemCloudWorkspaceScope(() => this.prisma.packedImageArtifact.findMany({ orderBy: { createdAt: 'desc' } }))) as unknown as PackedImageArtifactRecord[])
      .filter(item => ACTIVE.includes(item.status) && (!allowed || item.cloudWorkspaceId && allowed.has(item.cloudWorkspaceId)))
      .sort((a, b) => (a.lastPolledAt?.getTime() ?? 0) - (b.lastPolledAt?.getTime() ?? 0)).slice(0, 20);
    let failed = false;
    for (const row of rows) {
      try {
        await runInExecutionCloudWorkspace(this.systemConfigService, row.cloudWorkspaceId,
          () => this.refresh(row.id), { provider: row.cloudProvider ?? 'alibaba_cloud', accountUid: row.cloudAccountUid });
      } catch { failed = true; }
    }
    if (failed) throw new Error('Packed image polling failed for a source workspace; other pending artifacts were still processed');
  }

  async refresh(id: string) {
    return this.withClaim(id, false, (token) => this.refreshClaimed(id, token));
  }

  private async refreshClaimed(id: string, token: string, manual = false) {
    let artifact = await this.require(id);
    let phase: PackedImagePhase = 'account_context';
    let diagnosticContext: LeasedContext | undefined;
    try {
      if (manual && ['deleting', 'deleted'].includes(artifact.status)) return artifact;
      if (!ACTIVE.includes(artifact.status) && !(manual && artifact.status === 'failed' && artifact.imageId)) return artifact;
      artifact = await this.updateClaimed(id, token, { lastPolledAt: new Date() });
      const context = await this.boundContext(artifact, token);
      diagnosticContext = context;
      if (artifact.status === 'deleting') {
        phase = 'cleanup';
        return context.provider === 'openstack'
          ? await this.processOpenStackCleanup(artifact, context)
          : await this.processCleanup(artifact, context);
      }
      if (context.provider === 'openstack') {
        return await this.refreshOpenStackClaimed(artifact, context, token);
      }
      let images: Image[];
      phase = 'describe_image';
      if (artifact.imageId) {
        images = await this.describeImages(context, { ImageId: artifact.imageId });
      } else {
        images = await this.describeImages(context, { 'Tag.1.Key': 'PlatformPackedImageArtifactId', 'Tag.1.Value': artifact.id, ImageOwnerAlias: 'self' });
      }
      if (!images.length) {
        if (context.provider === 'alibaba_cloud' && !artifact.imageId && !artifact.backingSnapshotIds.length
          && Date.now() - (this.rejectionChecks.get(id) ?? 0) >= (manual ? 10_000 : 120_000)) {
          this.rejectionChecks.set(id, Date.now());
          let auditDiagnostic: { phase: 'rejection_audit'; cloudErrorCode: string; cloudRequestId?: string } | undefined;
          const rejected = await readAliyunPackedImageRejection(artifact, context, { onUnavailable: diagnostic => { auditDiagnostic = diagnostic; } });
          if (rejected) {
            this.rejectionChecks.delete(id);
            return this.updateClaimed(id, token, { status: 'failed', completedAt: new Date(), errorMessage: encodePackedImageDiagnostic(rejected) });
          }
          if (auditDiagnostic) return this.updateClaimed(id, token, { errorMessage: encodePackedImageDiagnostic(auditDiagnostic) });
        }
        if (artifact.imageId) return this.updateClaimed(id, token, { errorMessage: encodePackedImageDiagnostic({ phase: 'describe_image', cloudErrorCode: 'ImageNotVisible' }) });
        return artifact;
      }
      this.rejectionChecks.delete(id);
      if (images.length !== 1) throw new PackedImageCloudError('verify_image', 'MultipleImagesMatched');
      const image = images[0];
      phase = 'verify_image';
      this.assertImage(artifact, image);
      if (!artifact.imageId) artifact = await this.updateClaimed(id, token, { imageId: image.ImageId, status: 'creating' });
      await this.upsertLedger(artifact, image.ImageId, 'image', token);
      const snapshotIds = this.snapshotIds(image);
      if (image.Status === 'Available' && !snapshotIds.length) throw new PackedImageCloudError('snapshot_verify', 'SnapshotBindingsIncomplete');
      if (snapshotIds.length) {
        phase = 'snapshot_verify';
        await this.captureSnapshots(artifact, context, snapshotIds);
        artifact = await this.require(id);
      }
      const status = image.Status === 'Available' ? 'available' : /Failed|UnAvailable/i.test(image.Status) ? 'failed' : 'creating';
      phase = 'persist_catalog';
      return await this.adminTx.withPackedImageArtifactClaim(id, token, async (tx, txAdmin) => {
        await txAdmin.upsertImageSnapshots({ provider: context.provider, accountUid: artifact.cloudAccountUid, regionId: artifact.regionId, scope: 'custom', snapshots: [{ imageId: image.ImageId, sourceImageName: image.ImageName || image.ImageId, minimumSystemDiskSize: image.ImageSize, status: image.Progress && image.Status !== 'Available' ? `${image.Status} ${image.Progress}` : image.Status, isAvailable: image.Status === 'Available', lastSyncedAt: new Date() }] });
        const [source] = await tx.cloudImageSnapshot.findMany({ where: { provider: context.provider, accountUid: artifact.cloudAccountUid, regionId: artifact.regionId, scope: 'custom', imageId: image.ImageId }, orderBy: { createdAt: 'desc' } });
        const { platformImageAsset, legacyIncomplete } = await this.persistAsset(artifact, source.id, tx, status === 'available');
        const updated = await tx.packedImageArtifact.update({ where: { id }, data: { sourceSnapshotId: source.id, platformImageAssetId: platformImageAsset.id, status,
          ...(['available', 'failed'].includes(status) ? { completedAt: new Date() } : {}),
          errorMessage: status === 'failed' ? encodePackedImageDiagnostic({ phase: 'create_image', cloudErrorCode: image.Status }) : legacyIncomplete ? encodePackedImageDiagnostic({ phase: 'persist_asset', cloudErrorCode: 'OriginalDefaultsMissing' }) : null } }) as unknown as PackedImageArtifactRecord;
        await this.upsertLedger(updated, image.ImageId, 'image', undefined, tx);
        for (const sid of updated.backingSnapshotIds) await this.upsertLedger(updated, sid, 'snapshot', undefined, tx);
        return updated;
      });
    } catch (error) {
      // A later failed observation must not erase the original bounded submission rejection receipt.
      const original = readPackedImageDiagnostic(artifact.errorMessage);
      if (!artifact.imageId && original.phase === 'create_image' && original.cloudErrorCode !== 'UNKNOWN') return artifact;
      return this.updateClaimed(id, token, { errorMessage: encodePackedImageDiagnostic(packedImageDiagnostic(error, phase, diagnosticContext ? [diagnosticContext.accessKeyId, diagnosticContext.accessKeySecret] : [])) });
    }
  }

  async cleanup(snapshotId: string, currentUser: SessionUserProfile) {
    const [artifact] = await this.prisma.packedImageArtifact.findMany({ where: { sourceSnapshotId: snapshotId }, orderBy: { createdAt: 'desc' } }) as unknown as PackedImageArtifactRecord[];
    if (!artifact) throw new ConflictException('仅支持有完整来源记录的新平台打包镜像；旧镜像或外部快照不能自动回收。');
    if (currentUser.role !== 'admin' && artifact.ownerUserId !== currentUser.id) throw new ForbiddenException('镜像不属于当前用户。');
    if (artifact.status === 'deleted') return this.cleanupView(artifact);
    return this.withClaim(artifact.id, true, (token) => this.cleanupClaimed(artifact, token));
  }

  private async cleanupClaimed(artifact: PackedImageArtifactRecord, token: string) {
    artifact = await this.require(artifact.id);
    if (artifact.status === 'deleted') return this.cleanupView(artifact);
    if (!artifact.imageId) throw new ConflictException('云镜像身份尚未确认，等待打包状态恢复。');
    const context = await this.boundContext(artifact, token);
    if (context.provider === 'openstack') {
      return this.cleanupOpenStackClaimed(artifact, context, token);
    }
    const previousStatus = artifact.status;
    if (artifact.status !== 'deleting') {
      const [image] = await this.describeImages(context, { ImageId: artifact.imageId! });
      if (image) {
        this.assertImage(artifact, image);
        if (image.Status !== 'Available' && !/Failed|UnAvailable/i.test(image.Status)) throw new ConflictException('镜像仍在创建，完成前不能回收。');
      }
      const ids = image ? this.snapshotIds(image) : artifact.backingSnapshotIds;
      if (!ids.length) throw new ConflictException('云镜像未返回确切 backing snapshot，拒绝清理。');
      if (image) await this.captureSnapshots(artifact, context, ids);
    }
    try { return this.cleanupView(await this.processCleanup(await this.require(artifact.id), context)); }
    catch (error) {
      await this.updateClaimed(artifact.id, token, isImageDeletionRejection(error)
        ? { status: previousStatus, errorMessage: '云厂商拒绝删除镜像，请核对权限后重试。' }
        : { errorMessage: '云资源清理未确认，确切快照清单和已删除进度已保留，请重试。' });
      throw new ConflictException({ message: '云资源清理未确认，材料已保留，可用相同 snapshotId 重试。', packedImageArtifactId: artifact.id });
    }
  }

  private async processCleanup(artifact: PackedImageArtifactRecord, context: LeasedContext) {
    const token = context.artifactLease!.token;
    if (!artifact.imageId || !artifact.backingSnapshotIds.length) throw new ConflictException('清理证明不完整。');
    if (!artifact.cloudImageDeletedAt) {
      const source = { cloudWorkspaceId: artifact.cloudWorkspaceId, provider: context.provider, accountUid: artifact.cloudAccountUid,
        regionId: artifact.regionId, imageId: artifact.imageId };
      const [image] = await this.describeImages(context, { ImageId: artifact.imageId });
      if (image) {
        this.assertImage(artifact, image);
        if (/^deleting\b/i.test(image.Status)) throw new ConflictException('云镜像删除尚未确认。');
        if (this.snapshotIds(image).sort().join(',') !== [...artifact.backingSnapshotIds].sort().join(',')) throw new ConflictException('镜像快照绑定发生变化，拒绝清理。');
      }
      if (image || artifact.status !== 'deleting') {
        for (const sid of artifact.backingSnapshotIds) await this.assertExclusiveSnapshot(artifact, context, sid);
      }
      const reservation = await this.adminTx.guardCloudImageRemoval(source, true);
      if (image && !reservation) throw new ConflictException('云镜像删除尚未确认。');
      try {
        if (artifact.status !== 'deleting') artifact = await this.updateClaimed(artifact.id, token, { status: 'deleting', errorMessage: null });
      } catch (error) {
        if (reservation) await this.adminTx.restoreRejectedCloudImageRemoval(reservation);
        throw error;
      }
      if (image && reservation) {
        try {
          await this.rpc(context, 'DeleteImage', { ImageId: source.imageId, Force: 'false' });
        } catch (error) {
          if (isImageDeletionRejection(error)) await this.adminTx.restoreRejectedCloudImageRemoval(reservation);
          throw error;
        }
      }
      await this.adminTx.disableCloudImageAssets(source);
      if (image && (await this.describeImages(context, { ImageId: source.imageId })).length) throw new ConflictException('云镜像删除尚未确认。');
      artifact = await this.updateClaimed(artifact.id, token, { cloudImageDeletedAt: new Date(), errorMessage: null });
    }
    await this.releaseLedger(artifact, artifact.imageId!, 'image', token);
    for (const sid of artifact.backingSnapshotIds) {
      if (artifact.deletedSnapshotIds.includes(sid)) { await this.releaseLedger(artifact, sid, 'snapshot', token); continue; }
      const snapshot = await this.describeSnapshot(context, sid);
      if (snapshot) {
        await this.assertSnapshotProof(artifact, snapshot);
        if ((await this.describeImages(context, { SnapshotId: sid })).length) throw new ConflictException('快照仍被其它镜像引用，拒绝回收。');
        if (snapshot.Usage === 'disk' || snapshot.Usage === 'image_disk') throw new ConflictException('快照仍被磁盘使用，拒绝回收。');
        await this.rpc(context, 'DeleteSnapshot', { SnapshotId: sid, Force: 'false' });
        if (await this.describeSnapshot(context, sid)) throw new ConflictException('云快照删除尚未确认。');
      }
      artifact = await this.updateClaimed(artifact.id, token, { deletedSnapshotIds: [...artifact.deletedSnapshotIds, sid] });
      await this.releaseLedger(artifact, sid, 'snapshot', token);
    }
    return this.adminTx.withPackedImageArtifactClaim(artifact.id, token, async (tx, txAdmin) => {
      if (artifact.sourceSnapshotId) {
        await tx.platformImageAsset.deleteMany({ where: { sourceSnapshotId: artifact.sourceSnapshotId } });
        await txAdmin.upsertImageSnapshots({ provider: context.provider, accountUid: artifact.cloudAccountUid, regionId: artifact.regionId, scope: 'custom', snapshots: [{ imageId: artifact.imageId!, sourceImageName: artifact.imageId!, status: 'Deleted', isAvailable: false, lastSyncedAt: new Date() }] });
      }
      return tx.packedImageArtifact.update({ where: { id: artifact.id }, data: { status: 'deleted', completedAt: new Date(), errorMessage: null } }) as unknown as Promise<PackedImageArtifactRecord>;
    });
  }

  private async captureSnapshots(artifact: PackedImageArtifactRecord, context: LeasedContext, ids: string[]) {
    if (ids.length !== artifact.sourceDiskIds.length) {
      throw new ConflictException('打包镜像快照清单未覆盖全部源磁盘，等待完整结果。');
    }
    if (artifact.backingSnapshotIds.length && artifact.backingSnapshotIds.sort().join(',') !== [...ids].sort().join(',')) throw new ConflictException('已记录的打包快照绑定发生变化。');
    // Save the binding before cloud tagging; a denied tag request must not lose billable identities.
    await this.updateClaimed(artifact.id, context.artifactLease!.token, { backingSnapshotIds: ids });
    const capturedDisks = new Set<string>();
    for (const sid of ids) {
      const snapshot = await this.describeSnapshot(context, sid);
      if (!snapshot || !this.isFreshSourceSnapshot(artifact, snapshot)) {
        throw new ConflictException('快照来源、地域或创建时间不匹配，拒绝标记外部快照。');
      }
      if (capturedDisks.has(snapshot.SourceDiskId!)) throw new ConflictException('打包快照重复引用同一源磁盘，拒绝不完整清单。');
      capturedDisks.add(snapshot.SourceDiskId!);
      const existingTags = cloudTags(snapshot.Tags);
      if ((existingTags.PlatformPackedImageArtifactId && existingTags.PlatformPackedImageArtifactId !== artifact.id)
        || (existingTags.PlatformUserId && existingTags.PlatformUserId !== artifact.ownerUserId)
        || (existingTags.CreatedBy && existingTags.CreatedBy !== 'cyber-range-platform')) {
        throw new ConflictException('快照已有其它来源或 owner 标记，拒绝覆盖。');
      }
    }
    for (const sid of ids) {
      await this.upsertLedger(artifact, sid, 'snapshot', context.artifactLease!.token);
    }
    for (const sid of ids) {
      await this.rpc(context, 'TagResources', { ResourceType: 'snapshot', 'ResourceId.1': sid, ...buildAliyunTagParameters({ ...this.tags(artifact), PlatformResourceType: 'snapshot' }) });
    }
    await this.updateClaimed(artifact.id, context.artifactLease!.token, { backingSnapshotIds: ids });
  }

  private isFreshSourceSnapshot(artifact: PackedImageArtifactRecord, snapshot: Snapshot) {
    return snapshot.SnapshotId.startsWith('s-') && snapshot.RegionId === artifact.regionId && !snapshot.SourceSnapshotId
      && !!snapshot.SourceDiskId && artifact.sourceDiskIds.includes(snapshot.SourceDiskId)
      && !!snapshot.CreationTime && Number.isFinite(Date.parse(snapshot.CreationTime)) && Date.parse(snapshot.CreationTime) >= artifact.createdAt.getTime() - 30_000
      && Date.parse(snapshot.CreationTime) <= Date.now() + 30_000;
  }

  private async assertSnapshotProof(artifact: PackedImageArtifactRecord, snapshot: Snapshot) {
    const tags = cloudTags(snapshot.Tags);
    if (!this.isFreshSourceSnapshot(artifact, snapshot) || tags.PlatformPackedImageArtifactId !== artifact.id || tags.PlatformUserId !== artifact.ownerUserId || tags.CreatedBy !== 'cyber-range-platform') throw new ConflictException('快照来源或 owner 证明不匹配。');
    const ledgers = await this.prisma.billingLedgerResource.findMany({ orderBy: { createdAt: 'desc' } }) as unknown as BillingLedgerResourceRecord[];
    const ledger = ledgers.find(item => item.cloudProvider === (artifact.cloudProvider ?? 'alibaba_cloud') && item.cloudAccountUid === artifact.cloudAccountUid && item.regionId === artifact.regionId && item.cloudResourceType === 'snapshot' && item.cloudResourceId === snapshot.SnapshotId && item.ownerUserId === artifact.ownerUserId && item.tagsSnapshot.PlatformPackedImageArtifactId === artifact.id);
    if (!ledger) throw new ConflictException('快照缺少匹配的打包台账证明。');
  }

  private async assertExclusiveSnapshot(artifact: PackedImageArtifactRecord, context: CloudAccountContextCredentials, sid: string) {
    const snapshot = await this.describeSnapshot(context, sid);
    if (!snapshot) throw new ConflictException('快照在建立清理证明前已消失。');
    await this.assertSnapshotProof(artifact, snapshot);
    if ((await this.describeImages(context, { SnapshotId: sid })).some(image => image.ImageId !== artifact.imageId)) throw new ConflictException('快照被其它镜像共享，拒绝回收。');
    if (snapshot.Usage === 'disk' || snapshot.Usage === 'image_disk') throw new ConflictException('快照被磁盘使用，拒绝回收。');
  }

  async upsertLedger(artifact: PackedImageArtifactRecord, cloudResourceId: string, cloudResourceType: 'image' | 'snapshot', token?: string, db: PrismaService = this.prisma): Promise<void> {
    if (token) return this.adminTx.withPackedImageArtifactClaim(artifact.id, token, claimed => this.upsertLedger(artifact, cloudResourceId, cloudResourceType, undefined, claimed));
    const provider = artifact.cloudProvider ?? 'alibaba_cloud';
    const existing = await findBillingLedgerResourceQuery(db, { cloudProvider: provider, regionId: artifact.regionId, cloudResourceId, cloudResourceType });
    if (existing && (existing.cloudAccountUid !== artifact.cloudAccountUid || existing.ownerUserId !== artifact.ownerUserId || (existing.tagsSnapshot.PlatformPackedImageArtifactId && existing.tagsSnapshot.PlatformPackedImageArtifactId !== artifact.id))) throw new ConflictException('资源台账 owner、来源或云账号不匹配。');
    const sourceInstance = await db.rangeInstance.findUnique({ where: { id: artifact.sourceRangeInstanceId } }) as unknown as RangeInstanceRecord | null;
    const sourceEcs = await findBillingLedgerResourceQuery(db, { cloudProvider: provider, regionId: artifact.regionId, cloudResourceId: artifact.sourceInstanceId, cloudResourceType: 'ecs' });
    const provenSourceEcs = sourceEcs?.cloudAccountUid === artifact.cloudAccountUid && sourceEcs.ownerUserId === artifact.ownerUserId && sourceEcs.rangeInstanceId === artifact.sourceRangeInstanceId ? sourceEcs : null;
    const jobs = await db.provisionJob.findMany({ where: { rangeInstanceId: artifact.sourceRangeInstanceId }, orderBy: { createdAt: 'desc' } }) as unknown as ProvisionJobRecord[];
    const sourceJob = jobs.filter(job => job.rangeInstanceId === artifact.sourceRangeInstanceId && job.jobType === 'create' && job.status === 'succeeded').sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())[0];
    const tagsSnapshot: Record<string, string> = { ...this.tags(artifact), CloudProvider: provider, CloudAccountUid: artifact.cloudAccountUid, CloudAccountContextId: artifact.cloudAccountContextId };
    const singleInstanceBatchId = provenSourceEcs?.singleInstanceBatchId ?? sourceInstance?.singleInstanceBatchId ?? existing?.singleInstanceBatchId ?? null;
    if (singleInstanceBatchId) tagsSnapshot.SingleInstanceBatchId = singleInstanceBatchId;
    const data = { billingScope: 'user' as const, ownerUserId: artifact.ownerUserId, rangeInstanceId: artifact.sourceRangeInstanceId, singleInstanceBatchId, sourceProvisionJobId: provenSourceEcs?.sourceProvisionJobId ?? existing?.sourceProvisionJobId ?? sourceJob?.id ?? null, platformImageAssetId: artifact.platformImageAssetId, releasedAt: null, tagsSnapshot };
    if (existing) await updateBillingLedgerResourceQuery(db, existing.id, data);
    else await createBillingLedgerResourceQuery(db, { ...data, cloudProvider: provider, cloudAccountUid: artifact.cloudAccountUid, regionId: artifact.regionId, cloudResourceId, cloudResourceType, billingStartAt: artifact.createdAt });
  }

  private async releaseLedger(artifact: PackedImageArtifactRecord, id: string, type: 'image' | 'snapshot', token: string) {
    return this.adminTx.withPackedImageArtifactClaim(artifact.id, token, async tx => {
      const rows = await tx.billingLedgerResource.findMany({ orderBy: { createdAt: 'desc' } }) as unknown as BillingLedgerResourceRecord[];
      for (const item of rows.filter(item => item.cloudProvider === (artifact.cloudProvider ?? 'alibaba_cloud') && item.cloudAccountUid === artifact.cloudAccountUid && item.regionId === artifact.regionId && item.cloudResourceId === id && item.cloudResourceType === type && item.tagsSnapshot.PlatformPackedImageArtifactId === artifact.id && !item.releasedAt)) {
        await updateBillingLedgerResourceQuery(tx, item.id, { releasedAt: new Date() });
      }
    });
  }

  private tags(artifact: Pick<PackedImageArtifactRecord, 'id' | 'ownerUserId' | 'sourceRangeInstanceId' | 'sourceHostKey' | 'platformImageAssetId' | 'createdAt'>) {
    return buildBillingTags({ billingScope: 'user', ownerUserId: artifact.ownerUserId, rangeInstanceId: artifact.sourceRangeInstanceId, platformImageAssetId: artifact.platformImageAssetId, platformHostKey: artifact.sourceHostKey, platformPackedImageArtifactId: artifact.id, billingStartAt: artifact.createdAt });
  }

  private assertImage(artifact: PackedImageArtifactRecord, image: Image) {
    const tags = cloudTags(image.Tags);
    if ((artifact.imageId && artifact.imageId !== image.ImageId) || tags.PlatformPackedImageArtifactId !== artifact.id || tags.PlatformImageOrigin !== 'instance_pack' || tags.CreatedBy !== 'cyber-range-platform' || tags.PlatformUserId !== artifact.ownerUserId || !image.Status) throw new ConflictException('云镜像来源或 owner 证明不匹配。');
  }

  private snapshotIds(image: Image) {
    const entries = image.DiskDeviceMappings?.DiskDeviceMapping;
    if (!Array.isArray(entries)) return [];
    const ids = entries.map(item => item.SnapshotId ?? '');
    if (ids.some(id => !/^s-/.test(id)) || new Set(ids).size !== ids.length) throw new ConflictException('云镜像 backing snapshot 清单格式不完整。');
    return ids;
  }

  async describeImages(context: CloudAccountContextCredentials, parameters: Record<string, string>) {
    const result: Image[] = [];
    let total = 0, page = 1;
    let expectedTotal: number | undefined;
    do {
      const body = await this.rpc(context, 'DescribeImages', { Status: 'ALL', PageSize: '100', PageNumber: String(page), ...parameters });
      const items = cloudItems<Image>(body, 'Images', 'Image');
      if (items.some(item => typeof item.ImageId !== 'string' || !item.ImageId.trim() || typeof item.Status !== 'string' || !item.Status.trim())) throw new Error('Invalid image identity/status');
      total = cloudPage(body, page, 100, items.length);
      if (expectedTotal !== undefined && expectedTotal !== total) throw new Error('Cloud image list changed during pagination');
      expectedTotal = total;
      if (!Number.isSafeInteger(total) || total < 0 || (!items.length && result.length < total)) throw new Error('Invalid image pagination');
      result.push(...items); page++;
    } while (result.length < total);
    if (result.length !== total || new Set(result.map(item => item.ImageId)).size !== result.length) throw new Error('Incomplete image pagination');
    return result;
  }

  private async describeSnapshot(context: CloudAccountContextCredentials, sid: string) {
    const body = await this.rpc(context, 'DescribeSnapshots', { SnapshotIds: JSON.stringify([sid]), Status: 'all', PageNumber: '1', PageSize: '100' });
    const rows = cloudItems<Snapshot>(body, 'Snapshots', 'Snapshot');
    if (rows.some(item => item.SnapshotId !== sid) || rows.length > 1 || (body as { NextToken?: string }).NextToken || cloudPage(body, 1, 100, rows.length) !== rows.length) throw new Error('Invalid snapshot query identity/pagination');
    return rows[0] ?? null;
  }

  private assertContext(artifact: { cloudAccountUid: string; regionId: string; cloudAccountContextId?: string }, context: CloudAccountContextCredentials) {
    if (!['alibaba_cloud', 'openstack'].includes(context.provider)) throw new ConflictException('该云厂商的镜像打包与快照回收尚未开放。');
    if (context.provider === 'openstack' && !context.providerConfig) throw new ConflictException('OpenStack 镜像打包缺少端点配置（providerConfig）。');
    if (artifact.cloudAccountContextId && artifact.cloudAccountContextId !== context.id || (artifact as PackedImageArtifactRecord).cloudProvider && (artifact as PackedImageArtifactRecord).cloudProvider !== context.provider || !artifact.cloudAccountUid || artifact.cloudAccountUid !== context.accountUid || artifact.regionId !== context.regionId) throw new ConflictException('打包云账号或地域上下文不匹配。');
  }

  private async beginOpenStack(
    input: {
      cloudAccountContextId: string;
      cloudAccountUid: string;
      regionId: string;
      ownerUserId: string;
      sourceRangeInstanceId: string;
      sourceHostKey: string;
      sourceInstanceId: string;
    },
    context: CloudAccountContextCredentials,
    assetConfig?: PackedImageAssetConfig,
    actor?: Pick<SessionUserProfile, 'id'>,
  ) {
    if (!isOpenStackIdentifier(input.sourceInstanceId)) {
      throw new ConflictException('OpenStack 源实例 ID 格式无效，未提交镜像打包。');
    }
    const client = createOpenStackImageClient(context, context.regionId);
    const server = await client.getServer(input.sourceInstanceId, context.regionId);
    if (!server) {
      throw new ConflictException('OpenStack 源实例不存在或不可见，未提交镜像打包。');
    }

    const attachments = await client
      .listServerVolumeAttachments(input.sourceInstanceId, context.regionId)
      .catch(() => []);
    const sourceDiskIds = [
      ...new Set(attachments.map((item) => item.volumeId?.trim()).filter((id): id is string => Boolean(id))),
    ];

    let fallbackDiskSizeGiB: number | null = null;
    if (sourceDiskIds.length > 0) {
      const rootVolume = await client.getVolume(sourceDiskIds[0], context.regionId).catch(() => null);
      if (rootVolume && Number.isFinite(rootVolume.size) && rootVolume.size > 0) {
        fallbackDiskSizeGiB = Math.ceil(rootVolume.size);
      }
    }
    if (fallbackDiskSizeGiB === null && server.flavor?.disk && server.flavor.disk > 0) {
      fallbackDiskSizeGiB = Math.ceil(server.flavor.disk);
    }

    const submissionToken = randomUUID();
    const artifact = await this.adminTx.withSingleInstanceControlLock(async () => {
      const existing = (
        await this.prisma.packedImageArtifact.findMany({
          where: {
            cloudAccountUid: input.cloudAccountUid,
            regionId: input.regionId,
            sourceInstanceId: input.sourceInstanceId,
          },
          orderBy: { createdAt: 'desc' },
        }) as unknown as PackedImageArtifactRecord[]
      ).find((item) => (item.cloudProvider ?? 'alibaba_cloud') === 'openstack' && ACTIVE.includes(item.status));
      if (existing) {
        throw new ConflictException({
          message: '该实例已有尚未确认或清理中的打包任务，请先核验原任务，避免重复创建镜像。',
          packedImageArtifactId: existing.id,
        });
      }

      const source = await this.prisma.rangeInstance.findUnique({ where: { id: input.sourceRangeInstanceId } }) as unknown as RangeInstanceRecord | null;
      if (source) {
        if (source.cloudProvider !== 'openstack') {
          throw new ConflictException('源实例云厂商与 OpenStack 打包上下文不匹配。');
        }
        const sourceOwner = source.ownerUserId ?? source.createdBy;
        if (sourceOwner && sourceOwner !== input.ownerUserId) {
          throw new ConflictException('源实例归属与打包请求不一致。');
        }
        const recordedHostId = source.resourceSummary?.hostIds?.[input.sourceHostKey];
        if (recordedHostId && recordedHostId !== input.sourceInstanceId) {
          throw new ConflictException('源节点物理实例 ID 与记录不一致，未提交镜像打包。');
        }
        assertPowerAllowsMutation(source);
        const job = source.lastJobId && (await this.prisma.provisionJob.findUnique({ where: { id: source.lastJobId } }));
        if (
          job &&
          job.rangeInstanceId === source.id &&
          job.jobType === 'change_expiry' &&
          ['pending', 'running'].includes(job.status)
        ) {
          throw new ConflictException('实例正在修改回收时间，请等待完成后打包镜像。');
        }
      }

      const identity = {
        ...input,
        creatorUserId: actor?.id ?? null,
        id: randomUUID(),
        cloudProvider: 'openstack' as const,
        cloudWorkspaceId: source?.cloudWorkspaceId ?? getCurrentCloudWorkspaceId() ?? 'legacy-unbound',
        sourceDiskIds,
      };
      const assetConfigCiphertext = assetConfig
        ? encryptPackedImageAssetConfig(identity, assetConfig)
        : undefined;
      const sourceSnapshotBaseline = {
        kind: 'native_openstack_pack_snapshot_baseline_v1',
        id: identity.id,
        cloudProvider: identity.cloudProvider,
        cloudWorkspaceId: identity.cloudWorkspaceId,
        cloudAccountContextId: identity.cloudAccountContextId,
        cloudAccountUid: identity.cloudAccountUid,
        regionId: identity.regionId,
        ownerUserId: identity.ownerUserId,
        sourceRangeInstanceId: identity.sourceRangeInstanceId,
        sourceHostKey: identity.sourceHostKey,
        sourceInstanceId: identity.sourceInstanceId,
        bootMode: sourceDiskIds.length > 0 ? 'volume' : 'ephemeral',
        sourceDiskIds,
        fallbackDiskSizeGiB,
        observedAt: new Date().toISOString(),
      };
      return this.prisma.packedImageArtifact.create({
        data: {
          ...identity,
          sourceSnapshotBaseline: sourceSnapshotBaseline as any,
          ...(assetConfigCiphertext ? { assetConfigCiphertext } : {}),
          leaseToken: submissionToken,
          leaseExpiresAt: new Date(Date.now() + 300_000),
        },
      }) as unknown as Promise<PackedImageArtifactRecord>;
    });

    try {
      await this.updateClaimed(artifact.id, submissionToken, { status: 'creating' });
      const imageName = assetConfig?.displayName?.trim() || `range-pack-${artifact.id}`;
      const created = await client.createServerImage(
        input.sourceInstanceId,
        {
          name: imageName,
          metadata: {
            CreatedBy: 'cyber-range-platform',
            PlatformImageOrigin: 'instance_pack',
            PackedImageArtifactId: artifact.id,
            PlatformPackedImageArtifactId: artifact.id,
            RangeInstanceId: input.sourceRangeInstanceId,
            PlatformHostKey: input.sourceHostKey,
            PlatformUserId: input.ownerUserId,
            CloudAccountUid: input.cloudAccountUid,
            CloudAccountContextId: input.cloudAccountContextId,
          },
        },
        context.regionId,
      );
      const imageId = created.imageId?.trim();
      if (!imageId) {
        throw new PackedImageCloudError('create_response', 'MissingImageId');
      }

      const updated = await this.adminTx.withPackedImageArtifactClaim(
        artifact.id,
        submissionToken,
        async (tx, txAdmin) => {
          const syncedAt = new Date();
          await txAdmin.upsertImageSnapshots({
            provider: 'openstack',
            accountUid: artifact.cloudAccountUid,
            regionId: artifact.regionId,
            scope: 'custom',
            snapshots: [
              {
                imageId,
                sourceImageName: imageName,
                ...(fallbackDiskSizeGiB ? { minimumSystemDiskSize: fallbackDiskSizeGiB } : {}),
                status: 'Creating',
                isAvailable: false,
                lastSyncedAt: syncedAt,
              },
            ],
          });
          const [snapshot] = await tx.cloudImageSnapshot.findMany({
            where: {
              provider: 'openstack',
              accountUid: artifact.cloudAccountUid,
              regionId: artifact.regionId,
              scope: 'custom',
              imageId,
            },
            orderBy: { createdAt: 'desc' },
          });
          let nextArtifact = await tx.packedImageArtifact.update({
            where: { id: artifact.id },
            data: {
              imageId,
              status: 'creating',
              ...(snapshot ? { sourceSnapshotId: snapshot.id } : {}),
              errorMessage: null,
            },
          }) as unknown as PackedImageArtifactRecord;
          if (snapshot) {
            const { platformImageAsset } = await this.persistAsset(nextArtifact, snapshot.id, tx, false);
            nextArtifact = await tx.packedImageArtifact.update({
              where: { id: artifact.id },
              data: {
                imageId,
                sourceSnapshotId: snapshot.id,
                platformImageAssetId: platformImageAsset.id,
                status: 'creating',
                errorMessage: null,
              },
            }) as unknown as PackedImageArtifactRecord;
          }
          await this.upsertLedger(nextArtifact, imageId, 'image', undefined, tx);
          return nextArtifact;
        },
      );

      return { ...updated, submissionToken };
    } catch (error) {
      const secrets = [context.accessKeyId, context.accessKeySecret];
      const diagnostic = packedImageDiagnostic(error, 'create_image', secrets);
      const clearlyRejected =
        error instanceof OpenStackRequestError &&
        (error.status === 400 || error.status === 403 || error.status === 404 || error.status === 409 || error.status === 413);
      await this.updateClaimed(artifact.id, submissionToken, {
        ...(clearlyRejected ? { status: 'failed', completedAt: new Date() } : {}),
        errorMessage: encodePackedImageDiagnostic(diagnostic),
      }).catch(() => undefined);
      if (error instanceof OpenStackRequestError) {
        throw new PackedImageCloudError(
          'create_image',
          safePackedCloudCode(error, secrets),
          diagnostic,
        );
      }
      throw error;
    } finally {
      await this.adminTx.releasePackedImageArtifactClaim(artifact.id, submissionToken).catch(() => undefined);
    }
  }

  private readOpenStackFallbackDiskSize(artifact: PackedImageArtifactRecord): number | null {
    const raw = artifact.sourceSnapshotBaseline?.fallbackDiskSizeGiB;
    return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? Math.ceil(raw) : null;
  }

  private async refreshOpenStackClaimed(
    artifact: PackedImageArtifactRecord,
    context: LeasedContext,
    token: string,
  ): Promise<PackedImageArtifactRecord> {
    const client = createOpenStackImageClient(context, artifact.regionId);
    if (!artifact.imageId) {
      const candidates = await client.listImages({ visibility: 'private' }, artifact.regionId);
      const matched = candidates.filter(
        (img) =>
          img.properties?.PackedImageArtifactId === artifact.id ||
          img.properties?.PlatformPackedImageArtifactId === artifact.id,
      );
      if (matched.length > 1) {
        throw new PackedImageCloudError('verify_image', 'MultipleImagesMatched');
      }
      if (matched.length === 1) {
        artifact = await this.updateClaimed(artifact.id, token, {
          imageId: matched[0].id,
          status: 'creating',
          errorMessage: null,
        });
      } else {
        const timeoutMs = Number(process.env.OPENSTACK_PACK_ORPHAN_TIMEOUT_MS);
        const orphanTimeout =
          Number.isSafeInteger(timeoutMs) && timeoutMs > 0 ? timeoutMs : 15 * 60_000;
        if (Date.now() - artifact.createdAt.getTime() >= orphanTimeout) {
          return this.updateClaimed(artifact.id, token, {
            status: 'failed',
            completedAt: new Date(),
            errorMessage: encodePackedImageDiagnostic({
              phase: 'describe_image',
              cloudErrorCode: 'ImageNotFound',
            }),
          });
        }
        return this.updateClaimed(artifact.id, token, {
          errorMessage: encodePackedImageDiagnostic({ phase: 'describe_image', cloudErrorCode: 'ImageNotVisible' }),
        });
      }
    }

    const glanceImage = await client.getImage(artifact.imageId!, artifact.regionId);

    if (!glanceImage) {
      return this.adminTx.withPackedImageArtifactClaim(artifact.id, token, async (tx, txAdmin) => {
        if (artifact.sourceSnapshotId) {
          await txAdmin.upsertImageSnapshots({
            provider: 'openstack',
            accountUid: artifact.cloudAccountUid,
            regionId: artifact.regionId,
            scope: 'custom',
            snapshots: [
              {
                imageId: artifact.imageId!,
                sourceImageName: artifact.imageId!,
                status: 'Failed',
                isAvailable: false,
                lastSyncedAt: new Date(),
              },
            ],
          });
        }
        if (artifact.platformImageAssetId) {
          await tx.platformImageAsset.update({ where: { id: artifact.platformImageAssetId }, data: { enabled: false } }).catch(() => undefined);
        }
        return tx.packedImageArtifact.update({
          where: { id: artifact.id },
          data: {
            status: 'failed',
            completedAt: new Date(),
            errorMessage: encodePackedImageDiagnostic({ phase: 'describe_image', cloudErrorCode: 'ImageNotFound' }),
          },
        }) as unknown as Promise<PackedImageArtifactRecord>;
      });
    }

    const active = isOpenStackImageActiveStatus(glanceImage.status);
    const creating = isOpenStackImageCreatingStatus(glanceImage.status);
    const failed = isOpenStackImageFailedStatus(glanceImage.status) || (!active && !creating);
    const bdm = parseOpenStackBlockDeviceMapping(glanceImage);
    const mergedSnapshotIds = [...new Set([...artifact.backingSnapshotIds, ...bdm.snapshotIds])];
    const fallbackDiskSizeGiB = this.readOpenStackFallbackDiskSize(artifact);

    if (creating) {
      return this.adminTx.withPackedImageArtifactClaim(artifact.id, token, async (tx, txAdmin) => {
        const snapshotInput = mapOpenStackImageToSnapshot(glanceImage, new Date(), fallbackDiskSizeGiB);
        await txAdmin.upsertImageSnapshots({
          provider: 'openstack',
          accountUid: artifact.cloudAccountUid,
          regionId: artifact.regionId,
          scope: 'custom',
          snapshots: [snapshotInput],
        });
        const [source] = await tx.cloudImageSnapshot.findMany({
          where: {
            provider: 'openstack',
            accountUid: artifact.cloudAccountUid,
            regionId: artifact.regionId,
            scope: 'custom',
            imageId: glanceImage.id,
          },
          orderBy: { createdAt: 'desc' },
        });
        let platformImageAssetId = artifact.platformImageAssetId;
        if (source && !platformImageAssetId) {
          const { platformImageAsset } = await this.persistAsset(artifact, source.id, tx, false);
          platformImageAssetId = platformImageAsset.id;
        }
        return tx.packedImageArtifact.update({
          where: { id: artifact.id },
          data: {
            status: 'creating',
            ...(source ? { sourceSnapshotId: source.id } : {}),
            ...(platformImageAssetId ? { platformImageAssetId } : {}),
            ...(mergedSnapshotIds.length ? { backingSnapshotIds: mergedSnapshotIds } : {}),
            errorMessage: null,
          },
        }) as unknown as Promise<PackedImageArtifactRecord>;
      });
    }

    if (failed) {
      return this.adminTx.withPackedImageArtifactClaim(artifact.id, token, async (tx, txAdmin) => {
        const snapshotInput = mapOpenStackImageToSnapshot(glanceImage, new Date(), fallbackDiskSizeGiB);
        await txAdmin.upsertImageSnapshots({
          provider: 'openstack',
          accountUid: artifact.cloudAccountUid,
          regionId: artifact.regionId,
          scope: 'custom',
          snapshots: [{ ...snapshotInput, status: 'Failed', isAvailable: false }],
        });
        if (artifact.platformImageAssetId) {
          await tx.platformImageAsset.update({ where: { id: artifact.platformImageAssetId }, data: { enabled: false } }).catch(() => undefined);
        }
        return tx.packedImageArtifact.update({
          where: { id: artifact.id },
          data: {
            status: 'failed',
            completedAt: new Date(),
            backingSnapshotIds: mergedSnapshotIds,
            errorMessage: encodePackedImageDiagnostic({
              phase: 'create_image',
              cloudErrorCode: `ImageStatus_${glanceImage.status.replace(/[^A-Za-z0-9_.]/g, '_')}`,
            }),
          },
        }) as unknown as Promise<PackedImageArtifactRecord>;
      });
    }

    // Active: Ephemeral root-disk images legitimately have backingSnapshotIds = [];
    // Cinder boot-from-volume images carry snapshot_id(s) in block_device_mapping.
    return this.adminTx.withPackedImageArtifactClaim(artifact.id, token, async (tx, txAdmin) => {
      const snapshotInput = mapOpenStackImageToSnapshot(glanceImage, new Date(), fallbackDiskSizeGiB);
      await txAdmin.upsertImageSnapshots({
        provider: 'openstack',
        accountUid: artifact.cloudAccountUid,
        regionId: artifact.regionId,
        scope: 'custom',
        snapshots: [snapshotInput],
      });
      const [source] = await tx.cloudImageSnapshot.findMany({
        where: {
          provider: 'openstack',
          accountUid: artifact.cloudAccountUid,
          regionId: artifact.regionId,
          scope: 'custom',
          imageId: glanceImage.id,
        },
        orderBy: { createdAt: 'desc' },
      });
      const { platformImageAsset, legacyIncomplete } = await this.persistAsset(artifact, source.id, tx, true);
      const updated = await tx.packedImageArtifact.update({
        where: { id: artifact.id },
        data: {
          sourceSnapshotId: source.id,
          platformImageAssetId: platformImageAsset.id,
          backingSnapshotIds: mergedSnapshotIds,
          status: 'available',
          completedAt: new Date(),
          errorMessage: legacyIncomplete
            ? encodePackedImageDiagnostic({ phase: 'persist_asset', cloudErrorCode: 'OriginalDefaultsMissing' })
            : null,
        },
      }) as unknown as PackedImageArtifactRecord;
      await this.upsertLedger(updated, glanceImage.id, 'image', undefined, tx);
      for (const sid of updated.backingSnapshotIds) {
        await this.upsertLedger(updated, sid, 'snapshot', undefined, tx);
      }
      return updated;
    });
  }

  private async cleanupOpenStackClaimed(
    artifact: PackedImageArtifactRecord,
    context: LeasedContext,
    token: string,
  ) {
    const previousStatus = artifact.status;
    if (artifact.status !== 'deleting') {
      const client = createOpenStackImageClient(context, artifact.regionId);
      const glanceImage = await client.getImage(artifact.imageId!, artifact.regionId);
      if (glanceImage) {
        if (isOpenStackImageCreatingStatus(glanceImage.status)) {
          throw new ConflictException('镜像仍在创建，完成前不能回收。');
        }
        const bdmIds = parseOpenStackBlockDeviceMapping(glanceImage).snapshotIds;
        const mergedIds = [...new Set([...artifact.backingSnapshotIds, ...bdmIds])];
        if (mergedIds.length !== artifact.backingSnapshotIds.length) {
          artifact = await this.updateClaimed(artifact.id, token, { backingSnapshotIds: mergedIds });
        }
      }
    }
    try {
      return this.cleanupView(await this.processOpenStackCleanup(await this.require(artifact.id), context));
    } catch (error) {
      await this.updateClaimed(
        artifact.id,
        token,
        isImageDeletionRejection(error)
          ? { status: previousStatus, errorMessage: 'OpenStack 拒绝删除镜像，请核对权限或镜像保护状态后重试。' }
          : { errorMessage: 'OpenStack 打包资源清理未确认，已保留快照清单和进度，请重试。' },
      );
      throw new ConflictException({
        message: '云资源清理未确认，材料已保留，可用相同 snapshotId 重试。',
        packedImageArtifactId: artifact.id,
      });
    }
  }

  private async processOpenStackCleanup(artifact: PackedImageArtifactRecord, context: LeasedContext) {
    const token = context.artifactLease!.token;
    if (!artifact.imageId) throw new ConflictException('清理证明不完整。');
    const client = createOpenStackImageClient(context, artifact.regionId);

    if (!artifact.cloudImageDeletedAt) {
      const source = {
        cloudWorkspaceId: artifact.cloudWorkspaceId,
        provider: 'openstack' as const,
        accountUid: artifact.cloudAccountUid,
        regionId: artifact.regionId,
        imageId: artifact.imageId,
      };
      const glanceImage = await client.getImage(artifact.imageId, artifact.regionId);
      if (glanceImage) {
        if (isOpenStackImageCreatingStatus(glanceImage.status)) {
          throw new ConflictException('OpenStack 镜像仍在创建，请等待终态后再清理。');
        }
        const bdmIds = parseOpenStackBlockDeviceMapping(glanceImage).snapshotIds;
        const mergedIds = [...new Set([...artifact.backingSnapshotIds, ...bdmIds])];
        if (mergedIds.length !== artifact.backingSnapshotIds.length) {
          artifact = await this.updateClaimed(artifact.id, token, { backingSnapshotIds: mergedIds });
        }
      }
      const reservation = await this.adminTx.guardCloudImageRemoval(source, true);
      if (glanceImage && !reservation) throw new ConflictException('云镜像删除尚未确认。');
      try {
        if (artifact.status !== 'deleting') {
          artifact = await this.updateClaimed(artifact.id, token, { status: 'deleting', errorMessage: null });
        }
      } catch (error) {
        if (reservation) await this.adminTx.restoreRejectedCloudImageRemoval(reservation);
        throw error;
      }
      if (glanceImage && reservation) {
        try {
          await client.deleteImage(source.imageId, { regionId: artifact.regionId, ignoreNotFound: true });
        } catch (error) {
          if (isImageDeletionRejection(error)) {
            await this.adminTx.restoreRejectedCloudImageRemoval(reservation);
          }
          throw error;
        }
      }
      await this.adminTx.disableCloudImageAssets(source);
      if (glanceImage) {
        const afterDelete = await client.getImage(source.imageId, artifact.regionId);
        const afterStatus = afterDelete?.status.trim().toLowerCase();
        if (afterDelete && afterStatus !== 'deleted' && afterStatus !== 'pending_delete') {
          throw new ConflictException('云镜像删除尚未确认。');
        }
      }
      artifact = await this.updateClaimed(artifact.id, token, {
        cloudImageDeletedAt: new Date(),
        errorMessage: null,
      });
    }

    await this.releaseLedger(artifact, artifact.imageId!, 'image', token);

    for (const sid of artifact.backingSnapshotIds) {
      if (artifact.deletedSnapshotIds.includes(sid)) {
        await this.releaseLedger(artifact, sid, 'snapshot', token);
        continue;
      }
      await client.deleteSnapshot(sid, { regionId: artifact.regionId, ignoreNotFound: true });
      artifact = await this.updateClaimed(artifact.id, token, {
        deletedSnapshotIds: [...artifact.deletedSnapshotIds, sid],
      });
      await this.releaseLedger(artifact, sid, 'snapshot', token);
    }

    return this.adminTx.withPackedImageArtifactClaim(artifact.id, token, async (tx, txAdmin) => {
      if (artifact.sourceSnapshotId) {
        await tx.platformImageAsset.deleteMany({ where: { sourceSnapshotId: artifact.sourceSnapshotId } });
        await txAdmin.upsertImageSnapshots({
          provider: 'openstack',
          accountUid: artifact.cloudAccountUid,
          regionId: artifact.regionId,
          scope: 'custom',
          snapshots: [
            {
              imageId: artifact.imageId!,
              sourceImageName: artifact.imageId!,
              status: 'Deleted',
              isAvailable: false,
              lastSyncedAt: new Date(),
            },
          ],
        });
      }
      return tx.packedImageArtifact.update({
        where: { id: artifact.id },
        data: {
          status: 'deleted',
          completedAt: new Date(),
          errorMessage: null,
        },
      }) as unknown as Promise<PackedImageArtifactRecord>;
    });
  }
  private async boundContext(artifact: PackedImageArtifactRecord, token: string): Promise<LeasedContext> {
    const context = await this.contexts.getCredentials(artifact.cloudAccountContextId, { requireReady: true });
    this.assertContext(artifact, context); return { ...context, artifactLease: { id: artifact.id, token } };
  }
  private async rpc<T = unknown>(context: LeasedContext, action: string, parameters: Record<string, string>) {
    if (context.artifactLease && !await this.adminTx.renewPackedImageArtifactClaim(context.artifactLease.id, context.artifactLease.token, new Date(Date.now() + 300_000))) throw new ConflictException('打包资源操作租约已失效，请重试。');
    return imageRpc<T>(context, action, parameters);
  }
  private async withClaim<T>(id: string, required: true, run: (token: string) => Promise<T>): Promise<T>;
  private async withClaim<T>(id: string, required: false, run: (token: string) => Promise<T>): Promise<T | PackedImageArtifactRecord>;
  private async withClaim<T>(id: string, required: boolean, run: (token: string) => Promise<T>): Promise<T | PackedImageArtifactRecord> {
    const token = randomUUID();
    if (!await this.adminTx.claimPackedImageArtifact(id, token, new Date(Date.now() + 300_000))) {
      if (required) throw new ConflictException('打包镜像正在验证或清理，请稍后使用同一目标重试。');
      return this.require(id);
    }
    try { return await run(token); } finally { await this.adminTx.releasePackedImageArtifactClaim(id, token); }
  }
  private async require(id: string) { const row = await this.prisma.packedImageArtifact.findUnique({ where: { id } }) as unknown as PackedImageArtifactRecord | null; if (!row) throw new NotFoundException('Packed image artifact not found'); return row; }
  private cleanupView(artifact: PackedImageArtifactRecord) {
    return { removed: artifact.status === 'deleted', status: artifact.status, packedImageArtifactId: artifact.id, snapshotId: artifact.sourceSnapshotId, imageId: artifact.imageId, cloudAccountUid: artifact.cloudAccountUid, regionId: artifact.regionId, snapshotIds: artifact.backingSnapshotIds, deletedSnapshotIds: artifact.deletedSnapshotIds };
  }
}
