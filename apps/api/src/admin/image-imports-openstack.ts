import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { Readable, Transform } from 'node:stream';
import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
  PayloadTooLargeException,
  UnauthorizedException,
} from '@nestjs/common';
import type { SessionUserProfile } from '../auth/admin-auth.types';
import { getCurrentCloudWorkspaceScope } from '../auth/cloud-workspace-scope';
import { collectPlatformImageAssetQuery, getPlatformImageAssetByIdQuery } from '../database/admin-queries';
import type { AdminTransactionsService } from '../database/admin-transactions.service';
import type { PrismaService } from '../database/prisma.service';
import type { CloudImageSnapshotRecord } from './admin-record.types';
import type { CloudAccountContextCredentials, CloudAccountContextsService } from './cloud-account-contexts.service';
import type { CreateImageImportDto } from './dto/image-import.dto';
import { toOpenStackClientConfigFromCredentials } from './image-pipeline-context';
import type { OpenStackClient } from './openstack-client';
import {
  OPENSTACK_IMAGE_FORMATS,
  createOpenStackImageClient,
  isOpenStackImageActiveStatus,
  isOpenStackImageCreatingStatus,
  isOpenStackImageFailedStatus,
  mapOpenStackImageToSnapshot,
  resolveOpenStackHardwareProperties,
  resolveOpenStackImageDiskSizeGiB,
  sanitizeOpenStackErrorMessage,
  type OpenStackCompatibilityPreset,
  type OpenStackGlanceHardwareProperties,
} from './openstack-image-helpers';
import { OpenStackSwiftClient, type OpenStackSwiftSloSegment } from './openstack-swift-client';

const DEFAULT_OPENSTACK_UPLOAD_TIMEOUT_MS = 30 * 60 * 1000;
const DEFAULT_OPENSTACK_SWIFT_IMPORT_CONTAINER = 'cyber-range-image-imports';
const DEFAULT_OPENSTACK_SLO_SEGMENT_BYTES = 64 * 1024 * 1024;
const STREAM_LEASE_RENEW_INTERVAL_MS = 60_000;

export class StreamUploadLimitExceededError extends Error {
  constructor(readonly limitBytes: number) {
    super(`镜像文件流超出允许上限（${limitBytes} 字节）。`);
    this.name = 'StreamUploadLimitExceededError';
  }
}
export class StreamUploadAbortedError extends Error {
  constructor(message = '客户端上传连接中断，已取消本次镜像上传。') {
    super(message);
    this.name = 'StreamUploadAbortedError';
  }
}
export class StreamUploadSizeMismatchError extends Error {
  constructor(message = '上传文件大小与提交信息不一致，请重新上传镜像文件。') {
    super(message);
    this.name = 'StreamUploadSizeMismatchError';
  }
}

export type ImageImportJobRow = {
  creatorUserId?: string | null;
  cloudProvider?: 'alibaba_cloud' | 'tencent_cloud' | 'openstack';
  managedBucketId?: string | null;
  sourceObjectProof?: unknown;
  sourceDiskIds?: unknown;
  osVersion?: string | null;
  cloudWorkspaceId?: string;
  id: string;
  cloudAccountContextId: string;
  cloudAccountUid: string | null;
  regionId: string | null;
  imageImportBucket: string | null;
  backingSnapshotIds: string[];
  deletedSnapshotIds: string[];
  snapshotCleanupCompletedAt: Date | null;
  leaseToken: string | null;
  leaseExpiresAt: Date | null;
  ownerUserId: string;
  displayName: string;
  defaultHostName: string | null;
  defaultPassword: string | null;
  description: string | null;
  osType: string;
  platform: string | null;
  architecture: string;
  bootMode: string;
  imageFormat: string;
  systemDiskSize: number;
  sourceFileName: string;
  sourceContentType: string;
  sourceSizeBytes: string;
  objectKey: string;
  uploadExpiresAt: Date;
  uploadCompletedAt: Date | null;
  submissionRejected: boolean;
  lastPolledAt: Date | null;
  status: 'awaiting_upload' | 'importing' | 'available' | 'failed' | 'cancelled';
  imageId: string | null;
  taskId: string | null;
  sourceSnapshotId: string | null;
  platformImageAssetId: string | null;
  cloudImageDeletedAt: Date | null;
  temporaryObjectDeletedAt: Date | null;
  errorMessage: string | null;
  createdAt: Date;
  updatedAt: Date;
};

export type ImageImportJobView = Omit<
  ImageImportJobRow,
  'sourceObjectProof' | 'defaultPassword' | 'objectKey' | 'sourceSizeBytes' | 'leaseToken' | 'leaseExpiresAt'
> & {
  sourceSizeBytes: number;
  uploadMode?: 'stream_proxy' | 'swift_slo';
  compatibilityPreset?: OpenStackCompatibilityPreset;
  glanceProperties?: OpenStackGlanceHardwareProperties;
};

export type ImportContext = CloudAccountContextCredentials & { importLease?: { id: string; token: string } };

