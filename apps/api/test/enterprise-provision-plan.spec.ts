import { buildEnterpriseProvisionPlan } from '../src/provisioning/enterprise-provision-plan';

const MOD = 'infra/opentofu/modules/alicloud-enterprise-range';
const planOf = (input: Omit<Parameters<typeof buildEnterpriseProvisionPlan>[0], 'templateModulePath' | 'allocatedCidr'> & { allocatedCidr?: string | null }) =>
  buildEnterpriseProvisionPlan({ templateModulePath: MOD, allocatedCidr: null, ...input });

const threeZoneTopology = (prefix: string) => ({
  vpcCidr: `${prefix}.0.0/16`,
  networkZones: [
    { key: 'dmz', name: 'DMZ', purpose: 'public-entry', cidr: `${prefix}.10.0/24`, isPublicEntry: true },
    { key: 'office', name: 'Office', purpose: 'user-workstations', cidr: `${prefix}.20.0/24` },
    { key: 'server', name: 'Server', purpose: 'application-servers', cidr: `${prefix}.30.0/24` },
  ],
  hosts: [
    { key: 'dmz-entry', name: 'DMZ Entry', zoneKey: 'dmz', role: 'entry', privateIp: `${prefix}.10.10`, exposePublic: true },
    { key: 'office-client', name: 'Office Client', zoneKey: 'office', role: 'workstation', privateIp: `${prefix}.20.10` },
    { key: 'server-app', name: 'Server App', zoneKey: 'server', role: 'app', privateIp: `${prefix}.30.10` },
  ],
  publicEntry: { hostKey: 'dmz-entry', protocols: [{ protocol: 'ssh', port: 22 }] },
});

const compiledThreeZoneResources = (prefix: string) => [
  { id: 'switch-dmz', type: 'switch' as const, provider: 'alibaba_cloud' as const, config: { label: 'DMZ 子网', zoneKey: 'dmz', cidr: `${prefix}.10.0/24`, purpose: 'public-entry' } },
  { id: 'switch-office', type: 'switch' as const, provider: 'alibaba_cloud' as const, config: { label: '办公网子网', zoneKey: 'office', cidr: `${prefix}.20.0/24`, purpose: 'user-workstations' } },
  { id: 'switch-server', type: 'switch' as const, provider: 'alibaba_cloud' as const, config: { label: '服务器区子网', zoneKey: 'server', cidr: `${prefix}.30.0/24`, purpose: 'application-servers' } },
  { id: 'host-dmz-entry', type: 'host' as const, provider: 'alibaba_cloud' as const, config: { label: 'DMZ 入口', zoneKey: 'dmz', role: 'entry', privateIp: `${prefix}.10.10`, exposePublic: true } },
  { id: 'host-office-client', type: 'host' as const, provider: 'alibaba_cloud' as const, config: { label: '办公网主机', zoneKey: 'office', role: 'workstation', privateIp: `${prefix}.20.10` } },
  { id: 'host-server-app', type: 'host' as const, provider: 'alibaba_cloud' as const, config: { label: '服务器主机', zoneKey: 'server', role: 'app', privateIp: `${prefix}.30.10` } },
];

