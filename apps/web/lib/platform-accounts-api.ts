import { createAdminHeaders, readJson } from './admin-api';
import type { CloudWorkspaceView } from './admin-types';
import { readCloudWorkspaceSelection } from './cloud-workspace-selection';

export type RoleScope = 'platform' | 'workspace' | 'class';
export type PlatformRole = {
  id: string;
  key: string;
  name: string;
  description: string;
  preset: boolean;
  revision: number;
  permissions: string[];
  availableScopes: RoleScope[];
  assignmentCount: number;
  memberCount?: number;
};
export type PermissionItem = { key: string; label: string; customizable: boolean; availableScopes: RoleScope[] };
export type AccountRoleInput = { roleKey: string; scopeType: RoleScope; scopeId: string; expectedRevision?: number };
export type AccountPermissionOverride = { id?: string; permission: string; effect: 'grant' | 'deny'; scopeType?: RoleScope; scopeId?: string };
export type AccountAssignment = AccountRoleInput & {
  id: string;
  userId: string;
  status: string;
  role: PlatformRole;
  user?: { id: string; loginUsername: string; displayName: string | null };
};
export type AccountClass = { id: string; name: string; code?: string; relation?: string; cloudWorkspaceId?: string | null; expiresAt?: string | null };
export type AccountSync = { status: string; message?: string | null; lastError?: string | null; updatedAt?: string | null };
export type IdentityOperation = {
  id: string;
  userId?: string | null;
  kind?: string;
  action?: string;
  status: string;
  stage?: string | null;
  message?: string | null;
  errorMessage?: string | null;
  errorCode?: string | null;
  retryable: boolean;
  requiresReview: boolean;
  affectedClasses: { id: string; name: string }[];
  allowedActions: Array<'retry' | 'reconcile' | 'credential'>;
  reconciliation: {
    subject: string | null; username: string | null; cloudWorkspaceId: string | null;
    roles: AccountRoleInput[]; status: 'active' | 'disabled' | null; expectedUpdatedAt: string;
  };
  credentialAvailable?: boolean;
  credentialExpiresAt?: string | null;
  passwordSetAt?: string | null;
  credentialState?: string;
  createdAt?: string;
  updatedAt?: string;
};
export type PlatformAccount = {
  id: string;
  loginUsername: string;
  displayName: string | null;
  status: 'active' | 'disabled';
  accessIssue?: string | null;
  canChangeStatus?: boolean;
  learnerActions?: { viewPassword: boolean; delete: boolean };
  accountLifecycle: 'staff' | 'class_managed' | 'legacy_review';
  cloudWorkspaceId: string | null;
  cloudWorkspace?: Pick<CloudWorkspaceView, 'id' | 'displayName' | 'provider'> | null;
  assignments: AccountAssignment[];
  permissionOverrides?: AccountPermissionOverride[];
  effectivePermissions?: string[];
  classes: AccountClass[];
  createdAt: string;
  updatedAt?: string;
  version?: number;
  sync?: AccountSync | null;
  learnerLogin?: { username: string; classId: string; classCode: string };
};
export type PlatformAccountDetail = PlatformAccount & {
  modules: string[];
  operations: IdentityOperation[];
  lastAudit: PlatformAudit[];
  oidcSubject?: string | null;
  oidcIssuer?: string | null;
  availableClasses: { id: string; name: string; code: string }[];
  accessBlockReasons: string[];
  lifecycleReviewReason?: string | null;
};
export type PageResult<T> = { items: T[]; total: number; page: number; pageSize: number };
export type PlatformAccountView = 'platform' | 'learners';
export type PlatformAccountScope = { view: PlatformAccountView | 'directory'; workspaceId?: string };
export type AccountQuery = { view?: PlatformAccountView; search?: string; status?: string; roleKey?: string; classId?: string; workspaceId?: string; lifecycle?: string; page: number; pageSize: number };
export type IdentityPreview = { subject: string; issuer: string; username: string; displayName: string | null; enabled: boolean; managedUserId?: string | null };
export type AccountPasswordRecord = { operationId: string; userId: string; username: string; password: string; passwordSetAt: string | null; passwordMeaning: 'platform_last_set'; classId?: string; classCode?: string; className?: string };
export type AccountCredential = AccountPasswordRecord;
export type PlatformAudit = {
  id: string;
  createdAt: string;
  actorUserId?: string | null;
  actor?: { loginUsername?: string; displayName?: string | null } | null;
  action: string;
  targetType?: string;
  targetKind?: string;
  targetName?: string | null;
  targetId: string;
  target?: { loginUsername?: string; displayName?: string | null } | null;
  result?: string;
  details?: Record<string, unknown> | null;
};
export type RoleImpact = { id: string; scopeType: RoleScope; scopeId: string; user: { id: string; loginUsername: string; displayName: string | null; status: string } };
export type RoleDeletionImpact = PageResult<{ id: string; loginUsername: string | null; displayName: string | null; scopeLabels?: string[] }> & {
  revision: number;
  impactToken: string;
  blockedReason?: string | null;
};

