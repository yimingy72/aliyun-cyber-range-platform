import type { AccountPasswordRecord, IdentityOperation } from './platform-accounts-api';
import { createAdminHeaders, readJson } from './admin-api';
import type { AdminProfile, CloudWorkspaceView } from './admin-types';

export type TeachingListScope = 'current' | 'all';
export type TeachingRequestOptions = { workspaceId?: string | null; signal?: AbortSignal };
export type TeachingListOptions = TeachingRequestOptions & { scope?: TeachingListScope; classId?: string; status?: string; search?: string; teacherId?: string; page?: number; pageSize?: number };
export type TeachingPage<T> = { items: T[]; total: number; page: number; pageSize: number };
function teachingListQuery(options: TeachingListOptions) {
  const params = new URLSearchParams();
  if (options.scope === 'all') params.set('scope', 'all');
  for (const key of ['classId', 'status', 'search', 'teacherId'] as const) {
    const value = options[key]?.trim();
    if (value) params.set(key, value);
  }
  if (options.page !== undefined) params.set('page', String(options.page));
  if (options.pageSize !== undefined) params.set('pageSize', String(options.pageSize));
  return params.size ? `?${params}` : '';
}

export type TeachingClass = {
  id: string;
  name: string;
  code: string;
  expiresAt: string | null;
  createdByUserId: string;
  createdBy?: { id: string; loginUsername: string; displayName: string | null };
  teacherIds: string[];
  learnerCount: number;
  cloudWorkspaceId: string | null;
  cloudWorkspace: Pick<CloudWorkspaceView, 'id' | 'displayName' | 'provider'> | null;
  workspaceBindingStatus: 'bound' | 'pending';
  lifecycleVersion?: number;
  teachers?: TeachingTeacher[];
  status?: 'active' | 'expired' | 'pending';
  takeoverRequired?: boolean;
  syncSummary?: { pending: number; failed: number; completed?: number };
};

export type TeachingTeacher = { id: string; loginUsername: string; displayName: string | null; effective?: boolean; status?: 'active' | 'disabled' };
export type TeachingTeacherCandidates = { items: TeachingTeacher[]; truncated: boolean };
export type TeachingClassImpact = {
  lifecycleVersion: number;
  expiresAt?: string | null;
  impactToken?: string;
  affectedLearnerCount: number;
  openTaskCount: number | null;
  scheduledTaskCount: number | null;
  runningInstanceCount: number | null;
  taskIntegration?: string;
};

export type ManagedLearner = {
  id: string;
  username: string;
  displayName: string | null;
  studentNo: string | null;
  email?: string | null;
  status?: 'active' | 'disabled';
  accountState?: 'active' | 'disabled' | 'expired' | 'unassigned';
  expiresAt?: string | null;
  currentClassId?: string | null;
  previousClass?: { id: string; name: string; code: string } | null;
  lifecycleVersion?: number;
  accessBlockReasons?: string[];
  sync?: { status: string; message?: string; operationId?: string } | { id: string; state: string; stage: string; errorCode: string | null; updatedAt: string }[] | null;
  syncSummary?: { pending: number; failed: number };
  accountActions?: TeachingLearnerAccountActions;
  classes: (Pick<TeachingClass, 'id' | 'name'> & Partial<Pick<TeachingClass, 'cloudWorkspaceId' | 'cloudWorkspace' | 'workspaceBindingStatus' | 'expiresAt' | 'code'>> & { current?: boolean; removedAt?: string | null; createdAt?: string })[];
};

export type ImportPreview = {
  rows: { lineNumber: number; username: string; action: string; errorCode: string | null; classId: string | null }[];
};

export type SingleClassImportPreview = {
  templateVersion: 1;
  class: Pick<TeachingClass, 'id' | 'name' | 'code' | 'expiresAt'> & { lifecycleVersion: number };
  summary: { total: number; create: number; conflict: number; skip: number; pending: number; review: number; invalid: number };
  rows: {
    lineNumber: number;
    username: string;
    passwordSource: 'random' | 'custom';
    action: 'create' | 'conflict' | 'skip';
    outcome: 'create' | 'already_enrolled' | 'pending' | 'review' | 'invalid';
    issues: { code: string; message: string }[];
  }[];
};

export function previewSingleClassImport(apiBaseUrl: string, token: string, classId: string,
  input: { filename: string; contentBase64: string }, options: TeachingRequestOptions = {}) {
  return send<SingleClassImportPreview>(`${apiBaseUrl}/admin/teaching/classes/${encodeURIComponent(classId)}/imports/preview`, token,
    { method: 'POST', body: JSON.stringify(input) }, options);
}

export type ImportConfirmation = {
  batchId: string;
  rows: { lineNumber: number; username: string; action: string; status: string; errorCode: string | null }[];
  credentials: { username: string; classId: string; classCode: string; className: string; userId: string; temporaryPassword: string }[];
};

