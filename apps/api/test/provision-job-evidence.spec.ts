import { ProvisionJobsController } from '../src/admin/provision-jobs.controller';
import { ProvisionJobsService } from '../src/admin/provision-jobs.service';
import { buildProvisionJobEvidence } from '../src/admin/provision-job-evidence';
import { retiredResourceInventory } from '../src/provisioning/retired-resource-inventory';

const now = new Date('2026-10-10T00:00:00Z');
const job: any = { id: 'job-1', cloudWorkspaceId: 'workspace-1', rangeInstanceId: 'range-1', jobType: 'destroy', status: 'succeeded', createdAt: now, startedAt: now, finishedAt: now,
  retryCount: 0, errorSummary: 'raw secret', topologySnapshot: { command: 'secret script', runtimeCredentials: { host: { password: 'private password' } } } };
const context = { provider: 'alibaba_cloud', cloudAccountContextId: 'context-1', cloudAccountUid: '1234', regionId: 'cn-hangzhou', zoneId: 'cn-hangzhou-h', accessKeySecret: 'private key' };
const inventory = { version: 1, rangeInstanceId: 'range-1', executionContext: context, resources: { hostIds: { win: 'i-win' }, systemDiskIds: { win: 'd-system' },
  secondaryNetworkInterfaceIds: { 'win:nic-2': 'eni-secondary' }, vpcId: 'vpc-owned', securityGroupIds: { win: 'sg-owned' },
  workspaceDir: '/private/state', userData: 'private script' }, password: 'private password' };
const step = (stepName: string, message: string | null = null): any => ({ id: 'step-1', jobId: 'job-1', cloudWorkspaceId: 'workspace-1', stepName, status: 'succeeded',
  message, stdoutExcerpt: 'private stdout', stderrExcerpt: 'private stderr', startedAt: now, finishedAt: now, createdAt: now });
const ledger: any = { cloudWorkspaceId: 'workspace-1', rangeInstanceId: 'range-1', cloudProvider: 'alibaba_cloud', cloudAccountUid: '1234', regionId: 'cn-hangzhou',
  cloudResourceId: 'i-win', cloudResourceType: 'ecs', sourceProvisionJobId: 'job-create', billingStartAt: now, releasedAt: now, tagsSnapshot: { password: 'private password' } };

function prismaMock() {
  return {
    provisionJob: { findUnique: jest.fn(async () => job), findMany: jest.fn(async () => [job]) },
    rangeInstance: { findUnique: jest.fn(async () => ({ id: 'range-1', ownerUserId: 'alice', createdBy: 'alice' })) },
    provisionJobStepLog: { findMany: jest.fn(async () => [step('range_resource_inventory', JSON.stringify(inventory)), step('verify_destroy', 'private message')]) },
    billingLedgerResource: { findMany: jest.fn(async () => [ledger]) },
  };
}

