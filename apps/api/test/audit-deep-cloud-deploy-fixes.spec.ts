import { deflateRawSync } from 'node:zlib';
import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';

import { configureApp } from '../src/bootstrap/configure-app';
import { resolveAllowedCorsOrigins, resolveNestCorsOrigin } from '../src/config/platform-public-url';
import { parseTabular, zipStored } from '../src/identity/spreadsheet';
import { TeachingClassService } from '../src/teaching/teaching-class.service';
import { OpenStackClient, OpenStackRequestError } from '../src/admin/openstack-client';
import { OpenStackSwiftClient } from '../src/admin/openstack-swift-client';
import { ProvisioningWorkerService } from '../src/provisioning/provisioning-worker.service';
import { desiredResources } from '../src/provisioning/range-update-plan-safety';
import { ResourceAlertsService } from '../src/admin/resource-alerts.service';
import { RangeInstancesService } from '../src/admin/range-instances.service';
import { WorkspaceMigrationService } from '../src/migration/workspace-migration.service';
import { UpdatePlatformImageDto } from '../src/admin/dto/platform-image.dto';
import { resolveOpenStackHardwareProperties } from '../src/admin/openstack-image-helpers';
import { ImageCatalogService } from '../src/admin/image-catalog.service';
import {
  buildWindowsDnsConfigurationScript,
  buildWindowsDnsVerificationScript,
} from '../src/provisioning/renderers/guest-dns-scripts';
import { buildOpenStackUserData } from '../src/provisioning/openstack-user-data';
import { ContainerRegistryClient } from '../src/container-runtime/container-registry-client';
import { runInCloudWorkspace } from '../src/auth/cloud-workspace-scope';

function buildRawZipEntry(name: string, payload: Buffer, method: 0 | 8, declaredUncompressedSize?: number): Buffer {
  const fileName = Buffer.from(name, 'utf8');
  const compressed = method === 8 ? deflateRawSync(payload) : payload;
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(method, 8);
  local.writeUInt32LE(compressed.length, 18);
  local.writeUInt32LE(declaredUncompressedSize ?? payload.length, 22);
  local.writeUInt16LE(fileName.length, 26);
  local.writeUInt16LE(0, 28);
  return Buffer.concat([local, fileName, compressed]);
}

function makeOpenStackAuthResponse(services: Array<{ type: string; url: string }>) {
  return new Response(
    JSON.stringify({
      token: {
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        project: { id: 'proj-1', name: 'demo' },
        catalog: services.map((svc) => ({
          type: svc.type,
          name: svc.type,
          endpoints: [{ region_id: 'RegionOne', interface: 'public', url: svc.url }],
        })),
      },
    }),
    {
      status: 201,
      headers: {
        'Content-Type': 'application/json',
        'X-Subject-Token': 'test-token-1234',
      },
    },
  );
}

