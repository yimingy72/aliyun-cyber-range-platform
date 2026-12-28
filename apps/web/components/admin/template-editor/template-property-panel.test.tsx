// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EcsTemplateNode } from '../../../lib/scenario-graph';
import { TemplatePropertyPanel, type TemplateNode } from './template-property-panel';

afterEach(cleanup);

function createEcsNode(): EcsTemplateNode {
  return {
    id: 'ecs-1', kind: 'ecs', label: 'ECS 1', instanceName: 'ECS 1', hostName: 'ecs-1',
    zoneKey: 'core', role: 'host', privateIp: '10.0.0.10', exposePublic: true,
    image: 'ubuntu_22_04_x64_20G_alibase', imageName: 'ubuntu_22_04_x64_20G_alibase', imageId: 'ubuntu_22_04_x64_20G_alibase',
    cpu: 2, memory: 2, dnatMappings: [], networkInterfaces: [{ zoneKey: 'core', privateIp: '10.0.0.10' }], portGroups: [],
    nics: [{ id: 'ecs-1-nic-1', switchId: 'switch-1', privateIp: '10.0.0.10', secondaryIps: [], securityGroupRules: [] }],
    initScript: '', imageStrategy: { mode: 'fixed', imageId: 'ubuntu_22_04_x64_20G_alibase' },
    instanceTypeStrategy: { mode: 'auto', preferredInstanceTypes: [] },
  };
}
function runtimeSwitch(): Extract<TemplateNode, { kind: 'switch' }> {
  return { id: 'switch-1', kind: 'switch', label: 'Core', zoneKey: 'core', cidr: '10.0.0.0/24', purpose: 'internal', aclRules: [], nat: { snatEnabled: false, dnatMappings: [] } };
}

