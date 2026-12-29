import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import type { Prisma } from '@aliyun-cyber-range/database/generated/client';
import { getCurrentCloudWorkspaceScope, runInSystemCloudWorkspaceScope } from '../auth/cloud-workspace-scope';
import {
  ContainerRegistryClient,
  decryptContainerRegistryPassword,
  encryptContainerRegistryConfigSecrets,
  isSameRegistryOrigin,
} from '../container-runtime/container-registry-client';
import { extractRegistryHostPort } from '../container-runtime/registry-endpoint';
import type { PrismaService } from '../database/prisma.service';
import type { CloudAccountContextCredentials, OpenStackDiscoveryPayload } from './cloud-account-contexts.service';
import { encryptCloudCredential, readCloudCredentialEncryptionKey } from './cloud-credential-encryption';
import { discoveryRegion, isRegionId, isZoneId } from './cloud-region-discovery';
import type { SaveCloudAccountContextDto } from './dto/cloud-account-context.dto';
import type { OpenStackConnectionTestDto, OpenStackDiscoverDto, OpenStackRegistryTestDto } from './dto/openstack-catalog.dto';
import { OpenStackClient, OpenStackRequestError } from './openstack-client';
import {
  sanitizeOpenStackContainerRegistryConfig,
  sanitizeOpenStackProviderConfig,
  sortOpenStackFlavors,
  type OpenStackAvailabilityZone,
  type OpenStackFlavor,
  type OpenStackNetwork,
  type OpenStackProviderConfig,
  type OpenStackRegion,
} from './openstack-types';

type OpenStackReadyCredentials = CloudAccountContextCredentials & { provider: 'openstack'; providerConfig: OpenStackProviderConfig };

export type OpenStackContextsHost = {
  prisma: PrismaService;
  getCredentials: (id: string, options?: { requireReady?: boolean }) => Promise<CloudAccountContextCredentials>;
  listOpenStackFlavors: (contextId: string, regionId?: string) => Promise<{ provider: 'openstack'; cloudAccountContextId: string; regionId: string; flavors: OpenStackFlavor[] }>;
};

async function requireOpenStackContext(host: OpenStackContextsHost, contextId: string): Promise<OpenStackReadyCredentials> {
  const context = await host.getCredentials(contextId, { requireReady: true });
  if (context.provider !== 'openstack') throw new BadRequestException('请选择 OpenStack 云账号上下文。');
  if (!context.providerConfig) throw new BadRequestException('OpenStack 云账号缺少 providerConfig 端点配置，请重新保存账号。');
  return context as OpenStackReadyCredentials;
}

function createOpenStackClientFromCredentials(context: OpenStackReadyCredentials, regionId?: string) {
  return new OpenStackClient({ ...context.providerConfig, accessKeyId: context.accessKeyId, accessKeySecret: context.accessKeySecret, regionId: regionId ?? context.regionId });
}

function parseExplicitOpenStackCredentials(input: { accessKeyId?: unknown; accessKeySecret?: unknown; providerConfig?: unknown }, errorMsg: string) {
  const accessKeyId = typeof input?.accessKeyId === 'string' ? input.accessKeyId.trim() : '';
  const accessKeySecret = typeof input?.accessKeySecret === 'string' ? input.accessKeySecret.trim() : '';
  if (!accessKeyId || !accessKeySecret || accessKeyId === '********' || accessKeySecret === '********') {
    throw new BadRequestException(errorMsg);
  }
  let providerConfig: OpenStackProviderConfig;
  try { providerConfig = sanitizeOpenStackProviderConfig(input.providerConfig); }
  catch (error) { throw new BadRequestException(error instanceof Error ? error.message : 'OpenStack 端点配置无效。'); }
  return { accessKeyId, accessKeySecret, providerConfig };
}

