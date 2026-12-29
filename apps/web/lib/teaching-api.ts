import type { AccountPasswordRecord, IdentityOperation } from './platform-accounts-api';
import { apiRequest, createAdminHeaders, readJson, type ApiRequestOptions, type QueryParams } from './api-client';
import type { AdminProfile, CloudWorkspaceView } from './admin-types';

const enc = encodeURIComponent;

export type TeachingListScope = 'current' | 'all';
export type TeachingRequestOptions = { workspaceId?: string | null; signal?: AbortSignal };
export type TeachingListOptions = TeachingRequestOptions & {
  scope?: TeachingListScope;
  classId?: string;
  status?: string;
  search?: string;
  teacherId?: string;
  page?: number;
  pageSize?: number;
};
export type TeachingPage<T> = { items: T[]; total: number; page: number; pageSize: number };

function listQuery(options: TeachingListOptions, defaults?: { page: number; pageSize: number }): QueryParams {
  return {
    scope: options.scope === 'all' ? 'all' : undefined,
    classId: options.classId?.trim(),
    status: options.status?.trim(),
    search: options.search?.trim(),
    teacherId: options.teacherId?.trim(),
    page: options.page ?? defaults?.page,
    pageSize: options.pageSize ?? defaults?.pageSize,
  };
}