export type OpenStackImportHost = {
  prisma: PrismaService;
  adminTx: AdminTransactionsService;
  cloudAccountContextsService: CloudAccountContextsService;
  readMaxUploadBytes: () => number;
  hasExceededImportDuration: (job: ImageImportJobRow) => boolean;
  getAccessibleJob: (id: string, user: SessionUserProfile) => Promise<ImageImportJobRow>;
  boundContext: (job: ImageImportJobRow) => Promise<ImportContext>;
  updateJob: (job: ImageImportJobRow, data: Parameters<PrismaService['imageImportJob']['update']>[0]['data']) => Promise<ImageImportJobRow>;
  resolveSnapshot: (context: ImportContext, imageId: string) => Promise<CloudImageSnapshotRecord>;
  syncImportedImageBillingLedger: (input: {
    imageId: string; snapshotIds: string[]; platformImageAssetId: string; regionId: string;
    accountUid: string; billingStartAt: Date; imageImportJobId: string;
    cloudProvider: 'alibaba_cloud' | 'tencent_cloud' | 'openstack';
  }) => Promise<void>;
  releaseImportLedger: (context: ImportContext, job: ImageImportJobRow, id: string, type: 'image' | 'snapshot') => Promise<void>;
  finalizeImport: (context: ImportContext, job: ImageImportJobRow, status: 'available' | 'failed', errorMessage: string | null) => Promise<ImageImportJobRow>;
  failTimedOutImport: (job: ImageImportJobRow) => Promise<ImageImportJobRow>;
  refreshImportClaimed: (job: ImageImportJobRow) => Promise<ImageImportJobView>;
  withoutTerminalCleanupErrors: (message: string | null) => string | null;
  toView: (job: ImageImportJobRow) => ImageImportJobView;
};

export function readOpenStackProof(job: ImageImportJobRow): Record<string, unknown> | null {
  const raw = job.sourceObjectProof;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  return rec.provider === 'openstack' ? rec : null;
}

export function isOpenStackSwiftSlo(job: ImageImportJobRow): boolean {
  return readOpenStackProof(job)?.uploadMode === 'swift_slo';
}

function readOpenStackGlanceProperties(job: ImageImportJobRow): OpenStackGlanceHardwareProperties {
  const raw = readOpenStackProof(job)?.glanceProperties;
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as OpenStackGlanceHardwareProperties) : {};
}

function requireOpenStackSloProof(job: ImageImportJobRow) {
  const proof = readOpenStackProof(job);
  if (
    !proof || proof.uploadMode !== 'swift_slo' ||
    typeof proof.containerName !== 'string' || typeof proof.segmentPrefix !== 'string' ||
    typeof proof.manifestKey !== 'string' || typeof proof.segmentSizeBytes !== 'number' ||
    typeof proof.segmentCount !== 'number'
  ) {
    throw new BadRequestException('该导入任务不是 OpenStack Swift SLO 分段上传任务。');
  }
  return {
    containerName: proof.containerName,
    segmentPrefix: proof.segmentPrefix,
    manifestKey: proof.manifestKey,
    segmentSizeBytes: proof.segmentSizeBytes,
    segmentCount: proof.segmentCount,
  };
}

async function getScopedJob(
  host: OpenStackImportHost,
  id: string,
  currentUser: SessionUserProfile,
  readOnlyMessage?: string,
): Promise<ImageImportJobRow> {
  const scope = getCurrentCloudWorkspaceScope();
  if (readOnlyMessage && scope && !('system' in scope) && scope.isReadOnly) {
    throw new ForbiddenException(readOnlyMessage);
  }
  const job = await host.getAccessibleJob(id, currentUser);
  if (scope && !('system' in scope) && job.cloudWorkspaceId && job.cloudWorkspaceId !== scope.cloudWorkspaceId) {
    throw new NotFoundException('Image import job not found');
  }
  return job;
}

async function cleanupDeletedOpenStackSnapshotAndAsset(host: OpenStackImportHost, context: ImportContext, job: ImageImportJobRow, imageId: string) {
  await host.releaseImportLedger(context, job, imageId, 'image');
  await host.adminTx.upsertImageSnapshots({
    provider: 'openstack', accountUid: context.accountUid, regionId: context.regionId, scope: 'custom',
    snapshots: [{ imageId, sourceImageName: job.displayName, status: 'Deleted', isAvailable: false, lastSyncedAt: new Date() }],
  });
  if (job.sourceSnapshotId) await host.prisma.platformImageAsset.deleteMany({ where: { sourceSnapshotId: job.sourceSnapshotId } });
  else if (job.platformImageAssetId) await host.prisma.platformImageAsset.delete({ where: { id: job.platformImageAssetId } });
}

function parseSwiftSloUploadedParts(
  objects: ReadonlyArray<{ name: string; bytes: number; hash?: string }>,
  segmentPrefix: string,
) {
  const prefix = `${segmentPrefix.replace(/\/+$/, '')}/`;
  const parts: Array<{ partNumber: number; sizeBytes: number; etag: string }> = [];
  for (const obj of objects) {
    if (!obj.name.startsWith(prefix)) continue;
    const suffix = obj.name.slice(prefix.length);
    if (!/^\d{1,6}$/.test(suffix)) continue;
    const partNumber = Number(suffix);
    if (!Number.isSafeInteger(partNumber) || partNumber < 1) continue;
    parts.push({ partNumber, sizeBytes: obj.bytes, etag: (obj.hash ?? '').replace(/^"|"$/g, '') });
  }
  return parts.sort((a, b) => a.partNumber - b.partNumber);
}

function readOpenStackUploadTimeoutMs(): number {
  const parsed = Number(process.env.OPENSTACK_IMAGE_UPLOAD_TIMEOUT_MS);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : DEFAULT_OPENSTACK_UPLOAD_TIMEOUT_MS;
}

function resolveOpenStackSloSegmentBytes(requested?: number): number {
  if (typeof requested === 'number' && Number.isSafeInteger(requested) && requested >= 1024) return requested;
  const envVal = Number(process.env.OPENSTACK_SWIFT_IMPORT_SEGMENT_BYTES);
  return Number.isSafeInteger(envVal) && envVal >= 1024 ? envVal : DEFAULT_OPENSTACK_SLO_SEGMENT_BYTES;
}

function startImportLeaseRenewal(prisma: PrismaService, jobId: string, leaseToken: string): NodeJS.Timeout {
  const timer = setInterval(() => {
    void prisma.imageImportJob
      .updateMany({ where: { id: jobId, leaseToken }, data: { leaseExpiresAt: new Date(Date.now() + 300_000) } })
      .catch(() => undefined);
  }, STREAM_LEASE_RENEW_INTERVAL_MS);
  timer.unref?.();
  return timer;
}

