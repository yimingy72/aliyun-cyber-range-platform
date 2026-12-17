import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';

import { getCurrentCloudWorkspaceScope } from '../auth/cloud-workspace-scope';
import {
  formatPullableImageReference,
  resolveRegistryApiUrl,
  resolveRegistryPullHost,
  rewritePrivateRegistryImageRef,
} from '../container-runtime/registry-endpoint';
import { PrismaService } from '../database/prisma.service';
import type { SessionUserProfile } from './admin-user-auth';
import { normalizeOpenStackAuthUrl } from './openstack-types';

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

function resolveDefaultRegistryUrl(): string {
  return normalizeOpenStackAuthUrl(resolveRegistryApiUrl());
}

/**
 * P0-9: Locks all outbound OCI Registry requests strictly to the platform's configured
 * built-in Registry origin so user-supplied URLs can never trigger SSRF or exfiltrate
 * OPENSTACK_REGISTRY_USERNAME:PASSWORD Basic Auth credentials.
 */
function resolveLockedRegistryUrl(requestedUrl?: string): string {
  const defaultUrl = resolveDefaultRegistryUrl();
  if (!requestedUrl?.trim()) {
    return defaultUrl;
  }
  const normalized = normalizeOpenStackAuthUrl(requestedUrl.trim());
  const defaultOrigin = new URL(defaultUrl).origin.toLowerCase();
  const requestedOrigin = new URL(normalized).origin.toLowerCase();
  if (requestedOrigin !== defaultOrigin) {
    throw new BadRequestException(
      `仅允许访问平台内置私有 Registry（${defaultOrigin}），禁止指定外部镜像仓库地址。`,
    );
  }
  return defaultUrl;
}

function validateOptionalDigest(rawDigest: string | undefined): string | null {
  const trimmed = rawDigest?.trim();
  if (!trimmed) return null;
  if (!SHA256_DIGEST_PATTERN.test(trimmed)) {
    throw new BadRequestException('容器镜像摘要（digest）格式无效，必须为 sha256:<64位小写十六进制>。');
  }
  return trimmed;
}

function buildRegistryAuthHeader(): string | undefined {
  const username = process.env.OPENSTACK_REGISTRY_USERNAME?.trim();
  const password = process.env.OPENSTACK_REGISTRY_PASSWORD;
  if (!username || !password) return undefined;
  return `Basic ${Buffer.from(`${username}:${password}`, 'utf8').toString('base64')}`;
}

function formatImageReference(registryUrl: string, repository: string, tag: string): string {
  return formatPullableImageReference(repository, tag, registryUrl);
}

