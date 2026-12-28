import { syncRangeInstanceBillingLedger } from '../src/admin/billing-ledger-sync';
import { FAILED_CREATE_CLEANUP_PROOF_STEP } from '../src/admin/failed-create-cleanup-evidence';
import { RangeNetworkDiagnosticsService } from '../src/admin/range-network-diagnostics.service';
import * as rpc from '../src/admin/tencent-cloud-client';
import * as cloud from '../src/admin/tencent-cloud-resources';
import { runInCloudWorkspace } from '../src/auth/cloud-workspace-scope';
import type { EnterpriseProvisionPlan } from '../src/provisioning/enterprise-provision-plan';
import { OpenTofuRangeProvisioner } from '../src/provisioning/open-tofu-range-provisioner';
import { ProvisioningWorkerService } from '../src/provisioning/provisioning-worker.service';
import { renderTencentRangeVariables, tencentNicCapacity } from '../src/provisioning/renderers/tencent-cloud-range-renderer';
import { retiredResourceInventory } from '../src/provisioning/retired-resource-inventory';
import { assertTencentImagesAvailable, selectTencentHostInstanceTypes } from '../src/provisioning/tencent-cloud-zone-instance-scheduler';
import { createMemoryAdminRepository } from './support/create-memory-admin-repository';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

describe('tencent-network-diagnostics', () => {
const account = { provider: 'tencent_cloud', cloudAccountContextId: 'context-a', accountUid: '100000000001', accountUidResolved: true,
  defaultRegion: 'ap-shanghai', defaultZoneId: 'ap-shanghai-2', accessKeyId: 'synthetic-key', accessKeySecret: 'synthetic-secret' };

const tags = { CreatedBy: 'cyber-range-platform', PlatformManaged: 'true', ExecutionBackend: 'opentofu', CloudAccountUid: account.accountUid,
  CloudAccountContextId: account.cloudAccountContextId, RangeInstanceId: 'range-a', PlatformScope: 'user', PlatformUserId: 'owner-a' };

const tagSet = (extra = {}) => Object.entries({ ...tags, ...extra }).map(([Key, Value]) => ({ Key, Value }));

const range = { id: 'range-a', instanceMode: 'range', cloudProvider: 'tencent_cloud', ownerUserId: 'owner-a',
  runtimeScenarioTemplateSpec: { topology: { defaultRegion: account.defaultRegion } },
  resourceSummary: { mode: 'opentofu', executionContext: { provider: 'tencent_cloud', cloudAccountContextId: account.cloudAccountContextId,
    cloudAccountUid: account.accountUid, regionId: account.defaultRegion, zoneId: account.defaultZoneId }, vpcId: 'vpc-owned',
    hostIds: { entry: 'ins-owned' }, subnetIds: { entry: 'subnet-entry', inner: 'subnet-inner' }, routeTableIds: { zone: 'rtb-owned' },
    secondaryNetworkInterfaceIds: { inner: 'eni-secondary' }, securityGroupIds: { entry: 'sg-entry', inner: 'sg-inner' }, networkAclIds: { inner: 'acl-inner' },
    natGatewayIds: { shared: 'nat-owned' }, eipAllocationIds: { entry: 'eip-owned' },
    dnatEntryIds: { ssh: 'TCP://vpc-owned:nat-owned@192.0.2.1:2222' }, snatEntryIds: { inner: 'nat-owned#subnet-inner' } } };

const user = { id: 'owner-a', role: 'user' as const };

function fixture() {
  const db = { billingLedgerResource: { findMany: jest.fn().mockResolvedValue([{ rangeInstanceId: range.id, ownerUserId: user.id, cloudResourceId: 'ins-owned', cloudAccountUid: account.accountUid, regionId: account.defaultRegion }]) } };
  const config = { getExecutionAccountContext: jest.fn().mockResolvedValue(account) };
  const enis = [
    { NetworkInterfaceId: 'eni-primary', Primary: true, VpcId: 'vpc-owned', SubnetId: 'subnet-entry', GroupSet: ['sg-entry'],
      MacAddress: '20:90:6F:FC:9F:69', Zone: account.defaultZoneId, State: 'AVAILABLE', Attachment: { InstanceId: 'ins-owned', InstanceAccountId: account.accountUid, DeviceIndex: 0 }, PrivateIpAddressSet: [{ PrivateIpAddress: '10.0.1.10', Primary: true }] },
    { NetworkInterfaceId: 'eni-secondary', Primary: false, VpcId: 'vpc-owned', SubnetId: 'subnet-inner', GroupSet: ['sg-inner'],
      MacAddress: '20:90:6F:FC:9F:70', Zone: account.defaultZoneId, State: 'AVAILABLE', Attachment: { InstanceId: 'ins-owned', InstanceAccountId: account.accountUid, DeviceIndex: 3 }, PrivateIpAddressSet: [{ PrivateIpAddress: '10.0.2.10', Primary: true }, { PrivateIpAddress: '10.0.2.11', Primary: false }], TagSet: tagSet() },
  ];
  const subnets = [{ SubnetId: 'subnet-entry', VpcId: 'vpc-owned', Zone: account.defaultZoneId, CidrBlock: '10.0.1.0/24', RouteTableId: 'rtb-owned', NetworkAclId: '', TagSet: tagSet() },
    { SubnetId: 'subnet-inner', VpcId: 'vpc-owned', Zone: account.defaultZoneId, CidrBlock: '10.0.2.0/24', RouteTableId: 'rtb-owned', NetworkAclId: 'acl-inner', TagSet: tagSet() }];
  const list = (key: string, rows: any[]) => ({ [key]: rows, TotalCount: rows.length });
  const payload = (action: string, body: any) => {
    switch (action) {
      case 'GetCallerIdentity': return { AccountId: account.accountUid };
      case 'DescribeVpcs': return list('VpcSet', [{ VpcId: 'vpc-owned', TagSet: tagSet() }]);
      case 'DescribeInstances': return list('InstanceSet', [{ InstanceId: 'ins-owned', InstanceState: 'RUNNING', InstanceType: 'S5.MEDIUM4', Placement: { Zone: account.defaultZoneId }, PrivateIpAddresses: ['10.0.1.10'], SecurityGroupIds: ['sg-entry'], VirtualPrivateCloud: { VpcId: 'vpc-owned', SubnetId: 'subnet-entry' }, Tags: tagSet({ PlatformHostKey: 'entry', PlatformResourceType: 'ecs' }) }]);
      case 'DescribeNetworkInterfaces': return list('NetworkInterfaceSet', enis);
      case 'DescribeSubnets': return list('SubnetSet', subnets);
      case 'DescribeRouteTables': return list('RouteTableSet', [{ RouteTableId: 'rtb-owned', VpcId: 'vpc-owned', Main: false,
        RouteSet: [{RouteTableId:'rtb-owned',RouteItemId:'rti-default',DestinationCidrBlock:'0.0.0.0/0',GatewayType:'NAT',GatewayId:'nat-owned',Enabled:true}],
        AssociationSet: subnets.map(row => ({ SubnetId: row.SubnetId, RouteTableId: 'rtb-owned' })), TagSet: tagSet() }]);
      case 'DescribeRoutes': return list('RouteSet', [{ RouteTableId: 'rtb-owned', RouteItemId: 'rti-default', DestinationCidrBlock: '0.0.0.0/0', GatewayType: 'NAT', GatewayId: 'nat-owned', Enabled: true }]);
      case 'DescribeSecurityGroups': return list('SecurityGroupSet', ['sg-entry','sg-inner'].map(SecurityGroupId => ({ SecurityGroupId, TagSet: tagSet() })));
      case 'DescribeSecurityGroupPolicies': return { SecurityGroupPolicySet: { Version: '3', Ingress: [{ PolicyIndex: 0, Protocol: 'TCP', Port: '22', CidrBlock: '0.0.0.0/0', Action: 'ACCEPT' }], Egress: [{ PolicyIndex: 0, Protocol: 'ALL', Port: 'all', CidrBlock: '0.0.0.0/0', Action: 'DROP' }] } };
      case 'DescribeNetworkAcls': return list('NetworkAclSet', [{ NetworkAclId: 'acl-inner', VpcId: 'vpc-owned', NetworkAclType: 'TRIPLE', SubnetSet: [subnets[1]], IngressEntries: [{ Protocol: 'TCP', Port: '22', CidrBlock: '10.0.1.0/24', Action: 'ACCEPT', Priority: 1 }], EgressEntries: [{ Protocol: 'ALL', CidrBlock: '0.0.0.0/0', Action: 'DROP', Priority: 1 }], TagSet: tagSet() }]);
      case 'DescribeAddresses': return list('AddressSet', [{ AddressId: 'eip-owned', AddressIp: '192.0.2.1', AddressStatus: 'BIND', InstanceId: 'nat-owned', TagSet: tagSet() }]);
      case 'DescribeNatGateways': return list('NatGatewaySet', [{ NatGatewayId: 'nat-owned', VpcId: 'vpc-owned', State: 'AVAILABLE', NatProductVersion: 2, StrictSnatMode: true, PublicIpAddressSet: [{ AddressId: 'eip-owned', PublicIpAddress: '192.0.2.1' }], TagSet: tagSet() }]);
      case 'DescribeNatGatewayDestinationIpPortTranslationNatRules': return list('NatGatewayDestinationIpPortTranslationNatRuleSet', [{ NatGatewayId: 'nat-owned', VpcId: 'vpc-owned', IpProtocol: 'TCP', PublicIpAddress: '192.0.2.1', PublicPort: 2222, PrivateIpAddress: '10.0.1.10', PrivatePort: 22 }]);
      case 'DescribeNatGatewaySourceIpTranslationNatRules': return list('SourceIpTranslationNatRuleSet', [{ NatGatewaySnatId: 'snat-rule', NatGatewayId: 'nat-owned', VpcId: 'vpc-owned', ResourceId: 'subnet-inner', ResourceType: 'SUBNET', PrivateIpAddress: '10.0.2.0/24', PublicIpAddresses: ['192.0.2.1'] }]);
      default: throw new Error(`unexpected action ${action}`);
    }
  };
  const changes = new Map<string, (value: any, body: any) => any>(), calls: Array<{ action: string; body: any; headers: Record<string,string>; url: string }> = [];
  jest.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    const headers = init!.headers as Record<string,string>, action = headers['X-TC-Action'], body = JSON.parse(String(init!.body));
    calls.push({ action, body, headers, url: String(url) });
    const original = structuredClone(payload(action, body)), value = changes.get(action)?.(original, body) ?? original;
    return new Response(JSON.stringify({ Response: { RequestId: `request-${calls.length}`, ...value, AccessKeySecret: account.accessKeySecret, Password: 'must-not-return', Arbitrary: 'not-returned' } }));
  });
  return { db, config, enis, subnets, calls, changes, service: new RangeNetworkDiagnosticsService(db as never, config as never) };
}

afterEach(() => jest.restoreAllMocks());

it.each(['missing', 'null', 'empty'])('accepts a tagless automatic primary NIC with %s optional zone only through its proven CVM and subnet', async zone => {
  const s = fixture();
  s.changes.set('DescribeNetworkInterfaces', value => {
    for (const row of value.NetworkInterfaceSet) {
      if (zone === 'missing') delete row.Zone; else row.Zone = zone === 'null' ? null : '';
      if (row.Primary) delete row.TagSet;
    }
    return value;
  });
  const result = await s.service.get(range as never, user);
  expect(result.networkInterfaces[0]).toMatchObject({ type: 'Primary', instanceId: 'ins-owned', deviceIndex: 0, vswitchId: 'subnet-entry', vpcId: 'vpc-owned' });
  expect(s.calls.findIndex(call => call.action === 'DescribeSubnets')).toBeLessThan(s.calls.findIndex(call => call.action === 'DescribeNetworkInterfaces'));
});

