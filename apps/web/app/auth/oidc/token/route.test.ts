// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POST } from './route';

const fetchMock = vi.fn();
const contextId = 'c'.repeat(43);
const state = 's'.repeat(43);
const verifier = 'v'.repeat(43);
const tokens = { access_token: 'private-access-token', refresh_token: 'private-refresh-token', id_token: 'private-id-token', expires_in: 300 };
const code = () => new URLSearchParams({ grant_type: 'authorization_code', code: 'one-time-code', code_verifier: verifier,
  redirect_uri: 'http://localhost:3000/admin/callback', state, login_kind: 'learner', learner_context: contextId });
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
const request = (params = code(), origin = 'http://localhost:3000') => new Request('http://localhost:3000/auth/oidc/token', {
  method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/x-www-form-urlencoded' }, body: params,
});

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  vi.stubEnv('NEXT_PUBLIC_PLATFORM_AUTH_MODE', 'keycloak');
  vi.stubEnv('NEXT_PUBLIC_OIDC_CLIENT_ID', 'cyber-range');
  vi.stubEnv('OIDC_TOKEN_ENDPOINT', 'http://keycloak:8080/realms/cyber-range/protocol/openid-connect/token');
  vi.stubEnv('OIDC_UNIFIED_CLIENT_SECRET', 'server-only-secret');
  vi.stubEnv('OIDC_UNIFIED_WEB_REDIRECT_URI', 'http://localhost:3000/admin/callback');
  vi.stubEnv('PLATFORM_API_BASE_URL', 'http://api:3001');
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe('server OIDC token proxy', () => {
  it('returns learner tokens only after the fixed API accepts their real identity and single-use context', async () => {
    fetchMock.mockResolvedValueOnce(json(tokens)).mockResolvedValueOnce(json({ ok: true }));
    const params = code();
    params.set('api_base_url', 'https://attacker.invalid');
    const response = await POST(request(params));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject(tokens);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(fetchMock.mock.calls[0][0]).toBe(process.env.OIDC_TOKEN_ENDPOINT);
    const upstreamBody = fetchMock.mock.calls[0][1].body as URLSearchParams;
    expect(upstreamBody.get('client_secret')).toBe('server-only-secret');
    expect(upstreamBody.has('learner_context')).toBe(false);
    expect(upstreamBody.has('state')).toBe(false);
    expect(String(fetchMock.mock.calls[1][0])).toBe('http://api:3001/auth/learners/complete');
    expect(fetchMock.mock.calls[1][1]).toMatchObject({ method: 'POST', cache: 'no-store', redirect: 'error',
      headers: { Authorization: 'Bearer private-access-token' } });
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({ contextId, state, codeVerifier: verifier });
  });

  it.each(['wrong-subject', 'expired-or-replayed', 'changed-class', 'mismatched-state-or-pkce'])('withholds every token when complete rejects %s', async () => {
    fetchMock.mockResolvedValueOnce(json(tokens)).mockResolvedValueOnce(json({ message: 'Rejected' }, 401));
    const response = await POST(request());
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'login_required', message: '登录未完成，请重新登录。' });
  });

  it.each(['missing-context', 'missing-kind', 'missing-state', 'staff-with-context', 'duplicate-context'])('rejects %s before contacting Keycloak', async failure => {
    const params = code();
    if (failure === 'missing-context') params.delete('learner_context');
    if (failure === 'missing-kind') params.delete('login_kind');
    if (failure === 'missing-state') params.delete('state');
    if (failure === 'staff-with-context') params.set('login_kind', 'staff');
    if (failure === 'duplicate-context') params.append('learner_context', contextId);
    const response = await POST(request(params));
    expect(response.status).toBe(400);
    expect(await response.text()).not.toContain(tokens.access_token);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('keeps staff code exchange working with a real API identity check and no learner context', async () => {
    const params = code(); params.set('login_kind', 'staff'); params.delete('learner_context');
    fetchMock.mockResolvedValueOnce(json(tokens)).mockResolvedValueOnce(json({ ok: true }));
    expect((await POST(request(params))).status).toBe(200);
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({});
  });

  it('completes the direct browser login using the original state and PKCE verifier', async () => {
    const params = code(); params.set('login_kind', 'browser'); params.delete('learner_context');
    fetchMock.mockResolvedValueOnce(json(tokens)).mockResolvedValueOnce(json({ ok: true }));
    expect((await POST(request(params))).status).toBe(200);
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({ browser: true, state, codeVerifier: verifier });
  });

  it('cannot bypass learner context by claiming that the callback is staff', async () => {
    const params = code(); params.set('login_kind', 'staff'); params.delete('learner_context');
    fetchMock.mockResolvedValueOnce(json(tokens)).mockResolvedValueOnce(json({ message: 'Class-managed identity requires context' }, 401));
    const response = await POST(request(params));
    expect(response.status).toBe(401);
    expect(await response.text()).not.toContain('private-');
  });

  it('refreshes existing staff or learner sessions only after current API lifecycle validation', async () => {
    fetchMock.mockResolvedValueOnce(json(tokens)).mockResolvedValueOnce(json({ id: 'current-user' }));
    const response = await POST(request(new URLSearchParams({ grant_type: 'refresh_token', refresh_token: 'old-refresh-token' })));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject(tokens);
    expect(String(fetchMock.mock.calls[1][0])).toBe('http://api:3001/admin/session');
    expect(fetchMock.mock.calls[1][1]).toMatchObject({ method: 'GET', headers: { Authorization: 'Bearer private-access-token' } });
    expect(fetchMock.mock.calls[1][1].body).toBeUndefined();
  });

  it('withholds renewed tokens after the account is disabled, removed, or expired', async () => {
    fetchMock.mockResolvedValueOnce(json(tokens)).mockResolvedValueOnce(json({ message: 'Account unavailable' }, 401));
    const response = await POST(request(new URLSearchParams({ grant_type: 'refresh_token', refresh_token: 'old-refresh-token' })));
    expect(response.status).toBe(401);
    expect(await response.text()).not.toContain('private-');
  });

  it.each(['network', 'invalid-json', 'invalid-result'])('withholds tokens on API %s', async failure => {
    fetchMock.mockResolvedValueOnce(json(tokens));
    if (failure === 'network') fetchMock.mockRejectedValueOnce(new TypeError('network unavailable'));
    else fetchMock.mockResolvedValueOnce(failure === 'invalid-json' ? new Response('invalid-json') : json({ ok: false }));
    const response = await POST(request());
    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain('private-');
  });

  it('requires fixed server API configuration and a matching browser origin', async () => {
    expect((await POST(request(code(), 'https://attacker.invalid'))).status).toBe(403);
    vi.stubEnv('PLATFORM_API_BASE_URL', '');
    expect((await POST(request())).status).toBe(503);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
