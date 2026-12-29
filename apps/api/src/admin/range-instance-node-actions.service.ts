import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import {
  BadGatewayException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';

import type { SessionUserProfile } from '../auth/admin-auth.types';
import { getPlatformImageAssetByIdQuery } from '../database/admin-queries';
import { AdminTransactionsService } from '../database/admin-transactions.service';
import { PrismaService } from '../database/prisma.service';
import type { CloudImageSnapshotRecord, PackedImageArtifactRecord, ProvisionJobRecord, ProvisionJobStepLogRecord, RangeInstanceRecord } from './admin-record.types';
import { AliyunImageRpcError, cloudItems, imageRpc, isAliyunImageSubmissionRejection } from './aliyun-image-rpc';
import { buildAliyunTagParameters, buildBillingTags } from './billing-tagging';
import { OPENSTACK_DNS_UNSUPPORTED_CODE, OPENSTACK_DNS_UNSUPPORTED_MESSAGE } from './dns-guest-command-client';
import { canAccessAllInstanceOwners } from './instance-list-owner';
import { assertPrivateInstanceUse, isTeachingRange } from './instance-list-source';
import { readAliyunPowerTags } from './instance-power-cloud';
import { assertPowerAllowsMutation } from './instance-power-types';
import {
  assertOpenStackOwnedServer,
  createOpenStackClient,
  extractOpenStackServerIps,
  mapOpenStackServerPowerState,
  verifyOpenStackAccountIdentity,
} from './openstack-account-client';
import { OpenStackRequestError } from './openstack-client';
import { encodePackedImageDiagnostic, packedImageDiagnostic, type PackedImagePhase } from './packed-image-diagnostic';
import { PackedImagesService } from './packed-images.service';
import { encryptPlatformImageDefaultPassword } from './platform-image-password';
import { RangeDnsVerificationService } from './range-dns-verification.service';
import { readPatrolInventories } from './resource-patrol-inventory';
import { readProvenSingleInstanceIds } from './single-instance-resource-origin';
import { SystemConfigService, type SystemCloudAccountContext } from './system-config.service';

const ALICLOUD_VNC_CONSOLE_URL = 'https://g.alicdn.com/aliyun/ecs-console-vnc2/0.0.8/index.html';
const NODE_ACTION_NAMES = new Set(['verify-dns', 'apply-dns', 'start', 'stop', 'reboot', 'open-vnc', 'pack-image']);

type NodeActionName = 'start' | 'stop' | 'reboot' | 'open-vnc' | 'pack-image' | 'verify-dns' | 'apply-dns';
export type TeachingNodePowerAction = 'start' | 'stop' | 'reboot';
type TeachingNodeFact = { state: 'running' | 'stopped' | 'starting' | 'stopping' | 'unknown'; ip: string | null };
type AuthenticatedUser = Pick<SessionUserProfile, 'id' | 'role' | 'rbacMode' | 'isPlatformManager'>;

@Injectable()
export class RangeInstanceNodeActionsService {
  private readonly logger = new Logger(RangeInstanceNodeActionsService.name);
  private readonly adminTx: AdminTransactionsService;

  constructor(
    private readonly prisma: PrismaService,
    private readonly systemConfigService: SystemConfigService,
    private readonly packedImages: PackedImagesService,
    @Optional() private readonly dnsVerification?: RangeDnsVerificationService,
    @Optional() adminTx?: AdminTransactionsService,
  ) {
    this.adminTx = adminTx ?? new AdminTransactionsService(prisma);
  }

  async run(
    rangeInstanceId: string,
    nodeId: string,
    action: string,
    payload: Record<string, string>,
    currentUser?: AuthenticatedUser,
    boundAccountContext?: SystemCloudAccountContext,
    packMode?: 'dry-run',
  ) {
    const instance = (await this.prisma.rangeInstance.findUnique({ where: { id: rangeInstanceId } })) as unknown as RangeInstanceRecord | null;
    if (!instance) throw new NotFoundException('Range instance not found');
    if (currentUser && !canAccessAllInstanceOwners(currentUser) && (instance.ownerUserId !== currentUser.id || isTeachingRange(instance))) {
      throw new ForbiddenException('Range instance access denied');
    }
    if (action === 'open-vnc') assertPrivateInstanceUse(instance, '从通用入口打开控制台');
    if (action === 'reboot' && instance.instanceMode === 'single') assertPrivateInstanceUse(instance, '从通用入口重启');
    if (action === 'pack-image') assertPrivateInstanceUse(instance, '打包镜像');
    if (!['alibaba_cloud', 'openstack'].includes(instance.cloudProvider)) throw new ConflictException('该云厂商的节点控制与镜像打包尚未开放。');
    if (packMode) throw new ConflictException('当前云厂商不支持参数核验。');
    if (!NODE_ACTION_NAMES.has(action)) throw new NotFoundException('Unsupported node action');
    const nodeAction = action as NodeActionName;
    assertPowerAllowsMutation(instance);

    if (instance.instanceMode === 'range') {
      if (instance.status !== 'running') throw new ConflictException('Only running ranges can control nodes');
      const activeOperation = (await this.prisma.provisionJob.findMany({ where: { rangeInstanceId: instance.id }, orderBy: { createdAt: 'desc' } }))
        .some((job) => ['pending', 'running'].includes(job.status));
      if (activeOperation) throw new ConflictException('Range instance has an active operation');
    }
    if (instance.instanceMode === 'single' && instance.singleInstanceConfig?.executionBackend === 'opentofu' && nodeAction !== 'open-vnc') {
      const job = instance.lastJobId ? await this.prisma.provisionJob.findUnique({ where: { id: instance.lastJobId } }) : null;
      if (job && ['create', 'retry'].includes(job.jobType) && ['pending', 'running'].includes(job.status)) {
        throw new ConflictException('实例仍在完成创建，请等待创建任务结束后操作。');
      }
    }
    if (instance.resourceSummary?.mode === 'dry-run') {
      throw new ConflictException('此实例以 dry-run 模式创建，未下发阿里云 ECS 或网络资源；请切换到 opentofu 后重新创建实例再执行节点操作。');
    }

    const hostInstanceId = this.resolveHostInstanceId(instance, nodeId);
    const hostNode = this.resolveHostTopologyNode(instance, nodeId);
    const source = instance.instanceMode === 'single' ? instance.singleInstanceConfig : instance.resourceSummary?.executionContext;
    if (instance.cloudProvider === 'openstack' && (!source?.cloudAccountContextId || !source.cloudAccountUid || !source.regionId)) {
      throw new ConflictException('OpenStack 节点操作需要已冻结并核验的原云账号。');
    }
    const accountContext = boundAccountContext ?? (source?.cloudAccountContextId
      ? await this.systemConfigService.getAccountContextById(source.cloudAccountContextId)
      : await this.systemConfigService.getAccountContext());
    if (accountContext.provider !== instance.cloudProvider) throw new ConflictException('云账号厂商与当前节点执行器不符。');
    if (source?.cloudAccountContextId && (source.cloudAccountContextId !== accountContext.cloudAccountContextId
      || source.cloudAccountUid !== accountContext.accountUid || source.regionId !== accountContext.defaultRegion || !accountContext.accountUidResolved)) {
      throw new ConflictException('实例云账号与创建时绑定不符。');
    }

    if (nodeAction === 'verify-dns' || nodeAction === 'apply-dns') {
      if (accountContext.provider === 'openstack') {
        throw new ConflictException({ code: OPENSTACK_DNS_UNSUPPORTED_CODE, message: OPENSTACK_DNS_UNSUPPORTED_MESSAGE });
      }
      if (!currentUser || !this.dnsVerification || Object.keys(payload).length) {
        throw new ConflictException('DNS 核验需要认证用户且不接受自定义命令。');
      }
      return this.dnsVerification.verify(rangeInstanceId, nodeId, currentUser, undefined, nodeAction === 'apply-dns');
    }
    if (accountContext.provider === 'openstack' && nodeAction !== 'pack-image') {
      return this.runOpenStackNodeAction(instance, nodeId, hostInstanceId, nodeAction, accountContext);
    }
    if (nodeAction === 'start' || nodeAction === 'stop' || nodeAction === 'reboot') {
      return this.submitAliyunNodePower(hostInstanceId, nodeAction, accountContext);
    }
    if (nodeAction === 'open-vnc') return this.openAliyunVnc(instance, nodeId, hostInstanceId, accountContext);

    return this.packNodeImage({ instance, rangeInstanceId, nodeId, hostInstanceId, hostNode, payload, currentUser, accountContext });
  }

  private async packNodeImage(params: {
    instance: RangeInstanceRecord; rangeInstanceId: string; nodeId: string; hostInstanceId: string;
    hostNode: Record<string, unknown> | null; payload: Record<string, string>;
    currentUser?: AuthenticatedUser; accountContext: SystemCloudAccountContext;
  }) {
    const { instance, rangeInstanceId, nodeId, hostInstanceId, hostNode, payload, currentUser, accountContext } = params;
    const displayName = payload.displayName?.trim() || `${nodeId}-snapshot`;
    const defaultHostName = payload.defaultHostName?.trim() || (instance.instanceMode === 'single'
      ? instance.singleInstanceConfig?.hostName?.trim() || null : readHostName(hostNode, nodeId));
    const defaultPassword = payload.defaultPassword?.trim() || instance.runtimeCredentials?.[nodeId]?.password?.trim() || null;
    const description = payload.description?.trim() || null;
    const ownerUserId = instance.ownerUserId ?? instance.createdBy;
    if (!ownerUserId || !accountContext.accountUid || !accountContext.cloudAccountContextId) {
      throw new ConflictException('打包需要明确 owner 和已验证云账号。');
    }
    const accountCredentials = {
      id: accountContext.cloudAccountContextId, provider: accountContext.provider, accountUid: accountContext.accountUid,
      regionId: accountContext.defaultRegion, zoneId: accountContext.defaultZoneId,
      accessKeyId: accountContext.accessKeyId, accessKeySecret: accountContext.accessKeySecret,
      imageImportBucket: accountContext.imageImportBucket, providerConfig: accountContext.providerConfig ?? null, status: 'ready' as const,
    };
    const artifact = await this.packedImages.begin(
      {
        cloudAccountContextId: accountContext.cloudAccountContextId,
        cloudAccountUid: accountContext.accountUid,
        regionId: accountContext.defaultRegion,
        ownerUserId,
        sourceRangeInstanceId: rangeInstanceId,
        sourceHostKey: nodeId,
        sourceInstanceId: hostInstanceId,
      },
      accountCredentials,
      { displayName, defaultHostName, defaultPassword: defaultPassword ? encryptPlatformImageDefaultPassword(defaultPassword) : null, description },
      currentUser,
    );
    if (accountContext.provider === 'openstack' && artifact.imageId) {
      await this.packedImages.endSubmission(artifact.id, artifact.submissionToken).catch(() => undefined);
      const platformImageAsset = artifact.platformImageAssetId
        ? await getPlatformImageAssetByIdQuery(this.prisma, artifact.platformImageAssetId).catch(() => null)
        : null;
      this.logger.log(JSON.stringify({ event: 'packed_image_submitted', packedImageArtifactId: artifact.id, rangeInstanceId, nodeId, imageId: artifact.imageId }));
      return {
        status: 'accepted',
        packedImageArtifactId: artifact.id,
        action: 'pack-image',
        imageId: artifact.imageId,
        defaultHostName,
        defaultPassword,
        description,
        imageReady: false,
        platformImageAsset,
      };
    }

    let packPhase: PackedImagePhase = 'create_image';
    try {
      if (accountContext.provider === 'alibaba_cloud') await this.packedImages.updateClaimed(artifact.id, artifact.submissionToken, { status: 'creating' });
      const createImageResponse = accountContext.provider === 'openstack'
        ? await this.submitOpenStackPackImage(artifact, accountCredentials, {
            instance, hostInstanceId, rangeInstanceId, nodeId, ownerUserId,
            singleInstanceBatchId: instance.singleInstanceBatchId ?? null, displayName, description, accountContext,
          })
        : await this.performAliyunRpcRequest<{ ImageId?: string }>({
            accessKeyId: accountContext.accessKeyId, accessKeySecret: accountContext.accessKeySecret,
            regionId: accountContext.defaultRegion, action: 'CreateImage',
            parameters: {
              InstanceId: hostInstanceId,
              // Platform display names may contain brackets/spaces; the cloud identity is stable and legal.
              ImageName: `range-pack-${artifact.id}`, ClientToken: artifact.id,
              ...(description ? { Description: description } : {}),
              ...buildAliyunTagParameters(buildBillingTags({
                billingScope: ownerUserId ? 'user' : 'platform', ownerUserId, rangeInstanceId,
                singleInstanceBatchId: instance.singleInstanceBatchId, platformResourceType: 'image',
                platformPackedImageArtifactId: artifact.id, platformHostKey: nodeId, billingStartAt: artifact.createdAt,
              })),
            },
          });

      packPhase = 'create_response';
      const imageId = createImageResponse.ImageId?.trim();
      if (!imageId) throw new Error('Aliyun CreateImage response is missing ImageId');

      packPhase = 'persist_image';
      await this.packedImages.updateClaimed(artifact.id, artifact.submissionToken, { imageId, status: 'creating' });
      packPhase = 'persist_asset';
      const { platformImageAsset, snapshot } = await this.adminTx.withPackedImageArtifactClaim(artifact.id, artifact.submissionToken, async (claimed, claimedTx) => {
        await claimedTx.upsertImageSnapshots({
          provider: accountContext.provider, accountUid: accountContext.accountUid, regionId: accountContext.defaultRegion, scope: 'custom',
          snapshots: [{ imageId, sourceImageName: displayName, status: 'Creating', isAvailable: false, lastSyncedAt: new Date() }],
        });
        const [snapshot] = (await claimed.cloudImageSnapshot.findMany({
          where: { provider: accountContext.provider, accountUid: accountContext.accountUid, regionId: accountContext.defaultRegion, scope: 'custom', imageId },
          orderBy: { createdAt: 'desc' },
        })) as unknown as CloudImageSnapshotRecord[];
        if (!snapshot) throw new Error('Image snapshot was not persisted after CreateImage');

        const loadedArtifact = (await claimed.packedImageArtifact.findUnique({ where: { id: artifact.id } })) as unknown as PackedImageArtifactRecord;
        const { platformImageAsset } = await this.packedImages.persistAsset(loadedArtifact, snapshot.id, claimed, false);
        await claimed.packedImageArtifact.update({ where: { id: artifact.id }, data: { imageId, sourceSnapshotId: snapshot.id, platformImageAssetId: platformImageAsset.id, status: 'creating' } });
        const refreshedArtifact = (await claimed.packedImageArtifact.findUnique({ where: { id: artifact.id } })) as unknown as PackedImageArtifactRecord;
        await this.packedImages.upsertLedger(refreshedArtifact, imageId, 'image', undefined, claimed);
        return { platformImageAsset, snapshot };
      });

      this.logger.log(JSON.stringify({ event: 'packed_image_submitted', packedImageArtifactId: artifact.id, rangeInstanceId, nodeId, imageId }));
      return {
        status: 'accepted',
        packedImageArtifactId: artifact.id,
        action: 'pack-image',
        imageId,
        defaultHostName,
        defaultPassword,
        description,
        imageReady: snapshot.isAvailable,
        platformImageAsset,
      };
    } catch (error) {
      const diagnostic = packedImageDiagnostic(error, packPhase, [accountContext.accessKeyId, accountContext.accessKeySecret]);
      const rejected = packPhase === 'create_image' && error instanceof AliyunImageRpcError && error.action === 'CreateImage'
        && error.cloudStatus >= 400 && error.cloudStatus < 500 && Boolean(error.requestId) && isAliyunImageSubmissionRejection(error.cloudCode);
      await this.packedImages.updateClaimed(artifact.id, artifact.submissionToken, {
        errorMessage: encodePackedImageDiagnostic(diagnostic), ...(rejected ? { status: 'failed', completedAt: new Date() } : {}),
      });
      this.logger.warn(
        JSON.stringify({
          event: rejected ? 'packed_image_rejected' : 'packed_image_unconfirmed',
          packedImageArtifactId: artifact.id,
          rangeInstanceId,
          nodeId,
          ...diagnostic,
        }),
      );
      if (rejected) throw new BadGatewayException({ message: `阿里云明确拒绝镜像打包（${diagnostic.cloudErrorCode}）；未创建新镜像，请修正原因后重试。`, packedImageArtifactId: artifact.id, submissionRejected: true, ...diagnostic });
      throw new BadGatewayException({ message: '打包结果未完整确认，请按来源记录核验；不要重复提交或删除恢复材料。', packedImageArtifactId: artifact.id, ...diagnostic });
    } finally {
      await this.packedImages.endSubmission(artifact.id, artifact.submissionToken);
    }
  }

  private async openAliyunVnc(instance: RangeInstanceRecord, nodeId: string, hostId: string, account: SystemCloudAccountContext) {
    const response = await this.performAliyunRpcRequest<{ VncUrl?: string }>({
      accessKeyId: account.accessKeyId, accessKeySecret: account.accessKeySecret, regionId: account.defaultRegion,
      action: 'DescribeInstanceVncUrl', parameters: { InstanceId: hostId },
    });
    const vncUrl = response.VncUrl?.trim() || null;
    const webTerminalUrl = vncUrl ? await this.buildAliyunVncConsoleUrl(instance, nodeId, hostId, vncUrl) : null;
    return { status: 'accepted', action: 'open-vnc', vncUrl, webTerminalUrl };
  }

  private async submitAliyunNodePower(instanceId: string, action: TeachingNodePowerAction, account: SystemCloudAccountContext) {
    if (action === 'reboot') return this.rebootAliyunNode(account, instanceId);
    const response = await this.performAliyunRpcRequest<{ RequestId?: string }>({
      accessKeyId: account.accessKeyId, accessKeySecret: account.accessKeySecret, regionId: account.defaultRegion,
      action: action === 'start' ? 'StartInstance' : 'StopInstance',
      parameters: { InstanceId: instanceId, ...(action === 'stop' ? { ForceStop: 'true' } : {}) },
    });
    return { status: 'accepted', action, response };
  }

  async readTeachingRangeNodes(instance: RangeInstanceRecord, keys: string[], allowPrivate = false) {
    const facts = new Map<string, TeachingNodeFact>();
    const source = instance.resourceSummary?.executionContext;
    const workspaceId = instance.cloudWorkspaceId;
    if (!keys.length || !workspaceId || !source || (!allowPrivate && !instance.teachingAttemptId) || instance.instanceMode !== 'range'
      || instance.status !== 'running' || instance.resourceSummary?.mode !== 'opentofu') return { facts };
    const account = await this.systemConfigService.getExecutionAccountContext({ cloudAccountContextId: source.cloudAccountContextId });
    if (!account.accountUidResolved || account.provider !== instance.cloudProvider || source.cloudAccountUid !== account.accountUid
      || source.regionId !== account.defaultRegion || source.cloudAccountContextId !== account.cloudAccountContextId) return { facts };
    const jobs = (await this.prisma.provisionJob.findMany({ where: { rangeInstanceId: instance.id }, orderBy: { createdAt: 'desc' } })) as unknown as ProvisionJobRecord[];
    const inventories = await readPatrolInventories(
      {
        listProvisionJobStepLogs: (jobId) =>
          this.prisma.provisionJobStepLog.findMany({
            where: { jobId },
            orderBy: { createdAt: 'asc' },
          }) as unknown as Promise<ProvisionJobStepLogRecord[]>,
      },
      [instance],
      jobs,
      { provider: account.provider, accountUid: source.cloudAccountUid, cloudWorkspaceId: workspaceId },
    );
    const inventory = inventories.find((i) => i.context.cloudAccountContextId === source.cloudAccountContextId
      && i.context.regionId === source.regionId && i.context.zoneId === source.zoneId);
    const hosts = keys.flatMap((key) => {
      const id = instance.resourceSummary?.hostIds?.[key];
      const origin = id && inventory?.birthSources.get(`ecs:${id}`);
      return id && origin ? [{ key, id, origin }] : [];
    });
    if (!hosts.length || new Set(hosts.map((h) => h.id)).size !== hosts.length) return { facts };
    const observation = (status: string | null | undefined, candidates: unknown[]): TeachingNodeFact => {
      const state = status === 'Running' ? 'running' : status === 'Stopped' ? 'stopped'
        : status === 'Starting' ? 'starting' : status === 'Stopping' ? 'stopping' : 'unknown';
      const ip = candidates.find((v): v is string => typeof v === 'string' && Boolean(isIP(v)));
      return { state, ip: state === 'running' ? ip ?? null : null };
    };
    for (let offset = 0; offset < hosts.length; offset += 50) {
      const batch = hosts.slice(offset, offset + 50);
      if (account.provider === 'openstack') {
        const client = createOpenStackClient(account);
        for (const host of batch) {
          const server = await client.getServer(host.id, account.defaultRegion);
          if (!server) continue;
          try {
            assertOpenStackOwnedServer(instance, account, server, host.key);
          } catch {
            continue;
          }
          if (server.metadata.PlatformCreateJobId && server.metadata.PlatformCreateJobId !== host.origin) continue;
          const mapped = mapOpenStackServerPowerState(server);
          const { floatingIps, fixedIps } = extractOpenStackServerIps(server);
          facts.set(host.key, observation(mapped.status, [...floatingIps, ...fixedIps]));
        }
      } else if (account.provider === 'alibaba_cloud') {
        const description = await this.performAliyunRpcRequest({
          accessKeyId: account.accessKeyId, accessKeySecret: account.accessKeySecret, regionId: account.defaultRegion,
          action: 'DescribeInstances', parameters: { InstanceIds: JSON.stringify(batch.map((h) => h.id)), PageSize: '50' },
        });
        type AliyunNodeDetail = {
          InstanceId?: string;
          RegionId?: string;
          Status?: string;
          EipAddress?: { IpAddress?: string };
          PublicIpAddress?: { IpAddress?: string[] };
          VpcAttributes?: { PrivateIpAddress?: { IpAddress?: string[] } };
        };
        const details = cloudItems<AliyunNodeDetail>(description, 'Instances', 'Instance');
        for (const host of batch) {
          const matches = details.filter((d) => d.InstanceId === host.id);
          const detail = matches[0];
          if (matches.length !== 1 || detail.RegionId !== account.defaultRegion) continue;
          let tags: Record<string, string>;
          try {
            tags = readAliyunPowerTags(detail);
          } catch {
            continue;
          }
          if (tags.CreatedBy !== 'cyber-range-platform' || tags.RangeInstanceId !== instance.id || tags.PlatformUserId !== instance.ownerUserId
            || tags.CloudAccountContextId !== source.cloudAccountContextId || tags.CloudAccountUid !== source.cloudAccountUid
            || tags.PlatformHostKey !== host.key || tags.PlatformCreateJobId !== host.origin) continue;
          const publicIps = detail.PublicIpAddress?.IpAddress;
          const privateIps = detail.VpcAttributes?.PrivateIpAddress?.IpAddress;
          const candidateIps = [
            detail.EipAddress?.IpAddress,
            ...(Array.isArray(publicIps) ? publicIps : []),
            ...(Array.isArray(privateIps) ? privateIps : []),
          ];
          facts.set(host.key, observation(detail.Status, candidateIps));
        }
      }
    }
    return { facts, account };
  }

  async prepareTeachingRangeNodePower(instance: RangeInstanceRecord, key: string, action: TeachingNodePowerAction, allowPrivate = false) {
    const { facts, account } = await this.readTeachingRangeNodes(instance, [key], allowPrivate);
    if (!account || facts.get(key)?.state !== (action === 'start' ? 'stopped' : 'running')) {
      throw new ConflictException('原云账号下的节点当前不允许此操作。');
    }
    const hostId = this.resolveHostInstanceId(instance, key);
    return async () => {
      const result = await (account.provider === 'openstack'
        ? this.submitOpenStackNodeAction(hostId, action, account)
        : this.submitAliyunNodePower(hostId, action, account));
      const receipt = 'response' in result ? result.response?.RequestId : null;
      if (typeof receipt !== 'string' || !receipt.trim()) throw new BadGatewayException('节点请求缺少云端受理回执。');
    };
  }

  private async runOpenStackNodeAction(
    instance: RangeInstanceRecord, nodeId: string, serverId: string,
    action: Exclude<NodeActionName, 'verify-dns' | 'apply-dns' | 'pack-image'>, account: SystemCloudAccountContext,
  ) {
    let server;
    try {
      const { client } = await verifyOpenStackAccountIdentity(account, account.defaultRegion, 'CLOUD_ACCOUNT_IDENTITY_MISMATCH');
      server = await client.getServer(serverId, account.defaultRegion);
    } catch (error) {
      if (error instanceof ConflictException) throw error;
      if ((error instanceof OpenStackRequestError && error.code === 'PROJECT_SCOPE_MISMATCH')
        || (error instanceof Error && error.message === 'CLOUD_ACCOUNT_IDENTITY_MISMATCH')) {
        throw new ConflictException('OpenStack 云账号项目身份与冻结记录不符。');
      }
      if (error instanceof OpenStackRequestError) throw new BadGatewayException(`OpenStack 节点状态查询失败（${error.code}）。`);
      throw error;
    }
    if (!server) throw new NotFoundException('OpenStack compute node was not found');
    assertOpenStackOwnedServer(instance, account, server, nodeId);
    const rawStatus = server.status.toUpperCase();
    if (action === 'start' && !['SHUTOFF', 'SHELVED', 'SHELVED_OFFLOADED'].includes(rawStatus)) {
      throw new ConflictException('OpenStack 节点当前状态不允许开机。');
    }
    if (['stop', 'reboot', 'open-vnc'].includes(action) && rawStatus !== 'ACTIVE') {
      throw new ConflictException('OpenStack 节点当前状态不允许此操作。');
    }
    return this.submitOpenStackNodeAction(serverId, action, account, rawStatus);
  }

  private async submitOpenStackNodeAction(
    serverId: string,
    action: Exclude<NodeActionName, 'verify-dns' | 'apply-dns' | 'pack-image'>,
    account: SystemCloudAccountContext,
    knownRawStatus?: string,
  ) {
    const client = createOpenStackClient(account);
    try {
      if (action === 'open-vnc') {
        const url = (await client.createNoVncConsole(serverId, account.defaultRegion)).url?.trim();
        if (!url) throw new BadGatewayException('OpenStack noVNC 响应缺少访问地址。');
        return { status: 'accepted', action, vncUrl: url, webTerminalUrl: url };
      }
      if (action === 'start') {
        const status = knownRawStatus ?? (await client.getServer(serverId, account.defaultRegion))?.status?.toUpperCase();
        await client.serverAction(serverId, status === 'SHELVED' || status === 'SHELVED_OFFLOADED' ? 'unshelve' : 'os-start', {}, account.defaultRegion);
      } else if (action === 'stop') {
        await client.serverAction(serverId, 'os-stop', {}, account.defaultRegion);
      } else {
        await client.serverAction(serverId, 'reboot', { rebootType: 'SOFT' }, account.defaultRegion);
      }
      return { status: 'accepted', action, response: { RequestId: `openstack-${action}-${randomUUID()}` } };
    } catch (error) {
      if (error instanceof BadGatewayException || error instanceof ConflictException || error instanceof NotFoundException) throw error;
      if (error instanceof OpenStackRequestError) {
        if (error.status === 404) throw new NotFoundException(`OpenStack 节点不存在（${error.code}）。`);
        if (error.status === 409) throw new ConflictException(`OpenStack 节点状态冲突，无法执行 ${action}（${error.code}）。`);
        throw new BadGatewayException(`OpenStack 节点操作 ${action} 失败（${error.code}）。`);
      }
      throw error;
    }
  }

  private async submitOpenStackPackImage(
    artifact: { id: string; createdAt: Date; submissionToken: string },
    accountCredentials: Record<string, unknown>,
    input: {
      instance: RangeInstanceRecord; hostInstanceId: string; rangeInstanceId: string; nodeId: string;
      ownerUserId: string; singleInstanceBatchId: string | null; displayName: string; description: string | null;
      accountContext: SystemCloudAccountContext;
    },
  ): Promise<{ ImageId?: string }> {
    const delegate = (this.packedImages as unknown as {
      submitOpenStackImage?: (artifact: unknown, credentials: unknown, options: { name: string; description: string | null }) => Promise<{ ImageId?: string }>;
    }).submitOpenStackImage;
    if (typeof delegate === 'function') {
      return delegate.call(this.packedImages, artifact, accountCredentials, { name: input.displayName, description: input.description });
    }
    const { client } = await verifyOpenStackAccountIdentity(input.accountContext, input.accountContext.defaultRegion, 'CLOUD_ACCOUNT_IDENTITY_MISMATCH');
    const server = await client.getServer(input.hostInstanceId, input.accountContext.defaultRegion);
    if (!server) throw new NotFoundException('OpenStack compute node was not found');
    assertOpenStackOwnedServer(input.instance, input.accountContext, server, input.nodeId);
    await this.packedImages.updateClaimed(artifact.id, artifact.submissionToken, { status: 'creating' });
    const created = await client.createServerImage(
      input.hostInstanceId,
      {
        name: `range-pack-${artifact.id}`,
        metadata: buildBillingTags({
          billingScope: input.ownerUserId ? 'user' : 'platform', ownerUserId: input.ownerUserId,
          rangeInstanceId: input.rangeInstanceId, singleInstanceBatchId: input.singleInstanceBatchId,
          platformResourceType: 'image', platformPackedImageArtifactId: artifact.id,
          platformHostKey: input.nodeId, billingStartAt: artifact.createdAt,
        }),
      },
      input.accountContext.defaultRegion,
    );
    return { ImageId: created.imageId };
  }

  private async verifiedRunningSingle(instance: RangeInstanceRecord) {
    assertPowerAllowsMutation(instance);
    const config = instance.singleInstanceConfig;
    if (!config?.cloudAccountContextId || !config.cloudAccountUid || !config.regionId || !config.hostKey
      || !instance.resourceSummary || instance.resourceSummary.mode === 'dry-run') {
      throw new ConflictException('实例缺少已核验的原云账号或单机资源。');
    }
    const hostId = this.resolveHostInstanceId(instance, config.hostKey);
    const proven = await readProvenSingleInstanceIds(this.prisma, instance, { independentOnly: true });
    if (!proven.has(hostId)) throw new ConflictException('原开通回执或资源账本无法确认这台主机。');
    const account = await this.systemConfigService.getAccountContextById(config.cloudAccountContextId);
    if (account.provider !== instance.cloudProvider || !account.accountUidResolved || account.cloudAccountContextId !== config.cloudAccountContextId
      || account.accountUid !== config.cloudAccountUid || account.defaultRegion !== config.regionId
      || !account.accessKeyId.trim() || !account.accessKeySecret.trim()) {
      throw new ConflictException('实例云账号与创建时绑定不符。');
    }
    const sourceJobId = config.opentofuCreateJobId ?? config.nativeCreateJobId;
    if (account.provider === 'openstack') {
      const server = await createOpenStackClient(account).getServer(hostId, account.defaultRegion);
      if (!server || server.status.toUpperCase() !== 'ACTIVE') throw new ConflictException('原云账号下未核验到运行中的 OpenStack 单机。');
      assertOpenStackOwnedServer(instance, account, server, config.hostKey);
      if (server.metadata.PlatformCreateJobId && sourceJobId && server.metadata.PlatformCreateJobId !== sourceJobId) {
        throw new ConflictException('OpenStack 云主机归属与原开通记录不符。');
      }
    } else if (account.provider === 'alibaba_cloud') {
      const description = await this.performAliyunRpcRequest({
        accessKeyId: account.accessKeyId, accessKeySecret: account.accessKeySecret, regionId: account.defaultRegion,
        action: 'DescribeInstances', parameters: { InstanceIds: JSON.stringify([hostId]) },
      });
      const hosts = cloudItems<{ InstanceId?: string; RegionId?: string; Status?: string }>(description, 'Instances', 'Instance');
      if (hosts.length !== 1 || hosts[0].InstanceId !== hostId || hosts[0].RegionId !== account.defaultRegion || hosts[0].Status !== 'Running') {
        throw new ConflictException('原云账号下未核验到运行中的单机。');
      }
      const tags = readAliyunPowerTags(hosts[0]);
      if (tags.CreatedBy !== 'cyber-range-platform' || tags.RangeInstanceId !== instance.id
        || tags.PlatformUserId !== instance.ownerUserId || tags.PlatformCreateJobId !== sourceJobId) {
        throw new ConflictException('云端主机归属与原开通记录不符。');
      }
    } else {
      throw new ConflictException('实例云厂商不支持此操作。');
    }
    return { account, hostId };
  }

  async openVerifiedClassVnc(target: { instanceId: string; workspaceId: string; ownerUserId: string; version: string; mode: 'single' | 'range'; nodeId: string; hostId: string }) {
    const instance = (await this.prisma.rangeInstance.findUnique({ where: { id: target.instanceId } })) as unknown as RangeInstanceRecord | null;
    if (!instance?.teachingAttemptId || !instance.teachingPaperItemId || instance.cloudWorkspaceId !== target.workspaceId || instance.ownerUserId !== target.ownerUserId
      || instance.instanceMode !== target.mode || instance.status !== 'running' || instance.updatedAt.toISOString() !== target.version
      || this.resolveHostInstanceId(instance, target.nodeId) !== target.hostId) {
      throw new ConflictException('靶机状态已变化，请核对当前实例。');
    }
    assertPowerAllowsMutation(instance);
    const jobs = await this.prisma.provisionJob.findMany({ where: { rangeInstanceId: instance.id }, orderBy: { createdAt: 'desc' } });
    if (jobs.some((job) => job.status === 'pending' || job.status === 'running')) throw new ConflictException('靶机仍在执行作业，请等待作业结束。');
    let account: SystemCloudAccountContext;
    if (instance.instanceMode === 'single') {
      if (instance.singleInstanceConfig?.hostKey !== target.nodeId) throw new ConflictException('单机来源已变化。');
      account = (await this.verifiedRunningSingle(instance)).account;
    } else {
      const cloud = await this.readTeachingRangeNodes(instance, [target.nodeId]);
      if (!cloud.account || cloud.facts.get(target.nodeId)?.state !== 'running') throw new ConflictException('原云账号下未核验到运行中的节点。');
      account = cloud.account;
    }
    const result = account.provider === 'openstack'
      ? await this.submitOpenStackNodeAction(target.hostId, 'open-vnc', account)
      : await this.openAliyunVnc(instance, target.nodeId, target.hostId, account);
    if (!result.webTerminalUrl) throw new BadGatewayException('云端暂未返回 VNC 控制台地址。');
    return result.webTerminalUrl;
  }

  async prepareVerifiedSingleInstanceReboot(input: { instanceId: string; workspaceId: string; ownerUserId: string; version: string }) {
    const instance = (await this.prisma.rangeInstance.findUnique({ where: { id: input.instanceId } })) as unknown as RangeInstanceRecord | null;
    if (!instance || instance.cloudWorkspaceId !== input.workspaceId || instance.ownerUserId !== input.ownerUserId
      || instance.instanceMode !== 'single' || instance.status !== 'running' || instance.updatedAt.toISOString() !== input.version) {
      throw new ConflictException('实例状态已变化，请核对当前状态。');
    }
    const { account, hostId } = await this.verifiedRunningSingle(instance);
    return async () => {
      const { response } = account.provider === 'openstack'
        ? await this.submitOpenStackNodeAction(hostId, 'reboot', account)
        : await this.rebootAliyunNode(account, hostId);
      if (typeof response?.RequestId !== 'string' || !response.RequestId.trim()) throw new BadGatewayException('重启请求缺少云端受理回执。');
    };
  }

  private async rebootAliyunNode(account: SystemCloudAccountContext, instanceId: string) {
    const response = await this.performAliyunRpcRequest<{ RequestId?: string }>({
      accessKeyId: account.accessKeyId, accessKeySecret: account.accessKeySecret, regionId: account.defaultRegion,
      action: 'RebootInstance', parameters: { InstanceId: instanceId, ForceStop: 'true' },
    });
    return { status: 'accepted', action: 'reboot', response };
  }

  async runSingleInstanceAction(
    rangeInstanceId: string,
    action: 'reboot' | 'open-vnc' | 'pack-image',
    payload: Record<string, string>,
    currentUser?: AuthenticatedUser,
  ) {
    const instance = (await this.prisma.rangeInstance.findUnique({ where: { id: rangeInstanceId } })) as unknown as RangeInstanceRecord | null;
    if (!instance || instance.instanceMode !== 'single') throw new NotFoundException('Single instance not found');
    if (currentUser && !canAccessAllInstanceOwners(currentUser) && instance.ownerUserId !== currentUser.id) {
      throw new ForbiddenException('Single instance access denied');
    }
    if (action === 'reboot') assertPrivateInstanceUse(instance, '从通用入口重启');
    if (action === 'pack-image') assertPrivateInstanceUse(instance, '打包镜像');

    const hostKey = instance.singleInstanceConfig?.hostKey ?? Object.keys(instance.resourceSummary?.hostIds ?? {})[0];
    if (!hostKey) throw new NotFoundException('Range instance host node not found');
    if (instance.status !== 'running') throw new ConflictException('Single instance action requires running status');

    const config = instance.singleInstanceConfig;
    if (instance.cloudProvider === 'openstack' && (!config?.cloudAccountContextId || !config.cloudAccountUid || !config.regionId)) {
      throw new ConflictException('OpenStack 节点操作需要已冻结并核验的原云账号。');
    }
    const account = config?.cloudAccountContextId
      ? await this.systemConfigService.getAccountContextById(config.cloudAccountContextId)
      : await this.systemConfigService.getAccountContext();
    if ((config?.cloudAccountUid && config.cloudAccountUid !== account.accountUid) || (config?.regionId && config.regionId !== account.defaultRegion)) {
      throw new ConflictException('Instance cloud context does not match its launch identity');
    }
    return this.run(rangeInstanceId, hostKey, action, payload, currentUser, account);
  }

  private resolveHostInstanceId(instance: RangeInstanceRecord, nodeId: string) {
    const hostInstanceId = instance.resourceSummary?.hostIds?.[nodeId];
    if (!hostInstanceId) throw new NotFoundException('Range instance host node not found');
    return hostInstanceId;
  }

  private resolveHostTopologyNode(instance: RangeInstanceRecord, nodeId: string) {
    const graph = (instance.draftTopologyGraph as Record<string, unknown> | null) ?? (instance.runtimeTopologyGraph as Record<string, unknown> | null);
    const nodes = Array.isArray(graph?.nodes) ? graph.nodes : [];
    const found = nodes.find((node) => node && typeof node === 'object' && (node as { id?: unknown }).id === nodeId);
    return (found as Record<string, unknown> | undefined) ?? null;
  }

  private async buildAliyunVncConsoleUrl(instance: RangeInstanceRecord, nodeId: string, hostInstanceId: string, rawVncUrl: string) {
    const encodedVncUrl = normalizeAliyunVncUrl(rawVncUrl);
    const isWindows = await this.resolveInstanceWindowsFlag(instance, nodeId);
    return `${ALICLOUD_VNC_CONSOLE_URL}?vncUrl=${encodedVncUrl}&instanceId=${encodeURIComponent(hostInstanceId)}&isWindows=${isWindows ? 'true' : 'false'}`;
  }

  private async resolveInstanceWindowsFlag(instance: RangeInstanceRecord, nodeId: string) {
    const nodes = Array.isArray(instance.runtimeTopologyGraph?.nodes) ? instance.runtimeTopologyGraph.nodes : [];
    const runtimeNode = nodes.find((n) => n && typeof n === 'object' && (n as { id?: string }).id === nodeId) as Record<string, unknown> | undefined;
    const platformImageAssetId = instance.singleInstanceConfig?.platformImageAssetId
      ?? (typeof runtimeNode?.platformImageAssetId === 'string' ? runtimeNode.platformImageAssetId : undefined);
    if (platformImageAssetId) {
      const asset = await getPlatformImageAssetByIdQuery(this.prisma, platformImageAssetId);
      const snapshot = asset?.sourceSnapshotId ? await this.prisma.cloudImageSnapshot.findUnique({ where: { id: asset.sourceSnapshotId } }) : null;
      const snapshotOsHint = `${snapshot?.osType ?? ''} ${snapshot?.platform ?? ''}`.trim();
      if (snapshotOsHint) return snapshotOsHint.toLowerCase().includes('windows');
    }
    const username = instance.runtimeCredentials?.[nodeId]?.username?.trim().toLowerCase();
    if (username) return username === 'administrator' || username.endsWith('\\administrator');
    const hostNode = this.resolveHostTopologyNode(instance, nodeId);
    return String(hostNode?.imageName ?? hostNode?.imageId ?? hostNode?.image ?? '').toLowerCase().includes('windows');
  }

  private performAliyunRpcRequest<ResponsePayload>(input: {
    accessKeyId: string; accessKeySecret: string; regionId: string; action: string; parameters?: Record<string, string>;
  }): Promise<ResponsePayload> {
    return imageRpc<ResponsePayload>({ accessKeyId: input.accessKeyId, accessKeySecret: input.accessKeySecret, regionId: input.regionId }, input.action, input.parameters);
  }
}

function readHostName(hostNode: Record<string, unknown> | null, fallback: string) {
  if (typeof hostNode?.hostName === 'string' && hostNode.hostName.trim()) return hostNode.hostName.trim();
  if (typeof hostNode?.label === 'string' && hostNode.label.trim()) return hostNode.label.trim();
  return fallback;
}

function normalizeAliyunVncUrl(value: string) {
  const trimmed = value.trim();
  if (!trimmed) return '';
  let decoded = trimmed;
  if (trimmed.includes('%')) {
    try {
      decoded = decodeURIComponent(trimmed);
    } catch {
      decoded = trimmed;
    }
  }
  return encodeURIComponent(decoded);
}