it.each(['missing', 'null', 'empty'])('accepts %s optional attachment owner only after frozen caller, owned CVM and exact subnet proofs', async owner => {
  const s = fixture();
  s.changes.set('DescribeNetworkInterfaces', value => {
    for (const row of value.NetworkInterfaceSet) {
      delete row.Zone;
      if (owner === 'missing') delete row.Attachment.InstanceAccountId; else row.Attachment.InstanceAccountId = owner === 'null' ? null : '';
      if (row.Primary) delete row.TagSet;
    }
    return value;
  });
  const result = await s.service.get(range as never, user);
  expect(result.networkInterfaces).toHaveLength(2);
  expect(result.networkInterfaces[0]).toMatchObject({ type:'Primary',instanceId:'ins-owned',deviceIndex:0,vswitchId:'subnet-entry' });
  expect(s.calls.map(call => call.action).slice(0,4)).toEqual(['GetCallerIdentity','DescribeVpcs','DescribeInstances','DescribeSubnets']);
});

it.each(['caller','cvm-owner','subnet-owner','foreign-host','device-index'])('rejects missing attachment owner when %s authoritative proof fails', async proof => {
  const s = fixture();
  s.changes.set('DescribeNetworkInterfaces', value => { for (const row of value.NetworkInterfaceSet) delete row.Attachment.InstanceAccountId;
    if (proof === 'foreign-host') value.NetworkInterfaceSet[0].Attachment.InstanceId = 'ins-foreign';
    if (proof === 'device-index') value.NetworkInterfaceSet[0].Attachment.DeviceIndex = '0';
    return value; });
  if (proof === 'caller') s.changes.set('GetCallerIdentity', value => ({...value,AccountId:'foreign'}));
  if (proof === 'cvm-owner') s.changes.set('DescribeInstances', value => { value.InstanceSet[0].Tags = []; return value; });
  if (proof === 'subnet-owner') s.changes.set('DescribeSubnets', value => { value.SubnetSet[0].TagSet = []; return value; });
  await expect(s.service.get(range as never,user)).rejects.toThrow('diagnostics');
});

it.each(['subnet-zone','eni-zone','account','host','subnet','private-ip','device-type','secondary-owner'])('rejects %s mismatches despite a valid automatic primary NIC', async mismatch => {
  const s = fixture();
  if (mismatch === 'subnet-zone') s.changes.set('DescribeSubnets', value => { value.SubnetSet[0].Zone = 'ap-shanghai-3'; return value; });
  else s.changes.set('DescribeNetworkInterfaces', value => {
    const primary = value.NetworkInterfaceSet[0]; delete primary.TagSet;
    if (mismatch === 'eni-zone') primary.Zone = 'ap-shanghai-3'; else delete primary.Zone;
    if (mismatch === 'account') primary.Attachment.InstanceAccountId = 'foreign';
    if (mismatch === 'host') primary.Attachment.InstanceId = 'ins-foreign';
    if (mismatch === 'subnet') primary.SubnetId = 'subnet-inner';
    if (mismatch === 'private-ip') primary.PrivateIpAddressSet[0].PrivateIpAddress = '10.0.1.99';
    if (mismatch === 'device-type') primary.Attachment.DeviceIndex = '0';
    if (mismatch === 'secondary-owner') value.NetworkInterfaceSet[1].TagSet = [];
    return value;
  });
  await expect(s.service.get(range as never, user)).rejects.toThrow('diagnostics');
});

it('returns only safe check flags when the attachment owner does not match the frozen UID', async () => {
  const s = fixture(); s.changes.set('DescribeNetworkInterfaces', value => { delete value.NetworkInterfaceSet[0].Zone; value.NetworkInterfaceSet[0].Attachment.InstanceAccountId = 'private-owner-must-not-return'; return value; });
  const error = await s.service.get(range as never, user).catch(value => value);
  expect(String(error)).toContain('check=attachment_owner_uid;present=true;type=string;matches=false');
  expect(String(error)).not.toContain('private-owner-must-not-return');
  expect(String(error)).not.toContain(account.accountUid);
  expect(String(error)).not.toContain(account.accessKeySecret);
});

it('dispatches only Tencent read APIs and projects bound cloud facts with actual NIC index and request evidence', async () => {
  const s = fixture(), result = await s.service.get(range as never, user);
  expect(result).toMatchObject({ status: 'succeeded', provider: 'tencent_cloud', cloudAccountContextId: 'context-a', guestConfigurationVerified: false });
  expect(result.networkInterfaces[1]).toMatchObject({ deviceIndex: 3, type: 'Secondary', privateIp: '10.0.2.10', macAddress: '20:90:6F:FC:9F:70' });
  expect(result.forwardEntries[0]).toMatchObject({ forwardEntryId: range.resourceSummary.dnatEntryIds.ssh });
  expect(result.snatEntries[0]).toMatchObject({ snatEntryId: range.resourceSummary.snatEntryIds.inner, providerRuleId: 'snat-rule' });
  expect(result.routeTables[0].routeEntries[0].nextHops[0]).toMatchObject({ nextHopId: 'nat-owned', knownTarget: true });
  expect(result.routeTables[0].routeEntries[0]).toMatchObject({routeEntryId:'rti-default'});
  expect(JSON.stringify(result)).not.toMatch(/synthetic|AccessKey|Password|must-not-return|not-returned/);
  expect(s.config.getExecutionAccountContext).toHaveBeenCalledWith({ cloudAccountContextId: 'context-a' });
  for (const call of s.calls) { expect(call.action).toMatch(/^(Describe|GetCallerIdentity)/); expect(call.url).toMatch(/\.tencentcloudapi\.com/); expect(call.headers['X-TC-Region']).toBe(account.defaultRegion); }
  expect((result as any).evidence).toHaveLength(s.calls.length);
});

it.each(['provider','accountUid','cloudAccountContextId','defaultRegion','defaultZoneId'])('rejects changed frozen %s before any cloud request', async field => {
  const s = fixture(); s.config.getExecutionAccountContext.mockResolvedValue({ ...account, [field]: 'other' });
  await expect(s.service.get(range as never, user)).rejects.toThrow(); expect(s.calls).toHaveLength(0);
});

it('rejects foreign owner and missing or mismatched ledger before any cloud request', async () => {
  const s = fixture(); await expect(s.service.get(range as never, { id: 'other', role: 'user' })).rejects.toThrow('access denied');
  s.db.billingLedgerResource.findMany.mockResolvedValue([]); await expect(s.service.get(range as never, user)).rejects.toThrow('incomplete'); expect(s.calls).toHaveLength(0);
});

it.each([
  ['GetCallerIdentity', (value: any) => ({ ...value, AccountId: 'foreign' })],
  ['DescribeInstances', (value: any) => { value.InstanceSet[0].Tags = tagSet({ PlatformUserId: 'foreign' }); return value; }],
  ['DescribeNetworkInterfaces', (value: any) => { value.NetworkInterfaceSet[1].Attachment.InstanceAccountId = 'foreign'; return value; }],
  ['DescribeNetworkInterfaces', (value: any) => { value.NetworkInterfaceSet[1].NetworkInterfaceId = 'eni-external'; return value; }],
  ['DescribeNetworkInterfaces', (value: any) => { value.NetworkInterfaceSet[1].GroupSet = ['sg-foreign']; return value; }],
  ['DescribeSubnets', (value: any) => { value.SubnetSet[0].RouteTableId = 'rtb-foreign'; return value; }],
  ['DescribeRouteTables', (value: any) => { value.RouteTableSet[0].AssociationSet.push({ SubnetId: 'subnet-foreign', RouteTableId: 'rtb-owned' }); return value; }],
  ['DescribeSecurityGroupPolicies', (value: any) => { delete value.SecurityGroupPolicySet.Egress; return value; }],
  ['DescribeSecurityGroupPolicies', (value: any) => { value.SecurityGroupPolicySet.PolicyStatistics = { IngressIPv4TotalCount: 2, IngressIPv6TotalCount: 0, EgressIPv4TotalCount: 1, EgressIPv6TotalCount: 0 }; return value; }],
  ['DescribeSecurityGroupPolicies', (value: any) => { value.SecurityGroupPolicySet.Ingress[0].ServiceTemplate = { ServiceId: 'ppm-external' }; return value; }],
  ['DescribeNetworkAcls', (value: any) => { value.NetworkAclSet[0].SubnetSet[0].SubnetId = 'subnet-foreign'; return value; }],
  ['DescribeNetworkAcls', (value: any) => { value.NetworkAclSet[0].NetworkAclType = 'QUINTUPLE'; return value; }],
  ['DescribeAddresses', (value: any) => { value.AddressSet[0].InstanceId = 'nat-foreign'; return value; }],
  ['DescribeNatGateways', (value: any) => { value.NatGatewaySet[0].PublicIpAddressSet[0].AddressId = 'eip-foreign'; return value; }],
  ['DescribeNatGateways', (value: any) => { value.NatGatewaySet[0].SecurityGroupSet = ['sg-foreign']; return value; }],
  ['DescribeNatGatewayDestinationIpPortTranslationNatRules', (value: any) => { value.NatGatewayDestinationIpPortTranslationNatRuleSet[0].PrivateIpAddress = '10.99.1.1'; return value; }],
  ['DescribeNatGatewaySourceIpTranslationNatRules', (value: any) => { value.SourceIpTranslationNatRuleSet[0].ResourceId = 'subnet-foreign'; return value; }],
] as const)('fails closed for malformed or external %s evidence', async (action, change) => {
  const s = fixture(); s.changes.set(action, change); await expect(s.service.get(range as never, user)).rejects.toThrow('diagnostics');
});

it('rejects changing attachment between discovery and exact-ID read', async () => {
  const s = fixture(); s.changes.set('DescribeNetworkInterfaces', (value, body) => { if (body.NetworkInterfaceIds) value.NetworkInterfaceSet[1].Attachment.DeviceIndex = 2; return value; });
  await expect(s.service.get(range as never, user)).rejects.toThrow('attachment mismatch');
});

it('follows complete documented route pagination with exact frozen filters', async () => {
  const s = fixture(); s.changes.set('DescribeRoutes', (value, body) => ({ ...value, TotalCount: 2, RouteSet: [{ ...value.RouteSet[0], RouteItemId: `rti-${body.Offset}` }] }));
  const result = await s.service.get(range as never, user); expect(result.routeTables[0].routeEntries).toHaveLength(2);
  expect(s.calls.filter(call => call.action === 'DescribeRoutes').map(call => call.body)).toEqual([0,1].map(Offset => ({ Offset, Limit: 100, Filters: [{ Name: 'route-table-id', Values: ['rtb-owned'] }, { Name: 'vpc-id', Values: ['vpc-owned'] }] })));
});

it.each([0,14915,Number.MAX_SAFE_INTEGER,'rti-hj3he929'])('normalizes only valid numeric route IDs while preserving documented strings: %s', async id => {
  const s=fixture(); s.changes.set('DescribeRoutes',value=>{value.RouteSet[0].RouteItemId=id;return value;});
  const result=await s.service.get(range as never,user);
  expect(result.routeTables[0].routeEntries[0]).toMatchObject({routeEntryId:String(id)});
  expect(s.calls.filter(call=>call.action==='DescribeRoutes')[0].body.Filters).toEqual([{Name:'route-table-id',Values:['rtb-owned']},{Name:'vpc-id',Values:['vpc-owned']}]);
});

it.each([-1,1.5,Number.MAX_SAFE_INTEGER+1,NaN,Infinity,null,{},[],true,''])('fails closed for malformed RouteItemId %s', async id => {
  const s=fixture(); s.changes.set('DescribeRoutes',value=>{value.RouteSet[0].RouteItemId=id;return value;});
  await expect(s.service.get(range as never,user)).rejects.toThrow('DescribeRoutes');
});

