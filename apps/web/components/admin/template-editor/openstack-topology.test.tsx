import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { compileTopologyGraph } from '@/lib/template-compiler';
import { defaultTemplateModulePath } from '@/lib/admin-template-defaults';
import { normalizeManualEdgePair, reconcileHostNicConnections } from '@/lib/scenario-graph-linking';
import type { ContainerTemplateNode, EcsTemplateNode, SwitchTemplateNode, TemplateNode } from '@/lib/scenario-graph';
import { readTopologyNetworks } from './topology-network-model';
import { TemplatePropertyPanel } from './template-property-panel';

const switchNode: SwitchTemplateNode = {
  id: 'sw-1',
  kind: 'switch',
  label: '业务交换机',
  zoneKey: 'zone-1',
  cidr: '10.0.10.0/24',
  purpose: 'business-zone',
};

const ecsNode: EcsTemplateNode = {
  id: 'ecs-1',
  kind: 'ecs',
  label: '防火墙路由 VM',
  zoneKey: 'zone-1',
  role: 'target',
  privateIp: '10.0.10.10',
  exposePublic: false,
  image: '',
  cpu: 2,
  memory: 4,
  dnatMappings: [],
  networkInterfaces: [{ zoneKey: 'zone-1', privateIp: '10.0.10.10' }],
  portGroups: [],
  nics: [
    {
      id: 'nic-1',
      switchId: 'sw-1',
      zoneKey: 'zone-1',
      privateIp: '10.0.10.10',
      secondaryIps: [],
      securityGroupRules: [],
      portSecurityEnabled: true,
    },
  ],
  initScript: '',
  imageStrategy: { mode: 'fixed' },
  instanceTypeStrategy: { mode: 'auto', preferredInstanceTypes: [] },
};

const containerNode: ContainerTemplateNode = {
  id: 'ctr-1',
  kind: 'container',
  label: 'Web 漏洞容器',
  image: 'registry.internal:5000/labs/dvwa:latest',
  zoneKey: 'zone-1',
  switchId: 'sw-1',
  fixedIp: '10.0.10.101',
  ports: [{ containerPort: 80, protocol: 'tcp' }],
  env: { FLAG: 'flag{test}' },
  cpuLimit: 1,
  memoryLimitMb: 512,
  diskQuotaGb: 10,
  privileged: false,
  publicAccess: { mode: 'http_proxy', containerPort: 80, protocol: 'tcp' },
};

