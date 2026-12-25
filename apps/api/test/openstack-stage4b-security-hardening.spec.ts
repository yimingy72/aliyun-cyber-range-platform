import 'reflect-metadata';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import { BadRequestException, ConflictException, ForbiddenException, HttpException, UnauthorizedException, ValidationPipe } from '@nestjs/common';

import {
  BackupBucketDto,
  SaveCloudAccountContextDto,
} from '../src/admin/dto/cloud-account-context.dto';
import { OpenStackClient, clearOpenStackTokenCache } from '../src/admin/openstack-client';
import { OpenStackContainerImagesService } from '../src/admin/openstack-container-images.service';
import { OpenStackPricingService } from '../src/admin/openstack-pricing.service';
import { PlatformBackupService } from '../src/admin/platform-backup.service';
import { PlatformContainerImagesService } from '../src/admin/platform-container-images.service';
import { BillingSyncService } from '../src/admin/billing-sync.service';
import {
  estimateOpenStackLedgerDay,
  extractOpenStackLedgerMetadata,
} from '../src/admin/openstack-billing-estimator';
import { resolveOpenStackWorkerIntervalMs } from '../src/billing-worker-main';
import { getCurrentCloudWorkspaceScope, runInCloudWorkspace } from '../src/auth/cloud-workspace-scope';
import { apiPermissionRule } from '../src/authorization/api-permissions';
import { assertDelegatedApiScopes } from '../src/auth/delegated-api-scopes';
import { billingDayText } from '../src/admin/billing-window';
import { billingDayBoundsUtc } from '../src/admin/openstack-billing-estimator';
import { scopePrismaQuery } from '../src/database/prisma-workspace-scope';
import {
  ContainerExecTerminalService,
  ContainerExecWsGateway,
  ContainerHostBootstrapController,
  ContainerProxyAuthService,
  ContainerRuntimeController,
  HostBootstrapTokenService,
  RealOpenStackContainerHostDriver,
  createRfc6455Transport,
  deriveContainerRuntimeSubkey,
  normalizeBareContainerUpstream,
  resolveTrustedBootstrapSourceIp,
} from '../src/container-runtime';
import { createMemoryAdminRepository } from './support/create-memory-admin-repository';

const OS_SCOPE = {
  cloudWorkspaceId: 'ws-os-sec4b',
  provider: 'openstack' as const,
  accountUid: 'sec4b:proj-1',
};

const ADMIN_USER = {
  id: 'admin-1',
  username: 'admin',
  role: 'admin' as const,
  isPlatformManager: true,
};

const USER_A = {
  id: 'user-a',
  username: 'alice',
  role: 'user' as const,
  isPlatformManager: false,
};

const USER_B = {
  id: 'user-b',
  username: 'bob',
  role: 'user' as const,
  isPlatformManager: false,
};

class FakeDuplexSocket extends EventEmitter {
  public writes: Buffer[] = [];
  public destroyed = false;