async function createOpenStackGlanceImageRecord(
  client: OpenStackClient,
  context: ImportContext,
  job: ImageImportJobRow,
): Promise<string> {
  const hardwareProperties = readOpenStackGlanceProperties(job);
  const createdImage = await client.createImageRecord(
    {
      name: job.displayName, diskFormat: job.imageFormat, containerFormat: 'bare', visibility: 'private',
      minDisk: job.systemDiskSize, osType: hardwareProperties.os_type ?? job.osType,
      ...(job.platform ? { osDistro: job.platform } : {}),
      architecture: job.architecture,
      ...(job.bootMode === 'UEFI' ? { hwFirmwareType: 'uefi' } : {}),
      properties: {
        created_by: 'cyber-range-platform', platform_image_import_job_id: job.id,
        cyber_range_owner_user_id: job.ownerUserId, cyber_range_cloud_context_id: job.cloudAccountContextId,
        ...hardwareProperties,
      },
    },
    context.regionId,
  );
  if (!createdImage.id?.trim()) throw new BadGatewayException('OpenStack Glance 未返回有效的镜像 ID。');
  return createdImage.id.trim();
}

export async function tryCleanupOpenStackSloObjects(context: ImportContext, job: ImageImportJobRow): Promise<boolean> {
  if (!isOpenStackSwiftSlo(job) || job.temporaryObjectDeletedAt) return true;
  try {
    await cleanupOpenStackSloObjects(context, job);
    return true;
  } catch {
    return false;
  }
}

export async function cleanupOpenStackSloObjects(context: ImportContext, job: ImageImportJobRow): Promise<void> {
  const slo = readOpenStackProof(job);
  if (!slo || slo.uploadMode !== 'swift_slo') return;
  const containerName = typeof slo.containerName === 'string' ? slo.containerName : '';
  const manifestKey = typeof slo.manifestKey === 'string' ? slo.manifestKey : '';
  const segmentPrefix = typeof slo.segmentPrefix === 'string' ? slo.segmentPrefix : '';
  if (!containerName) return;

  const swiftClient = new OpenStackSwiftClient(toOpenStackClientConfigFromCredentials(context, context.regionId));
  const failures: string[] = [];
  if (manifestKey) {
    try {
      await swiftClient.deleteSloObject(containerName, manifestKey, { regionId: context.regionId, ignoreNotFound: true });
    } catch (error) {
      failures.push(error instanceof Error ? error.message : 'delete SLO manifest failed');
    }
  }
  if (segmentPrefix) {
    const remaining = await swiftClient.listObjects(containerName, { prefix: `${segmentPrefix}/`, regionId: context.regionId });
    for (const obj of remaining) {
      try {
        await swiftClient.deleteObject(containerName, obj.name, { regionId: context.regionId, ignoreNotFound: true });
      } catch (error) {
        failures.push(error instanceof Error ? error.message : `delete segment ${obj.name} failed`);
      }
    }
  }
  if (failures.length) throw new Error(`Swift 分段临时对象清理失败：${failures[0]}`);
}

