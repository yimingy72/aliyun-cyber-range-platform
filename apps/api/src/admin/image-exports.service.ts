import { randomUUID } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';

import { listExecutionCloudWorkspaces, runInExecutionCloudWorkspace } from '../auth/background-cloud-workspace';
import { getCurrentCloudWorkspaceScope, runInSystemCloudWorkspaceScope } from '../auth/cloud-workspace-scope';
import { PrismaService } from '../database/prisma.service';
import { listPlatformImageAssetsQuery } from '../database/admin-transactions.service';
import { getPlatformImageAssetByIdQuery } from '../database/admin-queries';
import type { CloudImageSnapshotRecord, PlatformImageAssetRecord } from './admin-record.types';
import type { SessionUserProfile } from '../auth/admin-auth.types';
import { CloudAccountContextsService, type CloudAccountContextCredentials } from './cloud-account-contexts.service';
import type { CreateImageExportDto } from './dto/image-export.dto';
import {
  createOpenStackImageClient,
  isOpenStackImageActiveStatus,
  sanitizeOpenStackErrorMessage,
} from './openstack-image-helpers';
import {
  OpenStackSwiftClient,
  openGlanceImageDownloadStream,
  sanitizeDownloadFilename,
} from './openstack-swift-client';
import type { OpenStackClientConfig } from './openstack-types';
import { SystemConfigService } from './system-config.service';

const DEFAULT_EXPORT_CONTAINER = 'cyber-range-image-exports';
const DEFAULT_EXPORT_TTL_SECONDS = 3600;
const MIN_EXPORT_TTL_SECONDS = 60;
const MAX_EXPORT_TTL_SECONDS = 86_400;
const EXPORT_TRANSFER_GRACE_SECONDS = 1800;
const MAX_EXPORT_TASKS = 500;
const MAX_CONCURRENT_EXPORTS_PER_USER = 3;

export type ImageExportMode = 'swift_temp_url' | 'stream_proxy';
export type ImageExportStatus = 'exporting' | 'ready' | 'failed' | 'cancelled' | 'expired';

type ImageExportTaskRecord = {
  id: string;
  cloudProvider: 'openstack';
  cloudWorkspaceId: string;
  cloudAccountContextId: string;
  cloudAccountUid: string;
  regionId: string;
  imageId: string;
  sourceSnapshotId: string | null;
  platformImageAssetId: string | null;
  displayName: string;
  diskFormat: string;
  fileName: string;
  mode: ImageExportMode;
  status: ImageExportStatus;
  containerName: string | null;
  objectKey: string | null;
  downloadUrl: string | null;
  sizeBytes: number | null;
  ttlSeconds: number;
  expiresAt: Date;
  completedAt: Date | null;
  objectDeletedAt: Date | null;
  errorMessage: string | null;
  ownerUserId: string;
  creatorUserId: string | null;
  createdAt: Date;
  updatedAt: Date;
};

export type ImageExportTaskView = {
  id: string;
  cloudProvider: 'openstack';
  cloudWorkspaceId: string;
  cloudAccountContextId: string;
  regionId: string;
  imageId: string;
  sourceSnapshotId: string | null;
  platformImageAssetId: string | null;
  displayName: string;
  diskFormat: string;
  fileName: string;
  mode: ImageExportMode;
  status: ImageExportStatus;
  downloadUrl: string | null;
  sizeBytes: number | null;
  expiresAt: string;
  completedAt: string | null;
  objectDeletedAt: string | null;
  errorMessage: string | null;
  ownerUserId: string;
  creatorUserId: string | null;
  createdAt: string;
  updatedAt: string;
};