export function hasTeachingPermission(profile: AdminProfile | null, permission: string, workspaceId: string | undefined, classId?: string) {
  if (!profile || !workspaceId) return false;
  if (profile.isPlatformManager === true) return true;
  if (profile.rbacMode !== 'enforce') return false;
  return profile.permissionGrants?.some(grant => grant.permissions.includes(permission)
    && (grant.scopeType === 'platform' || grant.scopeType === 'workspace' && grant.scopeId === workspaceId
      || classId !== undefined && grant.scopeType === 'class' && grant.scopeId === classId)) ?? false;
}

export function canCreateTeachingClass(profile: AdminProfile | null, workspace: Pick<CloudWorkspaceView, 'id' | 'isReadOnly'> | null | undefined,
  scope: TeachingListScope = 'current') {
  return scope === 'current' && profile?.rbacMode === 'enforce' && Boolean(workspace && !workspace.isReadOnly &&
    workspace.id !== 'legacy-unbound' && hasTeachingPermission(profile, 'teaching.class.manage', workspace.id));
}

async function send<T>(url: string, token: string, init?: RequestInit, options: TeachingRequestOptions = {}) {
  return readJson<T>(await fetch(url, { ...init, signal: options.signal,
    headers: { ...createAdminHeaders(token, options.workspaceId), ...init?.headers } }));
}

export type TeachingTeacherAccount = {
  id: string;
  username: string;
  displayName: string | null;
  status: 'active' | 'disabled';
  classes: { id: string; name: string }[];
  version: number;
  pending: boolean;
  operationId: string | null;
  actions: { edit: boolean; reset: boolean; disable: boolean; enable: boolean };
};

type TeacherAccountCommand =
  | { action: 'create'; operationId: string; username: string; displayName: string }
  | { action: 'edit'; id: string; operationId: string; displayName: string; expectedVersion: number }
  | { action: 'status'; id: string; operationId: string; status: 'active' | 'disabled' }
  | { action: 'password'; id: string; operationId: string; password?: string };

export function fetchTeachingTeacherAccounts(base: string, token: string, options: TeachingListOptions) {
  return send<TeachingPage<TeachingTeacherAccount> & { pending: (IdentityOperation & { username?: string })[] }>(
    `${base}/admin/teaching/teachers${teachingListQuery(options)}`, token, { cache: 'no-store' }, options);
}

export function submitTeachingTeacherAccount(base: string, token: string, command: TeacherAccountCommand, options: TeachingRequestOptions) {
  const path = `${base}/admin/teaching/teachers`;
  if (command.action === 'create') {
    const { action: _, ...body } = command;
    return send<IdentityOperation>(path, token, { method: 'POST', body: JSON.stringify(body) }, options);
  }
  const { action, id, ...body } = command;
  const account = `${path}/${encodeURIComponent(id)}`;
  return send<IdentityOperation>(action === 'edit' ? account : `${account}/${action}`, token,
    { method: action === 'edit' ? 'PATCH' : 'POST', body: JSON.stringify(body) }, options);
}

export function fetchTeachingTeacherOperation(base: string, token: string, id: string, options: TeachingRequestOptions) {
  return send<IdentityOperation>(`${base}/admin/teaching/teachers/operations/${encodeURIComponent(id)}`, token, { cache: 'no-store' }, options);
}

export function retryTeachingTeacherOperation(base: string, token: string, id: string, options: TeachingRequestOptions) {
  return send<IdentityOperation>(`${base}/admin/teaching/teachers/operations/${encodeURIComponent(id)}/retry`, token, { method: 'POST' }, options);
}

export function readTeachingTeacherPassword(base: string, token: string, id: string, options: TeachingRequestOptions) {
  return send<AccountPasswordRecord>(`${base}/admin/teaching/teachers/operations/${encodeURIComponent(id)}/credential`, token, { method: 'POST', cache: 'no-store' }, options);
}

export function readTeachingTeacherAccountPassword(base: string, token: string, teacherId: string, options: TeachingRequestOptions) {
  return send<AccountPasswordRecord>(`${base}/admin/teaching/teachers/${encodeURIComponent(teacherId)}/password-record`, token, { method: 'POST', cache: 'no-store' }, options);
}

export function fetchTeachingClasses(apiBaseUrl: string, token: string, options: TeachingListOptions = {}) {
  const query = options.scope === 'all' ? '?scope=all' : '';
  return send<TeachingClass[]>(`${apiBaseUrl}/admin/teaching/classes${query}`, token, undefined, options);
}


export function fetchTeachingClassPage(apiBaseUrl: string, token: string, options: TeachingListOptions = {}) {
  return send<TeachingPage<TeachingClass>>(`${apiBaseUrl}/admin/teaching/classes${teachingListQuery({ page: 1, pageSize: 25, ...options })}`, token, undefined, options);
}

export function fetchTeachingCreateTeacherCandidates(apiBaseUrl: string, token: string, search: string, options: TeachingRequestOptions = {}) {
  const params = new URLSearchParams({ search });
  return send<TeachingTeacherCandidates>(`${apiBaseUrl}/admin/teaching/classes/teachers/candidates?${params}`, token, undefined, options).then(result => result.items);
}