describe('Deep-Audit Security, Cloud Pagination, Patrol, Migration & Escaping Fixes (Track 4)', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  // =========================================================================
  // Bug 7: Express case-sensitive routing, scoped trust proxy, strict CORS
  // =========================================================================
  describe('Bug 7: Express routing/proxy hardening & strict CORS derivation', () => {
    it('enables case sensitive routing and scoped trust proxy in configureApp()', () => {
      const settings = new Map<string, unknown>();
      const corsConfigs: unknown[] = [];
      const mockApp = {
        getHttpServer: () => undefined,
        set: (key: string, value: unknown) => {
          settings.set(key, value);
          return mockApp;
        },
        useBodyParser: jest.fn(),
        useGlobalPipes: jest.fn(),
        enableCors: (cfg: unknown) => {
          corsConfigs.push(cfg);
        },
      };

      configureApp(mockApp as never);

      expect(settings.get('case sensitive routing')).toBe(true);
      expect(settings.get('trust proxy')).toEqual(['loopback', 'linklocal', 'uniquelocal']);
      expect(corsConfigs).toHaveLength(1);
      expect((corsConfigs[0] as { credentials?: boolean }).credentials).toBe(true);
    });

    it('derives strict CORS origins from PLATFORM_PUBLIC_URL / WEB_PUBLIC_URL / WEB_ORIGIN instead of wildcard true', () => {
      expect(
        resolveNestCorsOrigin({
          NODE_ENV: 'production',
          PLATFORM_PUBLIC_URL: 'https://range.school.edu.cn:8443',
        }),
      ).toEqual(['https://range.school.edu.cn:8443']);

      expect(
        resolveAllowedCorsOrigins({
          WEB_PUBLIC_URL: 'https://web.school.edu.cn',
          WEB_ORIGIN: 'https://alt.school.edu.cn',
        }),
      ).toEqual(['https://web.school.edu.cn', 'https://alt.school.edu.cn']);

      expect(resolveNestCorsOrigin({ NODE_ENV: 'production' })).toBe(false);
      expect(resolveNestCorsOrigin({ NODE_ENV: 'development' })).toEqual([
        'http://localhost:3000',
        'http://127.0.0.1:3000',
      ]);
      expect(
        resolveNestCorsOrigin({
          NODE_ENV: 'production',
          CORS_ORIGINS: '*',
          PLATFORM_PUBLIC_URL: 'https://range.school.edu.cn',
        }),
      ).toEqual(['https://range.school.edu.cn']);
    });
  });

  // =========================================================================
  // Bug 8: ZIP-bomb OOM DoS in apps/api/src/identity/spreadsheet.ts
  // =========================================================================
  describe('Bug 8: Identity spreadsheet ZIP-bomb hardening', () => {
    it('rejects deflated ZIP-bombs exceeding 8 MiB per entry without OOM', () => {
      // 9 MiB of zeros compresses down to ~9 KiB via deflate-raw.
      const nineMiB = Buffer.alloc(9 * 1024 * 1024, 0x41);
      const bomb = buildRawZipEntry('xl/worksheets/sheet1.xml', nineMiB, 8, 128);
      expect(() => parseTabular('bomb.xlsx', bomb)).toThrow(BadRequestException);
    });

    it('rejects archives with more than 128 ZIP entries', () => {
      const entries: Buffer[] = [];
      for (let i = 0; i < 129; i += 1) {
        entries.push(buildRawZipEntry(`entry-${i}.xml`, Buffer.from('x'), 0));
      }
      expect(() => parseTabular('many.xlsx', Buffer.concat(entries))).toThrow(BadRequestException);
    });

    it('rejects truncated/corrupt compressed sizes', () => {
      const bad = Buffer.alloc(35);
      bad.writeUInt32LE(0x04034b50, 0);
      bad.writeUInt16LE(0, 8);
      bad.writeUInt32LE(99999, 18); // exceeds buffer length
      bad.writeUInt16LE(4, 26);
      bad.write('a.xml', 30);
      expect(() => parseTabular('corrupt.xlsx', bad)).toThrow(BadRequestException);
    });

    it('skips non-allowlisted bomb entries without inflating them while reading valid sheet1.xml', () => {
      const decoyBomb = buildRawZipEntry('xl/media/huge-decoy.bin', Buffer.alloc(10 * 1024 * 1024, 0x42), 8);
      const sheetXml =
        '<worksheet><sheetData>' +
        '<row><c><t>username</t></c><c><t>displayName</t></c><c><t>studentNo</t></c><c><t>className</t></c></row>' +
        '<row><c><t>alice</t></c><c><t>Alice</t></c><c><t>202601</t></c><c><t>Class A</t></c></row>' +
        '</sheetData></worksheet>';
      const validSheet = buildRawZipEntry('xl/worksheets/sheet1.xml', Buffer.from(sheetXml, 'utf8'), 8);
      const parsed = parseTabular('mixed.xlsx', Buffer.concat([decoyBomb, validSheet]));
      expect(parsed.error).toBeUndefined();
      expect(parsed.rows).toHaveLength(1);
      expect(parsed.rows[0].username).toBe('alice');
    });

    it('keeps valid stored zipStored() workbooks working', () => {
      const sheetXml =
        '<worksheet><sheetData>' +
        '<row><c><t>username</t></c><c><t>displayName</t></c><c><t>studentNo</t></c><c><t>className</t></c></row>' +
        '<row><c><t>bob</t></c><c><t>Bob</t></c><c><t>202602</t></c><c><t>Class B</t></c></row>' +
        '</sheetData></worksheet>';
      const bytes = zipStored({ 'xl/worksheets/sheet1.xml': sheetXml });
      const parsed = parseTabular('valid.xlsx', bytes);
      expect(parsed.error).toBeUndefined();
      expect(parsed.rows[0].username).toBe('bob');
    });
  });

  // =========================================================================
  // Bug 9: Teacher explicit deny override bypass in authorizedClassScope
  // =========================================================================
  describe('Bug 9: TeachingClassService.authorizedClassScope respects deny overrides', () => {
    it('blocks class-scoped teacher when platform/workspace deny override blocks the permission', async () => {
      const allows = jest.fn((permission: string, classId?: string) => {
        // Simulates class-1 allowed, class-2 explicitly denied by platform-level deny override.
        if (permission === 'teaching.paper.read' && classId === 'class-1') return true;
        return false;
      });

      const fakeAccess = {
        teachingScope: jest.fn().mockResolvedValue({
          allows,
          member: true,
          platformAdmin: false,
          workspaceWide: false,
          grants: [
            { scopeType: 'class', scopeId: 'class-1', permissions: ['teaching.paper.read'], effect: 'allow' },
            { scopeType: 'class', scopeId: 'class-1', permissions: ['teaching.paper.read'], effect: 'allow' },
            { scopeType: 'class', scopeId: 'class-2', permissions: ['teaching.paper.read'], effect: 'allow' },
          ],
          userStatus: 'active',
          userWorkspaceId: 'ws-1',
        }),
      };

      const service = new TeachingClassService({} as never, fakeAccess as never);
      jest.spyOn(service as never, 'workspace' as never).mockResolvedValue({ id: 'ws-1' } as never);

      const res = await service.authorizedClassScope(
        { id: 'teacher-1', role: 'user' } as never,
        'ws-1',
        ['teaching.paper.read'],
        false,
        {} as never,
      );

      // Must include ONLY deduplicated class-1 (NOT denied class-2)
      expect(res.where.AND).toEqual([{ id: { in: ['class-1'] } }]);
      expect(allows).toHaveBeenCalledWith('teaching.paper.read', 'class-1');
      expect(allows).toHaveBeenCalledWith('teaching.paper.read', 'class-2');
    });

    it('throws ForbiddenException when all class-scoped allow grants are negated by deny overrides', async () => {
      const fakeAccess = {
        teachingScope: jest.fn().mockResolvedValue({
          allows: jest.fn().mockReturnValue(false),
          member: true,
          platformAdmin: false,
          workspaceWide: false,
          grants: [
            { scopeType: 'class', scopeId: 'class-1', permissions: ['teaching.paper.read'], effect: 'allow' },
          ],
          userStatus: 'active',
          userWorkspaceId: 'ws-1',
        }),
      };

      const service = new TeachingClassService({} as never, fakeAccess as never);
      jest.spyOn(service as never, 'workspace' as never).mockResolvedValue({ id: 'ws-1' } as never);

      await expect(
        service.authorizedClassScope(
          { id: 'teacher-1', role: 'user' } as never,
          'ws-1',
          ['teaching.paper.read'],
          false,
          {} as never,
        ),
      ).rejects.toThrow(ForbiddenException);
    });
  });

  // =========================================================================
  // Bug 10: Neutron, Cinder & Swift pagination + Cinder residual error handling
  // =========================================================================
  describe('Bug 10: OpenStack Neutron/Cinder/Swift pagination & Cinder residual error propagation', () => {
    it('follows *_links pagination across multiple pages for all 6 Neutron & 2 Cinder list methods', async () => {
      const client = new OpenStackClient({
        authType: 'application_credential',
        authUrl: 'https://keystone.example.test:5000/v3',
        accessKeyId: 'cred-id-pagination-test',
        accessKeySecret: 'cred-secret-pagination-test',
        regionId: 'RegionOne',
      });

      const netBase = 'https://neutron.example.test:9696';
      const volBase = 'https://cinder.example.test:8776/v3/proj-1';

      const fetchMock = jest.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith('/auth/tokens')) {
          return makeOpenStackAuthResponse([
            { type: 'network', url: netBase },
            { type: 'volumev3', url: volBase },
          ]);
        }

        const pagedFixture = (
          path: string,
          itemsKey: string,
          linksKey: string,
          p1: Record<string, unknown>,
          p2: Record<string, unknown>,
        ): Response | null => {
          if (url === path) {
            return new Response(
              JSON.stringify({
                [itemsKey]: [p1],
                [linksKey]: [{ rel: 'next', href: `${path}?marker=${String(p1.id)}` }],
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            );
          }
          if (url === `${path}?marker=${String(p1.id)}`) {
            return new Response(
              JSON.stringify({ [itemsKey]: [p2], [linksKey]: [] }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            );
          }
          return null;
        };

        const responses = [
          pagedFixture(`${netBase}/v2.0/networks`, 'networks', 'networks_links', { id: 'net-1', name: 'n1' }, { id: 'net-2', name: 'n2' }),
          pagedFixture(`${netBase}/v2.0/subnets`, 'subnets', 'subnets_links', { id: 'sub-1', network_id: 'net-1', cidr: '10.0.1.0/24' }, { id: 'sub-2', network_id: 'net-2', cidr: '10.0.2.0/24' }),
          pagedFixture(`${netBase}/v2.0/ports`, 'ports', 'ports_links', { id: 'port-1', network_id: 'net-1' }, { id: 'port-2', network_id: 'net-2' }),
          pagedFixture(`${netBase}/v2.0/routers`, 'routers', 'routers_links', { id: 'rtr-1', name: 'r1' }, { id: 'rtr-2', name: 'r2' }),
          pagedFixture(`${netBase}/v2.0/floatingips`, 'floatingips', 'floatingips_links', { id: 'fip-1', floating_ip_address: '10.1.1.1' }, { id: 'fip-2', floating_ip_address: '10.1.1.2' }),
          pagedFixture(`${netBase}/v2.0/security-groups`, 'security_groups', 'security_groups_links', { id: 'sg-1', name: 's1' }, { id: 'sg-2', name: 's2' }),
          pagedFixture(`${volBase}/volumes/detail`, 'volumes', 'volumes_links', { id: 'vol-1', name: 'v1', size: 20, status: 'available' }, { id: 'vol-2', name: 'v2', size: 40, status: 'available' }),
          pagedFixture(`${volBase}/snapshots/detail`, 'snapshots', 'snapshots_links', { id: 'snap-1', volume_id: 'vol-1', size: 20, status: 'available' }, { id: 'snap-2', volume_id: 'vol-2', size: 40, status: 'available' }),
        ];

        for (const r of responses) {
          if (r) return r;
        }
        throw new Error(`Unexpected OpenStack URL: ${url}`);
      });

      expect((await client.listNetworks()).map((x) => x.id)).toEqual(['net-1', 'net-2']);
      expect((await client.listSubnets()).map((x) => x.id)).toEqual(['sub-1', 'sub-2']);
      expect((await client.listPorts()).map((x) => x.id)).toEqual(['port-1', 'port-2']);
      expect((await client.listRouters()).map((x) => x.id)).toEqual(['rtr-1', 'rtr-2']);
      expect((await client.listFloatingIps()).map((x) => x.id)).toEqual(['fip-1', 'fip-2']);
      expect((await client.listSecurityGroups()).map((x) => x.id)).toEqual(['sg-1', 'sg-2']);
      expect((await client.listVolumes()).map((x) => x.id)).toEqual(['vol-1', 'vol-2']);
      expect((await client.listSnapshots()).map((x) => x.id)).toEqual(['snap-1', 'snap-2']);
      expect(fetchMock).toHaveBeenCalled();
    });

    it('paginates OpenStackSwiftClient.listObjects() using marker and stops cleanly', async () => {
      const swiftClient = new OpenStackSwiftClient({
        authType: 'application_credential',
        authUrl: 'https://keystone.swift.test:5000/v3',
        accessKeyId: 'swift-cred-id-page',
        accessKeySecret: 'swift-cred-secret-page',
        regionId: 'RegionOne',
      });
      const swiftBase = 'https://swift.example.test:8080/v1/AUTH_proj1';

      jest.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
        if (url.pathname.endsWith('/auth/tokens')) {
          return makeOpenStackAuthResponse([{ type: 'object-store', url: swiftBase }]);
        }
        if (url.pathname === '/v1/AUTH_proj1/my-bucket') {
          const marker = url.searchParams.get('marker');
          if (!marker) {
            return new Response(
              JSON.stringify([
                { name: 'obj-1', bytes: 10 },
                { name: 'obj-2', bytes: 20 },
              ]),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            );
          }
          if (marker === 'obj-2') {
            return new Response(
              JSON.stringify([{ name: 'obj-3', bytes: 30 }]),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            );
          }
          return new Response(JSON.stringify([]), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        throw new Error(`Unexpected Swift URL: ${url.toString()}`);
      });

      const objs = await swiftClient.listObjects('my-bucket', { limit: 2 });
      expect(objs.map((o) => o.name)).toEqual(['obj-1', 'obj-2', 'obj-3']);
    });

    it('only swallows ENDPOINT_NOT_FOUND from listVolumes during OpenStack residual check and rethrows transient 5xx', async () => {
      const worker = Object.create(ProvisioningWorkerService.prototype) as {
        findOpenStackResidualResources: (
          summary: unknown,
          account: unknown,
          rangeInstanceId?: string,
        ) => Promise<string[]>;
      };

      const baseClient = {
        getServer: jest.fn().mockResolvedValue(null),
        getVolume: jest.fn().mockResolvedValue(null),
        listServers: jest.fn().mockResolvedValue([]),
        listFloatingIps: jest.fn().mockResolvedValue([]),
        listRouters: jest.fn().mockResolvedValue([]),
        listSubnets: jest.fn().mockResolvedValue([]),
        listSecurityGroups: jest.fn().mockResolvedValue([]),
        listNetworks: jest.fn().mockResolvedValue([]),
        listPorts: jest.fn().mockResolvedValue([]),
      };

      const schedulerMod = await import('../src/provisioning/openstack-flavor-scheduler');

      // 1. Transient Cinder 503 MUST propagate (never falsely declare destroyed)
      jest.spyOn(schedulerMod, 'createOpenStackClientForProvisioning').mockReturnValue({
        ...baseClient,
        listVolumes: jest.fn().mockRejectedValue(
          new OpenStackRequestError({
            status: 503,
            code: 'SERVICE_UNAVAILABLE',
            message: 'Cinder unavailable',
            service: 'volumev3',
            operation: 'listVolumes',
            retryable: true,
          }),
        ),
      } as never);

      await expect(
        worker.findOpenStackResidualResources(
          { region: 'RegionOne' },
          { defaultRegion: 'RegionOne', provider: 'openstack', providerConfig: { authUrl: 'https://k/v3' } },
          'range-inst-1',
        ),
      ).rejects.toThrow(/Cinder unavailable/);

      // 2. Missing Cinder endpoint (ENDPOINT_NOT_FOUND) is safely tolerated
      jest.spyOn(schedulerMod, 'createOpenStackClientForProvisioning').mockReturnValue({
        ...baseClient,
        listVolumes: jest.fn().mockRejectedValue(
          new OpenStackRequestError({
            status: 404,
            code: 'ENDPOINT_NOT_FOUND',
            message: 'No volumev3 endpoint',
            service: 'volumev3',
            operation: 'listVolumes',
            retryable: false,
          }),
        ),
      } as never);

      const residual = await worker.findOpenStackResidualResources(
        { region: 'RegionOne' },
        { defaultRegion: 'RegionOne', provider: 'openstack', providerConfig: { authUrl: 'https://k/v3' } },
        'range-inst-1',
      );
      expect(residual).toEqual([]);
    });
  });

  // =========================================================================
  // Bug 11: OpenStack hybrid range runtime update plan safety
  // =========================================================================
  describe('Bug 11: desiredResources(vars, "openstack") covers container_host_ports and bind_reserved_port_key', () => {
    it('includes all 4 container_host_ports resource families and reserved-port direct EIP association', () => {
      const resources = desiredResources(
        {
          network_zones: [{ key: 'dmz' }],
          hosts: [],
          network_interfaces: [],
          snat_entries: [],
          dnat_entries: [],
          security_group_rules: [],
          reserved_ports: [{ key: 'rp-web', zone_key: 'dmz' }],
          container_host_ports: [
            {
              key: 'chp-dmz-0',
              zone_key: 'dmz',
              security_group_rules: [
                { key: 'allow-http', direction: 'ingress' },
              ],
            },
            {
              key: 'chp-dmz-1',
              zone_key: 'dmz',
              security_group_rules: [
                { key: 'allow-out', direction: 'egress' },
              ],
            },
          ],
          eips: [{ key: 'eip-c', mode: '', bind_reserved_port_key: 'rp-web' }],
        },
        'openstack',
      );

      expect(resources.has('module.range.openstack_networking_secgroup_v2.container_host_ports["chp-dmz-0"]')).toBe(true);
      expect(resources.has('module.range.openstack_networking_port_v2.container_host_ports["chp-dmz-0"]')).toBe(true);
      expect(resources.has('module.range.openstack_networking_secgroup_rule_v2.container_host_ports["chp-dmz-0:000:allow-http"]')).toBe(true);
      expect(resources.has('module.range.openstack_networking_secgroup_rule_v2.container_host_default_egress["chp-dmz-0"]')).toBe(true);

      // chp-dmz-1 has explicit egress rule -> should NOT have default_egress
      expect(resources.has('module.range.openstack_networking_secgroup_rule_v2.container_host_ports["chp-dmz-1:000:allow-out"]')).toBe(true);
      expect(resources.has('module.range.openstack_networking_secgroup_rule_v2.container_host_default_egress["chp-dmz-1"]')).toBe(false);

      // EIP bound via bind_reserved_port_key -> must include direct association
      expect(resources.has('module.range.openstack_networking_floatingip_associate_v2.direct["eip-c"]')).toBe(true);

      // Pure-VM vars without container_host_ports must still succeed cleanly
      const vmOnly = desiredResources(
        {
          network_zones: [{ key: 'dmz' }],
          hosts: [{ key: 'vm1', zone_key: 'dmz' }],
          network_interfaces: [],
          snat_entries: [],
          eips: [],
          dnat_entries: [],
          security_group_rules: [],
        },
        'openstack',
      );
      expect(vmOnly.has('module.range.openstack_compute_instance_v2.hosts["vm1"]')).toBe(true);
    });
  });

  // =========================================================================
  // Bug 12: OpenStack 'unverified' orphan alerts visible in list() & auto-resolved
  // =========================================================================
  describe('Bug 12: OpenStack unverified orphan alerts listed and auto-resolved cleanly', () => {
    it('returns OpenStack unverified and auto-resolved orphan alerts in list() using top-level rangeName, evidence.rangeName, or workspace instance fallback', async () => {
      const store = {
        list: jest.fn().mockResolvedValue([
          {
            id: 'alert-unv-top',
            cloudWorkspaceId: 'ws-os',
            provider: 'openstack',
            accountUid: 'os:proj-1',
            regionId: 'RegionOne',
            rangeInstanceId: 'inst-gone',
            rangeName: 'Orphan Lab Top',
            type: 'ecs',
            resourceId: 'srv-orphan-1',
            status: 'unverified',
            reason: 'unverified orphan',
            evidenceSummary: { recordedInventory: false, sourceJobIds: [], accountVerified: true },
            evidence: { recordedInventory: false, rangeName: 'Orphan Lab Top' },
            remainingResources: [{ type: 'ecs', id: 'srv-orphan-1' }],
            firstSeenAt: new Date(),
            lastSeenAt: new Date(),
            updatedAt: new Date(),
            errorSummary: null,
            jobId: null,
          },
          {
            id: 'alert-unv-evidence',
            cloudWorkspaceId: 'ws-os',
            provider: 'openstack',
            accountUid: 'os:proj-1',
            regionId: 'RegionOne',
            rangeInstanceId: 'inst-gone-2',
            rangeName: null,
            type: 'disk',
            resourceId: 'vol-orphan-2',
            status: 'resolved',
            reason: 'unverified orphan resolved',
            evidenceSummary: { recordedInventory: false, sourceJobIds: [], accountVerified: true },
            evidence: { recordedInventory: false, rangeName: 'Orphan Lab Evidence' },
            remainingResources: [{ type: 'disk', id: 'vol-orphan-2' }],
            firstSeenAt: new Date(),
            lastSeenAt: new Date(),
            updatedAt: new Date(),
            errorSummary: null,
            jobId: null,
          },
          {
            id: 'alert-unv-lookup',
            cloudWorkspaceId: 'ws-os',
            provider: 'openstack',
            accountUid: 'os:proj-1',
            regionId: 'RegionOne',
            rangeInstanceId: 'inst-lookup',
            rangeName: null,
            type: 'eip',
            resourceId: 'fip-orphan-3',
            status: 'unverified',
            reason: 'unverified orphan',
            evidenceSummary: { recordedInventory: false, sourceJobIds: [], accountVerified: true },
            evidence: { recordedInventory: false },
            remainingResources: [{ type: 'eip', id: 'fip-orphan-3' }],
            firstSeenAt: new Date(),
            lastSeenAt: new Date(),
            updatedAt: new Date(),
            errorSummary: null,
            jobId: null,
          },
        ]),
      };

      const repo = {
        listRangeInstances: jest.fn().mockResolvedValue([
          { id: 'inst-lookup', name: 'Lookup Lab B', cloudWorkspaceId: 'ws-os', cloudProvider: 'openstack', status: 'destroyed', updatedAt: new Date() },
        ]),
        listProvisionJobs: jest.fn().mockResolvedValue([]),
        listBillingLedgerResources: jest.fn().mockResolvedValue([]),
        listSingleInstanceNetworkProfiles: jest.fn().mockResolvedValue([]),
      };

      const service = new ResourceAlertsService(repo as never, {} as never, store as never, {} as never);
      const list = await runInCloudWorkspace(
        { cloudWorkspaceId: 'ws-os', provider: 'openstack', accountUid: 'os:proj-1', isReadOnly: false },
        () => service.list({ id: 'admin', role: 'admin', isPlatformManager: true } as never),
      );

      expect(list.map((a) => ({ id: a.id, status: a.status, rangeName: a.rangeName }))).toEqual([
        { id: 'alert-unv-top', status: 'unverified', rangeName: 'Orphan Lab Top' },
        { id: 'alert-unv-evidence', status: 'resolved', rangeName: 'Orphan Lab Evidence' },
        { id: 'alert-unv-lookup', status: 'unverified', rangeName: 'Lookup Lab B' },
      ]);
    });

    it('auto-resolves OpenStack unverified orphan alerts in observeRegion() when resource disappears without billing reconciliation', async () => {
      const store = {
        list: jest.fn().mockResolvedValue([
          {
            id: 'alert-unv-gone',
            cloudWorkspaceId: 'ws-os',
            provider: 'openstack',
            accountUid: 'os:proj-1',
            regionId: 'RegionOne',
            rangeInstanceId: 'inst-1',
            type: 'ecs',
            resourceId: 'srv-gone',
            status: 'unverified',
            evidenceSummary: { recordedInventory: false },
            remainingResources: [{ type: 'ecs', id: 'srv-gone' }],
          },
        ]),
        resolve: jest.fn().mockResolvedValue(undefined),
        observe: jest.fn(),
        failed: jest.fn(),
      };

      const service = new ResourceAlertsService({} as never, {} as never, store as never, {} as never);
      const reconcileSpy = jest.spyOn(service as never, 'reconcileResourceBilling' as never);

      await (service as unknown as {
        observeRegion: (...args: unknown[]) => Promise<number>;
      }).observeRegion(
        { provider: 'openstack', accountUid: 'os:proj-1', defaultRegion: 'RegionOne' },
        { instances: [], jobs: [], ledgers: [], profiles: [], inventories: [] },
        [], // srv-gone is no longer observed!
        new Date('2026-01-01T00:00:00Z'),
        async () => undefined,
        'lease-tok',
      );

      expect(store.resolve).toHaveBeenCalledWith('alert-unv-gone', expect.any(Date), 'lease-tok');
      expect(reconcileSpy).not.toHaveBeenCalled();
    });
  });

  // =========================================================================
  // Bug 13: Zone-less OpenStack workspaces in saveAsNewTemplate & migration
  // =========================================================================
  describe('Bug 13: Zone-less OpenStack workspace support', () => {
    it('allows zone-less OpenStack workspace in RangeInstancesService.saveAsNewTemplate() while rejecting drifted zones', async () => {
      const instance = {
        id: 'inst-os-1',
        cloudWorkspaceId: 'ws-os',
        cloudProvider: 'openstack',
        instanceMode: 'range',
        status: 'running',
        ownerUserId: 'admin-1',
        draftRevision: 2,
        draftTopologyGraph: { nodes: [] },
        draftTopologySpec: { hosts: [] },
        draftScenarioTemplateSpec: {},
        draftCompiledProvisionSpec: {},
        resourceSummary: {
          executionContext: {
            provider: 'openstack',
            cloudAccountContextId: 'ctx-os',
            cloudAccountUid: 'os:proj-1',
            regionId: 'RegionOne',
            zoneId: '',
          },
        },
      };

      const adminRepository = {
        getIdempotentOperation: jest.fn().mockResolvedValue(null),
        getRangeInstanceById: jest.fn().mockResolvedValue(instance),
        createRangeTemplateFromInstance: jest.fn().mockResolvedValue({ id: 'tpl-new' }),
      };
      const systemConfigService = {
        getExecutionAccountContext: jest.fn().mockResolvedValue({
          provider: 'openstack',
          cloudAccountContextId: 'ctx-os',
          accountUidResolved: true,
          accountUid: 'os:proj-1',
          defaultRegion: 'RegionOne',
          defaultZoneId: '',
        }),
      };
      const rangeTemplatesService = {
        preparePrivateTemplateFromInstance: jest.fn().mockResolvedValue({ name: 'Saved Copy' }),
      };

      const service = new RangeInstancesService(
        adminRepository as never,
        rangeTemplatesService as never,
        systemConfigService as never,
        {} as never,
        {} as never,
      );
      jest.spyOn(service as never, 'resolveDraftCompilationMetadata' as never).mockResolvedValue({
        cloudProvider: 'openstack',
        defaultRegion: 'RegionOne',
        defaultZoneId: '',
      } as never);
      jest.spyOn(service as never, 'validateDraftPayloadWithImageOs' as never).mockResolvedValue({
        topologyGraph: { nodes: [] },
      } as never);

      const created = await runInCloudWorkspace(
        {
          cloudWorkspaceId: 'ws-os',
          provider: 'openstack',
          accountUid: 'os:proj-1',
          cloudAccountContextId: 'ctx-os',
          isReadOnly: false,
        },
        () =>
          service.saveAsNewTemplate(
            'inst-os-1',
            { name: 'Saved Copy', expectedDraftRevision: 2 } as never,
            { id: 'admin-1', role: 'admin', isPlatformManager: true } as never,
            'idem-key-1',
          ),
      );
      expect(created).toEqual({ id: 'tpl-new' });

      // Drifted zone ('nova' vs '') must still fail with 409
      systemConfigService.getExecutionAccountContext.mockResolvedValueOnce({
        provider: 'openstack',
        cloudAccountContextId: 'ctx-os',
        accountUidResolved: true,
        accountUid: 'os:proj-1',
        defaultRegion: 'RegionOne',
        defaultZoneId: 'nova',
      });
      await expect(
        runInCloudWorkspace(
          {
            cloudWorkspaceId: 'ws-os',
            provider: 'openstack',
            accountUid: 'os:proj-1',
            cloudAccountContextId: 'ctx-os',
            isReadOnly: false,
          },
          () =>
            service.saveAsNewTemplate(
              'inst-os-1',
              { name: 'Saved Copy', expectedDraftRevision: 2 } as never,
              { id: 'admin-1', role: 'admin', isPlatformManager: true } as never,
              'idem-key-2',
            ),
        ),
      ).rejects.toThrow(ConflictException);
    });

    it('allows zone-less OpenStack target workspace in WorkspaceMigrationService.validateWorkspaces()', async () => {
      const workspacesById: Record<string, unknown> = {
        'ws-src': { id: 'ws-src', provider: 'alicloud', accountUid: 'ali-1', status: 'active' },
        'ws-dst': {
          id: 'ws-dst',
          provider: 'openstack',
          accountUid: 'os:proj-1',
          status: 'active',
          activeCloudAccountContextId: 'ctx-os',
        },
      };
      const prisma = {
        cloudWorkspace: {
          findUnique: jest.fn(async ({ where }: { where: { id: string } }) => workspacesById[where.id] ?? null),
        },
        cloudAccountContext: {
          findMany: jest.fn().mockResolvedValue([
            {
              id: 'ctx-os',
              cloudWorkspaceId: 'ws-dst',
              provider: 'openstack',
              status: 'ready',
              isActive: true,
              regionId: 'RegionOne',
              zoneId: '',
              accountUid: 'os:proj-1',
            },
          ]),
        },
      };

      const service = new WorkspaceMigrationService(prisma as never);
      const validated = await (service as unknown as {
        validateWorkspaces: (opts: Record<string, unknown>) => Promise<{ target: { regionId: string; zoneId: string } }>;
      }).validateWorkspaces({
        sourceWorkspaceId: 'ws-src',
        targetWorkspaceId: 'ws-dst',
      });

      expect(validated.target.regionId).toBe('RegionOne');
      expect(validated.target.zoneId).toBe('');
    });
  });

  // =========================================================================
  // Bug 14: Clearing OpenStack Glance hardware properties back to default
  // =========================================================================
  describe('Bug 14: Clearing OpenStack Glance hardware properties via null or empty string', () => {
    it('accepts null and empty string (normalized to null) in UpdatePlatformImageDto while rejecting invalid values', async () => {
      const dtoNull = plainToInstance(UpdatePlatformImageDto, {
        hwDiskBus: null,
        hwVifModel: '',
        hwMachineType: '  ',
        hwVideoModel: 'vga',
        hwQemuGuestAgent: null,
      });
      expect(await validate(dtoNull)).toHaveLength(0);
      expect(dtoNull.hwDiskBus).toBeNull();
      expect(dtoNull.hwVifModel).toBeNull();
      expect(dtoNull.hwMachineType).toBeNull();
      expect(dtoNull.hwVideoModel).toBe('vga');
      expect(dtoNull.hwQemuGuestAgent).toBeNull();

      const dtoInvalid = plainToInstance(UpdatePlatformImageDto, { hwDiskBus: 'nvme-invalid' });
      expect((await validate(dtoInvalid)).length).toBeGreaterThan(0);
    });

    it('emits null keys in resolveOpenStackHardwareProperties() and Glance JSON Patch remove ops in updatePlatformAsset()', async () => {
      const resolved = resolveOpenStackHardwareProperties({
        hwDiskBus: null,
        hwVifModel: '',
        hwMachineType: 'q35',
        hwVideoModel: undefined,
        hwQemuGuestAgent: null,
      });
      expect(resolved).toEqual({
        hw_disk_bus: null,
        hw_vif_model: null,
        hw_machine_type: 'q35',
        hw_qemu_guest_agent: null,
      });
      expect('hw_video_model' in resolved).toBe(false);

      const updateImageProperties = jest.fn().mockResolvedValue({
        id: 'img-1',
        name: 'ubuntu',
        status: 'active',
        properties: { hw_machine_type: 'q35' },
      });

      const helpersMod = await import('../src/admin/openstack-image-helpers');
      jest.spyOn(helpersMod, 'createOpenStackImageClient').mockReturnValue({
        updateImageProperties,
      } as never);

      const service = new ImageCatalogService({} as never, {} as never, {} as never);
      jest.spyOn(service as never, 'getScopedPlatformAssetOrThrow' as never).mockResolvedValue({
        id: 'asset-1',
        provider: 'openstack',
        imageId: 'img-1',
        regionId: 'RegionOne',
        displayName: 'Ubuntu',
        visibility: 'private',
        enabled: true,
        ownerUserId: 'admin',
      } as never);
      jest.spyOn(service as never, 'assertPlatformAssetNotImporting' as never).mockResolvedValue(undefined as never);
      jest.spyOn(service as never, 'selectedContext' as never).mockResolvedValue({
        provider: 'openstack',
        accessKeyId: 'k',
        accessKeySecret: 's',
        providerConfig: { authUrl: 'https://k/v3' },
      } as never);
      jest.spyOn(service as never, 'withCreatorUsername' as never).mockResolvedValue({
        id: 'asset-1',
      } as never);

      await service.updatePlatformAsset(
        'asset-1',
        { hwDiskBus: null, hwVifModel: null, hwMachineType: 'q35' },
        { id: 'admin', role: 'admin', isPlatformManager: true } as never,
      );

      expect(updateImageProperties).toHaveBeenCalledWith(
        'img-1',
        { hw_disk_bus: null, hw_vif_model: null, hw_machine_type: 'q35' },
        'RegionOne',
      );
    });
  });

  // =========================================================================
  // Bug 15: PowerShell Unicode curly quote escape & strict NIC ID validation
  // =========================================================================
  describe('Bug 15: Windows Host DNS script PowerShell escaping & NIC ID validation', () => {
    it('rejects NIC IDs containing quotes, Unicode curly quotes, semicolons, or whitespace', () => {
      const badNicIds = [
        "nic'1;whoami",
        'nic\u2018;whoami',
        'nic\u2019;whoami',
        'nic\u201a;whoami',
        'nic\u201b;whoami',
        'nic with space',
        '-leading-dash',
      ];
      for (const badId of badNicIds) {
        expect(() =>
          buildWindowsDnsConfigurationScript({
            dns: { servers: ['10.0.1.10'], nicIds: [badId] },
            interfaces: [{ nicId: badId, privateIp: '10.0.1.20' }],
          }),
        ).toThrow();
      }
    });

    it('accepts safe ASCII NIC IDs and generates valid scripts', () => {
      const script = buildWindowsDnsVerificationScript({
        dns: { servers: ['10.0.1.10'], nicIds: ['nic_01:eth0.1'], domain: 'corp.local' },
        interfaces: [{ nicId: 'nic_01:eth0.1', privateIp: '10.0.1.20' }],
        verificationNonce: 'nonce-1234',
      });
      expect(script).toContain("nicId='nic_01:eth0.1'");
    });
  });

  // =========================================================================
  // Bug 16: MIME header injection via unsanitized script.key in cloud-init
  // =========================================================================
  describe('Bug 16: OpenStack Linux cloud-init multipart MIME filename sanitization', () => {
    it('sanitizes quotes, CRLF, and spaces out of script.key in Content-Disposition headers', () => {
      const userData = buildOpenStackUserData({
        username: 'root',
        password: 'StrongPassword!2026',
        isWindows: false,
        bootstrapScripts: [
          {
            key: 'evil"\r\nX-Injected: pwned\nfilename="hacked',
            type: 'shell',
            content: '#!/bin/sh\necho ok\n',
          },
        ],
      });

      const dispositionLines = userData
        .split('\n')
        .filter((line) => line.startsWith('Content-Disposition:'));
      expect(dispositionLines.length).toBeGreaterThanOrEqual(2);
      for (const line of dispositionLines) {
        expect(line).toMatch(/^Content-Disposition: attachment; filename="[A-Za-z0-9._-]+"$/);
      }
      expect(userData).not.toContain('X-Injected: pwned');
    });
  });

  // =========================================================================
  // Bug 17: OCI Distribution Link header pagination & cross-origin rejection
  // =========================================================================
  describe('Bug 17: ContainerRegistryClient.listOciV2Images() Link pagination & SSRF guard', () => {
    it('follows same-origin Link rel="next" headers for both _catalog and tags/list', async () => {
      const fetchImpl = jest.fn(async (input: string | URL | Request) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
        const pathWithQuery = `${url.pathname}${url.search}`;
        if (pathWithQuery === '/v2/_catalog?n=500') {
          return new Response(JSON.stringify({ repositories: ['team/app1'] }), {
            status: 200,
            headers: {
              'Content-Type': 'application/json',
              Link: '</v2/_catalog?last=team%2Fapp1&n=500>; rel="next"',
            },
          });
        }
        if (pathWithQuery === '/v2/_catalog?last=team%2Fapp1&n=500') {
          return new Response(JSON.stringify({ repositories: ['team/app2'] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (pathWithQuery === '/v2/team/app1/tags/list') {
          return new Response(JSON.stringify({ tags: ['v1'] }), {
            status: 200,
            headers: {
              'Content-Type': 'application/json',
              Link: '<https://registry.school.edu.cn/v2/team/app1/tags/list?last=v1>; rel="next"',
            },
          });
        }
        if (pathWithQuery === '/v2/team/app1/tags/list?last=v1') {
          return new Response(JSON.stringify({ tags: ['v2'] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (pathWithQuery === '/v2/team/app2/tags/list') {
          return new Response(JSON.stringify({ tags: ['latest'] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url.pathname.includes('/manifests/')) {
          return new Response(null, {
            status: 200,
            headers: { 'docker-content-digest': 'sha256:abc123', 'content-length': '1024' },
          });
        }
        throw new Error(`Unexpected OCI v2 request: ${pathWithQuery}`);
      });

      const client = new ContainerRegistryClient(
        {
          source: 'workspace',
          type: 'oci_registry',
          url: 'https://registry.school.edu.cn',
          pullHost: 'registry.school.edu.cn',
          insecureSkipVerify: false,
        },
        { fetchImpl: fetchImpl as never },
      );

      const result = await client.listCatalogImages();
      expect(result.repositoriesScanned).toBe(2);
      expect(result.images.map((img) => `${img.repository}:${img.tag}`)).toEqual([
        'team/app1:v1',
        'team/app1:v2',
        'team/app2:latest',
      ]);
    });

    it('rejects cross-origin Link rel="next" headers to prevent SSRF', async () => {
      const fetchImpl = jest.fn(async () =>
        new Response(JSON.stringify({ repositories: ['team/app1'] }), {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            Link: '<http://169.254.169.254/v2/_catalog>; rel="next"',
          },
        }),
      );

      const client = new ContainerRegistryClient(
        {
          source: 'workspace',
          type: 'oci_registry',
          url: 'https://registry.school.edu.cn',
          pullHost: 'registry.school.edu.cn',
          insecureSkipVerify: false,
        },
        { fetchImpl: fetchImpl as never },
      );

      await expect(client.listCatalogImages()).rejects.toThrow(BadRequestException);
    });
  });
});
