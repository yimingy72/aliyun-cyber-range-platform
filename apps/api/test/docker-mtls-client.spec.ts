import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as https from 'node:https';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Duplex } from 'node:stream';

import { demuxDockerStreamChunk, DockerMtlsClient, DockerMtlsError, sanitizeDockerErrorMessage } from '../src/container-runtime';
import { normalizeRegistryHostForMatch } from '../src/container-runtime/registry-endpoint';

function generateTestMtlsPki() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'docker-mtls-spec-'));
  const ssl = (args: string[]) => execFileSync('openssl', args, { cwd: dir, stdio: 'pipe' });
  const r = (f: string) => fs.readFileSync(path.join(dir, f), 'utf8');
  fs.writeFileSync(path.join(dir, 'server-ext.cnf'), 'subjectAltName=DNS:localhost,IP:127.0.0.1\nextendedKeyUsage=serverAuth\n');
  fs.writeFileSync(path.join(dir, 'client-ext.cnf'), 'extendedKeyUsage=clientAuth\n');
  ssl(['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'ca.key', '-out', 'ca.crt', '-days', '2', '-subj', '/CN=TestDockerCA']);
  ssl(['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'server.key', '-out', 'server.csr', '-subj', '/CN=localhost']);
  ssl(['x509', '-req', '-in', 'server.csr', '-CA', 'ca.crt', '-CAkey', 'ca.key', '-CAcreateserial', '-out', 'server.crt', '-days', '2', '-extfile', 'server-ext.cnf']);
  ssl(['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'client.key', '-out', 'client.csr', '-subj', '/CN=platform-api']);
  ssl(['x509', '-req', '-in', 'client.csr', '-CA', 'ca.crt', '-CAkey', 'ca.key', '-CAcreateserial', '-out', 'client.crt', '-days', '2', '-extfile', 'client-ext.cnf']);
  ssl(['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'rogue-ca.key', '-out', 'rogue-ca.crt', '-days', '2', '-subj', '/CN=RogueCA']);
  ssl(['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'rogue-client.key', '-out', 'rogue-client.csr', '-subj', '/CN=rogue-client']);
  ssl(['x509', '-req', '-in', 'rogue-client.csr', '-CA', 'rogue-ca.crt', '-CAkey', 'rogue-ca.key', '-CAcreateserial', '-out', 'rogue-client.crt', '-days', '2', '-extfile', 'client-ext.cnf']);
  return { dir, caCertPem: r('ca.crt'), serverCertPem: r('server.crt'), serverKeyPem: r('server.key'), clientCertPem: r('client.crt'), clientKeyPem: r('client.key'), rogueCaCertPem: r('rogue-ca.crt'), rogueClientCertPem: r('rogue-client.crt'), rogueClientKeyPem: r('rogue-client.key') };
}

describe('DockerMtlsClient', () => {
  let pki: ReturnType<typeof generateTestMtlsPki>;
  let server: https.Server;
  let endpoint: string;
  let lastBody: Record<string, unknown> | null = null;
  let lastHeaders: IncomingMessage['headers'] = {};
  let lastResizeQuery = '';
  let delayNextPingMs = 0;

  const mkClient = (overrides: Record<string, unknown> = {}) =>
    new DockerMtlsClient({ endpoint, caCertPem: pki.caCertPem, clientCertPem: pki.clientCertPem, clientKeyPem: pki.clientKeyPem, ...overrides } as any);

  beforeAll(async () => {
    pki = generateTestMtlsPki();
    const json = (res: ServerResponse, status: number, body?: unknown) => { res.writeHead(status, body === undefined ? {} : { 'Content-Type': 'application/json' }); res.end(body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body)); };
    server = https.createServer({ key: pki.serverKeyPem, cert: pki.serverCertPem, ca: pki.caCertPem, requestCert: true, rejectUnauthorized: true }, (req, res) => {
      lastHeaders = req.headers;
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        lastBody = raw ? JSON.parse(raw) : null;
        const u = new URL(req.url ?? '/', 'https://localhost');
        const key = `${req.method} ${u.pathname}`;
        if (u.pathname === '/_ping') {
          const send = () => { res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end('OK'); };
          if (delayNextPingMs > 0) { const ms = delayNextPingMs; delayNextPingMs = 0; setTimeout(send, ms).unref(); return; }
          return send();
        }
        if (key === 'POST /v1.45/images/create') return json(res, 200, `${JSON.stringify({ status: 'Pulling from library/nginx' })}\n${JSON.stringify({ status: 'Status: Downloaded newer image' })}\n`);
        if (key === 'POST /v1.45/containers/create') return json(res, 201, { Id: 'ctr-001', Warnings: [] });
        if (key === 'POST /v1.45/containers/ctr-001/start' || key === 'POST /v1.45/containers/ctr-001/restart' || key === 'DELETE /v1.45/containers/ctr-001' || key === 'DELETE /v1.45/networks/net-001') return json(res, 204);
        if (key === 'POST /v1.45/containers/ctr-001/stop') return json(res, 304);
        if (key === 'GET /v1.45/containers/ctr-001/json') return json(res, 200, { Id: 'ctr-001', Name: '/web-01', State: { Running: true, Status: 'running' } });
        if (key === 'GET /v1.45/containers/json') return json(res, 200, [{ Id: 'ctr-001', Names: ['/web-01'], Image: 'nginx:1.27', State: 'running', Status: 'Up 1m', Labels: {} }]);
        if (key === 'POST /v1.45/commit') return json(res, 201, { Id: 'sha256:commit-abc123' });
        if (req.method === 'POST' && u.pathname.endsWith('/push')) return json(res, 200, `${JSON.stringify({ status: 'Pushing' })}\n${JSON.stringify({ aux: { Digest: 'sha256:deadbeef' } })}\n`);
        if (key === 'POST /v1.45/networks/create') return json(res, 201, { Id: 'net-001', Warning: '' });
        if (key === 'GET /v1.45/networks/net-001') return json(res, 200, { Id: 'net-001', Name: 'cr-ipvlan-net', Driver: 'ipvlan' });
        if (key === 'POST /v1.45/containers/ctr-001/exec') return json(res, 201, { Id: 'exec-001' });
        if (key === 'POST /v1.45/exec/exec-001/resize') { lastResizeQuery = u.search; return json(res, 200); }
        if (key === 'GET /v1.45/exec/exec-001/json') return json(res, 200, { ID: 'exec-001', Running: false, ExitCode: 0 });
        if (u.pathname === '/v1.45/containers/secret-leak-err/json') return json(res, 500, { message: 'failed with DB_PASSWORD=supersecret and -----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----' });
        return json(res, 404, { message: `Not found: ${u.pathname}` });
      });
    });
    server.on('upgrade', (req: IncomingMessage, socket: Duplex) => {
      if (req.url !== '/v1.45/exec/exec-001/start') { socket.destroy(); return; }
      socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\nwelcome# ');
      socket.on('data', (c: Buffer) => { const t = c.toString('utf8'); if (t.includes('exit')) { socket.write('bye\n'); socket.end(); } else socket.write(`echo:${t}`); });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    endpoint = `https://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    fs.rmSync(pki.dir, { recursive: true, force: true });
  });

  it('rejects plaintext/2375 endpoints and enforces strict mTLS CA + client certificate validation', async () => {
    expect(() => mkClient({ endpoint: 'http://127.0.0.1:2376' })).toThrow('https://');
    expect(() => mkClient({ endpoint: 'https://127.0.0.1:2375' })).toThrow('2375');

    const ok = mkClient(); const badCa = mkClient({ caCertPem: pki.rogueCaCertPem }); const badCert = mkClient({ clientCertPem: pki.rogueClientCertPem, clientKeyPem: pki.rogueClientKeyPem });
    try {
      await expect(ok.ping()).resolves.toBe(true);
      await expect(badCa.ping()).rejects.toThrow(DockerMtlsError);
      await expect(badCert.ping()).rejects.toThrow(DockerMtlsError);
      expect(process.env.NODE_TLS_REJECT_UNAUTHORIZED).not.toBe('0');
    } finally { ok.close(); badCa.close(); badCert.close(); }
  });

  it('executes container/network CRUD, shared_single Redline #5/#10 hardening, commit/push, exec 101 stream & demux validation', async () => {
    const client = mkClient();
    try {
      expect((await client.pullImage('nginx:1.27')).statusLines).toContain('Status: Downloaded newer image');

      expect((await client.createIpvlanNetwork({ name: 'cr-ipvlan-test-dmz', parentInterface: 'ens4', subnetCidr: '192.168.10.0/24', gatewayIp: '192.168.10.1', ipvlanFlag: 'private', mtu: 1450, internal: false })).id).toBe('net-001');
      expect(lastBody).toMatchObject({ Driver: 'ipvlan', Options: { parent: 'ens4', ipvlan_mode: 'l2', ipvlan_flag: 'private', 'com.docker.network.driver.mtu': '1450' }, IPAM: { Config: [{ Subnet: '192.168.10.0/24', Gateway: '192.168.10.1' }] } });

      await client.createIsolatedBridgeNetwork({ name: 'cr-single-user1', internal: true });
      expect(lastBody).toMatchObject({ Driver: 'bridge', Internal: true, Options: { 'com.docker.network.bridge.enable_icc': 'false', 'com.docker.network.driver.mtu': '1450' } });

      const baseOpts = { name: 'cr-web-01', image: 'nginx:1.27', instanceId: 'rng-100', nodeKey: 'web-01', ownerId: 'user-1', networkName: 'cr-ipvlan-test-dmz' };
      expect((await client.createContainer({ ...baseOpts, fixedIp: '192.168.10.20', cpuLimit: 1.5, memoryLimitMb: 1024, pidLimit: 128 })).id).toBe('ctr-001');
      expect(lastBody).toMatchObject({
        Labels: { 'cyber-range.managed': 'true', 'cyber-range.instance-id': 'rng-100', 'cyber-range.node-key': 'web-01', 'cyber-range.owner-id': 'user-1' },
        HostConfig: { Memory: 1024 * 1024 * 1024, MemorySwap: 1024 * 1024 * 1024, NanoCpus: 1_500_000_000, PidsLimit: 128, Privileged: false, StorageOpt: { size: '20G' }, CapDrop: ['ALL'], SecurityOpt: ['no-new-privileges:true'] },
        NetworkingConfig: { EndpointsConfig: { 'cr-ipvlan-test-dmz': { IPAMConfig: { IPv4Address: '192.168.10.20' } } } },
      });

      // shared_single 10G StorageOpt, strips caller hostPort, binds platformAllocatedPorts, custom quota & Redline #5 bans
      await client.createContainer({ ...baseOpts, name: 'cr-shared', hostPlacement: 'shared_single', networkName: 'cr-single-user1', ports: [{ containerPort: 22, hostIp: '0.0.0.0', hostPort: 2222 }], platformAllocatedPorts: [{ containerPort: 80, hostIp: '10.240.0.11', hostPort: 30005 }], capabilitiesAdd: ['NET_BIND_SERVICE'] });
      expect(lastBody).toMatchObject({ HostConfig: { StorageOpt: { size: '10G' }, CapDrop: ['ALL'], CapAdd: ['NET_BIND_SERVICE'], SecurityOpt: ['no-new-privileges:true'], PortBindings: { '80/tcp': [{ HostIp: '10.240.0.11', HostPort: '30005' }] } } });
      expect((lastBody?.HostConfig as any)?.PortBindings).not.toHaveProperty('22/tcp');
      await client.createContainer({ ...baseOpts, name: 'cr-q32', hostPlacement: 'shared_single', networkName: 'cr-single-user1', storageQuotaGb: 32 });
      expect(lastBody).toMatchObject({ HostConfig: { StorageOpt: { size: '32G' } } });

      await expect(client.createExec('ctr-001', { hostPlacement: 'shared_single', privileged: true })).rejects.toThrow(/P1-2/);
      for (const cap of ['BPF', 'SYS_ADMIN']) await expect(client.createContainer({ ...baseOpts, capabilitiesAdd: [cap] })).rejects.toThrow(cap);
      for (const bad of [{ privileged: true }, { hostNetwork: true }, { hostPid: true }, { hostIpc: true }, { bindMounts: [{ source: '/etc', target: '/host-etc' }] }, { devices: [{ hostPath: '/dev/kvm', containerPath: '/dev/kvm' }] }, { capabilitiesAdd: ['NET_RAW'] }]) {
        await expect(client.createContainer({ ...baseOpts, hostPlacement: 'shared_single', networkName: 'cr-single-user1', ...bad })).rejects.toThrow(/Redline #5/);
      }

      await client.startContainer('ctr-001');
      await client.stopContainer('ctr-001', 5);
      await client.restartContainer('ctr-001', 5);
      expect((await client.inspectContainer('ctr-001')).State?.Running).toBe(true);
      expect(await client.listContainers({ labelFilters: { 'cyber-range.instance-id': 'rng-100' } })).toHaveLength(1);
      expect(await client.commitContainer({ containerId: 'ctr-001', repo: 'registry.internal:5000/snapshots/web', tag: 'v1' })).toEqual({ id: 'sha256:commit-abc123', imageRef: 'registry.internal:5000/snapshots/web:v1' });
      expect((await client.pushImage({ repo: 'registry.internal:5000/snapshots/web', tag: 'v1', registryAuth: { username: 'range-bot', password: 'secret', serveraddress: 'registry.internal:5000' } })).digest).toBe('sha256:deadbeef');
      expect(lastHeaders['x-registry-auth']).toBeTruthy();

      // Interactive exec 101 stream, resize, inspect & multiplexed demux
      const exec = await client.createExec('ctr-001', { cmd: ['/bin/sh'], tty: true });
      const handle = await client.startExecStream(exec.id, { tty: true });
      const recv: string[] = [];
      await new Promise<void>((resolve, reject) => {
        handle.stream.on('data', (c: Buffer) => { const t = c.toString('utf8'); recv.push(t); if (t.includes('welcome# ')) handle.write('id\n'); else if (t.includes('echo:id\n')) handle.write('exit\n'); });
        handle.stream.on('end', resolve); handle.stream.on('error', reject);
      });
      expect(recv.join('')).toMatch(/welcome# .*echo:id\n.*bye\n/s);
      handle.close();
      await client.resizeExec(exec.id, 120, 40);
      expect(lastResizeQuery).toBe('?w=120&h=40');
      expect(await client.inspectExec(exec.id)).toMatchObject({ ID: 'exec-001', Running: false, ExitCode: 0 });

      const payload = Buffer.from('hello-stderr', 'utf8');
      const hdr = Buffer.alloc(8); hdr[0] = 2; hdr.writeUInt32BE(payload.length, 4);
      const { frames, remainder } = demuxDockerStreamChunk(Buffer.concat([hdr, payload, Buffer.from([1, 0])]));
      expect(frames.map((f) => f.toString('utf8'))).toEqual(['hello-stderr']);
      expect(remainder.length).toBe(2);
      expect(() => demuxDockerStreamChunk(Buffer.from([9, 1, 2, 3, 0, 0, 0, 4, 65, 66, 67, 68]))).toThrow(/Invalid Docker multiplexed stream frame header/);
      const huge = Buffer.alloc(8); huge[0] = 1; huge.writeUInt32BE(1024, 4);
      expect(() => demuxDockerStreamChunk(huge, 512)).toThrow(/exceeds maximum/);

      await client.removeContainer('ctr-001', { force: true });
      expect((await client.inspectNetwork('net-001')).Driver).toBe('ipvlan');
      await client.removeNetwork('net-001');
    } finally { client.close(); }
  });

  it('enforces timeout, redacts secrets/PEM, normalizes maintenance registry refs & blocks X-Registry-Auth host/port leaks', async () => {
    const tClient = mkClient({ timeoutMs: 120, maxIdempotentRetries: 0 });
    try {
      delayNextPingMs = 350;
      await expect(tClient.ping()).rejects.toMatchObject({ code: 'ETIMEDOUT' });
      const err = await tClient.inspectContainer('secret-leak-err').catch((e: unknown) => e);
      expect(err).toBeInstanceOf(DockerMtlsError);
      expect((err as Error).message).not.toMatch(/supersecret|BEGIN PRIVATE KEY/);
      expect((err as Error).message).toContain('[REDACTED]');
      expect((err as Error).message).toContain('[REDACTED_PEM]');
      expect(sanitizeDockerErrorMessage('API_KEY=abc123')).toBe('API_KEY=[REDACTED]');
    } finally { tClient.close(); }

    expect(normalizeRegistryHostForMatch('https://Harbor.Example.COM:443')).toBe('harbor.example.com');
    expect(normalizeRegistryHostForMatch('harbor.example.com:443')).toBe('harbor.example.com');
    expect(normalizeRegistryHostForMatch('harbor.example.com:80')).toBe('harbor.example.com:80');

    const maint = mkClient({ endpoint: 'https://10.90.0.10:2376', privateRegistryPullHost: '10.37.129.10:5000' });
    const reqs: Array<{ method: string; path: string; body?: any; headers?: Record<string, string> }> = [];
    jest.spyOn(maint as any, 'requestRaw').mockImplementation(async (method: any, reqPath: any, opts: any) => {
      reqs.push({ method, path: reqPath, body: opts?.body, headers: opts?.headers });
      if (method === 'POST' && String(reqPath).startsWith('/containers/create')) return { statusCode: 201, body: JSON.stringify({ Id: 'maint-1' }), headers: {} };
      if (method === 'POST' && String(reqPath).includes('/wait')) return { statusCode: 200, body: JSON.stringify({ StatusCode: 0 }), headers: {} };
      return { statusCode: 200, body: '{"status":"ok"}', headers: {} };
    });
    const prevReg = process.env.OPENSTACK_REGISTRY_URL;
    process.env.OPENSTACK_REGISTRY_URL = 'http://registry.internal:5000';
    try {
      expect((await maint.runHostMaintenanceCommand({ image: 'registry.internal:5000/cyber-range/alpine:3.20', command: ['echo ok'] })).exitCode).toBe(0);
      expect(reqs[0]!.path).toBe(`/images/${encodeURIComponent('10.37.129.10:5000/cyber-range/alpine:3.20')}/json`);
      expect(reqs.find((r) => r.path.startsWith('/containers/create'))?.body?.Image).toBe('10.37.129.10:5000/cyber-range/alpine:3.20');

      const auth = { username: 'robot', password: 'secret', serveraddress: '10.37.129.10:5000' };
      reqs.length = 0;
      await maint.pullImage('evil.attacker.tld/exfil:latest', auth);
      await maint.pullImage('10.37.129.10:5000/cyber-range/dvwa:v1', auth);
      expect(reqs[0]?.headers?.['X-Registry-Auth']).toBeUndefined();
      expect(reqs[1]?.headers?.['X-Registry-Auth']).toBeDefined();

      const portClient = mkClient({ endpoint: 'https://127.0.0.1:2376', privateRegistryPullHost: 'harbor.example.com:443' });
      const portHdrs: Array<Record<string, string>> = [];
      jest.spyOn(portClient as any, 'requestRaw').mockImplementation(async (_m: unknown, _p: unknown, o: any) => { portHdrs.push(o?.headers ?? {}); return { statusCode: 200, headers: {}, body: '' }; });
      const pAuth = { serveraddress: 'harbor.example.com:443', username: 'robot', password: 'secret' };
      await portClient.pullImage('harbor.example.com/lab/app:v1', pAuth);
      await portClient.pullImage('harbor.example.com:80/lab/app:v1', pAuth);
      expect(portHdrs[0]?.['X-Registry-Auth']).toBeTruthy();
      expect(portHdrs[1]?.['X-Registry-Auth']).toBeUndefined();
      portClient.close();
    } finally {
      if (prevReg === undefined) delete process.env.OPENSTACK_REGISTRY_URL; else process.env.OPENSTACK_REGISTRY_URL = prevReg;
      maint.close();
    }
  });
});