export function fetchTeachingClass(apiBaseUrl: string, token: string, classId: string, options: TeachingRequestOptions = {}) {
  return send<TeachingClass>(`${apiBaseUrl}/admin/teaching/classes/${encodeURIComponent(classId)}?includeLearners=0`, token, undefined, options);
}

export function fetchTeachingTeacherCandidates(apiBaseUrl: string, token: string, classId: string, search: string, options: TeachingRequestOptions = {}) {
  const params = new URLSearchParams({ search });
  return send<TeachingTeacherCandidates>(`${apiBaseUrl}/admin/teaching/classes/${encodeURIComponent(classId)}/teachers/candidates?${params}`, token, undefined, options)
    .then(result => result.items);
}

export function fetchTeachingClassExpiryImpact(apiBaseUrl: string, token: string, classId: string, expiresAt: string, options: TeachingRequestOptions = {}) {
  const params = new URLSearchParams({ expiresAt });
  return send<TeachingClassImpact>(`${apiBaseUrl}/admin/teaching/classes/${encodeURIComponent(classId)}/expiry-impact?${params}`, token, undefined, options);
}

export function updateTeachingClass(apiBaseUrl: string, token: string, classId: string,
  input: { name: string; expiresAt: string; expectedVersion: number; impactToken?: string; confirmImpact?: boolean }, options: TeachingRequestOptions = {}) {
  return send<TeachingClass>(`${apiBaseUrl}/admin/teaching/classes/${encodeURIComponent(classId)}`, token, { method: 'PATCH', body: JSON.stringify(input) }, options);
}

export function removeClassLearner(apiBaseUrl: string, token: string, classId: string, userId: string, options: TeachingRequestOptions = {}) {
  return send<{ removed: boolean }>(`${apiBaseUrl}/admin/teaching/classes/${encodeURIComponent(classId)}/learners/${encodeURIComponent(userId)}`, token, { method: 'DELETE' }, options);
}

export function transferClassLearner(apiBaseUrl: string, token: string, classId: string, userId: string,
  input: { targetClassId: string; username?: string; expectedVersion?: number; targetExpectedVersion: number }, options: TeachingRequestOptions = {}) {
  return send<{ classId: string; learnerId: string; transferred: boolean }>(`${apiBaseUrl}/admin/teaching/classes/${encodeURIComponent(classId)}/learners/${encodeURIComponent(userId)}/transfer`, token, { method: 'POST', body: JSON.stringify(input) }, options);
}

export function restoreClassLearner(apiBaseUrl: string, token: string, classId: string, userId: string,
  input: { expectedVersion?: number; username?: string } = {}, options: TeachingRequestOptions = {}) {
  return send<{ restored: boolean }>(`${apiBaseUrl}/admin/teaching/classes/${encodeURIComponent(classId)}/learners/${encodeURIComponent(userId)}/restore`, token, { method: 'POST', body: JSON.stringify(input) }, options);
}

export function createTeachingClass(apiBaseUrl: string, token: string, name: string, expiresAt: string, options: TeachingRequestOptions & { operationId?: string; teacherIds?: string[] } = {}) {
  return send<TeachingClass>(`${apiBaseUrl}/admin/teaching/classes`, token, { method: 'POST', body: JSON.stringify({ name, expiresAt, operationId: options.operationId, teacherIds: options.teacherIds }) }, options);
}

export function confirmTeachingClassWorkspace(apiBaseUrl: string, token: string, classId: string, options: TeachingRequestOptions) {
  return send<TeachingClass>(`${apiBaseUrl}/admin/teaching/classes/${encodeURIComponent(classId)}/workspace`, token, { method: 'POST' }, options);
}

export function bindClassTeacher(apiBaseUrl: string, token: string, classId: string, userId: string, options: TeachingRequestOptions = {}) {
  return send<TeachingClass>(`${apiBaseUrl}/admin/teaching/classes/${encodeURIComponent(classId)}/teachers`, token, {
    method: 'POST', body: JSON.stringify({ userId }),
  }, options);
}

export function unbindClassTeacher(apiBaseUrl: string, token: string, classId: string, userId: string, confirmSelf: boolean, options: TeachingRequestOptions = {}) {
  const query = confirmSelf ? '?confirmSelf=1' : '';
  return send<{ lostAccess: boolean }>(`${apiBaseUrl}/admin/teaching/classes/${encodeURIComponent(classId)}/teachers/${encodeURIComponent(userId)}${query}`, token, { method: 'DELETE' }, options);
}

export function deleteTeachingClass(apiBaseUrl: string, token: string, classId: string, options: TeachingRequestOptions = {}) {
  return send<{ id: string; accountsRetained: boolean }>(`${apiBaseUrl}/admin/teaching/classes/${encodeURIComponent(classId)}`, token, { method: 'DELETE' }, options);
}

export function fetchManagedLearners(apiBaseUrl: string, token: string, options: TeachingListOptions = {}) {
  const params = new URLSearchParams();
  if (options.scope === 'all') params.set('scope', 'all');
  if (options.classId) params.set('classId', options.classId);
  if (options.status) params.set('status', options.status);
  if (options.search?.trim()) params.set('search', options.search.trim());
  return send<ManagedLearner[]>(`${apiBaseUrl}/admin/teaching/learners${params.size ? `?${params}` : ''}`, token, undefined, options);
}