async function request<T>(base: string, token: string, path: string, init: RequestInit = {}, signal?: AbortSignal, workspaceId?: string) {
  const scoped = path.startsWith('identity/accounts') || path.startsWith('identity/operations') || path.startsWith('authorization/assignments');
  const current = workspaceId ?? (scoped ? readCloudWorkspaceSelection() : null);
  return readJson<T>(await fetch(`${base}/admin/${path}`, { ...init, signal, headers: createAdminHeaders(token, current) }));
}
function queryString(query: Record<string, string | number | undefined>) {
  const params = new URLSearchParams();
  Object.entries(query).forEach(([key, value]) => { if (value !== undefined && value !== '') params.set(key, String(value)); });
  return params.toString();
}
function post<T>(base: string, token: string, path: string, body: unknown, signal?: AbortSignal, workspaceId?: string) {
  return request<T>(base, token, path, { method: 'POST', body: JSON.stringify(body) }, signal, workspaceId);
}

export function fetchPlatformAccounts(base: string, token: string, query: AccountQuery, signal?: AbortSignal) {
  return request<PageResult<PlatformAccount>>(base, token, `identity/accounts?${queryString(query)}`, {}, signal, query.workspaceId);
}
export function fetchPlatformLearnerClasses(base: string, token: string, workspaceId: string, signal: AbortSignal) {
  return request<{ id: string; name: string; code: string }[]>(base, token, 'identity/accounts/filters/classes', {}, signal, workspaceId);
}
export function fetchPlatformAccount(base: string, token: string, id: string, signal?: AbortSignal, scope?: PlatformAccountScope) {
  return request<PlatformAccountDetail>(base, token, `identity/accounts/${encodeURIComponent(id)}${scope ? `?${queryString(scope)}` : ''}`, {}, signal);
}
export function deletePlatformRole(base: string, token: string, id: string, expectedRevision: number, signal?: AbortSignal,
  options?: { impactToken?: string; workspaceId?: string }) {
  const impactToken = options?.impactToken;
  return request<{ id: string; deleted: boolean }>(base, token,
    `authorization/roles/${encodeURIComponent(id)}?${queryString({ expectedRevision, force: impactToken ? 'true' : undefined, impactToken })}`,
    { method: 'DELETE' }, signal, options?.workspaceId);
}
export function createPlatformAccount(base: string, token: string, input: { operationId: string; username: string; displayName: string; password?: string; cloudWorkspaceId?: string; roles: AccountRoleInput[] }, signal?: AbortSignal, workspaceId?: string) {
  return post<IdentityOperation>(base, token, 'identity/accounts', input, signal, workspaceId);
}
export function previewPlatformIdentity(base: string, token: string, subject: string, signal?: AbortSignal) {
  return request<IdentityPreview>(base, token, `identity/accounts/adopt/preview?${queryString({ subject })}`, {}, signal);
}
export function adoptPlatformAccount(base: string, token: string, input: { operationId: string; subject: string; cloudWorkspaceId?: string; roles: AccountRoleInput[] }, signal?: AbortSignal, workspaceId?: string) {
  return post<IdentityOperation>(base, token, 'identity/accounts/adopt', input, signal, workspaceId);
}
export function updatePlatformAccount(base: string, token: string, id: string, input: { username?: string; displayName: string; expectedVersion?: number; operationId: string }, signal?: AbortSignal) {
  return request<PlatformAccountDetail>(base, token, `identity/accounts/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(input) }, signal);
}
export function deletePlatformAccount(base: string, token: string, id: string, signal?: AbortSignal) {
  return request<{ id: string; deleted: boolean }>(base, token, `identity/accounts/${encodeURIComponent(id)}`, { method: 'DELETE' }, signal);
}
export function updatePlatformAccountAccess(base: string, token: string, id: string, input: {
  roles?: AccountRoleInput[];
  permissionOverrides?: Array<{ permission: string; effect: 'grant' | 'deny' }>;
}, signal?: AbortSignal) {
  return request<{
    userId: string;
    roles: AccountRoleInput[];
    permissionOverrides: AccountPermissionOverride[];
    effectivePermissions: string[];
  }>(base, token, `authorization/accounts/${encodeURIComponent(id)}/access`, { method: 'PUT', body: JSON.stringify(input) }, signal);
}
export function setPlatformAccountStatus(base: string, token: string, id: string, input: { operationId: string; status: 'active' | 'disabled'; confirmExternalDisabled?: boolean }, signal?: AbortSignal) {
  return post<IdentityOperation>(base, token, `identity/accounts/${encodeURIComponent(id)}/status`, input, signal);
}
export function resetPlatformAccountPassword(base: string, token: string, id: string, input: { operationId: string; password?: string }, signal?: AbortSignal) {
  return post<IdentityOperation>(base, token, `identity/accounts/${encodeURIComponent(id)}/password`, input, signal);
}
export function fetchIdentityOperation(base: string, token: string, id: string, signal?: AbortSignal) {
  return request<IdentityOperation>(base, token, `identity/operations/${encodeURIComponent(id)}`, {}, signal);
}
export function retryIdentityOperation(base: string, token: string, id: string, signal?: AbortSignal) {
  return post<IdentityOperation>(base, token, `identity/operations/${encodeURIComponent(id)}/retry`, {}, signal);
}
export function reconcileIdentityOperation(base: string, token: string, id: string, input: { expectedUpdatedAt: string; subject?: string; confirmExternalDisabled?: boolean; roles?: AccountRoleInput[] }, signal?: AbortSignal) {
  return post<IdentityOperation>(base, token, `identity/operations/${encodeURIComponent(id)}/reconcile`, input, signal);
}
export function claimIdentityCredential(base: string, token: string, id: string, signal?: AbortSignal) {
  return request<AccountCredential>(base, token, `identity/operations/${encodeURIComponent(id)}/credential`, { method: 'POST', cache: 'no-store', body: '{}' }, signal);
}
export function fetchPlatformAudit(base: string, token: string, query: { search?: string; target?: string; action?: string; from?: string; to?: string; page: number; pageSize: number }, signal?: AbortSignal) {
  return request<PageResult<PlatformAudit>>(base, token, `identity/audit?${queryString(query)}`, {}, signal);
}
export function fetchPlatformRoles(base: string, token: string, signal?: AbortSignal) {
  return request<PlatformRole[]>(base, token, 'authorization/roles', {}, signal);
}
export type RoleQuery = { search?: string; type?: 'all' | 'preset' | 'custom'; page: number; pageSize: number };
export function fetchPlatformRolesPage(base: string, token: string, query: RoleQuery, signal?: AbortSignal) {
  return request<PageResult<PlatformRole>>(base, token, `authorization/roles?${queryString(query)}`, {}, signal);
}
export function fetchPlatformRole(base: string, token: string, id: string, signal?: AbortSignal) {
  return request<PlatformRole>(base, token, `authorization/roles/${encodeURIComponent(id)}`, {}, signal);
}
export const permissionCatalogCacheKey = 'platform:permission-catalog';

export function fetchPermissionCatalog(base: string, token: string, signal?: AbortSignal) {
  return request<PermissionItem[]>(base, token, 'authorization/permissions', {}, signal).then(items => items.map(item => ({
    ...item, label: item.label.replace('同空间公开', '已公开的').replace('固定空间的', '授权范围内的').replace('授权空间内', '授权范围内'),
  })));
}
export function fetchRoleAssignments(base: string, token: string, signal?: AbortSignal) {
  return request<AccountAssignment[]>(base, token, 'authorization/assignments', {}, signal);
}
export function fetchRoleImpact(base: string, token: string, id: string, page = 1, signal?: AbortSignal) {
  return request<PageResult<RoleImpact> & { revision: number }>(base, token, `authorization/roles/${encodeURIComponent(id)}/impact?page=${page}&pageSize=20`, {}, signal);
}
export function fetchRoleDeletionImpact(base: string, token: string, id: string, page: number, signal: AbortSignal, workspaceId?: string) {
  return request<RoleDeletionImpact>(base, token, `authorization/roles/${encodeURIComponent(id)}/deletion-impact?page=${page}&pageSize=20`,
    { cache: 'no-store' }, signal, workspaceId);
}
export function savePlatformRole(base: string, token: string, id: string | null, input: { name: string; description?: string; permissions: string[]; expectedVersion?: number; operationId?: string }, signal?: AbortSignal) {
  return request<{ id: string }>(base, token, `authorization/roles${id ? `/${encodeURIComponent(id)}` : ''}`, { method: id ? 'PATCH' : 'POST', body: JSON.stringify(input) }, signal);
}
export function grantAccountRole(base: string, token: string, userId: string, role: AccountRoleInput, signal?: AbortSignal) {
  return post<{ id: string }>(base, token, 'authorization/assignments', { userId, ...role }, signal);
}
export function revokeAccountRole(base: string, token: string, id: string, signal?: AbortSignal) {
  return request<{ id: string }>(base, token, `authorization/assignments/${encodeURIComponent(id)}`, { method: 'DELETE' }, signal);
}

export function roleScopeTypes(role: Pick<PlatformRole, 'availableScopes'>): RoleScope[] { return role.availableScopes; }
export const scopeLabels: Record<RoleScope, string> = { platform: '全平台', workspace: '账号所属范围', class: '指定班级' };
export function roleDescription(role: PlatformRole) {
  return role.preset && role.key === 'range_author' && role.description === '已授权工作空间内的既有靶场能力'
    ? '使用授权范围内的靶场功能' : role.description;
}
export const lifecycleLabels = { staff: '职工账号', class_managed: '随班级管理', legacy_review: '待核验' };
export const moduleLabels: Record<string, string> = { workbench: '工作台', range: '靶场管理', teaching: '教学管理', assessment: '学习中心' };
export function operationState(operation: Pick<IdentityOperation, 'status'>) {
  if (['completed', 'succeeded', 'success'].includes(operation.status)) return { label: '已完成', tone: 'success', terminal: true } as const;
  if (['failed', 'error'].includes(operation.status)) return { label: '操作失败', tone: 'danger', terminal: true } as const;
  if (operation.status === 'superseded') return { label: '已停止', tone: 'neutral', terminal: true } as const;
  if (['pending_verification', 'identity_unconfirmed', 'needs_verification', 'unconfirmed', 'pending_confirmation', 'reconcile_required'].includes(operation.status)) return { label: '待核验', tone: 'warning', terminal: true } as const;
  return { label: '处理中', tone: 'neutral', terminal: false } as const;
}

export function readPlatformAccountPassword(base: string, token: string, id: string, signal?: AbortSignal) {
  return request<AccountPasswordRecord>(base, token, `identity/accounts/${encodeURIComponent(id)}/password-record`, { method: 'POST', cache: 'no-store', body: '{}' }, signal);
}
