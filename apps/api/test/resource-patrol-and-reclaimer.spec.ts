import { ResourceAlertReclaimer } from '../src/admin/resource-alert-reclaimer';
import { ResourceAlertsService } from '../src/admin/resource-alerts.service';
import { patrolResourceIdentities, patrolResourceKey, readPatrolInventories } from '../src/admin/resource-patrol-inventory';
import { runInCloudWorkspace } from '../src/auth/cloud-workspace-scope';
import { ProvisioningWorkerService } from '../src/provisioning/provisioning-worker.service';
import { createMemoryAdminRepository } from './support/create-memory-admin-repository';
import { createMemoryResourcePatrolRepository } from './support/create-memory-resource-patrol-repository';

describe('resource-patrol-origin', () => {
async function fixture(provider: 'alibaba_cloud' | 'tencent_cloud' = 'alibaba_cloud', single = false) {
  const scope = { cloudWorkspaceId: 'origin-space', provider, accountUid: 'owned-uid' };
  const context = { provider, cloudAccountUid: scope.accountUid, cloudAccountContextId: 'original-context',
    regionId: provider === 'alibaba_cloud' ? 'cn-hangzhou' : 'ap-nanjing', zoneId: provider === 'alibaba_cloud' ? 'cn-hangzhou-j' : 'ap-nanjing-1' };
  const repository = createMemoryAdminRepository();
  return runInCloudWorkspace(scope, async () => {
    const instance = await repository.createRangeInstance({ name: 'origin fixture', status: 'destroyed', cloudProvider: provider,
      ownerUserId: 'owner', instanceMode: single ? 'single' : 'range', singleInstanceBatchId: single ? 'batch-a' : undefined,
      singleInstanceConfig: single ? { hostKey: 'new' } as any : undefined });
    const base = (jobId: string, resources: any) => ({ version: 1, cloudProvider: provider, cloudWorkspaceId: scope.cloudWorkspaceId,
      rangeInstanceId: instance.id, sourceJobId: jobId, ownerUserId: 'owner', executionContext: context, resources });
    const job = async (jobType: any, operation?: 'create' | 'update' | 'destroy') => {
      const created = await repository.createProvisionJob({ rangeInstanceId: instance.id, jobType, triggeredBy: 'owner',
        topologySnapshot: operation ? { operation } as any : undefined });
      return repository.updateProvisionJob(created.id, { status: 'failed', startedAt: new Date() });
    };
    const log = (jobId: string, stepName: string, resources: any, override: any = {}) => repository.createProvisionJobStepLog({ jobId, stepName, status: 'succeeded',
      message: JSON.stringify({ ...base(jobId, resources), ...override }) });
    const read = () => runInCloudWorkspace(scope, async () => readPatrolInventories(repository, await repository.listRangeInstances(), await repository.listProvisionJobs(), scope));
    const ids = provider === 'alibaba_cloud' ? { old: 'i-old', new: 'i-new', oldDisk: 'd-old', newDisk: 'd-new' }
      : { old: 'ins-old', new: 'ins-new', oldDisk: 'disk-old', newDisk: 'disk-new' };
    const observation = { hostIds: { old: ids.old, new: ids.new }, systemDiskIds: { old: ids.oldDisk, new: ids.newDisk },
      diskInventoryHostIds: { old: ids.old, new: ids.new }, diskOwnershipProofs: {
        [ids.oldDisk]: { instanceId: ids.old, method: 'persisted', deleteWithInstance: true },
        [ids.newDisk]: { instanceId: ids.new, method: 'persisted', deleteWithInstance: true } } };
    const receipt = { type: 'ecs', id: ids.new, logicalKey: 'new', address: `module.range.${provider === 'alibaba_cloud' ? 'alicloud' : 'tencentcloud'}_instance.hosts["new"]`,
      providerResourceType: provider === 'alibaba_cloud' ? 'alicloud_instance' : 'tencentcloud_instance' };
    return { scope, context, repository, instance, job, log, read, ids, observation, receipt };
  });
}

describe('patrol creation authority is independent of observation', () => {
  it.each([['destroy', undefined], ['retry', 'destroy'], ['update', 'update'], ['retry', undefined]] as const)
    ('does not grant deletion or billing from %s/%s inventory', async (type, operation) => {
      const f = await fixture();
      await runInCloudWorkspace(f.scope, async () => { const job = await f.job(type, operation); await f.log(job.id, 'range_resource_inventory', f.observation); });
      const [inventory] = await f.read();
      expect(inventory.resources).toEqual(expect.arrayContaining([{ type: 'ecs', id: f.ids.new }, { type: 'disk', id: f.ids.newDisk }]));
      expect(inventory.proven.size).toBe(0); expect(inventory.birthSources.size).toBe(0);
    });
  it.each([['create', undefined], ['retry', 'create']] as const)('retains accurate failed %s/%s creation inventory', async (type, operation) => {
    const f = await fixture(); let source: any;
    await runInCloudWorkspace(f.scope, async () => { source = await f.job(type, operation); await f.log(source.id, 'range_resource_inventory', f.observation); });
    expect((await f.read())[0].birthSources.get(`ecs:${f.ids.new}`)).toBe(source.id);
  });
  it('queries current tagless physical IDs without granting them any birth proof', async () => {
    const f = await fixture();
    await runInCloudWorkspace(f.scope, () => f.repository.updateRangeInstance(f.instance.id, { resourceSummary: { mode: 'opentofu', executionContext: f.context, hostIds: { new: f.ids.new } } }));
    const [inventory] = await f.read(); expect(inventory.resources).toContainEqual({ type: 'ecs', id: f.ids.new });
    expect(inventory.proven.size).toBe(0);
  });
  it.each(['alibaba_cloud', 'tencent_cloud'] as const)('proves actual %s update host and only its exact implicit system disk', async provider => {
    const f = await fixture(provider); let update: any;
    await runInCloudWorkspace(f.scope, async () => {
      update = await f.job('update', 'update');
      await f.log(update.id, 'range_resource_inventory', f.observation);
      await f.log(update.id, 'range_resource_creation_receipt', [f.receipt]);
    });
    const [inventory] = await f.read(); expect(inventory.proven).toEqual(new Set([`ecs:${f.ids.new}`, `disk:${f.ids.newDisk}`]));
    expect(inventory.birthSources.get(`disk:${f.ids.newDisk}`)).toBe(update.id);
    expect(inventory.birthSources.has(`ecs:${f.ids.old}`)).toBe(false); expect(inventory.birthSources.has(`disk:${f.ids.oldDisk}`)).toBe(false);
  });
  it.each(['alibaba_cloud', 'tencent_cloud'] as const)('accepts exact %s network creation identities including native rule IDs', async provider => {
    const f = await fixture(provider);
    const entities = provider === 'alibaba_cloud'
      ? [['vpc','vpc-new','alicloud_vpc'], ['vswitch','vsw-new','alicloud_vswitch'], ['security_group','sg-new','alicloud_security_group'],
        ['network_acl','nacl-new','alicloud_network_acl'], ['eni','eni-new','alicloud_network_interface'], ['nat_gateway','ngw-new','alicloud_nat_gateway'],
        ['eip','eip-new','alicloud_eip_address'], ['route_table','vtb-new','alicloud_route_table'],
        ['snat_entry','stb-new:snat-new','alicloud_snat_entry'], ['dnat_entry','ftb-new:fwd-new','alicloud_forward_entry']]
      : [['vpc','vpc-new','tencentcloud_vpc'], ['vswitch','subnet-new','tencentcloud_subnet'], ['security_group','sg-new','tencentcloud_security_group'],
        ['network_acl','acl-new','tencentcloud_vpc_acl'], ['eni','eni-new','tencentcloud_eni'], ['nat_gateway','nat-new','tencentcloud_nat_gateway'],
        ['eip','eip-new','tencentcloud_eip'], ['route_table','rtb-new','tencentcloud_route_table'],
        ['snat_entry','nat-new#subnet-new','tencentcloud_nat_gateway_snat'], ['dnat_entry','TCP://vpc-new:nat-new@203.0.113.1:3389','tencentcloud_dnat']];
    let source: any;
    await runInCloudWorkspace(f.scope, async () => {
      source = await f.job('update', 'update');
      await f.log(source.id, 'range_resource_creation_receipt', entities.map(([type,id,providerResourceType]) => ({ type,id,providerResourceType,
        logicalKey: type, address: `module.range.${providerResourceType}.nodes["${type}"]` })));
    });
    const [inventory] = await f.read();
    expect(inventory.proven).toEqual(new Set(entities.map(([type,id]) => `${type}:${id}`)));
    expect([...inventory.birthSources.values()].every(id => id === source.id)).toBe(true);
  });
  it('does not authorize a destroy retry even when it carries a creation-shaped receipt', async () => {
    const f = await fixture();
    await runInCloudWorkspace(f.scope, async () => {
      const retry = await f.job('retry', 'destroy'); await f.log(retry.id, 'range_resource_creation_receipt', [f.receipt]);
      await f.log(retry.id, 'range_resource_inventory', f.observation);
    });
    expect((await f.read())[0].proven.size).toBe(0);
  });
  it('does not adopt a disk from a later observing job through an earlier host creation receipt', async () => {
    const f = await fixture();
    await runInCloudWorkspace(f.scope, async () => {
      const creating = await f.job('update', 'update'); await f.log(creating.id, 'range_resource_creation_receipt', [f.receipt]);
      const observing = await f.job('update', 'update'); await f.log(observing.id, 'range_resource_inventory', f.observation);
    });
    expect((await f.read())[0].proven).toEqual(new Set([`ecs:${f.ids.new}`]));
  });
  it.each(['account', 'workspace', 'job', 'owner', 'type', 'address', 'update_action', 'association'])('rejects %s receipt and cannot derive a disk through it', async mismatch => {
    const f = await fixture();
    await runInCloudWorkspace(f.scope, async () => {
      const update = await f.job('update', 'update'); await f.log(update.id, 'range_resource_inventory', f.observation);
      const resource: any = { ...f.receipt }, override: any = {};
      if (mismatch === 'account') override.executionContext = { ...f.context, cloudAccountUid: 'foreign' };
      if (mismatch === 'workspace') override.cloudWorkspaceId = 'foreign';
      if (mismatch === 'job') override.sourceJobId = 'foreign';
      if (mismatch === 'owner') override.ownerUserId = 'foreign';
      if (mismatch === 'type') resource.type = 'security_group';
      if (mismatch === 'address') resource.address = 'module.foreign.alicloud_instance.hosts["new"]';
      if (mismatch === 'update_action') resource.action = 'update';
      if (mismatch === 'association') Object.assign(resource, { type: 'security_group', id: 'sg-old', providerResourceType: 'alicloud_security_group_rule', address: 'module.range.alicloud_security_group_rule.rules["new"]' });
      await f.log(update.id, 'range_resource_creation_receipt', [resource], override);
    });
    expect((await f.read())[0].proven.size).toBe(0);
  });
  it.each(['tag_proof', 'wrong_host', 'wrong_key', 'incomplete'])('does not adopt an observed system disk with %s', async mismatch => {
    const f = await fixture();
    await runInCloudWorkspace(f.scope, async () => {
      const update = await f.job('update', 'update'), stock: any = structuredClone(f.observation);
      if (mismatch === 'tag_proof') stock.diskOwnershipProofs[f.ids.newDisk].method = 'tags';
      if (mismatch === 'wrong_host') stock.diskOwnershipProofs[f.ids.newDisk].instanceId = f.ids.old;
      if (mismatch === 'wrong_key') stock.systemDiskIds = { wrong: f.ids.newDisk };
      if (mismatch === 'incomplete') stock.diskInventoryHostIds = {};
      await f.log(update.id, 'range_resource_creation_receipt', [f.receipt]); await f.log(update.id, 'range_resource_inventory', stock);
    });
    expect((await f.read())[0].proven).toEqual(new Set([`ecs:${f.ids.new}`]));
  });
  it('requires an actual single receipt for an unspecified single retry and never grants observed network IDs', async () => {
    const f = await fixture('alibaba_cloud', true);
    await runInCloudWorkspace(f.scope, async () => {
      const retry = await f.job('retry'); await f.log(retry.id, 'range_resource_inventory', { ...f.observation, vpcId: 'vpc-shared' });
      expect((await f.read())[0].proven.size).toBe(0);
      await f.log(retry.id, 'single_instance_creation_receipt', { hostIds: { new: f.ids.new }, vpcId: 'vpc-shared' });
    });
    expect((await f.read())[0].proven).toEqual(new Set([`ecs:${f.ids.new}`, `disk:${f.ids.newDisk}`]));
  });
  it('does not bill or confirm deletion from a destroy retry while still inspecting its known IDs', async () => {
    const f = await fixture();
    await runInCloudWorkspace(f.scope, async () => { const retry = await f.job('retry', 'destroy'); await f.log(retry.id, 'range_resource_inventory', f.observation); });
    const store = createMemoryResourcePatrolRepository(f.repository, { managerUserId: 'manager', managerUsername: 'manager', ...f.scope, cloudAccountContextId: f.context.cloudAccountContextId });
    const account = { provider: f.scope.provider, accountUid: f.scope.accountUid, accountUidResolved: true, cloudAccountContextId: f.context.cloudAccountContextId,
      defaultRegion: f.context.regionId, defaultZoneId: f.context.zoneId, accessKeyId: 'fixture', accessKeySecret: 'fixture' };
    const config = { runInWorkspace: (_id: string, fn: () => Promise<any>) => runInCloudWorkspace(f.scope, fn), getExecutionAccountContext: async () => account };
    const cloud = { verifyAccount: jest.fn(), inspect: jest.fn(async (_account: unknown, _known: unknown) => [{ type: 'ecs', id: f.ids.new, parentId: null, attachedInstanceId: null, systemDisk: false, tags: {}, raw: {} }]) };
    const service = new ResourceAlertsService(f.repository, config as any, store, cloud as any);
    await service.scanCurrent();
    expect(cloud.inspect.mock.calls[0][1]).toEqual(expect.arrayContaining([{ type: 'ecs', id: f.ids.new }]));
    expect(store.alerts).toEqual([]);
    await runInCloudWorkspace(f.scope, async () => {
      expect(await service.list({ id: 'manager', isPlatformManager: true } as any)).toEqual([]);
      expect(await f.repository.listBillingLedgerResources()).toEqual([]);
    });
  });
});
});