async function runOpenStackCatalogRead<T>(
  host: OpenStackContextsHost,
  contextId: string,
  regionId: string | undefined,
  label: string,
  fn: (client: OpenStackClient, targetRegion: string, context: OpenStackReadyCredentials) => Promise<T>,
): Promise<T> {
  const context = await requireOpenStackContext(host, contextId);
  const targetRegion = regionId?.trim() || context.regionId;
  if (!isRegionId(targetRegion, 'openstack')) throw new BadRequestException('OpenStack 区域名称格式无效。');
  const client = createOpenStackClientFromCredentials(context, targetRegion);
  try { return await fn(client, targetRegion, context); }
  catch (error) {
    if (error instanceof OpenStackRequestError) throw new BadRequestException(`OpenStack ${label}查询失败（${error.code}）。`);
    throw error;
  }
}

export async function prepareOpenStackContextBinding(prisma: PrismaService, input: SaveCloudAccountContextDto) {
  if (input?.imageImportBucket?.trim()) throw new BadRequestException('OpenStack 镜像直接上传至 Glance，请勿填写对象存储桶。');
  if (!input || input.provider !== 'openstack') throw new BadRequestException('OpenStack 保存接口仅接受 openstack 云厂商配置。');
  const accessKeyId = typeof input.accessKeyId === 'string' ? input.accessKeyId.trim() : '';
  const accessKeySecret = typeof input.accessKeySecret === 'string' ? input.accessKeySecret.trim() : '';
  if (!accessKeyId || !accessKeySecret || accessKeyId === '********' || accessKeySecret === '********'
    || accessKeyId.length > 128 || accessKeySecret.length > 128 || /\s/.test(accessKeyId)) {
    throw new BadRequestException('请显式填写有效的 OpenStack 凭据（Application Credential ID/Secret 或用户名/密码）。');
  }
  let providerConfig: OpenStackProviderConfig;
  try { providerConfig = sanitizeOpenStackProviderConfig(input.providerConfig); }
  catch (error) { throw new BadRequestException(error instanceof Error ? error.message : 'OpenStack 端点配置无效。'); }

  const requestedRegion = typeof input.regionId === 'string' ? input.regionId.trim() : '';
  const requestedZone = typeof input.zoneId === 'string' ? input.zoneId.trim() : '';
  if (input.regionId !== undefined && !isRegionId(requestedRegion, 'openstack')) throw new BadRequestException('OpenStack 区域名称格式无效。');
  if (input.zoneId !== undefined && !isZoneId(requestedZone, requestedRegion || 'RegionOne', 'openstack')) throw new BadRequestException('OpenStack 可用区名称格式无效。');

  const encryptionKey = readCloudCredentialEncryptionKey();
  let accountUid: string, resolvedRegionId: string, resolvedZoneId: string, resolvedProjectName: string | undefined, resolvedProviderConfig: OpenStackProviderConfig;
  try {
    const client = new OpenStackClient({ ...providerConfig, accessKeyId, accessKeySecret, regionId: requestedRegion || undefined });
    const validation = await client.validateCredentials();
    accountUid = validation.accountUid;
    resolvedProjectName = validation.projectName ?? providerConfig.projectName;

    const space = await prisma.cloudWorkspace.findUnique({ where: { provider_accountUid: { provider: 'openstack', accountUid } } });
    if (input.cloudWorkspaceId && space?.id !== input.cloudWorkspaceId) throw new ConflictException('输入的云凭据不属于正在编辑的账号。');
    const existingPlacement = space
      ? await prisma.cloudAccountContext.findFirst({
          where: { cloudWorkspaceId: space.id, provider: 'openstack', accountUid, ...(space.activeCloudAccountContextId ? { id: space.activeCloudAccountContextId } : {}) },
          orderBy: { createdAt: 'asc' },
          select: { regionId: true, zoneId: true, providerConfig: true },
        })
      : null;
    const existingProviderConfig = existingPlacement?.providerConfig && typeof existingPlacement.providerConfig === 'object' && !Array.isArray(existingPlacement.providerConfig)
      ? (existingPlacement.providerConfig as OpenStackProviderConfig) : undefined;

    if (requestedRegion) {
      if (validation.regions.length > 0 && !validation.regions.includes(requestedRegion)) throw new BadRequestException(`OpenStack 区域 ${requestedRegion} 未在 Keystone 目录中发现。`);
      resolvedRegionId = requestedRegion;
    } else {
      resolvedRegionId = existingPlacement?.regionId || validation.regions[0] || discoveryRegion.openstack;
    }

    const availableZones = (await client.listAvailabilityZones(resolvedRegionId)).filter((z) => z.available).map((z) => z.zoneName);
    if (requestedZone) {
      if (!availableZones.includes(requestedZone)) throw new BadRequestException(`OpenStack 可用区 ${requestedZone} 在区域 ${resolvedRegionId} 不可用。`);
      resolvedZoneId = requestedZone;
    } else if (existingPlacement?.zoneId && (!availableZones.length || availableZones.includes(existingPlacement.zoneId))) {
      resolvedZoneId = existingPlacement.zoneId;
    } else {
      resolvedZoneId = availableZones.includes('nova') ? 'nova' : (availableZones[0] ?? '');
    }

    let externalNetworkId = providerConfig.externalNetworkId;
    let externalNetworkName = providerConfig.externalNetworkName;
    if (externalNetworkId || externalNetworkName) {
      const externalNetworks = await client.listExternalNetworks(resolvedRegionId);
      if (externalNetworkId) {
        const matched = externalNetworks.find((net) => net.id === externalNetworkId);
        if (!matched) throw new BadRequestException(`OpenStack 外部网络 ${externalNetworkId} 未在区域 ${resolvedRegionId} 找到。`);
        externalNetworkName = externalNetworkName ?? matched.name;
      } else if (externalNetworkName) {
        const matched = externalNetworks.filter((net) => net.name === externalNetworkName);
        if (matched.length !== 1) {
          throw new BadRequestException(
            matched.length === 0
              ? `OpenStack 外部网络 ${externalNetworkName} 未在区域 ${resolvedRegionId} 找到。`
              : `OpenStack 外部网络名称 ${externalNetworkName} 存在多个匹配，请指定 externalNetworkId。`,
          );
        }
        externalNetworkId = matched[0].id;
      }
    }

    const encryptedContainerRegistry = encryptContainerRegistryConfigSecrets(
      providerConfig.containerRegistry,
      existingProviderConfig?.containerRegistry,
      accountUid,
      encryptionKey,
    );
    resolvedProviderConfig = {
      ...providerConfig, projectId: validation.projectId,
      ...(resolvedProjectName ? { projectName: resolvedProjectName } : {}),
      ...(externalNetworkId ? { externalNetworkId } : {}),
      ...(externalNetworkName ? { externalNetworkName } : {}),
    };
    if (encryptedContainerRegistry) resolvedProviderConfig.containerRegistry = encryptedContainerRegistry;
    else delete resolvedProviderConfig.containerRegistry;
  } catch (error) {
    if (error instanceof OpenStackRequestError) throw new BadRequestException(`OpenStack 账号校验失败（${error.code}），请检查 Keystone 端点、凭据与网络连通性。`);
    throw error;
  }

  return {
    accountUid,
    resolvedProjectName,
    buildContextData: (cloudWorkspaceId: string) => ({
      provider: 'openstack' as const,
      accountUid,
      regionId: resolvedRegionId,
      cloudWorkspaceId,
      zoneId: resolvedZoneId,
      accessKeyId,
      accessKeySecret: encryptCloudCredential(accessKeySecret, { provider: 'openstack', accountUid, regionId: resolvedRegionId, accessKeyId }, encryptionKey),
      displayName: `OpenStack ${resolvedProjectName || accountUid} · ${resolvedRegionId}`,
      isActive: false,
      status: 'ready' as const,
      imageImportBucket: '',
      providerConfig: resolvedProviderConfig as Prisma.InputJsonValue,
      bucketStatus: 'unconfigured',
      lastError: null,
      lastVerifiedAt: new Date(),
    }),
  };
}