describe('OpenStack topology compiler, NIC port security, and container node editor', () => {
  afterEach(cleanup);

  it('compiles OpenStack VM + container hybrid topology and resolves OpenStack module path', () => {
    expect(defaultTemplateModulePath('openstack')).toBe('infra/opentofu/modules/openstack-enterprise-range');
    const pair = normalizeManualEdgePair(switchNode, containerNode);
    expect(pair).toEqual({ fromNode: switchNode, toNode: containerNode });

    const compiled = compileTopologyGraph({
      nodes: [switchNode, ecsNode, containerNode],
      cloudProvider: 'openstack',
    });
    expect(compiled.resources.every(r => r.provider === 'openstack')).toBe(true);
    const ctrResource = compiled.resources.find(r => r.id === 'ctr-1');
    expect(ctrResource?.type).toBe('container');
    expect(ctrResource?.config.fixedIp).toBe('10.0.10.101');
  });

  it('renders OpenStack Flavor selector and NIC portSecurityEnabled / allowedAddressPairs toggles on ECS node', () => {
    const onUpdateNode = vi.fn();
    render(
      <TemplatePropertyPanel
        selectedNode={ecsNode}
        allNodes={[switchNode, ecsNode, containerNode]}
        cloudProvider="openstack"
        openStackFlavors={[
          { id: 'flv-3', name: 'cr.4c8g', vcpus: 4, ram: 8192, disk: 60 },
          { id: 'flv-1', name: 'cr.1c1g', vcpus: 1, ram: 1024, disk: 10 },
          { id: 'flv-2', name: 'm1.medium', vcpus: 2, ram: 4096, disk: 40 },
        ]}
        onUpdateNode={onUpdateNode}
      />,
    );

    fireEvent.click(screen.getByRole('combobox', { name: 'OpenStack 规格' }));
    const optionLabels = screen.getAllByRole('option').map((el) => el.textContent?.trim());
    expect(optionLabels).toEqual([
      '自动匹配（按 CPU / 内存）',
      'cr.1c1g · 1 vCPU / 1 GiB',
      'm1.medium · 2 vCPU / 4 GiB',
      'cr.4c8g · 4 vCPU / 8 GiB',
    ]);
    fireEvent.click(screen.getByRole('option', { name: /m1\.medium/ }));
    expect(onUpdateNode).toHaveBeenCalledWith(
      'ecs-1',
      expect.objectContaining({
        instanceType: 'm1.medium',
        instanceTypeStrategy: { mode: 'fixed', instanceType: 'm1.medium' },
      }),
    );

    const diskInput = screen.getByLabelText('系统盘大小') as HTMLInputElement;
    expect(diskInput.value).toBe('20');
    fireEvent.change(diskInput, { target: { value: '50' } });
    expect(onUpdateNode).toHaveBeenCalledWith(
      'ecs-1',
      expect.objectContaining({
        systemDiskSize: 50,
      }),
    );

    fireEvent.click(screen.getByLabelText('关闭端口安全 1'));
    expect(onUpdateNode).toHaveBeenCalledWith(
      'ecs-1',
      expect.objectContaining({
        nics: [expect.objectContaining({ id: 'nic-1', portSecurityEnabled: false })],
      }),
    );

    fireEvent.click(screen.getByLabelText('允许任意源地址 1'));
    expect(onUpdateNode).toHaveBeenCalledWith(
      'ecs-1',
      expect.objectContaining({
        nics: [expect.objectContaining({ id: 'nic-1', allowedAddressPairs: ['0.0.0.0/0'] })],
      }),
    );
  });

  it('renders container node property panel with privileged dedicated-host warning and public access mode', () => {
    let current: TemplateNode = containerNode;
    function Harness() {
      const [node, setNode] = React.useState<TemplateNode>(containerNode);
      return (
        <TemplatePropertyPanel
          selectedNode={node}
          allNodes={[switchNode, ecsNode, node]}
          cloudProvider="openstack"
          openStackContainerImages={[
            {
              id: 'ci-1',
              cloudWorkspaceId: 'os-ws-1',
              registryUrl: 'registry.internal:5000',
              repository: 'labs/dvwa',
              tag: 'latest',
              imageReference: 'registry.internal:5000/labs/dvwa:latest',
              digest: null,
              sizeBytes: null,
              displayName: 'DVWA',
              description: null,
              sourceType: 'registry_sync',
              ownerUserId: null,
              visibility: 'platform',
              lastSyncedAt: null,
              createdAt: '2026-12-14T00:00:00Z',
              updatedAt: '2026-12-14T00:00:00Z',
            },
          ]}
          onUpdateNode={(_, next) => {
            current = next;
            setNode(next);
          }}
        />
      );
    }

    render(<Harness />);
    fireEvent.click(screen.getByLabelText('容器高权限模式'));
    expect(screen.getByText(/独占容器宿主机运行/)).toBeTruthy();
    expect((current as ContainerTemplateNode).privileged).toBe(true);

    // Typing unfinished env key / newline in textarea does not swallow characters
    const envInput = screen.getByLabelText('容器环境变量') as HTMLTextAreaElement;
    fireEvent.change(envInput, { target: { value: 'FLAG=flag{test}\nNEW_KEY' } });
    expect(envInput.value).toBe('FLAG=flag{test}\nNEW_KEY');
    expect((current as ContainerTemplateNode).env).toEqual({ FLAG: 'flag{test}' });
    fireEvent.change(envInput, { target: { value: 'FLAG=flag{test}\nNEW_KEY=123' } });
    expect((current as ContainerTemplateNode).env).toEqual({ FLAG: 'flag{test}', NEW_KEY: '123' });
  });

  it('includes containers in topology subnet zones, DNAT target options, and reconciles switch->container edges', () => {
    const model = readTopologyNetworks([switchNode, ecsNode, containerNode], [
      { id: 'e1', fromNodeId: 'sw-1', toNodeId: 'ecs-1', relationType: 'manual' },
      { id: 'e2', fromNodeId: 'sw-1', toNodeId: 'ctr-1', relationType: 'manual' },
    ]);
    expect(model.zones[0]?.localHosts.map(h => h.id)).toContain('ctr-1');

    // Switch DNAT target options include connected container nodes
    const switchWithDnat: SwitchTemplateNode = {
      ...switchNode,
      nat: {
        snatEnabled: true,
        dnatMappings: [{ key: 'd1', targetHostId: '', externalPort: 8080, internalPort: 80, protocol: 'tcp' }],
      },
    };
    render(
      <TemplatePropertyPanel
        selectedNode={switchWithDnat}
        allNodes={[switchWithDnat, ecsNode, containerNode]}
        cloudProvider="openstack"
        onUpdateNode={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole('combobox', { name: 'DNAT 目标主机 1' }));
    expect(screen.getByRole('option', { name: 'Web 漏洞容器' })).toBeTruthy();

    // Changing container.switchId reconciles switch->container edges cleanly
    const sw2: SwitchTemplateNode = { ...switchNode, id: 'sw-2', label: '隔离交换机', zoneKey: 'zone-2', cidr: '10.0.20.0/24' };
    const updatedCtr: ContainerTemplateNode = { ...containerNode, switchId: 'sw-2' };
    const reconciled = reconcileHostNicConnections(
      [switchNode, sw2, containerNode],
      [switchNode, sw2, updatedCtr],
      [{ id: 'e2', fromNodeId: 'sw-1', toNodeId: 'ctr-1', relationType: 'manual' }],
      'ctr-1',
    );
    expect(reconciled.edges).toEqual([
      expect.objectContaining({ fromNodeId: 'sw-2', toNodeId: 'ctr-1' }),
    ]);
    expect((reconciled.nodes.find(n => n.id === 'ctr-1') as ContainerTemplateNode).zoneKey).toBe('zone-2');
  });
});
