import { buildAdminOidcAuthorizeUrl, type AdminOidcAuthorizeInput } from './admin-oidc';
import { resolveAdminApiBaseUrl } from './admin-api-base-url';
import { isKeycloakAuthMode } from './runtime-config';

export type LearnerLoginClass = { id: string; name: string; code: string };

export class LearnerLoginError extends Error {
  constructor(readonly status: number) {
    super(status === 429 ? '查询过于频繁，请稍后再试。' : '学员登录暂不可用，请重试或联系平台管理员。');
  }
}

async function post(path: string, body: object, signal?: AbortSignal) {
  const response = await fetch(`${resolveAdminApiBaseUrl()}/auth/learners/${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    cache: 'no-store', redirect: 'error', signal,
  });
  if (!response.ok) throw new LearnerLoginError(response.status);
  return response.json();
}

export async function fetchLearnerLoginClasses(username: string, signal?: AbortSignal): Promise<LearnerLoginClass[]> {
  const result = await post('classes', { username: username.trim() }, signal);
  if (!Array.isArray(result?.classes) || result.classes.length > 10 || result.classes.some((item: LearnerLoginClass) =>
    !item || typeof item.id !== 'string' || !item.id || typeof item.name !== 'string' || typeof item.code !== 'string')) {
    throw new LearnerLoginError(503);
  }
  return result.classes.map(({ id, name, code }: LearnerLoginClass) => ({ id, name, code }));
}

export async function buildLearnerOidcAuthorizeUrl(input: AdminOidcAuthorizeInput & {
  username: string; classId: string; signal?: AbortSignal;
}) {
  if (!isKeycloakAuthMode()) throw new LearnerLoginError(503);
  const authorization = await buildAdminOidcAuthorizeUrl(input);
  input.signal?.throwIfAborted();
  const context = await post('login-context', {
    username: input.username.trim(), classId: input.classId, state: authorization.state, codeChallenge: authorization.codeChallenge,
  }, input.signal);
  input.signal?.throwIfAborted();
  if (typeof context?.contextId !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(context.contextId)
    || typeof context.loginHint !== 'string' || !context.loginHint.trim()
    || typeof context.expiresAt !== 'string' || !(Date.parse(context.expiresAt) > Date.now())) throw new LearnerLoginError(503);
  const url = new URL(authorization.url);
  url.searchParams.set('login_hint', context.loginHint);
  url.searchParams.set('prompt', 'login');
  return { ...authorization, url: url.toString(), kind: 'learner' as const, learnerContextId: context.contextId };
}
