import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import type { EnterpriseProvisionPlan } from '../src/provisioning/enterprise-provision-plan';
import { OpenStackOpenTofuRenderer } from '../src/provisioning/renderers/openstack-opentofu-renderer';
import { normalizeAndSplitOpenStackSecurityGroupRules, renderOpenStackRangeVariables } from '../src/provisioning/renderers/openstack-range-renderer';
import { buildRootWrapperFiles } from '../src/provisioning/root-wrapper-template';
import { buildOpenStackSingleInstanceBatchRootWrapperFiles, buildOpenStackSingleInstanceNetworkRootWrapperFiles } from '../src/provisioning/single-instance-root-wrapper-template';
import { makeOpenStackRuntimeConfig, OS_IDS } from './support/openstack-harness';

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(__dirname, '../../..');

const openStackAccount = makeOpenStackRuntimeConfig({
  providerConfig: {
    authUrl: 'https://keystone.local:5000/v3', authType: 'application_credential', projectId: OS_IDS.projectId,
    externalNetworkId: OS_IDS.extNetId, externalNetworkName: 'public', dnsNameservers: ['114.114.114.114', '223.5.5.5'], bootFromVolume: false,
  },
});

const buildSamplePlan = (): EnterpriseProvisionPlan => ({
  resourceNamePrefix: 'cr-os-lab01',
  modulePath: 'infra/opentofu/modules/openstack-enterprise-range',
  entryHostKey: 'dmz-web',
  topologySummary: { vpcCidr: '10.20.0.0/16', publicEntryHostKey: 'dmz-web', networkZoneKeys: ['dmz', 'internal'], hostKeys: ['dmz-web', 'app-srv'] },
  network: { vpcCidr: '10.20.0.0/16', secondaryVpcCidrs: [], dmzCidr: '10.20.1.0/24', officeCidr: '10.20.2.0/24', serverCidr: '10.20.3.0/24' },
  networkZones: [
    { key: 'dmz', name: 'DMZ', cidr: '10.20.1.0/24', purpose: 'dmz', isPublicEntry: true },
    { key: 'internal', name: 'Internal', cidr: '10.20.2.0/24', purpose: 'server', isPublicEntry: false },
  ],
  hostDefinitions: [
    { key: 'dmz-web', name: 'DMZ Web', hostName: 'dmz-web', zoneKey: 'dmz', privateIp: '10.20.1.10', role: 'entry', exposePublic: true },
    { key: 'app-srv', name: 'Internal App', hostName: 'app-srv', zoneKey: 'internal', privateIp: '10.20.2.20', role: 'server', exposePublic: false },
  ],
  hostNetworkInterfaces: [
    { hostKey: 'dmz-web', interfaces: [{ deviceIndex: 0, zoneKey: 'dmz', privateIp: '10.20.1.10', secondaryIps: ['10.20.1.11'], description: 'DMZ primary' }, { deviceIndex: 1, zoneKey: 'internal', privateIp: '10.20.2.10', description: 'Pivot to internal' }] },
    { hostKey: 'app-srv', interfaces: [{ nicId: 'app-srv-0', deviceIndex: 0, zoneKey: 'internal', privateIp: '10.20.2.20' }] },
  ],
  natGateways: [{ key: 'nat-shared', name: 'Shared NAT', zoneKey: 'dmz', snatEnabled: true }],
  eipDefinitions: [
    { key: 'eip-direct', name: 'Direct FIP', bindTargetType: 'host', bindTargetKey: 'dmz-web', bandwidthMbps: 10 },
    { key: 'eip-dnat', name: 'Shared DNAT FIP', bindTargetType: 'nat_gateway', bindTargetKey: 'nat-shared', bandwidthMbps: 10 },
    { key: 'eip-snat-only', name: 'SNAT Only', bindTargetType: 'nat_gateway', bindTargetKey: 'nat-shared', bandwidthMbps: 10 },
  ],
  snatEntries: [{ key: 'snat-dmz', name: 'DMZ SNAT', natGatewayKey: 'nat-shared', sourceZoneKey: 'dmz', eipKey: 'eip-snat-only' }],
  dnatEntries: [{ key: 'dnat-http', name: 'HTTP Forward', natGatewayKey: 'nat-shared', eipKey: 'eip-dnat', backendHostKey: 'dmz-web', backendPrivateIp: '10.20.1.11', backendZoneKey: 'dmz', externalPort: 8080, internalPort: 80, protocol: 'TCP' }],
  securityGroupRules: [
    { key: 'allow-web', name: 'Allow HTTP/HTTPS & App Range', targetHostKey: 'dmz-web', targetDeviceIndex: 0, direction: 'inbound', policy: 'accept', protocol: 'TCP', portRange: '80,443,8000-8080', sourceCidr: '0.0.0.0/0', priority: 10 },
    { key: 'allow-icmp', name: 'Allow Ping', targetHostKey: 'app-srv', direction: 'ingress', policy: 'allow', protocol: 'ICMP', portRange: '-1/-1', sourceCidr: '10.20.0.0/16', priority: 20 },
  ],
  aclDefinitions: [],
  bootstrapScripts: [{ key: 'init-web', name: 'Init Web', type: 'shell', content: '#!/bin/sh\necho ready > /tmp/web-ready', targetHostKeys: ['dmz-web'] }],
  runtimeSelections: { imagePolicies: {}, instanceTypePolicies: {} },
  hosts: {} as EnterpriseProvisionPlan['hosts'],
});