describe('TemplatePropertyPanel core invariants', () => {
  it('gates custom DNS strictly by image osType metadata rather than display name', () => {
    const node = { ...createEcsNode(), platformImageAssetId: 'image-os', dns: { servers: ['10.0.0.1'], nicIds: ['ecs-1-nic-1'] } };
    const asset = { id: 'image-os', provider: 'alibaba_cloud' as const, accountScopeKey: 'scope', regionId: 'cn-hangzhou', sourceScope: 'public', imageId: node.imageId!, displayName: 'Windows Server', enabled: true, tags: [], osType: 'linux' };
    const { rerender } = render(<TemplatePropertyPanel selectedNode={node} allNodes={[node]} platformImageAssets={[asset]} onUpdateNode={vi.fn()} />);
    expect(screen.getByRole('alert').textContent).toContain('仅 Windows 镜像支持自定义 DNS');
    fireEvent.click(screen.getByRole('combobox', { name: 'DNS 配置方式' }));
    expect(screen.getByRole('option', { name: '自定义 DNS' }).getAttribute('aria-disabled')).toBe('true');

    rerender(<TemplatePropertyPanel selectedNode={node} allNodes={[node]} platformImageAssets={[{ ...asset, osType: 'windows' }]} onUpdateNode={vi.fn()} />);
    expect(screen.queryByText(/仅 Windows 镜像支持自定义 DNS/)).toBeNull();
  });

  it('persists deleted/edited platform default SG rules as custom mode and marks duplicate DNAT ports invalid', () => {
    const onUpdateNode = vi.fn();
    render(<TemplatePropertyPanel selectedNode={createEcsNode()} allNodes={[createEcsNode()]} onUpdateNode={onUpdateNode} />);
    fireEvent.click(screen.getByRole('button', { name: '删除安全规则 1-1' }));
    expect(onUpdateNode).toHaveBeenCalledWith('ecs-1', expect.objectContaining({
      nics: [expect.objectContaining({ securityGroupRulesMode: 'custom', securityGroupRules: [] })],
    }));
    cleanup();

    const sw1: TemplateNode = { ...runtimeSwitch(), nat: { snatEnabled: true, dnatMappings: [{ key: 'd1', targetHostId: 'ecs-1', externalPort: 22, internalPort: 22, protocol: 'tcp' }] } };
    const sw2: TemplateNode = { ...runtimeSwitch(), id: 'switch-2', zoneKey: 'zone-2', cidr: '192.168.0.0/24', nat: { snatEnabled: false, dnatMappings: [{ key: 'd2', targetHostId: 'ecs-2', externalPort: 22, internalPort: 22, protocol: 'tcp' }] } };
    render(<TemplatePropertyPanel selectedNode={sw1} allNodes={[sw1, sw2]} onUpdateNode={vi.fn()} />);
    expect(screen.getByLabelText('DNAT 公网端口 1').getAttribute('aria-invalid')).toBe('true');
  });

  it('clears stale fixed instanceType when CPU or memory changes', () => {
    const onUpdateNode = vi.fn();
    const node: EcsTemplateNode = { ...createEcsNode(), instanceType: 'ecs.e-c1m1.large', instanceTypeStrategy: { mode: 'fixed', instanceType: 'ecs.e-c1m1.large' } };
    render(<TemplatePropertyPanel selectedNode={node} allNodes={[node]} onUpdateNode={onUpdateNode} />);
    fireEvent.change(screen.getByLabelText('内存'), { target: { value: '4' } });
    expect(onUpdateNode).toHaveBeenLastCalledWith('ecs-1', expect.objectContaining({
      memory: 4, instanceType: undefined, instanceTypeStrategy: expect.objectContaining({ mode: 'fixed', instanceType: undefined }),
    }));
  });

  it('locks deployed ECS identity/bootstrap while allowing SG edits, and locks deployed switch CIDR while allowing ACL/NAT', () => {
    const host = { ...createEcsNode(), customPassword: 'FixturePassword123!', initScript: 'echo ok' };
    const onUpdateNode = vi.fn();
    render(<TemplatePropertyPanel selectedNode={host} allNodes={[runtimeSwitch(), host]} runtimeExistingNode onUpdateNode={onUpdateNode} />);
    for (const label of ['名称', '主机名', 'CPU', '内存', '自定义密码', '初始化脚本']) {
      expect(screen.getByLabelText(label).matches(':disabled')).toBe(true);
    }
    fireEvent.change(screen.getByLabelText('CPU'), { target: { value: '8' } });
    expect(onUpdateNode).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('combobox', { name: '安全协议 1-1' }));
    fireEvent.click(screen.getByRole('option', { name: 'udp' }));
    expect(onUpdateNode.mock.calls.at(-1)![1].nics[0].securityGroupRules[0].protocol).toBe('udp');
    cleanup();

    onUpdateNode.mockClear();
    const sw = runtimeSwitch();
    render(<TemplatePropertyPanel selectedNode={sw} allNodes={[sw]} runtimeExistingNode onUpdateNode={onUpdateNode} />);
    expect(screen.getByLabelText('CIDR 第三段').matches(':disabled')).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: '添加 ACL 规则' }));
    expect(onUpdateNode.mock.calls.at(-1)![1]).toMatchObject({ cidr: sw.cidr, aclRules: [expect.objectContaining({ direction: 'inbound' })] });
  });

  it('filters DNAT targets by actual NIC attachment and prevents readonly selects from opening', () => {
    const sw = runtimeSwitch();
    sw.nat!.dnatMappings = [{ key: 'http', targetHostId: '', externalPort: 8080, internalPort: 80, protocol: 'tcp' }];
    const host = createEcsNode();
    const wrongNic = { ...structuredClone(host), id: 'wrong', label: 'Wrong NIC', nics: [{ ...host.nics![0]!, switchId: 'elsewhere' }] };
    render(<TemplatePropertyPanel selectedNode={sw} allNodes={[sw, host, wrongNic]} onUpdateNode={vi.fn()} />);
    fireEvent.click(screen.getByRole('combobox', { name: 'DNAT 目标主机 1' }));
    expect(screen.getByRole('option', { name: host.label })).toBeTruthy();
    expect(screen.queryByRole('option', { name: wrongNic.label })).toBeNull();
    cleanup();

    render(<TemplatePropertyPanel selectedNode={host} allNodes={[sw, host]} readOnly onUpdateNode={vi.fn()} />);
    expect((screen.getByRole('combobox', { name: '安全协议 1-1' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('syncs container env textarea when selectedNode.env changes via undo/redo on the same node', () => {
    const sw = runtimeSwitch();
    const container: TemplateNode = {
      id: 'ctr-1', kind: 'container', label: 'Web', image: 'nginx:alpine', zoneKey: 'core', switchId: 'switch-1',
      fixedIp: '10.0.0.20', ports: [{ containerPort: 80, protocol: 'tcp' }], env: { A: '1' },
      cpuLimit: 1, memoryLimitMb: 512, diskQuotaGb: 10, privileged: false, capabilitiesAdd: [], publicAccess: { mode: 'none' },
    };
    const { rerender } = render(
      <TemplatePropertyPanel selectedNode={container} allNodes={[sw, container]} cloudProvider="openstack" onUpdateNode={vi.fn()} />,
    );
    expect((screen.getByLabelText('容器环境变量') as HTMLTextAreaElement).value).toBe('A=1');
    rerender(
      <TemplatePropertyPanel selectedNode={{ ...container, env: { A: '1', B: '2' } }} allNodes={[sw, container]} cloudProvider="openstack" onUpdateNode={vi.fn()} />,
    );
    expect((screen.getByLabelText('容器环境变量') as HTMLTextAreaElement).value).toBe('A=1\nB=2');
  });
});
