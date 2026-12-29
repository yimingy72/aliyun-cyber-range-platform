import { ResourceAlertsService } from '../src/admin/resource-alerts.service';
import { CloudPatrolReadError, ResourcePatrolCloudClient } from '../src/admin/resource-patrol-cloud-client';
import { runInCloudWorkspace } from '../src/auth/cloud-workspace-scope';
import { createBillingLedgerResourceQuery, updateBillingLedgerResourceQuery, upsertSingleInstanceNetworkProfileQuery } from '../src/database/admin-queries';
import { rangeInstanceUpdateData } from '../src/database/admin-transactions.service';
import { createPrismaStub } from './support/prisma-stub';
import { createMemoryResourcePatrolRepository } from './support/create-memory-resource-patrol-repository';

const scope = { cloudWorkspaceId:'space-a',provider:'alibaba_cloud' as const,accountUid:'uid-a' };
const manager = { id:'admin',username:'admin',role:'admin' as const,isPlatformManager:true };
const context = { provider:'alibaba_cloud',cloudAccountUid:'uid-a',cloudAccountContextId:'ctx-a',regionId:'cn-hangzhou',zoneId:'cn-hangzhou-j' };
const cloudRow = (type: string,id: string,parentId: string|null = null) => ({type,id,parentId,tags:{CreatedBy:'cyber-range-platform'},systemDisk:type==='disk',attachedInstanceId:null,raw:{}});
async function fixture(provider: 'alibaba_cloud'|'tencent_cloud' = 'alibaba_cloud') {
  const workspaceScope={...scope,provider,accountUid:provider==='tencent_cloud'?'uid-t':'uid-a'};
  const frozenContext={...context,provider,cloudAccountUid:workspaceScope.accountUid,
    regionId:provider==='tencent_cloud'?'ap-nanjing':context.regionId,zoneId:provider==='tencent_cloud'?'ap-nanjing-1':context.zoneId};
  const { prisma, adminTx } = createPrismaStub();
  const store = createMemoryResourcePatrolRepository(prisma,{ managerUserId:'admin',managerUsername:'admin',...workspaceScope,cloudAccountContextId:'ctx-a' });
  const account = { provider,cloudAccountContextId:'ctx-a',accountUid:workspaceScope.accountUid,accountUidResolved:true,
    defaultRegion:frozenContext.regionId,defaultZoneId:frozenContext.zoneId,accessKeyId:'fixture',accessKeySecret:'fixture',imageImportBucket:'' };
  const config = { runInWorkspace: async (id: string,work: () => Promise<any>) => runInCloudWorkspace({...workspaceScope,cloudWorkspaceId:id},work),
    getExecutionAccountContext: jest.fn(async () => account) };
  const cloud = {verifyAccount:jest.fn(async (_account: any) => undefined),inspect:jest.fn(async (_account: any,_known: any,_candidateIds?:any): Promise<any[]> => []),
    exact:jest.fn(async (_account:any,_ids:any,_parents?:any):Promise<any[]>=>[])};
  const service = new ResourceAlertsService(prisma,config as any,store,cloud as unknown as ResourcePatrolCloudClient);
  const instance = await runInCloudWorkspace(workspaceScope,async () => {
    const row = await adminTx.createRangeInstance({name:'historical',status:'destroyed',instanceMode:'range',cloudProvider:provider});
    const source = await prisma.provisionJob.create({data:{rangeInstanceId:row.id,jobType:'create',triggeredBy:'admin'}});
    await prisma.provisionJob.update({where:{id:source.id},data:{status:'failed',startedAt:new Date('2026-10-13T00:00:00Z')}});
    const summary = { mode:'opentofu',executionContext:frozenContext,hostIds:{node:'i-real'},systemDiskIds:{node:'d-real'},vpcId:'vpc-real',natGatewayIds:{main:'ngw-real'} };
    await prisma.provisionJobStepLog.create({data:{jobId:source.id,stepName:'range_resource_inventory',status:'succeeded',message:JSON.stringify({
      version:1,rangeInstanceId:row.id,executionContext:frozenContext,resources:summary})}});
    return prisma.rangeInstance.update({where:{id:row.id},data:rangeInstanceUpdateData({lastJobId:source.id,resourceSummary:null})});
  });
  return {prisma,adminTx,store,config,cloud,service,instance,workspaceScope,frozenContext};
}

