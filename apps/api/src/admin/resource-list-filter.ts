import { BadRequestException } from '@nestjs/common';

export type ResourceListFilterInput = { creator?: string; id?: string };

export function resourceListFilter(input: ResourceListFilterInput = {}, actorId?: string) {
  if (input.creator !== undefined && (input.creator !== 'me' || !actorId)) throw new BadRequestException('只能筛选当前账号创建的资源，请重新打开页面。');
  if (input.id !== undefined && (typeof input.id !== 'string' || !input.id.trim() || input.id.length > 192)) throw new BadRequestException('资源编号无效，请重新打开对应资源。');
  return { creatorUserId: input.creator === 'me' ? actorId : undefined, id: input.id };
}
