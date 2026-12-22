import { describe, expect, it, vi } from 'vitest';
import { PlatformApiClient, PlatformApiError } from '@aliyun-cyber-range/platform-api-client';
import { createToolRegistry } from '../src/server';

describe('MCP tool scope, confirmation, and input boundaries', () => {
  it('range_instance_save_as_template requires both scopes and forwards only revision + idempotencyKey', async () => {
    const save = vi.fn().mockResolvedValue({ id: 'copy', templateId: 'copy', visibility: 'private' });
    const registry = createToolRegistry({ saveRangeInstanceAsTemplate: save } as any);
    const input = { rangeInstanceId: 'range', name: 'Copy', expectedDraftRevision: 3, idempotencyKey: 'copy-key' };
    await expect(registry.callTool('range_instance_save_as_template', ['ranges:read'], input)).rejects.toThrow('Forbidden');
    await expect(registry.callTool('range_instance_save_as_template', ['templates:write'], input)).rejects.toThrow('Forbidden');
    for (const invalid of [{ ...input, expectedDraftRevision: 0 }, { ...input, idempotencyKey: undefined }, { ...input, visibility: 'platform' }]) {
      await expect(registry.callTool('range_instance_save_as_template', ['ranges:read', 'templates:write'], invalid)).rejects.toThrow('Invalid input');
    }
    await expect(registry.callTool('range_instance_save_as_template', ['ranges:read', 'templates:write'], input)).resolves.toMatchObject({ structuredContent: { result: { templateId: 'copy' } } });
    expect(save).toHaveBeenCalledExactlyOnceWith('range', { name: 'Copy', expectedDraftRevision: 3 }, { idempotencyKey: 'copy-key' });
  });

  it('range_template_list rejects retired view=all and redacts secrets', async () => {
    const listRangeTemplates = vi.fn().mockResolvedValue([{ id: 'published-topology', customPassword: 'secret' }]);
    const registry = createToolRegistry({ listRangeTemplates } as never);
    await expect(registry.callTool('range_template_list', ['templates:read'], { view: 'all' })).rejects.toThrow('Invalid input');
    await expect(registry.callTool('range_template_list', [], { view: 'platform' })).rejects.toThrow('Forbidden');
    const result = await registry.callTool('range_template_list', ['templates:read'], { view: 'platform' });
    expect(result).toMatchObject({ structuredContent: { result: [{ id: 'published-topology' }] } });
    expect(JSON.stringify(result)).not.toContain('secret');
    listRangeTemplates.mockRejectedValue(new PlatformApiError(403, 'Workspace access denied'));
    await expect(registry.callTool('range_template_list', ['templates:read'], { view: 'platform' })).resolves.toMatchObject({ isError: true });
  });

  it('range_instance_topology_preview/apply binds exact previewToken and rejects injected topologyGraph', async () => {
    const preview = vi.fn().mockResolvedValue({ id: 'range', previewToken: 'preview', kind: 'expected-topology-diff' });
    const apply = vi.fn()
      .mockRejectedValueOnce(new PlatformApiError(409, 'confirm', { code: 'CONFIRMATION_REQUIRED', confirmationId: 'confirm', idempotencyKey: 'idem' }))
      .mockResolvedValue({ jobId: 'update-job' });
    const save = vi.fn();
    const registry = createToolRegistry({ previewRangeInstanceDraft: preview, applyRangeInstanceDraft: apply, saveRangeInstanceDraft: save } as any);
    await expect(registry.callTool('range_instance_topology_preview', ['ranges:read'], { rangeInstanceId: 'range', expectedDraftRevision: 2 }))
      .resolves.toMatchObject({ structuredContent: { result: { previewToken: 'preview' } } });
    const input = { rangeInstanceId: 'range', expectedDraftRevision: 2, previewToken: 'preview' };
    await expect(registry.callTool('range_instance_topology_apply', ['ranges:write', 'ranges:control'], input)).resolves.toMatchObject({ isError: true });
    await expect(registry.callTool('range_instance_topology_apply', ['ranges:write', 'ranges:control'], { ...input, idempotencyKey: 'idem', confirmationId: 'confirm' }))
      .resolves.toMatchObject({ structuredContent: { result: { jobId: 'update-job' } } });
    expect(save).not.toHaveBeenCalled();
    await expect(registry.callTool('range_instance_topology_apply', ['ranges:write', 'ranges:control'], { ...input, topologyGraph: {} })).rejects.toThrow('Invalid input');
  });

  it('range_instance_node_apply_dns enforces ranges:control, strict schema, and two-stage confirmation', async () => {
    const run = vi.fn()
      .mockRejectedValueOnce(new PlatformApiError(409, 'confirm', { code: 'CONFIRMATION_REQUIRED', confirmationId: 'confirm-dns', idempotencyKey: 'apply-dns' }))
      .mockResolvedValue({ status: 'verified', action: 'apply-dns' });
    const registry = createToolRegistry({ runRangeInstanceNodeAction: run } as any);
    const tool = 'range_instance_node_apply_dns';
    const input = { rangeInstanceId: 'range-1', nodeId: 'host-1' };
    expect(registry.listTools(['ranges:control']).find(item => item.name === tool)?.annotations?.destructiveHint).toBe(true);
    await expect(registry.callTool(tool, ['ranges:read'], input)).rejects.toThrow('Forbidden');
    for (const extra of [{ command: 'whoami' }, { dns: { servers: ['8.8.8.8'] } }, { instanceId: 'ins-other' }]) {
      await expect(registry.callTool(tool, ['ranges:control'], { ...input, ...extra })).rejects.toThrow('Invalid input');
    }
    await expect(registry.callTool(tool, ['ranges:control'], input)).resolves.toMatchObject({ isError: true, structuredContent: { result: { error: { code: 'CONFIRMATION_REQUIRED' } } } });
    await expect(registry.callTool(tool, ['ranges:control'], { ...input, confirmationId: 'confirm-dns', idempotencyKey: 'apply-dns' })).resolves.toMatchObject({ structuredContent: { result: { action: 'apply-dns' } } });
  });

  it('range_instance_node_reset separates read-only preview from destructive confirmed reset', async () => {
    const preview = {
      version: 1, rangeInstanceId: 'r', cloudWorkspaceId: 'space', ownerUserId: 'u', nodeId: 'n', nodeName: 'Smoke Node',
      instanceId: 'i-temp', systemDiskId: 'd-temp', imageId: 'm-image', sourceJobId: 'birth', tagJobId: 'birth',
      cloudAccountContextId: 'ctx', accountUid: '1', regionId: 'cn-beijing', originalPowerState: 'Running',
      dataDiskIds: [], networkDigest: 'a'.repeat(64), autoReleaseTime: null, expiresAt: null, hasDns: false,
      planDigest: 'b'.repeat(64), destructive: true,
    };
    const run = vi.fn()
      .mockRejectedValueOnce(new PlatformApiError(409, 'confirm', { code: 'CONFIRMATION_REQUIRED', confirmationId: 'confirm', idempotencyKey: 'reset-1' }))
      .mockResolvedValue({ status: 'accepted', action: 'reset', jobId: 'reset-job' });
    const registry = createToolRegistry({ previewRangeInstanceNodeReset: vi.fn(async () => preview), runRangeInstanceNodeAction: run } as any);
    await expect(registry.callTool('range_instance_node_reset_preview', ['ranges:read'], { rangeInstanceId: 'r', nodeId: 'n' })).resolves.toMatchObject({ structuredContent: { result: { systemDiskId: 'd-temp' } } });
    const input = { rangeInstanceId: 'r', nodeId: 'n', planDigest: preview.planDigest, confirmedNodeName: 'Smoke Node', idempotencyKey: 'reset-1' };
    await expect(registry.callTool('range_instance_node_reset', ['ranges:read'], input)).rejects.toThrow('Forbidden');
    for (const extra of [{ instanceId: 'i-foreign' }, { command: 'wipe' }]) {
      await expect(registry.callTool('range_instance_node_reset', ['ranges:control'], { ...input, ...extra })).rejects.toThrow('Invalid input');
    }
    await expect(registry.callTool('range_instance_node_reset', ['ranges:control'], input)).resolves.toMatchObject({ isError: true, structuredContent: { result: { error: { code: 'CONFIRMATION_REQUIRED' } } } });
    await expect(registry.callTool('range_instance_node_reset', ['ranges:control'], { ...input, confirmationId: 'confirm' })).resolves.toMatchObject({ structuredContent: { result: { jobId: 'reset-job' } } });
  });

  it('provision_job_get enforces jobs:read, explicit evidence flags, and bounded cloud resource IDs', async () => {
    const fetch = vi.fn(async (_url: string) => new Response(JSON.stringify({ id: 'job/source', status: 'succeeded', evidence: { coverage: 'platform_recorded_job_evidence', inventories: [], invalidInventoryCount: 0, steps: [], relatedJobs: [], billingResources: [] } })));
    const sdkRegistry = createToolRegistry(new PlatformApiClient({ baseUrl: 'https://platform.example', token: 'fixture-token', fetch: fetch as typeof globalThis.fetch }));
    await expect(sdkRegistry.callTool('provision_job_get', ['jobs:read'], { provisionJobId: 'job/source', includeEvidence: true }))
      .resolves.toMatchObject({ structuredContent: { result: { evidence: { coverage: 'platform_recorded_job_evidence' } } } });
    expect(fetch.mock.calls[0]?.[0]).toBe('https://platform.example/admin/provision-jobs/job%2Fsource?includeEvidence=true');

    const getProvisionJob = vi.fn(async () => ({ id: 'job-1', evidence: { cloudEvents: [] } }));
    const registry = createToolRegistry({ getProvisionJob } as any);
    await expect(registry.callTool('provision_job_get', [], { provisionJobId: 'job-1', includeEvidence: true })).rejects.toThrow('Forbidden');
    await expect(registry.callTool('provision_job_get', ['jobs:read'], { provisionJobId: 'job-1', includeEvidence: 'true' })).rejects.toThrow('Invalid input');
    for (const args of [{ cloudResourceIds: ['eip-owned'] }, { includeCloudEvents: true, cloudResourceIds: ['../../secret'] }, { includeCloudEvents: true, cloudResourceIds: Array.from({ length: 21 }, (_, i) => 'eip-' + i) }]) {
      await expect(registry.callTool('provision_job_get', ['jobs:read'], { provisionJobId: 'job-1', ...args })).rejects.toThrow('Invalid input');
    }
    expect(getProvisionJob).not.toHaveBeenCalled();
  });
});
