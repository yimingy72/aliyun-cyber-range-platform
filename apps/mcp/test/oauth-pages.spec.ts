import type { ServerResponse } from 'node:http';
import { describe, expect, it } from 'vitest';

import { consent, returnToAgent, serveOAuthPageAsset } from '../src/oauth-pages';

function createMockResponse() {
  let statusCode = 0;
  let headers: Record<string, string> = {};
  let body: string | Buffer = '';
  const res = {
    writeHead(code: number, nextHeaders: Record<string, string>) {
      statusCode = code;
      headers = nextHeaders;
      return res;
    },
    end(chunk?: string | Buffer) {
      body = chunk ?? '';
      return res;
    },
  } as unknown as ServerResponse;

  return {
    res,
    result: () => ({
      statusCode,
      headers,
      body: Buffer.isBuffer(body) ? body.toString('utf8') : body,
    }),
  };
}

describe('MCP OAuth pages theme defaults', () => {
  it('renders kontur-paper as the default theme on consent and return pages', () => {
    const consentMock = createMockResponse();
    consent(consentMock.res, 'handle-1', ['mcp:read']);
    const consentHtml = consentMock.result().body;
    expect(consentMock.result().statusCode).toBe(200);
    expect(consentHtml).toContain('data-platform-theme="kontur-paper"');
    expect(consentHtml).toContain('/mcp/oauth/ui/js/platform-theme.js?v=3');

    const returnMock = createMockResponse();
    returnToAgent(returnMock.res, new URL('http://127.0.0.1:4321/callback?code=abc'));
    const returnHtml = returnMock.result().body;
    expect(returnMock.result().statusCode).toBe(200);
    expect(returnHtml).toContain('data-platform-theme="kontur-paper"');
    expect(returnHtml).toContain('/mcp/oauth/ui/js/platform-theme.js?v=3');
  });

  it('serves the shared platform-theme script defaulting to kontur-paper', () => {
    const assetMock = createMockResponse();
    expect(serveOAuthPageAsset(assetMock.res, '/mcp/oauth/ui/js/platform-theme.js')).toBe(true);
    const { statusCode, headers, body } = assetMock.result();
    expect(statusCode).toBe(200);
    expect(headers['Content-Type']).toBe('text/javascript; charset=utf-8');
    expect(body).toContain("['kontur-paper', 'data-dense', 'cel']");
    expect(body).toContain(": 'kontur-paper'");
  });
});