function req<T>(base: string, token: string, path: string, options: TeachingRequestOptions = {}, init: Omit<ApiRequestOptions, 'signal' | 'workspaceId'> = {}) {
  return apiRequest<T>(base, token, `/admin/${path}`, { ...init, signal: options.signal, workspaceId: options.workspaceId });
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

export type TeachingLearnerDetail = ManagedLearner & {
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
export type TeachingLearnerOperationPage = TeachingPage<TeachingLearnerOperation>;

export type TeachingImportBatch = {
  id: string; identityVersion: 2; class: SingleClassImportPreview['class']; actorUserId: string; initiator: { id: string; name: string };
  confirmationState: 'validating' | 'accepted' | 'rejected'; confirmationErrorCode: string | null; confirmationLeaseExpiresAt: string | null;
  createdAt: string; confirmedAt: string | null; stoppedAt: string | null; revision: number;
  status: 'confirming' | 'rejected' | 'running' | 'needs_attention' | 'completed' | 'stopped';
  summary: { total: number; created: number; skipped: number; pending: number; running: number; failed: number; unknown: number; stopped: number; credentialAvailable: number };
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
export type LegacyTeachingImportRow = {
  batchId: string; operationKey: string; lineNumber: number; username: string; class: { id: string; name: string; code: string } | null;
  status: string; errorCode: string | null; platformUserId: string | null; externalSubject: string | null; phase: string | null;
  issuer: string | null; expectedSnapshot: string; blockedReason: string | null; operationId: string | null; allowedActions: { reconcile: boolean };
};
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

export function hasTeachingPermission(profile: AdminProfile | null, permission: string, workspaceId: string | undefined, classId?: string) {
  if (!profile || !workspaceId) return false;
  if (profile.isPlatformManager === true) return true;
  if (profile.rbacMode !== 'enforce') return false;
  return profile.permissionGrants?.some(grant => grant.permissions.includes(permission)
    && (grant.scopeType === 'platform' || (grant.scopeType === 'workspace' && grant.scopeId === workspaceId)
      || (classId !== undefined && grant.scopeType === 'class' && grant.scopeId === classId))) ?? false;
}

export function canCreateTeachingClass(profile: AdminProfile | null, workspace: Pick<CloudWorkspaceView, 'id' | 'isReadOnly'> | null | undefined,
  scope: TeachingListScope = 'current') {
  return scope === 'current' && profile?.rbacMode === 'enforce' && Boolean(workspace && !workspace.isReadOnly &&
    workspace.id !== 'legacy-unbound' && hasTeachingPermission(profile, 'teaching.class.manage', workspace.id));
}

// --- Teachers ---
export const fetchTeachingTeacherAccounts = (base: string, token: string, options: TeachingListOptions) =>
  req<TeachingPage<TeachingTeacherAccount> & { pending: (IdentityOperation & { username?: string })[] }>(
    base, token, 'teaching/teachers', options, { query: listQuery(options), cache: 'no-store' });

export function submitTeachingTeacherAccount(base: string, token: string, command: TeacherAccountCommand, options: TeachingRequestOptions) {
  if (command.action === 'create') {
    const { action: _, ...body } = command;
    return req<IdentityOperation>(base, token, 'teaching/teachers', options, { method: 'POST', body });
  }
  const { action, id, ...body } = command;
  const path = action === 'edit' ? `teaching/teachers/${enc(id)}` : `teaching/teachers/${enc(id)}/${action}`;
  return req<IdentityOperation>(base, token, path, options, { method: action === 'edit' ? 'PATCH' : 'POST', body });
}

export const fetchTeachingTeacherOperation = (base: string, token: string, id: string, options: TeachingRequestOptions) =>
  req<IdentityOperation>(base, token, `teaching/teachers/operations/${enc(id)}`, options, { cache: 'no-store' });
export const retryTeachingTeacherOperation = (base: string, token: string, id: string, options: TeachingRequestOptions) =>
  req<IdentityOperation>(base, token, `teaching/teachers/operations/${enc(id)}/retry`, options, { method: 'POST' });
export const readTeachingTeacherPassword = (base: string, token: string, id: string, options: TeachingRequestOptions) =>
  req<AccountPasswordRecord>(base, token, `teaching/teachers/operations/${enc(id)}/credential`, options, { method: 'POST', cache: 'no-store' });
export const readTeachingTeacherAccountPassword = (base: string, token: string, teacherId: string, options: TeachingRequestOptions) =>
  req<AccountPasswordRecord>(base, token, `teaching/teachers/${enc(teacherId)}/password-record`, options, { method: 'POST', cache: 'no-store' });

// --- Classes ---
export const fetchTeachingClasses = (base: string, token: string, options: TeachingListOptions = {}) =>
  req<TeachingClass[]>(base, token, 'teaching/classes', options, { query: options.scope === 'all' ? { scope: 'all' } : undefined });
export const fetchTeachingClassPage = (base: string, token: string, options: TeachingListOptions = {}) =>
  req<TeachingPage<TeachingClass>>(base, token, 'teaching/classes', options, { query: listQuery(options, { page: 1, pageSize: 25 }) });
export const fetchTeachingClass = (base: string, token: string, classId: string, options: TeachingRequestOptions = {}) =>
  req<TeachingClass>(base, token, `teaching/classes/${enc(classId)}`, options, { query: { includeLearners: '0' } });
export const fetchTeachingCreateTeacherCandidates = (base: string, token: string, search: string, options: TeachingRequestOptions = {}) =>
  req<{ items: TeachingTeacher[]; truncated: boolean }>(base, token, 'teaching/classes/teachers/candidates', options, { query: { search } }).then(r => r.items);
export const fetchTeachingTeacherCandidates = (base: string, token: string, classId: string, search: string, options: TeachingRequestOptions = {}) =>
  req<{ items: TeachingTeacher[]; truncated: boolean }>(base, token, `teaching/classes/${enc(classId)}/teachers/candidates`, options, { query: { search } }).then(r => r.items);
export const fetchTeachingClassExpiryImpact = (base: string, token: string, classId: string, expiresAt: string, options: TeachingRequestOptions = {}) =>
  req<TeachingClassImpact>(base, token, `teaching/classes/${enc(classId)}/expiry-impact`, options, { query: { expiresAt } });
export const createTeachingClass = (base: string, token: string, name: string, expiresAt: string, options: TeachingRequestOptions & { operationId?: string; teacherIds?: string[] } = {}) =>
  req<TeachingClass>(base, token, 'teaching/classes', options, { method: 'POST', body: { name, expiresAt, operationId: options.operationId, teacherIds: options.teacherIds } });
export const updateTeachingClass = (base: string, token: string, classId: string,
  input: { name: string; expiresAt: string; expectedVersion: number; impactToken?: string; confirmImpact?: boolean }, options: TeachingRequestOptions = {}) =>
  req<TeachingClass>(base, token, `teaching/classes/${enc(classId)}`, options, { method: 'PATCH', body: input });
export const deleteTeachingClass = (base: string, token: string, classId: string, options: TeachingRequestOptions = {}) =>
  req<{ id: string; accountsRetained: boolean }>(base, token, `teaching/classes/${enc(classId)}`, options, { method: 'DELETE' });
export const bindClassTeacher = (base: string, token: string, classId: string, userId: string, options: TeachingRequestOptions = {}) =>
  req<TeachingClass>(base, token, `teaching/classes/${enc(classId)}/teachers`, options, { method: 'POST', body: { userId } });
export const unbindClassTeacher = (base: string, token: string, classId: string, userId: string, confirmSelf: boolean, options: TeachingRequestOptions = {}) =>
  req<{ lostAccess: boolean }>(base, token, `teaching/classes/${enc(classId)}/teachers/${enc(userId)}`, options, { method: 'DELETE', query: confirmSelf ? { confirmSelf: '1' } : undefined });
export const addLearnerToClass = (base: string, token: string, classId: string, userId: string, options: TeachingRequestOptions = {}) =>
  req<{ added: boolean }>(base, token, `teaching/classes/${enc(classId)}/learners`, options, { method: 'POST', body: { userId } });
export const removeClassLearner = (base: string, token: string, classId: string, userId: string, options: TeachingRequestOptions = {}) =>
  req<{ removed: boolean }>(base, token, `teaching/classes/${enc(classId)}/learners/${enc(userId)}`, options, { method: 'DELETE' });
export const transferClassLearner = (base: string, token: string, classId: string, userId: string,
  input: { targetClassId: string; username?: string; expectedVersion?: number; targetExpectedVersion: number }, options: TeachingRequestOptions = {}) =>
  req<{ classId: string; learnerId: string; transferred: boolean }>(base, token, `teaching/classes/${enc(classId)}/learners/${enc(userId)}/transfer`, options, { method: 'POST', body: input });
export const restoreClassLearner = (base: string, token: string, classId: string, userId: string,
  input: { expectedVersion?: number; username?: string } = {}, options: TeachingRequestOptions = {}) =>
  req<{ restored: boolean }>(base, token, `teaching/classes/${enc(classId)}/learners/${enc(userId)}/restore`, options, { method: 'POST', body: input });

// --- Learners & Operations ---
export const fetchManagedLearnerPage = (base: string, token: string, options: TeachingListOptions = {}) =>
  req<TeachingPage<ManagedLearner>>(base, token, 'teaching/learners', options, { query: listQuery(options, { page: 1, pageSize: 25 }) });
export const fetchTeachingLearner = (base: string, token: string, userId: string, options: TeachingRequestOptions = {}) =>
  req<TeachingLearnerDetail>(base, token, `teaching/learners/${enc(userId)}`, options);
export const renameTeachingLearner = (base: string, token: string, userId: string, input: { displayName: string }, options: TeachingRequestOptions = {}) =>
  req<ManagedLearner>(base, token, `teaching/learners/${enc(userId)}`, options, { method: 'PATCH', body: input });
export const fetchTeachingLearnerAccountActions = (base: string, token: string, userId: string, options: TeachingRequestOptions = {}) =>
  req<TeachingLearnerAccountActions>(base, token, `teaching/learners/${enc(userId)}/account-actions`, options);
export const updateTeachingLearnerAccountStatus = (base: string, token: string, userId: string,
  input: { operationId: string; expectedVersion: number; status: 'active' | 'disabled' }, options: TeachingRequestOptions = {}) =>
  req<TeachingLearnerOperation>(base, token, `teaching/learners/${enc(userId)}/account-status`, options, { method: 'POST', body: input });
export const resetTeachingLearnerPassword = (base: string, token: string, userId: string,
  input: { operationId: string; expectedVersion: number; password?: string }, options: TeachingRequestOptions = {}) =>
  req<TeachingLearnerOperation>(base, token, `teaching/learners/${enc(userId)}/reset-password`, options, { method: 'POST', body: input });
export const deleteTeachingLearnerAccount = (base: string, token: string, userId: string,
  input: { operationId: string; expectedVersion: number }, options: TeachingRequestOptions = {}) =>
  req<TeachingLearnerOperation>(base, token, `teaching/learners/${enc(userId)}/delete-account`, options, { method: 'POST', body: input });
export const readTeachingLearnerPassword = (base: string, token: string, id: string, options: TeachingRequestOptions = {}) =>
  req<AccountPasswordRecord>(base, token, `teaching/learners/${enc(id)}/password-record`, options, { method: 'POST', cache: 'no-store' });
export const createTeachingLearner = (base: string, token: string, classId: string,
  input: { operationId: string; username: string; displayName?: string; password?: string; studentNo?: string; email?: string; expectedVersion: number }, options: TeachingRequestOptions = {}) =>
  req<TeachingLearnerOperation>(base, token, `teaching/classes/${enc(classId)}/learners/create`, options, { method: 'POST', body: input });
export const fetchTeachingLearnerOperations = (base: string, token: string, page: number, options: TeachingRequestOptions & { userId?: string; classId?: string; pageSize?: number } = {}) =>
  req<TeachingLearnerOperationPage>(base, token, 'teaching/learner-operations', options, { query: { page, userId: options.userId, classId: options.classId, pageSize: options.pageSize } });
export const fetchTeachingLearnerOperation = (base: string, token: string, operationId: string, options: TeachingRequestOptions = {}) =>
  req<TeachingLearnerOperation>(base, token, `teaching/learner-operations/${enc(operationId)}`, options);
export const retryTeachingLearnerOperation = (base: string, token: string, operationId: string, options: TeachingRequestOptions = {}) =>
  req<TeachingLearnerOperation>(base, token, `teaching/learner-operations/${enc(operationId)}/retry`, options, { method: 'POST' });
export const reconcileTeachingLearnerOperation = (base: string, token: string, operationId: string,
  input: { subject?: string; expectedUpdatedAt: string; resetExpiredCredential?: boolean; password?: string }, options: TeachingRequestOptions = {}) =>
  req<TeachingLearnerOperation>(base, token, `teaching/learner-operations/${enc(operationId)}/reconcile`, options, { method: 'POST', body: input });
export const claimTeachingLearnerCredential = (base: string, token: string, operationId: string, options: TeachingRequestOptions = {}) =>
  req<AccountPasswordRecord>(base, token, `teaching/learner-operations/${enc(operationId)}/credential`, options, { method: 'POST', cache: 'no-store' });

// --- Imports & Password Reset Batches ---
export const previewSingleClassImport = (base: string, token: string, classId: string,
  input: { filename: string; contentBase64: string }, options: TeachingRequestOptions = {}) =>
  req<SingleClassImportPreview>(base, token, `teaching/classes/${enc(classId)}/imports/preview`, options, { method: 'POST', body: input });
export const confirmTeachingImport = (base: string, token: string, classId: string, input: TeachingImportInput, options: TeachingRequestOptions = {}) =>
  req<TeachingImportDetail>(base, token, `teaching/classes/${enc(classId)}/imports`, options, { method: 'POST', cache: 'no-store', body: input });
export const fetchTeachingImports = (base: string, token: string, options: TeachingListOptions = {}) =>
  req<TeachingPage<TeachingImportBatch>>(base, token, 'teaching/imports', options, { query: listQuery(options, { page: 1, pageSize: 25 }), cache: 'no-store' });
export const fetchTeachingImport = (base: string, token: string, batchId: string, options: TeachingRequestOptions & { page?: number; pageSize?: number } = {}) =>
  req<TeachingImportDetail>(base, token, `teaching/imports/${enc(batchId)}`, options, { query: { page: options.page ?? 1, pageSize: options.pageSize ?? 25 }, cache: 'no-store' });
export const updateTeachingImport = (base: string, token: string, batchId: string, action: 'retry' | 'stop', expectedRevision: number, options: TeachingRequestOptions = {}) =>
  req<TeachingImportDetail>(base, token, `teaching/imports/${enc(batchId)}/${action}`, options, { method: 'POST', cache: 'no-store', body: { expectedRevision } });
export const renewTeachingImportCredential = (base: string, token: string, batchId: string, rowId: string,
  input: { expectedUpdatedAt: string; password?: string }, options: TeachingRequestOptions = {}) =>
  req<TeachingImportDetail>(base, token, `teaching/imports/${enc(batchId)}/rows/${enc(rowId)}/renew-credential`, options, { method: 'POST', cache: 'no-store', body: input });
export const downloadTeachingImport = (base: string, token: string, batchId: string, operationIds: string[] | null, options: TeachingRequestOptions = {}) =>
  req<Blob>(base, token, `teaching/imports/${enc(batchId)}/${operationIds ? 'credentials' : 'result'}`, options, {
    method: operationIds ? 'POST' : 'GET', cache: 'no-store', body: operationIds ? { operationIds } : undefined, responseType: 'blob',
  });
export const readTeachingImportPasswords = (base: string, token: string, id: string, operationIds: string[], options: TeachingRequestOptions = {}) =>
  req<{ items: AccountPasswordRecord[] }>(base, token, `teaching/imports/${enc(id)}/password-records`, options, { method: 'POST', cache: 'no-store', body: { operationIds } });
export const fetchLegacyTeachingImports = (base: string, token: string, options: TeachingListOptions = {}) =>
  req<TeachingPage<LegacyTeachingImportRow>>(base, token, 'identity/imports/legacy', options, { query: listQuery(options, { page: 1, pageSize: 25 }), cache: 'no-store' });
export const fetchLegacyTeachingImport = (base: string, token: string, batchId: string, operationKey: string, options: TeachingRequestOptions = {}) =>
  req<LegacyTeachingImportRow>(base, token, `identity/imports/${enc(batchId)}/rows/${enc(operationKey)}/reconciliation`, options, { cache: 'no-store' });
export const reconcileLegacyTeachingImport = (base: string, token: string, batchId: string, operationKey: string,
  input: { expectedSnapshot: string; subject: string; issuer: string }, options: TeachingRequestOptions = {}) =>
  req<LegacyTeachingImportRow>(base, token, `identity/imports/${enc(batchId)}/rows/${enc(operationKey)}/reconciliation`, options, { method: 'POST', cache: 'no-store', body: input });
export const createTeachingPasswordReset = (base: string, token: string, input: TeachingPasswordResetInput, options: TeachingRequestOptions = {}) =>
  req<TeachingPasswordResetBatch>(base, token, 'teaching/learner-password-resets', options, { method: 'POST', cache: 'no-store', body: input });
export const fetchTeachingPasswordReset = (base: string, token: string, id: string, options: TeachingRequestOptions & { page?: number; pageSize?: number } = {}) =>
  req<TeachingPasswordResetBatch>(base, token, `teaching/learner-password-resets/${enc(id)}`, options, { query: { page: options.page ?? 1, pageSize: options.pageSize ?? 25 }, cache: 'no-store' });
export const readTeachingPasswordResetPasswords = (
  base: string,
  token: string,
  id: string,
  operationIds: string[],
  options: TeachingRequestOptions = {},
) =>
  req<{ batchId: string; items: AccountPasswordRecord[] }>(
    base,
    token,
    `teaching/learner-password-resets/${enc(id)}/password-records`,
    options,
    { method: 'POST', cache: 'no-store', body: { operationIds } },
  );
export const downloadTeachingPasswordResetPasswords = (base: string, token: string, id: string, operationIds: string[], options: TeachingRequestOptions = {}) =>
  req<Blob>(base, token, `teaching/learner-password-resets/${enc(id)}/password-records.xlsx`, options, { method: 'POST', cache: 'no-store', body: { operationIds }, responseType: 'blob' });

export async function downloadTeachingClassAccounts(base: string, token: string, classId: string, userIds: string[], options: TeachingRequestOptions = {}) {
  const response = await fetch(`${base}/admin/teaching/classes/${enc(classId)}/learners/accounts.xlsx`, {
    method: 'POST', cache: 'no-store', signal: options.signal, headers: createAdminHeaders(token, options.workspaceId), body: JSON.stringify({ userIds }),
  });
  if (!response.ok) await readJson<never>(response, token);
  if (!response.headers.get('content-type')?.startsWith('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')) {
    throw new Error('未收到有效的 Excel 文件，请重试。');
  }
  return response.blob();
}