export async function testOpenStackConnectionOp(input: OpenStackConnectionTestDto) {
  const { accessKeyId, accessKeySecret, providerConfig } = parseExplicitOpenStackCredentials(input, '请提供有效的 OpenStack 凭据以测试连通性。');
  try {
    const result = await new OpenStackClient({ ...providerConfig, accessKeyId, accessKeySecret, regionId: input.regionId?.trim() || undefined }).validateCredentials();
    return { ok: true as const, provider: 'openstack' as const, ...result };
  } catch (error) {
    if (error instanceof OpenStackRequestError) throw new BadRequestException(`OpenStack 连通性测试失败（${error.code}），请检查 Keystone 端点、凭据与网络连通性。`);
    throw error;
  }
}

export async function testSavedOpenStackConnectionOp(host: OpenStackContextsHost, contextId: string) {
  const context = await requireOpenStackContext(host, contextId);
  try {
    const result = await createOpenStackClientFromCredentials(context).validateCredentials();
    return { ok: true as const, provider: 'openstack' as const, cloudAccountContextId: context.id, ...result };
  } catch (error) {
    if (error instanceof OpenStackRequestError) throw new BadRequestException(`OpenStack 连通性测试失败（${error.code}），请检查 Keystone 端点、凭据与网络连通性。`);
    throw error;
  }
}