describe('buildEnterpriseProvisionPlan', () => {
  it('backfills allow-all SG rules for legacy templates without rule intent and preserves explicitly empty configured rule sets', () => {
    const legacy = planOf({
      rangeInstanceId: 'range-instance-legacy-defaults',
      topologySpec: {
        vpcCidr: '10.99.0.0/16',
        networkZones: [{ key: 'core', name: 'Core', purpose: 'business-zone', cidr: '10.99.1.0/24' }],
        hosts: [
          { key: 'ecs-entry', name: 'Entry ECS', zoneKey: 'core', role: 'entry', privateIp: '10.99.1.10', exposePublic: true },
          { key: 'ecs-app', name: 'App ECS', zoneKey: 'core', role: 'app', privateIp: '10.99.1.11' },
        ],
        publicEntry: { hostKey: 'ecs-entry', protocols: [{ protocol: 'ssh', port: 22 }] },
      },
      compiledProvisionSpec: { securityGroupRules: [] },
    });
    expect(legacy.securityGroupRules).toEqual([
      { key: 'ecs-entry-default-all', name: 'ecs-entry default all ingress', targetHostKey: 'ecs-entry', direction: 'ingress', policy: 'accept', protocol: 'all', portRange: '-1/-1', sourceCidr: '0.0.0.0/0', priority: 1 },
      { key: 'ecs-app-default-all', name: 'ecs-app default all ingress', targetHostKey: 'ecs-app', direction: 'ingress', policy: 'accept', protocol: 'all', portRange: '-1/-1', sourceCidr: '0.0.0.0/0', priority: 1 },
    ]);

    const empty = planOf({
      rangeInstanceId: 'range-instance-custom-empty',
      topologySpec: {
        vpcCidr: '10.98.0.0/16',
        networkZones: [{ key: 'core', name: 'Core', purpose: 'business-zone', cidr: '10.98.1.0/24' }],
        hosts: [{ key: 'ecs-custom', name: 'Custom ECS', zoneKey: 'core', role: 'entry', privateIp: '10.98.1.10', exposePublic: true }],
        publicEntry: { hostKey: 'ecs-custom', protocols: [{ protocol: 'ssh', port: 22 }] },
      },
      compiledProvisionSpec: { securityGroupRulesConfigured: true, securityGroupRules: [] },
    });
    expect(empty.securityGroupRules).toEqual([]);
  });

  it('builds stable plan from topologySpec, attaches fixed secondary CIDRs, and rejects mismatched allocatedCidr', () => {
    const plan = planOf({ rangeInstanceId: 'range-instance-1', topologySpec: threeZoneTopology('10.88') });
    expect(plan).toMatchObject({
      resourceNamePrefix: 'range-range-ins', modulePath: MOD, entryHostKey: 'dmz-entry',
      topologySummary: { vpcCidr: '10.88.0.0/16', publicEntryHostKey: 'dmz-entry', networkZoneKeys: ['dmz', 'office', 'server'], hostKeys: ['dmz-entry', 'office-client', 'server-app'] },
      network: { vpcCidr: '10.88.0.0/16', secondaryVpcCidrs: ['172.16.0.0/16', '192.168.0.0/16'], dmzCidr: '10.88.10.0/24', officeCidr: '10.88.20.0/24', serverCidr: '10.88.30.0/24' },
      hosts: { publicEntry: { key: 'dmz-entry', privateIp: '10.88.10.10' }, officePrimary: { key: 'office-client', privateIp: '10.88.20.10' }, serverPrimary: { key: 'server-app', privateIp: '10.88.30.10' } },
    });
    expect(plan.networkZones.map((z) => [z.key, z.isPublicEntry])).toEqual([['dmz', true], ['office', false], ['server', false]]);
    expect(plan.hostDefinitions.map((h) => [h.key, h.exposePublic])).toEqual([['dmz-entry', true], ['office-client', false], ['server-app', false]]);

    const disjoint = planOf({
      rangeInstanceId: 'range-instance-disjoint-switches',
      topologySpec: {
        vpcCidr: '10.0.0.0/16',
        networkZones: [
          { key: 'dmz', name: 'DMZ', purpose: 'public-entry', cidr: '192.168.50.0/24', isPublicEntry: true },
          { key: 'app', name: 'App', purpose: 'application', cidr: '172.16.10.0/24' },
          { key: 'data', name: 'Data', purpose: 'data', cidr: '10.0.20.0/24' },
        ],
        hosts: [
          { key: 'entry', name: 'Entry', zoneKey: 'dmz', role: 'entry', privateIp: '192.168.50.10', exposePublic: true },
          { key: 'app-1', name: 'App', zoneKey: 'app', role: 'app', privateIp: '172.16.10.10' },
          { key: 'data-1', name: 'Data', zoneKey: 'data', role: 'data', privateIp: '10.0.20.10' },
        ],
        publicEntry: { hostKey: 'entry', protocols: [{ protocol: 'ssh', port: 22 }] },
      },
    });
    expect(disjoint.network.secondaryVpcCidrs).toEqual(['172.16.0.0/16', '192.168.0.0/16']);

    expect(() => planOf({ rangeInstanceId: 'range-instance-1', allocatedCidr: '10.99.0.0/16', topologySpec: threeZoneTopology('10.88') }))
      .toThrow('Allocated CIDR 10.99.0.0/16 does not match template topology VPC CIDR 10.88.0.0/16');
  });

  it('builds plans from compiledProvisionSpec (3-zone, generic single-zone, explicit private exposure & exact DNAT NIC)', () => {
    const cps = planOf({
      rangeInstanceId: 'range-instance-cps',
      compiledProvisionSpec: {
        schemaVersion: '1.0.0',
        identity: { templateSlug: 'enterprise-template', templateVersion: 'v1', cloudProvider: 'alibaba_cloud', iacType: 'opentofu' },
        topology: { vpcCidr: '10.91.0.0/16', entryHostKey: 'dmz-entry' },
        networkZones: [
          { key: 'dmz', name: 'DMZ', cidr: '10.91.10.0/24', purpose: 'public-entry', isPublicEntry: true, routeRole: 'entry' },
          { key: 'office', name: 'Office', cidr: '10.91.20.0/24', purpose: 'user-workstations', isPublicEntry: false, routeRole: 'internal' },
          { key: 'server', name: 'Server', cidr: '10.91.30.0/24', purpose: 'application-servers', isPublicEntry: false, routeRole: 'internal' },
        ],
        hosts: [
          { key: 'dmz-entry', name: 'DMZ Entry', role: 'entry', zoneKey: 'dmz', primaryPrivateIp: '10.91.10.10', exposePublic: true, networkInterfaces: [{ deviceIndex: 0, zoneKey: 'dmz', privateIp: '10.91.10.10' }] },
          { key: 'office-client', name: 'Office Client', role: 'workstation', zoneKey: 'office', primaryPrivateIp: '10.91.20.10', exposePublic: false, networkInterfaces: [{ deviceIndex: 0, zoneKey: 'office', privateIp: '10.91.20.10' }] },
          { key: 'server-app', name: 'Server App', role: 'app', zoneKey: 'server', primaryPrivateIp: '10.91.30.10', exposePublic: false, networkInterfaces: [{ deviceIndex: 0, zoneKey: 'server', privateIp: '10.91.30.10' }] },
        ],
        natGateways: [{ key: 'nat-office', name: 'Office NAT', zoneKey: 'office' }],
        eips: [{ key: 'eip-entry', name: 'Entry EIP', bindTargetType: 'host', bindTargetKey: 'dmz-entry', bandwidthMbps: 30 }],
        snatEntries: [{ key: 'snat-office', zoneKey: 'office', natGatewayKey: 'nat-office', eipKey: 'eip-entry' }],
        dnatEntries: [{ key: 'dnat-server-http', hostKey: 'server-app', natGatewayKey: 'nat-office', eipKey: 'eip-entry', protocol: 'tcp', externalPort: 8080, internalPort: 80 }],
        securityGroupRules: [],
        aclRules: [{ key: 'acl-dmz-http', zoneKey: 'dmz', direction: 'inbound', policy: 'allow', protocol: 'tcp', portRange: '80/80', sourceCidr: '0.0.0.0/0', priority: 10 }],
        bootstrapScripts: [],
        runtimeSelections: { imagePolicies: {}, instanceTypePolicies: {} },
      },
    });
    expect(cps.topologySummary).toEqual({ vpcCidr: '10.91.0.0/16', publicEntryHostKey: 'dmz-entry', networkZoneKeys: ['dmz', 'office', 'server'], hostKeys: ['dmz-entry', 'office-client', 'server-app'] });
    expect(cps.snatEntries).toEqual([{ key: 'snat-office', name: 'snat-office', natGatewayKey: 'nat-office', sourceZoneKey: 'office', eipKey: 'eip-entry' }]);
    expect(cps.dnatEntries).toEqual([{ key: 'dnat-server-http', name: 'dnat-server-http', natGatewayKey: 'nat-office', eipKey: 'eip-entry', backendHostKey: 'server-app', externalPort: 8080, internalPort: 80, protocol: 'tcp' }]);
    expect(cps.aclDefinitions).toEqual([{ key: 'acl-dmz-http', name: 'acl-dmz-http', zoneKey: 'dmz', direction: 'inbound', policy: 'accept', protocol: 'tcp', portRange: '80/80', sourceCidr: '0.0.0.0/0', priority: 10 }]);

    // Generic single-zone multi-ecs topology
    const generic = planOf({
      rangeInstanceId: 'range-instance-generic',
      topologySpec: {
        vpcCidr: '10.70.0.0/16',
        networkZones: [{ key: 'zone-1', name: 'Zone-1', purpose: 'business-zone', cidr: '10.70.0.0/16', isPublicEntry: true }],
        hosts: [
          { key: 'ecs-1', name: 'ECS 1', zoneKey: 'zone-1', role: 'host', privateIp: '10.70.0.1', exposePublic: true },
          { key: 'ecs-2', name: 'ECS 2', zoneKey: 'zone-1', role: 'host', privateIp: '10.70.0.2' },
          { key: 'ecs-3', name: 'ECS 3', zoneKey: 'zone-1', role: 'host', privateIp: '10.70.0.3' },
        ],
        publicEntry: { hostKey: 'ecs-1', protocols: [{ protocol: 'ssh', port: 22 }] },
      },
      compiledProvisionSpec: {
        schemaVersion: '1.0.0', topology: { vpcCidr: '10.70.0.0/16', entryHostKey: 'ecs-1' },
        networkZones: [{ key: 'zone-1', name: '交换机', cidr: '10.70.0.0/16', purpose: 'business-zone', isPublicEntry: true, routeRole: 'entry' }],
        hosts: [
          { key: 'ecs-1', name: 'test-ubuntu', role: 'host', zoneKey: 'zone-1', primaryPrivateIp: '10.70.0.1', exposePublic: true, networkInterfaces: [{ deviceIndex: 0, zoneKey: 'zone-1', privateIp: '10.70.0.1' }] },
          { key: 'ecs-2', name: 'test-ubuntu', role: 'host', zoneKey: 'zone-1', primaryPrivateIp: '10.70.0.2', exposePublic: false, networkInterfaces: [{ deviceIndex: 0, zoneKey: 'zone-1', privateIp: '10.70.0.2' }] },
        ],
        natGateways: [{ key: 'nat-switch-1', name: '交换机 NAT', zoneKey: 'zone-1' }],
        eips: [{ key: 'eip-switch-1', name: '交换机 EIP', bindTargetType: 'nat_gateway', bindTargetKey: 'nat-switch-1', bandwidthMbps: 30 }],
        snatEntries: [{ key: 'snat-zone-1', zoneKey: 'zone-1', natGatewayKey: 'nat-switch-1', eipKey: 'eip-switch-1' }],
        dnatEntries: [], securityGroupRules: [], aclRules: [], bootstrapScripts: [], runtimeSelections: { imagePolicies: {}, instanceTypePolicies: {} },
      },
    });
    expect(generic.topologySummary).toEqual({ vpcCidr: '10.70.0.0/16', publicEntryHostKey: 'ecs-1', networkZoneKeys: ['zone-1'], hostKeys: ['ecs-1', 'ecs-2', 'ecs-3'] });
    expect(generic.network).toEqual({ vpcCidr: '10.70.0.0/16', secondaryVpcCidrs: ['172.16.0.0/16', '192.168.0.0/16'], dmzCidr: '10.70.0.0/16', officeCidr: '10.70.0.0/16', serverCidr: '10.70.0.0/16' });
    expect(generic.hosts).toMatchObject({ publicEntry: { key: 'ecs-1', privateIp: '10.70.0.1' }, officePrimary: { key: 'ecs-2', privateIp: '10.70.0.2' }, serverPrimary: { key: 'ecs-3', privateIp: '10.70.0.3' } });
    expect(generic.natGateways).toEqual([{ key: 'nat-switch-1', name: '交换机 NAT', zoneKey: 'zone-1', snatEnabled: true }]);
    expect(generic.snatEntries).toEqual([{ key: 'snat-zone-1', name: 'snat-zone-1', natGatewayKey: 'nat-switch-1', sourceZoneKey: 'zone-1', eipKey: 'eip-switch-1' }]);

    // Explicit private exposure & exact DNAT NIC target
    const priv = {
      topology: { vpcCidr: '10.0.0.0/16', entryHostKey: 'host' },
      networkZones: [{ key: 'private', name: 'Private', cidr: '10.0.1.0/24', purpose: 'private', isPublicEntry: false }],
      hosts: [{ key: 'host', name: 'Host', zoneKey: 'private', role: 'host', primaryPrivateIp: '10.0.1.10', exposePublic: false, networkInterfaces: [{ deviceIndex: 0, zoneKey: 'private', privateIp: '10.0.1.10' }] }],
      natGateways: [], eips: [], snatEntries: [], dnatEntries: [], securityGroupRules: [], securityGroupRulesConfigured: true, aclRules: [], bootstrapScripts: [], runtimeSelections: { imagePolicies: {}, instanceTypePolicies: {} },
    };
    const p1 = planOf({ rangeInstanceId: 'fixture', compiledProvisionSpec: priv });
    expect(p1.hostDefinitions[0].exposePublic).toBe(false);
    expect(p1.networkZones[0].isPublicEntry).toBe(false);
    const p2 = planOf({ rangeInstanceId: 'fixture', compiledProvisionSpec: { ...priv, dnatEntries: [{ key: 'http', hostKey: 'host', natGatewayKey: 'nat', eipKey: 'eip', protocol: 'tcp', externalPort: 80, internalPort: 80, backendPrivateIp: '10.0.1.10', backendZoneKey: 'private' }] } });
    expect(p2.dnatEntries[0]).toMatchObject({ backendPrivateIp: '10.0.1.10', backendZoneKey: 'private' });
  });

  it('reconstructs enterprise plan and extracts NAT/EIP/SG/ACL/SNAT/DNAT from compiledSpec resources when topologySpec is missing', () => {
    const basic = planOf({
      rangeInstanceId: 'range-instance-2',
      compiledSpec: {
        schemaVersion: '1.0.0',
        topology: { vpcCidr: '10.77.0.0/16', publicEntryHostKey: 'host-dmz-entry', networkZoneKeys: ['dmz', 'office', 'server'], hostKeys: ['host-dmz-entry', 'host-office-client', 'host-server-app'] },
        resources: compiledThreeZoneResources('10.77'),
      },
    });
    expect(basic.network).toEqual({ vpcCidr: '10.77.0.0/16', secondaryVpcCidrs: ['172.16.0.0/16', '192.168.0.0/16'], dmzCidr: '10.77.10.0/24', officeCidr: '10.77.20.0/24', serverCidr: '10.77.30.0/24' });
    expect(basic.hosts.publicEntry).toMatchObject({ key: 'host-dmz-entry', privateIp: '10.77.10.10' });

    const full = planOf({
      rangeInstanceId: 'range-instance-2',
      compiledSpec: {
        schemaVersion: '1.0.0',
        topology: { vpcCidr: '10.66.0.0/16', publicEntryHostKey: 'host-dmz-entry', networkZoneKeys: ['dmz', 'office', 'server'], hostKeys: ['host-dmz-entry', 'host-office-client', 'host-server-app'] },
        resources: [
          ...compiledThreeZoneResources('10.66'),
          { id: 'nat-office', type: 'nat_gateway', provider: 'alibaba_cloud', config: { label: '办公网 NAT', zoneKey: 'office', snatEnabled: true } },
          { id: 'eip-entry', type: 'eip', provider: 'alibaba_cloud', config: { label: '入口 EIP', bindTargetType: 'host', bindTargetKey: 'host-dmz-entry', bandwidthMbps: 30 } },
          { id: 'eip-office-nat', type: 'eip', provider: 'alibaba_cloud', config: { label: '办公 NAT EIP', bindTargetType: 'nat_gateway', bindTargetKey: 'nat-office', bandwidthMbps: 50 } },
          { id: 'sg-entry-ssh', type: 'security_group_rule', provider: 'alibaba_cloud', config: { label: '入口 SSH 放行', targetHostKey: 'host-dmz-entry', direction: 'ingress', policy: 'accept', protocol: 'tcp', portRange: '22/22', sourceCidr: '0.0.0.0/0', priority: 1 } },
          { id: 'acl-office-inbound', type: 'acl', provider: 'alibaba_cloud', config: { label: '办公区 ACL', zoneKey: 'office', direction: 'inbound', policy: 'accept', protocol: 'tcp', portRange: '3389/3389', sourceCidr: '10.0.0.0/8', priority: 10 } },
          { id: 'snat-office', type: 'snat_entry', provider: 'alibaba_cloud', config: { label: '办公网 SNAT', natGatewayKey: 'nat-office', sourceZoneKey: 'office', eipKey: 'eip-office-nat' } },
          { id: 'dnat-entry-web', type: 'dnat_entry', provider: 'alibaba_cloud', config: { label: 'Web DNAT', natGatewayKey: 'nat-office', eipKey: 'eip-office-nat', backendHostKey: 'host-server-app', externalPort: 8080, internalPort: 80, protocol: 'tcp' } },
        ],
      },
    });
    expect(full.natGateways).toEqual([{ key: 'nat-office', name: '办公网 NAT', zoneKey: 'office', snatEnabled: true }]);
    expect(full.eipDefinitions).toEqual([
      { key: 'eip-entry', name: '入口 EIP', bindTargetType: 'host', bindTargetKey: 'host-dmz-entry', bandwidthMbps: 30 },
      { key: 'eip-office-nat', name: '办公 NAT EIP', bindTargetType: 'nat_gateway', bindTargetKey: 'nat-office', bandwidthMbps: 50 },
    ]);
    expect(full.securityGroupRules).toEqual([{ key: 'sg-entry-ssh', name: '入口 SSH 放行', targetHostKey: 'host-dmz-entry', direction: 'ingress', policy: 'accept', protocol: 'tcp', portRange: '22/22', sourceCidr: '0.0.0.0/0', priority: 1 }]);
    expect(full.aclDefinitions).toEqual([{ key: 'acl-office-inbound', name: '办公区 ACL', zoneKey: 'office', direction: 'inbound', policy: 'accept', protocol: 'tcp', portRange: '3389/3389', sourceCidr: '10.0.0.0/8', priority: 10 }]);
    expect(full.snatEntries).toEqual([{ key: 'snat-office', name: '办公网 SNAT', natGatewayKey: 'nat-office', sourceZoneKey: 'office', eipKey: 'eip-office-nat' }]);
    expect(full.dnatEntries).toEqual([{ key: 'dnat-entry-web', name: 'Web DNAT', natGatewayKey: 'nat-office', eipKey: 'eip-office-nat', backendHostKey: 'host-server-app', externalPort: 8080, internalPort: 80, protocol: 'tcp' }]);
  });
});
