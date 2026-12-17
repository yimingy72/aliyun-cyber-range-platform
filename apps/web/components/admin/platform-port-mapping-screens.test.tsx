import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/ui/tooltip';
import { ManagedRangeNodes } from './managed-range-nodes';
import { RangeInstanceNodeDirectory } from './range-instance-node-directory';
import { LearnerQuestionInstances } from './theory/learner-question-instances';

vi.mock('./use-admin-session', () => ({
  useAdminSession: () => ({
    isReady: true,
    token: 'learner-token',
    profile: { id: 'learner-1', username: 'stu01', role: 'user' },
    logout: vi.fn(),
  }),
}));

vi.mock('./theory/workspace', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./theory/workspace')>();
  return {
    ...actual,
    useTheoryRead: vi.fn(),
  };
});

import { useTheoryRead } from './theory/workspace';

describe('Platform port mapping UI on range directory and learner screens', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: vi.fn().mockResolvedValue(undefined) },
    });
  });

  afterEach(() => {
    cleanup();
  });

  it('displays mapped DNAT and VM addresses in RangeInstanceNodeDirectory without leaking raw FIP', async () => {
    render(
      <TooltipProvider>
        <RangeInstanceNodeDirectory
          allowActions={false}
          allowCredentials={false}
          nodes={[
            {
              id: 'web-ctr',
              label: 'Web 容器',
              kind: 'container',
              statusLabel: '运行中',
              ipAddresses: ['10.20.0.15'],
              publicEntry: { address: '10.37.129.100', ports: ['TCP 8080 → 80'] },
              hideRawPublicEntry: true,
              mappedEntries: [
                {
                  id: 'pm-dnat-1',
                  resourceType: 'range_dnat',
                  resourceId: 'range-1',
                  nodeKey: 'web-ctr',
                  label: 'DNAT 8080→80',
                  protocol: 'tcp',
                  publicHost: 'localhost',
                  publicPort: 32011,
                  targetPort: 8080,
                  accessAddress: 'localhost:32011',
                },
              ],
            },
          ]}
        />
      </TooltipProvider>,
    );

    expect(screen.getByText(/localhost:32011/)).toBeTruthy();
    expect(screen.queryByText(/10\.37\.129\.100/)).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '复制访问入口 localhost:32011' }));
    await waitFor(() => {
      expect(navigator.clipboard.writeText).toHaveBeenCalledWith('localhost:32011');
    });
  });

  it('displays platform mapped entries on learner practical screen and hides raw OpenStack FIP', async () => {
    vi.mocked(useTheoryRead).mockReturnValue({
      data: {
        items: [
          {
            id: 'vm-1',
            name: 'lab-vm',
            state: 'running',
            version: '2026-12-15T00:00:00.000Z',
            mode: 'single',
            kind: 'vm',
            accessMode: 'platform_port_mapping',
            targetAccessMode: 'platform_port_mapping',
            action: null,
            entries: [{ ip: '10.37.129.88', ports: [22] }],
            platformPortMappings: [
              {
                id: 'pm-1',
                resourceType: 'single_vm',
                resourceId: 'vm-1',
                nodeKey: 'single-ecs',
                label: 'SSH',
                protocol: 'tcp',
                publicHost: 'localhost',
                publicPort: 32001,
                targetPort: 22,
                accessAddress: 'localhost:32001',
              },
            ],
          },
          {
            id: 'range-1',
            name: 'hybrid-range',
            state: 'running',
            version: '2026-12-15T00:00:00.000Z',
            mode: 'range',
            accessMode: 'platform_port_mapping',
            targetAccessMode: 'platform_port_mapping',
            action: null,
            platformPortMappings: [
              {
                id: 'pm-dnat',
                resourceType: 'range_dnat',
                resourceId: 'range-1',
                nodeKey: 'dnat-web-tcp-8080',
                label: 'DNAT 8080→80',
                protocol: 'tcp',
                publicHost: 'localhost',
                publicPort: 32003,
                targetPort: 8080,
                accessAddress: 'localhost:32003',
              },
            ],
            nodes: [
              {
                id: 'vm-node',
                name: '跳板机',
                state: 'running',
                kind: 'vm',
                accessMode: 'platform_port_mapping',
                targetAccessMode: 'platform_port_mapping',
                entries: [{ ip: '10.37.129.99', ports: [22] }],
                platformPortMappings: [
                  {
                    id: 'pm-node-ssh',
                    resourceType: 'range_vm',
                    resourceId: 'range-1',
                    nodeKey: 'vm-node',
                    label: 'SSH',
                    protocol: 'tcp',
                    publicHost: 'localhost',
                    publicPort: 32004,
                    targetPort: 22,
                    accessAddress: 'localhost:32004',
                  },
                ],
                canStart: false,
                canStop: true,
                canReboot: true,
              },
            ],
          },
        ],
      },
      error: null,
      retry: vi.fn(),
    } as never);

    render(
      <TooltipProvider>
        <LearnerQuestionInstances
          endpoint="/learner/tasks/t1/items/i1/instances"
          api={{ source: 'ws-1', request: vi.fn(), canOpen: () => true, allowed: () => true, downloadAttachment: vi.fn() } as never}
        />
      </TooltipProvider>,
    );

    expect(screen.getByText('localhost:32001')).toBeTruthy();
    expect(screen.getByText('localhost:32003')).toBeTruthy();
    expect(screen.getByText('localhost:32004')).toBeTruthy();
    expect(screen.queryByText(/10\.37\.129\.88/)).toBeNull();
    expect(screen.queryByText(/10\.37\.129\.99/)).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '复制访问入口 localhost:32003' }));
    await waitFor(() => {
      expect(navigator.clipboard.writeText).toHaveBeenCalledWith('localhost:32003');
    });
  });

  it('suppresses raw OpenStack FIP and surfaces node + container DNAT mappings in ManagedRangeNodes', async () => {
    vi.mocked(useTheoryRead).mockReturnValue({
      data: {
        version: '2026-12-15T00:00:00.000Z',
        targetAccessMode: 'platform_port_mapping',
        platformPortMappings: [
          {
            id: 'pm-vm-ssh',
            resourceType: 'range_vm',
            resourceId: 'range-1',
            nodeKey: 'vm-1',
            label: 'SSH',
            protocol: 'tcp',
            publicHost: 'localhost',
            publicPort: 32005,
            targetPort: 22,
            accessAddress: 'localhost:32005',
          },
          {
            id: 'pm-ctr-dnat',
            resourceType: 'range_dnat',
            resourceId: 'range-1',
            nodeKey: 'dnat-ctr-1-tcp-8080',
            label: 'DNAT 8080→80',
            protocol: 'tcp',
            publicHost: 'localhost',
            publicPort: 32019,
            targetPort: 8080,
            accessAddress: 'localhost:32019',
          },
        ],
        nodes: [
          {
            id: 'vm-1',
            name: 'Target VM',
            state: 'running',
            ip: '10.37.129.199',
            targetAccessMode: 'platform_port_mapping',
            platformPortMappings: [
              {
                id: 'pm-vm-ssh',
                resourceType: 'range_vm',
                resourceId: 'range-1',
                nodeKey: 'vm-1',
                label: 'SSH',
                protocol: 'tcp',
                publicHost: 'localhost',
                publicPort: 32005,
                targetPort: 22,
                accessAddress: 'localhost:32005',
              },
            ],
            canStart: false,
            canStop: true,
            canReboot: true,
            operation: null,
          },
        ],
      },
      error: null,
      retry: vi.fn(),
    } as never);

    render(
      <TooltipProvider>
        <ManagedRangeNodes
          openWithFacts
          canControl
          isPlatformAdmin={false}
          endpoint="/admin/ranges/range-1/delegated"
          scope="ws-1"
          request={vi.fn() as never}
        />
      </TooltipProvider>,
    );

    expect(await screen.findByText(/localhost:32005/)).toBeTruthy();
    expect(screen.getByText(/localhost:32019/)).toBeTruthy();
    expect(screen.queryByText(/10\.37\.129\.199/)).toBeNull();
  });
});