@Injectable()
export class OpenStackContainerImagesService {
  constructor(private readonly prisma: PrismaService) {}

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
    const normalizedRows = rows.map((row) => ({
      ...row,
      imageReference: rewritePrivateRegistryImageRef(row.imageReference, {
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
    const registryUrl = resolveDefaultRegistryUrl();
    return {
      registryUrl,
      pullHost: resolveRegistryPullHost(registryUrl),
      items: filtered as OpenStackContainerImageRecord[],
    };
  }

  async register(
    input: RegisterOpenStackContainerImageInput,
    actor: SessionUserProfile,
  ): Promise<OpenStackContainerImageRecord> {
    const scope = this.requireOpenStackScope(true);
    const repository = String(input.repository ?? '').trim().toLowerCase();
    if (!REPO_PATTERN.test(repository) || repository.length > 255) {
      throw new BadRequestException('容器镜像仓库名（repository）格式无效，仅允许小写字母、数字、/、._-。');
    }
    const tag = String(input.tag ?? 'latest').trim();
    if (!TAG_PATTERN.test(tag)) {
      throw new BadRequestException('容器镜像标签（tag）格式无效。');
    }
    const registryUrl = resolveLockedRegistryUrl(input.registryUrl);
    const validatedDigest = validateOptionalDigest(input.digest);

    const isAdmin = actor.role === 'admin' || actor.isPlatformManager === true;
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
    const imageReference = formatImageReference(registryUrl, repository, tag);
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
        digest: validatedDigest,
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
        ...(validatedDigest ? { digest: validatedDigest } : {}),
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

    const registryUrl = resolveLockedRegistryUrl(options.registryUrl);
    const fetchFn = options.fetchImpl ?? globalThis.fetch;
    const authHeader = buildRegistryAuthHeader();
    const baseHeaders: Record<string, string> = {
      Accept: 'application/json',
      ...(authHeader ? { Authorization: authHeader } : {}),
    };

    const catalogResp = await fetchFn(`${registryUrl}/v2/_catalog?n=500`, {
      method: 'GET',
      headers: baseHeaders,
    });
    if (!catalogResp.ok) {
      throw new BadRequestException(
        `无法从内置私有 Registry (${registryUrl}) 获取镜像目录（HTTP ${catalogResp.status}）。`,
      );
    }
    const catalogJson = (await catalogResp.json()) as { repositories?: unknown };
    const repositories = Array.isArray(catalogJson?.repositories)
      ? catalogJson.repositories.filter(
          (repo): repo is string => typeof repo === 'string' && REPO_PATTERN.test(repo.trim()),
        )
      : [];

    const now = new Date();
    const syncedItems: OpenStackContainerImageRecord[] = [];

    for (const repo of repositories) {
      const tagsResp = await fetchFn(`${registryUrl}/v2/${repo}/tags/list`, {
        method: 'GET',
        headers: baseHeaders,
      });
      if (!tagsResp.ok) continue;
      const tagsJson = (await tagsResp.json()) as { tags?: unknown };
      const tags = Array.isArray(tagsJson?.tags)
        ? tagsJson.tags.filter((t): t is string => typeof t === 'string' && TAG_PATTERN.test(t.trim()))
        : [];

      for (const tag of tags) {
        let digest: string | null = null;
        let sizeBytes: string | null = null;
        try {
          const manifestResp = await fetchFn(`${registryUrl}/v2/${repo}/manifests/${encodeURIComponent(tag)}`, {
            method: 'HEAD',
            headers: {
              ...baseHeaders,
              Accept:
                'application/vnd.docker.distribution.manifest.v2+json, application/vnd.oci.image.manifest.v1+json',
            },
          });
          if (manifestResp.ok) {
            digest = manifestResp.headers.get('docker-content-digest')?.trim() || null;
            const len = manifestResp.headers.get('content-length')?.trim();
            if (len && /^\d+$/.test(len)) sizeBytes = len;
          }
        } catch {
          // Best-effort manifest HEAD metadata.
        }

        const imageReference = formatImageReference(registryUrl, repo, tag);
        const row = await this.prisma.openStackContainerImage.upsert({
          where: {
            cloudWorkspaceId_repository_tag: {
              cloudWorkspaceId: scope.cloudWorkspaceId,
              repository: repo,
              tag,
            },
          },
          create: {
            cloudWorkspaceId: scope.cloudWorkspaceId,
            registryUrl,
            repository: repo,
            tag,
            imageReference,
            digest,
            sizeBytes,
            displayName: `${repo}:${tag}`,
            sourceType: 'registry_sync',
            ownerUserId: actor.id,
            visibility: 'platform',
            lastSyncedAt: now,
          },
          update: {
            registryUrl,
            imageReference,
            ...(digest ? { digest } : {}),
            ...(sizeBytes ? { sizeBytes } : {}),
            lastSyncedAt: now,
          },
        });
        syncedItems.push(row as OpenStackContainerImageRecord);
      }
    }

    return {
      registryUrl,
      repositoriesScanned: repositories.length,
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

    let deletedFromRegistry = false;
    if (options.deleteFromRegistry && existing.digest) {
      const lockedRegistryUrl = resolveLockedRegistryUrl(existing.registryUrl);
      const validDigest = validateOptionalDigest(existing.digest);
      if (validDigest) {
        const fetchFn = options.fetchImpl ?? globalThis.fetch;
        const authHeader = buildRegistryAuthHeader();
        const resp = await fetchFn(
          `${lockedRegistryUrl}/v2/${existing.repository}/manifests/${encodeURIComponent(validDigest)}`,
          {
            method: 'DELETE',
            headers: authHeader ? { Authorization: authHeader } : undefined,
          },
        );
        deletedFromRegistry = resp.ok || resp.status === 404;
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
