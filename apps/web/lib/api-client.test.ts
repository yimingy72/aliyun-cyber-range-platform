import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  AdminApiError,
  apiRequest,
  buildQuery,
  confirmablePost,
  createAdminHeaders,
  isVncProxySessionEndpoint,
  resolveAllowedVncEmbedUrl,
  resolveSameOriginContainerProxyUrl,
  resolveSameOriginProxyApiBaseUrl,
  resolveSameOriginVncUrl,
  subscribeUnauthorized,
} from './api-client';
import { clearAdminSession, writeAdminSession } from './admin-auth-storage';
import { setCloudWorkspaceSelection } from './cloud-workspace-selection';

describe('api-client', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
    writeAdminSession({ token: 'tok', profile: { id: 'admin', username: 'admin', role: 'admin' } });
    setCloudWorkspaceSelection('admin', 'ws-1');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    setCloudWorkspaceSelection('admin', null);
    clearAdminSession();
  });

  it('builds auth/workspace headers and omits empty query params', () => {
    expect(createAdminHeaders('tok', 'ws-1', { 'x-idempotency-key': 'k1', 'x-empty': undefined })).toEqual({
      Authorization: 'Bearer tok',
      'Content-Type': 'application/json',
      'x-cloud-workspace-id': 'ws-1',
      'x-idempotency-key': 'k1',
    });
    expect(buildQuery({ page: 2, q: 'web', empty: '', nil: null, undef: undefined, flag: false }).toString()).toBe('page=2&q=web&flag=false');
  });

  it('parses json/text/void responses, surfaces backend error message, and notifies 401 listeners', async () => {
    const onUnauthorized = vi.fn();
    const unsub = subscribeUnauthorized(onUnauthorized);
    try {
      fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 200 }));
      expect(await apiRequest('http://api.local', 'tok', '/v1/items', { query: { page: 1 } })).toEqual({ ok: true });
      expect(fetchMock.mock.calls[0]![0]).toBe('http://api.local/v1/items?page=1');

      fetchMock.mockResolvedValueOnce(new Response('csv-body', { status: 200 }));
      expect(await apiRequest<string>('http://api.local', 'tok', '/v1/export', { responseType: 'text' })).toBe('csv-body');

      fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
      expect(await apiRequest('http://api.local', 'tok', '/v1/items/1', { method: 'DELETE', responseType: 'void' })).toBeUndefined();

      fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ message: '会话已过期' }), { status: 401 }));
      await expect(apiRequest('http://api.local', 'tok', '/v1/me')).rejects.toMatchObject({
        name: 'AdminApiError',
        status: 401,
        message: '会话已过期',
      });
      expect(onUnauthorized).toHaveBeenCalledTimes(1);
      expect(onUnauthorized.mock.calls[0]![0]).toBe('tok');
      expect(onUnauthorized.mock.calls[0]![1]).toBeInstanceOf(AdminApiError);
    } finally {
      unsub();
    }
  });

  it('completes 409 CONFIRMATION_REQUIRED challenge and rejects mismatched envelope or switched workspace', async () => {
    const op = { idempotencyKey: 'idem-1' };
    const verify = vi.fn();
    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 'CONFIRMATION_REQUIRED', confirmationId: 'conf-9', idempotencyKey: 'idem-1', target: 'r1' }), { status: 409 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ accepted: true }), { status: 200 }));

    const result = await confirmablePost('http://api.local', 'tok', '/v1/destroy', { id: 'r1' }, op, {
      workspaceMismatchMessage: '工作空间已切换',
      verifyEnvelope: verify,
    });
    expect(result).toEqual({ accepted: true });
    expect(verify).toHaveBeenCalledTimes(1);
    expect((fetchMock.mock.calls[1]![1] as RequestInit).headers).toMatchObject({
      'x-idempotency-key': 'idem-1',
      'x-confirmation-id': 'conf-9',
    });

    // Rejects mismatched idempotencyKey in 409 envelope
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ code: 'CONFIRMATION_REQUIRED', confirmationId: 'conf-2', idempotencyKey: 'wrong' }), { status: 409 }));
    await expect(confirmablePost('http://api.local', 'tok', '/v1/destroy', {}, { idempotencyKey: 'idem-2' }, {
      workspaceMismatchMessage: '工作空间已切换',
      verifyEnvelope: () => undefined,
    })).rejects.toThrow('服务端确认信息与当前请求不符');

    // Rejects workspace switch between challenge and retry
    fetchMock.mockImplementationOnce(async () => {
      setCloudWorkspaceSelection('admin', 'ws-2');
      return new Response(JSON.stringify({ code: 'CONFIRMATION_REQUIRED', confirmationId: 'conf-3', idempotencyKey: 'idem-3' }), { status: 409 });
    });
    await expect(confirmablePost('http://api.local', 'tok', '/v1/destroy', {}, { idempotencyKey: 'idem-3' }, {
      workspaceMismatchMessage: '工作空间已切换',
      verifyEnvelope: () => undefined,
    })).rejects.toThrow('工作空间已切换');
  });

  it('enforces same-origin proxy & VNC/container URL allowlist guards', () => {
    expect(isVncProxySessionEndpoint('/api/v1/instances/1/open-vnc')).toBe(true);
    expect(isVncProxySessionEndpoint('/api/v1/teaching/class-hosts/vnc?id=1')).toBe(true);
    expect(isVncProxySessionEndpoint('/api/v1/instances/1')).toBe(false);

    expect(resolveSameOriginProxyApiBaseUrl('/api')).toBe(`${window.location.origin}/api`);
    expect(resolveSameOriginProxyApiBaseUrl('https://remote.example/api')).toBe(`${window.location.origin}/api`);

    expect(resolveSameOriginContainerProxyUrl('/container-proxy/abc/token')).toBe(`${window.location.origin}/container-proxy/abc/token`);
    expect(resolveSameOriginContainerProxyUrl('//evil.example/container-proxy/abc')).toBeNull();
    expect(resolveSameOriginContainerProxyUrl('https://evil.example/container-proxy/abc')).toBeNull();
    expect(resolveSameOriginContainerProxyUrl('/container-proxy/a\r\nb')).toBeNull();

    // Same-origin rewrite for /vnc-proxy/ from configured API origin, and strict embed allowlist
    expect(resolveSameOriginVncUrl('https://remote.example/vnc-proxy/s1?t=1', 'https://remote.example/api')).toBe(`${window.location.origin}/vnc-proxy/s1?t=1`);
    expect(resolveAllowedVncEmbedUrl('/vnc-proxy/s1', '/api')).toBe(`${window.location.origin}/vnc-proxy/s1`);
    expect(resolveAllowedVncEmbedUrl('https://g.alicdn.com/aliyun/ecs-workbench/vnc.html', '/api')).toBe('https://g.alicdn.com/aliyun/ecs-workbench/vnc.html');
    expect(resolveAllowedVncEmbedUrl('http://g.alicdn.com/aliyun/ecs-workbench/vnc.html', '/api')).toBeNull();
    expect(resolveAllowedVncEmbedUrl('javascript:alert(1)', '/api')).toBeNull();
    expect(resolveAllowedVncEmbedUrl('https://user:pass@vnc.example/session', '/api')).toBeNull();
    expect(resolveAllowedVncEmbedUrl('/vnc-proxy/../../etc/passwd', '/api')).toBeNull();
  });
});
