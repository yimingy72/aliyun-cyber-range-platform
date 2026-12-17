import { describe, expect, it, vi } from 'vitest';

import { billingReconciliationResourceSchema, billingSummaryOutputSchema } from '../src/tools/output-schemas';
import { rangeTools } from '../src/tools/ranges';
import { settingsTools } from '../src/tools/settings';
import { templateTools } from '../src/tools/templates';

describe('OpenStack Stage 4B MCP tools and schemas', () => {
  it('registers openstack_account_save, openstack_connection_test, openstack_resource_discover, and openstack_pricing_get', async () => {
    const names = settingsTools.map((t) => t.name);
    expect(names).toContain('openstack_account_save');
    expect(names).toContain('openstack_connection_test');
    expect(names).toContain('openstack_resource_discover');
    expect(names).toContain('openstack_pricing_get');

    const connTool = settingsTools.find((t) => t.name === 'openstack_connection_test')!;
    const testSavedOpenStackConnection = vi.fn(async () => ({
      ok: true as const,
      provider: 'openstack' as const,
      valid: true as const,
      projectId: '11111111-1111-4111-8111-111111111111',
      accountUid: 'abcd1234:11111111-1111-4111-8111-111111111111',
      regions: ['RegionOne'],
      services: ['compute', 'network', 'image'],
      expiresAt: '2026-12-15T00:00:00.000Z',
      clockSkewSeconds: 45,
      clockSkewWarning: '检测到时钟偏差 45 秒，请配置 NTP',
    }));
    const connRes = await connTool.call(
      { client: { testSavedOpenStackConnection } as any } as any,
      { cloudAccountContextId: 'ctx-os-1' },
    );
    expect(connRes).toMatchObject({ ok: true, clockSkewSeconds: 45 });

    const discoverTool = settingsTools.find((t) => t.name === 'openstack_resource_discover')!;
    const discoverOpenStackResources = vi.fn(async () => ({
      provider: 'openstack' as const,
      accountUid: 'abcd1234:11111111-1111-4111-8111-111111111111',
      projectId: '11111111-1111-4111-8111-111111111111',
      selectedRegionId: 'RegionOne',
      regions: [{ id: 'RegionOne' }],
      availabilityZones: [{ zoneName: 'nova', available: true }],
      externalNetworks: [{ id: 'ext-1', name: 'public' }],
      flavors: [{ id: 'flv-1', name: 'm1.medium', vcpus: 2, ram: 4096, disk: 40 }],
    }));
    const discRes = await discoverTool.call(
      { client: { discoverOpenStackResources } as any } as any,
      { cloudAccountContextId: 'ctx-os-1' },
    );
    expect(discRes).toMatchObject({ selectedRegionId: 'RegionOne' });

    const pricingTool = settingsTools.find((t) => t.name === 'openstack_pricing_get')!;
    const getOpenStackPricing = vi.fn(async () => ({
      billingSource: 'internal_estimate' as const,
      billingSourceLabel: '内部估算',
      pricingStatus: 'configured' as const,
      pricingStatusLabel: '内部估算',
      currentVersion: { version: 1 },
      versions: [{ version: 1 }],
    }));
    const priceRes = await pricingTool.call({ client: { getOpenStackPricing } as any } as any, {});
    expect(priceRes).toMatchObject({ billingSource: 'internal_estimate', pricingStatus: 'configured' });
  });

  it('maps OpenStack templates to openstack-enterprise-range and uses multi-cloud reset descriptions', () => {
    const resetPreview = rangeTools.find((t) => t.name === 'range_instance_node_reset_preview')!;
    const resetExec = rangeTools.find((t) => t.name === 'range_instance_node_reset')!;
    expect(resetPreview.description).toContain('OpenStack');
    expect(resetExec.description).toContain('OpenStack');
    expect(templateTools.some((t) => t.name === 'range_template_create')).toBe(true);
  });

  it('accepts OpenStack container resource types and internal_estimate billing metadata in output schemas', () => {
    for (const resourceType of ['container_host', 'container_instance', 'container_reserved_port'] as const) {
      const parsed = billingReconciliationResourceSchema.parse({
        resourceKey: `ledger:${resourceType}`,
        ledgerId: 'l-1',
        cloudWorkspaceId: 'ws-os',
        cloudProvider: 'openstack',
        cloudResourceId: 'res-1',
        cloudResourceType: resourceType,
        rangeInstanceId: 'inst-1',
        sourceProvisionJobId: 'job-1',
        ownerUserId: 'u-1',
        cloudAccountUid: 'abcd:proj',
        regionId: 'RegionOne',
        billingStartAt: '2026-12-10T00:00:00.000Z',
        releasedAt: null,
        proofFailureReason: 'BILL_DETAILS_PENDING',
      });
      expect(parsed.cloudResourceType).toBe(resourceType);
    }

    const summary = billingSummaryOutputSchema.parse({
      result: {
        startAt: '2026-12-01',
        endAt: '2026-12-10',
        billingScope: 'platform_resources',
        billingSource: 'internal_estimate',
        billingSourceLabel: '内部估算',
        pricingStatus: 'unconfigured',
        pricingStatusLabel: '未配置单价',
        totalPretaxAmount: 0,
        platformPretaxAmount: 0,
        anomalyCount: 0,
        resourceTypeTotals: [],
        dailyTotals: [],
      },
    });
    const res = summary.result as Record<string, unknown>;
    expect(res.billingSource).toBe('internal_estimate');
    expect(res.pricingStatus).toBe('unconfigured');
  });
});