it('rejects duplicate route identities across numeric and string representations',async()=>{
  const s=fixture();s.changes.set('DescribeRoutes',(value,body)=>({...value,TotalCount:2,RouteSet:[{...value.RouteSet[0],RouteItemId:body.Offset?'14915':14915}]}));
  await expect(s.service.get(range as never,user)).rejects.toThrow('duplicate identity across pages');
});

it.each(['RouteItemId','GatewayType'])('reports the fixed %s field and type without returning raw cloud values',async field=>{
  const s=fixture();s.changes.set('DescribeRoutes',value=>{value.RouteSet[0][field]=null;return value;});
  await expect(s.service.get(range as never,user)).rejects.toThrow(`DescribeRoutes.${field}: malformed field;present=false;type=null`);
});

it('does not leak malformed cloud text in its field diagnostics',async()=>{
  const s=fixture();s.changes.set('DescribeRoutes',value=>{value.RouteSet[0].GatewayType='PRIVATE-DO-NOT-EMIT\n';return value;});
  try { await s.service.get(range as never,user);throw new Error('expected failure'); }
  catch(error){expect(String(error)).toContain('DescribeRoutes.GatewayType: malformed field;present=true;type=string');expect(String(error)).not.toContain('PRIVATE-DO-NOT-EMIT');}
});

it('uses a uniquely matching independent owned-table string enum for numeric GatewayType without guessing a global map',async()=>{
  const s=fixture();s.changes.set('DescribeRoutes',value=>{value.RouteSet[0].GatewayType=913;return value;});
  const result=await s.service.get(range as never,user);
  expect(result.routeTables[0].routeEntries[0].nextHops[0]).toMatchObject({nextHopType:'NAT',providerNumericType:913,nextHopId:'nat-owned'});
  expect(s.calls.filter(call=>call.action==='DescribeRouteTables')[0].body.RouteTableIds).toEqual(['rtb-owned']);
});

it.each(['RouteItemId','RouteTableId','DestinationCidrBlock','DestinationIpv6CidrBlock','GatewayId','Enabled','duplicate','missing','both-numeric','unknown-enum'])('rejects numeric gateway when independent native proof differs: %s',async fault=>{
  const s=fixture();s.changes.set('DescribeRoutes',value=>{value.RouteSet[0].GatewayType=913;return value;});
  s.changes.set('DescribeRouteTables',value=>{
    const table=value.RouteTableSet[0];const row=table.RouteSet[0];
    if(fault==='duplicate')table.RouteSet.push({...row});
    else if(fault==='missing')delete table.RouteSet;
    else if(fault==='both-numeric')row.GatewayType=913;
    else if(fault==='unknown-enum')row.GatewayType='UNKNOWN_ENUM';
    else row[fault]=fault==='Enabled'?false:fault==='DestinationCidrBlock'?'10.0.99.0/24':fault==='DestinationIpv6CidrBlock'?'fd00::/64':'foreign';
    return value;
  });
  await expect(s.service.get(range as never,user)).rejects.toThrow(/GatewayType|DescribeRouteTables.RouteSet/);
});

it.each([-1,1.5,Number.MAX_SAFE_INTEGER+1,NaN,Infinity,'UNKNOWN_ENUM'])('rejects unsupported gateway input %s without a text cast',async invalid=>{
  const s=fixture();s.changes.set('DescribeRoutes',value=>{value.RouteSet[0].GatewayType=invalid;return value;});
  await expect(s.service.get(range as never,user)).rejects.toThrow('DescribeRoutes.GatewayType');
});

it.each(['duplicate','changing','empty','missing'])('rejects %s route pages without returning a successful partial diagnosis', async fault => {
  const s = fixture(); s.changes.set('DescribeRoutes', (value, body) => {
    if (fault === 'missing') return { TotalCount: 1 };
    return { ...value, TotalCount: fault === 'changing' && body.Offset ? 3 : 2,
      RouteSet: fault === 'empty' ? [] : [{ ...value.RouteSet[0], RouteItemId: fault === 'duplicate' ? 'rti-same' : `rti-${body.Offset}` }] };
  });
  await expect(s.service.get(range as never, user)).rejects.toThrow('diagnostics');
});

it('sanitizes cloud business errors and never dispatches any Aliyun or write API', async () => {
  const s = fixture(); s.changes.set('DescribeInstances', () => ({ Error: { Code: 'UnauthorizedOperation', Message: account.accessKeySecret } }));
  try { await s.service.get(range as never, user); throw new Error('expected failure'); } catch (error) { expect(String(error)).not.toContain(account.accessKeySecret); expect(String(error)).toContain('DescribeInstances: cloud query rejected (UnauthorizedOperation)'); }
  expect(s.calls.every(call => /^(Describe|GetCallerIdentity)/.test(call.action) && !call.url.includes('aliyun'))).toBe(true);
});

it('accepts empty SDK template structs and refuses to infer missing ACL priority from array position', async () => {
  const s = fixture(); s.changes.set('DescribeSecurityGroupPolicies', value => {
    value.SecurityGroupPolicySet.Ingress[0].ServiceTemplate = { ServiceId: '', ServiceGroupId: null };
    value.SecurityGroupPolicySet.Ingress[0].AddressTemplate = {}; return value;
  });
  s.changes.set('DescribeNetworkAcls', value => { delete value.NetworkAclSet[0].IngressEntries[0].Priority; return value; });
  const result = await s.service.get(range as never, user);
  expect(result.networkAcls[0].inboundRules[0]).toMatchObject({ evaluationOrder: null, responsePosition: 1 });
});

it.each(['association-vpc','acl-vpc','both-vpc'])('accepts partial ACL %s only through separately verified native subnet binding',async missing=>{
  const s=fixture();s.changes.set('DescribeNetworkAcls',value=>{
    const acl=value.NetworkAclSet[0];
    if(missing!=='acl-vpc')acl.SubnetSet=[{SubnetId:'subnet-inner',SubnetName:'Inner'}];
    if(missing!=='association-vpc')delete acl.VpcId;
    return value;
  });
  const result=await s.service.get(range as never,user);
  expect(result.networkAcls[0]).toMatchObject({networkAclId:'acl-inner',vswitchIds:['subnet-inner']});
  expect(s.calls.some(call=>call.action==='DescribeSubnets'&&call.body.SubnetIds.includes('subnet-inner'))).toBe(true);
});

it.each(['foreign-acl-vpc','foreign-association-vpc','foreign-native-subnet-vpc','different-native-acl','unknown-subnet','duplicate-subnet','missing-associations','missing-vpc-without-associations'])('keeps ACL scope proof failed for %s',async fault=>{
  const s=fixture();s.changes.set('DescribeNetworkAcls',value=>{
    const acl=value.NetworkAclSet[0];
    if(fault==='foreign-acl-vpc')acl.VpcId='vpc-foreign';
    if(fault==='foreign-association-vpc')acl.SubnetSet[0].VpcId='vpc-foreign';
    if(fault==='unknown-subnet')acl.SubnetSet=[{SubnetId:'subnet-foreign'}];
    if(fault==='duplicate-subnet')acl.SubnetSet.push({...acl.SubnetSet[0]});
    if(fault==='missing-associations')delete acl.SubnetSet;
    if(fault==='missing-vpc-without-associations'){delete acl.VpcId;acl.SubnetSet=[];}
    return value;
  });
  if(fault==='foreign-native-subnet-vpc')s.changes.set('DescribeSubnets',value=>{value.SubnetSet[1].VpcId='vpc-foreign';return value;});
  if(fault==='different-native-acl'||fault==='missing-vpc-without-associations')s.changes.set('DescribeSubnets',value=>{value.SubnetSet[1].NetworkAclId='';return value;});
  await expect(s.service.get(range as never,user)).rejects.toThrow(/DescribeNetworkAcls|DescribeSubnets/);
});

it('represents explicit empty ACL arrays but never defaults missing rule collections to empty',async()=>{
  const s=fixture();s.changes.set('DescribeNetworkAcls',value=>{value.NetworkAclSet[0].IngressEntries=[];value.NetworkAclSet[0].EgressEntries=[];return value;});
  const result=await s.service.get(range as never,user);
  expect(result.networkAcls[0]).toMatchObject({inboundRules:[],outboundRules:[]});
  s.changes.set('DescribeNetworkAcls',value=>{delete value.NetworkAclSet[0].IngressEntries;return value;});
  await expect(s.service.get(range as never,user)).rejects.toThrow('DescribeNetworkAcls.IngressEntries');
});
});

