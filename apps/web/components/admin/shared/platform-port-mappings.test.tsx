import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/ui/tooltip';
import {
  ManagePortMappingsDialog,
  PlatformMappedEntryCell,
  parseExtraMappedPortsInput,
} from './platform-port-mappings';
import type { PlatformAccessEntry } from '@/lib/admin-types';

const apiMocks = vi.hoisted(() => ({
  fetchOpenStackPortMappings: vi.fn(),
  createOpenStackPortMapping: vi.fn(),
  deleteOpenStackPortMapping: vi.fn(),
}));

vi.mock('@/lib/admin-api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/admin-api')>();
  return {
    ...actual,
    fetchOpenStackPortMappings: apiMocks.fetchOpenStackPortMappings,
    createOpenStackPortMapping: apiMocks.createOpenStackPortMapping,
    deleteOpenStackPortMapping: apiMocks.deleteOpenStackPortMapping,
  };
});

const SAMPLE_VM_ENTRIES: PlatformAccessEntry[] = [
  {
    id: 'pm-ssh',
    resourceType: 'single_vm',
    resourceId: 'inst-1',
    nodeKey: 'single-ecs',
    label: 'SSH',
    protocol: 'tcp',
    publicHost: 'localhost',
    publicPort: 32001,
    targetPort: 22,
    accessAddress: 'localhost:32001',
  },
  {
    id: 'pm-http',
    resourceType: 'single_vm',
    resourceId: 'inst-1',
    nodeKey: 'single-ecs',
    label: 'TCP :80',
    protocol: 'tcp',
    publicHost: 'localhost',
    publicPort: 32002,
    targetPort: 80,
    accessAddress: 'localhost:32002',
  },
];