export async function testOpenStackRegistryConnectionOp(prisma: PrismaService, input: OpenStackRegistryTestDto, options?: { fetchImpl?: typeof fetch }) {
  let sanitized;
  try { sanitized = sanitizeOpenStackContainerRegistryConfig(input?.containerRegistry); }
  catch (error) { throw new BadRequestException(error instanceof Error ? error.message : '容器镜像仓库配置无效。'); }
  if (!sanitized?.url) throw new BadRequestException('请先填写容器镜像仓库地址（URL）。');

  let password = sanitized.password;
  if (!password && (input.cloudAccountContextId || input.cloudWorkspaceId)) {
    let existingRow: { provider: string; accountUid: string; status: string; cloudWorkspaceId: string | null; providerConfig: Prisma.JsonValue | null } | null = null;
    let workspaceArchived = false;
    if (input.cloudAccountContextId) {
      existingRow = await prisma.cloudAccountContext.findUnique({
        where: { id: input.cloudAccountContextId },
        select: { provider: true, accountUid: true, status: true, cloudWorkspaceId: true, providerConfig: true },
      });
      if (existingRow?.cloudWorkspaceId) {
        workspaceArchived = Boolean((await prisma.cloudWorkspace.findUnique({ where: { id: existingRow.cloudWorkspaceId }, select: { archivedAt: true } }))?.archivedAt);
      }
    } else if (input.cloudWorkspaceId) {
      const space = await prisma.cloudWorkspace.findUnique({
        where: { id: input.cloudWorkspaceId },
        select: { id: true, provider: true, archivedAt: true, activeCloudAccountContextId: true },
      });
      workspaceArchived = Boolean(space?.archivedAt);
      if (space?.provider === 'openstack' && !workspaceArchived) {
        existingRow = await prisma.cloudAccountContext.findFirst({
          where: { cloudWorkspaceId: space.id, provider: 'openstack', ...(space.activeCloudAccountContextId ? { id: space.activeCloudAccountContextId } : {}) },
          orderBy: { updatedAt: 'desc' },
          select: { provider: true, accountUid: true, status: true, cloudWorkspaceId: true, providerConfig: true },
        });
      }
    }
    if (
      !workspaceArchived &&
      existingRow?.provider === 'openstack' &&
      existingRow.status !== 'disabled' &&
      existingRow.providerConfig &&
      typeof existingRow.providerConfig === 'object' &&
      !Array.isArray(existingRow.providerConfig)
    ) {
      const storedReg = (existingRow.providerConfig as OpenStackProviderConfig).containerRegistry;
      if (storedReg?.encryptedPassword && storedReg.url) {
        if (!isSameRegistryOrigin(sanitized.url, storedReg.url)) throw new BadRequestException('修改容器镜像仓库地址后请重新输入密码。');
        password = decryptContainerRegistryPassword(storedReg, existingRow.accountUid);
      }
    }
  }

  const type = sanitized.type ?? 'harbor';
  const client = new ContainerRegistryClient(
    {
      source: 'workspace', type, url: sanitized.url, pullHost: sanitized.pullHost || extractRegistryHostPort(sanitized.url) || '',
      ...(sanitized.project ? { project: sanitized.project } : {}),
      ...(sanitized.username ? { username: sanitized.username } : {}),
      ...(password ? { password } : {}),
      ...(sanitized.caCertPem ? { caCertPem: sanitized.caCertPem } : {}),
      insecureSkipVerify: Boolean(sanitized.insecureSkipVerify),
      ...(type === 'harbor' ? { harborUiUrl: sanitized.url } : {}),
    },
    { fetchImpl: options?.fetchImpl },
  );
  return client.testConnection();
}

