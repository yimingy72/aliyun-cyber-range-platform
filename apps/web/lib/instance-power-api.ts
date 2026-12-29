import { apiRequest, confirmablePost, type ConfirmableOperation } from './api-client';
import type { InstancePowerAction, InstancePowerPreview, InstancePowerTarget, InstancePowerView } from './admin-types';

export type PowerOperation = ConfirmableOperation;

const FALLBACK_ERR = '电源任务请求未完成，请核对原任务。';
const powerPath = (target: InstancePowerTarget) => `/admin/instance-power/${target.classTiming ? 'teaching_single' : target.kind}/${encodeURIComponent(target.id)}`;

export function fetchInstancePower(base: string, token: string, target: InstancePowerTarget, signal?: AbortSignal) {
  return apiRequest<InstancePowerView>(base, token, powerPath(target), { signal, fallbackErrorMessage: FALLBACK_ERR });
}

export function previewInstancePower(base: string, token: string, target: InstancePowerTarget, action: InstancePowerAction, scheduledAt?: string, signal?: AbortSignal) {
  return apiRequest<InstancePowerPreview>(base, token, `${powerPath(target)}/preview`, {
    query: { action, scheduledAt },
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(180_000)]) : AbortSignal.timeout(180_000),
    fallbackErrorMessage: FALLBACK_ERR,
  });
}

export async function submitInstancePower(base: string, token: string, preview: InstancePowerPreview, operation: PowerOperation, signal?: AbortSignal) {
  type PowerEnvelope = { summary?: { action?: string; scheduledAt?: string | null; instances?: Array<{ id: string; hostCount: number }> } };
  const result = await confirmablePost<Record<string, unknown>, PowerEnvelope>(
    base, token, powerPath(preview.target),
    { action: preview.action, planDigest: preview.planDigest, ...(preview.scheduledAt ? { scheduledAt: preview.scheduledAt } : {}) },
    operation,
    {
      signal,
      fallbackErrorMessage: FALLBACK_ERR,
      workspaceMismatchMessage: '管理范围已切换，未继续提交电源操作。',
      verifyEnvelope(envelope) {
        if (
          envelope.summary?.action !== preview.action
          || envelope.summary.scheduledAt !== preview.scheduledAt
          || JSON.stringify(envelope.summary.instances?.map((row) => [row.id, row.hostCount]))
            !== JSON.stringify(preview.plans.map((row) => [row.instanceId, row.hosts.length]))
        ) {
          throw new Error('服务端确认目标与当前电源预览不符，未执行。');
        }
      },
    },
  );
  return 'result' in result && result.result && typeof result.result === 'object' ? result.result : result;
}

export function cancelInstancePowerSchedule(base: string, token: string, target: InstancePowerTarget, schedules: Array<{ instanceId: string; scheduleId: string; revision: number }>, operation: PowerOperation, signal?: AbortSignal) {
  return apiRequest(base, token, `${powerPath(target)}/cancel`, {
    method: 'POST', body: { schedules }, signal, fallbackErrorMessage: FALLBACK_ERR,
    headers: { 'x-idempotency-key': operation.idempotencyKey, 'x-confirmation-id': operation.confirmationId },
  });
}

export function verifyInstancePowerJob(base: string, token: string, target: InstancePowerTarget, jobId: string) {
  return apiRequest(base, token, `${powerPath(target)}/jobs/${encodeURIComponent(jobId)}/verify`, {
    method: 'POST', body: {}, fallbackErrorMessage: FALLBACK_ERR,
  });
}