describe('tencent-range-detached-worker', () => {
afterEach(() => jest.restoreAllMocks());

it('completes a detached Tencent range, destroys in its frozen account and retains the seven released fee identities', async () => {
  const repository = createMemoryAdminRepository();
  const account = { provider: 'tencent_cloud' as const, cloudAccountContextId: 'source-context', accountUid: '100000000001', accountUidResolved: true,
    defaultRegion: 'ap-shanghai', defaultZoneId: 'ap-shanghai-2', accessKeyId: 'fixture-key', accessKeySecret: 'fixture-secret', imageImportBucket: '' };
  const template = await repository.createRangeTemplate({ name: 'Detached Tencent range', slug: 'detached-tencent', version: 'v1', cloudProvider: 'tencent_cloud',
    modulePathOrRef: 'infra/opentofu/modules/tencentcloud-enterprise-range', topologySpec: { vpcCidr: '10.0.0.0/16',
      networkZones: [{ key: 'dmz', name: 'DMZ', purpose: 'entry', cidr: '10.0.1.0/24' }],
      hosts: [{ key: 'entry', name: 'Entry', zoneKey: 'dmz', role: 'entry', privateIp: '10.0.1.10' }, { key: 'internal', name: 'Internal', zoneKey: 'dmz', role: 'server', privateIp: '10.0.1.20' }],
      publicEntry: { hostKey: 'entry', protocols: [{ protocol: 'ssh', port: 22 }] } } });
  const original = await repository.createRangeInstance({ name: 'Detached fixture', instanceMode: 'range', cloudProvider: 'tencent_cloud', ownerUserId: 'alice',
    templateId: template.id, status: 'pending_create', allocatedCidr: '10.0.0.0/16' });
  const createJob = await repository.createProvisionJob({ rangeInstanceId: original.id, jobType: 'create', triggeredBy: 'alice' });
  await repository.updateRangeInstance(original.id, { lastJobId: createJob.id });
  const summary = { mode: 'opentofu' as const, hostIds: { entry: 'ins-entry', internal: 'ins-internal' }, systemDiskIds: { entry: 'disk-entry', internal: 'disk-internal' },
    natGatewayIds: { shared: 'nat-owned' }, eipAllocationIds: { snat: 'eip-snat', dnat: 'eip-dnat' } };
  let present = true;
  const selected = { value: account };
  const system = { getExecutionAccountContext: jest.fn(async (options?: { cloudAccountContextId?: string | null }) => {
    if (options) { expect(options.cloudAccountContextId).toBe(account.cloudAccountContextId); return account; }
    return selected.value;
  }) };
  const provisioner = { mode: 'opentofu' as const,
    create: jest.fn(async (input: any) => {
      await input.onApplyStart();
      expect(input.billingTags).toMatchObject({ CloudProvider: 'tencent_cloud', PlatformCreateJobId: createJob.id, CloudAccountUid: account.accountUid });
      expect(await repository.getRangeInstanceById(original.id)).toMatchObject({ resourceSummary: { creationAttempted: true, executionContext: { provider: 'tencent_cloud' } } });
      expect(original.resourceSummary).toBeNull();
      return { accessEntry: { hostRole: 'entry', publicIp: '203.0.113.1', privateIp: '10.0.1.10', ssh: null }, resourceSummary: summary };
    }),
    inspectResources: jest.fn(async () => summary),
    destroy: jest.fn(async (input: any) => { expect(input.runtimeConfig).toEqual(account); present = false; }),
  };
  const queries = jest.spyOn(cloud, 'describeTencentResourceInventory').mockImplementation(async (context, kind, query: any) => {
    expect(context).toMatchObject(account);
    if (kind === 'disk' && query.instanceId && present) return [{ id: query.instanceId === 'ins-entry' ? 'disk-entry' : 'disk-internal',
      tags: {}, instanceId: query.instanceId, diskUsage: 'SYSTEM_DISK', deleteWithInstance: true, shared: false }] as any;
    return [];
  });
  jest.spyOn(rpc, 'requestTencentCloud').mockImplementation(async input => {
    if (input.action !== 'DescribeDisks') throw new Error('Unexpected synthetic cloud query');
    const hostId = (input.parameters as any).Filters?.find((filter: any) => filter.Name === 'instance-id')?.Values[0];
    return { RequestId: 'fixture-disk-request', TotalCount: present ? 1 : 0, DiskSet: present ? [{ DiskId: hostId === 'ins-entry' ? 'disk-entry' : 'disk-internal',
      InstanceId: hostId, DiskUsage: 'SYSTEM_DISK', DeleteWithInstance: true, Shareable: false, DiskChargeType: 'POSTPAID_BY_HOUR' }] : [] } as any;
  });
  const worker = new ProvisioningWorkerService(repository, provisioner as any, system as any);
  await worker.process(createJob.id);
  expect(await repository.getProvisionJobById(createJob.id)).toMatchObject({ status: 'succeeded', errorSummary: null });
  expect(await repository.getRangeInstanceById(original.id)).toMatchObject({ status: 'running', resourceSummary: { ...summary,
    executionContext: { provider: account.provider, cloudAccountContextId: account.cloudAccountContextId, cloudAccountUid: account.accountUid, regionId: account.defaultRegion, zoneId: account.defaultZoneId } } });
  const createdRows = await repository.listBillingLedgerResources({ rangeInstanceId: original.id });
  expect(createdRows).toHaveLength(7);
  expect(createdRows.every(row => row.cloudProvider === 'tencent_cloud' && row.ownerUserId === 'alice' && row.sourceProvisionJobId === createJob.id && !row.releasedAt)).toBe(true);
  const creationInventory = (await repository.listProvisionJobStepLogs(createJob.id)).filter(log => log.stepName === 'platform_billing_creation_inventory');
  expect(creationInventory.length).toBeGreaterThan(0);
  selected.value = { ...account, cloudAccountContextId: 'other-context', accountUid: '200000000001' };
  const destroyJob = await repository.createProvisionJob({ rangeInstanceId: original.id, jobType: 'destroy', triggeredBy: 'alice' });
  await repository.updateRangeInstance(original.id, { status: 'pending_destroy', lastJobId: destroyJob.id });
  await worker.process(destroyJob.id);
  expect((await repository.getProvisionJobById(destroyJob.id))?.status).toBe('succeeded');
  const destroyed = await repository.getRangeInstanceById(original.id);
  expect(destroyed?.status).toBe('destroyed');
  expect(destroyed?.resourceSummary).toEqual({ mode: 'opentofu', creationAttempted: false,
    executionContext: { provider: account.provider, cloudAccountContextId: account.cloudAccountContextId,
      cloudAccountUid: account.accountUid, regionId: account.defaultRegion, zoneId: account.defaultZoneId } });
  const released = await repository.listBillingLedgerResources({ rangeInstanceId: original.id });
  expect(released.map(row => row.id)).toEqual(createdRows.map(row => row.id));
  expect(released.every(row => row.releasedAt)).toBe(true);
  expect(await repository.listProvisionJobStepLogs(createJob.id)).toEqual(expect.arrayContaining(creationInventory));
  expect(queries.mock.calls.some(([, kind, query]) => kind === 'nat' && query.ids?.includes('nat-owned'))).toBe(true);
  expect(queries.mock.calls.some(([, kind, query]) => kind === 'eip' && query.ids?.includes('eip-dnat'))).toBe(true);
});

it('keeps the original execution identity for retired Tencent IDs and never guesses it from a replacement snapshot', async () => {
  const context = { provider: 'tencent_cloud' as const, cloudAccountContextId: 'source-context', cloudAccountUid: '100000000001', regionId: 'ap-shanghai', zoneId: 'ap-shanghai-2' };
  const account = { provider: context.provider, cloudAccountContextId: context.cloudAccountContextId, accountUid: context.cloudAccountUid, accountUidResolved: true,
    defaultRegion: context.regionId, defaultZoneId: context.zoneId, accessKeyId: 'fixture-key', accessKeySecret: 'fixture-secret', imageImportBucket: '' };
  const before = { mode: 'opentofu' as const, executionContext: context, hostIds: { entry: 'ins-retired' }, systemDiskIds: { entry: 'disk-retired' },
    eipAllocationIds: { entry: 'eip-retired' }, natGatewayIds: { shared: 'nat-retired' } };
  const replacement = { mode: 'opentofu' as const, executionContext: { ...context, cloudAccountContextId: 'other-context' }, hostIds: { entry: 'ins-new' } };
  const retired = retiredResourceInventory(before, replacement)!;
  expect(retired.executionContext).toEqual(context);
  const queries = jest.spyOn(cloud, 'describeTencentResourceInventory').mockResolvedValue([]);
  const worker = new ProvisioningWorkerService({} as any, {} as any, {} as any) as any;
  await expect(worker.findResidualCloudResources(retired, account)).resolves.toEqual([]);
  expect(queries.mock.calls.map(([, kind]) => kind).sort()).toEqual(['disk', 'ecs', 'eip', 'nat']);
  const unbound = retiredResourceInventory({ ...before, executionContext: undefined }, replacement)!;
  expect(unbound.executionContext).toBeUndefined();
  queries.mockClear();
  await expect(worker.findResidualCloudResources(unbound, account)).rejects.toThrow('frozen execution identity');
  expect(queries).not.toHaveBeenCalled();
  await expect(worker.findResidualCloudResources({ mode: 'opentofu', executionContext: context, retiredResources: unbound }, account)).rejects.toThrow('original frozen execution identity');
  expect(queries).not.toHaveBeenCalled();
});
});