export async function discoverOpenStackResourcesOp(host: OpenStackContextsHost, input: OpenStackDiscoverDto): Promise<OpenStackDiscoveryPayload> {
  let client: OpenStackClient;
  let preferredRegionId = input.regionId?.trim() || undefined;
  if (input.cloudAccountContextId) {
    const context = await requireOpenStackContext(host, input.cloudAccountContextId);
    preferredRegionId = preferredRegionId ?? context.regionId;
    client = createOpenStackClientFromCredentials(context, preferredRegionId);
  } else {
    const { accessKeyId, accessKeySecret, providerConfig } = parseExplicitOpenStackCredentials(input, '请提供 cloudAccountContextId 或有效的 OpenStack 凭据与 providerConfig。');
    client = new OpenStackClient({ ...providerConfig, accessKeyId, accessKeySecret, regionId: preferredRegionId });
  }
  try {
    const validation = await client.validateCredentials();
    const regions = await client.listRegions();
    const selectedRegionId = preferredRegionId || regions[0]?.id || discoveryRegion.openstack;
    if (preferredRegionId && regions.length > 0 && !regions.some((r) => r.id === preferredRegionId)) {
      throw new BadRequestException(`OpenStack 区域 ${preferredRegionId} 不在可用区域列表中。`);
    }
    const [availabilityZones, externalNetworks, flavors, computeLimits] = await Promise.all([
      client.listAvailabilityZones(selectedRegionId),
      client.listExternalNetworks(selectedRegionId),
      client.listFlavors(selectedRegionId),
      client.getComputeLimits(selectedRegionId).catch(() => undefined),
    ]);
    return {
      provider: 'openstack', accountUid: validation.accountUid, projectId: validation.projectId,
      ...(validation.projectName ? { projectName: validation.projectName } : {}),
      regions, selectedRegionId, availabilityZones, externalNetworks, flavors: sortOpenStackFlavors(flavors),
      ...(computeLimits ? { computeLimits } : {}),
      ...(validation.clockSkewSeconds !== undefined ? { clockSkewSeconds: validation.clockSkewSeconds } : {}),
      ...(validation.clockSkewWarning ? { clockSkewWarning: validation.clockSkewWarning } : {}),
    };
  } catch (error) {
    if (error instanceof OpenStackRequestError) throw new BadRequestException(`OpenStack 资源发现失败（${error.code}），请检查 Keystone 端点、凭据与对应服务权限。`);
    throw error;
  }
}

