import { BadRequestException, ForbiddenException } from '@nestjs/common';
import type { RangeInstanceRecord } from './admin-record.types';
import type { PrismaDb } from '../database/admin-transactions.service';
import { listRangeInstanceTeachingContextsQuery } from '../database/admin-queries';
import { resourceListFilter, type ResourceListFilterInput } from './resource-list-filter';

export type InstanceListFilterInput = ResourceListFilterInput & { source?: string; historyJobs?: boolean };

export function instanceListFilter(input: InstanceListFilterInput, actorId?: string) {
  const source = input.source ?? 'all';
  if (source !== 'all' && source !== 'private' && source !== 'class') {
    throw new BadRequestException('source must be all, private or class');
  }
  return { ...resourceListFilter(input, actorId), source };
}

type InstanceOrigin = Pick<RangeInstanceRecord, 'teachingAttemptId' | 'teachingPaperItemId'>;

export function instanceListSource(instance: InstanceOrigin) {
  if (instance.teachingAttemptId && instance.teachingPaperItemId) return 'class';
  if (instance.teachingAttemptId == null && instance.teachingPaperItemId == null) return 'private';
  return 'unknown';
}

export function isTeachingRange(instance: InstanceOrigin & Pick<RangeInstanceRecord, 'instanceMode'>) {
  return instance.instanceMode === 'range' && instanceListSource(instance) !== 'private';
}

export function assertPrivateInstanceUse(instance: InstanceOrigin, action: string) {
  if (instanceListSource(instance) !== 'private') throw new ForbiddenException(`班级或来源不明的实例不能${action}。`);
}

export async function instanceTeachingContexts(prisma: PrismaDb, instances: (InstanceOrigin & { id: string })[], allowed: boolean) {
  const ids = allowed ? instances.filter(instance => instanceListSource(instance) === 'class').map(instance => instance.id) : [];
  const contexts = ids.length ? await listRangeInstanceTeachingContextsQuery(prisma, ids) : [];
  return new Map(contexts.map(({ id, ...context }) => [id, context]));
}