export async function createOpenStackImportUpload(params: {
  host: OpenStackImportHost; initial: CloudAccountContextCredentials; input: CreateImageImportDto;
  currentUser: SessionUserProfile; sourceFileName: string; contentType: string;
  sourceSizeBytes: number; password: string | null; objectKey: string; uploadExpiresAt: Date;
}) {
  const { host, initial, input, currentUser, sourceFileName, contentType, sourceSizeBytes, password, objectKey, uploadExpiresAt } = params;
  if (!initial.providerConfig) throw new BadRequestException('OpenStack 账号缺少端点配置（providerConfig），无法创建镜像导入任务。');
  if (!(OPENSTACK_IMAGE_FORMATS as readonly string[]).includes(input.imageFormat)) {
    throw new BadRequestException('OpenStack 仅支持 qcow2、raw、vmdk、vhd、iso 格式镜像导入。');
  }
  if (input.displayName.trim().length > 255) throw new BadRequestException('镜像名称长度不能超过 255 个字符。');

  const glanceProperties = resolveOpenStackHardwareProperties({
    compatibilityPreset: input.compatibilityPreset, hwDiskBus: input.hwDiskBus, hwVifModel: input.hwVifModel,
    hwMachineType: input.hwMachineType, hwVideoModel: input.hwVideoModel, hwQemuGuestAgent: input.hwQemuGuestAgent, osType: input.osType,
  });
  const compatibilityPreset: OpenStackCompatibilityPreset = input.compatibilityPreset ?? 'default';
  const browserDirectAllowed = initial.providerConfig?.swiftBrowserDirect !== false;
  const requestedStrategy = input.uploadStrategy ?? 'stream';
  const segmentSizeBytes = resolveOpenStackSloSegmentBytes(input.segmentSizeBytes);
  let useSwiftSlo = false;
  let swiftClient: OpenStackSwiftClient | null = null;
  if (requestedStrategy === 'swift_slo' && !browserDirectAllowed) {
    throw new BadRequestException('当前 OpenStack 账号已禁用浏览器直连 Swift（swiftBrowserDirect=false），请改用流式代理上传。');
  }
  if (requestedStrategy === 'swift_slo' || (requestedStrategy === 'auto' && browserDirectAllowed)) {
    swiftClient = new OpenStackSwiftClient(toOpenStackClientConfigFromCredentials(initial, initial.regionId));
    const hasSwift = await swiftClient.hasObjectStorage(initial.regionId).catch(() => false);
    if (requestedStrategy === 'swift_slo' && !hasSwift) {
      throw new BadRequestException('当前 OpenStack 环境未检测到 Swift 对象存储，无法启用分段断点续传，请改用流式上传。');
    }
    useSwiftSlo = requestedStrategy === 'swift_slo' || (hasSwift && sourceSizeBytes > segmentSizeBytes);
  }

  const baseData = {
    cloudProvider: 'openstack' as const, osVersion: input.osVersion?.trim() || null,
    cloudAccountContextId: initial.id, cloudAccountUid: initial.accountUid, regionId: initial.regionId,
    ownerUserId: currentUser.id, creatorUserId: currentUser.id, displayName: input.displayName.trim(),
    defaultHostName: input.defaultHostName?.trim() || null, defaultPassword: password,
    description: input.description?.trim() || null, osType: input.osType, platform: input.platform?.trim() || null,
    architecture: input.architecture, bootMode: input.bootMode, imageFormat: input.imageFormat,
    systemDiskSize: input.systemDiskSize, sourceFileName, sourceContentType: contentType,
    sourceSizeBytes: String(sourceSizeBytes), objectKey, uploadExpiresAt,
  };
  const commonProof = {
    provider: 'openstack', compatibilityPreset, glanceProperties,
    uploadExpiresAt: uploadExpiresAt.toISOString(), jobOwnerUserId: currentUser.id,
    cloudAccountContextId: initial.id, cloudWorkspaceId: initial.cloudWorkspaceId ?? null,
  };

  if (useSwiftSlo && swiftClient) {
    const segmentCount = Math.ceil(sourceSizeBytes / segmentSizeBytes);
    if (segmentCount > 1000) throw new BadRequestException('分片总数超过 Swift SLO 单对象 1000 片上限，请增大分片大小。');
    const containerName = process.env.OPENSTACK_SWIFT_IMPORT_CONTAINER?.trim() || DEFAULT_OPENSTACK_SWIFT_IMPORT_CONTAINER;
    await swiftClient.ensureContainer(containerName, initial.regionId);
    await swiftClient.ensureAccountTempUrlKey(initial.regionId);
    const workspaceTag = initial.cloudWorkspaceId ?? 'legacy-unbound';
    const uploadSessionId = randomUUID();
    const segmentPrefix = `imports/${workspaceTag}/${uploadSessionId}/segments`;
    const manifestKey = `imports/${workspaceTag}/${uploadSessionId}/manifest/${sourceFileName}`;
    const job = await host.prisma.imageImportJob.create({
      data: {
        ...baseData, imageImportBucket: containerName,
        sourceObjectProof: { ...commonProof, uploadMode: 'swift_slo', containerName, segmentPrefix, manifestKey, segmentSizeBytes, segmentCount },
      },
    });
    return {
      job: host.toView(job),
      upload: {
        strategy: 'swift_slo' as const, method: 'PUT' as const,
        url: `/admin/image-imports/${job.id}/slo/segment-url`, headers: {} as Record<string, string>,
        containerName, segmentSizeBytes, segmentCount,
        signSegmentUrl: `/admin/image-imports/${job.id}/slo/segment-url`,
        segmentsStatusUrl: `/admin/image-imports/${job.id}/slo/segments`,
        completeUrl: `/admin/image-imports/${job.id}/complete`,
        expiresAt: uploadExpiresAt,
      },
    };
  }

  const uploadSessionToken = randomBytes(24).toString('base64url');
  const uploadTokenHash = createHash('sha256').update(uploadSessionToken).digest('hex');
  const job = await host.prisma.imageImportJob.create({
    data: { ...baseData, imageImportBucket: '', sourceObjectProof: { ...commonProof, uploadMode: 'stream_proxy', uploadTokenHash } },
  });
  return {
    job: host.toView(job),
    upload: {
      strategy: 'stream' as const, method: 'PUT' as const,
      url: `/admin/image-imports/${job.id}/upload-stream`,
      headers: { 'Content-Type': 'application/octet-stream', 'X-Upload-Session-Token': uploadSessionToken },
      expiresAt: uploadExpiresAt,
    },
  };
}

