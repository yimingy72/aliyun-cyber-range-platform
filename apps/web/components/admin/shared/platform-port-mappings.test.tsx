import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/ui/tooltip';
import { ManagePortMappingsDialog, PlatformMappedEntryCell, parseExtraMappedPortsInput } from './platform-port-mappings';
import type { PlatformAccessEntry } from '@/lib/admin-types';

const apiMocks = vi.hoisted(() => ({
  fetchOpenStackPortMappings: vi.fn(),
  createOpenStackPortMapping: vi.fn(),
  deleteOpenStackPortMapping: vi.fn(),
}));
vi.mock('@/lib/admin-api', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/admin-api')>()), ...apiMocks }));

const SAMPLE: PlatformAccessEntry[] = [
  { id: 'pm-ssh', resourceType: 'single_vm', resourceId: 'inst-1', nodeKey: 'single-ecs', label: 'SSH', protocol: 'tcp', publicHost: 'localhost', publicPort: 32001, targetPort: 22, accessAddress: 'localhost:32001' },
  { id: 'pm-http', resourceType: 'single_vm', resourceId: 'inst-1', nodeKey: 'single-ecs', label: 'TCP :80', protocol: 'tcp', publicHost: 'localhost', publicPort: 32002, targetPort: 80, accessAddress: 'localhost:32002' },
];

describe('platform-port-mappings', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: vi.fn().mockResolvedValue(undefined) } });
  });
  afterEach(cleanup);

  it('validates extra mapped ports and blocks forbidden Docker daemon ports 2375/2376', () => {
    expect(parseExtraMappedPortsInput('')).toEqual({ ports: [], error: null });
    expect(parseExtraMappedPortsInput('80, 8080，80 443')).toEqual({ ports: [80, 8080, 443], error: null });
    expect(parseExtraMappedPortsInput('80,81,82,83,84,85').error).toMatch(/最多允许指定 5 个/);
    expect(parseExtraMappedPortsInput('70000').error).toMatch(/超出范围/);
    for (const bad of ['abc', '80.5', '80abc']) expect(parseExtraMappedPortsInput(bad).error).toMatch(/无效/);
    for (const forbidden of ['2375', '2376']) expect(parseExtraMappedPortsInput(forbidden).error).toMatch(/禁止映射宿主机管理端口/);
  });

  it('renders primary entry with +N badge, copy action, and showAll compact labels', async () => {
    const view = render(<PlatformMappedEntryCell entries={SAMPLE} />);
    expect(screen.getByText('localhost:32001 (SSH)')).toBeTruthy();
    expect(screen.getByText('+1')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '复制访问入口 localhost:32001' }));
    await waitFor(() => expect(navigator.clipboard.writeText).toHaveBeenCalledWith('localhost:32001'));

    view.rerender(<PlatformMappedEntryCell entries={SAMPLE} showAll />);
    expect(screen.getByText('localhost:32002 (:80)')).toBeTruthy();
  });

  it('adds/deletes custom VM port mappings, blocks 2375/2376, and hides write controls when canControl is false', async () => {
    apiMocks.fetchOpenStackPortMappings.mockResolvedValue({ targetAccessMode: 'platform_port_mapping', items: SAMPLE });
    apiMocks.createOpenStackPortMapping.mockResolvedValue({ ...SAMPLE[1]!, id: 'pm-8080', label: 'Web', publicPort: 32005, targetPort: 8080, accessAddress: 'localhost:32005' });
    apiMocks.deleteOpenStackPortMapping.mockResolvedValue({ ok: true, id: 'pm-http', released: true });

    const onChanged = vi.fn();
    const view = render(
      <TooltipProvider>
        <ManagePortMappingsDialog apiBaseUrl="https://localhost:8443/api" token="tok" resourceId="inst-1" instanceName="vm-1" onClose={vi.fn()} onChanged={onChanged} />
      </TooltipProvider>,
    );
    await screen.findByText('localhost:32001');
    expect(screen.queryByRole('button', { name: '删除端口映射 localhost:32001' })).toBeNull();

    fireEvent.change(screen.getByLabelText('目标端口'), { target: { value: '2375' } });
    fireEvent.click(screen.getByRole('button', { name: /添加映射/ }));
    expect(await screen.findByText(/禁止映射宿主机管理端口（2375）/)).toBeTruthy();

    fireEvent.change(screen.getByLabelText('目标端口'), { target: { value: '8080' } });
    fireEvent.change(screen.getByLabelText('备注标签（可选）'), { target: { value: 'Web' } });
    fireEvent.click(screen.getByRole('button', { name: /添加映射/ }));
    await screen.findByText('localhost:32005');

    fireEvent.click(screen.getByRole('button', { name: '删除端口映射 localhost:32002' }));
    await waitFor(() => expect(screen.queryByText('localhost:32002')).toBeNull());
    expect(onChanged).toHaveBeenCalledTimes(2);

    view.rerender(<ManagePortMappingsDialog apiBaseUrl="https://localhost:8443/api" token="tok" resourceId="inst-1" instanceName="vm-1" canControl={false} onClose={vi.fn()} />);
    expect(screen.queryByLabelText('目标端口')).toBeNull();
  });
});