export function fetchManagedLearnerPage(apiBaseUrl: string, token: string, options: TeachingListOptions = {}) {
  return send<TeachingPage<ManagedLearner>>(`${apiBaseUrl}/admin/teaching/learners${teachingListQuery({ page: 1, pageSize: 25, ...options })}`, token, undefined, options);
}

export type TeachingLearnerDetail = ManagedLearner & {
  expiresAt?: string | null;
  currentClassId?: string | null;
  history?: { classId: string; className: string; createdAt: string; removedAt: string | null }[];
};

export type TeachingOperationActor = { id: string; displayName: string | null; loginUsername: string };
export type TeachingLearnerOperation = {
  id: string; operationId: string; userId: string; state: string; status: string; stage: string; errorCode: string | null;
  message: string; credentialAvailable: boolean; updatedAt?: string; passwordSetAt?: string | null; credentialState?: 'available' | 'pending' | 'unavailable' | 'forbidden';
  username?: string; displayName?: string; classId?: string; className?: string; classCode?: string; createdAt?: string;
  passwordResetBatchId?: string | null;
  requiresReview?: boolean;
  credentialRecoveryRequired?: boolean;
  actors?: { initiator: TeachingOperationActor; recovery: TeachingOperationActor | null; credentialRecipient: TeachingOperationActor | null };
  credentialDelivery?: { status: 'available' | 'pending' | 'unavailable' | 'forbidden'; claimedAt: string | null; expiresAt: string | null; claimant: TeachingOperationActor | null };
  type?: 'learner_create' | 'learner_status' | 'learner_password' | 'learner_delete';
  action?: string;
  accountDeletedAt?: string | null;
  effects?: { loginAccount?: 'deleted' | 'disabled' | 'enabled' | 'password_reset' | 'pending' | 'rejected'; enrollment?: string; history?: string; activities?: number | null; environments?: number | null; resourceRecovery?: string | null };
  reconciliation?: { username: string; subject: string | null; issuer: string } | null;
  allowedActions: { retry: boolean; reconcile: boolean; claimCredential: boolean; viewPassword?: boolean; regenerateCredential?: boolean };
};
export type TeachingLearnerAccountAction = 'disable' | 'enable' | 'resetPassword' | 'delete';
export type TeachingLearnerAccountActions = {
  identityVersion: number;
  credentialVersion?: number;
  allowedActions: Record<TeachingLearnerAccountAction, boolean> & { viewPassword?: boolean };
  blockedReason: string | null;
  deleteImpact: { loginAccount: 'delete'; history: 'retained'; activities: number | null; environments: number | null; resourceRecovery: string };
};

export function fetchTeachingLearnerAccountActions(apiBaseUrl: string, token: string, userId: string, options: TeachingRequestOptions = {}) {
  return send<TeachingLearnerAccountActions>(`${apiBaseUrl}/admin/teaching/learners/${encodeURIComponent(userId)}/account-actions`, token, undefined, options);
}

export function updateTeachingLearnerAccountStatus(apiBaseUrl: string, token: string, userId: string,
  input: { operationId: string; expectedVersion: number; status: 'active' | 'disabled' }, options: TeachingRequestOptions = {}) {
  return send<TeachingLearnerOperation>(`${apiBaseUrl}/admin/teaching/learners/${encodeURIComponent(userId)}/account-status`, token, { method: 'POST', body: JSON.stringify(input) }, options);
}

export function resetTeachingLearnerPassword(apiBaseUrl: string, token: string, userId: string,
  input: { operationId: string; expectedVersion: number; password?: string }, options: TeachingRequestOptions = {}) {
  return send<TeachingLearnerOperation>(`${apiBaseUrl}/admin/teaching/learners/${encodeURIComponent(userId)}/reset-password`, token, { method: 'POST', body: JSON.stringify(input) }, options);
}

export function deleteTeachingLearnerAccount(apiBaseUrl: string, token: string, userId: string,
  input: { operationId: string; expectedVersion: number }, options: TeachingRequestOptions = {}) {
  return send<TeachingLearnerOperation>(`${apiBaseUrl}/admin/teaching/learners/${encodeURIComponent(userId)}/delete-account`, token, { method: 'POST', body: JSON.stringify(input) }, options);
}
export type TeachingLearnerCredential = AccountPasswordRecord;
export type TeachingLearnerOperationPage = { items: TeachingLearnerOperation[]; total: number; page: number; pageSize: number };

export function fetchTeachingLearnerOperations(apiBaseUrl: string, token: string, page: number, options: TeachingRequestOptions & { userId?: string; classId?: string; pageSize?: number } = {}) {
  const params = new URLSearchParams({ page: String(page) });
  if (options.userId) params.set('userId', options.userId);
  if (options.classId) params.set('classId', options.classId);
  if (options.pageSize) params.set('pageSize', String(options.pageSize));
  return send<TeachingLearnerOperationPage>(`${apiBaseUrl}/admin/teaching/learner-operations?${params}`, token, undefined, options);
}