export async function uploadOpenStackImageStream(
  host: OpenStackImportHost,
  id: string,
  stream: Readable,
  options: { contentLengthHeader?: string | string[]; uploadSessionToken?: string | string[]; abortSignal?: AbortSignal },
  currentUser: SessionUserProfile,
): Promise<ImageImportJobView> {
  const existing = await getScopedJob(host, id, currentUser, '历史待核验空间为只读，不能上传镜像。');
  if ((existing.cloudProvider ?? 'alibaba_cloud') !== 'openstack') {
    throw new BadRequestException('该导入任务不属于 OpenStack，不支持流式直传端点。');
  }
  assertOpenStackUploadSessionToken(existing, options.uploadSessionToken);
  if (existing.status !== 'awaiting_upload' || existing.imageId || existing.uploadCompletedAt) {
    throw new ConflictException('该镜像导入任务已开始上传或已处理，请勿重复上传。');
  }
  if (existing.uploadExpiresAt <= new Date()) throw new BadRequestException('上传会话已过期，请重新发起镜像上传。');

  const maxUploadBytes = host.readMaxUploadBytes();
  const expectedSizeBytes = Number(existing.sourceSizeBytes);
  if (!Number.isSafeInteger(expectedSizeBytes) || expectedSizeBytes <= 0 || expectedSizeBytes > maxUploadBytes) {
    throw new BadRequestException(`镜像文件大小超出允许上限（${maxUploadBytes} 字节）。`);
  }
  const declaredContentLength = parseUploadContentLength(options.contentLengthHeader, expectedSizeBytes, maxUploadBytes);

  const leaseToken = randomUUID();
  const claimed = await host.prisma.imageImportJob.updateMany({
    where: {
      id: existing.id, status: 'awaiting_upload', imageId: null, uploadCompletedAt: null,
      OR: [{ leaseToken: null }, { leaseExpiresAt: { lte: new Date() } }],
    },
    data: { status: 'importing', submissionRejected: false, errorMessage: null, leaseToken, leaseExpiresAt: new Date(Date.now() + 300_000) },
  });
  if (claimed.count !== 1) throw new ConflictException('该镜像导入任务正在上传或已被处理，请勿重复上传。');

  const loadedJob = await host.prisma.imageImportJob.findUnique({ where: { id: existing.id } });
  if (!loadedJob || loadedJob.leaseToken !== leaseToken) throw new ConflictException('镜像上传任务租约已变化，请重试。');
  let job: ImageImportJobRow = loadedJob;

  let context: ImportContext | null = null;
  let client: OpenStackClient | null = null;
  let createdImageId: string | null = null;
  let transferredBytes = 0;
  let aborted = Boolean(options.abortSignal?.aborted);
  let sourceError: Error | null = null;
  let limitExceededError: StreamUploadLimitExceededError | null = null;
  let streamUploadActive = false;
  let counterStream: Transform | null = null;
  let leaseTimer: NodeJS.Timeout | null = null;
  const uploadAbortController = new AbortController();
  const byteLimit = Math.min(maxUploadBytes, expectedSizeBytes);

  const onAbort = () => {
    aborted = true;
    uploadAbortController.abort();
    if (streamUploadActive && counterStream && !counterStream.destroyed) counterStream.destroy(new StreamUploadAbortedError());
  };
  const onSourceError = (err: Error) => {
    sourceError = err;
    uploadAbortController.abort();
    if (streamUploadActive && counterStream && !counterStream.destroyed) counterStream.destroy(err);
  };
  options.abortSignal?.addEventListener('abort', onAbort, { once: true });
  stream.on('error', onSourceError);
  stream.once('aborted', onAbort);

  const assertNotAborted = () => {
    if (aborted) throw new StreamUploadAbortedError();
    if (sourceError) throw sourceError;
  };

  try {
    assertNotAborted();
    context = await host.boundContext(job);
    assertNotAborted();

    client = createOpenStackImageClient(context, context.regionId);
    createdImageId = await createOpenStackGlanceImageRecord(client, context, job);
    job = await host.updateJob(job, { imageId: createdImageId, errorMessage: null });
    assertNotAborted();

    leaseTimer = startImportLeaseRenewal(host.prisma, job.id, leaseToken);
    const liveCounter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        transferredBytes += Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(chunk);
        if (transferredBytes > byteLimit) {
          limitExceededError = new StreamUploadLimitExceededError(byteLimit);
          uploadAbortController.abort();
          callback(limitExceededError);
          return;
        }
        callback(null, chunk);
      },
    });
    liveCounter.on('error', () => undefined);
    counterStream = liveCounter;
    streamUploadActive = true;

    stream.pipe(liveCounter);
    await client.uploadImageDataStream(createdImageId, liveCounter, {
      ...(declaredContentLength !== undefined ? { contentLength: declaredContentLength } : {}),
      regionId: context.regionId,
      timeoutMs: readOpenStackUploadTimeoutMs(),
      abortSignal: uploadAbortController.signal,
    });
    if (limitExceededError) throw limitExceededError;
    assertNotAborted();
    if (transferredBytes <= 0 || transferredBytes !== expectedSizeBytes) throw new StreamUploadSizeMismatchError();

    job = await host.updateJob(job, { uploadCompletedAt: new Date(), temporaryObjectDeletedAt: new Date(), errorMessage: null });
    try {
      return host.toView(await reconcileOpenStackImport(host, context, job, client));
    } catch (reconcileError) {
      const msg = sanitizeOpenStackErrorMessage(reconcileError, [context.accessKeyId, context.accessKeySecret], '镜像数据已上传至 Glance，状态收敛待后台重试');
      return host.toView(await host.updateJob(job, { errorMessage: msg }).catch(() => job!));
    }
  } catch (error) {
    streamUploadActive = false;
    if (counterStream) {
      try {
        stream.unpipe(counterStream);
      } catch {
        /* ignore unpipe teardown errors */
      }
      if (!counterStream.destroyed) counterStream.destroy();
    }
    const residualDeleted = createdImageId && client && context
      ? await client.deleteImage(createdImageId, { regionId: context.regionId, ignoreNotFound: true }).then(() => true, () => false)
      : false;
    const effectiveError = limitExceededError ?? (aborted ? new StreamUploadAbortedError() : error);
    const sanitizedMessage = sanitizeOpenStackErrorMessage(
      effectiveError, context ? [context.accessKeyId, context.accessKeySecret] : [], 'OpenStack 镜像流式上传失败',
    );
    await host.prisma.imageImportJob.updateMany({
      where: { id: existing.id, leaseToken },
      data: {
        status: 'failed', errorMessage: sanitizedMessage, temporaryObjectDeletedAt: new Date(),
        ...(createdImageId && residualDeleted ? { cloudImageDeletedAt: new Date(), snapshotCleanupCompletedAt: new Date() } : {}),
      },
    }).catch(() => undefined);

    if (effectiveError instanceof StreamUploadLimitExceededError) throw new PayloadTooLargeException(sanitizedMessage);
    if (effectiveError instanceof StreamUploadAbortedError || effectiveError instanceof StreamUploadSizeMismatchError) {
      throw new BadRequestException(sanitizedMessage);
    }
    if (
      effectiveError instanceof BadRequestException || effectiveError instanceof ConflictException ||
      effectiveError instanceof ForbiddenException || effectiveError instanceof UnauthorizedException ||
      effectiveError instanceof PayloadTooLargeException
    ) throw effectiveError;
    throw new BadGatewayException(sanitizedMessage);
  } finally {
    if (leaseTimer) clearInterval(leaseTimer);
    options.abortSignal?.removeEventListener('abort', onAbort);
    stream.off('error', onSourceError);
    stream.off('aborted', onAbort);
    await host.prisma.imageImportJob
      .updateMany({ where: { id: existing.id, leaseToken }, data: { leaseToken: null, leaseExpiresAt: null } })
      .catch(() => undefined);
  }
}

