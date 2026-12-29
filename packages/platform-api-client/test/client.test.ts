import { describe, expect, it, vi } from 'vitest';

import { PlatformApiClient, PlatformApiError } from '../src/client';

const BASE_URL = 'https://platform.example';
const jsonResponse = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });

function createTestClient(
  handler: (input: string, init?: RequestInit) => Response | Promise<Response>,
  options: { baseUrl?: string; token?: string; cloudWorkspaceId?: string } = {},
) {
  const fetchMock = vi.fn(handler);
  const client = new PlatformApiClient({
    baseUrl: options.baseUrl ?? BASE_URL,
    token: options.token ?? 'token-1',
    cloudWorkspaceId: options.cloudWorkspaceId,
    fetch: fetchMock as typeof fetch,
  });
  return { client, fetchMock };
}

describe('PlatformApiClient', () => {
  it('keeps the operation and job identifiers on a confirmed release replay', async () => {
    const result = { jobId: 'job', rangeInstanceId: 'range', status: 'pending_destroy' };
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ operationId: 'op', ...result }))
      .mockResolvedValueOnce(Response.json({ operationId: 'op', status: 'accepted', result, errorCode: null }));
    const client = new PlatformApiClient({ baseUrl: BASE_URL, token: 'mock', fetch });
    const request = { confirmationId: 'confirmation', idempotencyKey: 'key' };
    const first = await client.releaseDelegatedRange('range', request);
    expect(first).toEqual({ operationId: 'op', ...result });
    await expect(client.releaseDelegatedRange('range', request)).resolves.toEqual(first);
  });

  it('maps a bounded DNS verification to the exact node and preserves operation confirmation', async () => {
    const proof = { status: 'verified', method: 'readback', expected: [], actual: [], resolutionStatus: 'not_requested' };
    const { client, fetchMock } = createTestClient(
      (input, init) => {
        expect(input).toBe(`${BASE_URL}/admin/ranges/range%2F1/nodes/host%2F1/actions/verify-dns`);
        expect(init).toMatchObject({
          method: 'POST',
          body: '{}',
          headers: { 'x-idempotency-key': 'dns-1', 'x-confirmation-id': 'confirm-dns' },
        });
        expect(init?.signal).toBeInstanceOf(AbortSignal);
        return jsonResponse({ status: 'verified', action: 'verify-dns', dnsVerification: proof });
      },
      { token: 'fixture-token' },
    );
    await expect(
      client.runRangeInstanceNodeAction('range/1', 'host/1', 'verify-dns', {}, { idempotencyKey: 'dns-1', confirmationId: 'confirm-dns' }),
    ).resolves.toMatchObject({ dnsVerification: proof });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('maps existing global tag and asset association APIs, passes confirmation headers and unwraps writes', async () => {
    const calls: Array<{ input: string; init?: RequestInit }> = [];
    const { client } = createTestClient(
      (input, init) => {
        calls.push({ input, init });
        if (init?.method === 'GET') return jsonResponse({ items: [{ id: 'tag-1', name: 'Web' }] });
        return jsonResponse({
          operationId: 'operation-tags',
          result: input.endsWith('/tags') ? { id: 'asset/1', tags: [] } : { id: 'tag-2', name: 'API' },
        });
      },
      { token: 'mock' },
    );
    await expect(client.listPlatformImageTags()).resolves.toEqual([{ id: 'tag-1', name: 'Web' }]);
    await expect(client.createPlatformImageTag('API', { idempotencyKey: 'tag-new', confirmationId: 'tag-confirm' })).resolves.toEqual({ id: 'tag-2', name: 'API' });
    await expect(client.setPlatformImageTags('asset/1', [], { idempotencyKey: 'set-tags', confirmationId: 'set-confirm' })).resolves.toMatchObject({ id: 'asset/1', tags: [] });
    expect(calls[1]).toMatchObject({
      input: `${BASE_URL}/admin/platform-image-tags`,
      init: { method: 'POST', body: JSON.stringify({ name: 'API' }), headers: { 'x-idempotency-key': 'tag-new', 'x-confirmation-id': 'tag-confirm' } },
    });
    expect(calls[2]).toMatchObject({
      input: `${BASE_URL}/admin/platform-images/asset%2F1/tags`,
      init: { method: 'PUT', body: JSON.stringify({ tagIds: [] }), headers: { 'x-idempotency-key': 'set-tags', 'x-confirmation-id': 'set-confirm' } },
    });
  });

  it('deletes the exact workspace image tag and preserves confirmation metadata', async () => {
    const { client } = createTestClient(
      (input, init) => {
        expect(input).toBe(`${BASE_URL}/admin/platform-image-tags/tag%2F1`);
        expect(init?.method).toBe('DELETE');
        expect(init?.headers).toMatchObject({ 'x-cloud-workspace-id': 'workspace-1', 'x-idempotency-key': 'delete-tag', 'x-confirmation-id': 'confirm-delete' });
        return jsonResponse({ operationId: 'op-tag', result: { removed: true, platformImageTagId: 'tag/1' } });
      },
      { token: 'mock', cloudWorkspaceId: 'workspace-1' },
    );
    await expect(client.deletePlatformImageTag('tag/1', { idempotencyKey: 'delete-tag', confirmationId: 'confirm-delete' })).resolves.toEqual({
      removed: true,
      platformImageTagId: 'tag/1',
    });
  });

  it.each([undefined, false, true])('only requests range network diagnostics when explicitly true (%s)', async (includeNetworkDiagnostics) => {
    const snapshot = {
      id: 'range/1',
      status: 'running',
      ...(includeNetworkDiagnostics === true
        ? {
            networkDiagnostics: {
              status: 'succeeded', checkedAt: '2026-10-09T00:00:00Z', regionId: 'cn-hangzhou',
              cloudAccountUid: 'mock-account', vpcId: 'vpc-mock', instances: [], networkInterfaces: [],
              natGateways: [], forwardEntries: [], snatEntries: [], routeTables: [], networkAcls: [], securityGroups: [],
            },
          }
        : {}),
    };
    const { client, fetchMock } = createTestClient(
      (input, init) => {
        expect(input).toBe(`${BASE_URL}/admin/ranges/range%2F1${includeNetworkDiagnostics === true ? '?includeNetworkDiagnostics=true' : ''}`);
        expect(init?.method).toBe('GET');
        expect(init?.body).toBeUndefined();
        return jsonResponse(snapshot);
      },
      { token: 'mock' },
    );

    await expect(
      client.getRangeInstance('range/1', includeNetworkDiagnostics === undefined ? undefined : { includeNetworkDiagnostics }),
    ).resolves.toEqual(snapshot);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('passes an explicit owned-snapshot cleanup flag and confirmation metadata and returns verified progress', async () => {
    const { client } = createTestClient(
      (input, init) => {
        expect(input).toBe(`${BASE_URL}/admin/image-catalog/custom/source%2Fnew?deleteOwnedSnapshots=true`);
        expect(init?.method).toBe('DELETE');
        expect(init?.headers).toMatchObject({ 'x-idempotency-key': 'cleanup-new', 'x-confirmation-id': 'confirmed-new' });
        return jsonResponse({ operationId: 'operation-1', result: { result: { removed: true, status: 'deleted', snapshotIds: ['s-new'] } } });
      },
      { token: 'mock' },
    );
    await expect(
      client.removeCustomImageSnapshot('source/new', { deleteOwnedSnapshots: true }, { idempotencyKey: 'cleanup-new', confirmationId: 'confirmed-new' }),
    ).resolves.toMatchObject({ removed: true, status: 'deleted', snapshotIds: ['s-new'] });
  });

  it('loads a range template from the detail endpoint', async () => {
    const { client, fetchMock } = createTestClient((input, init) => {
      expect(input).toBe(`${BASE_URL}/admin/scenarios/tpl%2F1`);
      expect(init?.method).toBe('GET');
      return jsonResponse({ id: 'tpl/1', status: 'private', revision: 3, topologyGraph: { schemaVersion: '2.0.0', nodes: [{ id: 'ecs-1' }], edges: [] } });
    });

    await expect(client.getRangeTemplate('tpl/1')).resolves.toEqual(
      expect.objectContaining({ id: 'tpl/1', revision: 3, topologyGraph: expect.objectContaining({ nodes: [{ id: 'ecs-1' }] }) }),
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('maps template save and publish lifecycle requests to the editor API', async () => {
    const calls: Array<{ input: string; init?: RequestInit }> = [];
    const { client } = createTestClient((input, init) => {
      calls.push({ input, init });
      if (input.endsWith('/share')) {
        return jsonResponse({ operationId: 'operation-publish-1', result: { result: { id: 'tpl-1', visibility: 'platform', status: 'published', revision: 8 } } });
      }
      if (input.endsWith('/unshare')) {
        return jsonResponse({ operationId: 'operation-unpublish-1', result: { id: 'tpl-1', visibility: 'private', status: 'private', revision: 9 } });
      }
      return jsonResponse({ id: 'tpl-1', visibility: 'platform', revision: 8 });
    });

    const topologyPayload = {
      expectedRevision: 7,
      topologySpec: { vpcCidr: '10.0.0.0/16' },
      topologyGraph: { schemaVersion: '2.0.0', nodes: [], edges: [] },
      scenarioTemplateSpec: {},
      compiledProvisionSpec: {},
      compiledSpec: {},
    };
    const op = { idempotencyKey: 'idem-1', confirmationId: 'confirm-1' };

    await expect(client.saveRangeTemplateTopology('tpl-1', topologyPayload, op)).resolves.toMatchObject({ id: 'tpl-1', revision: 8 });
    await expect(client.publishRangeTemplate('tpl-1', 8, op)).resolves.toEqual({ id: 'tpl-1', visibility: 'platform', status: 'published', revision: 8 });
    await expect(client.returnRangeTemplateToPrivate('tpl-1', 8, op)).resolves.toEqual({ id: 'tpl-1', visibility: 'private', status: 'private', revision: 9 });

    expect(calls).toEqual([
      expect.objectContaining({
        input: `${BASE_URL}/admin/scenarios/tpl-1/validate-and-save`,
        init: expect.objectContaining({
          method: 'POST',
          body: JSON.stringify(topologyPayload),
          headers: expect.objectContaining({ 'x-idempotency-key': 'idem-1', 'x-confirmation-id': 'confirm-1' }),
        }),
      }),
      expect.objectContaining({ input: `${BASE_URL}/admin/scenarios/tpl-1/share`, init: expect.objectContaining({ method: 'POST', body: JSON.stringify({ expectedRevision: 8 }) }) }),
      expect.objectContaining({ input: `${BASE_URL}/admin/scenarios/tpl-1/unshare`, init: expect.objectContaining({ method: 'POST', body: JSON.stringify({ expectedRevision: 8 }) }) }),
    ]);
  });

  it('maps range launch, draft apply, template sync, and operation headers', async () => {
    const calls: Array<{ input: string; init?: RequestInit }> = [];
    const { client } = createTestClient(
      (input, init) => {
        calls.push({ input, init });
        if (input.endsWith('/launch')) return jsonResponse({ id: 'range-1' });
        if (input.endsWith('/apply')) return jsonResponse({ id: 'job-1', jobType: 'update' });
        return jsonResponse({ id: 'template-1', revision: 14 });
      },
      { baseUrl: `${BASE_URL}/` },
    );

    await expect(
      client.launchRange({ templateId: 'tpl-1', name: 'range-a', expiresAt: '2026-07-20T00:00:00.000Z' }, { idempotencyKey: 'idem-1', confirmationId: 'confirm-1' }),
    ).resolves.toEqual({ id: 'range-1' });
    await expect(
      client.applyRangeInstanceDraft('range-1', 8, 'preview-8', { idempotencyKey: 'apply-range-1-revision-8', confirmationId: 'confirm-apply-1' }),
    ).resolves.toEqual({ id: 'job-1', jobType: 'update' });
    await expect(
      client.syncRangeInstanceTemplate('range-1', 8, 13, { idempotencyKey: 'sync-range-1-revision-8', confirmationId: 'confirm-sync-1' }),
    ).resolves.toEqual({ id: 'template-1', revision: 14 });

    expect(calls.map((c) => c.input)).toEqual([
      `${BASE_URL}/admin/ranges/launch`,
      `${BASE_URL}/admin/ranges/range-1/apply`,
      `${BASE_URL}/admin/ranges/range-1/sync-template`,
    ]);
    expect(calls[1]!.init).toMatchObject({
      method: 'POST',
      body: JSON.stringify({ expectedDraftRevision: 8, previewToken: 'preview-8' }),
      headers: expect.objectContaining({ 'x-idempotency-key': 'apply-range-1-revision-8', 'x-confirmation-id': 'confirm-apply-1' }),
    });
    expect(calls[2]!.init).toMatchObject({
      method: 'POST',
      body: JSON.stringify({ expectedDraftRevision: 8, expectedTemplateRevision: 13 }),
      headers: expect.objectContaining({ 'x-idempotency-key': 'sync-range-1-revision-8', 'x-confirmation-id': 'confirm-sync-1' }),
    });
  });

  it('reads exact single instance detail instead of losing its safe diagnostics in list projections', async () => {
    const accessEntry = { publicIp: '47.1.2.3', privateIp: '10.0.0.8', ssh: 'ssh root@47.1.2.3' };
    const { client } = createTestClient((input) => {
      if (input.endsWith('/admin/instances/ins-1')) return jsonResponse({ id: 'ins-1', accessEntry });
      if (input.endsWith('/admin/instances/ins-1/access')) return jsonResponse({ ip: '47.1.2.3', ...accessEntry, accessEntry, runtimeCredentials: null });
      throw new Error('Unexpected broad single instance list lookup');
    });

    await expect(client.getSingleInstance('ins-1')).resolves.toEqual({ id: 'ins-1', accessEntry });
    await expect(client.getSingleInstanceAccess('ins-1')).resolves.toEqual({ ip: '47.1.2.3', ...accessEntry, accessEntry, runtimeCredentials: null });
  });

  it.each([404, 403, 401])('maps only single detail 404 to null and never retries broad lists for status %s', async (status) => {
    const { client, fetchMock } = createTestClient(() => jsonResponse({ message: 'fixture rejection' }, status), { token: 'fixture-token' });
    if (status === 404) await expect(client.getSingleInstance('id/with-space')).resolves.toBeNull();
    else await expect(client.getSingleInstance('id/with-space')).rejects.toMatchObject({ status });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe(`${BASE_URL}/admin/instances/id%2Fwith-space`);
  });

  it('throws PlatformApiError on failed response and handles 204 deletes', async () => {
    const denied = createTestClient(() => jsonResponse({ message: 'denied' }, 403));
    await expect(denied.client.listRangeInstances()).rejects.toBeInstanceOf(PlatformApiError);

    const noContent = createTestClient(() => new Response(null, { status: 204 }));
    await expect(noContent.client.removePlatformImage('img-1')).resolves.toBeUndefined();
  });

  it('checks exact single-instance specification availability with a read-only request', async () => {
    const { client } = createTestClient((input, init) => {
      expect(input).toBe(`${BASE_URL}/admin/system-config/instance-type-availability?cpu=2&memory=4`);
      expect(init?.method).toBe('GET');
      expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer token-1');
      return jsonResponse({
        cpu: 2, memory: 4, regionId: 'cn-hangzhou', zoneId: 'cn-hangzhou-h', exactAvailable: true,
        matches: [{ instanceTypeId: 'ecs.e-c1m2.large', cpu: 2, memoryGiB: 4, family: 'ecs.e', generation: 'c1', architecture: 'x86' }],
        warning: null,
      });
    });

    await expect(client.getInstanceTypeAvailability(2, 4)).resolves.toMatchObject({
      cpu: 2, memory: 4, exactAvailable: true, matches: [{ instanceTypeId: 'ecs.e-c1m2.large' }],
    });
  });

  it('maps image catalog and billing MCP support requests to the frontend APIs', async () => {
    const calls: Array<{ input: string; init?: RequestInit }> = [];
    const { client } = createTestClient((input, init) => {
      calls.push({ input, init });
      const payload = input.includes('/billing/')
        ? input.includes('/export/')
          ? 'billingDate,pretaxAmount\n'
          : input.endsWith('/sync')
            ? { syncedDays: 1, importedLineItems: 2, anomalyCount: 0, deferredCount: 0 }
            : {
                totalPretaxAmount: 12.5, billingScope: 'platform_resources', billingStatus: 'provisional', resourcesWithoutBillCount: 3,
                reconciliationIssues: [{ resourceType: 'oss', resourceCount: 1, reason: 'Awaiting ownership proof' }],
                unallocatedCurrencyTotals: [{ currency: 'USD', pretaxAmount: 2 }],
              }
        : input.includes('/image-imports')
          ? input.endsWith('/retry')
            ? { id: 'import-1', status: 'importing' }
            : { items: [{ id: 'import-1', status: 'failed' }] }
          : { snapshots: [{ id: 'snapshot-1' }], catalogItems: [] };
      return new Response(typeof payload === 'string' ? payload : JSON.stringify(payload), { status: 200 });
    });

    const window = { startAt: '2026-07-01', endAt: '2026-07-07' };
    await expect(client.listImageCatalog('custom')).resolves.toMatchObject({ snapshots: [{ id: 'snapshot-1' }] });
    await expect(client.syncImageCatalog('public')).resolves.toMatchObject({ snapshots: [{ id: 'snapshot-1' }] });
    await expect(client.listImageImportJobs()).resolves.toMatchObject({ items: [{ id: 'import-1' }] });
    await expect(client.retryImageImport('import-1')).resolves.toMatchObject({ id: 'import-1', status: 'importing' });
    await expect(client.getBillingSummary(window)).resolves.toMatchObject({
      totalPretaxAmount: 12.5, billingScope: 'platform_resources', billingStatus: 'provisional',
      reconciliationIssues: [{ resourceType: 'oss', resourceCount: 1, reason: 'Awaiting ownership proof' }],
      resourcesWithoutBillCount: 3, unallocatedCurrencyTotals: [{ currency: 'USD', pretaxAmount: 2 }],
    });
    await expect(client.syncBilling(window)).resolves.toMatchObject({ syncedDays: 1 });
    await expect(client.exportPlatformBillingCsv(window)).resolves.toBe('billingDate,pretaxAmount\n');

    expect(calls).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ input: `${BASE_URL}/admin/image-catalog/custom`, init: expect.objectContaining({ method: 'GET' }) }),
        expect.objectContaining({ input: `${BASE_URL}/admin/image-catalog/public/sync`, init: expect.objectContaining({ method: 'POST' }) }),
        expect.objectContaining({ input: `${BASE_URL}/admin/image-imports`, init: expect.objectContaining({ method: 'GET' }) }),
        expect.objectContaining({ input: `${BASE_URL}/admin/image-imports/import-1/retry`, init: expect.objectContaining({ method: 'POST' }) }),
        expect.objectContaining({ input: `${BASE_URL}/admin/billing/summary?startAt=2026-07-01&endAt=2026-07-07`, init: expect.objectContaining({ method: 'GET' }) }),
        expect.objectContaining({ input: `${BASE_URL}/admin/billing/sync`, init: expect.objectContaining({ method: 'POST' }) }),
        expect.objectContaining({ input: `${BASE_URL}/admin/billing/export/platform.csv?startAt=2026-07-01&endAt=2026-07-07`, init: expect.objectContaining({ method: 'GET' }) }),
      ]),
    );
  });

  it('encodes DNS reapply, draft discard, preview/apply, template copy, visibility, and job evidence paths', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const { client } = createTestClient(
      (url, init) => {
        calls.push({ url, init });
        if (url.endsWith('/preview')) return jsonResponse({ previewToken: 'approved', kind: 'expected-topology-diff' });
        if (url.endsWith('/apply')) return jsonResponse({ jobId: 'update' });
        if (url.includes('/templates')) return jsonResponse({ templateId: 'new-template', visibility: 'private' });
        if (url.includes('/scenarios?view=platform')) return jsonResponse([{ id: 'pub-1', canManage: false }]);
        if (url.includes('/draft')) return jsonResponse({ id: 'range/owned', draftRevision: 8, draftTopologyGraph: null });
        if (url.includes('diagnostics/monthly')) return jsonResponse({ billingWrites: 0 });
        return jsonResponse({ id: 'job/1', status: 'verified' });
      },
      { token: 'fixture', cloudWorkspaceId: 'ws-a' },
    );

    await client.runRangeInstanceNodeAction('range/1', 'host/1', 'apply-dns');
    await client.discardRangeInstanceDraft('range/owned', 7);
    const preview = await client.previewRangeInstanceDraft('range/1', 2);
    await client.applyRangeInstanceDraft('range/1', 2, preview.previewToken);
    await client.saveRangeInstanceAsTemplate('range/1', { name: 'Copy', expectedDraftRevision: 7 }, { idempotencyKey: 'stable-copy' });
    await client.listRangeTemplates('platform');
    await client.diagnoseBillingMonth({ billingCycle: '2026-10', ledgerIds: ['l-1', 'l-2'] });
    await client.getProvisionJob('job/1', { includeEvidence: true, includeCloudEvents: true, cloudResourceIds: ['i-owned'] });

    expect(calls.map((c) => c.url)).toEqual([
      `${BASE_URL}/admin/ranges/range%2F1/nodes/host%2F1/actions/apply-dns`,
      `${BASE_URL}/admin/ranges/range%2Fowned/draft?expectedDraftRevision=7`,
      `${BASE_URL}/admin/ranges/range%2F1/preview`,
      `${BASE_URL}/admin/ranges/range%2F1/apply`,
      `${BASE_URL}/admin/ranges/range%2F1/templates`,
      `${BASE_URL}/admin/scenarios?view=platform`,
      `${BASE_URL}/admin/billing/diagnostics/monthly?billingCycle=2026-10&ledgerIds=l-1%2Cl-2`,
      `${BASE_URL}/admin/provision-jobs/job%2F1?includeEvidence=true&includeCloudEvents=true&cloudResourceIds=i-owned`,
    ]);
    expect(calls[1]!.init?.method).toBe('DELETE');
    expect(new Headers(calls[4]!.init?.headers).get('x-idempotency-key')).toBe('stable-copy');
  });

  it('preserves empty-string query values for strict endpoints and strips non-whitelisted fields from query objects', async () => {
    const urls: string[] = [];
    const { client } = createTestClient((url) => {
      urls.push(url);
      return jsonResponse({});
    });

    await client.getProvisionJob('job/1', { includeCloudEvents: true, cloudResourceIds: [] });
    await client.diagnoseBillingMonth({ billingCycle: '2026-10', ledgerIds: [] });
    await client.previewSingleInstanceTiming('ins/1', 'change_expiry', '');
    await client.getBillingSummary({ startAt: '2026-07-01', endAt: '', page: 1, extraUnknown: 'drop-me' } as Record<string, unknown>);
    await client.listBillingEntries({ startAt: '2026-07-01', view: 'user', billStatus: 'issued', forged: '1' } as Record<string, unknown>);
    await client.listTeachingClasses({ search: 'cyber', status: '', page: 0, pageSize: 0, injected: 'no' } as Record<string, unknown>);
    await client.listTeachingInstances('range', { classId: 'cls-1', page: 2, pageSize: 20, extra: 'drop' } as Record<string, unknown>);
    await client.listAcrImageCatalog({ page: 1, search: '', bogus: 'x' } as Record<string, unknown>);

    expect(urls).toEqual([
      `${BASE_URL}/admin/provision-jobs/job%2F1?includeCloudEvents=true&cloudResourceIds=`,
      `${BASE_URL}/admin/billing/diagnostics/monthly?billingCycle=2026-10&ledgerIds=`,
      `${BASE_URL}/admin/instance-expiry/single/ins%2F1/preview?expiresAt=`,
      `${BASE_URL}/admin/billing/summary?startAt=2026-07-01&page=1`,
      `${BASE_URL}/admin/billing/entries?startAt=2026-07-01&view=user&billStatus=issued`,
      `${BASE_URL}/admin/teaching/classes?search=cyber`,
      `${BASE_URL}/admin/teaching/instances/range?classId=cls-1&page=2&pageSize=20`,
      `${BASE_URL}/admin/image-catalog/acr?page=1`,
    ]);
  });
});