export function createTeachingLearner(apiBaseUrl: string, token: string, classId: string,
  input: { operationId: string; username: string; displayName?: string; password?: string; studentNo?: string; email?: string; expectedVersion: number }, options: TeachingRequestOptions = {}) {
  return send<TeachingLearnerOperation>(`${apiBaseUrl}/admin/teaching/classes/${encodeURIComponent(classId)}/learners/create`, token, { method: 'POST', body: JSON.stringify(input) }, options);
}
export function fetchTeachingLearnerOperation(apiBaseUrl: string, token: string, operationId: string, options: TeachingRequestOptions = {}) {
  return send<TeachingLearnerOperation>(`${apiBaseUrl}/admin/teaching/learner-operations/${encodeURIComponent(operationId)}`, token, undefined, options);
}
export function retryTeachingLearnerOperation(apiBaseUrl: string, token: string, operationId: string, options: TeachingRequestOptions = {}) {
  return send<TeachingLearnerOperation>(`${apiBaseUrl}/admin/teaching/learner-operations/${encodeURIComponent(operationId)}/retry`, token, { method: 'POST' }, options);
}
export function reconcileTeachingLearnerOperation(apiBaseUrl: string, token: string, operationId: string, input: { subject?: string; expectedUpdatedAt: string; resetExpiredCredential?: boolean; password?: string }, options: TeachingRequestOptions = {}) {
  return send<TeachingLearnerOperation>(`${apiBaseUrl}/admin/teaching/learner-operations/${encodeURIComponent(operationId)}/reconcile`, token, { method: 'POST', body: JSON.stringify(input) }, options);
}
export function claimTeachingLearnerCredential(apiBaseUrl: string, token: string, operationId: string, options: TeachingRequestOptions = {}) {
  return send<TeachingLearnerCredential>(`${apiBaseUrl}/admin/teaching/learner-operations/${encodeURIComponent(operationId)}/credential`, token, { method: 'POST', cache: 'no-store' }, options);
}

export function fetchTeachingLearner(apiBaseUrl: string, token: string, userId: string, options: TeachingRequestOptions = {}) {
  return send<TeachingLearnerDetail>(`${apiBaseUrl}/admin/teaching/learners/${encodeURIComponent(userId)}`, token, undefined, options);
}

export function renameTeachingLearner(apiBaseUrl: string, token: string, userId: string, input: { displayName: string }, options: TeachingRequestOptions = {}) {
  return send<ManagedLearner>(`${apiBaseUrl}/admin/teaching/learners/${encodeURIComponent(userId)}`, token, {
    method: 'PATCH', body: JSON.stringify(input),
  }, options);
}

export function lookupLearner(apiBaseUrl: string, token: string, query: { username?: string; studentNo?: string }, options: TeachingRequestOptions = {}) {
  const params = new URLSearchParams();
  if (query.username) params.set('username', query.username);
  if (query.studentNo) params.set('studentNo', query.studentNo);
  return send<{ id: string; username: string; displayName: string | null; studentNo: string | null }>(`${apiBaseUrl}/admin/teaching/learners/lookup?${params}`, token, undefined, options);
}

export function addLearnerToClass(apiBaseUrl: string, token: string, classId: string, userId: string, options: TeachingRequestOptions = {}) {
  return send<{ added: boolean }>(`${apiBaseUrl}/admin/teaching/classes/${encodeURIComponent(classId)}/learners`, token, {
    method: 'POST', body: JSON.stringify({ userId }),
  }, options);
}

export function previewAccountImport(apiBaseUrl: string, token: string, filename: string, contentBase64: string, options: TeachingRequestOptions = {}) {
  return send<ImportPreview>(`${apiBaseUrl}/admin/identity/imports/preview`, token, {
    method: 'POST', body: JSON.stringify({ filename, contentBase64 }),
  }, options);
}

export function confirmAccountImport(apiBaseUrl: string, token: string, filename: string, contentBase64: string, options: TeachingRequestOptions = {}) {
  return send<ImportConfirmation>(`${apiBaseUrl}/admin/identity/imports`, token, {
    method: 'POST', body: JSON.stringify({ filename, contentBase64 }),
  }, options);
}

export function fetchAuthorizationRoles(apiBaseUrl: string, token: string, signal?: AbortSignal) {
  return send<{ id: string; key: string; name: string; preset: boolean; permissions: string[] }[]>(`${apiBaseUrl}/admin/authorization/roles`, token, undefined, { signal });
}

export function assignPlatformRole(apiBaseUrl: string, token: string, input: { userId: string; roleKey: string; scopeType: string; scopeId: string }) {
  return send<{ userId: string }>(`${apiBaseUrl}/admin/authorization/assignments`, token, { method: 'POST', body: JSON.stringify(input) });
}

