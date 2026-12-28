import { describe, expect, it } from 'vitest';
import { buildOpenStackProviderConfig, createEmptyOpenStackForm } from './openstack-account-form';

const baseContext = {
  id: 'ctx-1',
  provider: 'openstack' as const,
  accountUid: 'aabbccdd:proj1',
  regionId: 'RegionOne',
  zoneId: 'nova',
  displayName: 'Remote DC2',
  isActive: true,
  status: 'ready' as const,
  imageImportBucket: '',
  bucketStatus: 'unconfigured' as const,
  lastError: null,
  lastVerifiedAt: null,
  createdAt: '2026-12-15T00:00:00Z',
  updatedAt: '2026-12-15T00:00:00Z',
};

describe('buildOpenStackProviderConfig', () => {
  it('round-trips remote Swift, noVNC upstream, and containerHostPool settings', () => {
    const form = createEmptyOpenStackForm({
      ...baseContext,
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
    expect(buildOpenStackProviderConfig(form)).toMatchObject({
      swiftBrowserDirect: false,
      swiftPublicBaseUrl: 'https://swift.dc2.example.com:8080',
      novncUpstreamUrl: 'https://novnc.dc2.example.com:6080',
      containerHostPool: {
        managementNetworkId: '110e8400-e29b-41d4-a716-446655440011',
        platformSourceCidrs: ['203.0.113.10/32', '198.51.100.20/32'],
        externalPlatformMode: true,
      },
    });
  });

  it('omits blank registry password and strips platformIngressHost under direct_fip mode', () => {
    const form = createEmptyOpenStackForm({
      ...baseContext,
      providerConfig: {
        authUrl: 'https://keystone.school.edu.cn:5000/v3',
        authType: 'application_credential',
        targetAccessMode: 'platform_port_mapping',
        platformIngressHost: 'range.school.edu',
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
    const harborConfig = buildOpenStackProviderConfig(form);
    expect(harborConfig.containerRegistry?.password).toBeUndefined();
    expect(harborConfig.platformIngressHost).toBe('range.school.edu');

    const directConfig = buildOpenStackProviderConfig({ ...form, targetAccessMode: 'direct_fip' });
    expect(directConfig.targetAccessMode).toBe('direct_fip');
    expect(directConfig.platformIngressHost).toBeUndefined();
  });
});
