import { apiRequest, confirmablePost, type ConfirmableOperation } from './api-client';
import type { InstancePowerTarget } from './admin-types';

export type ExpiryOperation = ConfirmableOperation;
export type ExpiryView = {
  instances: Array<{ id: string; name: string; status: string; expiresAt: string | null }>;
  jobs: Array<{ id: string; instanceId: string; status: string; previousExpiresAt: string | null; requestedExpiresAt: string; createdAt: string; error: string | null }>;
  warnings: string[];
};
export type ExpiryPreview = {
  target: InstancePowerTarget; expiresAt: string; planDigest: string; warnings: string[];
  plans: Array<{ instanceId: string; instanceName: string; expiresAt: string; requestedExpiresAt?: string; cloudReleaseAt?: string; hosts: Array<{ instanceId?: string; name?: string }> }>;
  skipped: Array<{ id: string; name: string; reason: string }>;
};

const FALLBACK_ERR = '回收时间请求未完成，请查看原任务。';
const expiryPath = (target: InstancePowerTarget) => `/admin/instance-expiry/${target.classTiming ? 'teaching_single' : target.kind}/${encodeURIComponent(target.id)}`;

export function fetchInstanceExpiry(base: string, token: string, target: InstancePowerTarget, signal?: AbortSignal) {
  return apiRequest<ExpiryView>(base, token, expiryPath(target), { signal, fallbackErrorMessage: FALLBACK_ERR });
}

export function previewInstanceExpiry(base: string, token: string, target: InstancePowerTarget, expiresAt: string, signal?: AbortSignal) {
  return apiRequest<ExpiryPreview>(base, token, `${expiryPath(target)}/preview`, {
    query: { expiresAt },
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(180_000)]) : AbortSignal.timeout(180_000),
    fallbackErrorMessage: FALLBACK_ERR,
  });
}

export function submitInstanceExpiry(base: string, token: string, preview: ExpiryPreview, operation: ExpiryOperation, signal?: AbortSignal) {
  type ExpiryEnvelope = { summary?: { target?: InstancePowerTarget; expiresAt?: string; planDigest?: string; instances?: Array<{ id: string; previousExpiresAt: string }> } };
  return confirmablePost<Record<string, unknown>, ExpiryEnvelope>(
    base, token, expiryPath(preview.target), { expiresAt: preview.expiresAt, planDigest: preview.planDigest }, operation,
    {
      signal,
      fallbackErrorMessage: FALLBACK_ERR,
      workspaceMismatchMessage: '管理范围已切换，未继续修改回收时间。',
      verifyEnvelope(envelope) {
        if (
          envelope.summary?.planDigest !== preview.planDigest
          || envelope.summary.expiresAt !== preview.expiresAt
          || Boolean(envelope.summary.target?.classTiming) !== Boolean(preview.target.classTiming)
          || envelope.summary.target?.kind !== preview.target.kind
          || envelope.summary.target?.id !== preview.target.id
          || JSON.stringify(envelope.summary.instances?.map((item) => [item.id, item.previousExpiresAt]))
            !== JSON.stringify(preview.plans.map((item) => [item.instanceId, item.expiresAt]))
        ) {
          throw new Error('服务端确认的实例或回收时间与预览不符，未执行修改。');
        }
      },
    },
  );
}

export function verifyInstanceExpiry(base: string, token: string, target: InstancePowerTarget, jobId: string) {
  return apiRequest(base, token, `${expiryPath(target)}/jobs/${encodeURIComponent(jobId)}/verify`, {
    method: 'POST', body: {}, fallbackErrorMessage: FALLBACK_ERR,
  });
}
