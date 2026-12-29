import { describe, expect, it } from 'vitest';
import type { TemplateAuthoringMetadata } from '@aliyun-cyber-range/scenario-runtime';
import type { ScenarioGraphDraft } from './scenario-graph';
import { buildTopologyDraftPayload } from './topology-draft-payload';

const validMetadata: TemplateAuthoringMetadata = {
  name: '入口靶场', slug: 'entry-range', version: 'v1', cloudProvider: 'alibaba_cloud',
  iacType: 'opentofu', modulePathOrRef: 'modules/enterprise-range', primaryVpcCidr: '10.77.0.0/16',
};

function createValidGraph(): ScenarioGraphDraft {
  return {
    schemaVersion: '2.0.0',
    nodes: [
      { id: 'router-main', kind: 'router', label: '主路由器', routeRole: 'vpc', egressType: 'none', bindEip: false },
      {
        id: 'switch-dmz', kind: 'switch', label: 'DMZ 交换机', zoneKey: 'dmz', cidr: '10.77.10.0/24', purpose: 'dmz', aclRules: [],
        nat: { snatEnabled: false, dnatMappings: [{ key: 'dnat-ssh', targetHostId: 'ecs-entry', externalPort: 22, internalPort: 22, protocol: 'tcp' }] },
      },
      {
        id: 'ecs-entry', kind: 'ecs', label: '入口 ECS', zoneKey: 'dmz', role: 'host', privateIp: '10.77.10.10', exposePublic: false,
        image: 'Ubuntu 24.04 LTS', platformImageAssetId: 'platform-image-ubuntu', instanceName: 'entry-01', hostName: 'entry-01',
        imageName: 'Ubuntu 24.04 LTS', imageId: 'ubuntu_24_04_x64_20G_alibase', cpu: 2, memory: 2,
        dnatMappings: [], networkInterfaces: [{ zoneKey: 'dmz', privateIp: '10.77.10.10' }], portGroups: [],
        nics: [{ id: 'ecs-entry-nic-1', switchId: 'switch-dmz', privateIp: '10.77.10.10', secondaryIps: [], securityGroupRules: [] }],
        initScript: '', imageStrategy: { mode: 'fixed', imageId: 'ubuntu_24_04_x64_20G_alibase' },
        instanceTypeStrategy: { mode: 'fixed', instanceType: 'ecs.e-c1m1.large' },
      },
    ],
    edges: [
      { id: 'edge-router-dmz', fromNodeId: 'router-main', toNodeId: 'switch-dmz', relationType: 'manual' },
      { id: 'edge-dmz-entry', fromNodeId: 'switch-dmz', toNodeId: 'ecs-entry', relationType: 'manual' },
    ],
  };
}

