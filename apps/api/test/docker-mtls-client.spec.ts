import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as https from 'node:https';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Duplex } from 'node:stream';

import {
  demuxDockerStreamChunk,
  DockerMtlsClient,
  DockerMtlsError,
  sanitizeDockerErrorMessage,
} from '../src/container-runtime';

interface GeneratedPkiBundle {
  dir: string;
  caCertPem: string;
  serverCertPem: string;
  serverKeyPem: string;
  clientCertPem: string;
  clientKeyPem: string;
  rogueCaCertPem: string;
  rogueClientCertPem: string;
  rogueClientKeyPem: string;
}

function generateTestMtlsPki(): GeneratedPkiBundle {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'docker-mtls-spec-'));
  const runOpenSsl = (args: string[]) => {
    execFileSync('openssl', args, { cwd: dir, stdio: 'pipe' });
  };

  // Trusted CA
  runOpenSsl(['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'ca.key', '-out', 'ca.crt', '-days', '2', '-subj', '/CN=TestDockerCA']);

  // Server cert with SAN IP:127.0.0.1 and DNS:localhost
  fs.writeFileSync(
    path.join(dir, 'server-ext.cnf'),
    'subjectAltName=DNS:localhost,IP:127.0.0.1\nextendedKeyUsage=serverAuth\n',
  );
  runOpenSsl(['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'server.key', '-out', 'server.csr', '-subj', '/CN=localhost']);
  runOpenSsl(['x509', '-req', '-in', 'server.csr', '-CA', 'ca.crt', '-CAkey', 'ca.key', '-CAcreateserial', '-out', 'server.crt', '-days', '2', '-extfile', 'server-ext.cnf']);

  // Valid client cert signed by trusted CA
  fs.writeFileSync(path.join(dir, 'client-ext.cnf'), 'extendedKeyUsage=clientAuth\n');
  runOpenSsl(['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'client.key', '-out', 'client.csr', '-subj', '/CN=platform-api']);
  runOpenSsl(['x509', '-req', '-in', 'client.csr', '-CA', 'ca.crt', '-CAkey', 'ca.key', '-CAcreateserial', '-out', 'client.crt', '-days', '2', '-extfile', 'client-ext.cnf']);

  // Rogue CA + untrusted client cert
  runOpenSsl(['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'rogue-ca.key', '-out', 'rogue-ca.crt', '-days', '2', '-subj', '/CN=RogueCA']);
  runOpenSsl(['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'rogue-client.key', '-out', 'rogue-client.csr', '-subj', '/CN=rogue-client']);
  runOpenSsl(['x509', '-req', '-in', 'rogue-client.csr', '-CA', 'rogue-ca.crt', '-CAkey', 'rogue-ca.key', '-CAcreateserial', '-out', 'rogue-client.crt', '-days', '2', '-extfile', 'client-ext.cnf']);

  return {
    dir,
    caCertPem: fs.readFileSync(path.join(dir, 'ca.crt'), 'utf8'),
    serverCertPem: fs.readFileSync(path.join(dir, 'server.crt'), 'utf8'),
    serverKeyPem: fs.readFileSync(path.join(dir, 'server.key'), 'utf8'),
    clientCertPem: fs.readFileSync(path.join(dir, 'client.crt'), 'utf8'),
    clientKeyPem: fs.readFileSync(path.join(dir, 'client.key'), 'utf8'),
    rogueCaCertPem: fs.readFileSync(path.join(dir, 'rogue-ca.crt'), 'utf8'),
    rogueClientCertPem: fs.readFileSync(path.join(dir, 'rogue-client.crt'), 'utf8'),
    rogueClientKeyPem: fs.readFileSync(path.join(dir, 'rogue-client.key'), 'utf8'),
  };
}

describe('DockerMtlsClient', () => {
  let pki: GeneratedPkiBundle;
  let server: https.Server;
  let endpoint: string;
  let lastRequestBody: Record<string, unknown> | null = null;
  let lastRequestHeaders: IncomingMessage['headers'] = {};
  let lastResizeQuery = '';
  let delayNextPingMs = 0;

  beforeAll(async () => {
    pki = generateTestMtlsPki();

    server = https.createServer(
      {
        key: pki.serverKeyPem,
        cert: pki.serverCertPem,
        ca: pki.caCertPem,
        requestCert: true,
        rejectUnauthorized: true,
      },
      (req: IncomingMessage, res: ServerResponse) => {
        lastRequestHeaders = req.headers;
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          const rawBody = Buffer.concat(chunks).toString('utf8');
          lastRequestBody = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : null;
          const url = new URL(req.url ?? '/', 'https://localhost');

          if (url.pathname === '/_ping') {
            const respond = () => {
              res.writeHead(200, { 'Content-Type': 'text/plain' });
              res.end('OK');
            };
            if (delayNextPingMs > 0) {
              const ms = delayNextPingMs;
              delayNextPingMs = 0;
              setTimeout(respond, ms).unref();
              return;
            }
            respond();
            return;
          }

          if (req.method === 'POST' && url.pathname === '/v1.45/images/create') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              `${JSON.stringify({ status: 'Pulling from library/nginx' })}\n${JSON.stringify({ status: 'Status: Downloaded newer image' })}\n`,
            );
            return;
          }

          if (req.method === 'POST' && url.pathname === '/v1.45/containers/create') {
            res.writeHead(201, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ Id: 'ctr-001', Warnings: [] }));
            return;
          }

          if (req.method === 'POST' && url.pathname === '/v1.45/containers/ctr-001/start') {
            res.writeHead(204);
            res.end();
            return;
          }

          if (req.method === 'POST' && url.pathname === '/v1.45/containers/ctr-001/stop') {
            res.writeHead(304);
            res.end();
            return;
          }

          if (req.method === 'POST' && url.pathname === '/v1.45/containers/ctr-001/restart') {
            res.writeHead(204);
            res.end();
            return;
          }

          if (req.method === 'GET' && url.pathname === '/v1.45/containers/ctr-001/json') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ Id: 'ctr-001', Name: '/web-01', State: { Running: true, Status: 'running' } }));
            return;
          }

          if (req.method === 'GET' && url.pathname === '/v1.45/containers/json') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify([
                { Id: 'ctr-001', Names: ['/web-01'], Image: 'nginx:1.27', State: 'running', Status: 'Up 1m', Labels: {} },
              ]),
            );
            return;
          }

          if (req.method === 'DELETE' && url.pathname === '/v1.45/containers/ctr-001') {
            res.writeHead(204);
            res.end();
            return;
          }

          if (req.method === 'POST' && url.pathname === '/v1.45/commit') {
            res.writeHead(201, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ Id: 'sha256:commit-abc123' }));
            return;
          }

          if (req.method === 'POST' && url.pathname.endsWith('/push')) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              `${JSON.stringify({ status: 'Pushing' })}\n${JSON.stringify({ aux: { Digest: 'sha256:deadbeef' } })}\n`,
            );
            return;
          }

          if (req.method === 'POST' && url.pathname === '/v1.45/networks/create') {
            res.writeHead(201, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ Id: 'net-001', Warning: '' }));
            return;
          }

          if (req.method === 'GET' && url.pathname === '/v1.45/networks/net-001') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ Id: 'net-001', Name: 'cr-ipvlan-net', Driver: 'ipvlan' }));
            return;
          }

          if (req.method === 'DELETE' && url.pathname === '/v1.45/networks/net-001') {
            res.writeHead(204);
            res.end();
            return;
          }

          if (req.method === 'POST' && url.pathname === '/v1.45/containers/ctr-001/exec') {
            res.writeHead(201, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ Id: 'exec-001' }));
            return;
          }

          if (req.method === 'POST' && url.pathname === '/v1.45/exec/exec-001/resize') {
            lastResizeQuery = url.search;
            res.writeHead(200);
            res.end();
            return;
          }

          if (req.method === 'GET' && url.pathname === '/v1.45/exec/exec-001/json') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ID: 'exec-001', Running: false, ExitCode: 0 }));
            return;
          }

          if (url.pathname === '/v1.45/containers/secret-leak-err/json') {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                message: 'failed with DB_PASSWORD=supersecret and -----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----',
              }),
            );
            return;
          }

          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ message: `Not found: ${url.pathname}` }));
        });
      },
    );

    server.on('upgrade', (req: IncomingMessage, socket: Duplex) => {
      if (req.url === '/v1.45/exec/exec-001/start') {
        socket.write(
          'HTTP/1.1 101 Switching Protocols\r\n' +
            'Connection: Upgrade\r\n' +
            'Upgrade: tcp\r\n' +
            '\r\n' +
            'welcome# ',
        );
        socket.on('data', (chunk: Buffer) => {
          const text = chunk.toString('utf8');
          if (text.includes('exit')) {
            socket.write('bye\n');
            socket.end();
          } else {
            socket.write(`echo:${text}`);
          }
        });
      } else {
        socket.destroy();
      }
    });

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server.address() as AddressInfo;
    endpoint = `https://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(pki.dir, { recursive: true, force: true });
  });

  it('rejects plaintext HTTP and Docker port 2375 endpoints', () => {
    expect(
      () =>
        new DockerMtlsClient({
          endpoint: 'http://127.0.0.1:2376',
          caCertPem: pki.caCertPem,
          clientCertPem: pki.clientCertPem,
          clientKeyPem: pki.clientKeyPem,
        }),
    ).toThrow('https://');

    expect(
      () =>
        new DockerMtlsClient({
          endpoint: 'https://127.0.0.1:2375',
          caCertPem: pki.caCertPem,
          clientCertPem: pki.clientCertPem,
          clientKeyPem: pki.clientKeyPem,
        }),
    ).toThrow('2375');
  });

  it('completes real mTLS handshake with valid CA + client cert and rejects untrusted CA or client cert', async () => {
    const validClient = new DockerMtlsClient({
      endpoint,
      caCertPem: pki.caCertPem,
      clientCertPem: pki.clientCertPem,
      clientKeyPem: pki.clientKeyPem,
    });
    try {
      await expect(validClient.ping()).resolves.toBe(true);
    } finally {
      validClient.close();
    }

    const wrongCaClient = new DockerMtlsClient({
      endpoint,
      caCertPem: pki.rogueCaCertPem,
      clientCertPem: pki.clientCertPem,
      clientKeyPem: pki.clientKeyPem,
    });
    try {
      await expect(wrongCaClient.ping()).rejects.toThrow(DockerMtlsError);
    } finally {
      wrongCaClient.close();
    }

    const rogueCertClient = new DockerMtlsClient({
      endpoint,
      caCertPem: pki.caCertPem,
      clientCertPem: pki.rogueClientCertPem,
      clientKeyPem: pki.rogueClientKeyPem,
    });
    try {
      await expect(rogueCertClient.ping()).rejects.toThrow(DockerMtlsError);
    } finally {
      rogueCertClient.close();
    }

    // Verify global Node TLS policy was never weakened.
    expect(process.env.NODE_TLS_REJECT_UNAUTHORIZED).not.toBe('0');
  });

  it('executes container CRUD, ipvlan & isolated bridge network creation, and snapshot commit/push over mTLS', async () => {
    const client = new DockerMtlsClient({
      endpoint,
      caCertPem: pki.caCertPem,
      clientCertPem: pki.clientCertPem,
      clientKeyPem: pki.clientKeyPem,
    });

    try {
      const pulled = await client.pullImage('nginx:1.27');
      expect(pulled.statusLines).toContain('Status: Downloaded newer image');

      const ipvlanNet = await client.createIpvlanNetwork({
        name: 'cr-ipvlan-test-dmz',
        parentInterface: 'ens4',
        subnetCidr: '192.168.10.0/24',
        gatewayIp: '192.168.10.1',
        ipvlanFlag: 'private',
        mtu: 1450,
        internal: false,
      });
      expect(ipvlanNet.id).toBe('net-001');
      expect(lastRequestBody).toMatchObject({
        Driver: 'ipvlan',
        Options: {
          parent: 'ens4',
          ipvlan_mode: 'l2',
          ipvlan_flag: 'private',
          'com.docker.network.driver.mtu': '1450',
        },
        IPAM: { Config: [{ Subnet: '192.168.10.0/24', Gateway: '192.168.10.1' }] },
      });

      await client.createIsolatedBridgeNetwork({
        name: 'cr-single-user1',
        internal: true,
      });
      expect(lastRequestBody).toMatchObject({
        Driver: 'bridge',
        Internal: true,
        Options: {
          'com.docker.network.bridge.enable_icc': 'false',
          'com.docker.network.driver.mtu': '1450',
        },
      });

      const created = await client.createContainer({
        name: 'cr-web-01',
        image: 'nginx:1.27',
        instanceId: 'rng-100',
        nodeKey: 'web-01',
        ownerId: 'user-1',
        networkName: 'cr-ipvlan-test-dmz',
        fixedIp: '192.168.10.20',
        cpuLimit: 1.5,
        memoryLimitMb: 1024,
        pidLimit: 128,
      });
      expect(created.id).toBe('ctr-001');
      expect(lastRequestBody).toMatchObject({
        Labels: {
          'cyber-range.managed': 'true',
          'cyber-range.instance-id': 'rng-100',
          'cyber-range.node-key': 'web-01',
          'cyber-range.owner-id': 'user-1',
        },
        HostConfig: {
          Memory: 1024 * 1024 * 1024,
          MemorySwap: 1024 * 1024 * 1024,
          NanoCpus: 1_500_000_000,
          PidsLimit: 128,
          Privileged: false,
          StorageOpt: { size: '20G' },
          CapDrop: ['ALL'],
          SecurityOpt: ['no-new-privileges:true'],
        },
        NetworkingConfig: {
          EndpointsConfig: {
            'cr-ipvlan-test-dmz': {
              IPAMConfig: { IPv4Address: '192.168.10.20' },
            },
          },
        },
      });

      // Redline #5, #10 & P1-2: shared_single enforces 10G StorageOpt, strips caller hostPort/hostIp, and binds ONLY platformAllocatedPorts
      await client.createContainer({
        name: 'cr-shared-safe',
        image: 'nginx:1.27',
        instanceId: 'single-1',
        nodeKey: 'web',
        ownerId: 'user-1',
        hostPlacement: 'shared_single',
        networkName: 'cr-single-user1',
        ports: [{ containerPort: 22, hostIp: '0.0.0.0', hostPort: 2222 }],
        platformAllocatedPorts: [{ containerPort: 80, hostIp: '10.240.0.11', hostPort: 30005 }],
        capabilitiesAdd: ['NET_BIND_SERVICE'],
      });
      expect(lastRequestBody).toMatchObject({
        HostConfig: {
          StorageOpt: { size: '10G' },
          CapDrop: ['ALL'],
          CapAdd: ['NET_BIND_SERVICE'],
          SecurityOpt: ['no-new-privileges:true'],
          PortBindings: {
            '80/tcp': [{ HostIp: '10.240.0.11', HostPort: '30005' }],
          },
        },
      });
      expect((lastRequestBody?.HostConfig as { PortBindings?: Record<string, unknown> })?.PortBindings).not.toHaveProperty('22/tcp');

      // P1-2: shared_single forbids privileged exec
      await expect(
        client.createExec('ctr-001', { hostPlacement: 'shared_single', privileged: true }),
      ).rejects.toThrow(/P1-2/);

      // P2: Expanded dangerous capabilities (BPF, ALL) rejected when privileged=false
      await expect(
        client.createContainer({
          name: 'bad-bpf',
          image: 'alpine:3.20',
          instanceId: 'rng-100',
          nodeKey: 'bad-bpf',
          ownerId: 'user-1',
          networkName: 'cr-ipvlan-test-dmz',
          capabilitiesAdd: ['BPF'],
        }),
      ).rejects.toThrow('BPF');

      // Custom XFS pquota size override
      await client.createContainer({
        name: 'cr-shared-custom-quota',
        image: 'nginx:1.27',
        instanceId: 'single-2',
        nodeKey: 'web',
        ownerId: 'user-2',
        hostPlacement: 'shared_single',
        networkName: 'cr-single-user1',
        storageQuotaGb: 32,
      });
      expect(lastRequestBody).toMatchObject({
        HostConfig: {
          StorageOpt: { size: '32G' },
        },
      });

      for (const badOverride of [
        { privileged: true },
        { hostNetwork: true },
        { hostPid: true },
        { hostIpc: true },
        { bindMounts: [{ source: '/etc', target: '/host-etc' }] },
        { devices: [{ hostPath: '/dev/kvm', containerPath: '/dev/kvm' }] },
        { capabilitiesAdd: ['NET_RAW'] },
      ]) {
        await expect(
          client.createContainer({
            name: 'bad-shared',
            image: 'alpine:3.20',
            instanceId: 'single-bad',
            nodeKey: 'bad',
            ownerId: 'user-bad',
            hostPlacement: 'shared_single',
            networkName: 'cr-single-user1',
            ...badOverride,
          }),
        ).rejects.toThrow(/Redline #5/);
      }

      // Dangerous capability rejected when privileged is false on dedicated host.
      await expect(
        client.createContainer({
          name: 'bad-ctr',
          image: 'alpine:3.20',
          instanceId: 'rng-100',
          nodeKey: 'bad',
          ownerId: 'user-1',
          networkName: 'cr-ipvlan-test-dmz',
          capabilitiesAdd: ['SYS_ADMIN'],
        }),
      ).rejects.toThrow('SYS_ADMIN');

      await client.startContainer('ctr-001');
      await client.stopContainer('ctr-001', 5);
      await client.restartContainer('ctr-001', 5);
      const inspected = await client.inspectContainer('ctr-001');
      expect(inspected.State?.Running).toBe(true);

      const listed = await client.listContainers({ labelFilters: { 'cyber-range.instance-id': 'rng-100' } });
      expect(listed).toHaveLength(1);

      const committed = await client.commitContainer({
        containerId: 'ctr-001',
        repo: 'registry.internal:5000/snapshots/web',
        tag: 'v1',
      });
      expect(committed).toEqual({
        id: 'sha256:commit-abc123',
        imageRef: 'registry.internal:5000/snapshots/web:v1',
      });

      const pushed = await client.pushImage({
        repo: 'registry.internal:5000/snapshots/web',
        tag: 'v1',
        registryAuth: {
          username: 'range-bot',
          password: 'secret-registry-password',
          serveraddress: 'registry.internal:5000',
        },
      });
      expect(pushed.digest).toBe('sha256:deadbeef');
      expect(lastRequestHeaders['x-registry-auth']).toBeTruthy();

      await client.removeContainer('ctr-001', { force: true });
      const netInspected = await client.inspectNetwork('net-001');
      expect(netInspected.Driver).toBe('ipvlan');
      await client.removeNetwork('net-001');
    } finally {
      client.close();
    }
  });

  it('supports interactive exec HTTP 101 Upgrade bidirectional stream, resize, inspect, and demux helper', async () => {
    const client = new DockerMtlsClient({
      endpoint,
      caCertPem: pki.caCertPem,
      clientCertPem: pki.clientCertPem,
      clientKeyPem: pki.clientKeyPem,
    });

    try {
      const exec = await client.createExec('ctr-001', { cmd: ['/bin/sh'], tty: true });
      expect(exec.id).toBe('exec-001');

      const handle = await client.startExecStream(exec.id, { tty: true });
      const received: string[] = [];

      await new Promise<void>((resolve, reject) => {
        handle.stream.on('data', (chunk: Buffer) => {
          const text = chunk.toString('utf8');
          received.push(text);
          if (text.includes('welcome# ')) {
            handle.write('id\n');
          } else if (text.includes('echo:id\n')) {
            handle.write('exit\n');
          }
        });
        handle.stream.on('end', () => resolve());
        handle.stream.on('error', reject);
      });

      expect(received.join('')).toContain('welcome# ');
      expect(received.join('')).toContain('echo:id\n');
      expect(received.join('')).toContain('bye\n');
      handle.close();

      await client.resizeExec(exec.id, 120, 40);
      expect(lastResizeQuery).toBe('?w=120&h=40');

      const inspected = await client.inspectExec(exec.id);
      expect(inspected).toMatchObject({ ID: 'exec-001', Running: false, ExitCode: 0 });

      // Multiplexed stream demuxing check (non-TTY 8-byte Docker stream frames) + P2 header & size validation
      const payload = Buffer.from('hello-stderr', 'utf8');
      const header = Buffer.alloc(8);
      header[0] = 2; // stderr
      header.writeUInt32BE(payload.length, 4);
      const { frames, remainder } = demuxDockerStreamChunk(Buffer.concat([header, payload, Buffer.from([1, 0])]));
      expect(frames).toHaveLength(1);
      expect(frames[0].toString('utf8')).toBe('hello-stderr');
      expect(remainder.length).toBe(2);

      // Corrupt stream header rejected
      const badHeader = Buffer.from([9, 1, 2, 3, 0, 0, 0, 4, 65, 66, 67, 68]);
      expect(() => demuxDockerStreamChunk(badHeader)).toThrow(/Invalid Docker multiplexed stream frame header/);

      // Oversized frame rejected
      const hugeHeader = Buffer.alloc(8);
      hugeHeader[0] = 1;
      hugeHeader.writeUInt32BE(1024, 4);
      expect(() => demuxDockerStreamChunk(hugeHeader, 512)).toThrow(/exceeds maximum/);
    } finally {
      client.close();
    }
  });

  it('enforces request timeout and sanitizes private keys and secrets from error messages', async () => {
    const client = new DockerMtlsClient({
      endpoint,
      caCertPem: pki.caCertPem,
      clientCertPem: pki.clientCertPem,
      clientKeyPem: pki.clientKeyPem,
      timeoutMs: 120,
      maxIdempotentRetries: 0,
    });

    try {
      delayNextPingMs = 350;
      await expect(client.ping()).rejects.toMatchObject({ code: 'ETIMEDOUT' });

      const err = await client.inspectContainer('secret-leak-err').catch((e: unknown) => e);
      expect(err).toBeInstanceOf(DockerMtlsError);
      const message = (err as Error).message;
      expect(message).not.toContain('supersecret');
      expect(message).not.toContain('BEGIN PRIVATE KEY');
      expect(message).toContain('[REDACTED]');
      expect(message).toContain('[REDACTED_PEM]');

      expect(sanitizeDockerErrorMessage('API_KEY=abc123')).toBe('API_KEY=[REDACTED]');
    } finally {
      client.close();
    }
  });
});