export async function signOpenStackSloSegmentUrl(
  host: OpenStackImportHost,
  id: string,
  partNumber: number,
  currentUser: SessionUserProfile,
) {
  const job = await getScopedJob(host, id, currentUser, '历史待核验空间为只读，不能上传镜像分片。');
  const slo = requireOpenStackSloProof(job);
  if (job.status !== 'awaiting_upload' || job.imageId || job.uploadCompletedAt) {
    throw new ConflictException('该镜像导入任务已进入合并或终态，不能继续签发分片上传地址。');
  }
  if (job.uploadExpiresAt <= new Date()) throw new BadRequestException('分段上传会话已过期，请重新发起镜像导入。');
  if (!Number.isSafeInteger(partNumber) || partNumber < 1 || partNumber > slo.segmentCount) {
    throw new BadRequestException(`分片序号无效（有效范围 1-${slo.segmentCount}）。`);
  }
  const context = await host.cloudAccountContextsService.getCredentials(job.cloudAccountContextId, { requireReady: true });
  if (context.provider !== 'openstack' || !context.providerConfig) {
    throw new ConflictException('OpenStack 账号配置不可用，无法签发分片地址。');
  }
  const regionId = job.regionId ?? context.regionId;
  const swiftClient = new OpenStackSwiftClient(toOpenStackClientConfigFromCredentials(context, regionId));
  const [endpointUrl, tempUrlKey] = await Promise.all([
    swiftClient.getEndpointUrl(regionId),
    swiftClient.ensureAccountTempUrlKey(regionId),
  ]);
  const segmentKey = `${slo.segmentPrefix}/${String(partNumber).padStart(6, '0')}`;
  const expectedSizeBytes = Math.min(slo.segmentSizeBytes, Number(job.sourceSizeBytes) - (partNumber - 1) * slo.segmentSizeBytes);
  const url = swiftClient.generateTempUrl({
    endpointUrl, container: slo.containerName, objectKey: segmentKey, tempUrlKey, method: 'PUT',
    expiresAtEpochSec: Math.floor(job.uploadExpiresAt.getTime() / 1000),
    publicBaseUrl: context.providerConfig?.swiftPublicBaseUrl?.trim() || process.env.OPENSTACK_SWIFT_PUBLIC_BASE_URL?.trim() || undefined,
  });
  return { partNumber, method: 'PUT' as const, url, headers: { 'Content-Type': 'application/octet-stream' }, expectedSizeBytes, expiresAt: job.uploadExpiresAt };
}

export async function listOpenStackSloSegments(host: OpenStackImportHost, id: string, currentUser: SessionUserProfile) {
  const job = await getScopedJob(host, id, currentUser);
  const slo = requireOpenStackSloProof(job);
  const context = await host.cloudAccountContextsService.getCredentials(job.cloudAccountContextId, { requireReady: true });
  if (context.provider !== 'openstack' || !context.providerConfig) throw new ConflictException('OpenStack 账号配置不可用。');
  const regionId = job.regionId ?? context.regionId;
  const swiftClient = new OpenStackSwiftClient(toOpenStackClientConfigFromCredentials(context, regionId));
  const objects = await swiftClient.listObjects(slo.containerName, { prefix: `${slo.segmentPrefix}/`, regionId });
  return {
    jobId: job.id, segmentCount: slo.segmentCount, segmentSizeBytes: slo.segmentSizeBytes,
    uploadedParts: parseSwiftSloUploadedParts(objects, slo.segmentPrefix),
  };
}

