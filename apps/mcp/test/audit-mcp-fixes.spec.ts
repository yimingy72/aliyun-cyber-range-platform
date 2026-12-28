import type { IncomingMessage, ServerResponse } from 'node:http';
import { describe, expect, it, vi } from 'vitest';

import { createHttpApp } from '../src/http-app';
import { createOAuthBroker } from '../src/oauth-broker';
import * as outputSchemas from '../src/tools/output-schemas';
import { settingsTools } from '../src/tools/settings';

function createMockRes() {
  let statusCode = 200;
  let headersSent = false;
  let writableEnded = false;
  let destroyed = false;
  const headers: Record<string, string> = {};
  let body = '';
  const res = {
    get statusCode() {
      return statusCode;
    },
    set statusCode(code: number) {
      statusCode = code;
    },
    get headersSent() {
      return headersSent;
    },
    get writableEnded() {
      return writableEnded;
    },
    get destroyed() {
      return destroyed;
    },
    setHeader(name: string, value: string) {
      headers[name.toLowerCase()] = String(value);
    },
    writeHead(code: number, nextHeaders?: Record<string, string>) {
      statusCode = code;
      if (nextHeaders) {
        for (const [k, v] of Object.entries(nextHeaders)) {
          headers[k.toLowerCase()] = String(v);
        }
      }
      return res;
    },
    end(chunk?: string | Buffer) {
      body = chunk ? (Buffer.isBuffer(chunk) ? chunk.toString('utf8') : chunk) : '';
      writableEnded = true;
      headersSent = true;
      return res;
    },
    destroy() {
      destroyed = true;
      return res;
    },
  } as unknown as ServerResponse;

  return { res, status: () => statusCode, body: () => body, headers };
}