describe('resource-alert-reclaimer', () => {
async function fixture(provider:'alibaba_cloud'|'tencent_cloud'='alibaba_cloud',single=false) {
  const scope={cloudWorkspaceId:'fixture-space',provider,accountUid:'fixture-uid'};
  return runInCloudWorkspace(scope,async()=>{
    const repo=createMemoryAdminRepository(),context={provider,cloudAccountUid:scope.accountUid,cloudAccountContextId:'original-context',
      regionId:provider==='alibaba_cloud'?'cn-hangzhou':'ap-nanjing',zoneId:provider==='alibaba_cloud'?'cn-hangzhou-j':'ap-nanjing-1'};
    const row=await repo.createRangeInstance({name:'missing entire terraform workspace',status:'destroyed',instanceMode:single?'single':'range',cloudProvider:provider,
      ...(single?{singleInstanceBatchId:'batch-original',singleInstanceConfig:{executionBackend:'opentofu',hostKey:'node',cloudAccountUid:scope.accountUid,
        cloudAccountContextId:context.cloudAccountContextId,regionId:context.regionId,zoneId:context.zoneId} as any}:{})});
    const source=await repo.createProvisionJob({rangeInstanceId:row.id,jobType:'create',triggeredBy:'admin'});
    await repo.updateProvisionJob(source.id,{status:'failed',startedAt:new Date()});
    const summary={mode:'opentofu' as const,executionContext:context,hostIds:{node:provider==='alibaba_cloud'?'i-owned':'ins-owned'},systemDiskIds:{node:provider==='alibaba_cloud'?'d-owned':'disk-owned'},
      ...(!single?{vpcId:'vpc-owned',subnetIds:{subnet:provider==='alibaba_cloud'?'vsw-owned':'subnet-owned'},securityGroupIds:{group:'sg-owned'},
        networkAclIds:{acl:'acl-owned'},secondaryNetworkInterfaceIds:{aux:'eni-owned'},natGatewayIds:{gateway:provider==='alibaba_cloud'?'ngw-owned':'nat-owned'},eipAllocationIds:{address:'eip-owned'}}:{})};
    if(!single) Object.assign(summary,{snatEntryIds:{snat:provider==='alibaba_cloud'?'stb-owned:snat-owned':'nat-owned#subnet-owned'},
      dnatEntryIds:{dnat:provider==='alibaba_cloud'?'ftb-owned:fwd-owned':'TCP://vpc-owned:nat-owned@203.0.113.1:3389'}});
    await repo.createProvisionJobStepLog({jobId:source.id,stepName:'range_resource_inventory',status:'succeeded',message:JSON.stringify({
      version:1,rangeInstanceId:row.id,executionContext:context,resources:summary})});
    const resources=patrolResourceIdentities(summary),creationProofs=Object.fromEntries(resources.map(resource=>[patrolResourceKey(resource),source.id]));
    const job=await repo.createProvisionJob({rangeInstanceId:row.id,jobType:'destroy',triggeredBy:'resource-alert:admin',topologySnapshot:{resourceAlertPlan:{
      version:1,mode:'confirmed_inventory',cloudWorkspaceId:scope.cloudWorkspaceId,alertId:'fixture-alert',provider,accountUid:scope.accountUid,
      regionId:context.regionId,ownerUserId:null,executionContext:context,resources,creationProofs,planDigest:'a'.repeat(64)}} as any});
    const claimed=await repo.updateProvisionJob(job.id,{status:'running',startedAt:new Date()});
    const instance=await repo.updateRangeInstance(row.id,{status:'destroying',lastJobId:job.id,resourceSummary:summary});
    const state=new Map<string,any>(),calls:Array<{action:string;parameters:any}>=[];
    for(const resource of resources) state.set(patrolResourceKey(resource),{...resource,tags:{CreatedBy:'cyber-range-platform'},
      parentId:['vswitch','security_group','network_acl','eni','ecs','nat_gateway'].includes(resource.type)&&!single?'vpc-owned':null,
      attachedInstanceId:resource.type==='eni'||resource.type==='disk'?summary.hostIds.node:resource.type==='eip'?Object.values(summary.natGatewayIds??{})[0]:null,
      systemDisk:resource.type==='disk',raw:resource.type==='disk'?provider==='tencent_cloud'?{diskUsage:'SYSTEM_DISK',deleteWithInstance:true}:{DeleteWithInstance:true}
        : resource.type==='ecs'&&provider==='tencent_cloud'?{detail:{systemDiskId:summary.systemDiskIds.node}}:resource.type==='network_acl'?{relatedSubnetIds:[]}:{} });
    for(const value of state.values()) if(['snat_entry','dnat_entry'].includes(value.type)) {
      value.parentId=provider==='alibaba_cloud'?'ngw-owned':'nat-owned';
      value.raw={NatGatewaySnatId:'snat-owned',IpProtocol:'TCP',PublicIpAddress:'203.0.113.1',PublicPort:3389,PrivateIpAddress:'10.0.0.10',PrivatePort:3389};
    }
    state.set('eni:eni-primary',{type:'eni',id:'eni-primary',isPrimary:true,attachedInstanceId:summary.hostIds.node,parentId:single?'vpc-pool':'vpc-owned',tags:{},raw:{}});
    const cloud={verifyAccount:jest.fn(async()=>undefined),inspect:jest.fn(async()=>[...state.values()]),
      exact:jest.fn(async(_account:any,ids:any[])=>ids.map(id=>state.get(patrolResourceKey(id))).filter(Boolean)),
      attachedDisks:jest.fn(async(_account:any,id:string)=>[...state.values()].filter(row=>row.type==='disk'&&row.attachedInstanceId===id)),
      attachedInterfaces:jest.fn(async(_account:any,id:string)=>[...state.values()].filter(row=>row.type==='eni'&&row.attachedInstanceId===id)),
      mutate:jest.fn(async(_account:any,_service:any,action:string,parameters:any)=>{
        calls.push({action,parameters});
        if(['DeleteSnatEntry','DeleteForwardEntry','DeleteNatGatewaySourceIpTranslationNatRule','DeleteNatGatewayDestinationIpPortTranslationNatRule'].includes(action)) {
          const type=action.includes('Source')||action.includes('Snat')?'snat_entry':'dnat_entry';
          for(const [key,value]of state)if(value.type===type)state.delete(key);return{requestId:'rule-receipt'};
        }
        const id=parameters.NetworkInterfaceId??parameters['InstanceId.1']??parameters.InstanceIds?.[0]??parameters.AllocationId??parameters.AddressIds?.[0]
          ??parameters.NatGatewayId??parameters.SecurityGroupId??parameters.NetworkAclId??parameters.VSwitchId??parameters.SubnetId??parameters.VpcId;
        if(action==='DetachNetworkInterface'||action==='UnassociateEipAddress'||action==='DisassociateAddress') {
          for(const value of state.values())if(value.id===id)value.attachedInstanceId=null;
        } else for(const [key,value]of state) {
          if(value.id===id||['TerminateInstances','DeleteInstances'].includes(action)&&value.attachedInstanceId===id) state.delete(key);
          if(action==='DeleteNatGateway'&&value.attachedInstanceId===id)value.attachedInstanceId=null;
        }
        return {requestId:'safe-receipt'};
      })};
    const alerts=createMemoryResourcePatrolRepository(repo,{...scope});
    alerts.alerts.push({id:'fixture-alert',cloudWorkspaceId:scope.cloudWorkspaceId,provider,accountUid:scope.accountUid,regionId:context.regionId,type:'ecs',
      resourceId:summary.hostIds.node,rangeInstanceId:instance.id,rangeName:instance.name,status:'reclaiming',reason:'fixture',firstSeenAt:new Date(),lastSeenAt:new Date(),
      evidenceSummary:{recordedInventory:true,sourceJobIds:[source.id],accountVerified:true},remainingResources:resources,errorSummary:null,jobId:job.id,evidence:{},updatedAt:new Date()});
    const account={provider,accountUid:scope.accountUid,cloudAccountContextId:context.cloudAccountContextId,defaultRegion:context.regionId,defaultZoneId:context.zoneId,
      accountUidResolved:true,accessKeyId:'fixture',accessKeySecret:'fixture',imageImportBucket:''};
    const config={getExecutionAccountContext:jest.fn(async()=>account),runInWorkspace:async(_id:string,work:any)=>runInCloudWorkspace(scope,work)};
    const service=new ResourceAlertReclaimer(repo,config as any,cloud as any,alerts);
    jest.spyOn(service as any,'pause').mockResolvedValue(undefined);
    const claim=jest.fn(async()=>{const current=await repo.getRangeInstanceById(instance.id);if(current?.lastJobId!==job.id)throw new Error('lost claim');});
    return {scope,repo,job:claimed,instance,source,summary,resources,state,calls,cloud,alerts,config,service,claim};
  });
}

describe('confirmed inventory native cleanup without Terraform state',()=>{
  it.each(['alibaba_cloud','tencent_cloud'] as const)('deletes exact resources in dependency order on %s without state, init or apply',async provider=>{
    const f=await fixture(provider);await runInCloudWorkspace(f.scope,()=>f.service.execute(f.job,f.instance,f.claim));
    expect(f.state.size).toBe(0);expect(f.alerts.alerts[0].status).toBe('resolved');
    const names=f.calls.map(call=>call.action);
    expect(names.indexOf('DetachNetworkInterface')).toBeLessThan(names.indexOf(provider==='alibaba_cloud'?'DeleteInstances':'TerminateInstances'));
    expect(names.indexOf('DeleteNatGateway')).toBeLessThan(names.indexOf('DeleteVpc'));
    expect(names.indexOf(provider==='alibaba_cloud'?'ReleaseEipAddress':'ReleaseAddresses'))[provider==='alibaba_cloud'?'toBeLessThan':'toBeGreaterThan'](names.indexOf('DeleteNatGateway'));
    expect(names.some(name=>/create|apply|init/i.test(name))).toBe(false);
  });
  it('rejects a forged creation receipt before any native deletion',async()=>{
    const f=await fixture();(f.job.topologySnapshot as any).resourceAlertPlan.creationProofs['ecs:i-owned']='foreign-job';
    await runInCloudWorkspace(f.scope,()=>expect(f.service.execute(f.job,f.instance,f.claim)).rejects.toThrow('creation inventory'));
    expect(f.calls).toHaveLength(0);
  });
  it('rejects foreign cloud dependants and active platform references without expanding the confirmed plan',async()=>{
    const f=await fixture();f.state.set('ecs:i-foreign',{type:'ecs',id:'i-foreign',parentId:'vpc-owned',tags:{},raw:{}});
    await runInCloudWorkspace(f.scope,()=>expect(f.service.execute(f.job,f.instance,f.claim)).rejects.toThrow('preserved'));expect(f.calls).toHaveLength(0);
    f.state.delete('ecs:i-foreign');
    await runInCloudWorkspace(f.scope,async()=>{
      await f.repo.createRangeInstance({name:'other live range',status:'running',resourceSummary:{mode:'opentofu',vpcId:'vpc-owned'}});
      await expect(f.service.execute(f.job,f.instance,f.claim)).rejects.toThrow('preserved');
    });expect(f.calls).toHaveLength(0);
  });
  it('refuses an unconfirmed attached data disk before deleting its source host',async()=>{
    const f=await fixture('alibaba_cloud',true);f.state.set('disk:d-foreign',{type:'disk',id:'d-foreign',attachedInstanceId:'i-owned',systemDisk:false,raw:{DeleteWithInstance:true}});
    await runInCloudWorkspace(f.scope,()=>expect(f.service.execute(f.job,f.instance,f.claim)).rejects.toThrow('preserved'));
    expect(f.calls).toHaveLength(0);
  });
  it('preserves accurate remaining resources on partial failure and closes only proven physically absent ledgers',async()=>{
    const f=await fixture();await runInCloudWorkspace(f.scope,async()=>{
      for(const [type,id]of [['ecs','i-owned'],['nat_gateway','ngw-owned']] as const)await f.repo.createBillingLedgerResource({cloudProvider:'alibaba_cloud',cloudAccountUid:f.scope.accountUid,
        regionId:'cn-hangzhou',cloudResourceId:id,cloudResourceType:type,billingScope:'platform',ownerUserId:null,rangeInstanceId:f.instance.id,
        sourceProvisionJobId:f.source.id,billingStartAt:new Date()});
      const mutate=f.cloud.mutate.getMockImplementation()!;f.cloud.mutate.mockImplementation(async(...args:any[])=>{if(args[2]==='DeleteNatGateway')throw new Error('timeout');return (mutate as any)(...args);});
      await expect(f.service.execute(f.job,f.instance,f.claim)).rejects.toThrow('preserved');
      const ledger=await f.repo.listBillingLedgerResources();expect(Number.isFinite(ledger.find(row=>row.cloudResourceType==='ecs')?.releasedAt?.getTime())).toBe(true);
      expect(ledger.find(row=>row.cloudResourceType==='nat_gateway')?.releasedAt).toBeNull();
    });expect(f.alerts.alerts[0]).toMatchObject({status:'failed',remainingResources:expect.arrayContaining([{type:'nat_gateway',id:'ngw-owned'}])});
  });
  it('continues cleanup when ECS and its system disk were already released by the cloud timer',async()=>{
    const f=await fixture('tencent_cloud');f.state.delete('ecs:ins-owned');f.state.delete('disk:disk-owned');f.state.delete('eni:eni-primary');
    const secondary=f.state.get('eni:eni-owned');secondary.attachedInstanceId=null;
    await runInCloudWorkspace(f.scope,()=>f.service.execute(f.job,f.instance,f.claim));
    expect(f.calls.some(call=>call.action==='TerminateInstances')).toBe(false);expect(f.state.size).toBe(0);
  });
  it('dispatches the dedicated native branch before ordinary range destroy can depend on missing state',async()=>{
    const f=await fixture();await runInCloudWorkspace(f.scope,async()=>{
      await f.repo.updateProvisionJob(f.job.id,{status:'pending',startedAt:null});await f.repo.updateRangeInstance(f.instance.id,{status:'pending_destroy'});
    });
    const tofu={mode:'opentofu',destroy:jest.fn(async()=>{throw new Error('state missing');})};
    const worker=new ProvisioningWorkerService(f.repo,tofu as any,f.config as any,undefined,undefined,undefined,undefined,undefined,f.service);
    await worker.process(f.job.id);
    await runInCloudWorkspace(f.scope,async()=>{expect(await f.repo.getProvisionJobById(f.job.id)).toMatchObject({status:'succeeded'});});
    expect(tofu.destroy).not.toHaveBeenCalled();expect(f.state.size).toBe(0);
  });
  it('never expands a confirmation to another proved but unconfirmed physical resource',async()=>{
    const f=await fixture();const plan=(f.job.topologySnapshot as any).resourceAlertPlan;
    plan.resources=plan.resources.filter((row:any)=>row.type!=='security_group');
    await runInCloudWorkspace(f.scope,()=>expect(f.service.execute(f.job,f.instance,f.claim)).rejects.toThrow('preserved'));
    expect(f.calls).toHaveLength(0);expect(f.state.has('security_group:sg-owned')).toBe(true);
  });
  it('reconciles a lost delete response without sending a second deletion or claiming an unverified success',async()=>{
    const f=await fixture('tencent_cloud',true),mutate=f.cloud.mutate.getMockImplementation()!;
    f.cloud.mutate.mockImplementation(async(...args:any[])=>{const result=await (mutate as any)(...args);if(args[2]==='TerminateInstances')throw new Error('response lost');return result;});
    await runInCloudWorkspace(f.scope,()=>f.service.execute(f.job,f.instance,f.claim));
    expect(f.calls.filter(call=>call.action==='TerminateInstances')).toHaveLength(1);expect(f.alerts.alerts[0].status).toBe('resolved');
  });
  it('accepts mandatory Tencent system-disk lifecycle only when native CVM and CBS identities agree',async()=>{
    const f=await fixture('tencent_cloud',true);f.state.get('disk:disk-owned').raw.deleteWithInstance=null;
    await runInCloudWorkspace(f.scope,()=>f.service.execute(f.job,f.instance,f.claim));
    expect(f.alerts.alerts[0].status).toBe('resolved');expect(f.calls.map(call=>call.action)).toEqual(['TerminateInstances']);
  });
  it.each(['alibaba_cloud','tencent_cloud'] as const)('keeps %s hosts and disks when deletion lifecycle is explicitly false',async provider=>{
    const f=await fixture(provider,true),diskId=provider==='alibaba_cloud'?'d-owned':'disk-owned';
    f.state.get(`disk:${diskId}`).raw=provider==='alibaba_cloud'?{DeleteWithInstance:false}:{diskUsage:'SYSTEM_DISK',deleteWithInstance:false};
    await runInCloudWorkspace(f.scope,()=>expect(f.service.execute(f.job,f.instance,f.claim)).rejects.toThrow('preserved'));
    expect(f.calls).toHaveLength(0);expect(f.alerts.alerts[0]).toMatchObject({status:'failed',remainingResources:expect.arrayContaining([{type:'disk',id:diskId}])});
    const logs=await runInCloudWorkspace(f.scope,()=>f.repo.listProvisionJobStepLogs(f.job.id));
    expect(logs.find(row=>row.stepName==='confirmed_inventory_remaining')?.message).toContain('system_disk_lifecycle_unverified');
  });
  it.each(['alibaba_cloud','tencent_cloud'] as const)('keeps an unverified %s disk lifecycle instead of guessing',async provider=>{
    const f=await fixture(provider,true),hostId=provider==='alibaba_cloud'?'i-owned':'ins-owned',diskId=provider==='alibaba_cloud'?'d-owned':'disk-owned';
    if(provider==='alibaba_cloud')f.state.get(`disk:${diskId}`).raw={};
    else f.state.get(`ecs:${hostId}`).raw.detail.systemDiskId='disk-other';
    await runInCloudWorkspace(f.scope,()=>expect(f.service.execute(f.job,f.instance,f.claim)).rejects.toThrow('preserved'));
    expect(f.calls).toHaveLength(0);expect(f.alerts.alerts[0].status).toBe('failed');
  });
  it.each(['alibaba_cloud','tencent_cloud'] as const)('never uses a data-disk deletion API for a %s residual system disk after host disappearance',async provider=>{
    const f=await fixture(provider,true),hostId=provider==='alibaba_cloud'?'i-owned':'ins-owned',diskId=provider==='alibaba_cloud'?'d-owned':'disk-owned';
    f.state.delete(`ecs:${hostId}`);f.state.delete('eni:eni-primary');f.state.get(`disk:${diskId}`).attachedInstanceId=null;
    await runInCloudWorkspace(f.scope,()=>expect(f.service.execute(f.job,f.instance,f.claim)).rejects.toThrow('preserved'));
    expect(f.calls).toHaveLength(0);expect(f.alerts.alerts[0]).toMatchObject({status:'failed',remainingResources:[{type:'disk',id:diskId}]});
    const logs=await runInCloudWorkspace(f.scope,()=>f.repo.listProvisionJobStepLogs(f.job.id));
    expect(logs.find(row=>row.stepName==='confirmed_inventory_remaining')?.message).toContain('system_disk_still_present');
  });
  it.each([true,false])('treats a missing delete RequestId as unknown and independently checks absence (gone=%s)',async gone=>{
    const f=await fixture('alibaba_cloud',true),mutate=f.cloud.mutate.getMockImplementation()!;
    f.cloud.mutate.mockImplementation(async(...args:any[])=>{if(gone)await(mutate as any)(...args);else f.calls.push({action:args[2],parameters:args[3]});return{} as any;});
    await runInCloudWorkspace(f.scope,async()=>{
      if(gone)await f.service.execute(f.job,f.instance,f.claim);else await expect(f.service.execute(f.job,f.instance,f.claim)).rejects.toThrow('preserved');
      const logs=await f.repo.listProvisionJobStepLogs(f.job.id);expect(logs.some(row=>row.stepName==='confirmed_inventory_delete_receipt')).toBe(false);
    });
    expect(f.calls.filter(call=>call.action==='DeleteInstances')).toHaveLength(1);expect(f.alerts.alerts[0].status).toBe(gone?'resolved':'failed');
  });
});
});
