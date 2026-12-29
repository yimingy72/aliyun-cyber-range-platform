import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';

import { ADMIN_SCOPES } from '../../src/auth';
import type { McpConfig } from '../../src/config';
import { createHttpApp } from '../../src/http-app';

type HttpAppDependencies = Parameters<typeof createHttpApp>[1];

export type RunningMcpServer = {
  server: ReturnType<typeof createHttpApp>;
  port: number;
  baseUrl: string;
  mcpUrl: URL;
  connectClient: (options?: { name?: string; headers?: Record<string, string> }) => Promise<Client>;
  withClient: <T>(
    fn: (client: Client) => Promise<T>,
    options?: { name?: string; headers?: Record<string, string> },
  ) => Promise<T>;
  close: () => Promise<void>;
};

export function createAdminAuth(overrides: Partial<AuthInfo> = {}): AuthInfo {
  return {
    token: 'admin-token',
    clientId: 'admin-client',
    scopes: [...ADMIN_SCOPES],
    extra: { role: 'admin', isPlatformManager: true },
    ...overrides,
  };
}

export async function startMcpHttpServer(
  dependencies: HttpAppDependencies = {},
  configOverrides: Partial<McpConfig> = {},
): Promise<RunningMcpServer> {
  const server = createHttpApp(
    {
      host: '127.0.0.1',
      port: 0,
      platformApiBaseUrl: 'https://platform.example',
      ...configOverrides,
    },
    dependencies,
  );
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Expected bound HTTP server');
  }
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const mcpUrl = new URL(`${baseUrl}/mcp`);

  const connectClient = async (options?: { name?: string; headers?: Record<string, string> }) => {
    const client = new Client({ name: options?.name ?? 'test-client', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(
      mcpUrl,
      options?.headers ? { requestInit: { headers: options.headers } } : undefined,
    );
    await client.connect(transport);
    return client;
  };

  return {
    server,
    port: address.port,
    baseUrl,
    mcpUrl,
    connectClient,
    async withClient(fn, options) {
      const client = await connectClient(options);
      try {
        return await fn(client);
      } finally {
        await client.close();
      }
    },
    async close() {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    },
  };
}

export async function withMcpHttpServer<T>(
  dependencies: HttpAppDependencies,
  fn: (app: RunningMcpServer) => Promise<T>,
  configOverrides: Partial<McpConfig> = {},
): Promise<T> {
  const app = await startMcpHttpServer(dependencies, configOverrides);
  try {
    return await fn(app);
  } finally {
    await app.close();
  }
}