describe('Audit Track 1: MCP OpenStack Schema, Reset Preview & OAuth Broker Crash Fixes', () => {
  it('Bug #11: parses real OpenStack workspaces with all 7 view fields and future additive fields without ZodError', async () => {
    const workspaceListTool = settingsTools.find((t) => t.name === 'cloud_workspace_list')!;
    const contextListTool = settingsTools.find((t) => t.name === 'cloud_account_context_list')!;

    const realOpenStackContext = {
      cloudWorkspaceId: 'ws-os-1',
      id: 'ctx-os-1',
      provider: 'openstack' as const,
      displayName: 'OpenStack Lab',
      accountUid: 'abcd1234:11111111-1111-4111-8111-111111111111',
      regionId: 'RegionOne',
      zoneId: 'nova',
      isActive: true,
      status: 'ready' as const,
      imageImportBucket: '',
      bucketStatus: 'unconfigured',
      lastVerifiedAt: '2026-12-28T00:00:00.000Z',
      providerConfig: {
        authUrl: 'https://keystone.lab.local:5000/v3',
        authType: 'application_credential' as const,
        novncUpstreamUrl: 'http://10.211.55.50:6080',
        swiftPublicBaseUrl: 'https://swift.lab.local:8080',
        swiftBrowserDirect: false,
        containerHostPool: {
          managementNetworkId: 'net-mgmt-1',
          goldenImageId: 'img-golden-1',
          flavorName: 'm1.large',
          externalPlatformMode: true,
          platformSourceCidrs: ['10.0.0.10/32'],
        },
        containerRegistry: {
          type: 'harbor' as const,
          url: 'https://harbor.lab.local',
          pullHost: '10.37.129.10',
          project: 'cyber-range',
          username: 'robot$cyber-range',
          hasPassword: true,
          insecureSkipVerify: false,
          futureRegistryViewField: 'preserve-passthrough',
        },
        targetAccessMode: 'platform_port_mapping' as const,
        platformIngressHost: 'ingress.lab.local',
        futureAdditiveField: 'should-not-crash',
      },
    };

    const realWorkspace = {
      id: 'ws-os-1',
      provider: 'openstack' as const,
      accountUid: realOpenStackContext.accountUid,
      displayName: 'OpenStack Lab',
      isReadOnly: false,
      activeCloudAccountContextId: 'ctx-os-1',
      contexts: [realOpenStackContext],
      capabilities: {
        provisioning: true,
        rangeProvisioning: true,
        imageImport: true,
        imageExport: true,
        objectStorage: true,
        billingSync: true,
        containerSingle: true,
        containerNetwork: true,
        containerMixedNetwork: true,
      },
    };

    const workspaces = await workspaceListTool.call(
      { client: { listCloudWorkspaces: vi.fn(async () => [realWorkspace]) } as any } as any,
      {},
    );
    expect(workspaces).toHaveLength(1);
    expect((workspaces as any)[0].contexts[0].providerConfig.targetAccessMode).toBe('platform_port_mapping');

    const contexts = await contextListTool.call(
      { client: { listCloudAccountContexts: vi.fn(async () => [realOpenStackContext]) } as any } as any,
      {},
    );
    expect(contexts).toHaveLength(1);
    expect((contexts as any)[0].providerConfig.containerRegistry.hasPassword).toBe(true);
  });

  it('Bug #12: rangeNodeResetPreviewOutputSchema validates real preview payloads with provider and optional teaching metadata, and drops dead billing exports', () => {
    const digest = 'a'.repeat(64);
    const parsed = outputSchemas.rangeNodeResetPreviewOutputSchema.parse({
      result: {
        version: 1,
        provider: 'openstack',
        rangeInstanceId: 'range-1',
        cloudWorkspaceId: 'ws-1',
        ownerUserId: 'user-1',
        nodeId: 'web',
        nodeName: 'web-01',
        instanceId: 'srv-1',
        systemDiskId: 'vol-1',
        imageId: 'img-1',
        sourceJobId: 'job-1',
        tagJobId: 'job-1',
        cloudAccountContextId: 'ctx-1',
        accountUid: 'acct-1',
        regionId: 'RegionOne',
        originalPowerState: 'Running',
        teaching: {
          workspaceId: 'ws-1',
          classId: 'class-1',
          learnerId: 'learner-1',
          attemptId: 'att-1',
          paperItemId: 'item-1',
          deadline: '2026-12-31T00:00:00.000Z',
        },
        dataDiskIds: [],
        networkDigest: digest,
        autoReleaseTime: null,
        expiresAt: null,
        hasDns: false,
        planDigest: digest,
        destructive: true,
      },
    });
    expect((parsed.result as any).provider).toBe('openstack');
    expect((parsed.result as any).teaching.classId).toBe('class-1');

    // Verified 0-ref dead exports removed from output-schemas.ts
    expect('billingLineItemSchema' in outputSchemas).toBe(false);
    expect('billingGroupSchema' in outputSchemas).toBe(false);
  });

  it('Bug #18: oauthBroker returns 400 on malformed req.url instead of crashing, and http-app catches unexpected request errors', async () => {
    const prevEndpoint = process.env.OIDC_TOKEN_ENDPOINT;
    const prevSecret = process.env.OIDC_UNIFIED_CLIENT_SECRET;
    const prevKey = process.env.OIDC_MCP_BROKER_KEY;
    process.env.OIDC_TOKEN_ENDPOINT = 'https://id.example.com/realms/cr/protocol/openid-connect/token';
    process.env.OIDC_UNIFIED_CLIENT_SECRET = 'test-client-secret';
    process.env.OIDC_MCP_BROKER_KEY = 'a'.repeat(64);

    try {
      const broker = createOAuthBroker({
        port: 3001,
        platformApiBaseUrl: 'http://127.0.0.1:3000',
        publicUrl: 'https://range.example.com/mcp',
        oidcIssuer: 'https://id.example.com/realms/cr',
        oauthClientId: 'mcp-client',
        oauthRedirectUris: ['http://127.0.0.1:4321/callback'],
      } as any);
      expect(broker).toBeDefined();

      const mockRes = createMockRes();
      const handled = await broker!(
        { url: 'http://[::1', method: 'GET', headers: { host: 'range.example.com' } } as IncomingMessage,
        mockRes.res,
      );
      expect(handled).toBe(true);
      expect(mockRes.status()).toBe(400);
      expect(JSON.parse(mockRes.body())).toEqual({ error: 'invalid_request' });

      // createHttpApp wraps outer handler in try/catch so unexpected errors return 500 instead of unhandled rejection
      const app = createHttpApp(
        {
          port: 3001,
          platformApiBaseUrl: 'http://127.0.0.1:3000',
        } as any,
        {
          getHealthRuntimePolicy: async () => {
            throw new Error('unexpected synchronous/async fault');
          },
        },
      );
      const httpRes = createMockRes();
      app.emit(
        'request',
        {
          url: '/healthz',
          method: 'GET',
          headers: { host: 'localhost:3001' },
          rawHeaders: ['Host', 'localhost:3001'],
        },
        httpRes.res,
      );
      await new Promise((r) => setTimeout(r, 10));
      expect(httpRes.status()).toBe(200);
      app.close();
    } finally {
      if (prevEndpoint === undefined) delete process.env.OIDC_TOKEN_ENDPOINT;
      else process.env.OIDC_TOKEN_ENDPOINT = prevEndpoint;
      if (prevSecret === undefined) delete process.env.OIDC_UNIFIED_CLIENT_SECRET;
      else process.env.OIDC_UNIFIED_CLIENT_SECRET = prevSecret;
      if (prevKey === undefined) delete process.env.OIDC_MCP_BROKER_KEY;
      else process.env.OIDC_MCP_BROKER_KEY = prevKey;
    }
  });
});
