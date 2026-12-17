import net from 'node:net';

import {
  PlatformIngressGateway,
  type GatewayMappingSpec,
} from '../src/gateway/platform-ingress-gateway';

async function getEphemeralPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = addr && typeof addr === 'object' ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

async function startEchoServer(prefix: string): Promise<{ server: net.Server; port: number; close: () => Promise<void> }> {
  const server = net.createServer((socket) => {
    socket.on('data', (chunk) => {
      socket.write(`${prefix}:${chunk.toString('utf8')}`);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  const port = addr && typeof addr === 'object' ? addr.port : 0;
  return {
    server,
    port,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function sendTcpPayload(host: string, port: number, payload: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const client = net.createConnection({ host, port });
    let buffer = '';
    const timer = setTimeout(() => {
      client.destroy();
      reject(new Error('TCP response timed out'));
    }, 3_000);
    client.once('connect', () => {
      client.write(payload);
    });
    client.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      clearTimeout(timer);
      client.end();
      resolve(buffer);
    });
    client.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

describe('PlatformIngressGateway end-to-end dynamic TCP forwarding', () => {
  it('forwards bidirectional TCP traffic dynamically, smoothly retargets, closes port immediately on release, and exposes /healthz', async () => {
    const echoA = await startEchoServer('A');
    const echoB = await startEchoServer('B');
    const publicPort = await getEphemeralPort();

    let activeMappings: GatewayMappingSpec[] = [
      {
        id: 'map-1',
        publicPort,
        targetIp: '127.0.0.1',
        targetPort: echoA.port,
        protocol: 'tcp',
        label: 'Echo A',
      },
    ];

    const gateway = new PlatformIngressGateway({
      listenHost: '127.0.0.1',
      healthHost: '127.0.0.1',
      healthPort: 0,
      syncIntervalMs: 60_000,
      allowLoopbackTargetsForTest: true,
      fetchActiveMappings: async () => activeMappings,
      logger: { log: () => undefined, warn: () => undefined, error: () => undefined },
    });

    try {
      await gateway.start();

      // 1. Health endpoint responds with active listener count = 1
      const healthPort = gateway.getHealthPort();
      expect(healthPort).toBeGreaterThan(0);
      const healthRes = await fetch(`http://127.0.0.1:${healthPort}/healthz`);
      expect(healthRes.status).toBe(200);
      const healthBody = (await healthRes.json()) as { status: string; activeListeners: number };
      expect(healthBody.status).toBe('ok');
      expect(healthBody.activeListeners).toBe(1);

      // 2. Bidirectional TCP forwarding reaches Echo A
      const replyA = await sendTcpPayload('127.0.0.1', publicPort, 'hello-cyber-range');
      expect(replyA).toBe('A:hello-cyber-range');

      // 3. Retarget mapping to Echo B without restarting process, trigger via /internal/refresh
      activeMappings = [
        {
          id: 'map-2',
          publicPort,
          targetIp: '127.0.0.1',
          targetPort: echoB.port,
          protocol: 'tcp',
          label: 'Echo B',
        },
      ];
      const refreshRes = await fetch(`http://127.0.0.1:${healthPort}/internal/refresh`, {
        method: 'POST',
      });
      expect(refreshRes.status).toBe(200);

      const replyB = await sendTcpPayload('127.0.0.1', publicPort, 'switched-target');
      expect(replyB).toBe('B:switched-target');

      // 4. Release mapping -> listener closes immediately and client receives ECONNREFUSED
      activeMappings = [];
      await gateway.syncOnce();
      expect(gateway.getActivePorts()).toEqual([]);

      await expect(sendTcpPayload('127.0.0.1', publicPort, 'after-release')).rejects.toMatchObject({
        code: 'ECONNREFUSED',
      });
    } finally {
      await gateway.stop();
      await echoA.close();
      await echoB.close();
    }
  });

  it('P2-3: preserves accurate activeConnections count across retarget and enforces optional refreshToken', async () => {
    const echoA = await startEchoServer('A');
    const echoB = await startEchoServer('B');
    const publicPort = await getEphemeralPort();

    let activeMappings: GatewayMappingSpec[] = [
      {
        id: 'map-gen1',
        publicPort,
        targetIp: '127.0.0.1',
        targetPort: echoA.port,
      },
    ];

    const gateway = new PlatformIngressGateway({
      listenHost: '127.0.0.1',
      healthHost: '127.0.0.1',
      healthPort: 0,
      refreshToken: 'secret-refresh-token-123',
      syncIntervalMs: 60_000,
      allowLoopbackTargetsForTest: true,
      fetchActiveMappings: async () => activeMappings,
      logger: { log: () => undefined, warn: () => undefined, error: () => undefined },
    });

    try {
      await gateway.start();
      const healthPort = gateway.getHealthPort()!;

      // Refresh token enforcement: missing or wrong token gets 401
      const unauthRes = await fetch(`http://127.0.0.1:${healthPort}/internal/refresh`, { method: 'POST' });
      expect(unauthRes.status).toBe(401);

      // Hold a gen-1 connection open to Echo A
      const connGen1 = net.createConnection({ host: '127.0.0.1', port: publicPort });
      await new Promise<void>((resolve, reject) => {
        connGen1.once('connect', () => {
          connGen1.write('ping-a');
        });
        connGen1.once('data', () => resolve());
        connGen1.once('error', reject);
      });
      expect(gateway.getStats().activeConnections).toBe(1);

      // Retarget to Echo B with authorized refresh header (destroys gen-1 connection asynchronously)
      activeMappings = [
        {
          id: 'map-gen2',
          publicPort,
          targetIp: '127.0.0.1',
          targetPort: echoB.port,
        },
      ];
      const authRes = await fetch(`http://127.0.0.1:${healthPort}/internal/refresh`, {
        method: 'POST',
        headers: { 'x-gateway-refresh-token': 'secret-refresh-token-123' },
      });
      expect(authRes.status).toBe(200);

      // Immediately open a gen-2 connection to Echo B while gen-1 close callbacks settle
      const connGen2 = net.createConnection({ host: '127.0.0.1', port: publicPort });
      const gen2Reply = await new Promise<string>((resolve, reject) => {
        connGen2.once('connect', () => {
          connGen2.write('ping-b');
        });
        connGen2.once('data', (chunk) => resolve(chunk.toString('utf8')));
        connGen2.once('error', reject);
      });
      expect(gen2Reply).toBe('B:ping-b');

      await new Promise((r) => setTimeout(r, 50));
      // Must be strictly 1 (gen-1 close must NOT underflow/decrement gen-2 connection!)
      expect(gateway.getStats().activeConnections).toBe(1);

      connGen2.destroy();
      connGen1.destroy();
      await new Promise((r) => setTimeout(r, 50));
      expect(gateway.getStats().activeConnections).toBe(0);
    } finally {
      await gateway.stop();
      await echoA.close();
      await echoB.close();
    }
  });

  it('rejects loopback/metadata/port-2376 targets by default (defense in depth)', async () => {
    const publicPort1 = await getEphemeralPort();
    const publicPort2 = await getEphemeralPort();
    const publicPort3 = await getEphemeralPort();

    const gateway = new PlatformIngressGateway({
      listenHost: '127.0.0.1',
      healthPort: null,
      syncIntervalMs: 60_000,
      fetchActiveMappings: async () => [
        { id: 'bad-loopback', publicPort: publicPort1, targetIp: '127.0.0.1', targetPort: 22 },
        { id: 'bad-metadata', publicPort: publicPort2, targetIp: '169.254.169.254', targetPort: 80 },
        { id: 'bad-docker', publicPort: publicPort3, targetIp: '10.37.129.10', targetPort: 2376 },
      ],
      logger: { log: () => undefined, warn: () => undefined, error: () => undefined },
    });

    try {
      await gateway.start();
      expect(gateway.getActivePorts()).toEqual([]);
    } finally {
      await gateway.stop();
    }
  });
});