describe('tencent-range-renderer', () => {
const account = { provider: 'tencent_cloud' as const, accountUid: '100000000001', cloudAccountContextId: 'context-a', defaultRegion: 'ap-shanghai', defaultZoneId: 'ap-shanghai-2', accessKeyId: 'fake', accessKeySecret: 'fake' };

function input() {
  const plan = { resourceNamePrefix: 'range-fixture', network: { vpcCidr: '10.0.0.0/16', secondaryVpcCidrs: ['172.16.0.0/16','192.168.0.0/16'] }, entryHostKey: 'entry',
    networkZones: [{ key: 'dmz', name: 'DMZ', cidr: '10.0.1.0/24' }], hostDefinitions: [{ key: 'entry', name: 'Entry', hostName: 'entry', zoneKey: 'dmz', privateIp: '10.0.1.10' }],
    hostNetworkInterfaces: [{ hostKey: 'entry', interfaces: [{ deviceIndex: 0, zoneKey: 'dmz', privateIp: '10.0.1.10' },{ deviceIndex: 1, zoneKey: 'dmz', privateIp: '10.0.1.20', secondaryIps: ['10.0.1.21'] }] }],
    natGateways: [{ key: 'nat', name: 'NAT', zoneKey: 'dmz' }], eipDefinitions: [{ key: 'eip', name: 'EIP', bindTargetType: 'nat_gateway', bindTargetKey: 'nat', bandwidthMbps: 10 }],
    snatEntries: [{ key: 'snat', natGatewayKey: 'nat', sourceZoneKey: 'dmz', eipKey: 'eip' }], dnatEntries: [{ key: 'http', natGatewayKey: 'nat', eipKey: 'eip', backendHostKey: 'entry', externalPort: 80, internalPort: 80, protocol: 'tcp' }],
    securityGroupRules: [{ key: 'http', name: 'HTTP', targetHostKey: 'entry', direction: 'ingress', policy: 'accept', protocol: 'tcp', portRange: '80/80', sourceCidr: '0.0.0.0/0', priority: 10 }], aclDefinitions: [], bootstrapScripts: [] } as unknown as EnterpriseProvisionPlan;
  return { plan, rangeInstanceId: 'range-a', account, hostInstanceTypes: { entry: { instanceType: 'S5.MEDIUM4', cpu: 2 } }, hostImageIds: { entry: 'img-fixture' }, hostPasswords: { entry: 'FixturePassword123!' }, tags: { PlatformCreateJobId: 'job-a', PlatformScope: 'user', PlatformUserId: 'owner-a' }, expiresAt: '2100-01-01T00:00:00Z' };
}

afterEach(() => jest.restoreAllMocks());

it('retains frozen range identity, deterministic intent, NIC rules and atomic expiry', () => {
  const request = input(); const vars = renderTencentRangeVariables(request);
  expect(vars.hosts[0]).toMatchObject({ terminate_at: '2100-01-01T00:05:00Z', private_ip: '10.0.1.10', creation_intent_id: expect.stringMatching(/^[0-9a-f]{32}$/) });
  expect(vars.network_interfaces[1]).toMatchObject({ device_index: 1, secondary_ips: ['10.0.1.21'] });
  expect(vars.security_group_rules[0]).toMatchObject({ action: 'ACCEPT', protocol: 'TCP', port: '80', host_key: 'entry' });
  expect(vars.tags).toMatchObject({ CloudProvider: 'tencent_cloud', CloudAccountUid: '100000000001', CloudAccountContextId: 'context-a' });
  expect(renderTencentRangeVariables(request)).toEqual(vars);
  expect(JSON.stringify(vars.hosts)).not.toContain('FixturePassword');
  const changed = { ...request, hostImageIds: { entry: 'img-other' } };
  expect(renderTencentRangeVariables(changed).hosts[0].creation_intent_id).not.toBe(vars.hosts[0].creation_intent_id);
  expect(renderTencentRangeVariables({ ...request, tags: { ...request.tags, PlatformCreateJobId: 'new-generation' } }).hosts[0].creation_intent_id)
    .not.toBe(vars.hosts[0].creation_intent_id);
});

it.each([1,2,4,6,8,12,14,64])('uses documented ENI capacity for %d vCPUs', cpu => expect(tencentNicCapacity(cpu).nics).toBeGreaterThanOrEqual(2));

it.each(['tcp', 'udp', 'TcP'])('renders a single numeric %s port without a same-endpoint interval for SG and ACL', protocol => {
  const request = input();
  request.plan.securityGroupRules[0].protocol = protocol;
  request.plan.securityGroupRules[0].portRange = '8080/8080';
  const { targetHostKey: _host, targetDeviceIndex: _device, ...rule } = request.plan.securityGroupRules[0];
  request.plan.aclDefinitions = [{ ...rule, zoneKey: 'dmz', direction: 'inbound' }];
  const vars = renderTencentRangeVariables(request);
  expect(vars.security_group_rules[0]).toMatchObject({ protocol: protocol.toUpperCase(), port: '8080' });
  expect(vars.acls[0]).toMatchObject({ protocol: protocol.toUpperCase(), port: '8080' });
  request.plan.securityGroupRules[0].portRange = '8080/8090';
  expect(renderTencentRangeVariables(request).security_group_rules[0].port).toBe('8080-8090');
});

it.each(['0/0', '65536/65536', '8081/8080'])('rejects invalid port interval %s before rendering network resources', portRange => {
  const request = input(); request.plan.securityGroupRules[0].portRange = portRange;
  expect(() => renderTencentRangeVariables(request)).toThrow('invalid port range');
});

it.each(['all', 'icmp', 'tcp'])('renders provider-compatible ACL all ports and stable descriptions for %s', protocol => {
  const request = input();
  const rule = { key: 'all-out', name: 'allow all egress', direction: 'egress' as const, policy: 'accept' as const, protocol, portRange: '-1/-1', sourceCidr: '0.0.0.0/0', priority: 10 };
  request.plan.aclDefinitions = [{ ...rule, direction: 'outbound', zoneKey: 'dmz' }];
  request.plan.securityGroupRules = [{ ...rule, targetHostKey: 'entry' }];
  const vars = renderTencentRangeVariables(request);
  expect(vars.acls[0]).toMatchObject({ port: 'ALL', protocol: protocol.toUpperCase(), description: 'ALLOW ALL EGRESS' });
  expect(vars.security_group_rules[0]).toMatchObject({ port: 'all', protocol: protocol.toUpperCase(), description: 'allow all egress' });
});

it('rejects excessive NICs, unknown quota, mixed bootstrap and missing expiry before rendering', () => {
  const request = input(); request.plan.hostNetworkInterfaces[0].interfaces = Array.from({ length: 5 },(_,index) => ({ deviceIndex: index, zoneKey: 'dmz', privateIp: `10.0.1.${10+index}` }));
  expect(() => renderTencentRangeVariables(request)).toThrow('capacity');
  expect(() => tencentNicCapacity(5)).toThrow('not documented');
  expect(() => renderTencentRangeVariables({ ...input(), expiresAt: '' })).toThrow('expiry');
  const scripts = input(); scripts.plan.bootstrapScripts = [{ key: 'one', name: '', type: 'shell', content: '#!/bin/sh', targetHostKeys: ['entry'] },{ key: 'two', name: '', type: 'cloud-init', content: '#cloud-config', targetHostKeys: ['entry'] }];
  expect(() => renderTencentRangeVariables(scripts)).toThrow('mix');
});

it('selects only exact saleable CPU/RAM in the frozen zone and validates image completeness', async () => {
  const request = jest.spyOn(rpc,'requestTencentCloud').mockResolvedValueOnce({ InstanceTypeQuotaSet: [{ Zone: account.defaultZoneId, InstanceChargeType: 'POSTPAID_BY_HOUR', InstanceType: 'S5.MEDIUM4', Cpu: 2, Memory: 4, CpuType: 'Intel', Status: 'SELL' },{ Zone: account.defaultZoneId, InstanceChargeType: 'POSTPAID_BY_HOUR', InstanceType: 'S5.LARGE8', Cpu: 4, Memory: 8, CpuType: 'Intel', Status: 'SELL' }] } as any);
  expect(await selectTencentHostInstanceTypes(account,[{ key: 'entry', cpu: 2, memory: 4 }])).toEqual({ entry: { instanceType: 'S5.MEDIUM4', cpu: 2 } });
  expect(request.mock.calls[0][0]).toMatchObject({ parameters: { Filters: [{ Name: 'zone', Values: ['ap-shanghai-2'] },{ Name: 'instance-charge-type', Values: ['POSTPAID_BY_HOUR'] }] } });
  request.mockResolvedValueOnce({ TotalCount: 0, ImageSet: [] } as any);
  await expect(assertTencentImagesAvailable(account,['img-fixture'])).rejects.toThrow('disk metadata');
});

it.each([
  { ImageSize: 50, Architecture: 'x86_64', SnapshotSet: [] },
  { ImageSize: 20, Architecture: 'x86_64', SnapshotSet: null },
  { ImageSize: 20, Architecture: 'x86_64' },
  { ImageSize: 80, Architecture: 'x86_64', SnapshotSet: [{ DiskUsage: 'SYSTEM_DISK' }] },
])('uses official image size and snapshot fields for system-only images (%j)', async metadata => {
  jest.spyOn(rpc,'requestTencentCloud').mockResolvedValue({ TotalCount: 1, ImageSet: [{ ImageId: 'img-fixture', ImageState: 'NORMAL', ImageType: 'PUBLIC_IMAGE', ...metadata }] } as any);
  expect(await assertTencentImagesAvailable(account,['img-fixture'])).toEqual({ 'img-fixture': { minimumSystemDiskSize: metadata.ImageSize, architecture: 'x86_64' } });
});

it.each([
  { ImageSize: 50, Architecture: 'arm64', SnapshotSet: [] },
  { ImageSize: 80, Architecture: 'x86_64', SnapshotSet: [{ DiskUsage: 'SYSTEM_DISK' },{ DiskUsage: 'DATA_DISK' }] },
  { Architecture: 'x86_64', SnapshotSet: [] },
])('rejects unproven image architecture, minimum disk or implicit data disks (%j)', async metadata => {
  jest.spyOn(rpc,'requestTencentCloud').mockResolvedValue({ TotalCount: 1, ImageSet: [{ ImageId: 'img-fixture', ImageState: 'NORMAL', ImageType: 'PUBLIC_IMAGE', ...metadata }] } as any);
  await expect(assertTencentImagesAvailable(account,['img-fixture'])).rejects.toThrow('disk metadata');
});

it('rejects DNAT entry networks with SNAT disabled instead of silently enabling Tencent default egress', () => {
  const request = input(); request.plan.snatEntries = [];
  expect(() => renderTencentRangeVariables(request)).toThrow('explicitly enable SNAT');
});

it.each([
  [{ ImageType: 'PRIVATE_IMAGE', SnapshotSet: null }, 'SnapshotSet:private-null'],
  [{ ImageType: 'PRIVATE_IMAGE' }, 'SnapshotSet:missing'],
  [{ SnapshotSet: { private: 'never-include-this-value' } }, 'SnapshotSet:shape'],
  [{ SnapshotSet: [null] }, 'SnapshotSet:entry-shape'],
  [{ SnapshotSet: [{}] }, 'SnapshotSet:unknown-disk-usage'],
  [{ SnapshotSet: [{ DiskUsage: 'DATA_DISK' }] }, 'SnapshotSet:data-disk'],
  [{ ImageType: 'PRIVATE_IMAGE', SnapshotSet: [{ DiskUsage: 'SYSTEM_DISK' }, { DiskUsage: 'DATA_DISK' }] }, 'SnapshotSet:data-disk'],
  [{ ImageType: 'SHARED_IMAGE', SnapshotSet: null }, 'ImageType:unsupported'],
  [{ Architecture: null, SnapshotSet: null }, 'Architecture:unsupported'],
  [{ ImageSize: '20', SnapshotSet: null }, 'ImageSize:missing-or-invalid'],
  [{ ImageState: 'CREATING', SnapshotSet: null }, 'ImageState:not-normal'],
])('rejects unproven image fields with safe preflight classifications (%j)', async (fields, reason) => {
  jest.spyOn(rpc, 'requestTencentCloud').mockResolvedValue({ TotalCount: 1, ImageSet: [{ ImageId: 'img-fixture', ImageType: 'PUBLIC_IMAGE', ImageState: 'NORMAL', Architecture: 'x86_64', ImageSize: 20, ...fields }] } as any);
  const error = await assertTencentImagesAvailable(account, ['img-fixture']).catch(value => value);
  expect(error.getStatus()).toBe(409);
  expect(error.message).toContain(reason);
  expect(error.message).not.toContain('never-include-this-value');
});

it('requires explicit system-only snapshot usage for private images', async () => {
  jest.spyOn(rpc, 'requestTencentCloud').mockResolvedValue({ TotalCount: 1, ImageSet: [{ ImageId: 'img-fixture', ImageType: 'PRIVATE_IMAGE', ImageState: 'NORMAL', Architecture: 'x86_64', ImageSize: 40, SnapshotSet: [{ DiskUsage: 'SYSTEM_DISK' }] }] } as any);
  expect(await assertTencentImagesAvailable(account, ['img-fixture'])).toEqual({ 'img-fixture': { minimumSystemDiskSize: 40, architecture: 'x86_64' } });
});

it('renders exact secondary NIC DNAT and per-host system disk overrides', () => {
  const request = input();
  request.plan.dnatEntries[0] = { ...request.plan.dnatEntries[0], backendPrivateIp: '10.0.1.20', backendZoneKey: 'dmz' };
  const vars = renderTencentRangeVariables({ ...request, systemDiskSize: 50, hostSystemDiskSizes: { entry: 80 } });
  expect(vars.hosts[0].system_disk_size).toBe(80);
  expect(vars.dnat_entries[0]).toMatchObject({ host_key: 'entry', private_ip: '10.0.1.20' });
});

it('permits pure private topology without manufacturing a public entry or NAT resource', () => {
  const request = input();
  request.plan.natGateways = []; request.plan.eipDefinitions = []; request.plan.snatEntries = []; request.plan.dnatEntries = [];
  const vars = renderTencentRangeVariables(request);
  expect(vars.entry_host_key).toBe('entry');
  expect(vars.nat_gateways).toEqual([]); expect(vars.eips).toEqual([]); expect(vars.dnat_entries).toEqual([]);
});

it('checks SNAT on the mapped NIC zone rather than the primary NIC zone', () => {
  const request = input();
  request.plan.networkZones.push({ key: 'secondary', name: 'Secondary', cidr: '172.16.1.0/24', purpose: 'internal', isPublicEntry: true });
  request.plan.hostNetworkInterfaces[0].interfaces[1] = { deviceIndex: 1, zoneKey: 'secondary', privateIp: '172.16.1.20' };
  request.plan.dnatEntries[0] = { ...request.plan.dnatEntries[0], backendPrivateIp: '172.16.1.20', backendZoneKey: 'secondary' };
  expect(() => renderTencentRangeVariables(request)).toThrow('explicitly enable SNAT');
  request.plan.snatEntries[0].sourceZoneKey = 'secondary';
  expect(renderTencentRangeVariables(request).dnat_entries[0].private_ip).toBe('172.16.1.20');
});

it('rejects DNAT addresses that do not belong to the selected host NIC', () => {
  const request = input();
  request.plan.dnatEntries[0].backendPrivateIp = '10.0.1.99';
  expect(() => renderTencentRangeVariables(request)).toThrow('owned host NIC');
});
});

