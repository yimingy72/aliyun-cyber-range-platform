import type { AdminRepository } from './admin.repository';

export const UNKNOWN_CREATOR_DISPLAY = '未记录';

export type CreatorRecord = {
  creatorUserId?: string | null;
  ownerUserId?: string | null;
  createdBy?: string | null;
};

type CreatorDirectory = Pick<AdminRepository, 'listCreatorUsernames'>;

export function normalizeCreatorDisplayName(value?: string | null): string | null {
  const trimmed = value?.trim();
  return trimmed && trimmed !== UNKNOWN_CREATOR_DISPLAY ? trimmed : null;
}

export function resolveCreatorDisplay(record: CreatorRecord, usernames: ReadonlyMap<string, string>): string {
  const creatorUsername = record.creatorUserId ? normalizeCreatorDisplayName(usernames.get(record.creatorUserId)) : null;
  if (creatorUsername) return creatorUsername;
  const ownerUsername = record.ownerUserId ? normalizeCreatorDisplayName(usernames.get(record.ownerUserId)) : null;
  if (ownerUsername) return ownerUsername;
  return normalizeCreatorDisplayName(record.createdBy) ?? UNKNOWN_CREATOR_DISPLAY;
}

export function matchesCreatorFilter(
  record: Pick<CreatorRecord, 'creatorUserId' | 'ownerUserId'>,
  creatorUserId?: string,
): boolean {
  if (!creatorUserId) return true;
  if (record.creatorUserId) return record.creatorUserId === creatorUserId;
  return record.ownerUserId === creatorUserId;
}

export async function loadCreatorDisplay(repository: CreatorDirectory, records: CreatorRecord[]) {
  const ids = [...new Set(records.flatMap(record => [
    ...(record.creatorUserId ? [record.creatorUserId] : []),
    ...(record.ownerUserId ? [record.ownerUserId] : []),
  ]))];
  const users = ids.length ? await repository.listCreatorUsernames(ids) : [];
  const usernames = new Map(users.map(user => [user.id, user.username]));
  return <T extends CreatorRecord>(record: T): Omit<T, 'createdBy'> & { createdBy: string } => ({
    ...record,
    createdBy: resolveCreatorDisplay(record, usernames),
  });
}

export async function attachCreatedByUsernames<T extends CreatorRecord>(
  repository: CreatorDirectory,
  records: T[],
): Promise<Array<Omit<T, 'createdBy'> & { createdBy: string }>> {
  return records.map(await loadCreatorDisplay(repository, records));
}
