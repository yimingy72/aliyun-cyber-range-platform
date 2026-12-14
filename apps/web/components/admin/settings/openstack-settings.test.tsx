import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CloudWorkspaceView } from '@/lib/admin-types';

const {
  listMock,
  saveMock,
  backupMock,
  testConnMock,
  discoverMock,
  state,
} = vi.hoisted(() => ({
  listMock: vi.fn(),
  saveMock: vi.fn(),
  backupMock: vi.fn(),
  testConnMock: vi.fn(),
  discoverMock: vi.fn(),
  state: { workspaceId: 'os-ws-1' },
}));

vi.mock('next/navigation', () => ({ useRouter: () => ({ replace: vi.fn() }) }));
vi.mock('@/lib/admin-api', async () => ({
  ...(await vi.importActual<typeof import('@/lib/admin-api')>('@/lib/admin-api')),
  fetchCloudWorkspaces: listMock,
  saveCloudAccount: saveMock,
  platformBackup: backupMock,
  testOpenStackConnection: testConnMock,
  discoverOpenStackResources: discoverMock,
}));
vi.mock('../use-admin-session', () => ({
  useAdminSession: () => ({
    token: 'test-token',
    profile: { id: 'admin-1', username: 'admin', role: 'admin', isPlatformManager: true },
    isAdmin: true,
    isReady: true,
    logout: vi.fn(),
  }),
}));
vi.mock('../admin-page-cache', () => ({ useAdminRouteIsActive: () => true }));

const openStackWorkspace: CloudWorkspaceView = {
  id: 'os-ws-1',
  provider: 'openstack',
  accountUid: 'keystone:proj-001',
  displayName: '实验室 OpenStack 集群',
  isReadOnly: false,
  activeCloudAccountContextId: 'ctx-os-1',
  contexts: [
    {
      id: 'ctx-os-1',
      cloudWorkspaceId: 'os-ws-1',
      provider: 'openstack',
      accountUid: 'keystone:proj-001',
      displayName: '实验室 OpenStack 集群',
      regionId: 'RegionOne',
      zoneId: 'nova',
      isActive: true,
      status: 'ready',
      imageImportBucket: '',
      bucketStatus: 'ready',
      providerConfig: {
        authUrl: 'https://keystone.lab.local:5000/v3',
        authType: 'application_credential',
        projectId: 'proj-001',
        projectName: 'cyber-range',
        userDomainName: 'Default',
        projectDomainName: 'Default',
        externalNetworkId: 'ext-net-1',
        externalNetworkName: 'public',
        powerStopMode: 'os-stop',
      },
    },
  ],
  capabilities: {
    provisioning: true,
    rangeProvisioning: true,
    imageImport: true,
    imageExport: true,
    objectStorage: true,
    billingSync: false,
    powerControl: true,
    nodeReset: true,
    expiryUpdate: true,
    guestDnsCommand: false,
    platformBackup: true,
    containerSingle: true,
    containerNetwork: true,
    containerMixedNetwork: true,
  },
};

vi.mock('../cloud-workspace-provider', () => ({
  cloudProviderLabel: (provider: string) =>
    provider === 'tencent_cloud' ? '腾讯云' : provider === 'openstack' ? 'OpenStack' : '阿里云',
  useCloudWorkspace: () => ({
    workspace: openStackWorkspace,
    profile: { id: 'admin-1', username: 'admin', role: 'admin', isPlatformManager: true },
    isReady: true,
    isSwitching: false,
    refreshCurrent: async () => undefined,
    switchTo: vi.fn(),
  }),
}));

import { SettingsScreen } from './settings-screen';