describe('buildTopologyDraftPayload', () => {
  it('compiles DNAT entry, pure-private topology, and multi-NIC secondary DNAT targets', () => {
    const payload = buildTopologyDraftPayload({ graph: createValidGraph(), metadata: validMetadata, viewport: { x: 48, y: -32, zoom: 0.9 } });
    expect(payload.topologyGraph.viewport).toEqual({ x: 48, y: -32, zoom: 0.9 });
    expect(payload.topologySpec.publicEntry.hostKey).toBe('ecs-entry');
    expect(payload.compiledProvisionSpec.topology.entryHostKey).toBe('ecs-entry');

    const priv = createValidGraph();
    const sw = priv.nodes.find(n => n.kind === 'switch')!;
    if (sw.kind !== 'switch') throw new Error('missing switch');
    sw.nat = { snatEnabled: false, dnatMappings: [] };
    const privPayload = buildTopologyDraftPayload({ graph: priv, metadata: validMetadata, viewport: null });
    expect(privPayload.compiledProvisionSpec.hosts[0]!.exposePublic).toBe(false);
    expect(privPayload.compiledProvisionSpec.natGateways).toEqual([]);
    expect(privPayload.compiledProvisionSpec.eips).toEqual([]);

    const multi = createValidGraph();
    const mSw = multi.nodes.find(n => n.kind === 'switch')!;
    const orig = multi.nodes.find(n => n.kind === 'ecs')!;
    if (mSw.kind !== 'switch' || orig.kind !== 'ecs') throw new Error('missing');
    multi.nodes.push(
      { ...structuredClone(orig), id: 'ecs-other', label: 'Other', privateIp: '10.77.20.10', zoneKey: 'private', nics: [
        { id: 'other-1', switchId: 'switch-private', privateIp: '10.77.20.10', secondaryIps: [], securityGroupRules: [] },
        { id: 'other-2', switchId: 'switch-dmz', privateIp: '10.77.10.20', secondaryIps: [], securityGroupRules: [] },
      ] },
      { ...structuredClone(mSw), id: 'switch-private', label: 'Private', zoneKey: 'private', cidr: '10.77.20.0/24', nat: { snatEnabled: false, dnatMappings: [] } },
    );
    multi.edges.push(
      { id: 'r-priv', fromNodeId: 'router-main', toNodeId: 'switch-private', relationType: 'manual' },
      { id: 'p-other', fromNodeId: 'switch-private', toNodeId: 'ecs-other', relationType: 'manual' },
      { id: 'd-other', fromNodeId: 'switch-dmz', toNodeId: 'ecs-other', relationType: 'manual' },
    );
    mSw.nat!.dnatMappings.push({ key: 'dnat-other', targetHostId: 'ecs-other', externalPort: 80, internalPort: 80, protocol: 'tcp' });
    const multiPayload = buildTopologyDraftPayload({ graph: multi, metadata: validMetadata, viewport: null });
    expect(multiPayload.compiledProvisionSpec.dnatEntries).toContainEqual(expect.objectContaining({ hostKey: 'ecs-other', backendPrivateIp: '10.77.10.20', externalPort: 80 }));
    expect(multiPayload.compiledProvisionSpec.eips.filter(e => e.key === 'eip-dnat-shared')).toHaveLength(1);
  });

  it('enforces Windows slash-password policy using OS metadata hints over display names', () => {
    const winGraph = createValidGraph();
    const host = winGraph.nodes.find(n => n.kind === 'ecs')!;
    host.imageName = 'Windows Server 2022';
    host.customPassword = '/Abcd1234';
    expect(() => buildTopologyDraftPayload({ graph: winGraph, metadata: validMetadata, viewport: null })).toThrow('must not start with a forward slash');

    expect(() => buildTopologyDraftPayload({
      graph: winGraph, metadata: validMetadata, viewport: null,
      imageOsHints: { 'platform-image-ubuntu': { osType: 'linux', platform: 'Ubuntu' } },
    })).not.toThrow();

    host.imageName = 'Server 2022';
    expect(() => buildTopologyDraftPayload({
      graph: winGraph, metadata: validMetadata, viewport: null,
      imageOsHints: { 'platform-image-ubuntu': { osType: 'windows', platform: 'Windows Server 2022' } },
    })).toThrow('must not start with a forward slash');
  });

  it('rejects duplicate DNAT external protocol+port pairs and unconnected DNAT targets', () => {
    const dupGraph = createValidGraph();
    const sw = dupGraph.nodes.find(n => n.id === 'switch-dmz')!;
    if (sw.kind !== 'switch') throw new Error('missing');
    sw.nat!.dnatMappings.push({ key: 'dnat-ssh-duplicate', targetHostId: 'ecs-entry', externalPort: 22, internalPort: 2222, protocol: 'tcp' });
    expect(() => buildTopologyDraftPayload({ graph: dupGraph, metadata: validMetadata, viewport: null })).toThrowError('DNAT 公网协议和端口重复：tcp:22（dnat-ssh、dnat-ssh-duplicate）');

    const detached = createValidGraph();
    const ecs = detached.nodes.find(n => n.id === 'ecs-entry')!;
    if (ecs.kind !== 'ecs') throw new Error('missing');
    detached.nodes.push({ id: 'switch-app', kind: 'switch', label: 'App', zoneKey: 'app', cidr: '10.77.20.0/24', purpose: 'application', aclRules: [], nat: { snatEnabled: false, dnatMappings: [] } });
    detached.edges = [
      { id: 'e1', fromNodeId: 'router-main', toNodeId: 'switch-dmz', relationType: 'manual' },
      { id: 'e2', fromNodeId: 'router-main', toNodeId: 'switch-app', relationType: 'manual' },
      { id: 'e3', fromNodeId: 'switch-app', toNodeId: 'ecs-entry', relationType: 'manual' },
    ];
    ecs.zoneKey = 'app'; ecs.privateIp = '10.77.20.10';
    ecs.networkInterfaces = [{ zoneKey: 'app', privateIp: '10.77.20.10' }];
    ecs.nics = [{ id: 'nic-1', switchId: 'switch-app', privateIp: '10.77.20.10', secondaryIps: [], securityGroupRules: [] }];
    expect(() => buildTopologyDraftPayload({ graph: detached, metadata: validMetadata, viewport: null })).toThrowError('DNAT 目标 ECS 未连接到交换机：dnat-ssh');
  });
});