export type TeachingImportSummary = {
  total: number; created: number; skipped: number; pending: number; running: number; failed: number;
  unknown: number; stopped: number; credentialAvailable: number;
};
export type TeachingImportBatch = {
  id: string; identityVersion: 2; class: SingleClassImportPreview['class']; actorUserId: string; initiator: { id: string; name: string };
  confirmationState: 'validating' | 'accepted' | 'rejected'; confirmationErrorCode: string | null; confirmationLeaseExpiresAt: string | null;
  createdAt: string; confirmedAt: string | null; stoppedAt: string | null; revision: number;
  status: 'confirming' | 'rejected' | 'running' | 'needs_attention' | 'completed' | 'stopped'; summary: TeachingImportSummary;
  allowedActions: { retry: boolean; stop: boolean; claimCredentials: boolean; viewPasswords?: boolean };
};
export type TeachingImportRow = {
  id: string; lineNumber: number; username: string; normalizedUsername: string; passwordSource: 'custom' | 'random';
  action: 'create' | 'skip'; status: 'skipped' | 'queued' | 'running' | 'completed' | 'pending' | 'failed' | 'identity_unconfirmed' | 'stopped';
  errorCode: string | null; message: string; userId: string | null; operationId: string | null; stage: string | null; updatedAt: string | null;
  deliveryOperationId: string | null; credentialExpiresAt: string | null;
  credentialRecipient: { id: string; name: string } | null;
  credentialAvailable: boolean; credentialState: 'available' | 'pending' | 'unavailable' | 'forbidden';
  allowedActions: { retry: boolean; reconcile: boolean; renewCredential: boolean; resetPassword: boolean };
  reconciliation: TeachingLearnerOperation['reconciliation'];
};
export type TeachingImportDetail = TeachingImportBatch & TeachingPage<TeachingImportRow> & {
  credentialRecoveryAllowed: boolean;
  confirmationRequest: { expectedVersion: number; filename: string; createLineNumbers: number[]; skipLineNumbers: number[] } | null;
};
export type TeachingImportInput = { operationId: string; expectedVersion: number; filename: string; contentBase64: string; createLineNumbers: number[]; skipLineNumbers: number[] };

export function confirmTeachingImport(apiBaseUrl: string, token: string, classId: string, input: TeachingImportInput, options: TeachingRequestOptions = {}) {
  return send<TeachingImportDetail>(`${apiBaseUrl}/admin/teaching/classes/${encodeURIComponent(classId)}/imports`, token,
    { method: 'POST', cache: 'no-store', body: JSON.stringify(input) }, options);
}
export function fetchTeachingImports(apiBaseUrl: string, token: string, options: TeachingListOptions = {}) {
  return send<TeachingPage<TeachingImportBatch>>(`${apiBaseUrl}/admin/teaching/imports${teachingListQuery({ page: 1, pageSize: 25, ...options })}`, token, { cache: 'no-store' }, options);
}
export function fetchTeachingImport(apiBaseUrl: string, token: string, batchId: string, options: TeachingRequestOptions & { page?: number; pageSize?: number } = {}) {
  const query = new URLSearchParams({ page: String(options.page ?? 1), pageSize: String(options.pageSize ?? 25) });
  return send<TeachingImportDetail>(`${apiBaseUrl}/admin/teaching/imports/${encodeURIComponent(batchId)}?${query}`, token, { cache: 'no-store' }, options);
}
export function updateTeachingImport(apiBaseUrl: string, token: string, batchId: string, action: 'retry' | 'stop', expectedRevision: number, options: TeachingRequestOptions = {}) {
  return send<TeachingImportDetail>(`${apiBaseUrl}/admin/teaching/imports/${encodeURIComponent(batchId)}/${action}`, token,
    { method: 'POST', cache: 'no-store', body: JSON.stringify({ expectedRevision }) }, options);
}
export function renewTeachingImportCredential(apiBaseUrl: string, token: string, batchId: string, rowId: string,
  input: { expectedUpdatedAt: string; password?: string }, options: TeachingRequestOptions = {}) {
  return send<TeachingImportDetail>(`${apiBaseUrl}/admin/teaching/imports/${encodeURIComponent(batchId)}/rows/${encodeURIComponent(rowId)}/renew-credential`, token,
    { method: 'POST', cache: 'no-store', body: JSON.stringify(input) }, options);
}
export async function downloadTeachingImport(apiBaseUrl: string, token: string, batchId: string, operationIds: string[] | null, options: TeachingRequestOptions = {}) {
  const response = await fetch(`${apiBaseUrl}/admin/teaching/imports/${encodeURIComponent(batchId)}/${operationIds ? 'credentials' : 'result'}`, {
    method: operationIds ? 'POST' : 'GET', cache: 'no-store', signal: options.signal,
    headers: createAdminHeaders(token, options.workspaceId), ...(operationIds ? { body: JSON.stringify({ operationIds }) } : {}),
  });
  if (!response.ok) await readJson<never>(response);
  return response.blob();
}


