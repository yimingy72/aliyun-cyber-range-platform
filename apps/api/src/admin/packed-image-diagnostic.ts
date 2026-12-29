import type { AdminRepository, PackedImageArtifactRecord, RangeInstanceRecord } from './admin.repository';
import { AliyunImageRpcError } from './aliyun-image-rpc';
import { OpenStackRequestError } from './openstack-client';

const PHASES = ['unknown', 'source_disk_inventory', 'create_image', 'create_response', 'persist_image', 'persist_asset', 'account_context', 'describe_image', 'rejection_audit', 'verify_image', 'snapshot_verify', 'snapshot_ledger', 'snapshot_tagging', 'persist_catalog', 'cleanup'] as const;
export type PackedImagePhase = typeof PHASES[number];
const CHECKS = ['snapshot_response_shape', 'snapshot_source', 'snapshot_coverage', 'snapshot_image_binding', 'snapshot_namespace_tags', 'snapshot_owner_tags', 'snapshot_tag_response'] as const;
type PackedImageCheck = typeof CHECKS[number];
const SHAPE_FIELDS = ['Images', 'ShareReference', 'CopyFromRemote', 'SnapshotType', 'SnapshotState', 'CreateTime', 'DiskId'] as const;
const SHAPES = ['missing', 'null', 'array', 'object', 'string', 'number', 'boolean', 'other'] as const;
const PROOF_CHECKS = ['validBaseline', 'newSnapshot', 'regionMatches', 'sourceDiskMatches', 'privateSnapshot', 'notCopied', 'notShared'] as const;
const PREFIX = 'packed-image-diagnostic:';
export class PackedImageVerificationError extends Error {
  constructor(readonly verificationCheck: PackedImageCheck, readonly details?: { snapshotFieldShapes?: Record<string, string>; snapshotChecks?: Record<string, boolean>; failedResourceCodes?: string[]; cloudRequestId?: string }, readonly phase?: PackedImagePhase) {
    super(`镜像验证不完整或标签失败（check=${verificationCheck}）。`);
  }
}
export function packedSnapshotFieldShapes(row: Record<string, unknown>) {
  return Object.fromEntries(SHAPE_FIELDS.map(key => [key, row[key] === undefined ? 'missing' : row[key] === null ? 'null' : Array.isArray(row[key]) ? 'array'
    : ['object', 'string', 'number', 'boolean'].includes(typeof row[key]) ? typeof row[key] : 'other']));
}
export class PackedImageCloudError extends Error {
  constructor(readonly phase: PackedImagePhase, readonly cloudErrorCode: string,
    readonly evidence?: { cloudRequestId?: string }) { super(`镜像云操作未完成（phase=${phase}; code=${cloudErrorCode}）。`); }
}
function safeCode(value: unknown, secrets: string[]) {
  return typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_.]{0,100}$/.test(value) && !secrets.filter(Boolean).some(secret => value.includes(secret)) ? value : 'UNKNOWN';
}
export function safePackedCloudCode(error: unknown, secrets: string[] = []) {
  const localCodes: Record<string, string> = {
    '打包资产配置无法验证或解密，请检查原加密密钥；恢复材料已保留。': 'OriginalConfigUnverifiable',
    '打包云账号或地域上下文不匹配。': 'SourceAccountMismatch',
    '打包资产的镜像来源或冻结上下文不匹配。': 'AssetSourceMismatch',
    '打包镜像资产的 owner、工作空间或来源不匹配，拒绝接管。': 'AssetOwnershipMismatch',
    '打包资产关联不匹配，拒绝替换原归属。': 'AssetBindingMismatch',
  };
  return safeCode(
    error instanceof AliyunImageRpcError
      ? error.cloudCode
      : error instanceof OpenStackRequestError
        ? error.code
        : error instanceof Error
          ? localCodes[error.message]
          : null,
    secrets,
  );
}
export function packedImageDiagnostic(error: unknown, phase: PackedImagePhase, secrets: string[] = []) {
  const evidence = error instanceof PackedImageCloudError
    ? error.evidence
    : error instanceof AliyunImageRpcError
      ? { cloudRequestId: error.requestId }
      : error instanceof OpenStackRequestError
        ? { cloudRequestId: error.requestId }
        : undefined;
  return { phase: error instanceof PackedImageCloudError ? error.phase : error instanceof PackedImageVerificationError && error.phase ? error.phase : phase,
    cloudErrorCode: error instanceof PackedImageCloudError ? safeCode(error.cloudErrorCode, secrets) : safePackedCloudCode(error, secrets), ...safeEvidence(evidence, secrets),
    ...safeVerification(error instanceof PackedImageVerificationError ? { verificationCheck: error.verificationCheck, ...error.details } : undefined, secrets) };
}
function safeVerification(value: unknown, secrets: string[] = []) {
  if (!value || typeof value !== 'object') return {};
  const v = value as Record<string, unknown>;
  const shapes = v.snapshotFieldShapes && typeof v.snapshotFieldShapes === 'object' ? v.snapshotFieldShapes as Record<string, unknown> : {};
  const checks = v.snapshotChecks && typeof v.snapshotChecks === 'object' ? v.snapshotChecks as Record<string, unknown> : {};
  const snapshotFieldShapes = Object.fromEntries(SHAPE_FIELDS.filter(key => SHAPES.includes(shapes[key] as typeof SHAPES[number])).map(key => [key, shapes[key]]));
  const snapshotChecks = Object.fromEntries(PROOF_CHECKS.filter(key => typeof checks[key] === 'boolean').map(key => [key, checks[key]]));
  const failedResourceCodes = Array.isArray(v.failedResourceCodes) ? [...new Set(v.failedResourceCodes.slice(0, 10).map(code => safeCode(code, secrets)))] : [];
  return { ...(CHECKS.includes(v.verificationCheck as PackedImageCheck) ? { verificationCheck: v.verificationCheck as PackedImageCheck } : {}),
    ...(Object.keys(snapshotFieldShapes).length ? { snapshotFieldShapes } : {}), ...(Object.keys(snapshotChecks).length ? { snapshotChecks } : {}),
    ...(failedResourceCodes.length ? { failedResourceCodes } : {}), ...safeEvidence({ cloudRequestId: v.cloudRequestId }, secrets) };
}
function safeEvidence(value: unknown, secrets: string[] = []) {
  if (!value || typeof value !== 'object') return {};
  const evidence = value as Record<string, unknown>;
  const excludesSecrets = (item: string) => !secrets.filter(Boolean).some(secret => item.includes(secret));
  return { ...(typeof evidence.cloudRequestId === 'string' && /^[A-Za-z0-9][A-Za-z0-9-]{0,127}$/.test(evidence.cloudRequestId) && excludesSecrets(evidence.cloudRequestId) ? { cloudRequestId: evidence.cloudRequestId } : {}) };
}
export function encodePackedImageDiagnostic(diagnostic: ReturnType<typeof packedImageDiagnostic>) { return `${PREFIX}${JSON.stringify(diagnostic)}`; }
export function readPackedImageDiagnostic(message: string | null) {
  if (message?.startsWith(PREFIX)) {
    try {
      const value = JSON.parse(message.slice(PREFIX.length));
      if (value && typeof value === 'object' && PHASES.includes(value.phase) && typeof value.cloudErrorCode === 'string' && /^[A-Za-z][A-Za-z0-9_.]{0,100}$/.test(value.cloudErrorCode))
        return { phase: value.phase as PackedImagePhase, cloudErrorCode: value.cloudErrorCode, ...safeEvidence(value), ...safeVerification(value) };
    } catch { /* Legacy or malformed messages never enter the read-only summary. */ }
  }
  return { phase: 'unknown' as const, cloudErrorCode: 'UNKNOWN' };
}
export function packedImageArtifactSummaries(instance: RangeInstanceRecord, rows: PackedImageArtifactRecord[], rangeProofIds = new Set<string>()) {
  const config = instance.singleInstanceConfig, owner = instance.ownerUserId ?? instance.createdBy;
  if (!owner || instance.instanceMode !== 'range' && (!config?.cloudAccountContextId || !config.cloudAccountUid || !config.regionId)) return [];
  return rows.filter(row => row.sourceRangeInstanceId === instance.id && row.ownerUserId === owner
    && (row.cloudProvider ?? 'alibaba_cloud') === instance.cloudProvider && (row.cloudWorkspaceId ?? 'legacy-unbound') === (instance.cloudWorkspaceId ?? 'legacy-unbound')
    && (instance.instanceMode === 'range' ? rangeProofIds.has(row.id) : row.cloudAccountContextId === config!.cloudAccountContextId && row.cloudAccountUid === config!.cloudAccountUid && row.regionId === config!.regionId
      && row.sourceHostKey === config!.hostKey)).map(row => ({ id: row.id, status: ['pending','creating','available','failed','deleting','deleted'].includes(row.status) ? row.status : 'unknown',
      cloudProvider: row.cloudProvider ?? 'alibaba_cloud', cloudAccountContextId: row.cloudAccountContextId, cloudAccountUid: row.cloudAccountUid, regionId: row.regionId,
      ownerUserId: row.ownerUserId, sourceRangeInstanceId: row.sourceRangeInstanceId, sourceInstanceId: row.sourceInstanceId, sourceDiskIds: row.sourceDiskIds,
      imageId: row.imageId, backingSnapshotIds: row.backingSnapshotIds, createdAt: row.createdAt, lastPolledAt: row.lastPolledAt, ...readPackedImageDiagnostic(row.errorMessage) }));
}

export async function rangePackedImageArtifactSummaries(_instance: RangeInstanceRecord, _repository: AdminRepository) {
  return [];
}
