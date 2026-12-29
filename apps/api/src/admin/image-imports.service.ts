import { createHmac, randomUUID } from 'node:crypto';
import type { Readable } from 'node:stream';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import type { SessionUserProfile } from '../auth/admin-auth.types';
import { listExecutionCloudWorkspaces, runInExecutionCloudWorkspace } from '../auth/background-cloud-workspace';
import { getCurrentCloudWorkspaceScope, runInSystemCloudWorkspaceScope } from '../auth/cloud-workspace-scope';
import {
  collectPlatformImageAssetQuery,
  createBillingLedgerResourceQuery,
  findBillingLedgerResourceQuery,
  getPlatformImageAssetByIdQuery,
  updateBillingLedgerResourceQuery,
} from '../database/admin-queries';
import { AdminTransactionsService } from '../database/admin-transactions.service';
import { PrismaService } from '../database/prisma.service';
import type { CloudImageSnapshotRecord } from './admin-record.types';
import { AliyunImageRpcError, cloudItems, cloudPage, cloudTags, imageRpc } from './aliyun-image-rpc';
import { buildAliyunArrayParameters } from './aliyun-rpc-client';
import { buildAliyunTagParameters, buildBillingTags } from './billing-tagging';
import { CloudAccountContextsService } from './cloud-account-contexts.service';
import { CreateImageImportDto } from './dto/image-import.dto';
import { isImageDeletionRejection } from './image-deletion-rejection';
import {
  cleanupFailedOpenStackImage,
  cleanupOpenStackSloObjects,
  completeOpenStackSloUpload,
  createOpenStackImportUpload,
  isOpenStackSwiftSlo,
  listOpenStackSloSegments,
  readOpenStackProof,
  refreshOpenStackImport,
  signOpenStackSloSegmentUrl,
  tryCleanupOpenStackSloObjects,
  uploadOpenStackImageStream,
  type ImageImportJobRow,
  type ImageImportJobView,
  type ImportContext,
  type OpenStackImportHost,
} from './image-imports-openstack';
import { buildAliyunSnapshotStatus, releaseMatchedImageBillingLedger } from './image-pipeline-context';
import type { OpenStackCompatibilityPreset, OpenStackGlanceHardwareProperties } from './openstack-image-helpers';
import { encryptPlatformImageDefaultPassword } from './platform-image-password';
import { SystemConfigService } from './system-config.service';

export type { ImageImportJobView };

const IMAGE_IMPORT_UPLOAD_TTL_MS = 30 * 60 * 1000;
const IMAGE_IMPORT_UPLOAD_DRAIN_MS = 5 * 60 * 1000;
const DEFAULT_IMAGE_IMPORT_MAX_BYTES = 4 * 1024 * 1024 * 1024;
const DEFAULT_IMAGE_IMPORT_MAX_DURATION_MS = 24 * 60 * 60 * 1000;
const OSS_CLEANUP_PREFIX = '临时 OSS 文件清理失败：';
const TERMINAL_CLEANUP_PREFIX = '镜像导入终态资源清理失败：';

