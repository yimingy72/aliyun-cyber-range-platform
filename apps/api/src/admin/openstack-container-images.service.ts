import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';

import { getCurrentCloudWorkspaceScope } from '../auth/cloud-workspace-scope';
import {
  ContainerRegistryClient,
  resolveWorkspaceContainerRegistryConfig,
  type ResolvedContainerRegistryConfig,
} from '../container-runtime/container-registry-client';
import {
  formatPullableImageReference,
  resolveRegistryApiUrl,
  resolveRegistryPullHost,
  rewritePrivateRegistryImageRef,
} from '../container-runtime/registry-endpoint';
import { PrismaService } from '../database/prisma.service';
import type { SessionUserProfile } from './admin-user-auth';
import { normalizeOpenStackAuthUrl } from './openstack-types';
import { SystemConfigService } from './system-config.service';

export type OpenStackContainerImageRecord = {
  id: string;
  cloudWorkspaceId: string;
  registryUrl: string;
  repository: string;
  tag: string;
  imageReference: string;
  digest: string | null;
  sizeBytes: string | null;
  displayName: string;
  description: string | null;
  sourceType: string;
  ownerUserId: string | null;
  visibility: 'private' | 'platform';
  lastSyncedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

export type RegisterOpenStackContainerImageInput = {
  repository: string;
  tag?: string;
  displayName?: string;
  description?: string;
  registryUrl?: string;
  digest?: string;
  sizeBytes?: string | number;
  visibility?: 'private' | 'platform';
};

export type SyncOpenStackRegistryResult = {
  registryUrl: string;
  repositoriesScanned: number;
  syncedCount: number;
  items: OpenStackContainerImageRecord[];
};

const REPO_PATTERN = /^[a-z0-9]+(?:[._-][a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)*$/;
const TAG_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;
const SHA256_DIGEST_PATTERN = /^sha256:[a-f0-9]{64}$/;

/**
 * P0-9: Locks all outbound OCI Registry requests strictly to the active workspace's configured
 * Registry origin (or env fallback) so user-supplied URLs can never trigger SSRF or exfiltrate
 * stored Harbor/Registry credentials.
 */
function assertLockedRegistryOrigin(activeRegistryUrl: string, requestedUrl?: string): string {
  const normalizedDefault = normalizeOpenStackAuthUrl(activeRegistryUrl);
  if (!requestedUrl?.trim()) {
    return normalizedDefault;
  }
  const normalizedRequested = normalizeOpenStackAuthUrl(requestedUrl.trim());
  const defaultOrigin = new URL(normalizedDefault).origin.toLowerCase();
  const requestedOrigin = new URL(normalizedRequested).origin.toLowerCase();
  if (requestedOrigin !== defaultOrigin) {
    throw new BadRequestException(
      `仅允许访问当前工作空间配置的容器镜像仓库（${defaultOrigin}），禁止指定其他仓库地址。`,
    );
  }
  return normalizedDefault;
}

function validateOptionalDigest(rawDigest: string | undefined): string | null {
  const trimmed = rawDigest?.trim();
  if (!trimmed) return null;
  if (!SHA256_DIGEST_PATTERN.test(trimmed)) {
    throw new BadRequestException('容器镜像摘要（digest）格式无效，必须为 sha256:<64位小写十六进制>。');
  }
  return trimmed;
}

function formatImageReference(pullHost: string, registryUrl: string, repository: string, tag: string): string {
  if (pullHost) {
    return `${pullHost}/${repository}:${tag}`;
  }
  return formatPullableImageReference(repository, tag, registryUrl);
}

@Injectable()
export class OpenStackContainerImagesService {
  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly systemConfig?: SystemConfigService,
  ) {}

  private async resolveWorkspaceRegistry(requireConfigured = false): Promise<ResolvedContainerRegistryConfig> {
    if (this.systemConfig) {
      const account = await this.systemConfig.getExecutionAccountContext().catch(() => null);
      const resolved = resolveWorkspaceContainerRegistryConfig(account);
      if (resolved.source !== 'none') {
        return resolved;
      }
      if (requireConfigured) {
        throw new BadRequestException(
          '当前 OpenStack 账号尚未配置容器镜像仓库，请先在「基础配置 → OpenStack 云账号」中配置 Harbor 或 OCI 仓库地址。',
        );
      }
      return resolved;
    }

    // Legacy / unit-test fallback when SystemConfigService is not injected
    const envResolved = resolveWorkspaceContainerRegistryConfig(null);
    if (envResolved.source !== 'none') {
      return envResolved;
    }
    const defaultUrl = normalizeOpenStackAuthUrl(resolveRegistryApiUrl());
    return {
      source: 'env_fallback',
      type: 'oci_registry',
      url: defaultUrl,
      pullHost: resolveRegistryPullHost(defaultUrl),
      ...(process.env.OPENSTACK_REGISTRY_USERNAME?.trim()
        ? { username: process.env.OPENSTACK_REGISTRY_USERNAME.trim() }
        : {}),
      ...(process.env.OPENSTACK_REGISTRY_PASSWORD
        ? { password: process.env.OPENSTACK_REGISTRY_PASSWORD }
        : {}),
      insecureSkipVerify: false,
    };
  }

  private requireOpenStackScope(writable = false) {
    const scope = getCurrentCloudWorkspaceScope();
    if (!scope || 'system' in scope) {
      throw new ForbiddenException('Cloud workspace scope is required.');
    }
    if (scope.provider !== 'openstack') {
      throw new ConflictException('仅 OpenStack 工作空间支持内置私有 OCI Registry 容器镜像管理。');
    }
    if (writable && scope.isReadOnly) {
      throw new ForbiddenException('当前工作空间不可写。');
    }
    return scope;
  }

  async list(actor?: SessionUserProfile, query?: { search?: string }) {
    const scope = this.requireOpenStackScope(false);
    // P0-9 fail-closed: omitting actor MUST NEVER grant admin visibility; only return platform-visible images.
    const isAdmin = Boolean(actor && (actor.role === 'admin' || actor.isPlatformManager === true));
    const whereVisibility = isAdmin
      ? {}
      : actor?.id
        ? { OR: [{ visibility: 'platform' as const }, { ownerUserId: actor.id }] }
        : { visibility: 'platform' as const };
    const rows = await this.prisma.openStackContainerImage.findMany({
      where: {
        cloudWorkspaceId: scope.cloudWorkspaceId,
        ...whereVisibility,
      },
      orderBy: [{ updatedAt: 'desc' }, { createdAt: 'desc' }],
    });
    const registry = await this.resolveWorkspaceRegistry(false);
    const normalizedRows = rows.map((row) => ({
      ...row,
      imageReference: rewritePrivateRegistryImageRef(row.imageReference, {
        pullHost: registry.pullHost || undefined,
        internalRegistryUrls: [row.registryUrl],
      }),
    }));
    const search = query?.search?.trim().toLowerCase();
    const filtered = search
      ? normalizedRows.filter(
          (row) =>
            row.displayName.toLowerCase().includes(search) ||
            row.repository.toLowerCase().includes(search) ||
            row.tag.toLowerCase().includes(search) ||
            row.imageReference.toLowerCase().includes(search),
        )
      : normalizedRows;
    return {
      registryUrl: registry.url,
      pullHost: registry.pullHost,
      registryType: registry.type,
      harborUrl: registry.harborUiUrl ?? null,
      project: registry.project ?? null,
      configured: registry.source !== 'none',
      items: filtered as OpenStackContainerImageRecord[],
    };
  }

  async register(
    input: RegisterOpenStackContainerImageInput,
    actor: SessionUserProfile,
  ): Promise<OpenStackContainerImageRecord> {
    const scope = this.requireOpenStackScope(true);
    const rawRepo = String(input.repository ?? '').trim().toLowerCase();
    if (!REPO_PATTERN.test(rawRepo) || rawRepo.length > 255) {
      throw new BadRequestException('容器镜像仓库名（repository）格式无效，仅允许小写字母、数字、/、._-。');
    }
    const tag = String(input.tag ?? 'latest').trim();
    if (!TAG_PATTERN.test(tag)) {
      throw new BadRequestException('容器镜像标签（tag）格式无效。');
    }
    const registry = await this.resolveWorkspaceRegistry(true);
    const registryUrl = assertLockedRegistryOrigin(registry.url, input.registryUrl);
    const repository =
      registry.type === 'harbor' && registry.project && !rawRepo.includes('/')
        ? `${registry.project}/${rawRepo}`
        : rawRepo;
    const validatedDigest = validateOptionalDigest(input.digest);

    const isAdmin = actor.role === 'admin' || actor.isPlatformManager === true;
    // Only platform admins may record a manual digest; non-admin manual rows cannot supply forged digests.
    const storedDigest = isAdmin ? validatedDigest : null;
    const requestedVisibility = input.visibility ?? (isAdmin ? 'platform' : 'private');
    if (requestedVisibility === 'platform' && !isAdmin) {
      throw new ForbiddenException('仅平台管理员可将容器镜像发布为平台共享可见。');
    }

    // P0-9: Prevent cross-user or platform image hijacking/overwrite on existing (workspace, repository, tag).
    if (typeof this.prisma.openStackContainerImage?.findUnique === 'function') {
      const existing = await this.prisma.openStackContainerImage.findUnique({
        where: {
          cloudWorkspaceId_repository_tag: {
            cloudWorkspaceId: scope.cloudWorkspaceId,
            repository,
            tag,
          },
        },
      });
      if (existing && !isAdmin && (existing.ownerUserId !== actor.id || existing.visibility === 'platform')) {
        throw new ForbiddenException('无权覆写其他用户或平台共享的容器镜像记录。');
      }
    }

    const displayName = (input.displayName?.trim() || `${repository}:${tag}`).slice(0, 160);
    const description = input.description?.trim() ? input.description.trim().slice(0, 1000) : null;
    const imageReference = formatImageReference(registry.pullHost, registryUrl, repository, tag);
    const sizeBytes =
      input.sizeBytes !== undefined && input.sizeBytes !== null && String(input.sizeBytes).trim() !== ''
        ? String(input.sizeBytes).trim()
        : null;
    if (sizeBytes !== null && !/^\d+$/.test(sizeBytes)) {
      throw new BadRequestException('sizeBytes 必须为非负整数。');
    }

    const row = await this.prisma.openStackContainerImage.upsert({
      where: {
        cloudWorkspaceId_repository_tag: {
          cloudWorkspaceId: scope.cloudWorkspaceId,
          repository,
          tag,
        },
      },
      create: {
        cloudWorkspaceId: scope.cloudWorkspaceId,
        registryUrl,
        repository,
        tag,
        imageReference,
        digest: storedDigest,
        sizeBytes,
        displayName,
        description,
        sourceType: 'manual',
        ownerUserId: actor.id,
        visibility: requestedVisibility,
      },
      update: {
        registryUrl,
        imageReference,
        displayName,
        description,
        ...(storedDigest ? { digest: storedDigest } : {}),
        ...(sizeBytes !== null ? { sizeBytes } : {}),
        visibility: requestedVisibility,
      },
    });
    return row as OpenStackContainerImageRecord;
  }

  async syncFromRegistry(
    actor: SessionUserProfile,
    options: { registryUrl?: string; fetchImpl?: typeof fetch } = {},
  ): Promise<SyncOpenStackRegistryResult> {
    const scope = this.requireOpenStackScope(true);
    if (actor.role !== 'admin' && actor.isPlatformManager !== true) {
      throw new ForbiddenException('仅平台管理员可以同步内置私有 OCI Registry 容器镜像目录。');
    }

    const registry = await this.resolveWorkspaceRegistry(true);
    const registryUrl = assertLockedRegistryOrigin(registry.url, options.registryUrl);
    const client = new ContainerRegistryClient(
      { ...registry, url: registryUrl },
      { fetchImpl: options.fetchImpl },
    );
    const catalog = await client.listCatalogImages();

    const now = new Date();
    const syncedItems: OpenStackContainerImageRecord[] = [];

    for (const item of catalog.images) {
      const imageReference = formatImageReference(registry.pullHost, registryUrl, item.repository, item.tag);
      const row = await this.prisma.openStackContainerImage.upsert({
        where: {
          cloudWorkspaceId_repository_tag: {
            cloudWorkspaceId: scope.cloudWorkspaceId,
            repository: item.repository,
            tag: item.tag,
          },
        },
        create: {
          cloudWorkspaceId: scope.cloudWorkspaceId,
          registryUrl,
          repository: item.repository,
          tag: item.tag,
          imageReference,
          digest: item.digest,
          sizeBytes: item.sizeBytes,
          displayName: `${item.repository}:${item.tag}`,
          sourceType: 'registry_sync',
          ownerUserId: actor.id,
          visibility: 'platform',
          lastSyncedAt: now,
        },
        update: {
          registryUrl,
          imageReference,
          ...(item.digest ? { digest: item.digest } : {}),
          ...(item.sizeBytes ? { sizeBytes: item.sizeBytes } : {}),
          lastSyncedAt: now,
        },
      });
      syncedItems.push(row as OpenStackContainerImageRecord);
    }

    return {
      registryUrl,
      repositoriesScanned: catalog.repositoriesScanned,
      syncedCount: syncedItems.length,
      items: syncedItems,
    };
  }

  async remove(
    id: string,
    actor: SessionUserProfile,
    options: { deleteFromRegistry?: boolean; fetchImpl?: typeof fetch } = {},
  ) {
    const scope = this.requireOpenStackScope(true);
    const existing = await this.prisma.openStackContainerImage.findFirst({
      where: { id, cloudWorkspaceId: scope.cloudWorkspaceId },
    });
    if (!existing) {
      throw new NotFoundException('OpenStack 容器镜像记录不存在。');
    }
    const isAdmin = actor.role === 'admin' || actor.isPlatformManager === true;
    if (!isAdmin && existing.ownerUserId !== actor.id) {
      throw new ForbiddenException('无权删除其他用户创建的容器镜像记录。');
    }
    if (options.deleteFromRegistry && !isAdmin) {
      throw new ForbiddenException('仅平台管理员可以从镜像仓库中删除容器镜像。');
    }

    let deletedFromRegistry = false;
    if (options.deleteFromRegistry && existing.digest && existing.sourceType !== 'manual') {
      const registry = await this.resolveWorkspaceRegistry(true);
      const lockedRegistryUrl = assertLockedRegistryOrigin(registry.url, existing.registryUrl);
      const validDigest = validateOptionalDigest(existing.digest);
      if (validDigest) {
        let hasOtherDigestRef = false;
        if (typeof this.prisma.openStackContainerImage?.findMany === 'function') {
          const candidates = await this.prisma.openStackContainerImage.findMany({
            where: {
              cloudWorkspaceId: scope.cloudWorkspaceId,
              repository: existing.repository,
              digest: validDigest,
              id: { not: existing.id },
            },
            select: { id: true, cloudWorkspaceId: true, repository: true, digest: true },
          });
          hasOtherDigestRef = candidates.some(
            (row) =>
              row.id !== existing.id &&
              row.cloudWorkspaceId === scope.cloudWorkspaceId &&
              row.repository === existing.repository &&
              row.digest === validDigest,
          );
        }
        if (!hasOtherDigestRef) {
          const client = new ContainerRegistryClient(
            { ...registry, url: lockedRegistryUrl },
            { fetchImpl: options.fetchImpl },
          );
          deletedFromRegistry = await client.deleteManifest(existing.repository, validDigest);
        }
      }
    }

    await this.prisma.openStackContainerImage.deleteMany({
      where: { id: existing.id, cloudWorkspaceId: scope.cloudWorkspaceId },
    });

    return {
      removed: true,
      id: existing.id,
      imageReference: existing.imageReference,
      deletedFromRegistry,
    };
  }
}