const extractHclBlockNames = (hcl: string, kind: 'variable' | 'output') =>
  new Set([...hcl.matchAll(new RegExp(`^${kind}\\s+"([^"]+)"\\s*\\{`, 'gm'))].map((m) => m[1]));

const baseRenderOpts = (plan = buildSamplePlan()) => ({
  plan,
  rangeInstanceId: 'range-os-01',
  account: openStackAccount,
  hostFlavors: { 'dmz-web': { flavorId: 'flv-1', flavorName: 'm1.medium', vcpus: 2 }, 'app-srv': { flavorName: 'm1.small', vcpus: 1 } },
  hostImageIds: { 'dmz-web': OS_IDS.imageId, 'app-srv': OS_IDS.imageId },
  hostPasswords: { 'dmz-web': 'WebSecret#2026!', 'app-srv': 'AppSecret#2026!' },
  tags: { PlatformCreateJobId: 'job-os-1', PlatformScope: 'user', PlatformUserId: 'user-1' },
});

describe('OpenStack OpenTofu renderers & root wrapper schema contracts', () => {
  it('renders multi-segment enterprise range with SNAT, multi-NIC/secondary IPs, split SG rules, Direct FIP + Shared DNAT, and sensitive user_data', () => {
    const rendered = renderOpenStackRangeVariables({ ...baseRenderOpts(), hostAllowedAddressPairs: { 'dmz-web': { 0: ['10.20.1.200/32'] } }, portForwardingSupported: true });
    expect(rendered.network_zones).toEqual([
      { key: 'dmz', name: 'DMZ', cidr: '10.20.1.0/24', enable_snat: true, dns_nameservers: ['114.114.114.114', '223.5.5.5'] },
      { key: 'internal', name: 'Internal', cidr: '10.20.2.0/24', enable_snat: false, dns_nameservers: ['114.114.114.114', '223.5.5.5'] },
    ]);
    expect(rendered.network_interfaces).toHaveLength(3);
    expect(rendered.network_interfaces[0]).toMatchObject({ key: 'dmz-web-0', device_index: 0, private_ip: '10.20.1.10', secondary_ips: ['10.20.1.11'], allowed_address_pairs: ['10.20.1.200/32'] });
    expect(rendered.network_interfaces[1]).toMatchObject({ key: 'dmz-web-1', device_index: 1, zone_key: 'internal', private_ip: '10.20.2.10' });
    expect(rendered.security_group_rules).toEqual([
      expect.objectContaining({ key: 'allow-web-p0', direction: 'ingress', protocol: 'tcp', port: '80', port_range_min: 80, port_range_max: 80 }),
      expect.objectContaining({ key: 'allow-web-p1', direction: 'ingress', protocol: 'tcp', port: '443', port_range_min: 443, port_range_max: 443 }),
      expect.objectContaining({ key: 'allow-web-p2', direction: 'ingress', protocol: 'tcp', port: '8000-8080', port_range_min: 8000, port_range_max: 8080 }),
      expect.objectContaining({ key: 'allow-icmp', direction: 'ingress', protocol: 'icmp', port: '', port_range_min: null, port_range_max: null }),
    ]);
    expect(rendered.eips.map((e) => ({ key: e.key, mode: e.mode, bind_host_key: e.bind_host_key }))).toEqual([
      { key: 'eip-direct', mode: 'direct', bind_host_key: 'dmz-web' },
      { key: 'eip-dnat', mode: 'dnat', bind_host_key: '' },
    ]);
    expect(rendered.dnat_entries).toEqual([expect.objectContaining({ key: 'dnat-http', eip_key: 'eip-dnat', host_key: 'dmz-web', nic_key: 'dmz-web-0', private_ip: '10.20.1.11', external_port: 8080, internal_port: 80, protocol: 'tcp' })]);
    expect(JSON.stringify(rendered.hosts)).not.toContain('WebSecret#2026!');
    expect(rendered.host_user_data['dmz-web']).toContain('multipart/mixed');
    expect(rendered.host_user_data['dmz-web']).toContain('WebSecret#2026!');
    expect(rendered.host_user_data['app-srv']).toContain('#cloud-config');
    expect(rendered.tags).toMatchObject({ CloudProvider: 'openstack', RangeInstanceId: 'range-os-01' });
    expect(rendered.enable_neutron_tags).toBe(true);

    // Rejects DROP rules & unsupported DNAT
    expect(() => normalizeAndSplitOpenStackSecurityGroupRules([{ key: 'deny-ssh', name: 'Deny', targetHostKey: 'dmz-web', direction: 'ingress', policy: 'drop', protocol: 'tcp', portRange: '22/22', sourceCidr: '0.0.0.0/0', priority: 1 }])).toThrow('DROP/DENY');
    expect(() => renderOpenStackRangeVariables({ ...baseRenderOpts(), portForwardingSupported: false })).toThrow('floating-ip-port-forwarding');
  });

  it('supports port_security_enabled=false, Neutron tag degradation, Windows DNS #ps1_sysnative merge, single-batch rendering, and multi-subnet hybrid container ingress', async () => {
    const plan = buildSamplePlan();
    plan.hostDefinitions[1] = { ...plan.hostDefinitions[1], dns: { servers: ['10.20.2.5'], nicIds: ['app-srv-0'], domain: 'range.local' } };
    const rendered = renderOpenStackRangeVariables({
      ...baseRenderOpts(plan), rangeInstanceId: 'range-os-l2', hostPasswords: { 'dmz-web': 'RouterPass#2026', 'app-srv': 'WinDnsPass#2026' },
      hostWindows: { 'dmz-web': false, 'app-srv': true }, hostCustomUserData: { 'app-srv': '<powershell>\nWrite-Host "extra-win-script"\n</powershell>' },
      hostPortSecurityEnabled: { 'dmz-web': { 1: false } }, hostAllowedAddressPairs: { 'dmz-web': { 0: ['0.0.0.0/0'], 1: ['0.0.0.0/0'] } },
      portForwardingSupported: true, neutronTagsSupported: false,
    });
    expect(rendered.enable_neutron_tags).toBe(false);
    expect(rendered.network_interfaces.find((n) => n.key === 'dmz-web-0')).toMatchObject({ port_security_enabled: true, allowed_address_pairs: ['0.0.0.0/0'] });
    expect(rendered.network_interfaces.find((n) => n.key === 'dmz-web-1')).toMatchObject({ port_security_enabled: false, allowed_address_pairs: [] });

    const winData = rendered.host_user_data['app-srv'];
    expect(winData.startsWith('#ps1_sysnative\n')).toBe(true);
    for (const s of ['WinDnsPass#2026', '10.20.2.5', 'extra-win-script', '169.254.169.254/32']) expect(winData).toContain(s);
    expect(winData.match(/#ps1_sysnative/g)?.length).toBe(1);
    expect(winData).not.toMatch(/<\/?powershell>/);

    // Single-instance batch renderer (enable_neutron_tags + sensitive member_user_data)
    const renderer = new OpenStackOpenTofuRenderer();
    const batchVars = renderer.render({
      batchId: 'batch-os-1', cloudAccountUid: openStackAccount.accountUid!, cloudAccountContextId: 'ctx-os-1', region: 'RegionOne', zoneId: 'nova',
      networkId: OS_IDS.netId, subnetId: OS_IDS.subnetId, securityGroupId: OS_IDS.sgId, externalNetworkId: OS_IDS.extNetId, externalNetworkName: 'public', neutronTagsSupported: false,
      members: [{ rangeInstanceId: 'inst-1', ownerUserId: 'user-1', creationIntentId: 'intent-abc123', instanceName: 'lab-ubuntu-01', hostName: 'lab-ubuntu-01', imageId: OS_IDS.imageId, flavorName: 'm1.medium', bootFromVolume: true, systemDiskSize: 50, allocatePublicIp: true, password: 'SingleSecret#123' }],
    });
    expect(batchVars.enable_neutron_tags).toBe(false);
    expect(batchVars.members['inst-1']).toMatchObject({ image_id: OS_IDS.imageId, flavor_name: 'm1.medium', boot_from_volume: true, system_disk_size: 50, allocate_public_ip: true, user_data: '' });
    expect(JSON.stringify(batchVars.members)).not.toContain('SingleSecret#123');
    expect(batchVars.member_user_data['inst-1']).toContain('#cloud-config');
    expect(batchVars.member_user_data['inst-1']).toContain('SingleSecret#123');

    // Module HCL invariants
    const rangeMainHcl = await fs.readFile(path.join(REPO_ROOT, 'infra/opentofu/modules/openstack-enterprise-range/main.tf'), 'utf8');
    expect(rangeMainHcl).toContain('port_security_enabled = each.value.port_security_enabled == false ? false : null');
    expect(rangeMainHcl).toContain('no_security_groups    = each.value.port_security_enabled == false ? true : null');
    expect(rangeMainHcl).toContain('contains(keys(local.nics_with_port_security), each.value.remote_group_nic_key)');
    expect(rangeMainHcl).toContain('var.enable_neutron_tags');
    const batchMainHcl = await fs.readFile(path.join(REPO_ROOT, 'infra/opentofu/modules/openstack-single-instance-batch/main.tf'), 'utf8');
    expect(batchMainHcl).toContain('openstack_compute_instance_v2.members[each.key].network[0].port');
    expect(batchMainHcl).not.toContain('depends_on = [openstack_compute_instance_v2.members]');

    // Multi-subnet hybrid container ingress CIDRs
    const basePlan = buildSamplePlan();
    const multiVars = renderOpenStackRangeVariables({
      ...baseRenderOpts({
        ...basePlan,
        network: { ...basePlan.network, vpcCidr: '10.88.0.0/16', secondaryVpcCidrs: ['172.22.5.0/24'] },
        networkZones: [{ key: 'dmz', name: 'DMZ', purpose: 'dmz', cidr: '10.88.1.0/24', isPublicEntry: true }, { key: 'internal', name: 'Internal', purpose: 'business', cidr: '172.22.5.0/24', isPublicEntry: false }],
        hostDefinitions: basePlan.hostDefinitions.map((h) => h.key === 'dmz-web' ? { ...h, zoneKey: 'dmz', privateIp: '10.88.1.10' } : { ...h, zoneKey: 'internal', privateIp: '172.22.5.10' }),
        hostNetworkInterfaces: basePlan.hostNetworkInterfaces.map((item) => ({ ...item, interfaces: item.interfaces.map((iface) => iface.zoneKey === 'dmz' ? { ...iface, privateIp: '10.88.1.10', secondaryIps: [] } : { ...iface, privateIp: '172.22.5.10', secondaryIps: [] }) })),
        dnatEntries: [],
      }),
      compiledContainers: [{ key: 'ctr-app', name: 'App Container', image: 'registry.local/labs/dvwa:latest', zoneKey: 'internal', fixedIp: '172.22.5.20', ports: [{ containerPort: 80, protocol: 'tcp' }], env: {}, cpuLimit: 1, memoryLimitMb: 512, diskQuotaGb: 10, privileged: false, capabilitiesAdd: [], publicAccess: { mode: 'none' } }],
    });
    expect((multiVars.container_host_ports ?? []).flatMap((p) => p.security_group_rules ?? []).map((r) => r.cidr_block)).toEqual(expect.arrayContaining(['10.88.0.0/16', '10.88.1.0/24', '172.22.5.0/24']));
  });

  it('aligns all 3 OpenStack root wrapper templates with real infra/opentofu module schemas and zero embedded secrets', async () => {
    const modDir = (n: string) => path.join(REPO_ROOT, 'infra/opentofu/modules', n);
    const checks = [
      { name: 'openstack-enterprise-range', moduleDir: modDir('openstack-enterprise-range'), wrapper: buildRootWrapperFiles(modDir('openstack-enterprise-range'), 'openstack'), renderedVarKeys: Object.keys(renderOpenStackRangeVariables(baseRenderOpts())) },
      {
        name: 'openstack-single-instance-network', moduleDir: modDir('openstack-single-instance-network'), wrapper: buildOpenStackSingleInstanceNetworkRootWrapperFiles(modDir('openstack-single-instance-network')),
        renderedVarKeys: ['network_profile_id', 'creation_intent_id', 'cloud_account_uid', 'cloud_account_context_id', 'region', 'zone_id', 'resource_name_prefix', 'external_network_id', 'external_network_name', 'enable_snat', 'vpc_cidr', 'subnet_cidr', 'dns_nameservers', 'ingress_rules', 'allow_all_ingress', 'allow_all_egress', 'enable_neutron_tags', 'extra_tags'],
      },
      {
        name: 'openstack-single-instance-batch', moduleDir: modDir('openstack-single-instance-batch'), wrapper: buildOpenStackSingleInstanceBatchRootWrapperFiles(modDir('openstack-single-instance-batch')),
        renderedVarKeys: Object.keys(new OpenStackOpenTofuRenderer().render({ batchId: 'b', cloudAccountUid: openStackAccount.accountUid!, cloudAccountContextId: 'ctx-1', region: 'RegionOne', zoneId: 'nova', networkId: OS_IDS.netId, subnetId: OS_IDS.subnetId, securityGroupId: OS_IDS.sgId, externalNetworkId: OS_IDS.extNetId, externalNetworkName: 'public', members: [{ rangeInstanceId: 'm1', ownerUserId: 'u1', creationIntentId: 'i1', instanceName: 'vm-1', imageId: OS_IDS.imageId, flavorName: 'm1.medium', password: 'BatchPassword#123' }] })),
      },
    ];

    for (const c of checks) {
      const [modVars, modOutputs] = await Promise.all([
        fs.readFile(path.join(c.moduleDir, 'variables.tf'), 'utf8').then((s) => extractHclBlockNames(s, 'variable')),
        fs.readFile(path.join(c.moduleDir, 'outputs.tf'), 'utf8').then((s) => extractHclBlockNames(s, 'output')),
      ]);
      const wrapperVars = extractHclBlockNames(c.wrapper['variables.tf'], 'variable');
      const wrapperOutputs = extractHclBlockNames(c.wrapper['outputs.tf'], 'output');
      expect(c.wrapper['main.tf']).toContain('provider "openstack" {}');
      expect(c.wrapper['versions.tf']).toContain('source  = "terraform-provider-openstack/openstack"');
      expect(c.wrapper['versions.tf']).toContain('version = "~> 3.0"');
      expect(c.wrapper['main.tf']).not.toMatch(/password|application_credential_secret|token/i);
      for (const v of wrapperVars) expect(modVars.has(v)).toBe(true);
      for (const k of c.renderedVarKeys) { expect(wrapperVars.has(k)).toBe(true); expect(modVars.has(k)).toBe(true); }
      for (const o of wrapperOutputs) expect(modOutputs.has(o)).toBe(true);
    }

    const tofuBin = process.env.OPENTOFU_BINARY || 'tofu';
    if (await execFileAsync(tofuBin, ['version'], { timeout: 10_000 }).then(() => true, () => false)) {
      const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'os-wrapper-validate-'));
      try {
        for (const c of checks) {
          const dir = path.join(tmpDir, c.name);
          await fs.mkdir(dir, { recursive: true });
          for (const [f, content] of Object.entries(c.wrapper)) await fs.writeFile(path.join(dir, f), content, 'utf8');
          await execFileAsync(tofuBin, ['fmt', '-write=false', '-list=false', '-no-color', dir], { timeout: 10_000 });
        }
      } finally {
        await fs.rm(tmpDir, { recursive: true, force: true });
      }
    }
  });
});
