import { ForbiddenException, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { getCurrentCloudWorkspaceScope } from '../auth/cloud-workspace-scope';
import { AcrCatalogService } from './acr-catalog.service';
import { OpenStackContainerImagesService } from './openstack-container-images.service';
import { PrismaService } from '../database/prisma.service';
import type { SessionUserProfile } from '../auth/admin-auth.types';

const publicFields = { id: true, sourceId: true, displayName: true, creator: true, referenceStatus: true, createdAt: true } as const;

@Injectable()
export class PlatformContainerImagesService {
  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly acr?: AcrCatalogService,
    @Optional() private readonly openStackContainerImages?: OpenStackContainerImagesService,
  ) {}

  async list(actor?: SessionUserProfile) {
    const scope = getCurrentCloudWorkspaceScope();
    if (!scope || 'system' in scope) throw new ForbiddenException('Cloud workspace scope is required');
    if (scope.provider === 'openstack' && this.openStackContainerImages) {
      const result = await this.openStackContainerImages.list(actor);
      return {
        items: result.items.map((item) => ({
          id: item.id,
          sourceId: 0,
          displayName: item.displayName,
          creator: item.ownerUserId,
          referenceStatus: 'ready',
          createdAt: item.createdAt,
          imageReference: item.imageReference,
          repository: item.repository,
          tag: item.tag,
          digest: item.digest,
          registryUrl: item.registryUrl,
        })),
      };
    }
    const match = this.acr?.matcher();
    if (!match) return { items: await this.prisma.platformContainerImage.findMany({ select: publicFields, orderBy: { createdAt: 'desc' } }) };
    const assets = await this.prisma.platformContainerImage.findMany({ select: { ...publicFields, imageReference: true }, orderBy: { createdAt: 'desc' } });
    return { items: assets.map(({ imageReference, ...asset }) => ({ ...asset, acrMatch: match(imageReference) })) };
  }

  private writableWorkspace() {
    const scope = getCurrentCloudWorkspaceScope();
    if (!scope || 'system' in scope || scope.isReadOnly) throw new ForbiddenException('当前工作空间不可写。');
    return scope.cloudWorkspaceId;
  }

  async remove(id: string, currentUser: SessionUserProfile) {
    if (currentUser.role !== 'admin') throw new ForbiddenException('Admin access required');
    this.writableWorkspace();
    const result = await this.prisma.platformContainerImage.deleteMany({ where: { id } });
    if (!result.count) throw new NotFoundException('容器镜像资产不存在。');
    return { removed: true, id };
  }
}
