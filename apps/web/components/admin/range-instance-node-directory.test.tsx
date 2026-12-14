// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RangeInstanceNodeDirectory, type RangeNodeDnsVerification } from './range-instance-node-directory';

beforeEach(() => vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} }));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
const host = {
  id: 'member', label: '域成员', kind: 'ecs', statusLabel: '运行中', cloudStatus: 'Running',
  dns: { servers: ['10.0.50.10'], nicIds: ['member-nic-1'], domain: 'lab.example' },
};
const verification: RangeNodeDnsVerification = {
  status: 'verified', method: 'readback',
  expected: [{ nicId: 'member-nic-1', privateIp: '10.0.50.20', servers: ['10.0.50.10'] }],
  actual: [{ nicId: 'member-nic-1', privateIp: '10.0.50.20', servers: ['10.0.50.10'] }],
  resolutionStatus: 'verified',
};

describe('range node DNS verification', () => {
  it('omits credential and action columns for readers while retaining authorized fields', () => {
    const { rerender } = render(<RangeInstanceNodeDirectory nodes={[{ ...host, account: 'root', password: 'private-password' }]}
      allowCredentials={false} allowControl={false} allowVnc={false} allowPackImage={false} />);
    const table = screen.getByRole('table', { name: '实例节点目录' });
    expect(within(table).getAllByRole('columnheader').map(header => header.textContent)).toEqual(['实例名', 'IP 地址', '镜像信息', '状态']);
    expect(within(table).getAllByRole('cell')).toHaveLength(4);
    expect(within(table).queryByText('仅查看')).toBeNull();
    expect(within(table).queryByText('未获凭据读取权限')).toBeNull();
    expect(within(table).queryByRole('button', { name: '复制密码' })).toBeNull();
    rerender(<RangeInstanceNodeDirectory nodes={[{ ...host, account: 'root', password: 'private-password' }]} />);
    expect(within(table).getAllByRole('columnheader').map(header => header.textContent)).toEqual(['实例名', 'IP 地址', '账号信息', '镜像信息', '状态', '操作']);
    expect(within(table).getAllByRole('cell')).toHaveLength(6);
    expect(within(table).getByRole('columnheader', { name: '账号信息' })).toBeTruthy();
    expect(within(table).getByRole('columnheader', { name: '操作' })).toBeTruthy();
    expect(within(table).getByRole('button', { name: '复制密码' })).toBeTruthy();
    expect(within(table).getByRole('button', { name: '打开 VNC' })).toBeTruthy();
  });

  it('shows image column directly at 1280px and 1440px desktop widths without any more-info toggle', () => {
    for (const width of [999, 1159]) {
      vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(width);
      const { unmount } = render(<RangeInstanceNodeDirectory nodes={[{ ...host, imageName: 'Ubuntu 24.04 基线镜像', ipAddresses: ['192.0.2.7'] }]} />);
      const row = screen.getByText('域成员').closest('tr')!;
      expect(Array.from(row.cells, cell => cell.dataset.columnId)).toEqual(['name', 'address', 'account', 'image', 'status', 'actions']);
      expect(within(row).getByText('Ubuntu 24.04 基线镜像')).toBeTruthy();
      expect(row.querySelector('[data-instance-details]')).toBeNull();
      unmount();
    }
  });

  it('keeps narrow node actions visible, surfaces inline image without toggle when credentials are hidden, and excludes restricted fields', () => {
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(345);
    const { rerender } = render(<RangeInstanceNodeDirectory allowCredentials={false} nodes={[{ ...host, imageName: '离线镜像', ipAddresses: ['192.0.2.7'] }]} />);
    const row = screen.getByText('域成员').closest('tr')!;
    expect(Array.from(row.cells, cell => cell.dataset.columnId)).toEqual(['name', 'status', 'actions']);
    expect(within(row).getByText('运行中')).toBeTruthy();
    expect(within(row).getByRole('button', { name: '打开 VNC' })).toBeTruthy();
    expect(within(row).getByText('离线镜像')).toBeTruthy();
    expect(within(row).getByText(/192\.0\.2\.7/)).toBeTruthy();
    expect(within(row).queryByText('账号信息')).toBeNull();
    expect(row.querySelector('[data-instance-details]')).toBeNull();

    rerender(<RangeInstanceNodeDirectory allowCredentials nodes={[{ ...host, account: 'root', password: 'secret', imageName: '离线镜像', ipAddresses: ['192.0.2.7'] }]} />);
    fireEvent.click(screen.getByRole('button', { name: '展开字段 域成员' }));
    const details = within(screen.getByText('离线镜像').closest('tr')!);
    expect(details.getByText('账号信息')).toBeTruthy();
    expect(details.queryByText('实例名')).toBeNull();
  });

  it('keeps empty and loading rows aligned with the readable columns', () => {
    const { rerender } = render(<RangeInstanceNodeDirectory nodes={[]} allowCredentials={false} allowActions={false} />);
    expect(screen.getAllByRole('columnheader')).toHaveLength(4);
    expect(screen.getByRole('cell').getAttribute('colspan')).toBe('4');
    rerender(<RangeInstanceNodeDirectory nodes={[]} allowCredentials={false} allowActions={false} isLoading />);
    expect(screen.getAllByRole('columnheader')).toHaveLength(4);
    expect(screen.getByRole('cell').getAttribute('colspan')).toBe('4');
  });

  it('offers verification only for configured running hosts and disables another submit while pending', () => {
    const onNodeAction = vi.fn();
    const { rerender } = render(<RangeInstanceNodeDirectory nodes={[host]} onNodeAction={onNodeAction} />);
    fireEvent.click(screen.getByRole('button', { name: '核验 DNS' }));
    expect(onNodeAction).toHaveBeenCalledWith('member', 'verify-dns');
    rerender(<RangeInstanceNodeDirectory nodes={[host]} onNodeAction={onNodeAction} pendingAction={{ nodeId: 'member', action: 'verify-dns' }} />);
    expect((screen.getByRole('button', { name: '核验中...' }) as HTMLButtonElement).disabled).toBe(true);
    rerender(<RangeInstanceNodeDirectory nodes={[{ ...host, cloudStatus: 'Stopped' }]} onNodeAction={onNodeAction} />);
    expect((screen.getByRole('button', { name: '核验 DNS' }) as HTMLButtonElement).disabled).toBe(true);
    rerender(<RangeInstanceNodeDirectory nodes={[{ ...host, dns: undefined }]} onNodeAction={onNodeAction} />);
    expect(screen.queryByRole('button', { name: '核验 DNS' })).toBeNull();
  });
  it('keeps cloud Running independent from missing DNS proof', () => {
    render(<RangeInstanceNodeDirectory nodes={[host]} allowActions={false} />);
    expect(screen.getByText('运行中')).toBeTruthy();
    expect(screen.getByText('DNS 未验证')).toBeTruthy();
    expect(screen.queryByText('DNS 已生效')).toBeNull();
  });
  it('shows verified DNS only when returned with guest proof', () => {
    render(<RangeInstanceNodeDirectory nodes={[{ ...host, dnsVerification: verification }]} allowActions={false} />);
    expect(screen.getByText('DNS 已生效').className).toContain('admin-pill-success');
  });
  it('shows failure without changing Running and explains that the host will not be recreated', async () => {
    render(<RangeInstanceNodeDirectory nodes={[{ ...host, dnsVerification: { ...verification, status: 'failed', resolutionStatus: 'failed' } }]} allowActions={false} />);
    const status = screen.getByText('DNS 验证失败');
    fireEvent.focus(status);
    await waitFor(() => expect(screen.getAllByText(/失败不会自动重建实例/).length).toBeGreaterThan(0));
    expect(screen.getByText('运行中')).toBeTruthy();
    expect(screen.getAllByText(/实际 · 10.0.50.20：10.0.50.10/).length).toBeGreaterThan(0);
  });
  it('does not add a DNS state to automatic DNS hosts', () => {
    render(<RangeInstanceNodeDirectory nodes={[{ ...host, dns: undefined }]} allowActions={false} />);
    expect(screen.queryByText(/DNS 未验证/)).toBeNull();
  });
  it('reports unselected NIC changes independently of verified selected DNS', async () => {
    render(<RangeInstanceNodeDirectory nodes={[{...host,dnsVerification:{...verification,preservationStatus:'changed'}}]} allowActions={false} />);
    fireEvent.focus(screen.getByText('DNS 已生效'));
    await waitFor(() => expect(screen.getAllByText(/未选网卡 DNS 已变化/).length).toBeGreaterThan(0));
    expect(screen.getByText('运行中')).toBeTruthy();
  });

});