export async function completeOpenStackSloUpload(host: OpenStackImportHost, job: ImageImportJobRow): Promise<ImageImportJobView> {
  if (job.status !== 'awaiting_upload') return job.status === 'importing' ? host.refreshImportClaimed(job) : host.toView(job);
  if (job.uploadExpiresAt <= new Date()) throw new BadRequestException('分段上传会话已过期，请重新发起镜像导入。');

  const slo = requireOpenStackSloProof(job);
  const context = await host.boundContext(job);
  const swiftClient = new OpenStackSwiftClient(toOpenStackClientConfigFromCredentials(context, context.regionId));
  const objects = await swiftClient.listObjects(slo.containerName, { prefix: `${slo.segmentPrefix}/`, regionId: context.regionId });
  const byPart = new Map(parseSwiftSloUploadedParts(objects, slo.segmentPrefix).map((p) => [p.partNumber, p]));
  const expectedTotalBytes = Number(job.sourceSizeBytes);

  const manifestSegments: OpenStackSwiftSloSegment[] = [];
  let actualTotalBytes = 0;
  for (let partNumber = 1; partNumber <= slo.segmentCount; partNumber += 1) {
    const part = byPart.get(partNumber);
    if (!part) throw new BadRequestException(`分段上传不完整：缺少第 ${partNumber} 个分片，请续传后再提交合并。`);
    const expectedPartSize = Math.min(slo.segmentSizeBytes, expectedTotalBytes - (partNumber - 1) * slo.segmentSizeBytes);
    if (part.sizeBytes !== expectedPartSize) {
      throw new BadRequestException(`第 ${partNumber} 个分片大小不一致（期望 ${expectedPartSize} 字节，实际 ${part.sizeBytes} 字节），请重传该分片。`);
    }
    manifestSegments.push({
      path: `/${slo.containerName}/${slo.segmentPrefix}/${String(partNumber).padStart(6, '0')}`,
      etag: part.etag, sizeBytes: part.sizeBytes,
    });
    actualTotalBytes += part.sizeBytes;
  }
  if (actualTotalBytes !== expectedTotalBytes) {
    throw new BadRequestException('已上传分片总大小与镜像声明大小不一致，请检查分片后重试。');
  }

  const uploadTimeoutMs = readOpenStackUploadTimeoutMs();
  job = await host.updateJob(job, {
    status: 'importing', submissionRejected: false,
    uploadExpiresAt: new Date(Math.max(job.uploadExpiresAt.getTime(), Date.now() + uploadTimeoutMs)), errorMessage: null,
  });
  const leaseTimer = job.leaseToken ? startImportLeaseRenewal(host.prisma, job.id, job.leaseToken) : null;
  const osClient = createOpenStackImageClient(context, context.regionId);
  const deleteAtEpochSec = Math.floor(Date.now() / 1000) + Math.max(7200, Math.ceil(uploadTimeoutMs / 1000) + 3600);
  let createdImageId: string | null = null;
  let swiftStream: Awaited<ReturnType<OpenStackSwiftClient['openObjectDownloadStream']>> | null = null;

  try {
    try {
      await swiftClient.putSloManifest(slo.containerName, slo.manifestKey, manifestSegments, {
        regionId: context.regionId, contentType: job.sourceContentType || 'application/octet-stream', deleteAtEpochSec,
      });
      createdImageId = await createOpenStackGlanceImageRecord(osClient, context, job);
      job = await host.updateJob(job, { imageId: createdImageId, errorMessage: null });
      swiftStream = await swiftClient.openObjectDownloadStream(slo.containerName, slo.manifestKey, {
        regionId: context.regionId, timeoutMs: uploadTimeoutMs,
      });
      await osClient.uploadImageDataStream(createdImageId, swiftStream.stream, {
        contentLength: expectedTotalBytes, regionId: context.regionId, timeoutMs: uploadTimeoutMs,
      });
    } catch (error) {
      swiftStream?.abort();
      const residualDeleted = createdImageId
        ? await osClient.deleteImage(createdImageId, { regionId: context.regionId, ignoreNotFound: true }).then(() => true, () => false)
        : false;
      const sloCleaned = await tryCleanupOpenStackSloObjects(context, job);
      const sanitized = sanitizeOpenStackErrorMessage(error, [context.accessKeyId, context.accessKeySecret], 'OpenStack Swift 分段合并导入 Glance 失败');
      await host.updateJob(job, {
        status: 'failed',
        ...(!createdImageId ? { submissionRejected: true } : {}),
        errorMessage: sanitized,
        ...(sloCleaned ? { temporaryObjectDeletedAt: new Date() } : {}),
        ...(createdImageId && residualDeleted ? { cloudImageDeletedAt: new Date(), snapshotCleanupCompletedAt: new Date() } : {}),
      }).catch(() => undefined);
      throw new BadGatewayException(sanitized);
    }

    const sloCleaned = await tryCleanupOpenStackSloObjects(context, job);
    try {
      job = await host.updateJob(job, {
        uploadCompletedAt: new Date(), ...(sloCleaned ? { temporaryObjectDeletedAt: new Date() } : {}), errorMessage: null,
      });
    } catch (persistError) {
      const msg = sanitizeOpenStackErrorMessage(persistError, [context.accessKeyId, context.accessKeySecret], '分段镜像已导入 Glance，状态持久化待后台重试');
      return host.toView({ ...job, errorMessage: msg });
    }
    try {
      return host.toView(await reconcileOpenStackImport(host, context, job, osClient));
    } catch (reconcileError) {
      const msg = sanitizeOpenStackErrorMessage(reconcileError, [context.accessKeyId, context.accessKeySecret], '分段镜像已导入 Glance，状态收敛待后台重试');
      return host.toView(await host.updateJob(job, { errorMessage: msg }).catch(() => job));
    }
  } finally {
    if (leaseTimer) clearInterval(leaseTimer);
  }
}

export async function refreshOpenStackImport(host: OpenStackImportHost, context: ImportContext, job: ImageImportJobRow): Promise<ImageImportJobRow> {
  if (!job.imageId) {
    if (job.uploadExpiresAt <= new Date() || host.hasExceededImportDuration(job)) {
      const sloCleaned = await tryCleanupOpenStackSloObjects(context, job);
      return host.updateJob(job, {
        status: 'failed', submissionRejected: true,
        ...(sloCleaned ? { temporaryObjectDeletedAt: job.temporaryObjectDeletedAt ?? new Date() } : {}),
        errorMessage: 'OpenStack 镜像上传未生成 Glance 镜像记录，任务已超时失败。',
      });
    }
    return job;
  }
  return reconcileOpenStackImport(host, context, job, createOpenStackImageClient(context, context.regionId));
}