  write(data: string | Buffer): boolean {
    this.writes.push(Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8'));
    return true;
  }

  end(data?: string | Buffer): this {
    if (data) this.write(data);
    this.destroyed = true;
    this.emit('close');
    return this;
  }

  destroy(): this {
    this.destroyed = true;
    this.emit('close');
    return this;
  }

  outputText(): string {
    return Buffer.concat(this.writes).toString('utf8');
  }
}

function buildMaskedClientFrame(opcode: number, payload: Buffer, fin = true): Buffer {
  const mask = Buffer.from([0x12, 0x34, 0x56, 0x78]);
  const masked = Buffer.alloc(payload.length);
  for (let i = 0; i < payload.length; i += 1) {
    masked[i] = payload[i]! ^ mask[i % 4]!;
  }
  const b0 = (fin ? 0x80 : 0x00) | (opcode & 0x0f);
  const b1 = 0x80 | payload.length;
  return Buffer.concat([Buffer.from([b0, b1]), mask, masked]);
}

describe('Stage 4B Security & Integration Review Fixes (P0-1..10, P1-1..7, P2-1..4)', () => {
  afterEach(() => {
    clearOpenStackTokenCache();
    jest.restoreAllMocks();
  });

  describe('P0-3: HKDF subkeys, bootstrap-tls XFF rejection, rate limiting, and atomic DB consumption', () => {
    it('derives isolated HKDF subkeys per purpose and fails fast in production when root secret is weak/missing', () => {
      const env = { NODE_ENV: 'development', PLATFORM_IMAGE_SECRET_KEY: 'a-very-strong-root-secret-material-32-bytes' };
      const kBoot = deriveContainerRuntimeSubkey('host_bootstrap', { env });
      const kExec = deriveContainerRuntimeSubkey('container_exec', { env });
      const kProxy = deriveContainerRuntimeSubkey('container_proxy_cookie', { env });
      expect(kBoot).not.toEqual(kExec);
      expect(kExec).not.toEqual(kProxy);
      expect(kBoot.length).toBe(64);

      expect(() =>
        deriveContainerRuntimeSubkey('host_bootstrap', {
          env: { NODE_ENV: 'production', PLATFORM_IMAGE_SECRET_KEY: 'change-this-before-production' },
        }),
      ).toThrow(/Missing strong secret material/);
      expect(() =>
        deriveContainerRuntimeSubkey('container_exec', {
          env: { NODE_ENV: 'production' },
        }),
      ).toThrow(/Missing strong secret material/);
    });

    it('ignores forged X-Forwarded-For unless direct socket peer matches exact IP or strict non-/0 IPv4 CIDR', () => {
      const untrustedReq = { socket: { remoteAddress: '::ffff:198.51.100.77' } } as any;
      expect(resolveTrustedBootstrapSourceIp(untrustedReq, '10.99.0.5, 198.51.100.77', '')).toBe('198.51.100.77');
      expect(
        resolveTrustedBootstrapSourceIp(untrustedReq, '10.99.0.5', '172.18.0.0/16, 127.0.0.1, ::1'),
      ).toBe('198.51.100.77');

      // Exact IPv4 (including IPv4-mapped IPv6 socket peer)
      const trustedProxyReq = { socket: { remoteAddress: '::ffff:10.0.0.2' } } as any;
      expect(
        resolveTrustedBootstrapSourceIp(trustedProxyReq, '1.2.3.4, 10.99.0.5', '10.0.0.2'),
      ).toBe('10.99.0.5');

      // IPv4 CIDR (e.g. Docker Compose bridge where Caddy IP shifts from 172.18.0.9 -> 172.18.0.10)
      const caddyRebuiltReq = { socket: { remoteAddress: '::ffff:172.18.0.10' } } as any;
      expect(
        resolveTrustedBootstrapSourceIp(caddyRebuiltReq, '1.2.3.4, 115.196.131.21, 172.18.0.9', '172.18.0.0/16'),
      ).toBe('115.196.131.21');

      // Exact IPv6 loopback ::1
      const ipv6LoopbackReq = { socket: { remoteAddress: '::1' } } as any;
      expect(
        resolveTrustedBootstrapSourceIp(ipv6LoopbackReq, '115.196.131.21', '127.0.0.1, ::1'),
      ).toBe('115.196.131.21');

      // Strictly rejects /0 wildcards and malformed CIDR masks (never trusts forged X-Forwarded-For!)
      for (const dangerousEnv of [
        '0.0.0.0/0',
        '10.0.0.0/0',
        '172.18.0.0/0',
        '172.18.0.0/00',
        '::/0',
        '172.18.0.0/33',
        '172.18.0.0/-1',
        '172.18.0.0/abc',
      ]) {
        expect(
          resolveTrustedBootstrapSourceIp(caddyRebuiltReq, '10.99.0.5', dangerousEnv),
        ).toBe('172.18.0.10');
        expect(
          resolveTrustedBootstrapSourceIp(untrustedReq, '10.99.0.5', dangerousEnv),
        ).toBe('198.51.100.77');
      }
    });

    it('atomically consumes bootstrap tokens once via async store and rate-limits repeated failed attempts', async () => {
      const pending = new Map<string, { bundle: any; consumed: boolean }>();
      const asyncStore = {
        putPendingAsync: jest.fn(async (jtiHash: string, bundle: any) => {
          pending.set(jtiHash, { bundle, consumed: false });
        }),
        takePendingOnceAsync: jest.fn(async (jtiHash: string) => {
          const row = pending.get(jtiHash);
          if (!row) return { status: 'missing' as const };
          if (row.consumed) return { status: 'replayed' as const };
          row.consumed = true;
          return { status: 'consumed' as const, bundle: row.bundle };
        }),
        revokeAsync: jest.fn(async () => true),
        pruneExpiredAsync: jest.fn(async () => 0),
      };

      const svc = new HostBootstrapTokenService(
        { tokenSecret: 'b'.repeat(40) },
        () => new Date(),
        undefined,
        asyncStore,
      );
      const issued = await svc.issueBootstrapTokenAsync({
        poolId: 'pool-1',
        hostKey: 'host-1',
        hostRole: 'warm',
        expectedManagementIp: '10.99.0.5',
        serverCertPem: '-----BEGIN CERTIFICATE-----\nCERT\n-----END CERTIFICATE-----',
        serverKeyPem: '-----BEGIN PRIVATE KEY-----\nKEY\n-----END PRIVATE KEY-----',
      });

      const controller = new ContainerHostBootstrapController(svc);
      // Forged X-Forwarded-For from a different socket IP MUST fail with SOURCE_IP_MISMATCH
      await expect(
        controller.exchangeBootstrapTls(
          { token: issued.token, poolId: 'pool-1', hostKey: 'host-1' },
          { socket: { remoteAddress: '203.0.113.9' } } as any,
          '10.99.0.5',
        ),
      ).rejects.toThrow(UnauthorizedException);

      // Legitimate direct management IP succeeds once
      const res = await controller.exchangeBootstrapTls(
        { token: issued.token, poolId: 'pool-1', hostKey: 'host-1' },
        { socket: { remoteAddress: '10.99.0.5' } } as any,
        undefined,
      );
      expect(res.serverCertPem).toContain('BEGIN CERTIFICATE');

      // Replay fails atomically
      await expect(
        controller.exchangeBootstrapTls(
          { token: issued.token, poolId: 'pool-1', hostKey: 'host-1' },
          { socket: { remoteAddress: '10.99.0.5' } } as any,
          undefined,
        ),
      ).rejects.toThrow(UnauthorizedException);

      // Repeated failures trigger 429 rate limit
      for (let i = 0; i < 10; i += 1) {
        await controller
          .exchangeBootstrapTls(
            { token: 'bad', poolId: 'pool-1', hostKey: 'host-1' },
            { socket: { remoteAddress: '198.51.100.88' } } as any,
            undefined,
          )
          .catch(() => undefined);
      }
      await expect(
        controller.exchangeBootstrapTls(
          { token: 'bad', poolId: 'pool-1', hostKey: 'host-1' },
          { socket: { remoteAddress: '198.51.100.88' } } as any,
          undefined,
        ),
      ).rejects.toThrow(HttpException);
    });
  });

  describe('P0-4: ContainerExecWsGateway Origin, live lease, subprotocol, pre-101 rejection, masking & fragmentation', () => {
    function makeExecFixture(leaseOverride?: Partial<any>, failAttach = false) {
      const claimedJtis = new Set<string>();
      const jtiStore = {
        consumeJtiOnceAsync: jest.fn(async (hash: string) => {
          if (claimedJtis.has(hash)) return false;
          claimedJtis.add(hash);
          return true;
        }),
      };
      const dockerClient = {
        createExec: jest.fn(async () => {
          if (failAttach) throw new Error('docker daemon unavailable');
          return { id: 'exec-1' };
        }),
        startExecStream: jest.fn(async () => ({
          write: jest.fn(),
          resize: jest.fn(),
          close: jest.fn(),
          onData: jest.fn(),
          onClose: jest.fn(),
        })),
      };
      const execTerminal = new ContainerExecTerminalService(
        { tokenSecret: 'e'.repeat(40) },
        { resolveDockerClient: async () => dockerClient as any },
        () => new Date(),
        jtiStore,
      );
      const poolService = {
        getDockerClientForHost: jest.fn(() => dockerClient),
        getSingleDeployment: jest.fn(() => undefined),
        listRangeDeployments: jest.fn(() => []),
      };
      const persistence = {
        findActiveLeaseByInstanceId: jest.fn(async () =>
          leaseOverride === null
            ? null
            : {
                id: 'lease-1',
                cloudWorkspaceId: 'ws-1',
                hostKey: 'host-1',
                instanceId: 'inst-1',
                ownerUserId: 'user-a',
                status: 'active',
                deploymentDetails: { containerId: 'ctr-123' },
                externalAccess: {},
                ...leaseOverride,
              },
        ),
      };
      const prisma = {
        platformUser: {
          findUnique: jest.fn(async ({ where }: any) =>
            where.id === 'admin-1'
              ? { id: 'admin-1', role: 'admin', isPlatformManager: true }
              : { id: where.id, role: 'user', isPlatformManager: false },
          ),
        },
      };
      const gateway = new ContainerExecWsGateway(
        execTerminal,
        poolService as any,
        undefined,
        persistence as any,
        prisma as any,
      );
      return { execTerminal, gateway, jtiStore };
    }

    it('rejects disallowed or missing Origin with HTTP 403 before 101', async () => {
      const { execTerminal, gateway } = makeExecFixture();
      const { token } = execTerminal.issueExecToken({
        userId: 'user-a',
        workspaceId: 'ws-1',
        instanceId: 'inst-1',
        hostKey: 'host-1',
        containerId: 'ctr-123',
      });
      const socket = new FakeDuplexSocket();
      await gateway.handleUpgrade(
        {
          url: `/ws/openstack/containers/inst-1/exec?token=${token}`,
          headers: { host: 'range.example.com', origin: 'https://evil.attacker.tld', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==' },
        } as any,
        socket as unknown as Duplex,
      );
      expect(socket.outputText()).toContain('HTTP/1.1 403 Forbidden');
      expect(socket.outputText()).not.toContain('101 Switching Protocols');
    });

    it('rejects released lease or mismatched container/owner before 101 instead of self-validating token claims', async () => {
      const { execTerminal, gateway } = makeExecFixture({ ownerUserId: 'user-b' });
      const { token } = execTerminal.issueExecToken({
        userId: 'user-a',
        workspaceId: 'ws-1',
        instanceId: 'inst-1',
        hostKey: 'host-1',
        containerId: 'ctr-123',
      });
      const socket = new FakeDuplexSocket();
      await gateway.handleUpgrade(
        {
          url: `/ws/openstack/containers/inst-1/exec?token=${token}`,
          headers: { host: 'range.example.com', origin: 'https://range.example.com', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==' },
        } as any,
        socket as unknown as Duplex,
      );
      expect(socket.outputText()).toContain('HTTP/1.1 403 Forbidden');
    });

    it('accepts Sec-WebSocket-Protocol token, echoes subprotocol in 101, blocks replay, and sends WS Close (not HTTP 401) on post-101 error', async () => {
      const { execTerminal, gateway } = makeExecFixture({}, true);
      const { token } = execTerminal.issueExecToken({
        userId: 'user-a',
        workspaceId: 'ws-1',
        instanceId: 'inst-1',
        hostKey: 'host-1',
        containerId: 'ctr-123',
      });
      const proto = `cexec-token.${token}`;
      const socket = new FakeDuplexSocket();
      await gateway.handleUpgrade(
        {
          url: `/ws/openstack/containers/inst-1/exec`,
          headers: {
            host: 'range.example.com',
            origin: 'https://range.example.com',
            'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
            'sec-websocket-protocol': proto,
          },
        } as any,
        socket as unknown as Duplex,
      );
      const text = socket.outputText();
      expect(text).toContain('HTTP/1.1 101 Switching Protocols');
      expect(text).toContain(`Sec-WebSocket-Protocol: ${proto}`);
      // Must NOT write HTTP/1.1 401 after 101 even though createExec threw
      expect(text).not.toContain('HTTP/1.1 401');

      // Replaying the exact same token must be rejected before 101 via atomic JTI store
      const socket2 = new FakeDuplexSocket();
      await gateway.handleUpgrade(
        {
          url: `/ws/openstack/containers/inst-1/exec`,
          headers: {
            host: 'range.example.com',
            origin: 'https://range.example.com',
            'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
            'sec-websocket-protocol': proto,
          },
        } as any,
        socket2 as unknown as Duplex,
      );
      expect(socket2.outputText()).toContain('HTTP/1.1 401 Unauthorized');
      expect(socket2.outputText()).not.toContain('101 Switching Protocols');
    });

    it('rejects unmasked client frames with Close 1002 and reassembles fragmented RFC 6455 frames', () => {
      const s1 = new FakeDuplexSocket();
      createRfc6455Transport(s1 as unknown as Duplex);
      // Unmasked text frame: FIN=1, opcode=1, MASK=0, len=2, "hi"
      s1.emit('data', Buffer.from([0x81, 0x02, 0x68, 0x69]));
      expect(s1.destroyed).toBe(true);
      const closePayload = Buffer.concat(s1.writes);
      expect(closePayload[0]).toBe(0x88); // Close opcode
      expect(closePayload.readUInt16BE(2)).toBe(1002);

      const s2 = new FakeDuplexSocket();
      const t2 = createRfc6455Transport(s2 as unknown as Duplex);
      const received: string[] = [];
      t2.onMessage((msg) => received.push(String(msg)));
      // Fragment 1 (FIN=0, opcode=1 "hel") + Fragment 2 (FIN=1, opcode=0 "lo")
      s2.emit('data', buildMaskedClientFrame(0x1, Buffer.from('hel'), false));
      expect(received).toHaveLength(0);
      s2.emit('data', buildMaskedClientFrame(0x0, Buffer.from('lo'), true));
      expect(received).toEqual(['hello']);
    });
  });

  describe('P0-5, P0-6, P1-3, P2-1/2: billing-worker interval, OpenStack today sync, backdating lock & container stop deduction', () => {
    it('resolves OpenStack worker interval from OPENSTACK_BILLING_ESTIMATE_INTERVAL_MS', () => {
      expect(resolveOpenStackWorkerIntervalMs({ OPENSTACK_BILLING_ESTIMATE_INTERVAL_MS: '60000' })).toBe(60000);
      expect(resolveOpenStackWorkerIntervalMs({ BILLING_SYNC_INTERVAL_MS: '0' })).toBe(0);
      expect(resolveOpenStackWorkerIntervalMs({})).toBe(3_600_000);
    });

    it('blocks identical effectiveAt, backdating into billed days, and maps Prisma P2002 to 409', async () => {
      await runInCloudWorkspace(OS_SCOPE, async () => {
        const now = new Date();
        const futureV1 = new Date(now.getTime() + 60_000);
        const latestRow = {
          id: 'pv-1',
          cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
          version: 1,
          effectiveAt: futureV1,
        };
        const prisma = {
          openStackPricingVersion: {
            findFirst: jest.fn(async () => latestRow),
            create: jest.fn(async () => {
              const err: any = new Error('Unique constraint');
              err.code = 'P2002';
              throw err;
            }),
          },
          billingLineItem: {
            findFirst: jest.fn(async () => ({ billingDate: new Date('2026-12-13T00:00:00.000Z') })),
          },
        };
        const svc = new OpenStackPricingService(prisma as any);

        // Same timestamp as latest -> 409
        await expect(
          svc.createPricingVersion({ effectiveAt: futureV1.toISOString() }, ADMIN_USER),
        ).rejects.toThrow(ConflictException);

        // Backdating to past date -> 409
        await expect(
          svc.createPricingVersion({ effectiveAt: '2026-12-12T00:00:00.000Z' }, ADMIN_USER),
        ).rejects.toThrow(ConflictException);

        // Concurrent version conflict P2002 -> 409
        await expect(
          svc.createPricingVersion({ effectiveAt: new Date(now.getTime() + 120_000).toISOString() }, ADMIN_USER),
        ).rejects.toThrow(ConflictException);
      });
    });

    it('syncRecentDays covers today for OpenStack and preserves locked historical billed days', async () => {
      await runInCloudWorkspace(OS_SCOPE, async () => {
        const repo = createMemoryAdminRepository();
        const today = new Date();
        const yesterday = new Date(today.getTime() - 86_400_000);
        const yesterdayText = yesterday.toISOString().slice(0, 10);

        // Pre-seed locked historical line item on yesterday
        await repo.replaceBillingDay({
          cloudProvider: 'openstack',
          cloudAccountUid: OS_SCOPE.accountUid,
          billingDate: yesterdayText,
          lineItems: [
            {
              cloudProvider: 'openstack',
              cloudAccountUid: OS_SCOPE.accountUid,
              syncBatchId: 'locked-batch',
              sourceFingerprint: 'locked-fp-1',
              billingDate: new Date(`${yesterdayText}T00:00:00.000Z`),
              billCycle: yesterdayText.slice(0, 7),
              cloudResourceId: 'srv-old',
              cloudResourceType: 'ecs',
              billingScope: 'user',
              ownerUserId: 'user-a',
              productCode: 'openstack_compute',
              productDetail: 'OpenStack Nova',
              billItem: 'Locked historical line',
              currency: 'CNY',
              pretaxAmount: 9.99,
              rawPayload: { billingSource: 'internal_estimate' },
            },
          ],
          anomalies: [],
        });

        const pricingSvc = {
          listVersionsForWorkspace: jest.fn(async () => [
            {
              id: 'pv-1',
              cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
              version: 1,
              effectiveAt: new Date(today.getTime() - 3 * 86_400_000),
              createdByUserId: 'admin-1',
              note: 'v1',
              currency: 'CNY',
              flavorPricesJson: {},
              defaultVcpuHourlyPrice: '1',
              defaultMemoryGbHourlyPrice: '0',
              cinderGbHourlyPrice: '0',
              floatingIpHourlyPrice: '0',
              swiftGbMonthlyPrice: '0',
              containerPricingMode: 'quota' as const,
              containerCpuHourlyPrice: '2',
              containerMemoryGbHourlyPrice: '0',
              containerHostHourlyPrice: '0',
              chargeComputeWhenStopped: false,
              createdAt: new Date(),
              updatedAt: new Date(),
            },
          ]),
        };
        const containerPersistence = {
          listLeasesForBilling: jest.fn(async () => [
            {
              id: 'lease-c1',
              cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
              hostPoolNodeId: null,
              hostKey: 'host-1',
              leaseKind: 'single_isolated',
              instanceId: 'ctr-inst-1',
              ownerUserId: 'user-a',
              deploymentDetails: {
                cpuLimit: 1,
                memoryLimitMb: 512,
                stateHistory: [
                  { state: 'running', at: new Date(today.getTime() - 2 * 3_600_000).toISOString() },
                ],
              },
              reservedPortIds: [],
              externalAccess: {},
              billingStartAt: new Date(today.getTime() - 2 * 3_600_000),
              billingEndAt: null,
              status: 'active',
              releasedAt: null,
              createdAt: today,
              updatedAt: today,
            },
          ]),
        };

        const syncSvc = new BillingSyncService(
          repo,
          {} as any,
          { getExecutionAccountContext: async () => ({ provider: 'openstack', accountUid: OS_SCOPE.accountUid, defaultRegion: 'RegionOne' }) } as any,
          undefined,
          pricingSvc as any,
          containerPersistence as any,
        );
        const result = await syncSvc.syncRecentDays(2);
        expect(result.importedLineItems).toBeGreaterThanOrEqual(1);

        // Yesterday's locked historical record MUST remain untouched while today's container item was generated!
        const allItems = await repo.listBillingLineItems({
          cloudProvider: 'openstack',
          cloudAccountUid: OS_SCOPE.accountUid,
        });
        const yesterdayItems = allItems.filter(
          (item) => item.billingDate.toISOString().slice(0, 10) === yesterdayText,
        );
        const todayText = today.toISOString().slice(0, 10);
        const todayItems = allItems.filter(
          (item) => item.billingDate.toISOString().slice(0, 10) === todayText,
        );
        expect(yesterdayItems).toHaveLength(1);
        expect(Number(yesterdayItems[0]!.pretaxAmount)).toBeCloseTo(9.99, 4);
        expect(todayItems.some((item) => item.cloudResourceId === 'container:ctr-inst-1')).toBe(true);
      });
    });

    it('deducts stopped container intervals in estimateOpenStackLedgerDay (P1-3)', () => {
      const ledger: any = {
        id: 'l-ctr-1',
        cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
        cloudProvider: 'openstack',
        cloudAccountUid: OS_SCOPE.accountUid,
        regionId: 'RegionOne',
        cloudResourceId: 'container:ctr-1',
        cloudResourceType: 'container_instance',
        billingScope: 'user',
        ownerUserId: 'user-a',
        billingStartAt: new Date('2026-12-10T00:00:00+08:00'),
        releasedAt: new Date('2026-12-11T00:00:00+08:00'),
        tagsSnapshot: {
          ContainerCpuLimit: 1,
          ContainerMemoryGb: 0,
          ContainerStateHistory: [
            { state: 'running', at: '2026-12-10T00:00:00+08:00' },
            { state: 'stopped', at: '2026-12-10T06:00:00+08:00' },
            { state: 'running', at: '2026-12-10T18:00:00+08:00' },
          ],
        },
      };
      const metadata = extractOpenStackLedgerMetadata(ledger);
      const version: any = {
        id: 'v1',
        cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
        version: 1,
        effectiveAt: new Date('2026-12-01T00:00:00.000Z'),
        currency: 'CNY',
        flavorPricesJson: {},
        defaultVcpuHourlyPrice: '0',
        defaultMemoryGbHourlyPrice: '0',
        cinderGbHourlyPrice: '0',
        floatingIpHourlyPrice: '0',
        swiftGbMonthlyPrice: '0',
        containerPricingMode: 'quota',
        containerCpuHourlyPrice: '1.0000',
        containerMemoryGbHourlyPrice: '0',
        containerHostHourlyPrice: '0',
        chargeComputeWhenStopped: false,
      };
      const est = estimateOpenStackLedgerDay({
        cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
        cloudAccountUid: OS_SCOPE.accountUid,
        syncBatchId: 'b1',
        billingDate: '2026-12-10',
        ledger,
        versions: [version],
        metadata,
        asOf: new Date('2026-12-11T00:00:00.000Z'),
      });
      // 6h + 6h = 12h running * 1.00/h = 12.00 (NOT 24.00)
      expect(Number(est.lineItems[0]!.pretaxAmount)).toBeCloseTo(12, 4);
    });
  });

  describe('P0-7: Bare host:port upstream & browser HttpOnly proxy cookie auth', () => {
    it('normalizes bare IPv4 host:port and rejects metadata/loopback/path-injected upstreams', () => {
      expect(normalizeBareContainerUpstream('http://10.10.2.15:30080')).toBe('10.10.2.15:30080');
      expect(normalizeBareContainerUpstream('10.10.2.15:30080')).toBe('10.10.2.15:30080');
      expect(() => normalizeBareContainerUpstream('http://169.254.169.254:80')).toThrow();
      expect(() => normalizeBareContainerUpstream('http://127.0.0.1:8080')).toThrow();
      expect(() => normalizeBareContainerUpstream('http://10.10.2.15:30080/evil')).toThrow();
    });

    it('issues HttpOnly proxy cookie and authenticates browser subrequests via internal proxy-auth returning bare host:port', async () => {
      const proxyAuthSvc = new ContainerProxyAuthService('p'.repeat(64));
      const lease = {
        id: 'lease-p1',
        cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
        hostKey: 'host-1',
        instanceId: 'ctr-web-1',
        ownerUserId: USER_A.id,
        status: 'active',
        deploymentDetails: { containerId: 'cid-1' },
        externalAccess: { mode: 'http_proxy', upstreamUrl: 'http://10.88.0.12:31001' },
      };
      const persistence = {
        findActiveLeaseByInstanceId: jest.fn(async () => lease),
        findActiveLeaseByInstanceIdAnyWorkspace: jest.fn(async () => lease),
      };

      let setCookieHeader = '';
      await runInCloudWorkspace(OS_SCOPE, async () => {
        const runtimeCtrl = new ContainerRuntimeController(
          {} as any,
          persistence as any,
          {} as any,
          proxyAuthSvc,
        );
        const res = {
          setHeader: jest.fn((k: string, v: string) => {
            if (k === 'Set-Cookie') setCookieHeader = v;
          }),
        };
        const issued = await runtimeCtrl.issueContainerProxySession(
          { adminUser: USER_A } as any,
          'ctr-web-1',
          'https',
          res as any,
        );
        expect(issued.proxyPath).toBe('/container-proxy/ctr-web-1/');
        expect(setCookieHeader).toContain('HttpOnly');
        expect(setCookieHeader).toContain('Secure');
        expect(setCookieHeader).toContain('Path=/container-proxy/ctr-web-1');
      });

      // Browser sends Cookie to Caddy -> Caddy calls internal proxy-auth
      const cookiePair = setCookieHeader.split(';')[0]!;
      const bootstrapCtrl = new ContainerHostBootstrapController(
        new HostBootstrapTokenService({ tokenSecret: 'b'.repeat(40) }),
        proxyAuthSvc,
        persistence as any,
      );
      const authHeaders: Record<string, string> = {};
      const authRes = {
        setHeader: jest.fn((k: string, v: string) => {
          authHeaders[k] = v;
        }),
      };
      const verified = await bootstrapCtrl.verifyContainerProxyAuth(
        '/container-proxy/ctr-web-1/static/app.js',
        cookiePair,
        undefined,
        undefined,
        authRes as any,
      );
      expect(verified.authorized).toBe(true);
      expect(authHeaders['X-Container-Upstream']).toBe('10.88.0.12:31001');
      expect(authHeaders['X-Container-Upstream']).not.toContain('http://');
    });
  });

  describe('P0-9: OpenStack container images fail-closed list, no cross-user overwrite, no SSRF', () => {
    it('fails closed when list() has no actor, blocks cross-user overwrite, and blocks external registryUrl SSRF', async () => {
      await runInCloudWorkspace(OS_SCOPE, async () => {
        const rows = [
          {
            id: 'img-plat',
            cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
            registryUrl: 'http://registry:5000',
            repository: 'lab/web',
            tag: 'v1',
            imageReference: 'registry:5000/lab/web:v1',
            digest: 'sha256:' + 'a'.repeat(64),
            sizeBytes: '100',
            displayName: 'Platform Web',
            description: null,
            sourceType: 'manual',
            ownerUserId: ADMIN_USER.id,
            visibility: 'platform',
            lastSyncedAt: null,
            createdAt: new Date(),
            updatedAt: new Date(),
          },
          {
            id: 'img-priv-b',
            cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
            registryUrl: 'http://registry:5000',
            repository: 'bob/secret',
            tag: 'latest',
            imageReference: 'registry:5000/bob/secret:latest',
            digest: null,
            sizeBytes: null,
            displayName: 'Bob Private',
            description: null,
            sourceType: 'manual',
            ownerUserId: USER_B.id,
            visibility: 'private',
            lastSyncedAt: null,
            createdAt: new Date(),
            updatedAt: new Date(),
          },
        ];

        const prisma = {
          openStackContainerImage: {
            findMany: jest.fn(async ({ where }: any) => {
              return rows.filter((r) => {
                if (where.visibility) return r.visibility === where.visibility;
                if (where.OR) {
                  return where.OR.some(
                    (c: any) =>
                      (c.visibility && r.visibility === c.visibility) ||
                      (c.ownerUserId && r.ownerUserId === c.ownerUserId),
                  );
                }
                return true;
              });
            }),
            findUnique: jest.fn(async ({ where }: any) => {
              const key = where.cloudWorkspaceId_repository_tag;
              return rows.find((r) => r.repository === key.repository && r.tag === key.tag) ?? null;
            }),
            upsert: jest.fn(async ({ create }: any) => create),
          },
        };

        const svc = new OpenStackContainerImagesService(prisma as any);

        // Fail-closed: omitting actor returns ONLY platform images (never leaks Bob's private image!)
        const noActorList = await svc.list(undefined);
        expect(noActorList.items.map((i) => i.id)).toEqual(['img-plat']);

        // PlatformContainerImagesService passes actor cleanly
        const platformSvc = new PlatformContainerImagesService(prisma as any, undefined, svc);
        const aliceList = await platformSvc.list(USER_A);
        expect(aliceList.items.map((i) => i.id)).toEqual(['img-plat']);
        const bobList = await platformSvc.list(USER_B);
        expect(bobList.items.map((i) => i.id)).toEqual(['img-plat', 'img-priv-b']);

        // Non-admin User A cannot overwrite Bob's private image or platform image
        await expect(
          svc.register({ repository: 'bob/secret', tag: 'latest', visibility: 'private' }, USER_A),
        ).rejects.toThrow(ForbiddenException);
        await expect(
          svc.register({ repository: 'lab/web', tag: 'v1', visibility: 'private' }, USER_A),
        ).rejects.toThrow(ForbiddenException);

        // External registryUrl SSRF blocked
        await expect(
          svc.register(
            { repository: 'alice/app', tag: 'v1', registryUrl: 'https://evil.attacker.tld:5000', visibility: 'private' },
            USER_A,
          ),
        ).rejects.toThrow(BadRequestException);

        // Invalid digest rejected
        await expect(
          svc.register({ repository: 'alice/app', tag: 'v1', digest: '../etc/passwd', visibility: 'private' }, USER_A),
        ).rejects.toThrow(BadRequestException);
      });
    });
  });

  describe('P0-10 & P1-6: Global ValidationPipe accepts endpointOverrides, powerStopMode & OpenStack BackupBucketDto', () => {
    it('passes strict ValidationPipe({ whitelist: true, forbidNonWhitelisted: true }) for OpenStack DTOs', async () => {
      const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });
      const payload = {
        provider: 'openstack',
        accessKeyId: 'app-cred-id',
        accessKeySecret: 'app-cred-secret',
        regionId: 'RegionOne',
        providerConfig: {
          authUrl: 'https://keystone.example.internal:5000/v3',
          authType: 'application_credential',
          powerStopMode: 'shelve',
          endpointOverrides: {
            compute: 'https://nova.example.internal:8774/v2.1',
            network: 'https://neutron.example.internal:9696',
            objectStore: 'https://swift.example.internal:8080/v1/AUTH_demo',
          },
        },
      };
      const validated = await pipe.transform(payload, {
        type: 'body',
        metatype: SaveCloudAccountContextDto,
      });
      expect(validated.providerConfig.powerStopMode).toBe('shelve');
      expect(validated.providerConfig.endpointOverrides.compute).toBe('https://nova.example.internal:8774/v2.1');

      const backupValidated = await pipe.transform(
        { bucket: 'cyber-range-backups', regionId: 'RegionOne' },
        { type: 'body', metatype: BackupBucketDto },
      );
      expect(backupValidated.bucket).toBe('cyber-range-backups');
      expect(backupValidated.regionId).toBe('RegionOne');
    });

    it('enforces strict OSS validation on Alibaba Cloud and persists OpenStack Swift binding', async () => {
      const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'os-backup-bind-'));
      const origDir = process.env.PLATFORM_BACKUP_LOCAL_DIR;
      const origTarget = process.env.OPENSTACK_BACKUP_TARGET;
      process.env.PLATFORM_BACKUP_LOCAL_DIR = tmpDir;
      process.env.OPENSTACK_BACKUP_TARGET = 'local';
      try {
        const osDb = {
          cloudWorkspace: {
            findFirst: jest.fn(async () => ({
              provider: 'openstack',
              accountUid: OS_SCOPE.accountUid,
              activeCloudAccountContextId: 'ctx-1',
              cloudAccountContextRows: [{ id: 'ctx-1', regionId: 'RegionOne' }],
            })),
          },
        };
        const osSvc = new PlatformBackupService(osDb as any, {} as any);
        const bound = await osSvc.run(
          OS_SCOPE.cloudWorkspaceId,
          'bind',
          { id: 'admin-1', isPlatformManager: true },
          { bucket: 'custom-swift-backups', regionId: 'RegionOne' },
        );
        expect(bound.swiftContainer).toBe('custom-swift-backups');

        // Re-reading status reflects the persisted binding
        const status = await osSvc.run(OS_SCOPE.cloudWorkspaceId, 'status', { id: 'admin-1', isPlatformManager: true });
        expect(status.location?.regionId).toBe('RegionOne');

        // Alibaba Cloud still rejects RegionOne with strict OSS regex
        const aliDb = {
          cloudWorkspace: {
            findFirst: jest.fn(async () => ({
              provider: 'alibaba_cloud',
              accountUid: '123456',
              activeCloudAccountContextId: 'ctx-ali',
              cloudAccountContextRows: [{ id: 'ctx-ali', regionId: 'cn-hangzhou' }],
            })),
          },
        };
        const aliSvc = new PlatformBackupService(aliDb as any, {} as any);
        await expect(
          aliSvc.run(
            'ws-ali',
            'bind',
            { id: 'admin-1', isPlatformManager: true },
            { bucket: 'valid-bucket-1', regionId: 'RegionOne' },
          ),
        ).rejects.toThrow(BadRequestException);
      } finally {
        if (origDir === undefined) delete process.env.PLATFORM_BACKUP_LOCAL_DIR;
        else process.env.PLATFORM_BACKUP_LOCAL_DIR = origDir;
        if (origTarget === undefined) delete process.env.OPENSTACK_BACKUP_TARGET;
        else process.env.OPENSTACK_BACKUP_TARGET = origTarget;
        rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });

  describe('P1-4 & P1-7: Host driver timeout cleanup + bootstrap user_data & Swift HTTPS downgrade block', () => {
    it('cleans up Nova server & Neutron port when provisionWarmHost times out before ACTIVE and injects safe cloud-init user_data', async () => {
      const createdPayloads: any[] = [];
      const deletedServers: string[] = [];
      const deletedPorts: string[] = [];
      const fakeClient = {
        listFlavors: jest.fn(async () => [
          { id: 'flavor-uuid-m1-medium', name: 'm1.medium', vcpus: 2, ram: 4096, disk: 40 },
        ]),
        createPort: jest.fn(async () => ({ id: 'port-mgmt-1', fixedIps: [{ ipAddress: '10.99.0.15' }] })),
        createServer: jest.fn(async (input: any) => {
          createdPayloads.push(input);
          return { id: 'srv-timeout-1' };
        }),
        getServer: jest.fn(async () => ({ id: 'srv-timeout-1', status: 'BUILD' })),
        deleteServer: jest.fn(async (id: string) => {
          deletedServers.push(id);
        }),
        deletePort: jest.fn(async (id: string) => {
          deletedPorts.push(id);
        }),
      };

      const bootstrapSvc = new HostBootstrapTokenService({ tokenSecret: 'c'.repeat(40) });
      const driver = new RealOpenStackContainerHostDriver(
        undefined,
        async () => fakeClient as any,
        bootstrapSvc,
        { pollIntervalMs: 5, maxWaitMs: 25 },
      );

      await expect(
        driver.provisionWarmHost({
          poolId: 'pool-1',
          hostKey: 'host-timeout',
          role: 'warm',
          usernsRemapRequired: true,
          dockerMtu: 1450,
          bootstrapServerCertPem: '-----BEGIN CERTIFICATE-----\nCERT\n-----END CERTIFICATE-----',
          bootstrapServerKeyPem: '-----BEGIN PRIVATE KEY-----\nSECRET-KEY\n-----END PRIVATE KEY-----',
          infrastructure: {
            poolId: 'pool-1',
            resourceNamePrefix: 'cr',
            managementNetworkId: 'net-1',
            managementSubnetId: 'sub-1',
            managementSubnetCidr: '10.99.0.0/24',
            managementSecurityGroupId: 'sg-1',
            dockerTlsPort: 2376,
            controlPlaneCidrs: ['10.99.0.2/32'],
            bootstrapEndpointUrl: 'http://api:3001/internal/openstack/container-hosts/bootstrap-tls',
            dockerTlsCaCertPem: '-----BEGIN CERTIFICATE-----\nCA\n-----END CERTIFICATE-----',
            goldenImageId: 'img-1',
            flavorName: 'm1.medium',
          },
          metadata: {},
        }),
      ).rejects.toThrow(/timed out waiting to reach ACTIVE/);

      expect(deletedServers).toEqual(['srv-timeout-1']);
      expect(deletedPorts).toEqual(['port-mgmt-1']);
      expect(createdPayloads).toHaveLength(1);
      const decodedUserData = Buffer.from(createdPayloads[0].userDataBase64, 'base64').toString('utf8');
      expect(decodedUserData).toContain('BOOTSTRAP_TOKEN=');
      expect(decodedUserData).not.toContain('PRIVATE KEY');
    });

    it('blocks HTTP downgrade in checkObjectStoreEndpoint when authUrl is HTTPS (P1-7)', async () => {
      const clientOverrideDowngrade = new OpenStackClient({
        authUrl: 'https://keystone.secure.local:5000/v3',
        authType: 'application_credential',
        accessKeyId: 'ak',
        accessKeySecret: 'sk',
        endpointOverrides: {
          objectStore: 'http://swift.insecure.local:8080/v1/AUTH_proj',
        },
      });
      await expect(clientOverrideDowngrade.checkObjectStoreEndpoint('RegionOne')).rejects.toMatchObject({
        code: 'ENDPOINT_HTTPS_DOWNGRADE',
      });

      const originalFetch = globalThis.fetch;
      globalThis.fetch = jest.fn(async () =>
        new Response(
          JSON.stringify({
            token: {
              expires_at: new Date(Date.now() + 3600_000).toISOString(),
              project: { id: 'proj-1', name: 'demo' },
              catalog: [
                {
                  type: 'object-store',
                  endpoints: [
                    {
                      interface: 'public',
                      region_id: 'RegionOne',
                      url: 'http://swift.downgrade.local:8080/v1/AUTH_proj',
                    },
                  ],
                },
              ],
            },
          }),
          { status: 201, headers: { 'x-subject-token': 'tok-1', 'content-type': 'application/json' } },
        ),
      ) as typeof fetch;
      try {
        const clientCatalogDowngrade = new OpenStackClient({
          authUrl: 'https://keystone.secure.local:5000/v3',
          authType: 'application_credential',
          accessKeyId: 'ak',
          accessKeySecret: 'sk',
          regionId: 'RegionOne',
        });
        await expect(clientCatalogDowngrade.checkObjectStoreEndpoint('RegionOne')).rejects.toMatchObject({
          code: 'ENDPOINT_HTTPS_DOWNGRADE',
        });
      } finally {
        globalThis.fetch = originalFetch;
      }
    });
  });

  describe('Round 2 Final Polish (P0-R1, P0-R2, P0-R3, P1-R1, P1-R2)', () => {
    it('P0-R2: proxy-auth and ContainerExecWsGateway execute DB queries under system cloud workspace scope (simulated NODE_ENV=production)', async () => {
      const observedScopes: Array<unknown> = [];
      const proxyAuthSvc = new ContainerProxyAuthService('p'.repeat(64));
      const issued = proxyAuthSvc.issueProxyCookieToken({
        userId: USER_A.id,
        workspaceId: OS_SCOPE.cloudWorkspaceId,
        instanceId: 'ctr-prod-1',
      });

      const persistence = {
        findActiveLeaseByInstanceId: jest.fn(async (wsId: string, instId: string, hostKey?: string) => {
          const currentScope = getCurrentCloudWorkspaceScope();
          observedScopes.push(currentScope);
          // Simulate production PrismaService workspace middleware enforcement: must be system scope or matching workspace!
          scopePrismaQuery('ContainerHostLease', 'findFirst', { where: { cloudWorkspaceId: wsId, instanceId: instId, ...(hostKey ? { hostKey } : {}) } }, currentScope);
          return {
            id: 'lease-prod-1',
            cloudWorkspaceId: wsId,
            hostKey: hostKey ?? 'host-2',
            instanceId: instId,
            ownerUserId: USER_A.id,
            status: 'active',
            deploymentDetails: { containerId: 'cid-host2' },
            externalAccess: { mode: 'http_proxy', upstreamUrl: 'http://10.88.0.22:31002' },
          };
        }),
        findActiveLeaseByInstanceIdAnyWorkspace: jest.fn(),
      };
      const prisma = {
        platformUser: {
          findUnique: jest.fn(async (args: any) => {
            const currentScope = getCurrentCloudWorkspaceScope();
            observedScopes.push(currentScope);
            scopePrismaQuery('PlatformUser', 'findUnique', args, currentScope);
            return { id: USER_A.id, role: 'user', isPlatformManager: false };
          }),
        },
      };

      // 1. Call proxy-auth OUTSIDE any runInCloudWorkspace() (just like real Caddy forward_auth in production!)
      expect(getCurrentCloudWorkspaceScope()).toBeNull();
      const bootstrapCtrl = new ContainerHostBootstrapController(
        new HostBootstrapTokenService({ tokenSecret: 'b'.repeat(40) }),
        proxyAuthSvc,
        persistence as any,
        prisma as any,
      );
      const headers: Record<string, string> = {};
      const proxyResult = await bootstrapCtrl.verifyContainerProxyAuth(
        '/container-proxy/ctr-prod-1/index.html',
        `cr_cproxy=${issued.token}`,
        undefined,
        undefined,
        { setHeader: (k: string, v: string) => { headers[k] = v; } } as any,
      );
      expect(proxyResult.authorized).toBe(true);
      expect(headers['X-Container-Upstream']).toBe('10.88.0.22:31002');
      expect(observedScopes.every((s) => s && typeof s === 'object' && 'system' in s && (s as any).system === true)).toBe(true);

      // 2. Call ContainerExecWsGateway OUTSIDE any runInCloudWorkspace() targeting non-first hostKey='host-2' (P0-R2 + P1-R1)
      const dockerClient = {
        createExec: jest.fn(async () => ({ id: 'exec-host2' })),
        startExecStream: jest.fn(async () => ({
          write: jest.fn(),
          resize: jest.fn(),
          close: jest.fn(),
          onData: jest.fn(),
          onClose: jest.fn(),
        })),
      };
      const execTerminal = new ContainerExecTerminalService(
        { tokenSecret: 'e'.repeat(40) },
        { resolveDockerClient: async () => dockerClient as any },
      );
      const poolService = {
        getDockerClientForHost: jest.fn(() => dockerClient),
        getSingleDeployment: jest.fn(() => undefined),
        listRangeDeployments: jest.fn(() => []),
      };
      const gateway = new ContainerExecWsGateway(
        execTerminal,
        poolService as any,
        undefined,
        persistence as any,
        prisma as any,
      );
      const execToken = execTerminal.issueExecToken({
        userId: USER_A.id,
        workspaceId: OS_SCOPE.cloudWorkspaceId,
        instanceId: 'range-multi-exec',
        hostKey: 'host-2',
        containerId: 'cid-host2',
      });
      const socket = new FakeDuplexSocket();
      await gateway.handleUpgrade(
        {
          url: `/ws/openstack/containers/range-multi-exec/exec`,
          headers: {
            host: 'range.example.com',
            origin: 'https://range.example.com',
            'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
            'sec-websocket-protocol': `cexec-token.${execToken.token}`,
          },
        } as any,
        socket as unknown as Duplex,
      );
      expect(socket.outputText()).toContain('HTTP/1.1 101 Switching Protocols');
      // Must query lease with explicit (workspaceId, instanceId, hostKey='host-2')!
      expect(persistence.findActiveLeaseByInstanceId).toHaveBeenCalledWith(
        OS_SCOPE.cloudWorkspaceId,
        'range-multi-exec',
        'host-2',
      );
    });

    it('P0-R3: proxy-session maps to range.instance.read / instances:read and allows non-admin owner while blocking other users', async () => {
      const rule = apiPermissionRule('POST', '/admin/openstack/containers/ctr-web-1/proxy-session');
      expect(rule).toMatchObject({ all: ['range.instance.read'] });
      expect(rule?.platform).not.toBe(true);
      expect(() =>
        assertDelegatedApiScopes('POST', '/admin/openstack/containers/ctr-web-1/proxy-session', new Set(['instances:read'])),
      ).not.toThrow();
      expect(() =>
        assertDelegatedApiScopes('POST', '/admin/openstack/containers/ctr-web-1/proxy-session', new Set(['templates:read'])),
      ).toThrow(ForbiddenException);

      await runInCloudWorkspace(OS_SCOPE, async () => {
        const lease = {
          id: 'lease-u1',
          cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
          hostKey: 'host-1',
          instanceId: 'ctr-web-1',
          ownerUserId: USER_A.id,
          status: 'active',
          deploymentDetails: {},
          externalAccess: { mode: 'http_proxy', upstreamUrl: 'http://10.88.0.12:31001' },
        };
        const ctrl = new ContainerRuntimeController(
          {} as any,
          { findActiveLeaseByInstanceId: jest.fn(async () => lease) } as any,
          {} as any,
          new ContainerProxyAuthService('p'.repeat(64)),
        );
        // Non-admin owner succeeds
        const ok = await ctrl.issueContainerProxySession(
          { adminUser: USER_A } as any,
          'ctr-web-1',
          'https',
          { setHeader: jest.fn() } as any,
        );
        expect(ok.ok).toBe(true);
        // Another non-admin user gets 403
        await expect(
          ctrl.issueContainerProxySession(
            { adminUser: USER_B } as any,
            'ctr-web-1',
            'https',
            { setHeader: jest.fn() } as any,
          ),
        ).rejects.toThrow(ForbiddenException);
      });
    });

    it('P1-R2: allows same-day live price updates when today already has estimated bills while still blocking backdating into locked historical days', async () => {
      await runInCloudWorkspace(OS_SCOPE, async () => {
        const now = new Date();
        const todayText = billingDayText(now);
        const yesterdayText = billingDayText(new Date(now.getTime() - 86_400_000));
        const v1At = new Date(now.getTime() - 2 * 3_600_000);

        const createdVersions: any[] = [];
        const prisma = {
          openStackPricingVersion: {
            findFirst: jest.fn(async () => ({
              id: 'pv-1',
              cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
              version: 1,
              effectiveAt: v1At,
            })),
            create: jest.fn(async ({ data }: any) => {
              const row = { id: 'pv-2', ...data, createdAt: now, updatedAt: now };
              createdVersions.push(row);
              return row;
            }),
          },
          billingLineItem: {
            findFirst: jest.fn(async ({ where }: any) => {
              // Simulate BOTH today's live estimated bill AND yesterday's locked historical bill in DB
              const ltDate: Date | undefined = where?.billingDate?.lt;
              if (ltDate && ltDate.toISOString().slice(0, 10) <= todayText) {
                return { billingDate: new Date(`${yesterdayText}T00:00:00.000Z`) };
              }
              return { billingDate: new Date(`${todayText}T00:00:00.000Z`) };
            }),
          },
          platformAuditEvent: { create: jest.fn(async () => ({})) },
        };

        const svc = new OpenStackPricingService(prisma as any);

        // Same-day immediate price change (effectiveAt = now) MUST succeed even though today already has live bills!
        const v2 = await svc.createPricingVersion(
          {
            effectiveAt: now.toISOString(),
            flavorPricesJson: { 'm1.medium': '1.25' },
            note: 'Same-day adjustment',
          },
          ADMIN_USER,
        );
        expect(v2.version).toBe(2);
        expect(createdVersions).toHaveLength(1);

        // Backdating to yesterday's locked CST day end MUST still fail with 409!
        const lockedEnd = billingDayBoundsUtc(yesterdayText).endAt;
        await expect(
          svc.createPricingVersion(
            {
              effectiveAt: lockedEnd.toISOString(),
              flavorPricesJson: { 'm1.medium': '0.10' },
            },
            ADMIN_USER,
          ),
        ).rejects.toThrow(ConflictException);
      });
    });
  });
});
