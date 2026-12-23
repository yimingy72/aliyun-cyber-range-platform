import React, { useState } from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildOpenStackProviderConfig,
  createEmptyOpenStackForm,
  OpenStackAccountFormFields,
  type OpenStackFormState,
} from './openstack-account-form';

const { testRegistryMock } = vi.hoisted(() => ({
  testRegistryMock: vi.fn(),
}));

vi.mock('@/lib/admin-api', async () => ({
  ...(await vi.importActual<typeof import('@/lib/admin-api')>('@/lib/admin-api')),
  testOpenStackRegistryConnection: testRegistryMock,
}));

function StatefulHarness({ initial }: { initial?: OpenStackFormState }) {
  const [state, setState] = useState<OpenStackFormState>(() => initial ?? createEmptyOpenStackForm());
  return (
    <div>
      <OpenStackAccountFormFields
        apiBaseUrl="https://localhost:8443/api"
        token="test-token"
        state={state}
        onChange={setState}
        disabled={false}
      />
      <pre data-testid="serialized-config">{JSON.stringify(buildOpenStackProviderConfig(state))}</pre>
    </div>
  );
}

describe('OpenStackAccountFormFields remote OpenStack hardening config', () => {
  afterEach(() => {
    cleanup();
  });

  it('hydrates existing remote Swift, noVNC upstream, and containerHostPool settings into form state', () => {
    const form = createEmptyOpenStackForm({
      id: 'ctx-1',
      provider: 'openstack',
      accountUid: 'aabbccdd:proj1',
      regionId: 'RegionOne',
      zoneId: 'nova',
      displayName: 'Remote DC2',
      isActive: true,
      status: 'ready',
      imageImportBucket: '',
      bucketStatus: 'unconfigured',
      lastError: null,
      lastVerifiedAt: null,
      createdAt: '2026-12-15T00:00:00Z',
      updatedAt: '2026-12-15T00:00:00Z',
      providerConfig: {
        authUrl: 'https://keystone.dc2.example.com:5000/v3',
        authType: 'application_credential',
        swiftPublicBaseUrl: 'https://swift.dc2.example.com:8080',
        swiftBrowserDirect: false,
        novncUpstreamUrl: 'https://novnc.dc2.example.com:6080',
        containerHostPool: {
          managementNetworkId: '110e8400-e29b-41d4-a716-446655440011',
          managementSubnetId: '220e8400-e29b-41d4-a716-446655440022',
          managementSecurityGroupId: '330e8400-e29b-41d4-a716-446655440033',
          goldenImageId: '440e8400-e29b-41d4-a716-446655440044',
          registryPullHost: 'platform.example.com:8443',
          bootstrapEndpointUrl: 'https://platform.example.com:8443/api/internal/openstack/container-hosts/bootstrap-tls',
          platformSourceCidrs: ['203.0.113.10/32', '198.51.100.20/32'],
          externalPlatformMode: true,
        },
      },
    });

    expect(form.swiftPublicBaseUrl).toBe('https://swift.dc2.example.com:8080');
    expect(form.swiftForceStreamProxy).toBe(true);
    expect(form.novncUpstreamUrl).toBe('https://novnc.dc2.example.com:6080');
    expect(form.containerHostPool.managementNetworkId).toBe('110e8400-e29b-41d4-a716-446655440011');
    expect(form.containerHostPool.platformSourceCidrs).toBe('203.0.113.10/32, 198.51.100.20/32');
    expect(form.containerHostPool.externalPlatformMode).toBe(true);

    const rebuilt = buildOpenStackProviderConfig(form);
    expect(rebuilt.swiftBrowserDirect).toBe(false);
    expect(rebuilt.swiftPublicBaseUrl).toBe('https://swift.dc2.example.com:8080');
    expect(rebuilt.novncUpstreamUrl).toBe('https://novnc.dc2.example.com:6080');
    expect(rebuilt.containerHostPool).toEqual({
      managementNetworkId: '110e8400-e29b-41d4-a716-446655440011',
      managementSubnetId: '220e8400-e29b-41d4-a716-446655440022',
      managementSecurityGroupId: '330e8400-e29b-41d4-a716-446655440033',
      goldenImageId: '440e8400-e29b-41d4-a716-446655440044',
      registryPullHost: 'platform.example.com:8443',
      bootstrapEndpointUrl: 'https://platform.example.com:8443/api/internal/openstack/container-hosts/bootstrap-tls',
      platformSourceCidrs: ['203.0.113.10/32', '198.51.100.20/32'],
      externalPlatformMode: true,
    });
  });

  it('renders and updates remote hardening inputs inside the collapsible advanced section', () => {
    render(<StatefulHarness />);

    fireEvent.click(screen.getByRole('button', { name: /高级配置/ }));

    fireEvent.change(screen.getByLabelText(/noVNC 代理上游地址/), {
      target: { value: 'https://novnc.remote.example.com:6080' },
    });
    fireEvent.change(screen.getByLabelText(/Swift 公网基地址覆盖/), {
      target: { value: 'https://swift.remote.example.com:8080' },
    });
    fireEvent.click(screen.getByLabelText(/Swift 走平台流式代理/));
    fireEvent.change(screen.getByLabelText(/Registry 拉取地址/), {
      target: { value: 'platform.example.com:8443' },
    });
    fireEvent.change(screen.getByLabelText(/平台引导回调地址/), {
      target: { value: 'https://platform.example.com/api/internal/openstack/container-hosts/bootstrap-tls' },
    });
    fireEvent.change(screen.getByLabelText(/平台出口源 IP 白名单/), {
      target: { value: '203.0.113.10/32' },
    });
    fireEvent.click(screen.getByLabelText(/外部平台模式/));

    const parsed = JSON.parse(screen.getByTestId('serialized-config').textContent || '{}');
    expect(parsed.novncUpstreamUrl).toBe('https://novnc.remote.example.com:6080');
    expect(parsed.swiftPublicBaseUrl).toBe('https://swift.remote.example.com:8080');
    expect(parsed.swiftBrowserDirect).toBe(false);
    expect(parsed.containerHostPool).toEqual({
      registryPullHost: 'platform.example.com:8443',
      bootstrapEndpointUrl: 'https://platform.example.com/api/internal/openstack/container-hosts/bootstrap-tls',
      platformSourceCidrs: ['203.0.113.10/32'],
      externalPlatformMode: true,
    });
  });

  it('explicitly persists externalPlatformMode: false when unchecked so global env true does not override user choice', () => {
    const existing = createEmptyOpenStackForm({
      id: 'ctx-ext',
      provider: 'openstack',
      accountUid: 'aabbccdd:proj1',
      regionId: 'RegionOne',
      zoneId: 'nova',
      displayName: 'Remote DC',
      isActive: true,
      status: 'ready',
      imageImportBucket: '',
      bucketStatus: 'unconfigured',
      lastError: null,
      lastVerifiedAt: null,
      createdAt: '2026-12-15T00:00:00Z',
      updatedAt: '2026-12-15T00:00:00Z',
      providerConfig: {
        authUrl: 'https://keystone.dc.example.com:5000/v3',
        authType: 'application_credential',
        containerHostPool: {
          externalPlatformMode: true,
        },
      },
    });

    render(<StatefulHarness initial={existing} />);
    fireEvent.click(screen.getByRole('button', { name: /高级配置/ }));
    const checkbox = screen.getByLabelText(/外部平台模式/) as HTMLInputElement;
    expect(checkbox.checked).toBe(true);
    fireEvent.click(checkbox);
    expect(checkbox.checked).toBe(false);

    const parsed = JSON.parse(screen.getByTestId('serialized-config').textContent || '{}');
    expect(parsed.containerHostPool).toEqual({ externalPlatformMode: false });
  });

  it('hydrates and updates targetAccessMode and platformIngressHost in advanced settings', () => {
    const existing = createEmptyOpenStackForm({
      id: 'ctx-pm',
      provider: 'openstack',
      accountUid: 'aabbccdd:proj1',
      regionId: 'RegionOne',
      zoneId: 'nova',
      displayName: 'Remote Lab',
      isActive: true,
      status: 'ready',
      imageImportBucket: '',
      bucketStatus: 'unconfigured',
      lastError: null,
      lastVerifiedAt: null,
      createdAt: '2026-12-15T00:00:00Z',
      updatedAt: '2026-12-15T00:00:00Z',
      providerConfig: {
        authUrl: 'https://keystone.dc2.example.com:5000/v3',
        authType: 'application_credential',
        targetAccessMode: 'platform_port_mapping',
        platformIngressHost: 'range.school.edu',
      },
    });

    expect(existing.targetAccessMode).toBe('platform_port_mapping');
    expect(existing.platformIngressHost).toBe('range.school.edu');

    render(<StatefulHarness initial={existing} />);
    fireEvent.click(screen.getByRole('button', { name: /高级配置/ }));

    const hostInput = screen.getByLabelText(/平台对外访问主机/) as HTMLInputElement;
    expect(hostInput.value).toBe('range.school.edu');

    fireEvent.change(hostInput, { target: { value: 'localhost' } });
    let parsed = JSON.parse(screen.getByTestId('serialized-config').textContent || '{}');
    expect(parsed.targetAccessMode).toBe('platform_port_mapping');
    expect(parsed.platformIngressHost).toBe('localhost');

    const rebuiltDirect = buildOpenStackProviderConfig({
      ...existing,
      targetAccessMode: 'direct_fip',
      platformIngressHost: 'localhost',
    });
    expect(rebuiltDirect.targetAccessMode).toBe('direct_fip');
    expect(rebuiltDirect.platformIngressHost).toBeUndefined();
  });

  it('hydrates Harbor containerRegistry with hasPassword hint, omits blank password on save, and tests connection', async () => {
    testRegistryMock.mockResolvedValueOnce({
      ok: true,
      type: 'harbor',
      url: 'https://harbor.school.edu.cn',
      pullHost: '10.37.129.10',
      project: 'cyber-range',
      version: 'v2.11.1',
      repositoryCount: 4,
      message: '连通成功 · Harbor v2.11.1 · 项目 cyber-range（4 个仓库）',
    });

    const existing = createEmptyOpenStackForm({
      id: 'ctx-harbor',
      provider: 'openstack',
      accountUid: 'aabbccdd:proj1',
      regionId: 'RegionOne',
      zoneId: 'nova',
      displayName: 'Harbor Lab',
      isActive: true,
      status: 'ready',
      imageImportBucket: '',
      bucketStatus: 'unconfigured',
      lastError: null,
      lastVerifiedAt: null,
      createdAt: '2026-12-15T00:00:00Z',
      updatedAt: '2026-12-15T00:00:00Z',
      providerConfig: {
        authUrl: 'https://keystone.school.edu.cn:5000/v3',
        authType: 'application_credential',
        containerRegistry: {
          type: 'harbor',
          url: 'https://harbor.school.edu.cn',
          pullHost: '10.37.129.10',
          project: 'cyber-range',
          username: 'robot$cyber-range+platform',
          hasPassword: true,
        },
      },
    });

    render(<StatefulHarness initial={existing} />);

    // Open Harbor external link & preserved password placeholder
    const openHarborLink = screen.getByRole('link', { name: /打开 Harbor/ }) as HTMLAnchorElement;
    expect(openHarborLink.href).toBe('https://harbor.school.edu.cn/');
    expect(openHarborLink.target).toBe('_blank');
    expect(openHarborLink.rel).toContain('noopener');
    expect(screen.getByPlaceholderText('已配置，留空保持不变')).toBeTruthy();

    // Leaving password blank omits password field from serialized payload
    const parsed = JSON.parse(screen.getByTestId('serialized-config').textContent || '{}');
    expect(parsed.containerRegistry).toEqual({
      type: 'harbor',
      url: 'https://harbor.school.edu.cn',
      pullHost: '10.37.129.10',
      project: 'cyber-range',
      username: 'robot$cyber-range+platform',
      insecureSkipVerify: false,
    });
    expect(parsed.containerRegistry.password).toBeUndefined();

    // Clicking "测试仓库连接" invokes API and renders diagnostic status
    fireEvent.click(screen.getByRole('button', { name: /测试仓库连接/ }));
    await waitFor(() => expect(testRegistryMock).toHaveBeenCalledTimes(1));
    expect(await screen.findByText(/连通成功 · Harbor v2\.11\.1/)).toBeTruthy();

    // P2-1: When containerRegistry.url is set, duplicate legacy containerHostPool.registryPullHost input is hidden in advanced section
    fireEvent.click(screen.getByRole('button', { name: /高级配置/ }));
    expect(screen.queryByLabelText(/Registry 拉取地址/)).toBeNull();
  });
});
