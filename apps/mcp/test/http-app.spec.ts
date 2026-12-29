import { request as httpRequest } from 'node:http';
import { describe, expect, it } from 'vitest';

import { createHttpApp } from '../src/http-app';
import { withMcpHttpServer } from './support/mcp-test-harness';

function postRawStatus(url: string, headers: Record<string, string | string[]>) {
  return new Promise<number | undefined>((resolve, reject) => {
    const req = httpRequest(url, { method: 'POST', headers }, (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on('error', reject);
    req.end();
  });
}

describe('http app', () => {
  it.each(['authentication', 'token exchange'])('returns an error and keeps serving after %s fails', async (stage) => {
    await withMcpHttpServer(
      {
        authenticateRequest: async () => {
          if (stage === 'authentication') throw new Error('Authentication service unavailable');
          return { token: 'oidc-token', clientId: 'user-1', scopes: [], extra: { authType: 'oidc' } };
        },
      },
      async ({ baseUrl }) => {
        const response = await fetch(`${baseUrl}/mcp`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
        });
        expect(response.status).toBe(stage === 'authentication' ? 500 : 401);
        const body = await response.json();
        expect(body.error.code).toBe(stage === 'authentication' ? -32603 : -32001);
        expect(JSON.stringify(body)).not.toContain('Authentication service unavailable');
        await expect(fetch(`${baseUrl}/healthz`).then((r) => r.json())).resolves.toEqual({ ok: true, service: 'mcp', mcpEnabled: true });
      },
    );
  });

  it('serves healthz', async () => {
    await withMcpHttpServer({}, async ({ baseUrl }) => {
      const response = await fetch(`${baseUrl}/healthz`);
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ ok: true, service: 'mcp', mcpEnabled: true });
    });
  });

  it('rejects unauthenticated mcp requests', async () => {
    await withMcpHttpServer({ authenticateRequest: async () => null }, async ({ baseUrl }) => {
      const response = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      });
      expect(response.status).toBe(401);
      expect(response.headers.get('WWW-Authenticate')).toContain('Bearer');
    });
  });
});

describe('HTTP trust boundary', () => {
  const withTrustServer = <T>(fn: (base: string) => Promise<T>) =>
    withMcpHttpServer(
      { authenticateRequest: async () => null },
      ({ baseUrl }) => fn(baseUrl),
      { platformApiBaseUrl: 'https://platform.invalid', publicUrl: 'https://mcp.example/mcp', oidcIssuer: 'https://issuer.example' },
    );

  it('rejects hostile Origin including opaque null', () =>
    withTrustServer(async (base) => {
      for (const origin of ['https://evil.invalid', 'null', 'https://mcp.example.evil.invalid']) {
        expect((await fetch(`${base}/mcp`, { method: 'POST', headers: { Origin: origin } })).status).toBe(403);
      }
    }));

  it('rejects a rebound Host even when forwarded host is trusted', () =>
    withTrustServer(async (base) => {
      expect(await postRawStatus(`${base}/mcp`, { Host: 'evil.invalid', 'X-Forwarded-Host': 'mcp.example' })).toBe(403);
    }));

  it('rejects duplicate authorization headers', () =>
    withTrustServer(async (base) => {
      expect(await postRawStatus(`${base}/mcp`, { Authorization: ['Bearer first', 'Bearer second'] })).toBe(403);
    }));

  it('accepts absent and exactly configured Origin and advertises metadata', () =>
    withTrustServer(async (base) => {
      const response = await fetch(`${base}/mcp`, { method: 'POST', headers: { Host: 'mcp.example', Origin: 'https://mcp.example' } });
      expect(response.status).toBe(401);
      expect(response.headers.get('WWW-Authenticate')).toContain('resource_metadata="https://mcp.example/.well-known/oauth-protected-resource/mcp"');
      expect(await (await fetch(`${base}/.well-known/oauth-protected-resource/mcp`)).json()).toEqual({
        resource: 'https://mcp.example/mcp',
        authorization_servers: ['https://issuer.example'],
        bearer_methods_supported: ['header'],
      });
    }));

  it('does not accept malformed configured public URLs', () => {
    for (const publicUrl of ['https://user:password@mcp.example/mcp', 'https://mcp.example/mcp?secret=token', 'https://mcp.example/other']) {
      expect(() => createHttpApp({ host: '127.0.0.1', port: 0, platformApiBaseUrl: 'https://platform.invalid', publicUrl })).toThrow('MCP_PUBLIC_URL');
    }
  });
});
