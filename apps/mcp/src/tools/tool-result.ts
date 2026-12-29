import { PlatformApiError } from '@aliyun-cyber-range/platform-api-client';
import { suggestSimilarTools } from '@aliyun-cyber-range/scenario-runtime';

export type ToolErrorCategory =
  | 'validation'
  | 'auth'
  | 'permission'
  | 'confirmation_required'
  | 'not_found'
  | 'conflict'
  | 'rate_limit'
  | 'upstream';

export interface StructuredToolError {
  code: string;
  category: ToolErrorCategory;
  message: string;
  retryable: boolean;
  retryAfterSeconds?: number;
  hint?: string;
  suggestion?: string;
  suggestions?: string[];
  actions?: string[];
}

export interface CompletenessMeta {
  total?: number;
  count?: number;
  page?: number;
  pageSize?: number;
  complete?: boolean;
  hasMore?: boolean;
}

const DEFAULT_SECRET_KEYS = new Set([
  'password',
  'custompassword',
  'defaultpassword',
  'accesskeyid',
  'accesskeysecret',
  'encryptedaccesskeyid',
  'encryptedaccesskeysecret',
  'runtimecredentials',
  'credentials',
  'authorization',
  'accesstoken',
  'refreshtoken',
  'token',
  'secret',
  'privatekey',
  'tempurlkey',
  'ssh',
  'vncurl',
]);

export function redactSensitiveFields<T>(value: T, secretKeys: ReadonlySet<string> = DEFAULT_SECRET_KEYS): T {
  if (Array.isArray(value)) return value.map((item) => redactSensitiveFields(item, secretKeys)) as T;
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .filter(([key]) => !secretKeys.has(key.toLowerCase()))
      .map(([key, child]) => [key, redactSensitiveFields(child, secretKeys)]),
  ) as T;
}

export function sanitizeToolError(error: unknown, input?: unknown): unknown {
  const secrets: string[] = [];
  function collect(value: unknown) {
    if (!value || typeof value !== 'object') return;
    for (const [key, child] of Object.entries(value)) {
      if (DEFAULT_SECRET_KEYS.has(key.toLowerCase()) && typeof child === 'string' && child.length) {
        secrets.push(child);
      } else {
        collect(child);
      }
    }
  }
  collect(input);

  function redact(value: unknown): unknown {
    if (typeof value === 'string') {
      return secrets.reduce((text, secret) => text.replaceAll(secret, '[redacted]'), value);
    }
    if (Array.isArray(value)) return value.map(redact);
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => !DEFAULT_SECRET_KEYS.has(key.toLowerCase()))
        .map(([key, child]) => [key, redact(child)]),
    );
  }
  return redact(error);
}