export function parseSwiftExportExpiryFromKey(objectKey: string): number | null {
  // Format: exports/<workspaceId>/<exportId>/<expiresAtEpochSec>/<fileName>
  const parts = objectKey.replace(/^\/+/, '').split('/');
  if (parts.length < 5 || parts[0] !== 'exports') return null;
  const rawEpoch = parts[3];
  if (!/^\d{9,12}$/.test(rawEpoch)) return null;
  const parsed = Number(rawEpoch);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

@Injectable()
export class ImageExportsService {
  private readonly logger = new Logger(ImageExportsService.name);
  private readonly tasks = new Map<string, ImageExportTaskRecord>();
  private readonly activeControllers = new Map<string, AbortController>();
  private readonly activeTransfers = new Map<string, Promise<void>>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly cloudAccountContextsService: CloudAccountContextsService,
    @Optional() private readonly systemConfigService?: SystemConfigService,
  ) {}

  async createExport(
    input: CreateImageExportDto,
    currentUser: SessionUserProfile,
  ): Promise<ImageExportTaskView> {
    const scope = getCurrentCloudWorkspaceScope();
    if (scope && !('system' in scope) && scope.isReadOnly) {
      throw new ForbiddenException('历史待核验空间为只读，不能导出镜像。');
    }

    if (!input.platformImageAssetId && !input.snapshotId) {
      throw new BadRequestException('请指定要导出的平台镜像（platformImageAssetId）或云镜像快照（snapshotId）。');
    }

    const { snapshot, asset } = await this.resolveExportTarget(input, currentUser);
    if (snapshot.provider !== 'openstack') {
      throw new BadRequestException('当前仅支持 OpenStack 虚拟机镜像导出。');
    }
    if (!snapshot.isAvailable || snapshot.status?.trim().toLowerCase() !== 'available') {
      throw new ConflictException('来源镜像当前不可用，无法导出。');
    }

    const workspaceId =
      (scope && !('system' in scope) ? scope.cloudWorkspaceId : null) ??
      snapshot.cloudWorkspaceId ??
      asset?.cloudWorkspaceId ??
      'legacy-unbound';

    const context = await this.resolveOpenStackExportContext(snapshot, workspaceId);
    const clientConfig = this.toClientConfig(context, snapshot.regionId);
    const osClient = createOpenStackImageClient(context, snapshot.regionId);
    const swiftClient = new OpenStackSwiftClient(clientConfig, osClient);

    const glanceImage = await osClient.getImage(snapshot.imageId, snapshot.regionId);
    if (!glanceImage || !isOpenStackImageActiveStatus(glanceImage.status)) {
      throw new ConflictException('OpenStack Glance 镜像不存在或尚未处于 active 状态，无法导出。');
    }

    const diskFormat = glanceImage.diskFormat?.trim().toLowerCase() || 'qcow2';
    const displayName = asset?.displayName?.trim() || snapshot.sourceImageName || glanceImage.name || snapshot.imageId;
    const defaultFileName = `${displayName}.${diskFormat}`;
    const fileName = sanitizeDownloadFilename(input.fileName?.trim() || defaultFileName);

    this.pruneStaleTasks();
    const activeForUser = [...this.tasks.values()].filter(
      (existing) => existing.ownerUserId === currentUser.id && existing.status === 'exporting',
    ).length;
    if (activeForUser >= MAX_CONCURRENT_EXPORTS_PER_USER) {
      throw new ConflictException(`当前已有 ${MAX_CONCURRENT_EXPORTS_PER_USER} 个正在进行的镜像导出任务，请等待完成后再发起新导出。`);
    }

    const ttlSeconds = this.resolveExportTtlSeconds(input.ttlSeconds);
    const now = new Date();
    const expiresAt = new Date(now.getTime() + ttlSeconds * 1000);
    const id = `imgexp-${randomUUID()}`;

    const browserDirectAllowed = context.providerConfig?.swiftBrowserDirect !== false;
    const hasSwift = browserDirectAllowed
      ? await swiftClient.hasObjectStorage(snapshot.regionId).catch(() => false)
      : false;

    if (!hasSwift) {
      const task: ImageExportTaskRecord = {
        id,
        cloudProvider: 'openstack',
        cloudWorkspaceId: workspaceId,
        cloudAccountContextId: context.id,
        cloudAccountUid: context.accountUid,
        regionId: snapshot.regionId,
        imageId: snapshot.imageId,
        sourceSnapshotId: snapshot.id,
        platformImageAssetId: asset?.id ?? null,
        displayName,
        diskFormat,
        fileName,
        mode: 'stream_proxy',
        status: 'ready',
        containerName: null,
        objectKey: null,
        downloadUrl: `/admin/image-exports/${id}/download-stream`,
        sizeBytes: typeof glanceImage.size === 'number' && glanceImage.size > 0 ? glanceImage.size : null,
        ttlSeconds,
        expiresAt,
        completedAt: now,
        objectDeletedAt: null,
        errorMessage: null,
        ownerUserId: currentUser.id,
        creatorUserId: currentUser.id,
        createdAt: now,
        updatedAt: now,
      };
      this.tasks.set(id, task);
      return this.toView(task);
    }

    const containerName = this.readExportContainerName();
    // Object expiry embeds transfer grace so large multi-GB transfers do not expire mid-upload;
    // TempURL expiresAt is recomputed once transfer completes so the user always gets the full ttlSeconds.
    const objectDeleteAtEpochSec = Math.floor(now.getTime() / 1000) + ttlSeconds + EXPORT_TRANSFER_GRACE_SECONDS;
    const objectKey = `exports/${workspaceId}/${id}/${objectDeleteAtEpochSec}/${fileName}`;
    const task: ImageExportTaskRecord = {
      id,
      cloudProvider: 'openstack',
      cloudWorkspaceId: workspaceId,
      cloudAccountContextId: context.id,
      cloudAccountUid: context.accountUid,
      regionId: snapshot.regionId,
      imageId: snapshot.imageId,
      sourceSnapshotId: snapshot.id,
      platformImageAssetId: asset?.id ?? null,
      displayName,
      diskFormat,
      fileName,
      mode: 'swift_temp_url',
      status: 'exporting',
      containerName,
      objectKey,
      downloadUrl: null,
      sizeBytes: typeof glanceImage.size === 'number' && glanceImage.size > 0 ? glanceImage.size : null,
      ttlSeconds,
      expiresAt,
      completedAt: null,
      objectDeletedAt: null,
      errorMessage: null,
      ownerUserId: currentUser.id,
      creatorUserId: currentUser.id,
      createdAt: now,
      updatedAt: now,
    };
    this.tasks.set(id, task);

    const abortController = new AbortController();
    this.activeControllers.set(id, abortController);
    const transferPromise = this.runSwiftExportTransfer({
      task,
      context,
      clientConfig,
      osClient,
      swiftClient,
      objectDeleteAtEpochSec,
      abortController,
    }).finally(() => {
      this.activeControllers.delete(id);
      this.activeTransfers.delete(id);
    });
    this.activeTransfers.set(id, transferPromise);

    return this.toView(task);
  }

  /**
   * Awaits an in-flight Swift export transfer (useful for deterministic testing).
   */
  async waitForExportTransfer(id: string): Promise<void> {
    const active = this.activeTransfers.get(id);
    if (active) {
      await active;
    }
  }

  listExports(currentUser: SessionUserProfile): { items: ImageExportTaskView[] } {
    const workspaceId = this.currentWorkspaceId();
    const items = [...this.tasks.values()]
      .filter((task) => this.canAccessTask(task, currentUser, workspaceId))
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .map((task) => this.toView(task));
    return { items };
  }

  getExport(id: string, currentUser: SessionUserProfile): ImageExportTaskView {
    const task = this.getAccessibleTaskOrThrow(id, currentUser);
    return this.toView(task);
  }

  async cancelExport(id: string, currentUser: SessionUserProfile): Promise<ImageExportTaskView> {
    const scope = getCurrentCloudWorkspaceScope();
    if (scope && !('system' in scope) && scope.isReadOnly) {
      throw new ForbiddenException('历史待核验空间为只读，不能取消导出任务。');
    }
    const task = this.getAccessibleTaskOrThrow(id, currentUser);
    if (task.status === 'cancelled' || task.status === 'expired') {
      return this.toView(task);
    }

    task.status = 'cancelled';
    task.downloadUrl = null;
    task.errorMessage = '导出任务已由用户取消。';
    task.updatedAt = new Date();

    const controller = this.activeControllers.get(id);
    if (controller) {
      controller.abort();
    }

    if (task.mode === 'swift_temp_url' && task.containerName && task.objectKey && !task.objectDeletedAt) {
      await this.deleteSwiftObjectBestEffort(task);
    }

    return this.toView(task);
  }

  /**
   * Graceful fallback download endpoint when OpenStack has no Swift `object-store` endpoint.
   * Streams Glance `GET /v2/images/{id}/file` directly to the HTTP response without local disk or full buffering.
   */
  async streamFallbackDownload(
    id: string,
    currentUser: SessionUserProfile,
    res: ServerResponse,
    abortSignal?: AbortSignal,
  ): Promise<void> {
    const task = this.getAccessibleTaskOrThrow(id, currentUser);
    if (task.mode !== 'stream_proxy') {
      throw new BadRequestException('该导出任务使用 Swift TempURL 直链下载，请使用任务中的 downloadUrl。');
    }
    if (task.expiresAt <= new Date()) {
      task.status = 'expired';
      task.downloadUrl = null;
      task.updatedAt = new Date();
      throw new ConflictException('镜像导出下载链接已过期，请重新发起导出。');
    }
    if (task.status !== 'ready') {
      throw new ConflictException('该镜像导出任务当前不可下载。');
    }

    const context = await this.cloudAccountContextsService.getCredentials(task.cloudAccountContextId, {
      requireReady: true,
    });
    if (context.provider !== 'openstack' || !context.providerConfig) {
      throw new ConflictException('OpenStack 账号配置不可用，无法下载镜像。');
    }
    if (context.cloudWorkspaceId && context.cloudWorkspaceId !== task.cloudWorkspaceId) {
      throw new ForbiddenException('镜像导出任务与当前云账号工作空间不匹配。');
    }

    const clientConfig = this.toClientConfig(context, task.regionId);
    const osClient = createOpenStackImageClient(context, task.regionId);
    let glanceDownload: Awaited<ReturnType<typeof openGlanceImageDownloadStream>>;
    try {
      glanceDownload = await openGlanceImageDownloadStream(osClient, clientConfig, task.imageId, {
        regionId: task.regionId,
        abortSignal,
      });
    } catch (error) {
      throw new BadGatewayException(
        sanitizeOpenStackErrorMessage(
          error,
          [context.accessKeyId, context.accessKeySecret],
          'OpenStack Glance 镜像流下载启动失败',
        ),
      );
    }

    res.setHeader('Content-Type', glanceDownload.contentType || 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename="${task.fileName}"`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (glanceDownload.contentLength !== undefined) {
      res.setHeader('Content-Length', String(glanceDownload.contentLength));
    }

    const onResponseClose = () => {
      if (!res.writableEnded) {
        glanceDownload.abort();
      }
    };
    res.once('close', onResponseClose);

    try {
      await pipeline(glanceDownload.stream, res);
    } catch (error) {
      glanceDownload.abort();
      if (!res.headersSent) {
        throw new BadGatewayException(
          sanitizeOpenStackErrorMessage(
            error,
            [context.accessKeyId, context.accessKeySecret],
            'OpenStack 镜像流式下载中断',
          ),
        );
      }
      if (!res.destroyed) {
        res.destroy();
      }
    } finally {
      res.off('close', onResponseClose);
    }
  }

  /**
   * Periodic cleanup invoked by ImageExportsWorkerService:
   * 1) Deletes Swift objects for expired in-memory export tasks (404 idempotent).
   * 2) Scans the Swift export container across active OpenStack workspaces to clean up
   *    expired objects even across process restarts or separate API/worker processes.
   */
  async cleanupExpiredExports(now: Date = new Date()): Promise<{ cleanedTasks: number; cleanedSwiftObjects: number }> {
    let cleanedTasks = 0;
    let cleanedSwiftObjects = 0;
    const nowEpochSec = Math.floor(now.getTime() / 1000);

    for (const task of this.tasks.values()) {
      if (task.expiresAt > now) continue;
      if (task.status === 'ready') {
        task.status = 'expired';
        task.downloadUrl = null;
        task.updatedAt = now;
      }
      if (task.mode === 'swift_temp_url' && task.containerName && task.objectKey && !task.objectDeletedAt) {
        const deleted = await this.deleteSwiftObjectBestEffort(task);
        if (deleted) {
          cleanedTasks += 1;
        }
      }
    }

    const spaces = await runInSystemCloudWorkspaceScope(() =>
      listExecutionCloudWorkspaces(this.systemConfigService),
    ).catch(() => null);
    if (!spaces) {
      return { cleanedTasks, cleanedSwiftObjects };
    }

    const containerName = this.readExportContainerName();
    for (const space of spaces) {
      if (space.provider !== 'openstack') continue;
      try {
        await runInExecutionCloudWorkspace(
          this.systemConfigService,
          space.id,
          async () => {
            const contextIds = this.systemConfigService
              ? await this.systemConfigService.listWorkspaceAccountContextIds().catch(() => [])
              : [];
            for (const contextId of contextIds) {
              const context = await this.cloudAccountContextsService
                .getCredentials(contextId, { requireReady: true })
                .catch(() => null);
              if (!context || context.provider !== 'openstack' || !context.providerConfig) continue;
              const clientConfig = this.toClientConfig(context, context.regionId);
              const swiftClient = new OpenStackSwiftClient(clientConfig);
              const hasSwift = await swiftClient.hasObjectStorage(context.regionId).catch(() => false);
              if (!hasSwift) continue;

              const objects = await swiftClient
                .listObjects(containerName, { prefix: `exports/${space.id}/`, regionId: context.regionId })
                .catch(() => []);
              for (const obj of objects) {
                const expirySec = parseSwiftExportExpiryFromKey(obj.name);
                if (expirySec !== null && expirySec <= nowEpochSec) {
                  await swiftClient
                    .deleteSloObject(containerName, obj.name, { regionId: context.regionId, ignoreNotFound: true })
                    .catch(() => undefined);
                  cleanedSwiftObjects += 1;
                }
              }
            }
          },
          { provider: 'openstack', accountUid: space.accountUid },
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.logger.warn(`OpenStack 过期导出对象巡检失败（workspace=${space.id}）：${message}`);
      }
    }

    return { cleanedTasks, cleanedSwiftObjects };
  }

  private async runSwiftExportTransfer(input: {
    task: ImageExportTaskRecord;
    context: CloudAccountContextCredentials;
    clientConfig: OpenStackClientConfig;
    osClient: ReturnType<typeof createOpenStackImageClient>;
    swiftClient: OpenStackSwiftClient;
    objectDeleteAtEpochSec: number;
    abortController: AbortController;
  }): Promise<void> {
    const { task, context, clientConfig, osClient, swiftClient, objectDeleteAtEpochSec, abortController } = input;
    let tempUrlKey: string | undefined;
    let glanceDownload: Awaited<ReturnType<typeof openGlanceImageDownloadStream>> | null = null;
    let byteCounter: Transform | null = null;
    let transferredBytes = 0;

    const isCancelled = () => abortController.signal.aborted || task.status === 'cancelled';

    try {
      if (isCancelled()) {
        return;
      }
      await swiftClient.ensureContainer(task.containerName!, task.regionId);
      if (isCancelled()) return;
      tempUrlKey = await swiftClient.ensureAccountTempUrlKey(task.regionId);
      if (isCancelled()) return;
      const endpointUrl = await swiftClient.getEndpointUrl(task.regionId);
      if (isCancelled()) return;

      glanceDownload = await openGlanceImageDownloadStream(osClient, clientConfig, task.imageId, {
        regionId: task.regionId,
        abortSignal: abortController.signal,
      });
      if (isCancelled()) {
        glanceDownload.abort();
        return;
      }

      const sourceStream = glanceDownload.stream;
      let sourceFailed: Error | null = null;
      const counter = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          transferredBytes += Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(chunk);
          callback(null, chunk);
        },
      });
      byteCounter = counter;
      // Guard prevents ERR_UNHANDLED_ERROR if source errors before consumer attaches its listener.
      counter.on('error', () => undefined);

      const onSourceError = (err: Error) => {
        sourceFailed = err;
        if (!counter.destroyed) counter.destroy(err);
      };
      const onSourceClose = () => {
        if (!sourceStream.readableEnded && !counter.destroyed) {
          const err = new Error('OpenStack Glance 镜像源流提前中断');
          sourceFailed = err;
          counter.destroy(err);
        }
      };
      sourceStream.on('error', onSourceError);
      sourceStream.once('close', onSourceClose);
      sourceStream.pipe(counter);

      try {
        const effectiveContentLength =
          glanceDownload.contentLength !== undefined
            ? glanceDownload.contentLength
            : task.sizeBytes !== null && task.sizeBytes > 0
              ? task.sizeBytes
              : undefined;
        await swiftClient.putObjectStream(task.containerName!, task.objectKey!, counter, {
          regionId: task.regionId,
          contentType: glanceDownload.contentType || 'application/octet-stream',
          ...(effectiveContentLength !== undefined ? { contentLength: effectiveContentLength } : {}),
          deleteAtEpochSec: objectDeleteAtEpochSec,
          metadata: {
            'export-id': task.id,
            'workspace-id': task.cloudWorkspaceId,
            'owner-user-id': task.ownerUserId,
            'expires-at': new Date(objectDeleteAtEpochSec * 1000).toISOString(),
          },
          abortSignal: abortController.signal,
        });
      } finally {
        sourceStream.off('error', onSourceError);
        sourceStream.off('close', onSourceClose);
      }

      if (sourceFailed) {
        throw sourceFailed;
      }

      if (isCancelled()) {
        await this.deleteSwiftObjectBestEffort(task);
        return;
      }

      // Compute final TempURL expiry AFTER upload completes so large transfers never eat download TTL.
      const completedAt = new Date();
      const readyExpiresAt = new Date(completedAt.getTime() + task.ttlSeconds * 1000);
      const readyExpiresEpochSec = Math.floor(readyExpiresAt.getTime() / 1000);

      const tempUrl = swiftClient.generateTempUrl({
        endpointUrl,
        container: task.containerName!,
        objectKey: task.objectKey!,
        tempUrlKey,
        method: 'GET',
        expiresAtEpochSec: readyExpiresEpochSec,
        filename: task.fileName,
        publicBaseUrl:
          context.providerConfig?.swiftPublicBaseUrl?.trim() ||
          process.env.OPENSTACK_SWIFT_PUBLIC_BASE_URL?.trim() ||
          undefined,
      });

      task.status = 'ready';
      task.expiresAt = readyExpiresAt;
      task.downloadUrl = tempUrl;
      task.sizeBytes = transferredBytes > 0 ? transferredBytes : glanceDownload.contentLength ?? task.sizeBytes;
      task.completedAt = completedAt;
      task.errorMessage = null;
      task.updatedAt = completedAt;
    } catch (error) {
      if (byteCounter && !byteCounter.destroyed) {
        byteCounter.destroy();
      }
      glanceDownload?.abort();
      await this.deleteSwiftObjectBestEffort(task);

      if (task.status === 'cancelled' || abortController.signal.aborted) {
        task.status = 'cancelled';
        task.downloadUrl = null;
        task.updatedAt = new Date();
        return;
      }

      task.status = 'failed';
      task.downloadUrl = null;
      task.errorMessage = sanitizeOpenStackErrorMessage(
        error,
        [context.accessKeyId, context.accessKeySecret, tempUrlKey],
        'OpenStack 镜像导出至 Swift 失败',
      );
      task.updatedAt = new Date();
    }
  }

  private async deleteSwiftObjectBestEffort(task: ImageExportTaskRecord): Promise<boolean> {
    if (!task.containerName || !task.objectKey) return false;
    try {
      const context = await runInSystemCloudWorkspaceScope(() =>
        this.cloudAccountContextsService.getCredentials(task.cloudAccountContextId, { requireReady: true }),
      );
      if (context.provider !== 'openstack' || !context.providerConfig) return false;
      const swiftClient = new OpenStackSwiftClient(this.toClientConfig(context, task.regionId));
      await swiftClient.deleteSloObject(task.containerName, task.objectKey, {
        regionId: task.regionId,
        ignoreNotFound: true,
      });
      task.objectDeletedAt = new Date();
      task.updatedAt = new Date();
      return true;
    } catch {
      return false;
    }
  }

  private pruneStaleTasks(): void {
    const now = new Date();
    for (const [id, task] of this.tasks.entries()) {
      if (task.status === 'ready' && task.expiresAt <= now) {
        task.status = 'expired';
        task.downloadUrl = null;
      }
    }
    if (this.tasks.size < MAX_EXPORT_TASKS) return;
    const removable = [...this.tasks.values()]
      .filter((task) => task.status !== 'exporting' && (task.objectDeletedAt !== null || task.mode === 'stream_proxy' || task.status === 'failed' || task.status === 'cancelled'))
      .sort((a, b) => a.updatedAt.getTime() - b.updatedAt.getTime());
    for (const candidate of removable) {
      if (this.tasks.size < MAX_EXPORT_TASKS) break;
      this.tasks.delete(candidate.id);
    }
  }

  private async resolveExportTarget(
    input: CreateImageExportDto,
    currentUser: SessionUserProfile,
  ): Promise<{ snapshot: CloudImageSnapshotRecord; asset: PlatformImageAssetRecord | null }> {
    const workspaceId = this.currentWorkspaceId();

    if (input.platformImageAssetId) {
      const asset = await getPlatformImageAssetByIdQuery(this.prisma, input.platformImageAssetId);
      if (!asset) {
        throw new NotFoundException('Platform image asset not found');
      }
      if (workspaceId && (asset.cloudWorkspaceId ?? 'legacy-unbound') !== workspaceId) {
        throw new NotFoundException('Platform image asset not found');
      }
      if (currentUser.role !== 'admin' && asset.visibility !== 'platform' && asset.ownerUserId !== currentUser.id) {
        throw new ForbiddenException('无权导出该私有镜像。');
      }
      const snapshot = asset.sourceSnapshotId
        ? await this.prisma.cloudImageSnapshot.findUnique({ where: { id: asset.sourceSnapshotId } }) as unknown as CloudImageSnapshotRecord | null
        : (
            await this.prisma.cloudImageSnapshot.findMany({
              where: {
                provider: asset.provider,
                accountUid: asset.accountUid,
                regionId: asset.regionId,
                scope: asset.sourceScope,
                imageId: asset.imageId,
              },
              orderBy: { createdAt: 'desc' },
            }) as unknown as CloudImageSnapshotRecord[]
          )[0] ?? null;
      if (!snapshot) {
        throw new NotFoundException('Image snapshot not found');
      }
      return { snapshot, asset };
    }

    const snapshot = await this.prisma.cloudImageSnapshot.findUnique({ where: { id: input.snapshotId! } }) as unknown as CloudImageSnapshotRecord | null;
    if (!snapshot) {
      throw new NotFoundException('Image snapshot not found');
    }
    if (workspaceId && (snapshot.cloudWorkspaceId ?? 'legacy-unbound') !== workspaceId) {
      throw new NotFoundException('Image snapshot not found');
    }

    const assets = await listPlatformImageAssetsQuery(this.prisma, {
      provider: snapshot.provider,
      accountUid: snapshot.accountUid,
      regionId: snapshot.regionId,
      imageId: snapshot.imageId,
    });
    const matchedAsset =
      assets.find((item) => item.ownerUserId === currentUser.id) ??
      assets.find((item) => item.visibility === 'platform') ??
      assets[0] ??
      null;

    if (
      currentUser.role !== 'admin' &&
      snapshot.scope === 'custom' &&
      (!matchedAsset || (matchedAsset.visibility !== 'platform' && matchedAsset.ownerUserId !== currentUser.id))
    ) {
      throw new ForbiddenException('无权导出该自定义镜像。');
    }

    return { snapshot, asset: matchedAsset };
  }

  private async resolveOpenStackExportContext(
    snapshot: CloudImageSnapshotRecord,
    workspaceId: string,
  ): Promise<CloudAccountContextCredentials> {
    let contextId: string | null = null;
    if (this.prisma?.cloudAccountContext?.findFirst) {
      const matched = await this.prisma.cloudAccountContext.findFirst({
        where: {
          cloudWorkspaceId: workspaceId,
          provider: 'openstack',
          ...(snapshot.accountUid ? { accountUid: snapshot.accountUid } : {}),
          regionId: snapshot.regionId,
          status: 'ready',
        },
        select: { id: true },
      });
      contextId = matched?.id ?? null;
    }

    if (!contextId && this.systemConfigService) {
      const selected = await this.systemConfigService.getSelectedAccountContext();
      if (selected.provider === 'openstack' && selected.cloudAccountContextId) {
        contextId = selected.cloudAccountContextId;
      }
    }

    if (!contextId) {
      const contexts = await this.cloudAccountContextsService.list();
      const matched =
        contexts.find(
          (ctx) =>
            ctx.provider === 'openstack' &&
            ctx.regionId === snapshot.regionId &&
            (!snapshot.accountUid || ctx.accountUid === snapshot.accountUid),
        ) ?? contexts.find((ctx) => ctx.provider === 'openstack');
      contextId = matched?.id ?? null;
    }

    if (!contextId) {
      throw new BadRequestException('当前工作空间缺少可用的 OpenStack 云账号配置。');
    }

    const credentials = await this.cloudAccountContextsService.getCredentials(contextId, { requireReady: true });
    if (credentials.provider !== 'openstack' || !credentials.providerConfig) {
      throw new BadRequestException('OpenStack 云账号缺少端点配置（providerConfig），无法导出镜像。');
    }
    if (credentials.cloudWorkspaceId && credentials.cloudWorkspaceId !== workspaceId) {
      throw new ForbiddenException('云账号上下文与当前工作空间不匹配。');
    }
    if (snapshot.accountUid && credentials.accountUid !== snapshot.accountUid) {
      throw new ForbiddenException('云账号上下文与镜像归属账号不一致。');
    }
    return credentials;
  }

  private toClientConfig(
    context: CloudAccountContextCredentials,
    regionId: string,
  ): OpenStackClientConfig {
    return {
      ...context.providerConfig!,
      accessKeyId: context.accessKeyId,
      accessKeySecret: context.accessKeySecret,
      regionId,
    };
  }

  private currentWorkspaceId(): string | null {
    const scope = getCurrentCloudWorkspaceScope();
    return scope && !('system' in scope) ? scope.cloudWorkspaceId : null;
  }

  private canAccessTask(
    task: ImageExportTaskRecord,
    currentUser: SessionUserProfile,
    workspaceId: string | null,
  ): boolean {
    if (workspaceId && task.cloudWorkspaceId !== workspaceId) {
      return false;
    }
    return currentUser.role === 'admin' || task.ownerUserId === currentUser.id;
  }

  private getAccessibleTaskOrThrow(id: string, currentUser: SessionUserProfile): ImageExportTaskRecord {
    const task = this.tasks.get(id);
    const workspaceId = this.currentWorkspaceId();
    if (!task || (workspaceId && task.cloudWorkspaceId !== workspaceId)) {
      throw new NotFoundException('Image export task not found');
    }
    if (currentUser.role !== 'admin' && task.ownerUserId !== currentUser.id) {
      throw new ForbiddenException('无权访问该镜像导出任务。');
    }
    return task;
  }

  private resolveExportTtlSeconds(requested?: number): number {
    const envTtl = Number(process.env.OPENSTACK_IMAGE_EXPORT_TTL_SECONDS);
    const defaultTtl =
      Number.isSafeInteger(envTtl) && envTtl >= MIN_EXPORT_TTL_SECONDS && envTtl <= MAX_EXPORT_TTL_SECONDS
        ? envTtl
        : DEFAULT_EXPORT_TTL_SECONDS;
    if (requested === undefined) return defaultTtl;
    return Math.min(MAX_EXPORT_TTL_SECONDS, Math.max(MIN_EXPORT_TTL_SECONDS, Math.trunc(requested)));
  }

  private readExportContainerName(): string {
    return process.env.OPENSTACK_SWIFT_EXPORT_CONTAINER?.trim() || DEFAULT_EXPORT_CONTAINER;
  }

  private toView(task: ImageExportTaskRecord): ImageExportTaskView {
    const isExpiredNow = task.status === 'ready' && task.expiresAt <= new Date();
    const effectiveStatus: ImageExportStatus = isExpiredNow ? 'expired' : task.status;
    return {
      id: task.id,
      cloudProvider: task.cloudProvider,
      cloudWorkspaceId: task.cloudWorkspaceId,
      cloudAccountContextId: task.cloudAccountContextId,
      regionId: task.regionId,
      imageId: task.imageId,
      sourceSnapshotId: task.sourceSnapshotId,
      platformImageAssetId: task.platformImageAssetId,
      displayName: task.displayName,
      diskFormat: task.diskFormat,
      fileName: task.fileName,
      mode: task.mode,
      status: effectiveStatus,
      downloadUrl: effectiveStatus === 'ready' ? task.downloadUrl : null,
      sizeBytes: task.sizeBytes,
      expiresAt: task.expiresAt.toISOString(),
      completedAt: task.completedAt ? task.completedAt.toISOString() : null,
      objectDeletedAt: task.objectDeletedAt ? task.objectDeletedAt.toISOString() : null,
      errorMessage: task.errorMessage,
      ownerUserId: task.ownerUserId,
      creatorUserId: task.creatorUserId,
      createdAt: task.createdAt.toISOString(),
      updatedAt: task.updatedAt.toISOString(),
    };
  }
}