export type LegacyTeachingImportRow = {
  batchId: string; operationKey: string; lineNumber: number; username: string; class: { id: string; name: string; code: string } | null;
  status: string; errorCode: string | null; platformUserId: string | null; externalSubject: string | null; phase: string | null;
  issuer: string | null; expectedSnapshot: string; blockedReason: string | null; operationId: string | null; allowedActions: { reconcile: boolean };
};
export function fetchLegacyTeachingImports(apiBaseUrl: string, token: string, options: TeachingListOptions = {}) {
  return send<TeachingPage<LegacyTeachingImportRow>>(`${apiBaseUrl}/admin/identity/imports/legacy${teachingListQuery({ page: 1, pageSize: 25, ...options })}`, token, { cache: 'no-store' }, options);
}
export function fetchLegacyTeachingImport(apiBaseUrl: string, token: string, batchId: string, operationKey: string, options: TeachingRequestOptions = {}) {
  return send<LegacyTeachingImportRow>(`${apiBaseUrl}/admin/identity/imports/${encodeURIComponent(batchId)}/rows/${encodeURIComponent(operationKey)}/reconciliation`, token, { cache: 'no-store' }, options);
}
export function reconcileLegacyTeachingImport(apiBaseUrl: string, token: string, batchId: string, operationKey: string,
  input: { expectedSnapshot: string; subject: string; issuer: string }, options: TeachingRequestOptions = {}) {
  return send<LegacyTeachingImportRow>(`${apiBaseUrl}/admin/identity/imports/${encodeURIComponent(batchId)}/rows/${encodeURIComponent(operationKey)}/reconciliation`, token, { method: 'POST', cache: 'no-store', body: JSON.stringify(input) }, options);
}

export type TeachingCredentialRecoveryMode = 'expired_unclaimed' | 'delivery_lost';
export type TeachingCredentialRecoveryCandidate = {
  rowId: string; userId: string; username: string; sourceOperationId: string;
  expectedCredentialVersion: number; expectedIdentityVersion: number; eligible: boolean;
  reasonCode: string | null; reason: string | null; deliveryState: string; expiresAt: string | null;
  externalPasswordChanges: 'not_observable';
};
export type TeachingCredentialRecoveryInput = {
  operationId: string; mode: TeachingCredentialRecoveryMode; confirmPasswordReplacement: true;
  items: { rowId: string; sourceOperationId: string; expectedCredentialVersion: number; expectedIdentityVersion: number }[];
};
export type TeachingCredentialRecoverySummary = {
  id: string; batchId: string; actorUserId: string; createdAt: string; status: string;
  summary: { total: number; pending: number; running: number; completed: number; failed: number; unknown: number; stopped: number };
  allowedActions: { retry: boolean; stop: boolean; regenerateExpiredMaterial: boolean };
  initiator: { id: string; name: string }; recipient: { id: string; name: string } | null;
};
export type TeachingCredentialRecoveryDetail = TeachingCredentialRecoverySummary & TeachingPage<{
  rowId: string; userId: string; username: string; operationId: string; status: string; stage: string;
  errorCode: string | null; updatedAt: string; credentialAvailable: boolean; credentialState: string;
  credentialRecipient: { id: string; name: string }; expiresAt: string | null;
  allowedActions: { reconcile: boolean; retry: boolean; stop: boolean; regenerateExpiredMaterial: boolean };
}>;
export function fetchTeachingCredentialRecoveryCandidates(apiBaseUrl: string, token: string, batchId: string,
  mode: TeachingCredentialRecoveryMode, options: TeachingRequestOptions & { page?: number; pageSize?: number } = {}) {
  const params = new URLSearchParams({ mode, page: String(options.page ?? 1), pageSize: String(options.pageSize ?? 500) });
  return send<TeachingPage<TeachingCredentialRecoveryCandidate> & { mode: TeachingCredentialRecoveryMode; externalPasswordChanges: 'not_observable' }>(`${apiBaseUrl}/admin/teaching/imports/${encodeURIComponent(batchId)}/credential-recovery-candidates?${params}`, token, { cache: 'no-store' }, options);
}
export function createTeachingCredentialRecovery(apiBaseUrl: string, token: string, batchId: string, input: TeachingCredentialRecoveryInput, options: TeachingRequestOptions = {}) {
  return send<TeachingCredentialRecoveryDetail>(`${apiBaseUrl}/admin/teaching/imports/${encodeURIComponent(batchId)}/credential-recoveries`, token, { method: 'POST', cache: 'no-store', body: JSON.stringify(input) }, options);
}
export function fetchTeachingCredentialRecoveries(apiBaseUrl: string, token: string, batchId: string, options: TeachingRequestOptions = {}) {
  return send<{ items: TeachingCredentialRecoverySummary[] }>(`${apiBaseUrl}/admin/teaching/imports/${encodeURIComponent(batchId)}/credential-recoveries`, token, { cache: 'no-store' }, options);
}
export function fetchTeachingCredentialRecovery(apiBaseUrl: string, token: string, batchId: string, recoveryId: string, options: TeachingRequestOptions & { page?: number; pageSize?: number } = {}) {
  const params = new URLSearchParams({ page: String(options.page ?? 1), pageSize: String(options.pageSize ?? 500) });
  return send<TeachingCredentialRecoveryDetail>(`${apiBaseUrl}/admin/teaching/imports/${encodeURIComponent(batchId)}/credential-recoveries/${encodeURIComponent(recoveryId)}?${params}`, token, { cache: 'no-store' }, options);
}
export function retryTeachingCredentialRecovery(apiBaseUrl: string, token: string, batchId: string, recoveryId: string, options: TeachingRequestOptions & { regenerateExpiredMaterial?: boolean } = {}) {
  return send<TeachingCredentialRecoveryDetail>(`${apiBaseUrl}/admin/teaching/imports/${encodeURIComponent(batchId)}/credential-recoveries/${encodeURIComponent(recoveryId)}/retry`, token, { method: 'POST', cache: 'no-store', body: JSON.stringify({ regenerateExpiredMaterial: options.regenerateExpiredMaterial === true }) }, options);
}