export function classifyToolError(error: unknown, input?: unknown, toolName?: string): StructuredToolError {
  const sanitized = sanitizeToolError(
    error instanceof PlatformApiError ? (error.details ?? { status: error.status, message: error.message }) : error,
    input,
  );
  const record = sanitized && typeof sanitized === 'object' && !Array.isArray(sanitized)
    ? sanitized as Record<string, unknown>
    : null;
  const status = error instanceof PlatformApiError
    ? error.status
    : typeof record?.statusCode === 'number'
      ? record.statusCode
      : typeof record?.status === 'number'
        ? record.status
        : undefined;
  const rawCode = typeof record?.code === 'string' ? record.code : undefined;
  const rawMessage = typeof record?.message === 'string'
    ? record.message
    : error instanceof Error
      ? String(sanitizeToolError(error.message, input))
      : 'MCP tool call failed';
  const retryAfter = typeof record?.retryAfterSeconds === 'number'
    ? record.retryAfterSeconds
    : typeof record?.retry_after_seconds === 'number'
      ? record.retry_after_seconds
      : undefined;

  if (rawCode === 'CONFIRMATION_REQUIRED') {
    return {
      code: 'CONFIRMATION_REQUIRED',
      category: 'confirmation_required',
      message: rawMessage,
      retryable: false,
      hint: '该操作需要用户明确确认后，保留原业务参数并回传 confirmationId 与 idempotencyKey。',
      actions: ['向用户展示影响摘要并请求明确确认', '确认后原样携带 confirmationId 与 idempotencyKey 重新执行'],
    };
  }
  if (rawMessage.startsWith('Unknown tool:')) {
    const unknown = toolName ?? rawMessage.replace('Unknown tool:', '').trim();
    const suggestions = suggestSimilarTools(unknown, 5);
    return {
      code: 'UNKNOWN_TOOL',
      category: 'not_found',
      message: rawMessage,
      retryable: false,
      suggestion: suggestions[0],
      suggestions,
      hint: suggestions.length ? `建议使用相似工具：${suggestions.join(', ')}` : '请通过 cyber-range://schema 或 mcp schema 渐进查询正确工具名。',
    };
  }
  if (rawMessage.startsWith('Invalid input') || status === 400 || status === 422) {
    return {
      code: rawCode ?? 'VALIDATION_ERROR',
      category: 'validation',
      message: rawMessage,
      retryable: false,
      hint: '请查询该工具的 leaf Schema 核对参数字段与约束，修正后最多重试一次。',
    };
  }
  if (status === 401) {
    return {
      code: rawCode ?? 'UNAUTHORIZED',
      category: 'auth',
      message: rawMessage,
      retryable: false,
      hint: '当前认证凭据无效或已过期，请重新完成 OAuth/OIDC 登录。',
    };
  }
  if (status === 403 || rawMessage.startsWith('Forbidden tool:')) {
    return {
      code: rawCode ?? 'FORBIDDEN',
      category: 'permission',
      message: rawMessage,
      retryable: false,
      hint: '当前账号或工作空间缺少该操作权限，禁止通过其他工具或参数绕过。',
    };
  }
  if (status === 404) {
    return {
      code: rawCode ?? 'NOT_FOUND',
      category: 'not_found',
      message: rawMessage,
      retryable: false,
      hint: '目标资源不存在或不在当前工作空间内，请先通过列表工具重新核实真实 ID。',
    };
  }
  if (status === 409) {
    return {
      code: rawCode ?? 'CONFLICT',
      category: 'conflict',
      message: rawMessage,
      retryable: false,
      hint: '资源版本或状态已变化，请先重新读取最新详情再决定下一步操作。',
    };
  }
  if (status === 429) {
    return {
      code: rawCode ?? 'RATE_LIMITED',
      category: 'rate_limit',
      message: rawMessage,
      retryable: true,
      ...(retryAfter !== undefined ? { retryAfterSeconds: retryAfter } : {}),
      hint: '服务端触发限流，请按 retryAfterSeconds 稍后做有界重试。',
    };
  }
  return {
    code: rawCode ?? (status && status >= 500 ? `UPSTREAM_${status}` : 'UPSTREAM_ERROR'),
    category: 'upstream',
    message: rawMessage,
    retryable: status === undefined || status >= 500,
    ...(retryAfter !== undefined ? { retryAfterSeconds: retryAfter } : {}),
    hint: '若写操作结果未知，请先通过只读查询或 provision_job_get 核实真实状态，禁止盲目重放。',
  };
}

export function extractCompletenessMeta(data: unknown): CompletenessMeta | undefined {
  if (Array.isArray(data)) {
    return { count: data.length, total: data.length, complete: true, hasMore: false };
  }
  if (!data || typeof data !== 'object') return undefined;
  const record = data as Record<string, unknown>;
  const items = Array.isArray(record.items) ? record.items : undefined;
  const total = typeof record.total === 'number' ? record.total : undefined;
  const page = typeof record.page === 'number' ? record.page : undefined;
  const pageSize = typeof record.pageSize === 'number' ? record.pageSize : undefined;
  const explicitComplete = typeof record.complete === 'boolean' ? record.complete : undefined;
  if (items === undefined && total === undefined && explicitComplete === undefined) return undefined;
  const count = items?.length;
  const hasMore =
    total !== undefined && page !== undefined && pageSize !== undefined
      ? page * pageSize < total
      : total !== undefined && count !== undefined
        ? count < total
        : explicitComplete !== undefined
          ? !explicitComplete
          : undefined;
  const complete = explicitComplete ?? (hasMore !== undefined ? !hasMore : undefined);
  return {
    ...(total !== undefined ? { total } : {}),
    ...(count !== undefined ? { count } : {}),
    ...(page !== undefined ? { page } : {}),
    ...(pageSize !== undefined ? { pageSize } : {}),
    ...(complete !== undefined ? { complete } : {}),
    ...(hasMore !== undefined ? { hasMore } : {}),
  };
}

export function toToolResult(
  data: unknown,
  isError = false,
  meta?: Record<string, unknown>,
) {
  const structuredContent = { result: data };
  const completeness = !isError ? extractCompletenessMeta(data) : undefined;
  const mergedMeta = {
    ...(completeness ? { completeness } : {}),
    ...(meta ?? {}),
  };
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(structuredContent, null, 2) }],
    structuredContent,
    ...(isError ? { isError: true } : {}),
    ...(Object.keys(mergedMeta).length > 0 ? { _meta: mergedMeta } : {}),
  };
}