describe('controlled provisioning evidence', () => {
  it('shows the actual destroy phase and bounded provider output without interpreting it as native deletion time', () => {
    const output = 'module.range.alicloud_instance.hosts["win"]: Destroying... [id=i-win]\n'
      + 'module.range.alicloud_instance.hosts["win"]: Destruction complete after 2s\nDestroy complete! Resources: 10 destroyed.\nprivate secret';
    const evidence = buildProvisionJobEvidence({ ...job, status: 'failed' }, [{ ...step('destroy'), stdoutExcerpt: output }], [], [ledger]);
    expect(evidence.steps).toEqual([{ stepName: 'destroy', status: 'succeeded', description: 'Destroy the recorded topology', startedAt: now, finishedAt: now }]);
    expect(evidence.destroyCommands).toEqual([{ stepName: 'destroy', status: 'succeeded', completedBy: now, coverage: 'recorded_opentofu_output',
      commandReportedComplete: true, reportedDestroyedCount: 10, completedResourceIds: ['i-win'], completedAddresses: ['module.range.alicloud_instance.hosts["win"]'] }]);
    expect(JSON.stringify(evidence)).not.toMatch(/private|secret|stdoutExcerpt/);
  });
  it('does not treat a completion without its exact same-excerpt start, foreign IDs or a failed command as complete destruction', () => {
    const output = 'module.range.alicloud_instance.hosts["win"]: Destruction complete after 2s\n'
      + 'module.range.alicloud_instance.hosts["foreign"]: Destroying... [id=i-other]\nmodule.range.alicloud_instance.hosts["foreign"]: Destruction complete after 1s\nDestroy complete! Resources: 1 destroyed.';
    const evidence = buildProvisionJobEvidence(job, [{ ...step('destroy'), status: 'failed', stdoutExcerpt: output }], [], [ledger]);
    expect(evidence.destroyCommands).toMatchObject([{ commandReportedComplete: false, completedResourceIds: [] }]);
    expect(buildProvisionJobEvidence({ ...job, jobType: 'create' }, [step('destroy')], [], [ledger]).destroyCommands).toEqual([]);
  });
  it('projects EIP binding intent only from the original frozen submission and exact same-job inventory', () => {
    const source = { ...job, jobType: 'create', topologySnapshot: { compiledProvisionSpec: { eips: [
      { key: 'ingress', bindTargetType: 'nat_gateway', bindTargetKey: 'shared', bandwidthMbps: 30, password: 'private' },
    ] } } };
    const evidence = buildProvisionJobEvidence(source, [step('range_resource_inventory', JSON.stringify({ ...inventory,
      resources: { eipAllocationIds: { ingress: 'eip-owned' } } }))], [], [{ ...ledger, sourceProvisionJobId: job.id, cloudResourceId: 'eip-owned', cloudResourceType: 'eip' }]);
    expect(evidence.eipAllocationIntents).toEqual([{ cloudResourceId: 'eip-owned', key: 'ingress', bindTargetType: 'nat_gateway', bindTargetKey: 'shared', bandwidthMbps: 30 }]);
    expect(JSON.stringify(evidence)).not.toContain('private');
    expect(buildProvisionJobEvidence(source, [step('range_resource_inventory', JSON.stringify(inventory))], [], [ledger]).eipAllocationIntents).toEqual([]);
  });
  it('shows only credential-checked cloud codes from the same failed job and workspace', async () => {
    const prisma = prismaMock();
    prisma.provisionJob.findUnique.mockResolvedValue({ ...job, status: 'failed' });
    prisma.rangeInstance.findUnique.mockResolvedValue({ id: 'range-1', ownerUserId: 'alice', createdBy: 'alice', cloudWorkspaceId: job.cloudWorkspaceId,
      resourceSummary: { executionContext: context }, runtimeCredentials: { win: { password: 'FixturePassword' } } } as any);
    prisma.provisionJobStepLog.findMany.mockResolvedValue([
      { ...step('tofu_apply'), status: 'failed', stdoutExcerpt: 'SDKError: Code: InvalidUserData.NotSupported\nCode: Invalid.FixturePassword\nCode: Invalid.privatekey' },
      { ...step('tofu_apply'), status: 'failed', cloudWorkspaceId: 'foreign', stdoutExcerpt: 'Code: ForeignCode' },
    ]);
    const config: any = { getAccountContextById: jest.fn().mockResolvedValue({ provider: 'alibaba_cloud', accountUid: context.cloudAccountUid,
      defaultRegion: context.regionId, accessKeyId: 'key-id', accessKeySecret: 'privatekey' }) };
    const result = await new ProvisionJobsService(prisma as any, config).getById('job-1', { id: 'alice', role: 'user' } as any, true);
    expect(result.errorSummary).toBe('Alibaba cloud error codes: InvalidUserData.NotSupported');
    expect(JSON.stringify(result)).not.toMatch(/FixturePassword|privatekey|ForeignCode|stdoutExcerpt|SDKError/);
  });
  it('projects exact single-instance completion inventory while hiding raw provider output', () => {
    const receipt = step('single_instance_creation_receipt', JSON.stringify(inventory));
    const evidence = buildProvisionJobEvidence(job, [receipt, { ...receipt, cloudWorkspaceId: 'foreign' }], [], []);
    expect(evidence.inventories).toHaveLength(1);
    expect(evidence.inventories[0].resources.hostIds).toEqual({ win: 'i-win' });
    expect(evidence.steps).toEqual([{ stepName: 'single_instance_creation_receipt', status: 'succeeded',
      description: 'Persist exact provider creation identity', startedAt: now, finishedAt: now }]);
    expect(JSON.stringify(evidence)).not.toContain('private');
  });
  it('shows billing source repair as a fixed phase without disclosing its audit payload or foreign workspace', () => {
    const repair = step('platform_billing_origin_repair', JSON.stringify({ officialRowsFingerprint: 'private fingerprint', rawPayload: 'private bill' }));
    const evidence = buildProvisionJobEvidence(job, [repair, { ...repair, cloudWorkspaceId: 'foreign' }], [], []);
    expect(evidence.steps).toEqual([{ stepName: 'platform_billing_origin_repair', status: 'succeeded',
      description: 'Restore a verified billing creation source', startedAt: now, finishedAt: now }]);
    expect(JSON.stringify(evidence)).not.toContain('private');
    expect(JSON.stringify(evidence)).not.toContain('rawPayload');
  });
  it('projects resource identities and fixed descriptions while dropping raw text, snapshots and secrets', async () => {
    const prisma = prismaMock(); const result = await new ProvisionJobsService(prisma as any).getById('job-1', { id: 'alice', role: 'user' } as any, true);
    expect(result).toMatchObject({ id: 'job-1', evidence: { coverage: 'platform_recorded_job_evidence', invalidInventoryCount: 0,
      inventories: [{ executionContext: { provider: 'alibaba_cloud', cloudAccountUid: '1234' }, resources: { hostIds: { win: 'i-win' }, secondaryNetworkInterfaceIds: { 'win:nic-2': 'eni-secondary' } } }],
      steps: [{ stepName: 'range_resource_inventory' }, { stepName: 'verify_destroy', status: 'succeeded', description: 'Platform cloud absence verification' }],
      relatedJobs: [{ id: 'job-1' }], billingResources: [{ cloudResourceId: 'i-win', sourceProvisionJobId: 'job-create', releasedAt: now }] } });
    const text = JSON.stringify(result);
    for (const forbidden of ['private', 'secret', 'topologySnapshot', 'stdoutExcerpt', 'stderrExcerpt', 'workspaceDir', 'userData', 'password']) expect(text).not.toContain(forbidden);
    expect(prisma.billingLedgerResource.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ rangeInstanceId: 'range-1' }) }));
  });
  it('preserves the default response and does not load evidence unless requested', async () => {
    const prisma = prismaMock(); const result = await new ProvisionJobsService(prisma as any).getById('job-1', { id: 'admin', role: 'admin' } as any);
    expect(result).toHaveProperty('topologySnapshot.command'); expect(result).not.toHaveProperty('evidence');
    expect(prisma.provisionJobStepLog.findMany).not.toHaveBeenCalled(); expect(prisma.billingLedgerResource.findMany).not.toHaveBeenCalled();
  });
  it('checks ownership before reading any evidence', async () => {
    const prisma = prismaMock(); await expect(new ProvisionJobsService(prisma as any).getById('job-1', { id: 'other', role: 'user' } as any, true)).rejects.toThrow('denied');
    expect(prisma.provisionJobStepLog.findMany).not.toHaveBeenCalled(); expect(prisma.provisionJob.findMany).not.toHaveBeenCalled(); expect(prisma.billingLedgerResource.findMany).not.toHaveBeenCalled();
  });
  it('filters foreign jobs, steps and ledgers even if a repository returns a wider collection', () => {
    const evidence = buildProvisionJobEvidence(job, [step('verify_destroy'), { ...step('verify_destroy'), cloudWorkspaceId: 'foreign' }, { ...step('verify_destroy'), jobId: 'foreign' }],
      [job, { ...job, id: 'wrong-range', rangeInstanceId: 'foreign' }, { ...job, id: 'wrong-workspace', cloudWorkspaceId: 'foreign' }],
      [ledger, { ...ledger, cloudWorkspaceId: 'foreign' }, { ...ledger, rangeInstanceId: 'foreign' }]);
    expect(evidence.steps).toHaveLength(1); expect(evidence.relatedJobs).toHaveLength(1); expect(evidence.billingResources).toHaveLength(1);
  });
  it.each(['not-json', JSON.stringify({ ...inventory, rangeInstanceId: 'foreign' }), JSON.stringify({ ...inventory, executionContext: { ...context, provider: 'unknown' } }),
    JSON.stringify({ ...inventory, resources: { hostIds: { win: 'invalid id\nprivate token' } } })])('rejects incomplete or untrusted inventory without disclosing its text', message => {
    const evidence = buildProvisionJobEvidence(job, [step('range_resource_inventory', message)], [], []);
    expect(evidence.inventories).toEqual([]); expect(evidence.invalidInventoryCount).toBe(1); expect(JSON.stringify(evidence)).not.toContain('private');
  });
  it('does not interpret a raw log as a phase or independent cloud receipt', () => {
    const evidence = buildProvisionJobEvidence(job, [step('untrusted phase', 'verified all cloud resources')], [], []);
    expect(evidence.steps).toEqual([]); expect(evidence).not.toHaveProperty('allKnownAbsent'); expect(evidence).not.toHaveProperty('requestId');
  });
  it('preserves exact OpenTofu address collision keys generated by persisted resource inspection', () => {
    const value = { ...inventory, resources: { hostIds: { 'module.range.alicloud_instance.hosts["win"]#1': 'i-owned',
      'observed:module.range.alicloud_instance.hosts["win"]#2': 'i-old' }, securityGroupIds: { 'module.range.alicloud_security_group.default': 'sg-owned' } } };
    const evidence = buildProvisionJobEvidence(job, [step('range_resource_inventory', JSON.stringify(value))], [], []);
    expect(evidence.invalidInventoryCount).toBe(0); expect(evidence.inventories[0].resources).toEqual(value.resources);
  });
  it.each([
    { provider: 'alibaba_cloud', field: 'dnatEntryIds', key: 'TCP://vpc-owned:nat-owned@203.0.113.10:3389' },
    { provider: 'alibaba_cloud', field: 'snatEntryIds', key: 'nat-owned#subnet-main' },
  ])('rejects invalid native key formats for Alibaba NAT fields: %j', ({ provider, field, key }: { provider: string; field: string; key: string }) => {
    const value = { ...inventory, executionContext: { ...context, provider }, resources: { retiredResources: { [field]: { [key]: key } } } };
    const evidence = buildProvisionJobEvidence(job, [step('range_resource_inventory', JSON.stringify(value))], [], []);
    expect(evidence.invalidInventoryCount).toBe(1); expect(evidence.inventories).toEqual([]); expect(JSON.stringify(evidence)).not.toContain('private');
  });
  it.each([
    { provider: 'alibaba_cloud', field: 'dnatEntryIds', id: 'TCP://vpc-owned:nat-owned@203.0.113.10:3389' },
    { provider: 'tencent_cloud', field: 'hostIds', id: 'nat-owned#subnet-main' },
    { provider: 'tencent_cloud', field: 'dnatEntryIds', id: 'TCP://vpc-owned:nat-owned@999.0.0.1:3389' },
    { provider: 'tencent_cloud', field: 'dnatEntryIds', id: 'TCP://vpc-owned:nat-owned@203.0.113.10:65536' },
    { provider: 'tencent_cloud', field: 'dnatEntryIds', id: 'TCP://vpc-owned:nat-owned@203.0.113.10:0' },
    { provider: 'tencent_cloud', field: 'dnatEntryIds', id: 'TCP://private:password@203.0.113.10:3389' },
    { provider: 'tencent_cloud', field: 'dnatEntryIds', id: 'TCP://vpc-owned:nat-owned@203.0.113.10:3389?token=private' },
    { provider: 'tencent_cloud', field: 'snatEntryIds', id: 'nat-owned#subnet-main\nprivate secret' },
  ])('does not broaden the safe identity boundary for %j', ({ provider, field, id }) => {
    const value = { ...inventory, executionContext: { ...context, provider }, resources: { [field]: { native: id } } };
    const evidence = buildProvisionJobEvidence(job, [step('range_resource_inventory', JSON.stringify(value))], [], []);
    expect(evidence.invalidInventoryCount).toBe(1); expect(evidence.inventories).toEqual([]); expect(JSON.stringify(evidence)).not.toContain('private');
  });
  it('still rejects arbitrary or injected inventory keys', () => {
    const value = { ...inventory, resources: { hostIds: { 'module.private.command["secret"]': 'i-owned' } } };
    expect(buildProvisionJobEvidence(job, [step('range_resource_inventory', JSON.stringify(value))], [], []).invalidInventoryCount).toBe(1);
  });
  it('accepts only boolean query strings', () => {
    const service: any = { getById: jest.fn() }; const controller = new ProvisionJobsController(service); const req: any = { adminUser: { id: 'alice' } };
    controller.getById(req, 'job-1', 'true'); expect(service.getById).toHaveBeenLastCalledWith('job-1', req.adminUser, true, false, undefined);
    controller.getById(req, 'job-1', 'false'); expect(service.getById).toHaveBeenLastCalledWith('job-1', req.adminUser, false, false, undefined);
    expect(() => controller.getById(req, 'job-1', 'yes')).toThrow('must be');
    controller.getById(req, 'job-1', undefined, 'true', 'i-owned,d-owned');
    expect(service.getById).toHaveBeenLastCalledWith('job-1', req.adminUser, false, true, ['i-owned', 'd-owned']);
    for (const ids of ['i-owned,i-owned', 'i-owned,../../secret', '']) expect(() => controller.getById(req, 'job-1', undefined, 'true', ids)).toThrow();
    expect(() => controller.getById(req, 'job-1', undefined, 'false', 'i-owned')).toThrow();
    expect(() => controller.getById(req, 'job-1', undefined, 'yes')).toThrow();
  });
});