describe('platform-port-mappings shared helpers and UI', () => {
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

  it('validates and deduplicates extra mapped ports input', () => {
    expect(parseExtraMappedPortsInput('')).toEqual({ ports: [], error: null });
    expect(parseExtraMappedPortsInput('80, 8080，80 443')).toEqual({
      ports: [80, 8080, 443],
      error: null,
    });
    expect(parseExtraMappedPortsInput('80,81,82,83,84,85').error).toMatch(/最多允许指定 5 个/);
    expect(parseExtraMappedPortsInput('70000').error).toMatch(/超出范围/);
    expect(parseExtraMappedPortsInput('abc').error).toMatch(/无效/);
    expect(parseExtraMappedPortsInput('80.5').error).toMatch(/无效/);
    expect(parseExtraMappedPortsInput('80abc').error).toMatch(/无效/);
    expect(parseExtraMappedPortsInput('2375').error).toMatch(/禁止映射宿主机管理端口/);
    expect(parseExtraMappedPortsInput('2376').error).toMatch(/禁止映射宿主机管理端口/);
  });

  it('renders compact primary mapped entry with +N badge and one-click copy without requiring outer TooltipProvider', async () => {
    render(<PlatformMappedEntryCell entries={SAMPLE_VM_ENTRIES} />);

    expect(screen.getByText('localhost:32001 (SSH)')).toBeTruthy();
    expect(screen.getByText('+1')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '复制访问入口 localhost:32001' }));
    await waitFor(() => {
      expect(navigator.clipboard.writeText).toHaveBeenCalledWith('localhost:32001');
    });
  });

  it('shortens TCP :port labels to :port in showAll mode for compact display', () => {
    render(<PlatformMappedEntryCell entries={SAMPLE_VM_ENTRIES} showAll />);

    expect(screen.getByText('localhost:32001 (SSH)')).toBeTruthy();
    expect(screen.getByText('localhost:32002 (:80)')).toBeTruthy();
  });

  it('renders single container TCP entry as localhost:32002 (TCP)', () => {
    render(
      <TooltipProvider>
        <PlatformMappedEntryCell
          entries={[
            {
              id: 'pm-ctr',
              resourceType: 'single_container',
              resourceId: 'lease-1',
              nodeKey: 'single-container',
              label: 'TCP :80',
              protocol: 'tcp',
              publicHost: 'localhost',
              publicPort: 32002,
              targetPort: 80,
              accessAddress: 'localhost:32002',
            },
          ]}
        />
      </TooltipProvider>,
    );

    expect(screen.getByText('localhost:32002 (TCP)')).toBeTruthy();
  });

  it('manages custom VM port mappings (read-only default SSH, add, and delete custom port)', async () => {
    apiMocks.fetchOpenStackPortMappings.mockResolvedValue({
      targetAccessMode: 'platform_port_mapping',
      items: SAMPLE_VM_ENTRIES,
    });
    apiMocks.createOpenStackPortMapping.mockResolvedValue({
      id: 'pm-8080',
      resourceType: 'single_vm',
      resourceId: 'inst-1',
      nodeKey: 'single-ecs',
      label: 'Web',
      protocol: 'tcp',
      publicHost: 'localhost',
      publicPort: 32005,
      targetPort: 8080,
      accessAddress: 'localhost:32005',
    });
    apiMocks.deleteOpenStackPortMapping.mockResolvedValue({ ok: true, id: 'pm-http', released: true });

    const onChanged = vi.fn();
    render(
      <TooltipProvider>
        <ManagePortMappingsDialog
          apiBaseUrl="https://localhost:8443/api"
          token="tok"
          resourceId="inst-1"
          instanceName="ubuntu-vm-1"
          onClose={vi.fn()}
          onChanged={onChanged}
        />
      </TooltipProvider>,
    );

    await screen.findByText('localhost:32001');
    expect(screen.getByText('默认')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '删除端口映射 localhost:32001' })).toBeNull();
    expect(screen.getByRole('button', { name: '删除端口映射 localhost:32002' })).toBeTruthy();

    fireEvent.change(screen.getByLabelText('目标端口'), { target: { value: '8080' } });
    fireEvent.change(screen.getByLabelText('备注标签（可选）'), { target: { value: 'Web' } });
    fireEvent.click(screen.getByRole('button', { name: /添加映射/ }));

    await screen.findByText('localhost:32005');
    expect(apiMocks.createOpenStackPortMapping).toHaveBeenCalledWith('https://localhost:8443/api', 'tok', {
      resourceType: 'single_vm',
      resourceId: 'inst-1',
      targetPort: 8080,
      label: 'Web',
    });
    expect(onChanged).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: '删除端口映射 localhost:32002' }));
    await waitFor(() => {
      expect(screen.queryByText('localhost:32002')).toBeNull();
    });
    expect(apiMocks.deleteOpenStackPortMapping).toHaveBeenCalledWith('https://localhost:8443/api', 'tok', 'pm-http');
    expect(onChanged).toHaveBeenCalledTimes(2);
  });

  it('rejects non-integer and forbidden management ports (2375/2376) inside ManagePortMappingsDialog', async () => {
    apiMocks.fetchOpenStackPortMappings.mockResolvedValue({
      targetAccessMode: 'platform_port_mapping',
      items: SAMPLE_VM_ENTRIES,
    });

    render(
      <ManagePortMappingsDialog
        apiBaseUrl="https://localhost:8443/api"
        token="tok"
        resourceId="inst-1"
        instanceName="ubuntu-vm-1"
        onClose={vi.fn()}
      />,
    );

    await screen.findByText('localhost:32001');
    const portInput = screen.getByLabelText('目标端口');
    const submitBtn = screen.getByRole('button', { name: /添加映射/ });

    for (const bad of ['80.5', '80abc']) {
      fireEvent.change(portInput, { target: { value: bad } });
      fireEvent.click(submitBtn);
      expect(await screen.findByText(/纯整数/)).toBeTruthy();
    }
    for (const forbidden of ['2375', '2376']) {
      fireEvent.change(portInput, { target: { value: forbidden } });
      fireEvent.click(submitBtn);
      expect(await screen.findByText(new RegExp(`禁止映射宿主机管理端口（${forbidden}）`))).toBeTruthy();
    }
    expect(apiMocks.createOpenStackPortMapping).not.toHaveBeenCalled();
  });

  it('hides add/delete controls in ManagePortMappingsDialog when canControl is false', async () => {
    apiMocks.fetchOpenStackPortMappings.mockResolvedValue({
      targetAccessMode: 'platform_port_mapping',
      items: SAMPLE_VM_ENTRIES,
    });

    render(
      <ManagePortMappingsDialog
        apiBaseUrl="https://localhost:8443/api"
        token="tok"
        resourceId="inst-1"
        instanceName="ubuntu-vm-1"
        canControl={false}
        onClose={vi.fn()}
      />,
    );

    await screen.findByText('localhost:32002');
    expect(screen.queryByRole('button', { name: /删除端口映射/ })).toBeNull();
    expect(screen.queryByLabelText('目标端口')).toBeNull();
    expect(screen.queryByRole('button', { name: /添加映射/ })).toBeNull();
  });
});
