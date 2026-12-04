import { fetchPlatformAccounts, type AccountQuery } from './platform-accounts-api';

export const accountDirectoryPrefix = 'platform-account-directory:';
export function accountQueryKey(query: AccountQuery) {
  return JSON.stringify([query.view, query.search, query.status, query.roleKey, query.classId, query.workspaceId, query.page, query.pageSize]);
}
export async function readAccountDirectory(base: string, token: string, query: AccountQuery, signal?: AbortSignal) {
  return { ...await fetchPlatformAccounts(base, token, query, signal), queryKey: accountQueryKey(query) };
}