export function stopTeachingCredentialRecovery(apiBaseUrl: string, token: string, batchId: string, recoveryId: string, options: TeachingRequestOptions = {}) {
  return send<TeachingCredentialRecoveryDetail>(`${apiBaseUrl}/admin/teaching/imports/${encodeURIComponent(batchId)}/credential-recoveries/${encodeURIComponent(recoveryId)}/stop`, token, { method: 'POST', cache: 'no-store' }, options);
}

export function readTeachingLearnerPassword(base: string, token: string, id: string, options: TeachingRequestOptions = {}) {
  return send<AccountPasswordRecord>(`${base}/admin/teaching/learners/${encodeURIComponent(id)}/password-record`, token, { method: 'POST', cache: 'no-store' }, options);
}

export function readTeachingImportPasswords(base: string, token: string, id: string, operationIds: string[], options: TeachingRequestOptions = {}) {
  return send<{ items: AccountPasswordRecord[] }>(`${base}/admin/teaching/imports/${encodeURIComponent(id)}/password-records`, token, { method: 'POST', cache: 'no-store', body: JSON.stringify({ operationIds }) }, options);
}

export type TeachingPasswordResetInput = {
  operationId: string;
  confirmPasswordReplacement: true;
  items: { userId: string; expectedIdentityVersion: number; expectedCredentialVersion: number }[];
};
export type TeachingPasswordResetBatch = TeachingPage<TeachingLearnerOperation> & {
  id: string; operationId: string; createdAt: string;
  status: 'processing' | 'attention' | 'completed';
  hasUnavailableItems: boolean;
  summary: { queued: number; running: number; completed: number; failed: number; pending: number; identityUnconfirmed: number };
};
export function createTeachingPasswordReset(base: string, token: string, input: TeachingPasswordResetInput, options: TeachingRequestOptions = {}) {
  return send<TeachingPasswordResetBatch>(`${base}/admin/teaching/learner-password-resets`, token,
    { method: 'POST', cache: 'no-store', body: JSON.stringify(input) }, options);
}
export function fetchTeachingPasswordReset(base: string, token: string, id: string, options: TeachingRequestOptions & { page?: number; pageSize?: number } = {}) {
  const params = new URLSearchParams({ page: String(options.page ?? 1), pageSize: String(options.pageSize ?? 25) });
  return send<TeachingPasswordResetBatch>(`${base}/admin/teaching/learner-password-resets/${encodeURIComponent(id)}?${params}`, token, { cache: 'no-store' }, options);
}
export function readTeachingPasswordResetPasswords(base: string, token: string, id: string, operationIds: string[], options: TeachingRequestOptions = {}) {
  return send<{ batchId: string; items: AccountPasswordRecord[] }>(`${base}/admin/teaching/learner-password-resets/${encodeURIComponent(id)}/password-records`, token,
    { method: 'POST', cache: 'no-store', body: JSON.stringify({ operationIds }) }, options);
}
export async function downloadTeachingPasswordResetPasswords(base: string, token: string, id: string, operationIds: string[], options: TeachingRequestOptions = {}) {
  const response = await fetch(`${base}/admin/teaching/learner-password-resets/${encodeURIComponent(id)}/password-records.xlsx`, {
    method: 'POST', cache: 'no-store', signal: options.signal, headers: createAdminHeaders(token, options.workspaceId), body: JSON.stringify({ operationIds }),
  });
  if (!response.ok) await readJson<never>(response);
  return response.blob();
}

export async function downloadTeachingClassAccounts(base: string, token: string, classId: string, userIds: string[], options: TeachingRequestOptions = {}) {
  const response = await fetch(`${base}/admin/teaching/classes/${encodeURIComponent(classId)}/learners/accounts.xlsx`, {
    method: 'POST', cache: 'no-store', signal: options.signal, headers: createAdminHeaders(token, options.workspaceId), body: JSON.stringify({ userIds }),
  });
  if (!response.ok) await readJson<never>(response);
  if (!response.headers.get('content-type')?.startsWith('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')) {
    throw new Error('未收到有效的 Excel 文件，请重试。');
  }
  return response.blob();
}