export async function listOpenStackRegionsOp(
  host: OpenStackContextsHost,
  contextId: string,
): Promise<{ provider: 'openstack'; cloudAccountContextId: string; regions: OpenStackRegion[] }> {
  const context = await requireOpenStackContext(host, contextId);
  try {
    return { provider: 'openstack', cloudAccountContextId: context.id, regions: await createOpenStackClientFromCredentials(context).listRegions() };
  } catch (error) {
    if (error instanceof OpenStackRequestError) throw new BadRequestException(`OpenStack 区域查询失败（${error.code}）。`);
    throw error;
  }
}

export function listOpenStackAvailabilityZonesOp(
  host: OpenStackContextsHost,
  contextId: string,
  regionId?: string,
): Promise<{ provider: 'openstack'; cloudAccountContextId: string; regionId: string; availabilityZones: OpenStackAvailabilityZone[] }> {
  return runOpenStackCatalogRead(host, contextId, regionId, '可用区', async (client, targetRegion, context) => ({
    provider: 'openstack', cloudAccountContextId: context.id, regionId: targetRegion, availabilityZones: await client.listAvailabilityZones(targetRegion),
  }));
}

export function listOpenStackExternalNetworksOp(
  host: OpenStackContextsHost,
  contextId: string,
  regionId?: string,
): Promise<{ provider: 'openstack'; cloudAccountContextId: string; regionId: string; externalNetworks: OpenStackNetwork[] }> {
  return runOpenStackCatalogRead(host, contextId, regionId, '外部网络', async (client, targetRegion, context) => ({
    provider: 'openstack', cloudAccountContextId: context.id, regionId: targetRegion, externalNetworks: await client.listExternalNetworks(targetRegion),
  }));
}

export function listOpenStackFlavorsOp(
  host: OpenStackContextsHost,
  contextId: string,
  regionId?: string,
): Promise<{ provider: 'openstack'; cloudAccountContextId: string; regionId: string; flavors: OpenStackFlavor[] }> {
  return runOpenStackCatalogRead(host, contextId, regionId, '规格列表', async (client, targetRegion, context) => ({
    provider: 'openstack', cloudAccountContextId: context.id, regionId: targetRegion, flavors: sortOpenStackFlavors(await client.listFlavors(targetRegion)),
  }));
}

export async function listCurrentWorkspaceOpenStackFlavorsOp(
  host: OpenStackContextsHost,
  regionId?: string,
): Promise<{ provider: 'openstack'; regionId: string; flavors: OpenStackFlavor[] }> {
  const scope = getCurrentCloudWorkspaceScope();
  if (!scope || 'system' in scope) throw new ForbiddenException('Cloud workspace scope is required.');
  if (scope.provider !== 'openstack') throw new BadRequestException('当前工作空间不是 OpenStack 工作空间。');
  const contextId = await runInSystemCloudWorkspaceScope(async () => {
    const workspace = await host.prisma.cloudWorkspace.findUnique({
      where: { id: scope.cloudWorkspaceId },
      select: { id: true, provider: true, archivedAt: true, activeCloudAccountContextId: true },
    });
    if (!workspace || workspace.archivedAt || workspace.provider !== 'openstack') throw new BadRequestException('当前 OpenStack 工作空间不可用。');
    if (workspace.activeCloudAccountContextId) {
      const active = await host.prisma.cloudAccountContext.findFirst({
        where: { id: workspace.activeCloudAccountContextId, cloudWorkspaceId: workspace.id, provider: 'openstack', status: 'ready' },
        select: { id: true },
      });
      if (active) return active.id;
    }
    const fallback = await host.prisma.cloudAccountContext.findFirst({
      where: { cloudWorkspaceId: workspace.id, provider: 'openstack', status: 'ready' },
      orderBy: [{ updatedAt: 'desc' }, { createdAt: 'desc' }],
      select: { id: true },
    });
    if (!fallback) throw new BadRequestException('当前 OpenStack 工作空间尚未配置可用的云账号上下文。');
    return fallback.id;
  });
  const result = await host.listOpenStackFlavors(contextId, regionId);
  return { provider: result.provider, regionId: result.regionId, flavors: result.flavors };
}