export async function reconcileOpenStackImport(
  host: OpenStackImportHost,
  context: ImportContext,
  job: ImageImportJobRow,
  client: OpenStackClient,
): Promise<ImageImportJobRow> {
  const imageId = job.imageId!;
  const glanceImage = await client.getImage(imageId, context.regionId);
  if (!glanceImage) {
    const failed = await host.updateJob(job, {
      status: 'failed',
      ...(!isOpenStackSwiftSlo(job) ? { temporaryObjectDeletedAt: job.temporaryObjectDeletedAt ?? new Date() } : {}),
      cloudImageDeletedAt: new Date(), snapshotCleanupCompletedAt: new Date(),
      errorMessage: 'OpenStack Glance 镜像已被删除或不存在。',
    });
    await cleanupDeletedOpenStackSnapshotAndAsset(host, context, failed, imageId);
    return failed;
  }

  const active = isOpenStackImageActiveStatus(glanceImage.status);
  const creating = isOpenStackImageCreatingStatus(glanceImage.status);
  const failed = isOpenStackImageFailedStatus(glanceImage.status) || (!active && !creating);
  if (creating && job.uploadCompletedAt === null && job.uploadExpiresAt <= new Date()) {
    return host.finalizeImport(context, job, 'failed', 'OpenStack 镜像流式上传中断超时，正在清理残留 Glance 镜像。');
  }
  if (creating && host.hasExceededImportDuration(job)) return host.failTimedOutImport(job);
  if (failed) {
    await host.adminTx.upsertImageSnapshots({
      provider: 'openstack', accountUid: context.accountUid, regionId: context.regionId, scope: 'custom',
      snapshots: [mapOpenStackImageToSnapshot(glanceImage, new Date(), job.systemDiskSize)],
    });
    return host.finalizeImport(context, job, 'failed', `OpenStack Glance 镜像导入失败（状态：${glanceImage.status}）。`);
  }

  const mapped = mapOpenStackImageToSnapshot(glanceImage, new Date(), job.systemDiskSize);
  await host.adminTx.upsertImageSnapshots({
    provider: 'openstack', accountUid: context.accountUid, regionId: context.regionId, scope: 'custom',
    snapshots: [{
      ...mapped, sourceImageName: glanceImage.name?.trim() || job.displayName,
      osType: mapped.osType || job.osType, platform: mapped.platform || job.platform,
      architecture: mapped.architecture || job.architecture,
      minimumSystemDiskSize: resolveOpenStackImageDiskSizeGiB(glanceImage, job.systemDiskSize),
    }],
  });
  const snapshot = await host.resolveSnapshot(context, imageId);
  let platformImageAssetId = job.platformImageAssetId;
  const existingAsset = platformImageAssetId ? await getPlatformImageAssetByIdQuery(host.prisma, platformImageAssetId) : null;
  if (!existingAsset || existingAsset.imageId !== imageId || existingAsset.sourceSnapshotId !== snapshot.id) {
    const asset = await collectPlatformImageAssetQuery(host.prisma, {
      snapshotId: snapshot.id, displayName: job.displayName, defaultHostName: job.defaultHostName,
      defaultPassword: job.defaultPassword, description: job.description,
      ownerUserId: job.ownerUserId, creatorUserId: job.creatorUserId ?? null, visibility: 'private',
    });
    platformImageAssetId = asset.id;
  }
  await host.prisma.platformImageAsset.update({ where: { id: platformImageAssetId! }, data: { enabled: active } });
  job = await host.updateJob(job, { sourceSnapshotId: snapshot.id, platformImageAssetId: platformImageAssetId!, errorMessage: null });
  await host.syncImportedImageBillingLedger({
    imageId, snapshotIds: [], platformImageAssetId: platformImageAssetId!,
    regionId: context.regionId, accountUid: context.accountUid,
    billingStartAt: job.uploadCompletedAt ?? job.createdAt, imageImportJobId: job.id, cloudProvider: 'openstack',
  });
  if (!active) return job;
  const sloCleaned = await tryCleanupOpenStackSloObjects(context, job);
  return host.updateJob(job, {
    status: 'available',
    ...(sloCleaned ? { temporaryObjectDeletedAt: job.temporaryObjectDeletedAt ?? new Date() } : {}),
    errorMessage: null,
  });
}

export async function cleanupFailedOpenStackImage(
  host: OpenStackImportHost,
  context: ImportContext,
  job: ImageImportJobRow,
): Promise<ImageImportJobRow> {
  const client = createOpenStackImageClient(context, context.regionId);
  const sloCleaned = await tryCleanupOpenStackSloObjects(context, job);
  if (!job.cloudImageDeletedAt && job.imageId) {
    await client.deleteImage(job.imageId, { regionId: context.regionId, ignoreNotFound: true });
    job = await host.updateJob(job, { cloudImageDeletedAt: new Date() });
  }
  if (job.imageId) await cleanupDeletedOpenStackSnapshotAndAsset(host, context, job, job.imageId);
  else if (job.sourceSnapshotId) await host.prisma.platformImageAsset.deleteMany({ where: { sourceSnapshotId: job.sourceSnapshotId } });
  else if (job.platformImageAssetId) await host.prisma.platformImageAsset.delete({ where: { id: job.platformImageAssetId } });
  return host.updateJob(job, {
    snapshotCleanupCompletedAt: new Date(),
    ...(sloCleaned ? { temporaryObjectDeletedAt: job.temporaryObjectDeletedAt ?? new Date() } : {}),
    errorMessage: host.withoutTerminalCleanupErrors(job.errorMessage),
  });
}

function assertOpenStackUploadSessionToken(job: ImageImportJobRow, rawTokenHeader: string | string[] | undefined) {
  if (typeof rawTokenHeader !== 'string' || !rawTokenHeader.trim()) throw new UnauthorizedException('缺少镜像流式上传会话令牌。');
  const proof = readOpenStackProof(job);
  const expectedHash = typeof proof?.uploadTokenHash === 'string' ? proof.uploadTokenHash : '';
  if (!expectedHash || proof?.uploadMode !== 'stream_proxy') throw new ConflictException('导入任务缺少有效的 OpenStack 上传会话凭据。');
  const expectedBuf = Buffer.from(expectedHash, 'hex');
  const providedBuf = Buffer.from(createHash('sha256').update(rawTokenHeader.trim()).digest('hex'), 'hex');
  if (expectedBuf.length !== providedBuf.length || !timingSafeEqual(expectedBuf, providedBuf)) {
    throw new ForbiddenException('镜像流式上传会话令牌无效。');
  }
}

function parseUploadContentLength(
  header: string | string[] | undefined,
  expectedSizeBytes: number,
  maxUploadBytes: number,
): number | undefined {
  if (header === undefined) return undefined;
  if (Array.isArray(header) || !/^\d+$/.test(header.trim())) throw new BadRequestException('Content-Length 请求头格式无效。');
  const parsed = Number(header.trim());
  if (!Number.isSafeInteger(parsed) || parsed <= 0) throw new BadRequestException('上传镜像内容长度必须大于 0。');
  if (parsed > maxUploadBytes) throw new PayloadTooLargeException(`镜像文件超出单次上传上限（${maxUploadBytes} 字节）。`);
  if (parsed !== expectedSizeBytes) throw new BadRequestException('上传文件大小与提交信息不一致，请重新上传镜像文件。');
  return parsed;
}