describe('current-account residual patrol',() => {
  it('can follow the authenticated manager without guessing another user ID',async () => {
    const f=await fixture();
    expect(await f.service.setPatrolManager(manager,{})).toMatchObject({managerUserId:manager.id});
    await expect(f.service.setPatrolManager({...manager,isPlatformManager:false},{})).rejects.toThrow();
    await expect(f.service.setPatrolManager(manager,{managerUserId:''})).rejects.toThrow();
  });
  it('reads historical IDs after runtime state was cleared and never claims tag-only copies',async () => {
    const f = await fixture();
    f.cloud.inspect.mockResolvedValue([cloudRow('ecs','i-real'),cloudRow('eip','eip-forged')] as never[]);
    await f.service.scanCurrent();
    expect(f.cloud.inspect.mock.calls[0][1]).toEqual(expect.arrayContaining([{type:'ecs',id:'i-real'},{type:'vpc',id:'vpc-real'}]));
    expect(f.store.alerts.find(row => row.resourceId==='i-real')).toMatchObject({status:'pending',rangeInstanceId:f.instance.id});
    expect(f.store.alerts.find(row => row.resourceId==='eip-forged')).toBeUndefined();
    await runInCloudWorkspace(scope,async () => expect((await f.service.list(manager)).map(row => row.resourceId)).toEqual(['i-real']));
    expect(await runInCloudWorkspace(scope,() => f.prisma.rangeInstance.findUnique({where:{id:f.instance.id}}))).toMatchObject({status:'destroyed',resourceSummary:null});
  });
  it('does not close existing alerts when cloud pagination or permissions fail',async () => {
    const f=await fixture(); f.cloud.inspect.mockResolvedValue([cloudRow('ecs','i-real')] as never[]); await f.service.scanCurrent();
    f.cloud.inspect.mockRejectedValue(new Error('incomplete pagination')); await f.service.scanCurrent();
    expect(f.store.alerts[0].status).toBe('pending'); expect(f.store.settingsValue.lastScanError).toBeTruthy();
    f.cloud.inspect.mockResolvedValue([]); await f.service.scanCurrent(); expect(f.store.alerts[0].status).toBe('resolved');
  });
  it('shows the bounded API failure receipt and retains alerts without exposing raw error content',async () => {
    const f=await fixture(); f.cloud.inspect.mockResolvedValue([cloudRow('ecs','i-real')] as never[]); await f.service.scanCurrent();
    f.cloud.inspect.mockRejectedValue(new CloudPatrolReadError('DescribeVSwitches',403,'Forbidden.RAM','safe-request'));
    await f.service.scanCurrent();
    expect(f.store.settingsValue.lastScanError).toContain('DescribeVSwitches');
    expect(f.store.settingsValue.lastScanError).toContain('HTTP 403，Forbidden.RAM');
    expect(f.store.settingsValue.lastScanError).toContain('safe-request');
    expect(f.store.alerts[0].status).toBe('pending');
    f.cloud.inspect.mockRejectedValue(new Error('private credential or raw cloud response'));
    await f.service.scanCurrent();
    expect(f.store.settingsValue.lastScanError).not.toMatch(/private|credential/);
    expect(f.store.alerts[0].status).toBe('pending');
  });
  it('records the failed stage and allowlisted validation code without logging arbitrary error text',async()=>{
    const f=await fixture();
    const log=jest.fn();(f.service as any).logger.error=log;
    f.cloud.inspect.mockRejectedValue(new Error('INCOMPLETE_ENI_PAGINATION'));
    await f.service.scanCurrent();
    expect(f.store.settingsValue.lastScanError).toContain('INCOMPLETE_ENI_PAGINATION');
    expect(JSON.parse(log.mock.calls[0][0])).toMatchObject({event:'resource_patrol_failed',stage:'cloud_inventory',region:'cn-hangzhou'});
    f.cloud.inspect.mockRejectedValue(new TypeError('private signed URL and credentials'));
    await f.service.scanCurrent();
    expect(log.mock.calls[1][0]).toContain('TypeError');
    expect(log.mock.calls[1][0]).not.toMatch(/signed|credentials|private/);
    expect(f.store.settingsValue.lastScanError).not.toMatch(/signed|credentials|private/);
  });
  it('reports throttling distinctly from missing permissions while preserving alerts and instance state',async()=>{
    const f=await fixture();f.cloud.inspect.mockResolvedValue([cloudRow('ecs','i-real')] as never[]);await f.service.scanCurrent();
    f.cloud.inspect.mockRejectedValue(new CloudPatrolReadError('DescribeNetworkAcls',400,'Throttling.User','limited-request',undefined,6));
    await f.service.scanCurrent();
    expect(f.store.settingsValue.lastScanError).toContain('查询触发限流');
    expect(f.store.settingsValue.lastScanError).toContain('已尝试 6 次');
    expect(f.store.settingsValue.lastScanError).not.toContain('检查账号权限');
    expect(f.store.alerts[0].status).toBe('pending');
    expect(await runInCloudWorkspace(scope,()=>f.prisma.rangeInstance.findUnique({where:{id:f.instance.id}}))).toMatchObject({status:'destroyed',resourceSummary:null});
  });
  it('merges repeat discoveries and rejects non-manager and cross-workspace access',async () => {
    const f=await fixture(); f.cloud.inspect.mockResolvedValue([cloudRow('ecs','i-real')] as never[]); await f.service.scanCurrent(); await f.service.scanCurrent();
    expect(f.store.alerts).toHaveLength(1);
    await expect(f.service.getPatrol({...manager,isPlatformManager:false})).rejects.toThrow();
    await runInCloudWorkspace({...scope,cloudWorkspaceId:'space-b',accountUid:'uid-b'},async () => expect(f.service.preview(manager,f.store.alerts[0].id)).rejects.toThrow());
  });
  it('keeps inspections single-flight across services sharing the persistent lease',async () => {
    const f=await fixture(); let release!:()=>void; const gate=new Promise<void>(resolve=>{release=resolve;});
    f.cloud.inspect.mockImplementation(async()=>{await gate;return []});
    const first=f.service.scanCurrent(); await new Promise(resolve=>setImmediate(resolve));
    await expect(f.service.scanCurrent()).resolves.toMatchObject({skipped:true}); release(); await first;
    expect(f.cloud.inspect).toHaveBeenCalledTimes(1);
  });
  it('follows only the designated manager default and aborts after account switch',async () => {
    const f=await fixture(); f.cloud.inspect.mockImplementation(async()=>{f.store.targetValue.cloudWorkspaceId='space-b';return [cloudRow('ecs','i-real')] as never[];});
    await f.service.scanCurrent(); expect(f.store.alerts).toHaveLength(0); expect(f.store.settingsValue.lastScanError).toBeTruthy();
    expect(f.cloud.verifyAccount).toHaveBeenCalledTimes(1);
  });
  it('previews all remaining resources, rechecks changed plans and queues one frozen destroy',async () => {
    const f=await fixture(); f.cloud.inspect.mockResolvedValue([cloudRow('ecs','i-real'),cloudRow('nat_gateway','ngw-real','vpc-real')] as never[]); await f.service.scanCurrent();
    await runInCloudWorkspace(scope,async()=>{
      const alert=f.store.alerts[0]; const plan=await f.service.preview(manager,alert.id);
      expect(plan).toMatchObject({reclaimable:true,resources:[{type:'ecs',id:'i-real'},{type:'nat_gateway',id:'ngw-real'}]});
      f.cloud.inspect.mockResolvedValue([cloudRow('ecs','i-real')] as never[]);
      await expect(f.service.reclaim(manager,alert.id,{planDigest:plan.planDigest,idempotencyKey:'first'})).rejects.toThrow('清单已变化');
      f.cloud.inspect.mockResolvedValue([cloudRow('ecs','i-real'),cloudRow('nat_gateway','ngw-real','vpc-real')] as never[]);
      const one=await f.service.reclaim(manager,alert.id,{planDigest:plan.planDigest,idempotencyKey:'first'});
      const two=await f.service.reclaim(manager,alert.id,{planDigest:plan.planDigest,idempotencyKey:'different'});
      expect(one.jobId).toBe(two.jobId);
      expect((await f.prisma.provisionJob.findMany()).filter((job: any)=>job.jobType==='destroy')).toHaveLength(1);
      expect(await f.prisma.rangeInstance.findUnique({where:{id:f.instance.id}})).toMatchObject({status:'pending_destroy',resourceSummary:{executionContext:context}});
    });
  });
  it('blocks active instances and foreign dependants in an owned VPC',async () => {
    const f=await fixture(); f.cloud.inspect.mockResolvedValue([cloudRow('ecs','i-real')] as never[]); await f.service.scanCurrent();
    await runInCloudWorkspace(scope,async()=>{
      await f.prisma.rangeInstance.update({where:{id:f.instance.id},data:{status:'running'}});
      expect((await f.service.preview(manager,f.store.alerts[0].id)).reclaimable).toBe(false);
      await f.prisma.rangeInstance.update({where:{id:f.instance.id},data:{status:'destroyed'}});
      f.cloud.inspect.mockResolvedValue([cloudRow('ecs','i-real'),cloudRow('ecs','i-foreign','vpc-real')] as never[]);
      expect((await f.service.preview(manager,f.store.alerts[0].id)).reason).toContain('关联资源');
    });
  });
  it('keeps a failed cleanup and resolves it only after an independent complete absence check',async()=>{
    const f=await fixture();f.cloud.inspect.mockResolvedValue([cloudRow('ecs','i-real')] as never[]);await f.service.scanCurrent();
    await runInCloudWorkspace(scope,async()=>{
      const plan=await f.service.preview(manager,f.store.alerts[0].id);const result=await f.service.reclaim(manager,plan.alertId,{planDigest:plan.planDigest,idempotencyKey:'cleanup'});
      await f.prisma.provisionJob.update({where:{id:result.jobId},data:{status:'failed'}});await f.prisma.rangeInstance.update({where:{id:f.instance.id},data:{status:'destroy_failed'}});
    });
    await f.service.scanCurrent();expect(f.store.alerts[0].status).toBe('failed');expect(f.store.alerts[0].remainingResources).toEqual([{type:'ecs',id:'i-real'}]);
    f.cloud.inspect.mockResolvedValue([]);await f.service.scanCurrent();expect(f.store.alerts[0].status).toBe('resolved');
  });
  it('does not classify a reusable shared network pool as an orphan',async()=>{
    const f=await fixture();
    await runInCloudWorkspace(scope,()=>upsertSingleInstanceNetworkProfileQuery(f.prisma,{provider:'alibaba_cloud',cloudAccountUid:'uid-a',
      regionId:'cn-hangzhou',zoneId:'cn-hangzhou-j',vpcId:'vpc-pool',vpcCidr:'10.42.0.0/16',vswitchIds:['vsw-pool'],vswitchCidrs:['10.42.0.0/24'],
      securityGroupId:'sg-pool',securityGroupName:'pool'}));
    f.cloud.inspect.mockResolvedValue([cloudRow('vpc','vpc-pool'),cloudRow('vswitch','vsw-pool','vpc-pool')] as never[]);
    await f.service.scanCurrent();expect(f.store.alerts).toHaveLength(0);
  });
  it('rechecks lifecycle after a slow cloud read and preserves alerts while a job begins',async()=>{
    const f=await fixture();f.cloud.inspect.mockResolvedValue([cloudRow('ecs','i-real')] as never[]);await f.service.scanCurrent();
    f.cloud.inspect.mockImplementation(async()=>{
      await runInCloudWorkspace(scope,()=>f.prisma.rangeInstance.update({where:{id:f.instance.id},data:{status:'pending_destroy'}}));return [];
    });
    await f.service.scanCurrent();expect(f.store.alerts[0].status).toBe('pending');
  });
  it('preserves proven failed-creation costs and reopens an incorrectly released ledger without adopting a tagged copy',async()=>{
    const f=await fixture();
    await runInCloudWorkspace(scope,async()=>{
      const row=await createBillingLedgerResourceQuery(f.prisma,{cloudProvider:'alibaba_cloud',cloudAccountUid:'uid-a',regionId:'cn-hangzhou',
        cloudResourceId:'i-real',cloudResourceType:'ecs',billingScope:'platform',ownerUserId:null,rangeInstanceId:f.instance.id,singleInstanceBatchId:null,
        sourceProvisionJobId:f.instance.lastJobId,billingStartAt:new Date('2026-10-13T00:00:00Z')});
      await updateBillingLedgerResourceQuery(f.prisma,row.id,{releasedAt:new Date('2026-10-13T00:05:00Z')});
    });
    f.cloud.inspect.mockResolvedValue([cloudRow('ecs','i-real'),cloudRow('eip','eip-external')] as never[]);await f.service.scanCurrent();
    await runInCloudWorkspace(scope,async()=>{
      const ledgers=await f.prisma.billingLedgerResource.findMany();expect(ledgers).toHaveLength(1);
      expect(ledgers[0]).toMatchObject({cloudResourceId:'i-real',releasedAt:null,sourceProvisionJobId:f.instance.lastJobId});
      const logs=await f.prisma.provisionJobStepLog.findMany({where:{jobId:f.instance.lastJobId!}});
      expect(logs.find((log: any)=>log.stepName==='resource_patrol_billing_continues')?.message).toContain('previousReleasedAt');
    });
  });
  it('rejects an originally owned network interface now attached to a different cloud host',async()=>{
    const f=await fixture();
    await runInCloudWorkspace(scope,async()=>{
      await f.prisma.provisionJobStepLog.create({data:{jobId:f.instance.lastJobId!,stepName:'range_resource_inventory',status:'succeeded',message:JSON.stringify({
        version:1,rangeInstanceId:f.instance.id,executionContext:context,resources:{secondaryNetworkInterfaceIds:{aux:'eni-original'}}})}});
    });
    f.cloud.inspect.mockResolvedValue([{...cloudRow('eni','eni-original','vpc-real'),attachedInstanceId:'i-external'}] as never[]);await f.service.scanCurrent();
    await runInCloudWorkspace(scope,async()=>expect((await f.service.preview(manager,f.store.alerts[0].id)).reason).toContain('其他云主机'));
  });
  it('ignores alibaba_cloud tag-only assets while retaining a tagless platform resource',async()=>{
    const f=await fixture('alibaba_cloud');
    f.cloud.inspect.mockResolvedValue([{...cloudRow('ecs','i-real'),tags:{}},cloudRow('eip','eip-external'),
      cloudRow('vpc','vpc-external'),cloudRow('ecs','i-external','vpc-real')] as never[]);
    await f.service.scanCurrent();
    expect(f.store.alerts.map(row=>row.resourceId)).toEqual(['i-real']);
    await runInCloudWorkspace(f.workspaceScope,async()=>{
      expect((await f.service.list(manager)).map(row=>row.resourceId)).toEqual(['i-real']);
      expect((await f.prisma.billingLedgerResource.findMany()).map((row: any)=>row.cloudResourceId)).toEqual(['i-real']);
    });
  });
  it.each(['pending','unverified','reclaiming','failed','resolved'] as const)('hides legacy tag-only %s candidates without changing their history',async status=>{
    const f=await fixture();
    await runInCloudWorkspace(scope,()=>f.store.observe({provider:'alibaba_cloud',accountUid:'uid-a',regionId:'cn-hangzhou',
      resource:{type:'eip',id:'eip-unproven'},rangeInstanceId:null,status:'unverified',reason:'legacy tag candidate',now:new Date(),
      evidence:{recordedInventory:true,sourceJobIds:[f.instance.lastJobId!],accountVerified:true}}));
    Object.assign(f.store.alerts[0],{status});
    f.cloud.inspect.mockResolvedValue([]);
    await f.service.scanCurrent();
    await runInCloudWorkspace(scope,async()=>{
      expect(await f.service.list(manager)).toEqual([]);
      expect(await f.service.list(manager,{status})).toEqual([]);
      expect((await f.service.preview(manager,f.store.alerts[0].id)).reclaimable).toBe(false);
      expect(await f.prisma.billingLedgerResource.findMany()).toEqual([]);
      expect(await f.prisma.provisionJob.findMany()).toHaveLength(1);
    });
    expect(f.store.alerts[0].status).toBe(status);
    expect(f.cloud.exact).not.toHaveBeenCalled();
    expect(f.cloud.inspect.mock.calls[0][2]).toBeUndefined();
  });
  it.each(['pending','unverified','reclaiming','failed','resolved'] as const)('retains proven %s platform alerts and filters unproved remaining IDs',async status=>{
    const f=await fixture();f.cloud.inspect.mockResolvedValue([cloudRow('ecs','i-real')] as never[]);await f.service.scanCurrent();
    Object.assign(f.store.alerts[0],{status,remainingResources:[{type:'ecs',id:'i-real'},{type:'eip',id:'eip-external'}]});
    await runInCloudWorkspace(scope,async()=>{
      await f.prisma.rangeInstance.update({where:{id:f.instance.id},data:{status:status==='reclaiming'?'pending_destroy':'destroyed'}});
      expect(await f.service.list(manager,{status})).toMatchObject([{resourceId:'i-real',status,remainingResources:[{type:'ecs',id:'i-real'}]}]);
    });
  });
  it.each(['account','region','instance','resource'] as const)('rejects stale %s ownership metadata even with a claimed evidence flag',async mismatch=>{
    const f=await fixture();f.cloud.inspect.mockResolvedValue([cloudRow('ecs','i-real')] as never[]);await f.service.scanCurrent();
    Object.assign(f.store.alerts[0],mismatch==='account'?{accountUid:'foreign'}:mismatch==='region'?{regionId:'cn-beijing'}:
      mismatch==='instance'?{rangeInstanceId:'foreign'}:{resourceId:'i-foreign'});
    await runInCloudWorkspace(scope,()=>expect(f.service.list(manager)).resolves.toEqual([]));
  });
  it('fails the list when creation proof cannot be read instead of claiming zero alerts',async()=>{
    const f=await fixture();f.cloud.inspect.mockResolvedValue([cloudRow('ecs','i-real')] as never[]);await f.service.scanCurrent();
    jest.spyOn(f.prisma.provisionJob,'findMany').mockRejectedValueOnce(new Error('proof read failed'));
    await runInCloudWorkspace(scope,()=>expect(f.service.list(manager)).rejects.toThrow('proof read failed'));
  });
  it.each(['missing-source','ambiguous-owner'] as const)('hides a formerly owned alert when proof becomes %s',async situation=>{
    const f=await fixture();f.cloud.inspect.mockResolvedValue([cloudRow('ecs','i-real')] as never[]);await f.service.scanCurrent();
    await runInCloudWorkspace(scope,async()=>{
      if(situation==='missing-source') jest.spyOn(f.prisma.provisionJobStepLog,'findMany').mockResolvedValue([]);
      else {
        const second=await f.adminTx.createRangeInstance({name:'conflicting history',status:'destroyed',instanceMode:'range',cloudProvider:'alibaba_cloud'});
        const job=await f.prisma.provisionJob.create({data:{rangeInstanceId:second.id,jobType:'create',triggeredBy:'admin'}});
        await f.prisma.provisionJob.update({where:{id:job.id},data:{status:'failed',startedAt:new Date()}});
        await f.prisma.provisionJobStepLog.create({data:{jobId:job.id,stepName:'range_resource_inventory',status:'succeeded',message:JSON.stringify({
          version:1,rangeInstanceId:second.id,executionContext:context,resources:{mode:'opentofu',hostIds:{node:'i-real'}}})}});
      }
      expect(await f.service.list(manager)).toEqual([]);
      expect((await f.service.preview(manager,f.store.alerts[0].id)).reclaimable).toBe(false);
      expect((await f.prisma.billingLedgerResource.findMany()).map((row: any)=>row.cloudResourceId)).toEqual(['i-real']);
    });
    expect(f.store.alerts[0].status).toBe('pending');
  });
  it('does not write old-account billing after the manager switches between alert recording and ledger reconciliation',async()=>{
    const f=await fixture();const record=f.store.observe.bind(f.store);
    jest.spyOn(f.store,'observe').mockImplementation(async input=>{await record(input);f.store.targetValue.cloudWorkspaceId='space-b';});
    f.cloud.inspect.mockResolvedValue([cloudRow('ecs','i-real')] as never[]);await f.service.scanCurrent();
    expect(f.store.settingsValue.lastScanError).toBeTruthy();
    await runInCloudWorkspace(scope,()=>expect(f.prisma.billingLedgerResource.findMany()).resolves.toEqual([]));
  });
  it('records verified absence after the cloud read, never at the earlier scan scheduling time',async()=>{
    const f=await fixture();f.cloud.inspect.mockResolvedValue([cloudRow('ecs','i-real')] as never[]);await f.service.scanCurrent();
    const readCompletedAt=new Date();f.cloud.inspect.mockResolvedValue([]);
    await f.service.scanCurrent(new Date('2025-01-01T00:00:00Z'));
    await runInCloudWorkspace(scope,async()=>{
      const row: any=(await f.prisma.billingLedgerResource.findMany())[0];expect(row.releasedAt!.getTime()).toBeGreaterThanOrEqual(readCompletedAt.getTime());
    });
  });
});
