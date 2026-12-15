import React, { useState } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildOpenStackProviderConfig,
  createEmptyOpenStackForm,
  OpenStackAccountFormFields,
  type OpenStackFormState,
} from './openstack-account-form';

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
    fireEvent.click(screen.getByLabelText(/浏览器无法直连 Swift 时改走平台流式代理/));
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
});