describe('tencent-untracked-nat-recovery', () => {
const account = { provider: 'tencent_cloud' as const, accountUid: '100000000001', accountUidResolved: true, cloudAccountContextId: 'context-a', defaultRegion: 'ap-shanghai', defaultZoneId: 'ap-shanghai-2', accessKeyId: 'fake', accessKeySecret: 'fake', imageImportBucket: '' };

const tags = { CloudProvider: 'tencent_cloud', PlatformManaged: 'true', CreatedBy: 'cyber-range-platform', PlatformScope: 'user', PlatformUserId: 'owner-a', CloudAccountUid: account.accountUid, CloudAccountContextId: account.cloudAccountContextId, RangeInstanceId: 'range-a', PlatformCreateJobId: 'source-job' };

const intent = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

let root: string;

beforeEach(async () => { root = await fs.mkdtemp(path.join(os.tmpdir(),'tencent-nat-recover-')); });

afterEach(async () => { jest.restoreAllMocks(); await fs.rm(root,{recursive:true,force:true}); });

async function fixture() {
  const dir = path.join(root,'range-a'); await fs.mkdir(dir);
  const natAddress = 'module.range.tencentcloud_nat_gateway.shared["shared"]';
  const state: any = { version: 4, lineage: 'source-lineage', serial: 1, resources: [
    { mode: 'managed', module: 'module.range', type: 'tencentcloud_vpc', name: 'range', instances: [{ attributes: { id: 'vpc-fixture', tags } }] },
    { mode: 'managed', module: 'module.range', type: 'tencentcloud_eip', name: 'range', instances: [{ index_key: 'snat', attributes: { id: 'eip-fixture', client_token: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', name: 'range-fixture-bbbbbbbbbbbbbbbb', tags: { ...tags, CreationIntentId: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' } } }] },
  ] };
  await fs.writeFile(path.join(dir,'terraform.tfstate'),JSON.stringify(state));
  await fs.writeFile(path.join(dir,'tencent-range-identity.json'),JSON.stringify({ provider: account.provider, cloudAccountContextId: account.cloudAccountContextId, cloudAccountUid: account.accountUid, regionId: account.defaultRegion, zoneId: account.defaultZoneId, rangeInstanceId: 'range-a' }));
  await fs.writeFile(path.join(dir,'.range-apply-started'),JSON.stringify({ version: 1, addresses: [natAddress], createAddresses: [natAddress], priorIds: {}, priorLineage: null, submittedAt: new Date().toISOString(), sourceProvisionJobId: 'source-job' }));
  await fs.writeFile(path.join(dir,'range.auto.tfvars.json'),JSON.stringify({ resource_name_prefix: 'range-fixture', range_instance_id: 'range-a', region: account.defaultRegion, zone_id: account.defaultZoneId,
    tags, eips: [{ key: 'snat', creation_intent_id: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', bandwidth: 10 }], nat_gateways: [{ key: 'shared', creation_intent_id: intent }] }));
  const order: string[] = [];
  const runner = { init: jest.fn(async () => { order.push('init'); return {}; }), importResource: jest.fn(async (input: any) => {
    order.push('import'); state.serial++;
    state.resources.push({ mode: 'managed', module: 'module.range', type: 'tencentcloud_nat_gateway', name: 'shared', instances: [{ index_key: 'shared', attributes: { id: input.resourceId, tags: { ...tags, CreationIntentId: intent } } }] });
    await fs.writeFile(path.join(dir,'terraform.tfstate'),JSON.stringify(state)); return {};
  }), apply: jest.fn() };
  const provisioner = new OpenTofuRangeProvisioner({ projectRootDir: path.resolve(__dirname, '../../..'), workspacesRootDir: root, runner: runner as any, env: { TENCENTCLOUD_PROVIDER_ZIP_PATH:'', TENCENTCLOUD_PROVIDER_UNPACKED_MIRROR_ROOT:'' } });
  const candidate: any = { id: 'nat-fixture', kind: 'nat', tags: { ...tags, CreationIntentId: intent }, name: `range-fixture-${intent.slice(0,16)}`, vpcId:'vpc-fixture', natProductVersion: 2, bandwidth: 5000, maxConcurrent: 2000000, publicIpAddresses:['203.0.113.1'] };
  const originalEip = {id:'eip-fixture',tags:{...tags,CreationIntentId:'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'},name:'range-fixture-bbbbbbbbbbbbbbbb',bandwidth:10,publicIp:'203.0.113.1'};
  const query = jest.spyOn(cloud,'describeTencentResourceInventory').mockImplementation(async (_account,kind) => kind === 'vpc' ? [{ id:'vpc-fixture',tags }] as any : kind === 'eip' ? [originalEip] as any : [candidate]);
  const persist = jest.fn(async () => { order.push('persist'); });
  const assertCurrent = jest.fn(async () => {});
  const assertRecoverySourceJob = jest.fn(async (id: string) => { if (!['source-job','update-job'].includes(id)) throw new Error('unproven source job'); });
  const input = { rangeInstanceId:'range-a', templateModulePath:'infra/opentofu/modules/tencentcloud-enterprise-range', allocatedCidr:null, runtimeConfig: account, assertRecoverySourceJob, assertRecoveryClaim: assertCurrent,
    knownResourceSummary: { mode:'opentofu' as const,vpcId:'vpc-fixture',eipAllocationIds:{snat:'eip-fixture'},executionContext:{provider:'tencent_cloud' as const,cloudAccountUid:account.accountUid,cloudAccountContextId:account.cloudAccountContextId,regionId:account.defaultRegion,zoneId:account.defaultZoneId} } };
  return { provisioner,runner,candidate,query,persist,assertCurrent,input,dir,order,originalEip };
}

it('discovers the exact atomically tagged submitted NAT and persists fee evidence before original-workspace import', async () => {
  const test = await fixture();
  await test.provisioner.recoverUntrackedResources(test.input,test.assertCurrent,test.persist);
  expect(test.order).toEqual(['persist','init','import']);
  expect(test.persist).toHaveBeenCalledWith(expect.objectContaining({ natGatewayIds: { shared:'nat-fixture' } }),'source-job');
  expect(test.runner.importResource).toHaveBeenCalledWith(expect.objectContaining({ address:'module.range.tencentcloud_nat_gateway.shared["shared"]',resourceId:'nat-fixture' }));
  expect(test.runner.apply).not.toHaveBeenCalled();
  expect(await fs.stat(path.join(test.dir,'.range-apply-started'))).toBeDefined();
});

it.each(['foreign-lineage','rewound-serial'])('blocks %s before any Tencent discovery, persistence or import',async scenario=>{
  const test=await fixture();const file=path.join(test.dir,'.range-apply-started');
  const pending=JSON.parse(await fs.readFile(file,'utf8'));
  Object.assign(pending,{priorLineage:scenario==='foreign-lineage'?'foreign':'source-lineage',priorSerial:scenario==='rewound-serial'?2:1});
  await fs.writeFile(file,JSON.stringify(pending));
  await expect(test.provisioner.recoverUntrackedResources(test.input,test.assertCurrent,test.persist)).rejects.toThrow('ancestor state');
  expect(test.query).not.toHaveBeenCalled();expect(test.persist).not.toHaveBeenCalled();expect(test.runner.importResource).not.toHaveBeenCalled();
  expect(JSON.parse(await fs.readFile(file,'utf8'))).toEqual(pending);
});

it('records the original partial-create billing source even when all submitted NAT and EIP identities already reached state', async () => {
  const test = await fixture();
  const statePath = path.join(test.dir, 'terraform.tfstate');
  const state = JSON.parse(await fs.readFile(statePath, 'utf8'));
  state.resources.push({ mode: 'managed', module: 'module.range', type: 'tencentcloud_nat_gateway', name: 'shared',
    instances: [{ index_key: 'shared', attributes: { id: 'nat-fixture', tags: { ...tags, CreationIntentId: intent } } }] });
  await fs.writeFile(statePath, JSON.stringify(state));
  await test.provisioner.recoverUntrackedResources(test.input, test.assertCurrent, test.persist);
  expect(test.persist).toHaveBeenCalledTimes(1);
  expect(test.persist).toHaveBeenCalledWith({ mode: 'opentofu' }, 'source-job');
  expect(test.input.assertRecoverySourceJob).toHaveBeenCalledWith('source-job');
  expect(test.order).toEqual(['persist']);
  expect(test.runner.importResource).not.toHaveBeenCalled();
  expect(test.runner.apply).not.toHaveBeenCalled();
});

async function updateFixture() {
  const test = await fixture();
  const pendingPath = path.join(test.dir,'.range-apply-started');
  const pending = JSON.parse(await fs.readFile(pendingPath,'utf8')); pending.sourceProvisionJobId = 'update-job';
  await fs.writeFile(pendingPath,JSON.stringify(pending));
  const varsPath = path.join(test.dir,'range.auto.tfvars.json');
  const variables = JSON.parse(await fs.readFile(varsPath,'utf8')); variables.tags.PlatformCreateJobId = 'update-job';
  await fs.writeFile(varsPath,JSON.stringify(variables));
  test.candidate.tags.PlatformCreateJobId = 'update-job';
  return test;
}

it.each([false,true])('recovers update NAT with separately proven old VPC and EIP birth jobs: vpcTagsUpdated=%s', async updated => {
  const test = await updateFixture();
  if (updated) test.query.mockImplementation(async (_account,kind) => kind === 'vpc' ? [{id:'vpc-fixture',tags:{...tags,PlatformCreateJobId:'update-job'}}] as any : kind === 'eip' ? [test.originalEip] as any : [test.candidate]);
  await test.provisioner.recoverUntrackedResources(test.input,test.assertCurrent,test.persist);
  expect(test.persist).toHaveBeenCalledWith(expect.objectContaining({natGatewayIds:{shared:'nat-fixture'}}),'update-job');
  expect(test.input.assertRecoverySourceJob).toHaveBeenCalledWith('source-job');
  expect(test.input.assertRecoverySourceJob).toHaveBeenCalledWith('update-job');
  expect(test.runner.importResource).toHaveBeenCalledTimes(1); expect(test.runner.apply).not.toHaveBeenCalled();
});

it('recovers a newly submitted EIP while a removed old EIP is still awaiting cleanup in partial state', async () => {
  const test = await updateFixture();
  const varsPath = path.join(test.dir,'range.auto.tfvars.json'), variables = JSON.parse(await fs.readFile(varsPath,'utf8'));
  variables.eips = [{key:'replacement',creation_intent_id:'c'.repeat(32),bandwidth:10}]; variables.nat_gateways = [];
  await fs.writeFile(varsPath,JSON.stringify(variables));
  const address = 'module.range.tencentcloud_eip.range["replacement"]';
  const pendingPath = path.join(test.dir,'.range-apply-started'), pending = JSON.parse(await fs.readFile(pendingPath,'utf8'));
  pending.addresses = [address]; pending.createAddresses = [address]; await fs.writeFile(pendingPath,JSON.stringify(pending));
  test.query.mockImplementation(async (_account,kind,query) => kind === 'vpc' ? [{id:'vpc-fixture',tags}] as any : kind === 'eip' && query.tags
    ? [{id:'eip-replacement',tags:{...tags,PlatformCreateJobId:'update-job',CreationIntentId:'c'.repeat(32)},name:'range-fixture-cccccccccccccccc',bandwidth:10,publicIp:'203.0.113.2'}] as any : []);
  test.runner.importResource.mockImplementation(async input => {
    const statePath = path.join(test.dir,'terraform.tfstate'), state = JSON.parse(await fs.readFile(statePath,'utf8')); state.serial++;
    state.resources.push({mode:'managed',module:'module.range',type:'tencentcloud_eip',name:'range',instances:[{index_key:'replacement',attributes:{id:input.resourceId}}]});
    await fs.writeFile(statePath,JSON.stringify(state)); return {};
  });
  await test.provisioner.recoverUntrackedResources(test.input,test.assertCurrent,test.persist);
  expect(test.persist).toHaveBeenCalledWith(expect.objectContaining({eipAllocationIds:{replacement:'eip-replacement'}}),'update-job');
  expect(test.query).not.toHaveBeenCalledWith(expect.anything(),'eip',{ids:['eip-fixture']});
  expect(test.runner.apply).not.toHaveBeenCalled();
});

it.each(['missing-proof','unproven-old-job','foreign-vpc-inventory','foreign-context','foreign-owner','changed-eip-intent','changed-eip-token','missing-eip-inventory','incomplete-eip-read'] as const)('rejects %s during partial runtime update recovery without import or fee adoption', async reason => {
  const test = await updateFixture();
  if (reason === 'missing-proof') delete (test.input as any).assertRecoverySourceJob;
  if (reason === 'unproven-old-job') test.input.assertRecoverySourceJob.mockImplementation(async id => { if(id==='source-job') throw new Error('foreign or unsubmitted source job'); });
  if (reason === 'foreign-vpc-inventory') test.input.knownResourceSummary.vpcId = 'vpc-foreign';
  if (reason === 'foreign-context') test.input.knownResourceSummary.executionContext.cloudAccountUid = 'foreign';
  if (reason === 'foreign-owner') test.originalEip.tags.PlatformUserId = 'foreign';
  if (reason === 'changed-eip-intent') test.originalEip.tags.CreationIntentId = 'c'.repeat(32);
  if (reason === 'changed-eip-token') {
    const statePath = path.join(test.dir,'terraform.tfstate'), state = JSON.parse(await fs.readFile(statePath,'utf8'));
    state.resources[1].instances[0].attributes.client_token = 'c'.repeat(32); await fs.writeFile(statePath,JSON.stringify(state));
  }
  if (reason === 'missing-eip-inventory') test.input.knownResourceSummary.eipAllocationIds = {} as any;
  if (reason === 'incomplete-eip-read') test.query.mockImplementation(async (_account,kind) => kind === 'vpc' ? [{id:'vpc-fixture',tags}] as any : kind === 'eip' ? [] : [test.candidate]);
  await expect(test.provisioner.recoverUntrackedResources(test.input,test.assertCurrent,test.persist)).rejects.toThrow();
  expect(test.persist).not.toHaveBeenCalled(); expect(test.runner.importResource).not.toHaveBeenCalled(); expect(test.runner.apply).not.toHaveBeenCalled();
});

it('persists owned route identities from partial state and retains replacements for later diagnostics', async () => {
  const test = await fixture();
  const state = JSON.parse(await fs.readFile(path.join(test.dir, 'terraform.tfstate'), 'utf8'));
  state.resources.push({ mode: 'managed', module: 'module.range', type: 'tencentcloud_route_table', name: 'zones', instances: [{ index_key: 'dmz', attributes: { id: 'rtb-fixture', tags } }] });
  await fs.writeFile(path.join(test.dir, 'terraform.tfstate'), JSON.stringify(state));
  const summary = await test.provisioner.inspectResources(test.input);
  expect(summary?.routeTableIds).toEqual({ dmz: 'rtb-fixture' });
  expect(retiredResourceInventory(summary, { mode: 'opentofu', routeTableIds: { dmz: 'rtb-new' } })?.routeTableIds).toEqual({ 'rtb-fixture': 'rtb-fixture' });
  state.resources[state.resources.length - 1].instances[0].attributes.tags = { ...tags, CloudAccountUid: 'different-owner' };
  await fs.writeFile(path.join(test.dir, 'terraform.tfstate'), JSON.stringify(state));
  await expect(test.provisioner.inspectResources(test.input)).rejects.toThrow('ownership');
});

it.each(['owner','intent','name','vpc','spec','duplicate','none'])('rejects unproven %s candidates without importing or creating', async mismatch => {
  const test = await fixture();
  if(mismatch==='owner') test.candidate.tags.PlatformUserId='foreign';
  if(mismatch==='intent') test.candidate.tags.CreationIntentId='foreign';
  if(mismatch==='name') test.candidate.name='foreign';
  if(mismatch==='vpc') test.candidate.vpcId='vpc-foreign';
  if(mismatch==='spec') test.candidate.natProductVersion=1;
  if(mismatch==='duplicate'||mismatch==='none') test.query.mockImplementation(async (_account,kind) => kind==='vpc' ? [{id:'vpc-fixture',tags}] as any : kind==='eip' ? [{id:'eip-fixture',tags,publicIp:'203.0.113.1'}] as any : mismatch==='none' ? [] : [test.candidate,test.candidate]);
  await expect(test.provisioner.recoverUntrackedResources(test.input,test.assertCurrent,test.persist)).rejects.toThrow('Tencent');
  expect(test.persist).not.toHaveBeenCalled(); expect(test.runner.importResource).not.toHaveBeenCalled(); expect(test.runner.apply).not.toHaveBeenCalled();
});

it.each(['persist','lease'])('blocks state import when the %s fence fails', async failure => {
  const test = await fixture();
  if(failure==='persist') test.persist.mockRejectedValue(new Error('inventory unavailable'));
  else test.assertCurrent.mockRejectedValue(new Error('claim lost'));
  await expect(test.provisioner.recoverUntrackedResources(test.input,test.assertCurrent,test.persist)).rejects.toThrow();
  expect(test.runner.importResource).not.toHaveBeenCalled(); expect(test.runner.apply).not.toHaveBeenCalled();
});

it('rejects default-disabled real NAT execution before cloud reads or resource creation', async () => {
  const test = await fixture();
  const rpc = jest.spyOn(cloud,'describeTencentResourceInventory');
  await expect((test.provisioner as any).buildTencentVariables(test.input,{ natGateways: [{ key:'shared' }] },account,{requireRuntimePasswords:true})).rejects.toThrow('NAT execution is disabled');
  expect(test.runner.apply).not.toHaveBeenCalled();
  expect(rpc).not.toHaveBeenCalled();
});

async function absentFixture() {
  const test = await fixture();
  await fs.writeFile(path.join(test.dir,'terraform.tfstate'),JSON.stringify({version:4,lineage:'source-lineage',serial:2,resources:[]}));
  for (const file of ['main.tf','variables.tf','outputs.tf','versions.tf']) await fs.writeFile(path.join(test.dir,file),'fixture');
  test.query.mockResolvedValue([]);
  jest.spyOn(rpc,'requestTencentCloud').mockImplementation(async input => ({RequestId:'fixture-network-request',TotalCount:0,
    [input.action === 'DescribeNetworkAcls' ? 'NetworkAclSet' : 'RouteTableSet']:[]} as any));
  const input = { ...test.input, billingTags:{PlatformScope:'user',PlatformUserId:'owner-a'}, knownResourceSummary:{mode:'opentofu' as const,
    executionContext:{provider:'tencent_cloud' as const,cloudAccountUid:account.accountUid,cloudAccountContextId:account.cloudAccountContextId,regionId:account.defaultRegion,zoneId:account.defaultZoneId},
    vpcId:'vpc-fixture',hostIds:{entry:'ins-known'},systemDiskIds:{entry:'disk-known'},subnetIds:{dmz:'subnet-known'},securityGroupIds:{entry:'sg-known'},
    networkAclIds:{dmz:'acl-known'},secondaryNetworkInterfaceIds:{entry:'eni-known'},natGatewayIds:{shared:'nat-known'},eipAllocationIds:{entry:'eip-fixture'},routeTableIds:{dmz:'rtb-known'} } };
  const destroy = jest.fn(async () => { await fs.writeFile(path.join(test.dir,'terraform.tfstate'),JSON.stringify({version:4,lineage:'source-lineage',serial:3,resources:[]})); return {}; });
  Object.assign(test.runner,{destroy});
  return {...test,input,destroy};
}

async function onePassFixture() {
  const test = await absentFixture();
  await fs.writeFile(path.join(test.dir, 'terraform.tfstate'), JSON.stringify({ version: 4, lineage: 'source-lineage', serial: 2, resources: [
    { mode: 'managed', module: 'module.range', type: 'tencentcloud_vpc', name: 'range', instances: [{ attributes: { id: 'vpc-fixture', tags } }] },
    { mode: 'managed', module: 'module.range', type: 'tencentcloud_instance', name: 'hosts', instances: [{ index_key: 'entry', attributes: {
      id: 'ins-known', system_disk_id: 'disk-known', client_token: 'c'.repeat(32), action_timer_terminate_at: '2026-10-10T19:00:00Z', tags: { ...tags, CreationIntentId: 'c'.repeat(32) },
    } }] },
    { mode: 'managed', module: 'module.range', type: 'tencentcloud_eip', name: 'range', instances: [{ index_key: 'snat', attributes: { id: 'eip-fixture', tags: { ...tags, CreationIntentId: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' } } }] },
    { mode: 'managed', module: 'module.range', type: 'tencentcloud_nat_gateway', name: 'shared', instances: [{ index_key: 'shared', attributes: { id: 'nat-known', tags: { ...tags, CreationIntentId: intent } } }] },
  ] }));
  return test;
}

it('settles a partial apply in one destroy only after fresh complete cloud scans, retaining pre-destroy native identities', async () => {
  const test = await onePassFixture();
  Object.assign(test.input.knownResourceSummary, { hostIds: {}, systemDiskIds: {} });
  await test.provisioner.destroy(test.input);
  expect(test.destroy).toHaveBeenCalledTimes(1);
  expect(test.input.assertRecoverySourceJob).toHaveBeenCalledWith('source-job');
  expect(test.assertCurrent).toHaveBeenCalled();
  expect(test.query.mock.calls.filter(call => call[1] === 'disk' && call[2].ids)).toHaveLength(2);
  expect(test.query).toHaveBeenCalledWith(expect.anything(), 'disk', { ids: ['disk-known'] });
  await expect(fs.stat(path.join(test.dir, '.range-apply-started'))).rejects.toMatchObject({ code: 'ENOENT' });
  expect(test.runner.apply).not.toHaveBeenCalled(); expect(test.runner.importResource).not.toHaveBeenCalled();
});

it.each(['missing-claim', 'missing-source', 'lost-claim', 'wrong-source', 'foreign-owner', 'foreign-context', 'wrong-region', 'wrong-zone', 'mixed-provider', 'residual-disk', 'incomplete-route', 'changed-pending', 'changed-lineage', 'changed-serial'])('retains recovery evidence without creating when one-pass absence fails for %s', async reason => {
  const test = await onePassFixture();
  if (reason === 'missing-claim') delete (test.input as any).assertRecoveryClaim;
  if (reason === 'missing-source') delete (test.input as any).assertRecoverySourceJob;
  if (reason === 'lost-claim') test.assertCurrent.mockImplementation(async () => { if (test.destroy.mock.calls.length) throw new Error('claim lost'); });
  if (reason === 'wrong-source') test.input.assertRecoverySourceJob.mockRejectedValue(new Error('foreign source job'));
  if (reason === 'foreign-owner') test.input.billingTags.PlatformUserId = 'foreign';
  if (reason === 'foreign-context') test.input.knownResourceSummary.executionContext.cloudAccountUid = 'foreign';
  if (reason === 'wrong-region' || reason === 'wrong-zone') {
    const file = path.join(test.dir, 'range.auto.tfvars.json'); const variables = JSON.parse(await fs.readFile(file, 'utf8'));
    variables[reason === 'wrong-region' ? 'region' : 'zone_id'] = 'foreign'; await fs.writeFile(file, JSON.stringify(variables));
  }
  if (reason === 'mixed-provider') {
    const file = path.join(test.dir, 'terraform.tfstate'); const state = JSON.parse(await fs.readFile(file, 'utf8'));
    state.resources.push({ mode: 'managed', module: 'module.range', type: 'alicloud_eip_address', name: 'shadow', instances: [{ attributes: { id: 'eip-shadow', tags } }] });
    await fs.writeFile(file, JSON.stringify(state));
  }
  if (reason === 'residual-disk') test.query.mockImplementation(async (_account, kind, query) => kind === 'disk' && query.ids ? [{ id: 'disk-known' }] as any : []);
  if (reason === 'incomplete-route') jest.spyOn(rpc, 'requestTencentCloud').mockResolvedValue({ TotalCount: 0, RouteTableSet: [] } as any);
  if (reason === 'changed-pending') test.query.mockImplementation(async () => {
    const file = path.join(test.dir, '.range-apply-started'); const pending = JSON.parse(await fs.readFile(file, 'utf8'));
    pending.submittedAt = new Date(0).toISOString(); await fs.writeFile(file, JSON.stringify(pending)); return [];
  });
  if (reason === 'changed-lineage' || reason === 'changed-serial') test.query.mockImplementation(async () => {
    await fs.writeFile(path.join(test.dir, 'terraform.tfstate'), JSON.stringify({ version: 4, lineage: reason === 'changed-lineage' ? 'foreign' : 'source-lineage', serial: 4, resources: [] })); return [];
  });
  await expect(test.provisioner.destroy(test.input)).rejects.toThrow();
  await expect(fs.stat(path.join(test.dir, '.range-apply-started'))).resolves.toBeDefined();
  expect(test.destroy.mock.calls.length).toBeLessThanOrEqual(1);
  expect(test.runner.apply).not.toHaveBeenCalled(); expect(test.runner.importResource).not.toHaveBeenCalled();
});

it.each(['complete', 'residual', 'claim-lost', 'wrong-source', 'foreign-owner'])('automatically cleans a failed creation with real worker source and ledger fences in one destroy: %s', reason => runInCloudWorkspace({
  cloudWorkspaceId: 'one-pass-workspace', provider: account.provider, accountUid: account.accountUid,
}, async () => {
  const test = await onePassFixture();
  const repository = createMemoryAdminRepository();
  const instance = await repository.createRangeInstance({ name: 'partial create', cloudProvider: account.provider, instanceMode: 'range',
    ownerUserId: 'owner-a', status: 'creating', resourceSummary: { ...test.input.knownResourceSummary, creationAttempted: true } });
  const job = await repository.createProvisionJob({ rangeInstanceId: instance.id, jobType: 'create', triggeredBy: 'owner-a' });
  await repository.updateRangeInstance(instance.id, { lastJobId: job.id });
  const claim = (await repository.claimRangeProvisionJob(job.id, new Date()))!;
  await syncRangeInstanceBillingLedger({ repository, instance, regionId: account.defaultRegion, cloudAccountUid: account.accountUid,
    resourceSummary: test.input.knownResourceSummary, sourceProvisionJobId: job.id, billingStartAt: instance.createdAt });
  if (reason === 'wrong-source') {
    const read = repository.getProvisionJobById.bind(repository);
    jest.spyOn(repository, 'getProvisionJobById').mockImplementation(async id => {
      const found = await read(id); return id === job.id && found ? { ...found, rangeInstanceId: 'foreign' } : found;
    });
  }
  const dir = path.join(root, instance.id); await fs.rename(test.dir, dir);
  const replaceIds = (value: any): any => typeof value === 'string' ? value === 'range-a' ? instance.id : value === 'source-job' ? job.id : value
    : Array.isArray(value) ? value.map(replaceIds) : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([key, child]) => [key, replaceIds(child)])) : value;
  for (const file of ['terraform.tfstate', 'tencent-range-identity.json', 'range.auto.tfvars.json', '.range-apply-started']) {
    await fs.writeFile(path.join(dir, file), JSON.stringify(replaceIds(JSON.parse(await fs.readFile(path.join(dir, file), 'utf8')))));
  }
  let present = true;
  jest.spyOn(rpc, 'requestTencentCloud').mockImplementation(async input => input.action === 'DescribeDisks'
    ? { RequestId: 'fixture-disk-query', TotalCount: present ? 1 : 0, DiskSet: present ? [{ DiskId: 'disk-known', InstanceId: 'ins-known', DiskUsage: 'SYSTEM_DISK', Tags: [] }] : [] } as any
    : { RequestId: 'fixture-network-query', TotalCount: 0, [input.action === 'DescribeNetworkAcls' ? 'NetworkAclSet' : 'RouteTableSet']: [] } as any);
  test.destroy.mockImplementation(async () => { present = false; await fs.writeFile(path.join(dir, 'terraform.tfstate'), JSON.stringify({ version: 4, lineage: 'source-lineage', serial: 3, resources: [] })); return {}; });
  test.query.mockImplementation(async (_account, kind, query) => {
    if (present && kind === 'vpc') return [{ id: 'vpc-fixture', tags: { ...tags, RangeInstanceId: instance.id, PlatformCreateJobId: job.id } }] as any;
    if (present && kind === 'disk') return [{ id: 'disk-known', diskUsage: 'SYSTEM_DISK', tags: {}, shared: false }] as any;
    if (!present && reason === 'residual' && kind === 'eip' && query.ids) return [{ id: 'eip-fixture' }] as any;
    if (!present && reason === 'claim-lost') await repository.updateProvisionJob(job.id, { status: 'failed' });
    return [];
  });
  const worker = new ProvisioningWorkerService(repository, test.provisioner, {} as any) as any;
  const result = await worker.cleanupFailedRangeCreate({ instance, job: claim, cloudContext: { id: account.cloudAccountContextId, accountUid: account.accountUid, regionId: account.defaultRegion },
    cleanupInput: { rangeInstanceId: instance.id, templateModulePath: test.input.templateModulePath, allocatedCidr: null, runtimeConfig: account, requirePersistedState: true,
      billingTags: { PlatformScope: 'user', PlatformUserId: reason === 'foreign-owner' ? 'foreign' : 'owner-a' } }, reportStep: jest.fn(async () => {}) });
  const ledgers = await repository.listBillingLedgerResources();
  if (reason === 'complete') expect(result).toBeNull();
  expect(ledgers).toEqual(expect.arrayContaining([expect.objectContaining({ cloudResourceId: 'ins-known', sourceProvisionJobId: job.id }),
    expect.objectContaining({ cloudResourceId: 'disk-known', sourceProvisionJobId: job.id }), expect.objectContaining({ cloudResourceId: 'eip-fixture', sourceProvisionJobId: job.id }),
    expect.objectContaining({ cloudResourceId: 'nat-known', sourceProvisionJobId: job.id })]));
  expect(test.destroy).toHaveBeenCalledTimes(reason === 'wrong-source' || reason === 'foreign-owner' ? 0 : 1);
  if (reason === 'complete') {
    expect(result).toBeNull(); expect(ledgers.every(row => row.releasedAt)).toBe(true);
    expect((await repository.listProvisionJobStepLogs(job.id)).some(log => log.stepName === FAILED_CREATE_CLEANUP_PROOF_STEP && log.status === 'succeeded')).toBe(true);
    await expect(fs.stat(path.join(dir, '.range-apply-started'))).rejects.toMatchObject({ code: 'ENOENT' });
  } else {
    expect(result).toMatch(/remain|claim|ownership|frozen/); expect(ledgers.every(row => !row.releasedAt)).toBe(true);
    await expect(fs.stat(path.join(dir, '.range-apply-started'))).resolves.toBeDefined();
  }
  expect(test.runner.apply).not.toHaveBeenCalled(); expect(test.runner.importResource).not.toHaveBeenCalled();
}));

it('closes an already cleaned unknown apply only after both complete native scans and matching durable absence proof', async () => {
  const test = await absentFixture();
  await test.provisioner.recoverUntrackedResources(test.input,test.assertCurrent,test.persist);
  expect(test.runner.importResource).not.toHaveBeenCalled(); expect(test.runner.apply).not.toHaveBeenCalled();
  expect(new Set(test.query.mock.calls.map(call => call[1]))).toEqual(new Set(['ecs','disk','vpc','vswitch','security_group','network_acl','eni','nat','eip']));
  expect(test.query.mock.calls.filter(call => call[1] === 'disk')).toHaveLength(4);
  await test.provisioner.destroy(test.input);
  expect(test.destroy).toHaveBeenCalledTimes(1);
  await expect(fs.stat(path.join(test.dir,'.range-apply-started'))).rejects.toMatchObject({code:'ENOENT'});
});

it.each(['missing','foreign'])('does not substitute the current frozen identity for %s retired recovery evidence', async reason => {
  const test = await absentFixture();
  (test.input.knownResourceSummary as any).retiredResources = { mode:'opentofu',eipAllocationIds:{retired:'eip-retired'},
    ...(reason === 'foreign' ? {executionContext:{...test.input.knownResourceSummary.executionContext,cloudAccountContextId:'other-context'}} : {}) };
  await expect(test.provisioner.recoverUntrackedResources(test.input,test.assertCurrent,test.persist)).rejects.toThrow('conflicting frozen identities');
  await expect(fs.stat(path.join(test.dir,'.tencent-apply-absence-proved.json'))).rejects.toMatchObject({code:'ENOENT'});
  await expect(fs.stat(path.join(test.dir,'.range-apply-started'))).resolves.toBeDefined();
  expect(test.runner.apply).not.toHaveBeenCalled(); expect(test.runner.importResource).not.toHaveBeenCalled(); expect(test.persist).not.toHaveBeenCalled();
});

it.each(['none','known-acl','known-route','owned-tags','original-vpc','duplicate','changed-total','truncated','api-error'])('uses complete account network inventory after VPC deletion: %s', async reason => {
  const test=await absentFixture();
  const requests=jest.spyOn(rpc,'requestTencentCloud').mockImplementation(async input => {
    expect(input.parameters).not.toHaveProperty('Filters');
    expect(input.parameters).not.toHaveProperty('RouteTableIds');
    const acl=input.action === 'DescribeNetworkAcls'; const offset=Number((input.parameters as any).Offset);
    if (reason === 'api-error') throw new Error('ResourceNotFound');
    const rows=Array.from({length:offset === 0 ? 100 : 1},(_,index) => ({[acl?'NetworkAclId':'RouteTableId']:`${acl?'acl':'rtb'}-external${offset+index}`,VpcId:'vpc-external',TagSet:[]}));
    if (offset === 100) {
      if (reason === 'known-acl' && acl) rows[0].NetworkAclId='acl-known';
      if (reason === 'known-route' && !acl) rows[0].RouteTableId='rtb-known';
      if (reason === 'owned-tags') rows[0].TagSet=Object.entries(tags).map(([Key,Value])=>({Key,Value})) as any;
      if (reason === 'original-vpc') rows[0].VpcId='vpc-fixture';
      if (reason === 'duplicate') rows[0][acl?'NetworkAclId':'RouteTableId']=`${acl?'acl':'rtb'}-external0`;
      if (reason === 'truncated') rows.length=0;
    }
    return {RequestId:'fixture-page-request',TotalCount:reason === 'changed-total' && offset ? 102 : 101,[acl?'NetworkAclSet':'RouteTableSet']:rows} as any;
  });
  if (reason === 'none') {
    await test.provisioner.recoverUntrackedResources(test.input,test.assertCurrent,test.persist);
    expect(requests.mock.calls.filter(([input])=>input.action === 'DescribeRouteTables')).toHaveLength(4);
    await test.provisioner.destroy(test.input);
  } else {
    await expect(test.provisioner.recoverUntrackedResources(test.input,test.assertCurrent,test.persist)).rejects.toThrow();
    await expect(fs.stat(path.join(test.dir,'.range-apply-started'))).resolves.toBeDefined();
  }
  expect(test.runner.apply).not.toHaveBeenCalled();expect(test.runner.importResource).not.toHaveBeenCalled();
});

it.each(['known-paid','tagged-residual','changed-context','changed-pending','incomplete-route'])('retains unknown apply recovery for %s evidence', async reason => {
  const test = await absentFixture();
  if (reason === 'known-paid') test.query.mockImplementation(async (_account,kind,query) => kind === 'eip' && query.ids ? [{id:'eip-fixture'}] as any : []);
  if (reason === 'tagged-residual') test.query.mockImplementation(async (_account,kind,query) => kind === 'ecs' && query.tags ? [{id:'ins-unknown'}] as any : []);
  if (reason === 'changed-context') test.input.knownResourceSummary.executionContext.cloudAccountUid = 'foreign';
  if (reason === 'incomplete-route') jest.spyOn(rpc,'requestTencentCloud').mockResolvedValue({TotalCount:0,RouteTableSet:[]} as any);
  if (reason === 'changed-pending') {
    await test.provisioner.recoverUntrackedResources(test.input,test.assertCurrent,test.persist);
    const file=path.join(test.dir,'.range-apply-started');const pending=JSON.parse(await fs.readFile(file,'utf8'));pending.submittedAt=new Date(0).toISOString();await fs.writeFile(file,JSON.stringify(pending));
    await expect(test.provisioner.destroy(test.input)).rejects.toThrow('previous apply outcome is unknown');
  } else await expect(test.provisioner.recoverUntrackedResources(test.input,test.assertCurrent,test.persist)).rejects.toThrow();
  await expect(fs.stat(path.join(test.dir,'.range-apply-started'))).resolves.toBeDefined();
  expect(test.runner.apply).not.toHaveBeenCalled();expect(test.runner.importResource).not.toHaveBeenCalled();
});
});
