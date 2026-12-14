import { RangeDnsVerificationService } from './range-dns-verification.service';
import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import {
  BadGatewayException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';

import { ADMIN_REPOSITORY, AdminRepository, RangeInstanceRecord } from './admin.repository';
import { buildAliyunTagParameters, buildBillingTags } from './billing-tagging';
import type { SessionUserProfile } from './admin-user-auth';
import { PackedImagesService } from './packed-images.service';
import { cloudItems, imageRpc, AliyunImageRpcError, isAliyunImageSubmissionRejection } from './aliyun-image-rpc';
import { describeTencentInstances, assertTencentOwnedInstance } from './tencent-cloud-resources';
import { requestTencentCloud } from './tencent-cloud-client';
import { encryptPlatformImageDefaultPassword } from './platform-image-password';
import { SystemConfigService, type SystemCloudAccountContext } from './system-config.service';
import { encodePackedImageDiagnostic, packedImageDiagnostic, type PackedImagePhase } from './packed-image-diagnostic';
import { assertPowerAllowsMutation } from './instance-power-types';
import { readAliyunPowerTags } from './instance-power-cloud';
import { readProvenSingleInstanceIds } from './single-instance-resource-origin';
import { canAccessAllInstanceOwners } from './instance-list-owner';
import { assertPrivateInstanceUse, isTeachingRange } from './instance-list-source';
import { readPatrolInventories } from './resource-patrol-inventory';
import { OpenStackRequestError } from './openstack-client';
import {
  assertOpenStackOwnedServer,
  createOpenStackClient,
  extractOpenStackServerIps,
  mapOpenStackServerPowerState,
  verifyOpenStackAccountIdentity,
} from './openstack-account-client';
import {
  OPENSTACK_DNS_UNSUPPORTED_CODE,
  OPENSTACK_DNS_UNSUPPORTED_MESSAGE,
} from './dns-guest-command-client';

const ALICLOUD_VNC_CONSOLE_URL = 'https://g.alicdn.com/aliyun/ecs-console-vnc2/0.0.8/index.html';

type NodeActionName = 'start' | 'stop' | 'reboot' | 'open-vnc' | 'pack-image' | 'verify-dns' | 'apply-dns';
export type TeachingNodePowerAction = 'start' | 'stop' | 'reboot';
type TeachingNodeFact = { state: 'running' | 'stopped' | 'starting' | 'stopping' | 'unknown'; ip: string | null };
type AuthenticatedUser = Pick<SessionUserProfile, 'id' | 'role' | 'rbacMode' | 'isPlatformManager'>;

@Injectable()
export class RangeInstanceNodeActionsService {
  private readonly logger = new Logger(RangeInstanceNodeActionsService.name);
  constructor(
    @Inject(ADMIN_REPOSITORY) private readonly adminRepository: AdminRepository,
    private readonly systemConfigService: SystemConfigService,
    private readonly packedImages: PackedImagesService,
    @Optional() private readonly dnsVerification?: RangeDnsVerificationService,
  ) {}

  async run(
    rangeInstanceId: string,
    nodeId: string,
    action: string,
    payload: Record<string, string>,
    currentUser?: AuthenticatedUser,
    boundAccountContext?: SystemCloudAccountContext,
    packMode?: 'dry-run',
  ) {
    const instance = await this.adminRepository.getRangeInstanceById(rangeInstanceId);

    if (!instance) {
      throw new NotFoundException('Range instance not found');
    }

    if (currentUser && !canAccessAllInstanceOwners(currentUser) && (instance.ownerUserId !== currentUser.id || isTeachingRange(instance))) {
      throw new ForbiddenException('Range instance access denied');
    }
    if (action === 'open-vnc') assertPrivateInstanceUse(instance, '从通用入口打开控制台');
    if (action === 'reboot' && instance.instanceMode === 'single') assertPrivateInstanceUse(instance, '从通用入口重启');
    if (action === 'pack-image') assertPrivateInstanceUse(instance, '打包镜像');
    if (!['alibaba_cloud', 'tencent_cloud', 'openstack'].includes(instance.cloudProvider)) throw new ConflictException('该云厂商的节点控制与镜像打包尚未开放。');
    if (packMode && (action !== 'pack-image' || instance.instanceMode !== 'range' || instance.cloudProvider !== 'tencent_cloud' || !currentUser))
      throw new ConflictException('参数核验只允许已认证 owner/admin 的腾讯云编排节点。');

    if (!isNodeActionName(action)) {
      throw new NotFoundException('Unsupported node action');
    }
    assertPowerAllowsMutation(instance);

    if (instance.instanceMode === 'range') {
      if (instance.status !== 'running') throw new ConflictException('Only running ranges can control nodes');
      const activeOperation = (await this.adminRepository.listProvisionJobs(instance.id)).some(job => ['pending', 'running'].includes(job.status));
      if (activeOperation) throw new ConflictException('Range instance has an active operation');
    }

    if (instance.instanceMode === 'single' && instance.singleInstanceConfig?.executionBackend === 'opentofu' && action !== 'open-vnc') {
      const job = instance.lastJobId ? await this.adminRepository.getProvisionJobById(instance.lastJobId) : null;
      if (job && ['create', 'retry'].includes(job.jobType) && ['pending', 'running'].includes(job.status)) {
        throw new ConflictException('实例仍在完成创建，请等待创建任务结束后操作。');
      }
    }

    if (instance.resourceSummary?.mode === 'dry-run') {
      throw new ConflictException(
        '此实例以 dry-run 模式创建，未下发阿里云 ECS 或网络资源；请切换到 opentofu 后重新创建实例再执行节点操作。',
      );
    }

    const hostInstanceId = this.resolveHostInstanceId(instance, nodeId);
    const hostNode = this.resolveHostTopologyNode(instance, nodeId);
    const source = instance.instanceMode === 'single' ? instance.singleInstanceConfig : instance.resourceSummary?.executionContext;
    if ((instance.cloudProvider === 'tencent_cloud' || instance.cloudProvider === 'openstack') && (!source?.cloudAccountContextId || !source.cloudAccountUid || !source.regionId))
      throw new ConflictException(`${instance.cloudProvider === 'openstack' ? 'OpenStack' : '腾讯云'}节点操作需要已冻结并核验的原云账号。`);
    const accountContext = boundAccountContext ?? (source?.cloudAccountContextId
      ? await this.systemConfigService.getAccountContextById(source.cloudAccountContextId)
      : await this.systemConfigService.getAccountContext());
    if (accountContext.provider !== instance.cloudProvider) throw new ConflictException('云账号厂商与当前节点执行器不符。');
    if (source?.cloudAccountContextId && (source.cloudAccountContextId !== accountContext.cloudAccountContextId
      || source.cloudAccountUid !== accountContext.accountUid || source.regionId !== accountContext.defaultRegion || !accountContext.accountUidResolved))
      throw new ConflictException('实例云账号与创建时绑定不符。');
    if (action === 'verify-dns' || action === 'apply-dns') {
      if (accountContext.provider === 'openstack') {
        throw new ConflictException({
          code: OPENSTACK_DNS_UNSUPPORTED_CODE,
          message: OPENSTACK_DNS_UNSUPPORTED_MESSAGE,
        });
      }
      if (!currentUser || !this.dnsVerification || Object.keys(payload).length) throw new ConflictException('DNS 核验需要认证用户且不接受自定义命令。');
      return this.dnsVerification.verify(rangeInstanceId, nodeId, currentUser, undefined, action === 'apply-dns');
    }
    if (accountContext.provider === 'tencent_cloud' && action !== 'pack-image') return this.runTencentNodeAction(instance, nodeId, hostInstanceId, action, accountContext);
    if (accountContext.provider === 'openstack' && action !== 'pack-image') return this.runOpenStackNodeAction(instance, nodeId, hostInstanceId, action, accountContext);


    if (action === 'start' || action === 'stop' || action === 'reboot')
      return this.submitAliyunNodePower(hostInstanceId, action, accountContext);

    if (action === 'open-vnc') return this.openAliyunVnc(instance, nodeId, hostInstanceId, accountContext);

    const displayName = payload.displayName?.trim() || `${nodeId}-snapshot`;
    if (packMode === 'dry-run') {
      const ownerUserId = instance.ownerUserId ?? instance.createdBy;
      if (!ownerUserId || !accountContext.accountUid || !accountContext.cloudAccountContextId) throw new ConflictException('参数核验需要明确 owner 和已验证原云账号。');
      return this.packedImages.dryRunTencentImage({ cloudAccountContextId: accountContext.cloudAccountContextId, cloudAccountUid: accountContext.accountUid, regionId: accountContext.defaultRegion,
        ownerUserId, sourceRangeInstanceId: rangeInstanceId, sourceHostKey: nodeId, sourceInstanceId: hostInstanceId }, {
        id: accountContext.cloudAccountContextId, provider: accountContext.provider, accountUid: accountContext.accountUid, regionId: accountContext.defaultRegion,
        zoneId: accountContext.defaultZoneId, accessKeyId: accountContext.accessKeyId, accessKeySecret: accountContext.accessKeySecret, imageImportBucket: accountContext.imageImportBucket, status: 'ready',
      }, { name: displayName, description: payload.description?.trim() || null });
    }
    const defaultHostName = payload.defaultHostName?.trim() || (instance.instanceMode === 'single'
      ? instance.singleInstanceConfig?.hostName?.trim() || null : readHostName(hostNode, nodeId));
    const defaultPassword = payload.defaultPassword?.trim() || instance.runtimeCredentials?.[nodeId]?.password?.trim() || null;
    const description = payload.description?.trim() || null;
    const ownerUserId = instance.ownerUserId ?? instance.createdBy;
    if (!ownerUserId || !accountContext.accountUid || !accountContext.cloudAccountContextId) throw new ConflictException('打包需要明确 owner 和已验证云账号。');
    const accountCredentials = {
      id: accountContext.cloudAccountContextId,
      provider: accountContext.provider,
      accountUid: accountContext.accountUid,
      regionId: accountContext.defaultRegion,
      zoneId: accountContext.defaultZoneId,
      accessKeyId: accountContext.accessKeyId,
      accessKeySecret: accountContext.accessKeySecret,
      imageImportBucket: accountContext.imageImportBucket,
      providerConfig: accountContext.providerConfig ?? null,
      status: 'ready' as const,
    };
    const artifact = await this.packedImages.begin({ cloudAccountContextId: accountContext.cloudAccountContextId, cloudAccountUid: accountContext.accountUid, regionId: accountContext.defaultRegion, ownerUserId, sourceRangeInstanceId: rangeInstanceId, sourceHostKey: nodeId, sourceInstanceId: hostInstanceId }, accountCredentials, { displayName, defaultHostName, defaultPassword: defaultPassword ? encryptPlatformImageDefaultPassword(defaultPassword) : null, description }, currentUser);
    if (accountContext.provider === 'openstack' && artifact.imageId) {
      await this.packedImages.endSubmission(artifact.id, artifact.submissionToken).catch(() => undefined);
      const platformImageAsset = artifact.platformImageAssetId
        ? await this.adminRepository.getPlatformImageAssetById(artifact.platformImageAssetId).catch(() => null)
        : null;
      this.logger.log(JSON.stringify({ event: 'packed_image_submitted', packedImageArtifactId: artifact.id, rangeInstanceId, nodeId, imageId: artifact.imageId }));
      return {
        status: 'accepted',
        packedImageArtifactId: artifact.id,
        action,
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
      const createImageResponse = accountContext.provider === 'tencent_cloud'
        ? await this.packedImages.submitTencentImage(artifact, { ...accountCredentials, provider: 'tencent_cloud' }, { name: displayName, description })
        : accountContext.provider === 'openstack'
          ? await this.submitOpenStackPackImage(artifact, accountCredentials, {
              instance,
              hostInstanceId,
              rangeInstanceId,
              nodeId,
              ownerUserId,
              singleInstanceBatchId: instance.singleInstanceBatchId ?? null,
              displayName,
              description,
              accountContext,
            })
        : await this.performAliyunRpcRequest<{
        ImageId?: string;
      }>({
        accessKeyId: accountContext.accessKeyId,
        accessKeySecret: accountContext.accessKeySecret,
        regionId: accountContext.defaultRegion,
          action: 'CreateImage',
          parameters: {
            InstanceId: hostInstanceId,
            // Platform display names may contain brackets/spaces; the cloud identity is stable and legal.
            ImageName: `range-pack-${artifact.id}`,
            ClientToken: artifact.id,
            ...(description ? { Description: description } : {}),
            ...buildAliyunTagParameters(
              buildBillingTags({
                billingScope: ownerUserId ? 'user' : 'platform',
                ownerUserId,
                rangeInstanceId,
                singleInstanceBatchId: instance.singleInstanceBatchId,
                platformResourceType: 'image',
                platformPackedImageArtifactId: artifact.id,
                platformHostKey: nodeId,
                billingStartAt: artifact.createdAt,
              }),
            ),
          },
        });

      packPhase = 'create_response';
      const imageId = createImageResponse.ImageId?.trim();

      if (!imageId) {
        throw new Error('Aliyun CreateImage response is missing ImageId');
      }

      packPhase = 'persist_image';
      await this.packedImages.updateClaimed(artifact.id, artifact.submissionToken, { imageId, status: 'creating' });
      packPhase = 'persist_asset';
      const { platformImageAsset, snapshot } = await this.adminRepository.withPackedImageArtifactClaim(artifact.id, artifact.submissionToken, async claimed => {
        const syncedAt = new Date();
        await claimed.upsertImageSnapshots({
          provider: accountContext.provider,
          accountUid: accountContext.accountUid,
          regionId: accountContext.defaultRegion,
          scope: 'custom',
          snapshots: [
            {
              imageId,
              sourceImageName: displayName,
              status: 'Creating',
              isAvailable: false,
              lastSyncedAt: syncedAt,
            },
          ],
      });

      const snapshot = (await claimed.listImageSnapshots({
        provider: accountContext.provider,
        accountUid: accountContext.accountUid,
        regionId: accountContext.defaultRegion,
        scope: 'custom',
        imageId,
      }))[0];

      if (!snapshot) {
        throw new Error('Image snapshot was not persisted after CreateImage');
      }

      const { platformImageAsset } = await this.packedImages.persistAsset((await claimed.getPackedImageArtifact(artifact.id))!, snapshot.id, claimed, false);
      await claimed.updatePackedImageArtifact(artifact.id, { imageId, sourceSnapshotId: snapshot.id, platformImageAssetId: platformImageAsset.id, status: 'creating' });
      await this.packedImages.upsertLedger((await claimed.getPackedImageArtifact(artifact.id))!, imageId, 'image', undefined, claimed);

      return { platformImageAsset, snapshot };
      });

      this.logger.log(JSON.stringify({ event: 'packed_image_submitted', packedImageArtifactId: artifact.id, rangeInstanceId, nodeId, imageId }));
      return {
        status: 'accepted',
        packedImageArtifactId: artifact.id,
        action,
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
      await this.packedImages.updateClaimed(artifact.id, artifact.submissionToken, { errorMessage: encodePackedImageDiagnostic(diagnostic),
        ...(rejected ? { status: 'failed', completedAt: new Date() } : {}) });
      this.logger.warn(JSON.stringify({ event: rejected ? 'packed_image_rejected' : 'packed_image_unconfirmed', packedImageArtifactId: artifact.id,
        rangeInstanceId, nodeId, ...diagnostic }));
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
    if (!keys.length || !workspaceId || !source || !allowPrivate && !instance.teachingAttemptId || instance.instanceMode !== 'range'
      || instance.status !== 'running' || instance.resourceSummary?.mode !== 'opentofu') return { facts };
    const account = await this.systemConfigService.getExecutionAccountContext({ cloudAccountContextId: source.cloudAccountContextId });
    if (!account.accountUidResolved || account.provider !== instance.cloudProvider || source.cloudAccountUid !== account.accountUid
      || source.regionId !== account.defaultRegion || source.cloudAccountContextId !== account.cloudAccountContextId) return { facts };
    const jobs = await this.adminRepository.listProvisionJobs(instance.id);
    const inventories = await readPatrolInventories(this.adminRepository, [instance], jobs,
      { provider: account.provider, accountUid: source.cloudAccountUid, cloudWorkspaceId: workspaceId });
    const inventory = inventories.find(item => item.context.cloudAccountContextId === source.cloudAccountContextId
      && item.context.regionId === source.regionId && item.context.zoneId === source.zoneId);
    const hosts = keys.flatMap(key => {
      const id = instance.resourceSummary?.hostIds?.[key];
      const origin = id && inventory?.birthSources.get(`ecs:${id}`);
      return id && origin ? [{ key, id, origin }] : [];
    });
    if (!hosts.length || new Set(hosts.map(host => host.id)).size !== hosts.length) return { facts };
    const observation = (status: string | null | undefined, candidates: unknown[]): TeachingNodeFact => {
      const state = status === 'Running' ? 'running' : status === 'Stopped' ? 'stopped'
        : status === 'Starting' ? 'starting' : status === 'Stopping' ? 'stopping' : 'unknown';
      const ip = candidates.find((value): value is string => typeof value === 'string' && Boolean(isIP(value)));
      return { state, ip: state === 'running' ? ip ?? null : null };
    };
    for (let offset = 0; offset < hosts.length; offset += 50) {
      const batch = hosts.slice(offset, offset + 50);
      const ids = batch.map(host => host.id);
      if (account.provider === 'tencent_cloud') {
        const details = await describeTencentInstances(account, { instanceIds: ids });
        for (const host of batch) {
          const matches = details.filter(detail => detail.instanceId === host.id);
          const detail = matches[0];
          if (matches.length !== 1 || detail.tags.PlatformCreateJobId !== host.origin) continue;
          try { assertTencentOwnedInstance(instance, account, detail, host.key); } catch { continue; }
          facts.set(host.key, observation(detail.status, [detail.publicIp, detail.privateIp]));
        }
      } else if (account.provider === 'openstack') {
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
          action: 'DescribeInstances', parameters: { InstanceIds: JSON.stringify(ids), PageSize: '50' },
        });
        const details = cloudItems<{ InstanceId?: string; RegionId?: string; Status?: string;
          EipAddress?: { IpAddress?: string }; PublicIpAddress?: { IpAddress?: string[] };
          VpcAttributes?: { PrivateIpAddress?: { IpAddress?: string[] } } }>(description, 'Instances', 'Instance');
        for (const host of batch) {
          const matches = details.filter(detail => detail.InstanceId === host.id);
          const detail = matches[0];
          if (matches.length !== 1 || detail.RegionId !== account.defaultRegion) continue;
          let tags: Record<string, string>;
          try { tags = readAliyunPowerTags(detail); } catch { continue; }
          if (tags.CreatedBy !== 'cyber-range-platform' || tags.RangeInstanceId !== instance.id || tags.PlatformUserId !== instance.ownerUserId
            || tags.CloudAccountContextId !== source.cloudAccountContextId || tags.CloudAccountUid !== source.cloudAccountUid
            || tags.PlatformHostKey !== host.key || tags.PlatformCreateJobId !== host.origin) continue;
          const publicIps = detail.PublicIpAddress?.IpAddress;
          const privateIps = detail.VpcAttributes?.PrivateIpAddress?.IpAddress;
          facts.set(host.key, observation(detail.Status, [detail.EipAddress?.IpAddress,
            ...(Array.isArray(publicIps) ? publicIps : []), ...(Array.isArray(privateIps) ? privateIps : [])]));
        }
      }
    }
    return { facts, account };
  }

  async prepareTeachingRangeNodePower(instance: RangeInstanceRecord, key: string, action: TeachingNodePowerAction, allowPrivate = false) {
    const { facts, account } = await this.readTeachingRangeNodes(instance, [key], allowPrivate);
    if (!account || facts.get(key)?.state !== (action === 'start' ? 'stopped' : 'running'))
      throw new ConflictException('原云账号下的节点当前不允许此操作。');
    const hostId = this.resolveHostInstanceId(instance, key);
    return async () => {
      const result = await (account.provider === 'tencent_cloud'
        ? this.submitTencentNodeAction(hostId, action, account)
        : account.provider === 'openstack'
          ? this.submitOpenStackNodeAction(hostId, action, account)
          : this.submitAliyunNodePower(hostId, action, account));
      const receipt = 'response' in result ? result.response?.RequestId : null;
      if (typeof receipt !== 'string' || !receipt.trim()) throw new BadGatewayException('节点请求缺少云端受理回执。');
    };
  }

  private async runOpenStackNodeAction(
    instance: RangeInstanceRecord,
    nodeId: string,
    serverId: string,
    action: Exclude<NodeActionName, 'verify-dns' | 'apply-dns' | 'pack-image'>,
    account: SystemCloudAccountContext,
  ) {
    let client;
    let server;
    try {
      ({ client } = await verifyOpenStackAccountIdentity(
        account,
        account.defaultRegion,
        'CLOUD_ACCOUNT_IDENTITY_MISMATCH',
      ));
      server = await client.getServer(serverId, account.defaultRegion);
    } catch (error) {
      if (error instanceof ConflictException) throw error;
      if (error instanceof OpenStackRequestError && error.code === 'PROJECT_SCOPE_MISMATCH') {
        throw new ConflictException('OpenStack 云账号项目身份与冻结记录不符。');
      }
      if (error instanceof OpenStackRequestError) {
        throw new BadGatewayException(`OpenStack 节点状态查询失败（${error.code}）。`);
      }
      if (error instanceof Error && error.message === 'CLOUD_ACCOUNT_IDENTITY_MISMATCH') {
        throw new ConflictException('OpenStack 云账号项目身份与冻结记录不符。');
      }
      throw error;
    }
    if (!server) {
      throw new NotFoundException('OpenStack compute node was not found');
    }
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
        const consoleInfo = await client.createNoVncConsole(serverId, account.defaultRegion);
        const url = consoleInfo.url?.trim();
        if (!url) {
          throw new BadGatewayException('OpenStack noVNC 响应缺少访问地址。');
        }
        return {
          status: 'accepted',
          action,
          vncUrl: url,
          webTerminalUrl: url,
        };
      }
      if (action === 'start') {
        const status = knownRawStatus ?? (await client.getServer(serverId, account.defaultRegion))?.status?.toUpperCase();
        const novaAction = status === 'SHELVED' || status === 'SHELVED_OFFLOADED' ? 'unshelve' : 'os-start';
        await client.serverAction(serverId, novaAction, {}, account.defaultRegion);
      } else if (action === 'stop') {
        await client.serverAction(serverId, 'os-stop', {}, account.defaultRegion);
      } else {
        await client.serverAction(serverId, 'reboot', { rebootType: 'SOFT' }, account.defaultRegion);
      }
      return {
        status: 'accepted',
        action,
        response: { RequestId: `openstack-${action}-${randomUUID()}` },
      };
    } catch (error) {
      if (error instanceof BadGatewayException || error instanceof ConflictException || error instanceof NotFoundException) {
        throw error;
      }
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
    accountCredentials: {
      id: string;
      provider: 'alibaba_cloud' | 'tencent_cloud' | 'openstack';
      accountUid: string;
      regionId: string;
      zoneId: string;
      accessKeyId: string;
      accessKeySecret: string;
      imageImportBucket: string;
      providerConfig?: SystemCloudAccountContext['providerConfig'];
      status: 'ready';
    },
    input: {
      instance: RangeInstanceRecord;
      hostInstanceId: string;
      rangeInstanceId: string;
      nodeId: string;
      ownerUserId: string;
      singleInstanceBatchId: string | null;
      displayName: string;
      description: string | null;
      accountContext: SystemCloudAccountContext;
    },
  ): Promise<{ ImageId?: string }> {
    const delegate = (this.packedImages as unknown as {
      submitOpenStackImage?: (
        artifact: unknown,
        credentials: unknown,
        options: { name: string; description: string | null },
      ) => Promise<{ ImageId?: string }>;
    }).submitOpenStackImage;
    if (typeof delegate === 'function') {
      return delegate.call(this.packedImages, artifact, accountCredentials, {
        name: input.displayName,
        description: input.description,
      });
    }
    const { client } = await verifyOpenStackAccountIdentity(
      input.accountContext,
      input.accountContext.defaultRegion,
      'CLOUD_ACCOUNT_IDENTITY_MISMATCH',
    );
    const server = await client.getServer(input.hostInstanceId, input.accountContext.defaultRegion);
    if (!server) {
      throw new NotFoundException('OpenStack compute node was not found');
    }
    assertOpenStackOwnedServer(input.instance, input.accountContext, server, input.nodeId);
    await this.packedImages.updateClaimed(artifact.id, artifact.submissionToken, { status: 'creating' });
    const created = await client.createServerImage(
      input.hostInstanceId,
      {
        name: `range-pack-${artifact.id}`,
        metadata: buildBillingTags({
          billingScope: input.ownerUserId ? 'user' : 'platform',
          ownerUserId: input.ownerUserId,
          rangeInstanceId: input.rangeInstanceId,
          singleInstanceBatchId: input.singleInstanceBatchId,
          platformResourceType: 'image',
          platformPackedImageArtifactId: artifact.id,
          platformHostKey: input.nodeId,
          billingStartAt: artifact.createdAt,
        }),
      },
      input.accountContext.defaultRegion,
    );
    return { ImageId: created.imageId };
  }

  private async verifyTencentNodeAction(instance: RangeInstanceRecord, nodeId: string, instanceId: string,
    action: Exclude<NodeActionName, 'verify-dns' | 'apply-dns' | 'pack-image'>, account: SystemCloudAccountContext) {
    const [detail] = await describeTencentInstances(account, { instanceIds: [instanceId] });
    if (!detail) throw new NotFoundException('Tencent CVM node was not found');
    assertTencentOwnedInstance(instance, account, detail, nodeId);
    if (action === 'start' && detail.status !== 'Stopped' || ['stop', 'reboot'].includes(action) && detail.status !== 'Running')
      throw new ConflictException('腾讯云节点当前状态不允许此操作。');
  }

  private async runTencentNodeAction(instance: RangeInstanceRecord, nodeId: string, instanceId: string,
    action: Exclude<NodeActionName, 'verify-dns' | 'apply-dns'>, account: SystemCloudAccountContext) {
    if (action === 'pack-image') throw new ConflictException('腾讯云镜像打包需由已绑定来源的镜像服务执行。');
    await this.verifyTencentNodeAction(instance, nodeId, instanceId, action, account);
    return this.submitTencentNodeAction(instanceId, action, account);
  }

  private async submitTencentNodeAction(instanceId: string, action: Exclude<NodeActionName, 'verify-dns' | 'apply-dns' | 'pack-image'>,
    account: SystemCloudAccountContext) {
    const cloudAction = { start: 'StartInstances', stop: 'StopInstances', reboot: 'RebootInstances', 'open-vnc': 'DescribeInstanceVncUrl' }[action];
    const response = await requestTencentCloud<{ RequestId: string; InstanceVncUrl?: string }>({ service: 'cvm', version: '2017-03-12', action: cloudAction,
      regionId: account.defaultRegion, accessKeyId: account.accessKeyId, accessKeySecret: account.accessKeySecret,
      parameters: action === 'open-vnc' ? { InstanceId: instanceId } : { InstanceIds: [instanceId],
        ...(action === 'stop' || action === 'reboot' ? { StopType: 'SOFT' } : {}), ...(action === 'stop' ? { StoppedMode: 'KEEP_CHARGING' } : {}) } });
    if (action !== 'open-vnc') return { status: 'accepted', action, response: { RequestId: response.RequestId } };
    const raw = response.InstanceVncUrl?.trim();
    if (!raw) throw new BadGatewayException('腾讯云 VNC 响应缺少访问地址。');
    let decoded: string, url: URL;
    try { decoded = raw.includes('%') ? decodeURIComponent(raw) : raw; url = new URL(decoded); }
    catch { throw new BadGatewayException('腾讯云 VNC 地址响应格式不完整。'); }
    if (url.protocol !== 'wss:' || !/(^|\.)qcloud\.com$/i.test(url.hostname) || url.username || url.password)
      throw new BadGatewayException('腾讯云 VNC 地址响应不受支持。');
    return { status: 'accepted', action, vncUrl: raw,
      webTerminalUrl: `https://img.qcloud.com/qcloud/app/active_vnc/index.html?InstanceVncUrl=${encodeURIComponent(decoded)}` };
  }

  private async verifiedRunningSingle(instance: RangeInstanceRecord) {
    assertPowerAllowsMutation(instance);
    const config = instance.singleInstanceConfig;
    if (!config?.cloudAccountContextId || !config.cloudAccountUid || !config.regionId || !config.hostKey
      || !instance.resourceSummary || instance.resourceSummary.mode === 'dry-run') {
      throw new ConflictException('实例缺少已核验的原云账号或单机资源。');
    }
    const hostId = this.resolveHostInstanceId(instance, config.hostKey);
    const proven = await readProvenSingleInstanceIds(this.adminRepository, instance, { independentOnly: true });
    if (!proven.has(hostId)) throw new ConflictException('原开通回执或资源账本无法确认这台主机。');
    const account = await this.systemConfigService.getAccountContextById(config.cloudAccountContextId);
    if (account.provider !== instance.cloudProvider || !account.accountUidResolved || account.cloudAccountContextId !== config.cloudAccountContextId
      || account.accountUid !== config.cloudAccountUid || account.defaultRegion !== config.regionId
      || !account.accessKeyId.trim() || !account.accessKeySecret.trim()) {
      throw new ConflictException('实例云账号与创建时绑定不符。');
    }
    if (account.provider === 'tencent_cloud') {
      await this.verifyTencentNodeAction(instance, config.hostKey, hostId, 'reboot', account);
    } else if (account.provider === 'openstack') {
      const client = createOpenStackClient(account);
      const server = await client.getServer(hostId, account.defaultRegion);
      if (!server || server.status.toUpperCase() !== 'ACTIVE') {
        throw new ConflictException('原云账号下未核验到运行中的 OpenStack 单机。');
      }
      assertOpenStackOwnedServer(instance, account, server, config.hostKey);
      const sourceJobId = config.opentofuCreateJobId ?? config.nativeCreateJobId;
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
      const sourceJobId = config.opentofuCreateJobId ?? config.nativeCreateJobId;
      if (tags.CreatedBy !== 'cyber-range-platform' || tags.RangeInstanceId !== instance.id
        || tags.PlatformUserId !== instance.ownerUserId || tags.PlatformCreateJobId !== sourceJobId) {
        throw new ConflictException('云端主机归属与原开通记录不符。');
      }
    } else {
      throw new ConflictException('实例云厂商不支持此操作。');
    }
    return { account, hostId };
  }

  async openVerifiedClassVnc(target: { instanceId: string; workspaceId: string; ownerUserId: string; version: string;
    mode: 'single' | 'range'; nodeId: string; hostId: string }) {
    const instance = await this.adminRepository.getRangeInstanceById(target.instanceId);
    if (!instance?.teachingAttemptId || !instance.teachingPaperItemId || instance.cloudWorkspaceId !== target.workspaceId || instance.ownerUserId !== target.ownerUserId
      || instance.instanceMode !== target.mode || instance.status !== 'running' || instance.updatedAt.toISOString() !== target.version
      || this.resolveHostInstanceId(instance, target.nodeId) !== target.hostId) throw new ConflictException('靶机状态已变化，请核对当前实例。');
    assertPowerAllowsMutation(instance);
    const jobs = await this.adminRepository.listProvisionJobs(instance.id);
    if (jobs.some(job => job.status === 'pending' || job.status === 'running')) throw new ConflictException('靶机仍在执行作业，请等待作业结束。');
    let account: SystemCloudAccountContext;
    if (instance.instanceMode === 'single') {
      if (instance.singleInstanceConfig?.hostKey !== target.nodeId) throw new ConflictException('单机来源已变化。');
      account = (await this.verifiedRunningSingle(instance)).account;
    } else {
      const cloud = await this.readTeachingRangeNodes(instance, [target.nodeId]);
      if (!cloud.account || cloud.facts.get(target.nodeId)?.state !== 'running') throw new ConflictException('原云账号下未核验到运行中的节点。');
      account = cloud.account;
    }
    const result = account.provider === 'tencent_cloud'
      ? await this.submitTencentNodeAction(target.hostId, 'open-vnc', account)
      : account.provider === 'openstack'
        ? await this.submitOpenStackNodeAction(target.hostId, 'open-vnc', account)
        : await this.openAliyunVnc(instance, target.nodeId, target.hostId, account);
    if (!result.webTerminalUrl) throw new BadGatewayException('云端暂未返回 VNC 控制台地址。');
    return result.webTerminalUrl;
  }

  async prepareVerifiedSingleInstanceReboot(input: {
    instanceId: string;
    workspaceId: string;
    ownerUserId: string;
    version: string;
  }) {
    const instance = await this.adminRepository.getRangeInstanceById(input.instanceId);
    if (!instance || instance.cloudWorkspaceId !== input.workspaceId || instance.ownerUserId !== input.ownerUserId
      || instance.instanceMode !== 'single' || instance.status !== 'running' || instance.updatedAt.toISOString() !== input.version) {
      throw new ConflictException('实例状态已变化，请核对当前状态。');
    }
    const { account, hostId } = await this.verifiedRunningSingle(instance);
    return async () => {
      const { response } = account.provider === 'tencent_cloud'
        ? await this.submitTencentNodeAction(hostId, 'reboot', account)
        : account.provider === 'openstack'
          ? await this.submitOpenStackNodeAction(hostId, 'reboot', account)
          : await this.rebootAliyunNode(account, hostId);
      if (typeof response?.RequestId !== 'string' || !response.RequestId.trim()) {
        throw new BadGatewayException('重启请求缺少云端受理回执。');
      }
    };
  }

  private async rebootAliyunNode(account: SystemCloudAccountContext, instanceId: string) {
    const response = await this.performAliyunRpcRequest<{ RequestId?: string }>({
      accessKeyId: account.accessKeyId,
      accessKeySecret: account.accessKeySecret,
      regionId: account.defaultRegion,
      action: 'RebootInstance',
      parameters: { InstanceId: instanceId, ForceStop: 'true' },
    });
    return { status: 'accepted', action: 'reboot', response };
  }

  async runSingleInstanceAction(
    rangeInstanceId: string,
    action: 'reboot' | 'open-vnc' | 'pack-image',
    payload: Record<string, string>,
    currentUser?: AuthenticatedUser,
  ) {
    const instance = await this.adminRepository.getRangeInstanceById(rangeInstanceId);

    if (!instance) {
      throw new NotFoundException('Single instance not found');
    }

    if (instance.instanceMode !== 'single') {
      throw new NotFoundException('Single instance not found');
    }

    if (currentUser && !canAccessAllInstanceOwners(currentUser) && instance.ownerUserId !== currentUser.id) {
      throw new ForbiddenException('Single instance access denied');
    }
    if (action === 'reboot') assertPrivateInstanceUse(instance, '从通用入口重启');
    if (action === 'pack-image') assertPrivateInstanceUse(instance, '打包镜像');

    const hostKey =
      instance.singleInstanceConfig?.hostKey ??
      Object.keys(instance.resourceSummary?.hostIds ?? {})[0];

    if (!hostKey) {
      throw new NotFoundException('Range instance host node not found');
    }

    if(instance.status !== 'running') throw new ConflictException('Single instance action requires running status');
    const config=instance.singleInstanceConfig;
    if ((instance.cloudProvider === 'tencent_cloud' || instance.cloudProvider === 'openstack') && (!config?.cloudAccountContextId || !config.cloudAccountUid || !config.regionId))
      throw new ConflictException(`${instance.cloudProvider === 'openstack' ? 'OpenStack' : '腾讯云'}节点操作需要已冻结并核验的原云账号。`);
    const account=config?.cloudAccountContextId?await this.systemConfigService.getAccountContextById(config.cloudAccountContextId):await this.systemConfigService.getAccountContext();
    if((config?.cloudAccountUid && config.cloudAccountUid!==account.accountUid)||(config?.regionId && config.regionId!==account.defaultRegion)) throw new ConflictException('Instance cloud context does not match its launch identity');
    return this.run(rangeInstanceId, hostKey, action, payload, currentUser, account);
  }

  private resolveHostInstanceId(instance: RangeInstanceRecord, nodeId: string) {
    const hostIds = instance.resourceSummary?.hostIds;
    const hostInstanceId = hostIds?.[nodeId];

    if (!hostInstanceId) {
      throw new NotFoundException('Range instance host node not found');
    }

    return hostInstanceId;
  }

  private resolveHostTopologyNode(instance: RangeInstanceRecord, nodeId: string) {
    const graph =
      (instance.draftTopologyGraph as Record<string, unknown> | null) ??
      (instance.runtimeTopologyGraph as Record<string, unknown> | null) ??
      null;

    const nodes = Array.isArray(graph?.nodes) ? graph.nodes : [];

    for (const node of nodes) {
      if (!node || typeof node !== 'object') {
        continue;
      }

      if ((node as { id?: unknown }).id === nodeId) {
        return node as Record<string, unknown>;
      }
    }

    return null;
  }

  private async buildAliyunVncConsoleUrl(
    instance: RangeInstanceRecord,
    nodeId: string,
    hostInstanceId: string,
    rawVncUrl: string,
  ) {
    const encodedVncUrl = normalizeAliyunVncUrl(rawVncUrl);
    const isWindows = await this.resolveInstanceWindowsFlag(instance, nodeId);

    return `${ALICLOUD_VNC_CONSOLE_URL}?vncUrl=${encodedVncUrl}&instanceId=${encodeURIComponent(hostInstanceId)}&isWindows=${isWindows ? 'true' : 'false'}`;
  }

  private async resolveInstanceWindowsFlag(instance: RangeInstanceRecord, nodeId: string) {
    const nodes = Array.isArray(instance.runtimeTopologyGraph?.nodes) ? instance.runtimeTopologyGraph.nodes : [];
    const runtimeNode = nodes.find(node => node && typeof node === 'object' && (node as { id?: string }).id === nodeId) as Record<string, unknown> | undefined;
    const platformImageAssetId = instance.singleInstanceConfig?.platformImageAssetId
      ?? (typeof runtimeNode?.platformImageAssetId === 'string' ? runtimeNode.platformImageAssetId : undefined);

    if (platformImageAssetId) {
      const asset = await this.adminRepository.getPlatformImageAssetById(platformImageAssetId);
      const snapshot = asset?.sourceSnapshotId
        ? await this.adminRepository.getImageSnapshotById(asset.sourceSnapshotId)
        : null;
      const snapshotOsHint = `${snapshot?.osType ?? ''} ${snapshot?.platform ?? ''}`.trim();

      if (snapshotOsHint) {
        return isWindowsOsHint(snapshotOsHint);
      }
    }

    const username = instance.runtimeCredentials?.[nodeId]?.username?.trim();

    if (username) {
      return isWindowsUsername(username);
    }

    return isWindowsHost(this.resolveHostTopologyNode(instance, nodeId));
  }

  private async performAliyunRpcRequest<ResponsePayload>(input: {
    accessKeyId: string;
    accessKeySecret: string;
    regionId: string;
    action: string;
    parameters?: Record<string, string>;
  }): Promise<ResponsePayload> {
    return imageRpc<ResponsePayload>({ accessKeyId: input.accessKeyId, accessKeySecret: input.accessKeySecret, regionId: input.regionId }, input.action, input.parameters);
  }


}

function isNodeActionName(value: string): value is NodeActionName {
  return value === 'verify-dns' || value === 'apply-dns' || value === 'start' || value === 'stop' || value === 'reboot' || value === 'open-vnc' || value === 'pack-image';
}

function buildAliyunWebTerminalUrl(input: {
  regionId: string;
  instanceId: string;
  vncUrl: string;
  isWindows: boolean;
}) {
  const searchParams = new URLSearchParams({
    vncUrl: input.vncUrl,
    instanceId: input.instanceId,
    regionId: input.regionId,
    isWindows: input.isWindows ? 'true' : 'false',
  });

  return `https://g.alicdn.com/aliyun/ecs-console-vnc2/0.0.8/index.html?${searchParams.toString()}`;
}

function readHostName(hostNode: Record<string, unknown> | null, fallback: string) {
  if (typeof hostNode?.hostName === 'string' && hostNode.hostName.trim()) {
    return hostNode.hostName.trim();
  }

  if (typeof hostNode?.label === 'string' && hostNode.label.trim()) {
    return hostNode.label.trim();
  }

  return fallback;
}

function isWindowsHost(hostNode: Record<string, unknown> | null) {
  const imageName = String(
    hostNode?.imageName ?? hostNode?.imageId ?? hostNode?.image ?? '',
  ).toLowerCase();

  return imageName.includes('windows');
}

function normalizeAliyunVncUrl(value: string) {
  const trimmed = value.trim();

  if (!trimmed) {
    return '';
  }

  const decoded = trimmed.includes('%') ? safeDecodeURIComponent(trimmed) : trimmed;
  return encodeURIComponent(decoded);
}

function safeDecodeURIComponent(value: string) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function isWindowsOsHint(value: string) {
  return value.trim().toLowerCase().includes('windows');
}

function isWindowsUsername(value: string) {
  const normalized = value.trim().toLowerCase();
  return normalized === 'administrator' || normalized.endsWith('\\administrator');
}