function readPositiveEnvInt(envName: string, fallback: number): number {
  const parsed = Number(process.env[envName]);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

@Injectable()
export class ImageImportsService {
  private readonly adminTx: AdminTransactionsService;

  constructor(
    private readonly prisma: PrismaService,
    private readonly cloudAccountContextsService: CloudAccountContextsService,
    @Optional() private readonly systemConfigService?: SystemConfigService,
    @Optional() adminTx?: AdminTransactionsService,
  ) {
    this.adminTx = adminTx ?? new AdminTransactionsService(prisma);
  }

  private openStackHost(): OpenStackImportHost {
    return {
      prisma: this.prisma,
      adminTx: this.adminTx,
      cloudAccountContextsService: this.cloudAccountContextsService,
      readMaxUploadBytes: () => this.readMaxUploadBytes(),
      hasExceededImportDuration: (job) => this.hasExceededImportDuration(job),
      getAccessibleJob: (id, user) => this.getAccessibleJob(id, user),
      boundContext: (job) => this.boundContext(job),
      updateJob: (job, data) => this.updateJob(job, data),
      resolveSnapshot: (ctx, imageId) => this.resolveSnapshot(ctx, imageId),
      syncImportedImageBillingLedger: (input) => this.syncImportedImageBillingLedger(input),
      releaseImportLedger: (ctx, job, id, type) => this.releaseImportLedger(ctx, job, id, type),
      finalizeImport: (ctx, job, status, errorMessage) => this.finalizeImport(ctx, job, status, errorMessage),
      failTimedOutImport: (job) => this.failTimedOutImport(job),
      refreshImportClaimed: (job) => this.refreshImportClaimed(job),
      withoutTerminalCleanupErrors: (msg) => this.withoutTerminalCleanupErrors(msg),
      toView: (job) => this.toView(job),
    };
  }

  async createUpload(input: CreateImageImportDto, currentUser: SessionUserProfile) {
    const sourceSizeBytes = Math.trunc(input.sourceSizeBytes);
    if (!Number.isSafeInteger(sourceSizeBytes) || sourceSizeBytes <= 0 || sourceSizeBytes > this.readMaxUploadBytes()) {
      throw new BadRequestException(`镜像文件超出单次上传上限（${this.readMaxUploadBytes()} 字节）。`);
    }

    let cloudContextId = input.cloudContextId;
    if (!cloudContextId) {
      const scope = getCurrentCloudWorkspaceScope();
      if (!scope || 'system' in scope) throw new BadRequestException('无法确认当前账号的导入配置，请重新登录或联系管理员。');
      const workspace = await this.prisma.cloudWorkspace.findUnique({
        where: { id: scope.cloudWorkspaceId },
        select: { activeCloudAccountContextId: true },
      });
      cloudContextId = workspace?.activeCloudAccountContextId ?? undefined;
      if (!cloudContextId) throw new BadRequestException('当前镜像导入配置不可用，请联系管理员。');
    }

    const initial = await this.cloudAccountContextsService.getCredentials(cloudContextId, { requireReady: true, requireActive: true });
    const uploadExpiresAt = new Date(Date.now() + IMAGE_IMPORT_UPLOAD_TTL_MS);
    const sourceFileName = this.normalizeSourceFileName(input.sourceFileName);
    this.assertSourceFileMatchesFormat(sourceFileName, input.imageFormat);
    const objectKey = `image-imports/${currentUser.id}/${randomUUID()}/${sourceFileName}`;
    const contentType = input.sourceContentType?.trim() || 'application/octet-stream';
    if (contentType.length > 256 || /[\r\n]/.test(contentType)) throw new BadRequestException('镜像内容类型无效。');
    const password = encryptPlatformImageDefaultPassword(input.defaultPassword);

    if (initial.provider === 'openstack') {
      return createOpenStackImportUpload({
        host: this.openStackHost(), initial, input, currentUser, sourceFileName, contentType, sourceSizeBytes, password, objectKey, uploadExpiresAt,
      });
    }
    if (!['qcow2', 'raw', 'vhd'].includes(input.imageFormat)) {
      throw new BadRequestException('当前云厂商仅支持 qcow2、raw、vhd 格式镜像导入。');
    }
    if (initial.provider !== 'alibaba_cloud') throw new BadRequestException('当前云厂商不支持镜像导入。');

    const cloudContext = await this.cloudAccountContextsService.getCredentials(cloudContextId, {
      requireReady: true, requireActive: true, requireImageImportBucket: true,
    });
    const job = await this.prisma.imageImportJob.create({
      data: {
        cloudProvider: cloudContext.provider, osVersion: input.osVersion?.trim() || null,
        cloudAccountContextId: cloudContext.id, cloudAccountUid: cloudContext.accountUid,
        regionId: cloudContext.regionId, imageImportBucket: cloudContext.imageImportBucket,
        ownerUserId: currentUser.id, creatorUserId: currentUser.id,
        displayName: input.displayName.trim(), defaultHostName: input.defaultHostName?.trim() || null,
        defaultPassword: password, description: input.description?.trim() || null,
        osType: input.osType, platform: input.platform?.trim() || null, architecture: input.architecture,
        bootMode: input.bootMode, imageFormat: input.imageFormat, systemDiskSize: input.systemDiskSize,
        sourceFileName, sourceContentType: contentType, sourceSizeBytes: String(sourceSizeBytes), objectKey, uploadExpiresAt,
      },
    });
    const url = this.createPresignedPutUrl({
      bucket: cloudContext.imageImportBucket, regionId: cloudContext.regionId, objectKey, contentType,
      accessKeyId: cloudContext.accessKeyId, accessKeySecret: cloudContext.accessKeySecret, expiresAt: uploadExpiresAt,
    });
    return { job: this.toView(job), upload: { method: 'PUT' as const, url, headers: { 'Content-Type': contentType }, expiresAt: uploadExpiresAt } };
  }

  uploadOpenStackStream(
    id: string,
    stream: Readable,
    options: { contentLengthHeader?: string | string[]; uploadSessionToken?: string | string[]; abortSignal?: AbortSignal },
    currentUser: SessionUserProfile,
  ): Promise<ImageImportJobView> {
    return uploadOpenStackImageStream(this.openStackHost(), id, stream, options, currentUser);
  }

  signOpenStackSloSegmentUrl(id: string, partNumber: number, currentUser: SessionUserProfile) {
    return signOpenStackSloSegmentUrl(this.openStackHost(), id, partNumber, currentUser);
  }

  listOpenStackSloSegments(id: string, currentUser: SessionUserProfile) {
    return listOpenStackSloSegments(this.openStackHost(), id, currentUser);
  }

  async completeUpload(id: string, currentUser: SessionUserProfile) {
    await this.getAccessibleJob(id, currentUser);
    return this.withClaim(id, (job) => this.completeUploadClaimed(job));
  }

  private async completeUploadClaimed(job: ImageImportJobRow) {
    if ((job.cloudProvider ?? 'alibaba_cloud') === 'openstack') {
      if (readOpenStackProof(job)?.uploadMode === 'swift_slo') return completeOpenStackSloUpload(this.openStackHost(), job);
      if (job.status === 'awaiting_upload') {
        throw new BadRequestException('OpenStack 镜像请通过流式上传端点 PUT /admin/image-imports/:id/upload-stream 直接上传。');
      }
      return job.status === 'importing' ? this.refreshImportClaimed(job) : this.toView(job);
    }
    if (job.status !== 'awaiting_upload') return this.toView(job);
    if (job.uploadExpiresAt <= new Date()) throw new BadRequestException('上传地址已过期，请重新发起镜像上传。');

    const context = await this.boundContext(job);
    const uploadedObject = await this.headOssObject(context, job.objectKey);
    if (!uploadedObject) throw new BadRequestException('OSS 中未找到已上传的镜像文件，请完成上传后再导入。');
    if (uploadedObject.contentLength !== Number(job.sourceSizeBytes)) {
      await this.deleteOssObject(context, job.objectKey).catch(() => false);
      throw new BadRequestException('上传文件大小与提交信息不一致，请重新上传镜像文件。');
    }

    job = await this.updateJob(job, { status: 'importing', submissionRejected: false, uploadCompletedAt: job.uploadCompletedAt ?? new Date(), errorMessage: null });
    let imageId: string;
    let taskId: string | null;
    try {
      const response = await this.importImage(context, job);
      imageId = response.ImageId?.trim() ?? '';
      if (!imageId) throw new Error('阿里云 ImportImage 未返回 ImageId。');
      taskId = response.TaskId?.trim() || null;
    } catch (error) {
      const message = error instanceof Error ? error.message : '镜像导入请求失败。';
      const rejected =
        error instanceof AliyunImageRpcError &&
        /^(Forbidden(?:\.|$)|InvalidParameter(?:\.|$)|MissingParameter(?:\.|$)|InvalidAccessKeyId(?:\.|$)|SignatureDoesNotMatch(?:\.|$)|Throttling(?:\.|$))/.test(
          error.cloudCode ?? '',
        );
      return this.toView(
        await this.updateJob(
          job,
          rejected
            ? { status: 'failed', submissionRejected: true, errorMessage: message }
            : { errorMessage: `导入提交结果未确认，正在按来源标记恢复；禁止重复提交。${message}` },
        ),
      );
    }

    const importing = await this.updateJob(job, { imageId, taskId, errorMessage: null });
    try {
      return this.toView(await this.ensureImportArtifacts(context, importing));
    } catch (error) {
      return this.toView(await this.updateJob(importing, { errorMessage: error instanceof Error ? error.message : '镜像导入元数据同步失败。' }));
    }
  }

  async get(id: string, currentUser: SessionUserProfile) {
    return this.toView(await this.getAccessibleJob(id, currentUser));
  }

  async retry(id: string, currentUser: SessionUserProfile) {
    await this.getAccessibleJob(id, currentUser);
    return this.withClaim(id, async (job) => {
      if ((job.cloudProvider ?? 'alibaba_cloud') === 'openstack') {
        if (job.status === 'importing' && job.imageId) return this.refreshImportClaimed(job);
        throw new BadRequestException('OpenStack 流式镜像导入失败或未上传完成时，请重新创建上传任务。');
      }
      if (job.status === 'awaiting_upload') return this.completeUploadClaimed(job);
      if (job.status !== 'failed' || job.imageId) throw new BadRequestException('仅可核验尚未获得阿里云 ImageId 的失败导入任务。');
      if (job.submissionRejected) {
        if (job.uploadExpiresAt <= new Date()) throw new BadRequestException('上传地址已过期，请重新上传镜像文件。');
        return this.completeUploadClaimed(await this.updateJob(job, { status: 'awaiting_upload' }));
      }
      return this.refreshImportClaimed(await this.updateJob(job, { status: 'importing', errorMessage: '正在核验原导入结果，不会重复创建镜像。' }));
    });
  }

  async list(currentUser: SessionUserProfile) {
    const jobs = await this.prisma.imageImportJob.findMany({ where: { ownerUserId: currentUser.id }, orderBy: { createdAt: 'desc' } });
    return { items: jobs.map((job) => this.toView(job)) };
  }

  async refreshImport(id: string) {
    return this.withClaim(id, (job) => this.refreshImportClaimed(job));
  }

  private async refreshImportClaimed(existingJob: ImageImportJobRow) {
    if (existingJob.status === 'failed' && !existingJob.imageId && !existingJob.submissionRejected && (existingJob.cloudProvider ?? 'alibaba_cloud') !== 'openstack') {
      existingJob = await this.updateJob(existingJob, { status: 'importing' });
    }
    if (existingJob.status !== 'importing') return this.toView(existingJob);
    let job = await this.updateJob(existingJob, { lastPolledAt: new Date() });
    try {
      const context = await this.boundContext(job);
      if (context.provider === 'openstack') return this.toView(await refreshOpenStackImport(this.openStackHost(), context, job));
      if (!job.imageId) {
        job = await this.recoverSubmission(context, job);
        if (!job.imageId) return this.toView(job);
      }
      const image = await this.describeImage(context, job.imageId!);
      if (!image) return this.toView(job);

      const rawStatus = image.Status?.trim() || 'Creating';
      const status = buildAliyunSnapshotStatus(image) ?? rawStatus;
      const isAvailable = rawStatus === 'Available';
      const failed = /Failed|Error|Unavailable/i.test(rawStatus);
      if (!isAvailable && !failed && this.hasExceededImportDuration(job)) return this.toView(await this.failTimedOutImport(job));

      const importJob = await this.ensureImportArtifacts(context, job);
      await this.adminTx.upsertImageSnapshots({
        provider: context.provider, accountUid: context.accountUid, regionId: context.regionId, scope: 'custom',
        snapshots: [{
          imageId: importJob.imageId!, sourceImageName: image.ImageName?.trim() || importJob.displayName,
          minimumSystemDiskSize: image.ImageSize, osType: image.OSType?.trim() || importJob.osType,
          platform: image.Platform?.trim() || importJob.platform, architecture: image.Architecture?.trim() || importJob.architecture,
          status, isAvailable, lastSyncedAt: new Date(),
        }],
      });
      if (!isAvailable && !failed) return this.toView(importJob);
      if (isAvailable) {
        if (!importJob.platformImageAssetId) throw new Error('镜像导入完成，但平台镜像资产尚未创建。');
        await this.prisma.platformImageAsset.update({ where: { id: importJob.platformImageAssetId }, data: { enabled: true } });
      }
      return this.toView(await this.finalizeImport(context, importJob, isAvailable ? 'available' : 'failed', failed ? `阿里云镜像导入失败：${status}` : null));
    } catch (error) {
      return this.toView(await this.updateJob(job, { errorMessage: error instanceof Error ? error.message : '镜像导入状态同步失败。' }));
    }
  }

  async refreshPendingImports() {
    const spaces = await runInSystemCloudWorkspaceScope(() => listExecutionCloudWorkspaces(this.systemConfigService));
    const workspaceFilter = spaces ? { cloudWorkspaceId: { in: spaces.map((s) => s.id) } } : {};
    const [jobs, expiredUploads, terminalJobs] = await runInSystemCloudWorkspaceScope(() => this.listPendingImports(workspaceFilter));
    const runBatch = <T extends { id: string; cloudWorkspaceId?: string; cloudProvider?: string; cloudAccountUid: string | null }>(
      items: T[],
      fn: (item: T) => Promise<unknown>,
    ) =>
      Promise.allSettled(
        items.map((item) =>
          runInExecutionCloudWorkspace(this.systemConfigService, item.cloudWorkspaceId, () => fn(item), {
            provider: (item.cloudProvider ?? 'alibaba_cloud') as 'alibaba_cloud' | 'tencent_cloud' | 'openstack',
            accountUid: item.cloudAccountUid,
          }),
        ),
      );
    const results = [
      ...(await runBatch(jobs, (job) => this.refreshImport(job.id))),
      ...(await runBatch(expiredUploads, (job) => this.withClaim(job.id, (fresh) => this.cancelExpiredUpload(fresh)))),
      ...(await runBatch(terminalJobs, (job) => this.withClaim(job.id, (fresh) => this.cleanupTerminalArtifacts(fresh)))),
    ];
    if (results.some((r) => r.status === 'rejected')) {
      throw new Error('Image import polling failed for a source workspace; other pending jobs were still processed');
    }
    return jobs.length + expiredUploads.length + terminalJobs.length;
  }

  async refreshManagedBuckets() {
    return undefined;
  }

  private async listPendingImports(workspaceFilter: { cloudWorkspaceId?: { in: string[] } }) {
    return Promise.all([
      this.prisma.imageImportJob.findMany({
        where: { ...workspaceFilter, OR: [{ status: 'importing' }, { status: 'failed', imageId: null, submissionRejected: false }] },
        select: { id: true, cloudWorkspaceId: true, cloudAccountUid: true, cloudProvider: true },
        take: 20,
        orderBy: [{ lastPolledAt: { sort: 'asc', nulls: 'first' } }, { createdAt: 'asc' }],
      }),
      this.prisma.imageImportJob.findMany({
        where: {
          ...workspaceFilter,
          OR: [
            { status: 'awaiting_upload', OR: [{ uploadCompletedAt: null }, { submissionRejected: true }] },
            { status: 'failed', submissionRejected: true },
          ],
          imageId: null,
          uploadExpiresAt: { lt: new Date() },
        },
        take: 20,
        orderBy: { uploadExpiresAt: 'asc' },
      }),
      this.prisma.imageImportJob.findMany({
        where: {
          ...workspaceFilter,
          OR: [
            {
              temporaryObjectDeletedAt: null,
              uploadExpiresAt: { lt: new Date(Date.now() - IMAGE_IMPORT_UPLOAD_DRAIN_MS) },
              OR: [{ status: { in: ['available', 'cancelled'] } }, { status: 'failed', imageId: { not: null } }],
            },
            { snapshotCleanupCompletedAt: null, status: 'failed', imageId: { not: null } },
            { cloudProvider: 'openstack', temporaryObjectDeletedAt: null, status: { in: ['available', 'failed', 'cancelled'] } },
          ],
        },
        take: 20,
        orderBy: { updatedAt: 'asc' },
      }),
    ]);
  }

  private async getAccessibleJob(id: string, currentUser: SessionUserProfile): Promise<ImageImportJobRow> {
    const job = await this.prisma.imageImportJob.findUnique({ where: { id } });
    if (!job) throw new NotFoundException('Image import job not found');
    if (currentUser.role !== 'admin' && job.ownerUserId !== currentUser.id) throw new ForbiddenException('Image import job access denied');
    return job;
  }

  private async ensureImportArtifacts(context: ImportContext, job: ImageImportJobRow) {
    if (!job.imageId) throw new Error('镜像导入任务缺少阿里云 ImageId。');
    const [sourceSnapshot, linkedAsset] = await Promise.all([
      job.sourceSnapshotId ? (this.prisma.cloudImageSnapshot.findUnique({ where: { id: job.sourceSnapshotId } }) as Promise<CloudImageSnapshotRecord | null>) : null,
      job.platformImageAssetId ? getPlatformImageAssetByIdQuery(this.prisma, job.platformImageAssetId) : null,
    ]);
    if (sourceSnapshot?.imageId === job.imageId && linkedAsset?.imageId === job.imageId && linkedAsset.sourceSnapshotId === sourceSnapshot.id) {
      return { ...job, backingSnapshotIds: await this.tagImportedImageAndSnapshots(context, job, linkedAsset.id) };
    }
    await this.adminTx.upsertImageSnapshots({
      provider: context.provider,
      accountUid: context.accountUid,
      regionId: context.regionId,
      scope: 'custom',
      snapshots: [
        {
          imageId: job.imageId,
          sourceImageName: job.displayName,
          osType: job.osType,
          platform: job.platform,
          architecture: job.architecture,
          status: 'Creating',
          isAvailable: false,
          lastSyncedAt: new Date(),
        },
      ],
    });
    const snapshot = await this.resolveSnapshot(context, job.imageId);
    const asset = await collectPlatformImageAssetQuery(this.prisma, {
      snapshotId: snapshot.id, displayName: job.displayName, defaultHostName: job.defaultHostName,
      defaultPassword: job.defaultPassword, description: job.description,
      ownerUserId: job.ownerUserId, creatorUserId: job.creatorUserId ?? null, visibility: 'private',
    });
    await this.prisma.platformImageAsset.update({ where: { id: asset.id }, data: { enabled: false } });
    job = await this.updateJob(job, { sourceSnapshotId: snapshot.id, platformImageAssetId: asset.id, errorMessage: null });
    return { ...job, backingSnapshotIds: await this.tagImportedImageAndSnapshots(context, job, asset.id) };
  }

  private async syncImportedImageBillingLedger(input: {
    imageId: string;
    snapshotIds: string[];
    platformImageAssetId: string;
    regionId: string;
    accountUid: string;
    billingStartAt: Date;
    imageImportJobId: string;
    cloudProvider: 'alibaba_cloud' | 'tencent_cloud' | 'openstack';
  }) {
    const tagsSnapshot = buildBillingTags({
      billingScope: 'platform', platformImageAssetId: input.platformImageAssetId || null,
      platformImageImportJobId: input.imageImportJobId, billingStartAt: input.billingStartAt,
    });
    const legacySnapshotLedger = await findBillingLedgerResourceQuery(this.prisma, {
      cloudProvider: input.cloudProvider, regionId: input.regionId, cloudResourceId: input.imageId, cloudResourceType: 'snapshot',
    });
    if (legacySnapshotLedger?.cloudAccountUid === input.accountUid && !input.snapshotIds.includes(input.imageId)) {
      await updateBillingLedgerResourceQuery(this.prisma, legacySnapshotLedger.id, { releasedAt: input.billingStartAt });
    }
    const resources: Array<{ cloudResourceId: string; cloudResourceType: 'image' | 'snapshot' }> = [
      { cloudResourceId: input.imageId, cloudResourceType: 'image' },
      ...input.snapshotIds.map((cloudResourceId) => ({ cloudResourceId, cloudResourceType: 'snapshot' as const })),
    ];
    for (const resource of resources) {
      const existing = await findBillingLedgerResourceQuery(this.prisma, {
        cloudProvider: input.cloudProvider, regionId: input.regionId,
        cloudResourceId: resource.cloudResourceId, cloudResourceType: resource.cloudResourceType,
      });
      if (
        existing &&
        (existing.cloudAccountUid !== input.accountUid ||
          (existing.tagsSnapshot.PlatformImageImportJobId &&
            existing.tagsSnapshot.PlatformImageImportJobId !== input.imageImportJobId))
      ) {
        throw new ConflictException('镜像台账云账号或导入来源不一致，拒绝覆盖。');
      }
      if (existing) {
        await updateBillingLedgerResourceQuery(this.prisma, existing.id, {
          billingScope: 'platform', ownerUserId: null, platformImageAssetId: input.platformImageAssetId || null, releasedAt: null, tagsSnapshot,
        });
      } else {
        await createBillingLedgerResourceQuery(this.prisma, {
          cloudProvider: input.cloudProvider, cloudAccountUid: input.accountUid, regionId: input.regionId,
          cloudResourceId: resource.cloudResourceId, cloudResourceType: resource.cloudResourceType,
          billingScope: 'platform', ownerUserId: null, platformImageAssetId: input.platformImageAssetId || null,
          billingStartAt: input.billingStartAt, tagsSnapshot,
        });
      }
    }
  }

  private async resolveSnapshot(context: ImportContext, imageId: string): Promise<CloudImageSnapshotRecord> {
    const [snapshot] = (await this.prisma.cloudImageSnapshot.findMany({
      where: { provider: context.provider, accountUid: context.accountUid, regionId: context.regionId, scope: 'custom', imageId },
      orderBy: { createdAt: 'desc' },
    })) as CloudImageSnapshotRecord[];
    if (!snapshot) throw new Error('镜像快照记录创建失败。');
    return snapshot;
  }

  private importImage(context: ImportContext, job: ImageImportJobRow) {
    const billingTags = buildBillingTags({
      billingScope: 'platform', platformResourceType: 'image',
      platformImageImportJobId: job.id, billingStartAt: job.uploadCompletedAt ?? job.createdAt,
    });
    const parameters: Record<string, string> = {
      ImageName: job.displayName, Architecture: job.architecture, OSType: job.osType, BootMode: job.bootMode,
      RoleName: 'AliyunECSImageImportDefaultRole',
      'DiskDeviceMapping.1.OSSBucket': context.imageImportBucket,
      'DiskDeviceMapping.1.OSSObject': job.objectKey,
      'DiskDeviceMapping.1.Format': job.imageFormat.toUpperCase(),
      'DiskDeviceMapping.1.DiskImageSize': String(job.systemDiskSize),
      DetectionStrategy: 'Standard', ClientToken: job.id,
      ...buildAliyunTagParameters({ ...billingTags, CyberRangeOwnerUserId: job.ownerUserId, CyberRangeCloudContextId: job.cloudAccountContextId }),
      ...(job.description ? { Description: job.description } : {}),
      ...(job.platform ? { Platform: job.platform } : {}),
    };
    return this.performAliyunEcsRequest<{ ImageId?: string; TaskId?: string }>({ ...context, action: 'ImportImage', parameters });
  }

  private async describeImages(context: ImportContext, parameters: Record<string, string>) {
    const images: AliyunImage[] = [];
    let page = 1;
    let expectedTotal: number | undefined;
    do {
      const body = await this.performAliyunEcsRequest<unknown>({
        ...context, action: 'DescribeImages',
        parameters: { Status: 'ALL', ImageOwnerAlias: 'self', PageSize: '100', PageNumber: String(page), ...parameters },
      });
      const items = cloudItems<AliyunImage>(body, 'Images', 'Image');
      const total = cloudPage(body, page, 100, items.length);
      if (
        (expectedTotal !== undefined && total !== expectedTotal) ||
        (items.length === 0 && images.length < total) ||
        items.some((img) => !img.ImageId?.startsWith('m-') || !img.Status || (parameters.ImageId && img.ImageId !== parameters.ImageId))
      ) {
        throw new Error('镜像查询身份或分页不完整。');
      }
      expectedTotal = total;
      images.push(...items);
      page++;
    } while (images.length < expectedTotal!);
    if (images.length !== expectedTotal || new Set(images.map((i) => i.ImageId)).size !== images.length) {
      throw new Error('镜像查询返回重复或不完整结果。');
    }
    return images;
  }

  private async describeImage(context: ImportContext, imageId: string) {
    const images = await this.describeImages(context, { ImageId: imageId });
    if (images.length > 1) throw new Error('镜像身份不唯一。');
    return images[0] ?? null;
  }

  private assertImageOwnership(job: ImageImportJobRow, image: AliyunImage) {
    const tags = cloudTags(image.Tags);
    if (
      (job.imageId && image.ImageId !== job.imageId) ||
      tags.CreatedBy !== 'cyber-range-platform' ||
      tags.PlatformImageImportJobId !== job.id ||
      tags.CyberRangeOwnerUserId !== job.ownerUserId ||
      tags.CyberRangeCloudContextId !== job.cloudAccountContextId
    ) {
      throw new ConflictException('导入镜像来源或 owner 证明不匹配。');
    }
  }

  private async recoverSubmission(context: ImportContext, job: ImageImportJobRow) {
    const images = await this.describeImages(context, { 'Tag.1.Key': 'PlatformImageImportJobId', 'Tag.1.Value': job.id });
    if (images.length === 0) return this.updateJob(job, { errorMessage: '导入提交结果仍未确认，保留 OSS 和恢复记录；不会重复创建。' });
    if (images.length !== 1) throw new ConflictException('原导入来源匹配多个镜像，需核验后处理。');
    this.assertImageOwnership(job, images[0]);
    return this.updateJob(job, { imageId: images[0].ImageId!, errorMessage: null });
  }

  private async tagImportedImageAndSnapshots(context: ImportContext, job: ImageImportJobRow, platformImageAssetId: string) {
    if (!job.imageId) throw new Error('镜像导入任务缺少阿里云 ImageId。');
    const imageTags = buildBillingTags({
      billingScope: 'platform', platformImageAssetId, platformResourceType: 'image',
      platformImageImportJobId: job.id, billingStartAt: job.uploadCompletedAt ?? job.createdAt,
    });
    const image = await this.describeImage(context, job.imageId);
    if (!image) throw new Error('云镜像暂不可见，保留导入状态等待核验。');
    this.assertImageOwnership(job, image);
    const snapshotIds = extractImageSnapshotIds(image);
    if (image.Status === 'Available' && snapshotIds.length === 0) throw new Error('可用镜像缺少 backing snapshot，等待完整结果。');
    if (job.backingSnapshotIds.some((id) => !snapshotIds.includes(id))) throw new Error('导入镜像已记录的快照绑定发生变化。');
    await this.updateJob(job, { backingSnapshotIds: snapshotIds });
    for (const sid of snapshotIds) {
      const snapshot = await this.describeSnapshot(context, sid);
      if (!snapshot) throw new Error('导入快照暂不可见。');
      const tags = cloudTags(snapshot.Tags);
      if (
        (tags.PlatformImageImportJobId && tags.PlatformImageImportJobId !== job.id) ||
        (tags.CreatedBy && tags.CreatedBy !== 'cyber-range-platform') ||
        tags.PlatformPackedImageArtifactId ||
        (tags.CyberRangeOwnerUserId && tags.CyberRangeOwnerUserId !== job.ownerUserId)
      ) {
        throw new ConflictException('导入快照已有其它来源，拒绝覆盖。');
      }
    }
    await this.syncImportedImageBillingLedger({
      imageId: job.imageId!, snapshotIds, platformImageAssetId, regionId: context.regionId,
      accountUid: context.accountUid, billingStartAt: job.uploadCompletedAt ?? job.createdAt,
      imageImportJobId: job.id, cloudProvider: context.provider,
    });
    await this.tagEcsResources(context, 'image', [job.imageId!], imageTags);
    for (const sid of snapshotIds) {
      await this.tagEcsResources(context, 'snapshot', [sid], {
        ...imageTags, PlatformResourceType: 'snapshot',
        CyberRangeOwnerUserId: job.ownerUserId, CyberRangeCloudContextId: job.cloudAccountContextId,
      });
    }
    return snapshotIds;
  }

  private tagEcsResources(context: ImportContext, resourceType: 'image' | 'snapshot', resourceIds: string[], tags: Record<string, string>) {
    return this.performAliyunEcsRequest({
      ...context, action: 'TagResources',
      parameters: { ResourceType: resourceType, ...buildAliyunArrayParameters('ResourceId', resourceIds), ...buildAliyunTagParameters(tags) },
    });
  }

  private async performAliyunEcsRequest<ResponsePayload>(input: ImportContext & { action: string; parameters: Record<string, string> }): Promise<ResponsePayload> {
    await this.assertClaim(input);
    return imageRpc<ResponsePayload>(input, input.action, input.parameters);
  }

  private async headOssObject(context: ImportContext, objectKey: string) {
    const response = await this.ossRequest({ context, objectKey, method: 'HEAD' });
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`OSS 文件核验失败（HTTP ${response.status}）。`);
    const contentLength = Number(response.headers.get('content-length'));
    return { contentLength: Number.isSafeInteger(contentLength) && contentLength >= 0 ? contentLength : null };
  }

  private async deleteOssObject(context: ImportContext, objectKey: string) {
    const response = await this.ossRequest({ context, objectKey, method: 'DELETE' });
    return response.ok || response.status === 404;
  }

  private async ossRequest(input: { context: ImportContext; objectKey: string; method: 'HEAD' | 'DELETE' }) {
    await this.assertClaim(input.context);
    const date = new Date().toUTCString();
    const signature = createHmac('sha1', input.context.accessKeySecret)
      .update(`${input.method}\n\n\n${date}\n/${input.context.imageImportBucket}/${input.objectKey}`)
      .digest('base64');
    return fetch(`https://${input.context.imageImportBucket}.oss-${input.context.regionId}.aliyuncs.com/${encodeObjectKey(input.objectKey)}`, {
      method: input.method,
      signal: AbortSignal.timeout(30_000),
      headers: { Date: date, Authorization: `OSS ${input.context.accessKeyId}:${signature}` },
    });
  }

  private createPresignedPutUrl(input: {
    bucket: string; regionId: string; objectKey: string; contentType: string;
    accessKeyId: string; accessKeySecret: string; expiresAt: Date;
  }) {
    const expires = Math.floor(input.expiresAt.getTime() / 1000);
    const signature = createHmac('sha1', input.accessKeySecret)
      .update(`PUT\n\n${input.contentType}\n${expires}\n/${input.bucket}/${input.objectKey}`)
      .digest('base64');
    const query = new URLSearchParams({ OSSAccessKeyId: input.accessKeyId, Expires: String(expires), Signature: signature });
    return `https://${input.bucket}.oss-${input.regionId}.aliyuncs.com/${encodeObjectKey(input.objectKey)}?${query.toString()}`;
  }

  private normalizeSourceFileName(value: string) {
    const normalized = value.trim().replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
    if (!normalized) throw new BadRequestException('镜像文件名无效。');
    return normalized.slice(0, 180);
  }

  private assertSourceFileMatchesFormat(sourceFileName: string, imageFormat: ImageImportJobRow['imageFormat']) {
    const ext = sourceFileName.split('.').pop()?.toLowerCase();
    if (!ext || ext !== imageFormat) throw new BadRequestException(`镜像文件扩展名必须为 .${imageFormat}。`);
  }

  private async cancelExpiredUpload(job: ImageImportJobRow) {
    if (
      !((job.status === 'awaiting_upload' && (!job.uploadCompletedAt || job.submissionRejected)) || (job.status === 'failed' && job.submissionRejected)) ||
      job.imageId ||
      job.uploadExpiresAt > new Date()
    ) return;
    if ((job.cloudProvider ?? 'alibaba_cloud') === 'openstack') {
      const sloCleaned = isOpenStackSwiftSlo(job)
        ? await this.boundContext(job).then((ctx) => tryCleanupOpenStackSloObjects(ctx, job), () => false)
        : true;
      await this.updateJob(job, {
        status: 'cancelled',
        ...(sloCleaned ? { temporaryObjectDeletedAt: new Date() } : {}),
        errorMessage: sloCleaned ? '上传会话已过期，任务已自动取消。' : '上传会话已过期，任务已自动取消；Swift 分段清理待后台重试。',
      });
      return;
    }
    const cancelled = await this.updateJob(job, { status: 'cancelled', errorMessage: '上传地址已过期，临时镜像文件已进入清理流程。' });
    await this.cleanupTerminalObject(cancelled);
  }

  private async cleanupTerminalObject(job: ImageImportJobRow) {
    if (job.temporaryObjectDeletedAt) return job;
    try {
      return await this.cleanupTemporaryObject(await this.boundContext(job), job);
    } catch (error) {
      return this.updateJob(job, {
        errorMessage: this.appendCleanupError(job.errorMessage, OSS_CLEANUP_PREFIX, error instanceof Error ? error.message : '临时 OSS 文件清理失败。'),
      });
    }
  }

  private async cleanupTerminalArtifacts(job: ImageImportJobRow) {
    const needsOpenStackTempCleanup =
      (job.cloudProvider ?? 'alibaba_cloud') === 'openstack' &&
      job.temporaryObjectDeletedAt === null &&
      ['available', 'failed', 'cancelled'].includes(job.status);
    if (!['available', 'failed', 'cancelled'].includes(job.status) || (job.status === 'failed' && !job.imageId && !needsOpenStackTempCleanup)) {
      return job;
    }
    try {
      const context = await this.boundContext(job);
      const imageCleaned = job.status === 'failed' && job.imageId && !job.snapshotCleanupCompletedAt ? await this.cleanupFailedCloudImage(context, job) : job;
      return await this.cleanupTemporaryObject(context, imageCleaned);
    } catch (error) {
      return this.updateJob(job, {
        errorMessage: this.appendCleanupError(job.errorMessage, TERMINAL_CLEANUP_PREFIX, error instanceof Error ? error.message : '镜像导入终态资源清理失败。'),
      });
    }
  }

  private async cleanupFailedCloudImage(context: ImportContext, job: ImageImportJobRow) {
    if (job.status !== 'failed' || !job.imageId || job.snapshotCleanupCompletedAt) return job;
    if (context.provider === 'openstack') return cleanupFailedOpenStackImage(this.openStackHost(), context, job);
    if (job.cloudImageDeletedAt && !job.backingSnapshotIds.length) throw new Error('旧清理记录缺少真实快照清单，不能认定所有计费资源已回收。');
    if (!job.cloudImageDeletedAt) {
      const image = await this.describeImage(context, job.imageId);
      if (image) {
        this.assertImageOwnership(job, image);
        if (/^deleting\b/i.test(image.Status ?? '')) throw new ConflictException('云镜像删除尚未确认。');
        const ids = extractImageSnapshotIds(image);
        if (!ids.length) throw new Error('导入镜像快照清单尚未完整，保留云镜像等待核验。');
        if (job.backingSnapshotIds.some((id) => !ids.includes(id))) throw new Error('导入镜像快照绑定发生变化。');
        job = await this.updateJob(job, { backingSnapshotIds: ids });
        await this.tagImportedImageAndSnapshots(context, job, job.platformImageAssetId ?? '');
        const reservation = await this.adminTx.guardCloudImageRemoval(
          { cloudWorkspaceId: job.cloudWorkspaceId, provider: context.provider, accountUid: context.accountUid, regionId: context.regionId, imageId: job.imageId! },
          true,
        );
        if (!reservation) throw new ConflictException('云镜像删除尚未确认。');
        try {
          await this.performAliyunEcsRequest({ ...context, action: 'DeleteImage', parameters: { ImageId: job.imageId!, Force: 'false' } });
        } catch (error) {
          if (isImageDeletionRejection(error)) await this.adminTx.restoreRejectedCloudImageRemoval(reservation);
          throw error;
        }
      }
      if (await this.describeImage(context, job.imageId!)) throw new Error('云镜像删除尚未确认。');
      if (!image && job.backingSnapshotIds.length === 0) throw new Error('云镜像不可见且缺少快照清单，保留清理材料等待核验。');
      job = await this.updateJob(job, { cloudImageDeletedAt: new Date() });
    }
    await this.releaseImportLedger(context, job, job.imageId!, 'image');
    await this.adminTx.upsertImageSnapshots({
      provider: context.provider, accountUid: context.accountUid, regionId: context.regionId, scope: 'custom',
      snapshots: [{ imageId: job.imageId!, sourceImageName: job.displayName, status: 'Deleted', isAvailable: false, lastSyncedAt: new Date() }],
    });
    for (const sid of job.backingSnapshotIds) {
      if (!job.deletedSnapshotIds.includes(sid)) {
        const snapshot = await this.describeSnapshot(context, sid);
        if (snapshot) {
          const tags = cloudTags(snapshot.Tags);
          if (
            tags.CreatedBy !== 'cyber-range-platform' ||
            tags.PlatformImageImportJobId !== job.id ||
            tags.CyberRangeOwnerUserId !== job.ownerUserId ||
            tags.CyberRangeCloudContextId !== job.cloudAccountContextId
          ) {
            throw new Error('快照缺少匹配的导入来源证明。');
          }
          if (snapshot.Usage === 'disk' || snapshot.Usage === 'image_disk' || (await this.describeImages(context, { SnapshotId: sid })).length) {
            throw new Error('快照仍被其它镜像或磁盘引用，保留费用台账。');
          }
          await this.performAliyunEcsRequest({ ...context, action: 'DeleteSnapshot', parameters: { SnapshotId: sid, Force: 'false' } });
        }
        if (await this.describeSnapshot(context, sid)) throw new Error('云快照删除尚未确认。');
        job = await this.updateJob(job, { deletedSnapshotIds: [...job.deletedSnapshotIds, sid] });
      }
      await this.releaseImportLedger(context, job, sid, 'snapshot');
    }
    if (job.sourceSnapshotId) await this.prisma.platformImageAsset.deleteMany({ where: { sourceSnapshotId: job.sourceSnapshotId } });
    else if (job.platformImageAssetId) await this.prisma.platformImageAsset.delete({ where: { id: job.platformImageAssetId } });
    return this.updateJob(job, { snapshotCleanupCompletedAt: new Date(), errorMessage: this.withoutTerminalCleanupErrors(job.errorMessage) });
  }

  private async describeSnapshot(context: ImportContext, sid: string) {
    const body = await this.performAliyunEcsRequest<unknown>({
      ...context, action: 'DescribeSnapshots',
      parameters: { SnapshotIds: JSON.stringify([sid]), Status: 'all', PageNumber: '1', PageSize: '100' },
    });
    const rows = cloudItems<{ SnapshotId: string; Usage?: string; Tags?: unknown }>(body, 'Snapshots', 'Snapshot');
    if (rows.length > 1 || rows.some((r) => r.SnapshotId !== sid) || cloudPage(body, 1, 100, rows.length) !== rows.length || (body as { NextToken?: string }).NextToken) {
      throw new Error('快照查询身份或分页不完整。');
    }
    return rows[0] ?? null;
  }

  private async releaseImportLedger(context: ImportContext, job: ImageImportJobRow, id: string, type: 'image' | 'snapshot') {
    await this.assertClaim(context);
    await releaseMatchedImageBillingLedger(
      this.prisma,
      (row) =>
        row.cloudProvider === context.provider &&
        row.cloudAccountUid === context.accountUid &&
        row.regionId === context.regionId &&
        row.cloudResourceType === type &&
        row.cloudResourceId === id &&
        (row.tagsSnapshot as Record<string, string> | null)?.PlatformImageImportJobId === job.id,
    );
  }

  private async cleanupTemporaryObject(context: ImportContext, job: ImageImportJobRow) {
    if (job.temporaryObjectDeletedAt) return job;
    if (context.provider === 'openstack') {
      if (isOpenStackSwiftSlo(job)) {
        await cleanupOpenStackSloObjects(context, job);
        return this.updateJob(job, {
          temporaryObjectDeletedAt: new Date(),
          ...(job.status === 'available' ? { errorMessage: null } : {}),
          ...(job.status === 'failed' || job.status === 'cancelled' ? { errorMessage: this.withoutTerminalCleanupErrors(job.errorMessage) } : {}),
        });
      }
      return this.updateJob(job, { temporaryObjectDeletedAt: new Date() });
    }
    if (job.uploadExpiresAt.getTime() + IMAGE_IMPORT_UPLOAD_DRAIN_MS >= Date.now()) return job;
    if (!(await this.deleteOssObject(context, job.objectKey))) throw new Error('删除 OSS 临时镜像文件失败。');
    return this.updateJob(job, {
      temporaryObjectDeletedAt: new Date(),
      ...(job.status === 'available' ? { errorMessage: null } : {}),
      ...(job.status === 'failed' ? { errorMessage: this.stripErrorPrefixes(job.errorMessage, [OSS_CLEANUP_PREFIX]) } : {}),
    });
  }

  private readMaxUploadBytes() {
    return readPositiveEnvInt('IMAGE_IMPORT_MAX_BYTES', DEFAULT_IMAGE_IMPORT_MAX_BYTES);
  }

  private readMaxImportDurationMs() {
    return readPositiveEnvInt('IMAGE_IMPORT_MAX_DURATION_MS', DEFAULT_IMAGE_IMPORT_MAX_DURATION_MS);
  }

  private hasExceededImportDuration(job: ImageImportJobRow) {
    return job.uploadCompletedAt !== null && Date.now() - job.uploadCompletedAt.getTime() > this.readMaxImportDurationMs();
  }

  private async finalizeImport(_context: ImportContext, job: ImageImportJobRow, status: 'available' | 'failed', errorMessage: string | null) {
    return this.cleanupTerminalArtifacts(await this.updateJob(job, { status, errorMessage }));
  }

  private async failTimedOutImport(job: ImageImportJobRow) {
    return this.cleanupTerminalArtifacts(
      await this.updateJob(job, { status: 'failed', errorMessage: `镜像导入超过最大等待时长（${this.readMaxImportDurationMs()} 毫秒）。` }),
    );
  }

  private stripErrorPrefixes(message: string | null, prefixes: string[]) {
    return message?.split('\n').filter((line) => !prefixes.some((prefix) => line.startsWith(prefix))).join('\n').trim() || null;
  }

  private appendCleanupError(existing: string | null, prefix: string, msg: string) {
    const strip = prefix === TERMINAL_CLEANUP_PREFIX ? [OSS_CLEANUP_PREFIX, TERMINAL_CLEANUP_PREFIX] : [prefix];
    return [this.stripErrorPrefixes(existing, strip), `${prefix}${msg}`].filter(Boolean).join('\n');
  }

  private withoutTerminalCleanupErrors(message: string | null) {
    return this.stripErrorPrefixes(message, [OSS_CLEANUP_PREFIX, TERMINAL_CLEANUP_PREFIX]);
  }

  private async boundContext(job: ImageImportJobRow): Promise<ImportContext> {
    const context = await this.cloudAccountContextsService.getCredentials(job.cloudAccountContextId, { requireReady: true });
    const isOpenStack = context.provider === 'openstack';
    if (
      (job.cloudProvider ?? 'alibaba_cloud') !== context.provider ||
      !job.cloudAccountUid ||
      !job.regionId ||
      (!isOpenStack && !job.imageImportBucket) ||
      context.accountUid !== job.cloudAccountUid ||
      context.regionId !== job.regionId
    ) {
      throw new ConflictException('导入云账号或地域证明不匹配，停止云操作。');
    }
    if (isOpenStack && !context.providerConfig) throw new ConflictException('OpenStack 导入缺少端点配置（providerConfig），停止云操作。');
    return { ...context, imageImportBucket: isOpenStack ? '' : job.imageImportBucket!, importLease: { id: job.id, token: job.leaseToken! } };
  }

  private async assertClaim(context: ImportContext) {
    if (!context.importLease) throw new ConflictException('导入资源操作缺少租约。');
    const result = await this.prisma.imageImportJob.updateMany({
      where: { id: context.importLease.id, leaseToken: context.importLease.token, leaseExpiresAt: { gt: new Date() } },
      data: { leaseExpiresAt: new Date(Date.now() + 300_000) },
    });
    if (result.count !== 1) throw new ConflictException('导入资源操作租约已失效，停止云操作。');
  }

  private updateJob(job: ImageImportJobRow, data: Parameters<PrismaService['imageImportJob']['update']>[0]['data']) {
    return this.prisma.imageImportJob.update({ where: { id: job.id, leaseToken: job.leaseToken, leaseExpiresAt: { gt: new Date() } }, data });
  }

  private async withClaim<T>(id: string, run: (job: ImageImportJobRow) => Promise<T>) {
    const token = randomUUID();
    const claimed = await this.prisma.imageImportJob.updateMany({
      where: { id, OR: [{ leaseToken: null }, { leaseExpiresAt: { lte: new Date() } }] },
      data: { leaseToken: token, leaseExpiresAt: new Date(Date.now() + 300_000) },
    });
    const job = await this.prisma.imageImportJob.findUnique({ where: { id } });
    if (!job) throw new NotFoundException('Image import job not found');
    if (claimed.count !== 1) return this.toView(job);
    if (job.leaseToken !== token || !job.leaseExpiresAt || job.leaseExpiresAt <= new Date()) {
      throw new ConflictException('导入任务租约已变化，停止处理。');
    }
    try {
      return await run(job);
    } finally {
      await this.prisma.imageImportJob.updateMany({ where: { id, leaseToken: token }, data: { leaseToken: null, leaseExpiresAt: null } });
    }
  }

  private toView(job: ImageImportJobRow): ImageImportJobView {
    const { sourceObjectProof, defaultPassword: _dp, objectKey: _ok, leaseToken: _lt, leaseExpiresAt: _le, sourceSizeBytes, ...rest } = job;
    const osProof = readOpenStackProof(job);
    const uploadMode = osProof?.uploadMode === 'stream_proxy' || osProof?.uploadMode === 'swift_slo' ? osProof.uploadMode : undefined;
    const compatibilityPreset =
      osProof?.compatibilityPreset === 'default' || osProof?.compatibilityPreset === 'legacy_os'
        ? (osProof.compatibilityPreset as OpenStackCompatibilityPreset)
        : undefined;
    const glanceProperties =
      osProof?.glanceProperties && typeof osProof.glanceProperties === 'object' && !Array.isArray(osProof.glanceProperties)
        ? (osProof.glanceProperties as OpenStackGlanceHardwareProperties)
        : undefined;
    return {
      ...rest,
      sourceSizeBytes: Number(sourceSizeBytes),
      ...(uploadMode ? { uploadMode } : {}),
      ...(compatibilityPreset ? { compatibilityPreset } : {}),
      ...(glanceProperties && Object.keys(glanceProperties).length > 0 ? { glanceProperties } : {}),
    };
  }
}

type AliyunImage = {
  ImageId?: string;
  ImageSize?: number | null;
  ImageName?: string;
  OSType?: string;
  Platform?: string;
  Architecture?: string;
  Status?: string;
  Progress?: string;
  Tags?: unknown;
  DiskDeviceMappings?: { DiskDeviceMapping?: Array<{ SnapshotId?: string }> | { SnapshotId?: string } };
};

function encodeObjectKey(value: string) {
  return value.split('/').map((item) => encodeURIComponent(item)).join('/');
}

function extractImageSnapshotIds(image: AliyunImage | null) {
  const mappings = image?.DiskDeviceMappings?.DiskDeviceMapping;
  const entries = Array.isArray(mappings) ? mappings : mappings ? [mappings] : [];
  const ids = entries.map((entry) => entry.SnapshotId?.trim() ?? '');
  if (ids.some((id) => !(id.startsWith('snap-') ? /^snap-[A-Za-z0-9]+$/ : /^s-/).test(id)) || new Set(ids).size !== ids.length) {
    throw new Error('镜像快照绑定清单不完整。');
  }
  return ids;
}
