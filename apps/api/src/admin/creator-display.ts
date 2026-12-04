import type { AdminRepository } from './admin.repository';

type Creator = { creatorUserId?: string | null };
type CreatorDirectory = Pick<AdminRepository, 'listCreatorUsernames'>;

export async function loadCreatorDisplay(repository: CreatorDirectory, records: Creator[]) {
  const ids = [...new Set(records.flatMap(record => record.creatorUserId ? [record.creatorUserId] : []))];
  const users = ids.length ? await repository.listCreatorUsernames(ids) : [];
  const usernames = new Map(users.map(user => [user.id, user.username]));
  return <T extends Creator>(record: T) => ({ ...record, createdBy: (record.creatorUserId && usernames.get(record.creatorUserId)) || '未记录' });
}

export async function attachCreatedByUsernames<T extends Creator>(repository: CreatorDirectory, records: T[]) {
  return records.map(await loadCreatorDisplay(repository, records));
}