describe('OpenStack settings & platform backup UI', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    listMock.mockResolvedValue([openStackWorkspace]);
    testConnMock.mockResolvedValue({
      ok: true,
      provider: 'openstack',
      valid: true,
      projectId: 'proj-001',
      projectName: 'cyber-range',
      accountUid: 'keystone:proj-001',
      regions: ['RegionOne'],
      services: ['identity', 'compute', 'network', 'image', 'volumev3', 'object-store'],
      expiresAt: '2026-12-15T00:00:00Z',
      clockSkewSeconds: 42,
      clockSkewWarning: '控制节点与 OpenStack Keystone 时钟相差 42 秒，请检查 NTP 同步。',
    });
    discoverMock.mockResolvedValue({
      provider: 'openstack',
      accountUid: 'keystone:proj-001',
      projectId: 'proj-001',
      projectName: 'cyber-range',
      selectedRegionId: 'RegionOne',
      regions: [{ id: 'RegionOne' }],
      availabilityZones: [{ zoneName: 'nova', available: true }],
      externalNetworks: [{ id: 'ext-net-1', name: 'public', isExternal: true }],
      flavors: [{ id: 'flv-1', name: 'm1.medium', vcpus: 2, ram: 4096, disk: 40 }],
    });
    saveMock.mockResolvedValue(openStackWorkspace.contexts[0]);
  });

  afterEach(cleanup);

  it('renders OpenStack Keystone v3 form, tests connectivity with NTP clock skew warning, and saves providerConfig', async () => {
    render(<SettingsScreen apiBaseUrl="https://api.test" />);
    await screen.findByText('实验室 OpenStack 集群');
    expect(screen.getByRole('tab', { name: 'OpenStack' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '绑定OpenStack账号' }));
    const dialog = await screen.findByRole('dialog', { name: '绑定 OpenStack 账号' });

    fireEvent.change(within(dialog).getByLabelText('Keystone v3 认证地址（Auth URL）'), {
      target: { value: 'https://keystone.lab.local:5000/v3' },
    });
    fireEvent.change(within(dialog).getByLabelText('应用凭据 ID'), {
      target: { value: 'app-cred-id-01' },
    });
    fireEvent.change(within(dialog).getByLabelText('应用凭据密钥'), {
      target: { value: 'app-cred-secret-01' },
    });

    fireEvent.click(within(dialog).getByRole('button', { name: '测试连通性并加载资源' }));
    expect(await within(dialog).findByText(/时钟偏差警告.*42 秒/)).toBeTruthy();
    expect(within(dialog).getByText(/连通成功.*cyber-range/)).toBeTruthy();

    fireEvent.click(within(dialog).getByRole('button', { name: '验证并保存' }));
    await screen.findByText('账号已保存。');
    expect(saveMock).toHaveBeenCalledWith(
      'https://api.test',
      'test-token',
      expect.objectContaining({
        provider: 'openstack',
        accessKeyId: 'app-cred-id-01',
        accessKeySecret: 'app-cred-secret-01',
        regionId: 'RegionOne',
        zoneId: 'nova',
        providerConfig: expect.objectContaining({
          authUrl: 'https://keystone.lab.local:5000/v3',
          authType: 'application_credential',
          externalNetworkId: 'ext-net-1',
          powerStopMode: 'os-stop',
        }),
      }),
    );
  });

  it('hides Alibaba OSS bucket menu and opens OpenStack Swift/local platform backup sheet', async () => {
    backupMock.mockResolvedValue({
      state: 'saved',
      message: '检测到 1 份 OpenStack 备份（Swift 容器 cyber-range-backups 可用）。',
      location: { bucket: 'cyber-range-backups', regionId: 'RegionOne' },
      storageMode: 'swift',
      backupDir: '/data/cyber-range/backups',
      swiftContainer: 'cyber-range-backups',
      backups: [
        {
          timestamp: '20261214T080000Z',
          hasManifest: true,
          hasSha256Sums: true,
          swiftUploaded: true,
          cinderSnapshotRecorded: false,
          createdAt: '2026-12-14T08:00:00Z',
        },
      ],
    });

    render(<SettingsScreen apiBaseUrl="https://api.test" />);
    await screen.findByText('实验室 OpenStack 集群');
    fireEvent.keyDown(screen.getByRole('button', { name: '账号“实验室 OpenStack 集群”的更多操作' }), { key: 'ArrowDown' });
    await screen.findByRole('menu');
    expect(screen.queryByRole('menuitem', { name: '镜像导入存储桶' })).toBeNull();

    fireEvent.click(screen.getByRole('menuitem', { name: '平台数据备份' }));
    expect(await screen.findByText('Swift 对象存储')).toBeTruthy();
    expect(screen.getByText('20261214T080000Z')).toBeTruthy();
    expect(screen.getByRole('button', { name: '立即备份并同步 Swift' })).toBeTruthy();
    await waitFor(() => expect(backupMock).toHaveBeenCalledWith('https://api.test', 'test-token', 'os-ws-1', 'status'));
  });

  it('does not treat local backup directory as Swift container name in OpenStack local mode', async () => {
    backupMock.mockResolvedValue({
      state: 'saved',
      message: '本地目录备份正常。',
      location: { bucket: '/data/cyber-range/backups', regionId: 'RegionOne' },
      storageMode: 'local',
      backupDir: '/data/cyber-range/backups',
      swiftContainer: null,
      backups: [],
    });

    render(<SettingsScreen apiBaseUrl="https://api.test" />);
    await screen.findByText('实验室 OpenStack 集群');
    fireEvent.keyDown(screen.getByRole('button', { name: '账号“实验室 OpenStack 集群”的更多操作' }), { key: 'ArrowDown' });
    await screen.findByRole('menu');
    fireEvent.click(screen.getByRole('menuitem', { name: '平台数据备份' }));

    expect(await screen.findByText('本地目录备份')).toBeTruthy();
    expect(screen.getByText('未绑定（仅本地保留）')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '绑定 Swift 容器' }));
    const input = screen.getByLabelText('Swift 备份容器名称') as HTMLInputElement;
    expect(input.value).toBe('');
    expect(input.maxLength).toBe(128);
  });

  it('recognizes manual External Network UUID vs name in OpenStack Keystone form', async () => {
    render(<SettingsScreen apiBaseUrl="https://api.test" />);
    await screen.findByText('实验室 OpenStack 集群');
    fireEvent.click(screen.getByRole('button', { name: '绑定OpenStack账号' }));
    const dialog = await screen.findByRole('dialog', { name: '绑定 OpenStack 账号' });

    fireEvent.change(within(dialog).getByLabelText('Keystone v3 认证地址（Auth URL）'), {
      target: { value: 'https://keystone.lab.local:5000/v3' },
    });
    fireEvent.change(within(dialog).getByLabelText('应用凭据 ID'), {
      target: { value: 'app-cred-id-02' },
    });
    fireEvent.change(within(dialog).getByLabelText('应用凭据密钥'), {
      target: { value: 'app-cred-secret-02' },
    });
    const uuid = 'a1b2c3d4-e5f6-4789-8012-3456789abcde';
    fireEvent.change(within(dialog).getByLabelText('External Network'), {
      target: { value: uuid },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: '验证并保存' }));
    await screen.findByText('账号已保存。');
    expect(saveMock).toHaveBeenCalledWith(
      'https://api.test',
      'test-token',
      expect.objectContaining({
        providerConfig: expect.objectContaining({
          externalNetworkId: uuid,
        }),
      }),
    );
  });
});
