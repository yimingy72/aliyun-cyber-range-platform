import { type CloudAccountContextCredentials, CloudAccountContextsService } from '../src/admin/cloud-account-contexts.service';
import { ImageImportsService } from '../src/admin/image-imports.service';
import { encodePackedImageDiagnostic, packedImageDiagnostic } from '../src/admin/packed-image-diagnostic';
import { PackedImagesService } from '../src/admin/packed-images.service';
import { readTencentSingleRecordedResourceStatus } from '../src/admin/single-instance-recorded-resource-status';
import { SingleInstancesService } from '../src/admin/single-instances.service';
import { TencentCloudCatalogService } from '../src/admin/tencent-cloud-catalog.service';
import { requestTencentCloud, TencentCloudRequestError } from '../src/admin/tencent-cloud-client';
import { describeTencentKnownResourcesWithEvidence } from '../src/admin/tencent-cloud-resources';
import { deleteTencentImage, deleteTencentSnapshot, describeTencentImages, describeTencentSnapshot, tagTencentImageResources } from '../src/admin/tencent-image-rpc';
import { createMemoryAdminRepository } from './support/create-memory-admin-repository';
import { BadGatewayException, BadRequestException } from '@nestjs/common';

jest.mock('../src/admin/tencent-cloud-client', () => ({ ...jest.requireActual('../src/admin/tencent-cloud-client'), requestTencentCloud: jest.fn() }));

describe('tencent-cloud-catalog', () => {
describe('Tencent cloud image catalog', () => {
  const request = jest.mocked(requestTencentCloud);
  const context = { id: 'tc-context', provider: 'tencent_cloud', accountUid: '100000000001', regionId: 'ap-guangzhou', zoneId: 'ap-guangzhou-3', accessKeyId: 'fixture-id', accessKeySecret: 'fixture-secret' };
  const getCredentials = jest.fn();
  const catalog = new TencentCloudCatalogService({ getCredentials } as unknown as CloudAccountContextsService);
  const image = { ImageId: 'img-fixture1', ImageName: 'Ubuntu', ImageType: 'PRIVATE_IMAGE', ImageState: 'NORMAL', Platform: 'Ubuntu', Architecture: 'x86_64', Secret: 'must-not-escape' };

  beforeEach(() => {
    jest.clearAllMocks();
    getCredentials.mockResolvedValue(context);
    request.mockResolvedValue({ TotalCount: 1, ImageSet: [image] });
  });

  it('queries only the frozen account and region, returning a safe page without adopting resources', async () => {
    const result = await catalog.listImages(context.id, { scope: 'custom' });
    expect(getCredentials).toHaveBeenCalledWith(context.id, { requireReady: true });
    expect(request).toHaveBeenCalledWith(expect.objectContaining({ service: 'cvm', action: 'DescribeImages', regionId: 'ap-guangzhou', accessKeyId: 'fixture-id', parameters: { Filters: [{ Name: 'image-type', Values: ['PRIVATE_IMAGE'] }], Offset: 0, Limit: 20 } }));
    expect(result).toMatchObject({ provider: 'tencent_cloud', accountUid: context.accountUid, cloudAccountContextId: context.id, totalCount: 1, items: [{ imageId: image.ImageId, displayName: 'Ubuntu', isAvailable: true }] });
    expect(JSON.stringify(result)).not.toMatch(/fixture-secret|fixture-id|must-not-escape/);
  });

  it('never sends Alibaba credentials to Tencent', async () => {
    getCredentials.mockResolvedValue({ ...context, provider: 'alibaba_cloud' });
    await expect(catalog.listImages(context.id, { scope: 'public' })).rejects.toThrow(BadRequestException);
    expect(request).not.toHaveBeenCalled();
  });

  it.each([
    { TotalCount: 2, ImageSet: [image] },
    { TotalCount: 2, ImageSet: [image, image] },
    { TotalCount: 1, ImageSet: [{ ...image, ImageType: 'SHARED_IMAGE' }] },
    { TotalCount: 1, ImageSet: [{ ...image, ImageId: 'm-alibaba' }] },
    { TotalCount: 1, ImageSet: [{ ...image, ImageState: null }] },
    { TotalCount: '1', ImageSet: [image] },
  ])('rejects partial, duplicate or contradictory response %j', async (response) => {
    request.mockResolvedValue(response);
    await expect(catalog.listImages(context.id, { scope: 'custom' })).rejects.toThrow(BadGatewayException);
  });

  it('returns unavailable images honestly and forwards the requested page', async () => {
    request.mockResolvedValue({ TotalCount: 21, ImageSet: [{ ...image, ImageState: 'CREATING' }] });
    const result = await catalog.listImages(context.id, { scope: 'custom', offset: 20, limit: 20 });
    expect(result.items[0].isAvailable).toBe(false);
    expect(request).toHaveBeenCalledWith(expect.objectContaining({ parameters: expect.objectContaining({ Offset: 20, Limit: 20 }) }));
  });

  it.each([{ scope: 'shared' }, { scope: 'custom', limit: 101 }, { scope: 'custom', offset: -1 }])('rejects bad query before a cloud request', async (query) => {
    await expect(catalog.listImages(context.id, query as never)).rejects.toThrow(BadRequestException);
    expect(request).not.toHaveBeenCalled();
  });

  it('discovers only requested available regions in order, using the maintained CVM region API', async () => {
    request.mockResolvedValueOnce({ TotalCount: 3, RegionSet: [
      { Region: 'ap-nanjing', RegionName: '南京', RegionState: 'AVAILABLE' },
      { Region: 'ap-hangzhou', RegionName: '杭州', RegionState: 'UNAVAILABLE' },
      { Region: 'ap-guangzhou', RegionName: '广州', RegionState: 'AVAILABLE' },
    ] }).mockResolvedValueOnce({ TotalCount: 2, ZoneSet: [
      { Zone: 'ap-nanjing-1', ZoneName: '南京一区', ZoneState: 'AVAILABLE' },
      { Zone: 'ap-nanjing-2', ZoneName: '南京二区', ZoneState: 'UNAVAILABLE' },
    ] });
    const result = await catalog.discoverRegions({ regionIds: ['ap-hangzhou', 'ap-nanjing'], accessKeyId: 'fixture-id', accessKeySecret: 'fixture-secret' });
    expect(result).toEqual({ provider: 'tencent_cloud', regions: [{ regionId: 'ap-nanjing', displayName: '南京', zones: [{ zoneId: 'ap-nanjing-1', displayName: '南京一区' }] }] });
    expect(request).toHaveBeenNthCalledWith(1, expect.objectContaining({ service: 'region', version: '2022-06-27', action: 'DescribeRegions', parameters: { Product: 'cvm', Scene: 1 } }));
    expect(request).toHaveBeenNthCalledWith(2, expect.objectContaining({ action: 'DescribeZones', regionId: 'ap-nanjing' }));
    expect(getCredentials).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).not.toContain('fixture-secret');
  });

  it('does not silently assume a region exists after an incomplete region response', async () => {
    request.mockResolvedValueOnce({ TotalCount: 2, RegionSet: [{ Region: 'ap-nanjing', RegionState: 'AVAILABLE' }] });
    await expect(catalog.discoverRegions({ regionIds: ['ap-nanjing'], accessKeyId: 'fixture-id', accessKeySecret: 'fixture-secret' })).rejects.toThrow(BadGatewayException);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('rejects zones from a different region', async () => {
    request.mockResolvedValueOnce({ TotalCount: 1, RegionSet: [{ Region: 'ap-nanjing', RegionState: 'AVAILABLE' }] })
      .mockResolvedValueOnce({ TotalCount: 1, ZoneSet: [{ Zone: 'ap-guangzhou-1', ZoneState: 'AVAILABLE' }] });
    await expect(catalog.discoverRegions({ regionIds: ['ap-nanjing'], accessKeyId: 'fixture-id', accessKeySecret: 'fixture-secret' })).rejects.toThrow(BadGatewayException);
  });
});
});

describe('tencent-image-imports', () => {
const rpc = requestTencentCloud as jest.Mock;

const context = { id: 'ctx-owned', provider: 'tencent_cloud' as const, accountUid: '123456', regionId: 'ap-guangzhou', zoneId: 'ap-guangzhou-3', accessKeyId: 'synthetic-id', accessKeySecret: 'synthetic-secret', imageImportBucket: '', status: 'ready' as const };

const user = { id: 'owner', username: 'owner', role: 'user' as const };

const input = { cloudContextId: context.id, displayName: 'fixture', platform: 'Ubuntu', osVersion: '22.04', osType: 'linux' as const, architecture: 'x86_64' as const, bootMode: 'BIOS' as const, imageFormat: 'qcow2' as const, systemDiskSize: 40, sourceFileName: 'fixture.qcow2', sourceSizeBytes: 4096 };

const response = (set:string, rows:any[]) => ({RequestId:'fixture',TotalCount:rows.length,[set]:rows});

function matches(row:any, where:any):boolean { return Object.entries(where).every(([key,value]:any) => key==='OR' ? value.some((test:any)=>matches(row,test)) : value && typeof value==='object' && !(value instanceof Date) ? (!('gt' in value)||row[key]>value.gt)&&(!('lte' in value)||row[key]<=value.lte) : row[key]===value); }

function fixture() {
  const repository = createMemoryAdminRepository(); let job:any, cloudImage:any=null, deleted=false;
  const imageImportJob = { create:jest.fn(async ({data}) => job={ id:'job-owned', ...data, defaultPassword:null, defaultHostName:null, description:null, imageId:null, taskId:null, status:'awaiting_upload', uploadCompletedAt:null, submissionRejected:false, sourceSnapshotId:null, platformImageAssetId:null, backingSnapshotIds:[], deletedSnapshotIds:[], snapshotCleanupCompletedAt:null, cloudImageDeletedAt:null, temporaryObjectDeletedAt:null, leaseToken:null, leaseExpiresAt:null, createdAt:new Date(), updatedAt:new Date() }),
    findUnique:jest.fn(async()=>({...job})), updateMany:jest.fn(async({where,data})=>{if(!matches(job,where))return {count:0};Object.assign(job,data);return {count:1};}),
    update:jest.fn(async({where,data})=>{if(!matches(job,where))throw new Error('stale claim');Object.assign(job,data);return {...job};}) };
  const bucket={id:'bucket-owned',bucketName:'fixture-owned-1250000000',cloudWorkspaceId:'workspace-owned',cloudAccountContextId:context.id,cloudAccountUid:context.accountUid,regionId:context.regionId,appId:'1250000000',cloudProvider:'tencent_cloud' as const};
  const cos={ withImportBucket:jest.fn(async(_,run)=>run(bucket)), getOwnedBucket:jest.fn(async()=>bucket), cleanupIfIdle:jest.fn(async()=>undefined),
    presignObject:jest.fn(async(params:any)=>({url:'https://synthetic-upload.invalid/object',headers:params.headers??{}})), requestObject:jest.fn(async(params:any)=>{
      if(params.method==='DELETE'){deleted=true;return new Response(null,{status:204});}
      if(deleted)return new Response(null,{status:404});
      return new Response(null,{status:200,headers:{'content-length':'4096',etag:'"synthetic-etag"','x-cos-meta-platform-image-job':job.id,'x-cos-meta-platform-image-owner':user.id,'x-cos-meta-platform-cloud-context':context.id}});
    }) };
  const service=new ImageImportsService(repository,{imageImportJob} as never,{getCredentials:async()=>context} as never,undefined,cos as never);
  rpc.mockImplementation(async(call:any)=>{
    if(call.action==='DescribeImportImageOs')return {RequestId:'fixture',ImportImageOsListSupported:{Linux:['Ubuntu'],Windows:[]},ImportImageOsVersionSet:[{OsName:'Ubuntu',OsVersions:['22.04'],Architecture:['x86_64']}]};
    if(call.action==='ImportImage'){cloudImage={ImageId:'img-owned',ImageName:'fixture',ImageType:'PRIVATE_IMAGE',ImageState:'IMPORTING',ImageSize:40,Tags:call.parameters.TagSpecification[0].Tags,SnapshotSet:[{SnapshotId:'snap-owned'}]};return {RequestId:'fixture',ImageId:'img-owned'};}
    if(call.action==='DescribeImages')return response('ImageSet',cloudImage?[cloudImage]:[]);
    if(call.action==='DescribeSnapshots')return response('SnapshotSet',[{SnapshotId:'snap-owned',DiskId:'disk-imported',CreateTime:job.uploadCompletedAt.toISOString(),SnapshotType:'PRIVATE_SNAPSHOT',SnapshotState:'NORMAL',CopyFromRemote:false,ShareReference:0,Images:[{ImageId:'img-owned'}],Tags:[]}]);
    if(call.action==='TagResources')return {RequestId:'fixture',FailedResources:[]};
    throw new Error(`Unexpected synthetic action ${call.action}`);
  });
  return {repository,service,imageImportJob,cos,getJob:()=>job,setImageState:(state:string)=>cloudImage.ImageState=state};
}

beforeEach(()=>rpc.mockReset());

describe('Tencent import frozen sources and safe recovery',()=>{
  it('freezes the managed bucket, OS version and signed upload ownership headers',async()=>{
    const f=fixture();const result=await f.service.createUpload(input,user);
    expect(f.getJob()).toMatchObject({cloudProvider:'tencent_cloud',managedBucketId:'bucket-owned',imageImportBucket:'fixture-owned-1250000000',osVersion:'22.04'});
    expect(f.cos.presignObject.mock.calls[0][0].headers).toMatchObject({'content-length':'4096','x-cos-forbid-overwrite':'true','x-cos-meta-platform-image-job':'job-owned','x-cos-meta-platform-cloud-context':context.id});
    expect(result.job).not.toHaveProperty('sourceObjectProof');expect(result.job).not.toHaveProperty('objectKey');
  });
  it('rejects an unsupported OS version before creating any bucket or upload job',async()=>{
    const f=fixture();await expect(f.service.createUpload({...input,osVersion:'not-supported'},user)).rejects.toThrow('支持矩阵');
    expect(f.cos.withImportBucket).not.toHaveBeenCalled();expect(f.imageImportJob.create).not.toHaveBeenCalled();
  });
  it('validates object source, submits atomically tagged import and keeps exact image/snapshot bills',async()=>{
    const f=fixture();await f.service.createUpload(input,user);await f.service.completeUpload('job-owned',user);
    const submit=rpc.mock.calls.find(([call])=>call.action==='ImportImage')![0];
    expect(submit.parameters).toMatchObject({OsType:'Ubuntu',OsVersion:'22.04',BootMode:'Legacy BIOS',Force:false,TagSpecification:[{ResourceType:'image',Tags:expect.arrayContaining([{Key:'PlatformImageImportJobId',Value:'job-owned'},{Key:'CloudAccountContextId',Value:context.id}])}]});
    expect(f.getJob().sourceObjectProof).toMatchObject({jobId:'job-owned',bucketId:'bucket-owned',contentLength:4096,etag:'"synthetic-etag"'});
    expect((await f.repository.listBillingLedgerResources()).map(row=>[row.cloudProvider,row.cloudResourceId]).sort()).toEqual([['tencent_cloud','img-owned'],['tencent_cloud','snap-owned']]);
    expect(f.getJob().sourceDiskIds).toEqual(['disk-imported']);
  });
  it('does not import a file whose owner/context proof has changed',async()=>{
    const f=fixture();await f.service.createUpload(input,user);
    f.cos.requestObject.mockResolvedValue(new Response(null,{status:200,headers:{'content-length':'4096',etag:'"synthetic"','x-cos-meta-platform-image-job':'job-owned','x-cos-meta-platform-image-owner':'foreign','x-cos-meta-platform-cloud-context':context.id}}));
    await expect(f.service.completeUpload('job-owned',user)).rejects.toThrow('证明不匹配');
    expect(rpc.mock.calls.some(([call])=>call.action==='ImportImage')).toBe(false);
  });
  it('never issues another import after an unknown accepted submission',async()=>{
    const f=fixture();await f.service.createUpload(input,user);
    const implementation=rpc.getMockImplementation()!;rpc.mockImplementation(async call=>call.action==='ImportImage'?Promise.reject(new TencentCloudRequestError('NETWORK_OR_TIMEOUT')):implementation(call));
    expect(await f.service.completeUpload('job-owned',user)).toMatchObject({status:'importing',submissionRejected:false});
    expect(await f.service.completeUpload('job-owned',user)).toMatchObject({status:'importing'});
    expect(rpc.mock.calls.filter(([call])=>call.action==='ImportImage')).toHaveLength(1);
    expect(f.getJob().temporaryObjectDeletedAt).toBeNull();
  });
  it('enables only the available image and marks the object removed only after a fresh HEAD 404',async()=>{
    const f=fixture();await f.service.createUpload(input,user);await f.service.completeUpload('job-owned',user);f.setImageState('NORMAL');
    f.getJob().uploadExpiresAt = new Date(0);
    expect(await f.service.refreshImport('job-owned')).toMatchObject({status:'available',temporaryObjectDeletedAt:expect.any(Date)});
    expect(f.cos.requestObject.mock.calls.slice(-2).map(([input])=>input.method)).toEqual(['DELETE','HEAD']);
    expect(f.cos.cleanupIfIdle).toHaveBeenCalled();
    expect((await f.repository.listBillingLedgerResources()).every(row=>row.releasedAt===null)).toBe(true);
  });
  it.each([false,true])('recovers an overdue NORMAL Tencent image without deleting the image or snapshot (lost ImageId: %s)',async lostImageId=>{
    const f=fixture();await f.service.createUpload(input,user);await f.service.completeUpload('job-owned',user);
    f.setImageState('NORMAL');f.getJob().uploadCompletedAt=new Date(Date.now()-25*60*60_000);
    f.getJob().uploadExpiresAt=new Date(0);if(lostImageId)f.getJob().imageId=null;rpc.mockClear();
    expect(await f.service.refreshImport('job-owned')).toMatchObject({status:'available',imageId:'img-owned',cloudImageDeletedAt:null,snapshotCleanupCompletedAt:null});
    expect(rpc.mock.calls.filter(([call])=>call.action.startsWith('Delete'))).toEqual([]);
    expect(await f.repository.getPlatformImageAssetById(f.getJob().platformImageAssetId)).toMatchObject({enabled:true});
    expect((await f.repository.listBillingLedgerResources()).every(row=>row.releasedAt===null)).toBe(true);
  });
});
});

describe('tencent-image-rpc', () => {
const rpc = requestTencentCloud as jest.Mock;

const context: CloudAccountContextCredentials = { id: 'context-fixture', provider: 'tencent_cloud', accountUid: '123456', regionId: 'ap-guangzhou', zoneId: 'ap-guangzhou-3', accessKeyId: 'synthetic-id', accessKeySecret: 'synthetic-secret', imageImportBucket: '', status: 'ready' };

const image = (id: string, sid?: string) => ({ ImageId: id, ImageState: 'NORMAL', ImageType: 'PRIVATE_IMAGE', ImageName: 'fixture', Platform: 'Ubuntu', Architecture: 'x86_64', ImageSize: 40, SnapshotSet: sid ? [{ SnapshotId: sid, DiskUsage: 'SYSTEM_DISK' }] : [], Tags: [] });

const response = (set: string, rows: any[], total = rows.length) => ({ RequestId: 'fixture-request', TotalCount: total, [set]: rows });

const snapshot = (extra: Record<string, unknown> = {}) => ({ SnapshotId: 'snap-owned', DiskId: 'disk-system', CreateTime: new Date().toISOString(), SnapshotState: 'NORMAL', SnapshotType: 'PRIVATE_SNAPSHOT', CopyFromRemote: false, ShareReference: 0, Images: [], Tags: [], ...extra });

beforeEach(() => rpc.mockReset());

describe('Tencent image RPC normalization and complete recovery', () => {
  it('normalizes sizes and snapshot binding for the shared catalog contract', async () => {
    rpc.mockResolvedValue(response('ImageSet', [image('img-owned', 'snap-owned')]));
    const [value] = await describeTencentImages(context, { ImageId: 'img-owned' });
    expect(value).toMatchObject({ ImageId: 'img-owned', Status: 'Available', ImageSize: 40, OSType: 'linux', DiskDeviceMappings: { DiskDeviceMapping: [{ SnapshotId: 'snap-owned', DiskUsage: 'SYSTEM_DISK' }] }, Tags: { Tag: [] } });
  });
  it('reads the entire PRIVATE_IMAGE set before matching a snapshot and never invents SnapshotId Filters', async () => {
    rpc.mockResolvedValueOnce(response('ImageSet', [image('img-first')], 2)).mockResolvedValueOnce(response('ImageSet', [image('img-owned', 'snap-owned')], 2));
    expect((await describeTencentImages(context, { SnapshotId: 'snap-owned' })).map(row => row.ImageId)).toEqual(['img-owned']);
    expect(rpc.mock.calls[1][0].parameters).toEqual({ Offset: 1, Limit: 100, Filters: [{ Name: 'image-type', Values: ['PRIVATE_IMAGE'] }] });
  });
  it.each([response('ImageSet', [], 1), response('ImageSet', [image('img-first'), image('img-first')]), response('ImageSet', [{ ...image('img-first'), SnapshotSet: [{ SnapshotId: 'snap-owned' }, { SnapshotId: 'snap-owned' }] }])])('rejects missing or duplicate identities %#', async body => {
    rpc.mockResolvedValue(body); await expect(describeTencentImages(context)).rejects.toThrow();
  });
  it('tags at most ten QCS resources per call and checks partial failure', async () => {
    rpc.mockResolvedValue({ RequestId: 'fixture', FailedResources: [] });
    await tagTencentImageResources(context, 'snapshot', Array.from({ length: 11 }, (_, n) => `snap-owned${n}`), { CreatedBy: 'cyber-range-platform' });
    expect(rpc.mock.calls.map(([call]) => call.parameters.ResourceList.length)).toEqual([10, 1]);
    expect(rpc.mock.calls[0][0].parameters.ResourceList[0]).toBe('qcs::cvm:ap-guangzhou:uin/123456:snapshot/snap-owned0');
    rpc.mockResolvedValue({ RequestId: 'fixture', FailedResources: [{ Resource: 'snap-owned' }] });
    await expect(tagTencentImageResources(context, 'snapshot', ['snap-owned'], { CreatedBy: 'cyber-range-platform' })).rejects.toThrow('失败');
  });
  it('explicitly preserves snapshots on image deletion', async () => {
    rpc.mockResolvedValue({ RequestId: 'fixture' }); await deleteTencentImage(context, 'img-owned');
    expect(rpc.mock.calls[0][0].parameters).toEqual({ ImageIds: ['img-owned'], DeleteBindedSnap: false });
  });
  it.each([{ ShareReference: 1 }, { CopyFromRemote: true }, { SnapshotType: 'SHARED_SNAPSHOT' }, { Images: [{ ImageId: 'img-other' }] }])('refuses shared/copied/referenced snapshots %#', async extra => {
    rpc.mockResolvedValue(response('SnapshotSet', [snapshot(extra)]));
    await expect(deleteTencentSnapshot(context, 'snap-owned')).rejects.toThrow('拒绝');
    expect(rpc.mock.calls.some(([call]) => call.action === 'DeleteSnapshots')).toBe(false);
  });
  it('checks all image references before non-force snapshot deletion', async () => {
    rpc.mockImplementation(async call => call.action === 'DescribeSnapshots' ? response('SnapshotSet', [snapshot()]) : call.action === 'DescribeImages' ? response('ImageSet', []) : { RequestId: 'fixture' });
    await deleteTencentSnapshot(context, 'snap-owned');
    expect(rpc.mock.calls[2][0].parameters).toEqual({ SnapshotIds: ['snap-owned'], DeleteBindImages: false });
  });
  it('requires explicit fresh snapshot sharing fields instead of guessing defaults', async () => {
    rpc.mockResolvedValue(response('SnapshotSet', [{ SnapshotId: 'snap-owned' }]));
    await expect(describeTencentSnapshot(context, 'snap-owned')).rejects.toThrow('不完整');
  });
  it('reports bounded snapshot field shapes without copying vendor values or guessing null defaults', async () => {
    rpc.mockResolvedValue(response('SnapshotSet', [snapshot({ CopyFromRemote: null, ShareReference: 'private-value' })]));
    await expect(describeTencentSnapshot(context, 'snap-owned')).rejects.toMatchObject({ phase:'snapshot_verify',verificationCheck:'snapshot_response_shape',
      details:{snapshotFieldShapes:{CopyFromRemote:'null',ShareReference:'string',SnapshotType:'string'}} });
  });
  it('retains only FailedResource.Code and a scrubbed request receipt, never Message/Resource', async () => {
    rpc.mockResolvedValue({RequestId:'tag-request',FailedResources:[{Resource:'private-resource',Code:'InvalidParameterValue.ResourceDescriptionError',Message:'private-message'},
      {Code:context.accessKeySecret,Message:'private-message'}]});
    try { await tagTencentImageResources(context,'snapshot',['snap-owned'],{CreatedBy:'cyber-range-platform'});throw new Error('unexpected success'); }
    catch(error){expect(error).toMatchObject({phase:'snapshot_tagging',verificationCheck:'snapshot_tag_response',details:{failedResourceCodes:['InvalidParameterValue.ResourceDescriptionError','UNKNOWN'],cloudRequestId:'tag-request'}});
      expect(JSON.stringify(error)).not.toContain('private-message');expect(JSON.stringify(error)).not.toContain('private-resource');expect(JSON.stringify(error)).not.toContain(context.accessKeySecret);}
  });
});
});

describe('tencent-packed-images', () => {
const rpc = requestTencentCloud as jest.Mock;

const context: CloudAccountContextCredentials = { id: 'context-fixture', provider: 'tencent_cloud', accountUid: '123456', regionId: 'ap-guangzhou', zoneId: 'ap-guangzhou-3', accessKeyId: 'synthetic-id', accessKeySecret: 'synthetic-secret', imageImportBucket: '', status: 'ready' };

const response = (set: string, rows: any[], total = rows.length) => ({ RequestId: 'fixture-request', TotalCount: total, [set]: rows });

beforeEach(() => rpc.mockReset());

describe('Tencent packing submission fences', () => {
  async function fixture(priorSnapshotIds: string[] = [], systemOnly = false) {
    const repository = createMemoryAdminRepository();
    const range = await repository.createRangeInstance({ cloudProvider: 'tencent_cloud', name: 'fixture', instanceMode: 'range', ownerUserId: 'owner', createdBy: 'owner', status: 'running',
      resourceSummary: { mode: 'opentofu', executionContext: { cloudAccountContextId: context.id, cloudAccountUid: context.accountUid, regionId: context.regionId, zoneId: context.zoneId }, hostIds: { host: 'ins-owned' }, systemDiskIds: { host: 'disk-system' }, dataDiskIds: { host: 'disk-data' } } });
    const service = new PackedImagesService(repository, { getCredentials: async () => context } as never);
    const disks = [{ DiskId: 'disk-system', DiskUsage: 'SYSTEM_DISK', InstanceId: 'ins-owned', Tags: [] }, ...systemOnly ? [] : [{ DiskId: 'disk-data', DiskUsage: 'DATA_DISK', InstanceId: 'ins-owned', Tags: [] }]];
    const cloudTags = { CreatedBy: 'cyber-range-platform', PlatformManaged: 'true', ExecutionBackend: 'opentofu', RangeInstanceId: range.id, PlatformScope: 'user', PlatformUserId: 'owner', PlatformHostKey: 'host', PlatformResourceType: 'ecs', CloudAccountUid: context.accountUid, CloudAccountContextId: context.id };
    rpc.mockImplementation(async call => call.action === 'DescribeInstances' ? response('InstanceSet', [{ InstanceId: 'ins-owned', InstanceState: 'RUNNING', Tags: Object.entries(cloudTags).map(([Key,Value]) => ({Key,Value})) }]) : call.action === 'DescribeDisks' ? response('DiskSet', disks)
      : call.action === 'DescribeSnapshots' ? response('SnapshotSet', priorSnapshotIds.map(SnapshotId => ({ SnapshotId, DiskId: call.parameters!.Filters[0].Values[0] })))
      : call.action === 'CreateImage' ? { RequestId: 'fixture', ImageId: 'img-owned' } : response('ImageSet', []));
    const artifact = await service.begin({ cloudAccountContextId: context.id, cloudAccountUid: context.accountUid, regionId: context.regionId, ownerUserId: 'owner', sourceRangeInstanceId: range.id, sourceInstanceId: 'ins-owned', sourceHostKey: 'host' }, context);
    return { repository, service, artifact };
  }
  it('submits all data disks with atomic tags and no implicit power-off', async () => {
    const f = await fixture(); await f.service.submitTencentImage(f.artifact, context, { name: 'fixture' });
    expect((await f.repository.getPackedImageArtifact(f.artifact.id))!.sourceSnapshotBaseline).toMatchObject({ id: f.artifact.id, sourceDiskIds: ['disk-system','disk-data'], preCreateSnapshotIds: [], sourceDisks: expect.arrayContaining([
      expect.objectContaining({ sourceDiskId: 'disk-system', evidence: [expect.objectContaining({ action: 'DescribeSnapshots', requestIds: ['fixture-request'] })] })]) });
    expect(rpc.mock.calls.find(([call]) => call.action === 'CreateImage')![0].parameters).toMatchObject({ InstanceId: 'ins-owned', DataDiskIds: ['disk-data'], ForcePoweroff: 'false',
      TagSpecification: [{ ResourceType: 'image', Tags: expect.arrayContaining([{ Key: 'PlatformPackedImageArtifactId', Value: f.artifact.id }, { Key: 'CloudAccountContextId', Value: context.id }]) }] });
    await expect(f.service.submitTencentImage(f.artifact, context, { name: 'fixture' })).rejects.toThrow('禁止再次');
  });
  it('omits the optional data disk list for a system-only source, following the official instance example', async () => {
    const f = await fixture([], true); await f.service.submitTencentImage(f.artifact, context, { name: 'TC-R2-PACK-20261010' });
    const parameters = rpc.mock.calls.find(([call]) => call.action === 'CreateImage')![0].parameters;
    expect(parameters).not.toHaveProperty('DataDiskIds'); expect(parameters).not.toHaveProperty('SnapshotIds');
    expect(parameters.ForcePoweroff).toBe('false');
    expect(parameters.TagSpecification[0].ResourceType).toBe('image');
    expect(parameters.TagSpecification[0].Tags.length).toBeLessThanOrEqual(50);
  });
  it.each([{name:'n'.repeat(61)}, {name:'valid',description:'d'.repeat(257)}])('rejects overlong official metadata before cloud mutation', async input => {
    const f = await fixture(); await expect(f.service.submitTencentImage(f.artifact, context, input)).rejects.toThrow('未提交');
    expect(rpc.mock.calls.filter(([call])=>call.action==='CreateImage')).toHaveLength(0);
    expect((await f.repository.getPackedImageArtifact(f.artifact.id))?.status).toBe('pending');
  });
  it('validates the identical full CreateImage request with DryRun=true without adding any artifact or fee resource', async () => {
    const f = await fixture([], true); await f.repository.updatePackedImageArtifact(f.artifact.id, { status: 'failed' });
    const original = rpc.getMockImplementation()!;
    rpc.mockImplementation(async call => call.action === 'CreateImage' ? Promise.reject(new TencentCloudRequestError('DryRunOperation', 'dry-run-receipt')) : original(call));
    const create = jest.spyOn(f.repository, 'createPackedImageArtifact');
    await expect(f.service.dryRunTencentImage(f.artifact, context, { name: 'TC-R2-PACK-20261010', description: 'Explicit description' }))
      .resolves.toMatchObject({ status: 'validated', dryRun: true, cloudRequestId: 'dry-run-receipt' });
    const parameters = rpc.mock.calls.find(([call])=>call.action==='CreateImage')![0].parameters;
    expect(parameters).toMatchObject({ DryRun: true, ImageName: 'TC-R2-PACK-20261010', ImageDescription: 'Explicit description', ForcePoweroff: 'false',
      TagSpecification: [{ ResourceType: 'image', Tags: expect.arrayContaining([{Key:'CloudAccountContextId',Value:context.id}]) }] });
    expect(parameters).not.toHaveProperty('DataDiskIds');
    expect(create).not.toHaveBeenCalled(); expect(await f.repository.listBillingLedgerResources()).toEqual([]);
    expect((await f.repository.getPackedImageArtifact(f.artifact.id))!.status).toBe('failed');
  });
  it('refuses original UNKNOWN source validation and never falls back to a real submit on dry-run rejection', async () => {
    const f = await fixture();
    await expect(f.service.dryRunTencentImage(f.artifact, context, {name:'valid'})).rejects.toThrow('原源实例');
    expect(rpc.mock.calls.filter(([call])=>call.action==='CreateImage')).toHaveLength(0);
    await f.repository.updatePackedImageArtifact(f.artifact.id, {status:'failed'}); const original = rpc.getMockImplementation()!;
    rpc.mockImplementation(async call => call.action==='CreateImage' ? Promise.reject(new TencentCloudRequestError('InvalidParameterValue', 'dry-run-rejected', {parameterName:'TagSpecification',hint:'invalid_value'})) : original(call));
    await expect(f.service.dryRunTencentImage(f.artifact, context, {name:'valid'})).resolves.toMatchObject({status:'rejected',dryRun:true,cloudParameterName:'TagSpecification',cloudErrorHint:'invalid_value'});
    expect(rpc.mock.calls.filter(([call])=>call.action==='CreateImage')).toHaveLength(1);
    expect(rpc.mock.calls.find(([call])=>call.action==='CreateImage')![0].parameters.DryRun).toBe(true);
  });
  it('keeps unknown submission evidence and never issues a second CreateImage', async () => {
    const f = await fixture(); rpc.mockImplementation(async call => call.action === 'DescribeDisks' ? response('DiskSet', [{ DiskId: 'disk-system', DiskUsage: 'SYSTEM_DISK', InstanceId: 'ins-owned', Tags: [] }, { DiskId: 'disk-data', DiskUsage: 'DATA_DISK', InstanceId: 'ins-owned', Tags: [] }]) : Promise.reject(new Error('unknown-submit')));
    await expect(f.service.submitTencentImage(f.artifact, context, { name: 'fixture' })).rejects.toThrow('unknown-submit');
    expect((await f.repository.getPackedImageArtifact(f.artifact.id))?.status).toBe('creating');
    await expect(f.service.submitTencentImage(f.artifact, context, { name: 'fixture' })).rejects.toThrow('禁止再次');
    expect(rpc.mock.calls.filter(([call]) => call.action === 'CreateImage')).toHaveLength(1);
  });
  it('preserves an official safe rejection code and CreateImage phase without retrying or marking unknown creation absent', async () => {
    const f = await fixture(); const original = rpc.getMockImplementation()!;
    rpc.mockImplementation(async call => call.action === 'CreateImage' ? Promise.reject(new TencentCloudRequestError('InvalidParameterValue')) : original(call));
    await expect(f.service.submitTencentImage(f.artifact, context, { name: 'fixture' })).rejects.toMatchObject({ phase: 'create_image', cloudErrorCode: 'InvalidParameterValue' });
    expect((await f.repository.getPackedImageArtifact(f.artifact.id))?.status).toBe('creating');
    await expect(f.service.submitTencentImage(f.artifact, context, { name: 'fixture' })).rejects.toThrow('禁止再次');
    expect(rpc.mock.calls.filter(([call]) => call.action === 'CreateImage')).toHaveLength(1);
  });
  it('keeps the bounded original create receipt after a later worker observation fails', async () => {
    const f=await fixture();const message=encodePackedImageDiagnostic(packedImageDiagnostic(new TencentCloudRequestError('InvalidParameterValue','original-request',{parameterName:'TagSpecification',hint:'invalid_value'}),'create_image'));
    await f.service.updateClaimed(f.artifact.id,f.artifact.submissionToken,{status:'creating',errorMessage:message});
    await f.service.endSubmission(f.artifact.id,f.artifact.submissionToken);
    rpc.mockRejectedValue(new TencentCloudRequestError('NETWORK_OR_TIMEOUT'));
    await f.service.refresh(f.artifact.id);
    expect((await f.repository.getPackedImageArtifact(f.artifact.id))!.errorMessage).toBe(message);
    expect(rpc.mock.calls.filter(([call])=>call.action==='CreateImage')).toHaveLength(0);
  });
  it('never adds a baseline to an existing legacy pending artifact or submits it', async () => {
    const f = await fixture();
    const legacy = await f.repository.createPackedImageArtifact({ cloudProvider: 'tencent_cloud', cloudAccountContextId: context.id, cloudAccountUid: context.accountUid, regionId: context.regionId,
      ownerUserId: 'owner', sourceRangeInstanceId: f.artifact.sourceRangeInstanceId, sourceHostKey: 'host', sourceInstanceId: 'ins-owned', sourceDiskIds: ['disk-system','disk-data'] });
    await f.repository.claimPackedImageArtifact(legacy.id, 'legacy-fixture', new Date(Date.now()+60_000));
    await expect(f.service.submitTencentImage({ ...legacy, submissionToken: 'legacy-fixture' }, context, { name: 'legacy' })).rejects.toThrow('不可补基线');
    expect((await f.repository.getPackedImageArtifact(legacy.id))!.sourceSnapshotBaseline).toBeNull();
    expect(rpc.mock.calls.filter(([call]) => call.action === 'CreateImage')).toHaveLength(0);
  });
  it('rejects a previously present snapshot despite matching own image tags and no sharing', async () => {
    const f = await fixture(['snap-old']); await f.service.submitTencentImage(f.artifact, context, { name: 'fixture' });
    const tags = rpc.mock.calls.find(([call]) => call.action === 'CreateImage')![0].parameters.TagSpecification[0].Tags;
    rpc.mockImplementation(async call => call.action === 'DescribeImages' ? response('ImageSet', [{ ImageId: 'img-owned', ImageState: 'NORMAL', ImageType: 'PRIVATE_IMAGE', Tags: tags, SnapshotSet: [{ SnapshotId: 'snap-old' },{ SnapshotId: 'snap-data' }] }])
      : response('SnapshotSet', [{ SnapshotId: call.parameters!.SnapshotIds[0], DiskId: call.parameters!.SnapshotIds[0] === 'snap-old' ? 'disk-system' : 'disk-data', CreateTime: '2026-10-10 09:00:00', CopyFromRemote: false, SnapshotType: 'PRIVATE_SNAPSHOT', SnapshotState: 'NORMAL', ShareReference: 0, Images: [{ ImageId: 'img-owned' }], Tags: [] }]));
    await f.service.endSubmission(f.artifact.id, f.artifact.submissionToken); await f.service.refresh(f.artifact.id);
    expect((await f.repository.getPackedImageArtifact(f.artifact.id))!.status).toBe('creating');
    expect(rpc.mock.calls.filter(([call]) => call.action === 'TagResources' || call.action === 'DeleteSnapshots')).toHaveLength(0);
    expect((await f.repository.listBillingLedgerResources()).filter(row => row.cloudResourceType === 'snapshot')).toHaveLength(0);
  });
  it('uses the pre-create baseline and own-image binding with provider naive time, then confirms complete cleanup', async () => {
    const f = await fixture();
    await f.service.submitTencentImage(f.artifact, context, { name: 'fixture' });
    const submit = rpc.mock.calls.find(([call]) => call.action === 'CreateImage')![0];
    let cloudImage: any = { ImageId: 'img-owned', ImageName: 'fixture', ImageState: 'NORMAL', ImageType: 'PRIVATE_IMAGE', ImageSize: 40,
      Tags: submit.parameters.TagSpecification[0].Tags, SnapshotSet: [{ SnapshotId: 'snap-system' }, { SnapshotId: 'snap-data' }] };
    const snapshotTags = new Map<string, any[]>([['snap-system', []], ['snap-data', []]]);
    rpc.mockImplementation(async call => {
      if (call.action === 'DescribeImages') return response('ImageSet', cloudImage ? [cloudImage] : []);
      if (call.action === 'DescribeSnapshots') { const id = call.parameters.SnapshotIds[0]; return response('SnapshotSet', snapshotTags.has(id) ? [{ SnapshotId: id,
        DiskId: id === 'snap-system' ? 'disk-system' : 'disk-data', CreateTime: '2026-10-10 09:02:20', CopyFromRemote: false, SnapshotType: 'PRIVATE_SNAPSHOT', SnapshotState: 'NORMAL',
        ShareReference: 0, Images: cloudImage ? [{ ImageId: cloudImage.ImageId }] : [], Tags: snapshotTags.get(id) }] : []); }
      if (call.action === 'TagResources') { const id = call.parameters.ResourceList[0].split('/').pop();
        const stored = await f.repository.getPackedImageArtifact(f.artifact.id);
        expect(stored!.backingSnapshotIds.sort()).toEqual(['snap-data','snap-system']);
        expect((await f.repository.listBillingLedgerResources()).filter(row => row.cloudProvider === 'tencent_cloud' && row.cloudResourceType === 'snapshot')).toHaveLength(2);
        const updates = call.parameters.Tags.map(({TagKey,TagValue}:any) => ({Key:TagKey,Value:TagValue}));
        const prior = snapshotTags.get(id)!;
        snapshotTags.set(id, [...prior.filter(tag => !updates.some((value:any) => value.Key===tag.Key)), ...updates]); return { RequestId: 'fixture', FailedResources: [] }; }
      if (call.action === 'DeleteImages') { expect(call.parameters.DeleteBindedSnap).toBe(false); cloudImage=null; return {RequestId:'fixture'}; }
      if (call.action === 'DeleteSnapshots') { expect(call.parameters.DeleteBindImages).toBe(false); snapshotTags.delete(call.parameters.SnapshotIds[0]); return {RequestId:'fixture'}; }
      throw new Error('Unexpected synthetic image action');
    });
    await f.service.endSubmission(f.artifact.id, f.artifact.submissionToken);
    await f.service.refresh(f.artifact.id);
    const restored = (await f.repository.getPackedImageArtifact(f.artifact.id))!;
    expect(restored).toMatchObject({ cloudProvider: 'tencent_cloud', status: 'available', imageId: 'img-owned' });
    expect((await f.repository.listBillingLedgerResources()).map(row=>row.cloudResourceId).sort()).toEqual(['img-owned','snap-data','snap-system']);
    expect(await f.service.cleanup(restored.sourceSnapshotId!, {id:'owner',role:'user'} as never)).toMatchObject({removed:true,status:'deleted'});
    expect((await f.repository.listBillingLedgerResources()).every(row=>row.releasedAt)).toBe(true);
  });

});
});

describe('single-instance-recorded-resource-status', () => {
const request = requestTencentCloud as jest.Mock;

const account = { provider: 'tencent_cloud', accountUid: 'synthetic-uid', accountUidResolved: true, cloudAccountContextId: 'context-original',
  defaultRegion: 'ap-shanghai', defaultZoneId: 'ap-shanghai-2', accessKeyId: 'synthetic-ak', accessKeySecret: 'synthetic-sk' };

const context = { provider: account.provider, cloudAccountContextId: account.cloudAccountContextId, cloudAccountUid: account.accountUid, regionId: account.defaultRegion, zoneId: account.defaultZoneId };

const instance = { id: 'single-owned', cloudWorkspaceId: 'workspace-original', ownerUserId: 'owner-a', createdBy: 'owner-a', instanceMode: 'single', cloudProvider: 'tencent_cloud', singleInstanceBatchId: 'batch-a',
  singleInstanceConfig: { ...context, executionBackend: 'opentofu' }, resourceSummary: { mode: 'opentofu', executionContext: context, hostIds: { ecs: 'ins-owned' }, systemDiskIds: { ecs: 'disk-owned' } } };

function ledger(type = 'disk', id = 'disk-owned') { return { id: `ledger-${id}`, cloudWorkspaceId: instance.cloudWorkspaceId, cloudProvider: account.provider, cloudAccountUid: account.accountUid,
  regionId: account.defaultRegion, cloudResourceType: type, cloudResourceId: id, billingScope: 'user', ownerUserId: instance.ownerUserId, rangeInstanceId: instance.id, singleInstanceBatchId: instance.singleInstanceBatchId,
  sourceProvisionJobId: 'original-job', releasedAt: new Date('2026-10-10T00:00:00Z'), tagsSnapshot: {} }; }

function fixture(rows = [ledger('ecs','ins-owned'), ledger()]) {
  const repository = { listBillingLedgerResources: jest.fn().mockResolvedValue(rows), getRangeInstanceById: jest.fn().mockResolvedValue(structuredClone(instance)),
    getProvisionJobById: jest.fn().mockResolvedValue({ id: 'original-job', cloudWorkspaceId: instance.cloudWorkspaceId, rangeInstanceId: instance.id, jobType: 'create' }),
    listProvisionJobStepLogs: jest.fn().mockResolvedValue([]), updateBillingLedgerResource: jest.fn() };
  const execution = { resolveInstanceAccount: jest.fn().mockResolvedValue(account), findCloudInstanceIdsByRangeInstanceId: jest.fn().mockResolvedValue({ regionId: account.defaultRegion, instanceIds: [], matchedInstances: [] }) };
  const config = { getAccountContext: jest.fn(), getExecutionAccountContext: jest.fn() };
  const service = new SingleInstancesService(repository as never, config as never, {} as never, execution as never, {} as never, {} as never);
  return { repository, execution, config, service };
}

const response = (set: string, rows: unknown[] = [], total = rows.length, requestId = 'synthetic-request') => ({ RequestId: requestId, TotalCount: total, [set]: rows });

beforeEach(() => { jest.clearAllMocks(); request.mockReset(); request.mockImplementation(async input => response(input.action === 'DescribeInstances' ? 'InstanceSet' : input.action === 'DescribeDisks' ? 'DiskSet' : input.action === 'DescribeAddresses' ? 'AddressSet' : 'NatGatewaySet')); });

it('reports exact CVM and CBS absence with zero-row cloud RequestIds even for released historical ledgers', async () => {
  const s = fixture(), result = await s.service.getCloudResourceStatus(instance.id, { id: 'owner-a', role: 'user' } as never);
  expect(result.exists).toBe(false);
  expect(result.recordedResourceStatus).toMatchObject({ provider: 'tencent_cloud', cloudAccountContextId: 'context-original', cloudAccountUid: 'synthetic-uid', allKnownAbsent: true,
    coverage: 'persisted_instance_compute_resource_ids', resources: [
      { cloudResourceType: 'ecs', cloudResourceId: 'ins-owned', exists: false, sources: ['inventory','ledger'], ledgerIds: ['ledger-ins-owned'] },
      { cloudResourceType: 'disk', cloudResourceId: 'disk-owned', exists: false, ledgerIds: ['ledger-disk-owned'] },
    ] });
  expect(result.recordedResourceStatus!.evidence.map(row => [row.action,row.requestIds])).toEqual([['DescribeInstances',['synthetic-request']],['DescribeDisks',['synthetic-request']]]);
  expect(request.mock.calls.map(([input]) => input.parameters)).toEqual([{ InstanceIds: ['ins-owned'], Offset: 0, Limit: 100 }, { DiskIds: ['disk-owned'], Offset: 0, Limit: 100 }]);
  expect(s.repository.updateBillingLedgerResource).not.toHaveBeenCalled(); expect(s.config.getExecutionAccountContext).not.toHaveBeenCalled();
  expect(JSON.stringify(result)).not.toMatch(/synthetic-ak|synthetic-sk/);
});

it('keeps a retained detached or recycled CBS disk present while the CVM tag query is empty', async () => {
  const s = fixture(); request.mockImplementation(async input => input.action === 'DescribeDisks' ? response('DiskSet', [{ DiskId: 'disk-owned', DiskState: 'TORECYCLE', InstanceId: null, Tags: [] }]) : response('InstanceSet'));
  const result = await s.service.getCloudResourceStatus(instance.id, { id: 'owner-a', role: 'user' } as never);
  expect(result.exists).toBe(false); expect(result.recordedResourceStatus!.allKnownAbsent).toBe(false);
  expect(result.recordedResourceStatus!.resources.find(row => row.cloudResourceType === 'disk')!.exists).toBe(true);
  expect(request.mock.calls.every(([input]) => !input.parameters.Filters && !input.parameters.InstanceId)).toBe(true);
});

it.each(['provider','account','context','region','zone'])('rejects a changed %s before any exact-ID cloud query', async mismatch => {
  const changed: any = { ...account };
  changed[{ provider: 'provider', account: 'accountUid', context: 'cloudAccountContextId', region: 'defaultRegion', zone: 'defaultZoneId' }[mismatch]!] = 'other';
  await expect(readTencentSingleRecordedResourceStatus(instance as never, changed, fixture().repository as never)).rejects.toThrow(); expect(request).not.toHaveBeenCalled();
});

it.each(['cloudWorkspaceId','cloudProvider','cloudAccountUid','regionId','rangeInstanceId','ownerUserId','singleInstanceBatchId','billingScope'])('rejects foreign ledger %s before any cloud query', async field => {
  const row: any = ledger(); row[field] = 'foreign';
  await expect(readTencentSingleRecordedResourceStatus(instance as never, account as never, fixture([row]).repository as never)).rejects.toThrow('frozen'); expect(request).not.toHaveBeenCalled();
});

it('rejects source identity overrides in the old ledger tag snapshot', async () => {
  const row: any = ledger(); row.tagsSnapshot.CloudAccountContextId = 'context-current-pointer';
  await expect(readTencentSingleRecordedResourceStatus(instance as never, account as never, fixture([row]).repository as never)).rejects.toThrow('frozen'); expect(request).not.toHaveBeenCalled();
});

it('uses original creation inventory to audit a historical disk no longer present in the current summary', async () => {
  const s = fixture([ledger('disk','disk-historical')]); s.repository.listProvisionJobStepLogs.mockResolvedValue([{ jobId: 'original-job', cloudWorkspaceId: instance.cloudWorkspaceId, stepName: 'platform_billing_creation_inventory', status: 'succeeded',
    message: JSON.stringify({ version: 1, cloudProvider: 'tencent_cloud', cloudWorkspaceId: instance.cloudWorkspaceId, rangeInstanceId: instance.id, sourceJobId: 'original-job', ownerUserId: instance.ownerUserId, executionContext: context,
      resources: [{ cloudResourceType: 'disk', cloudResourceId: 'disk-historical' }] }) }] as never);
  const result = await readTencentSingleRecordedResourceStatus(instance as never, account as never, s.repository as never);
  expect(result.resources.find(row => row.cloudResourceId === 'disk-historical')).toMatchObject({ exists: false, sources: ['ledger'] });
  expect(request.mock.calls.find(([input]) => input.action === 'DescribeDisks')![0].parameters.DiskIds).toEqual(['disk-owned','disk-historical']);
});

it('refuses a historical ledger without context-bound creation inventory', async () => {
  const s = fixture([ledger('disk','disk-historical')]);
  await expect(readTencentSingleRecordedResourceStatus(instance as never, account as never, s.repository as never)).rejects.toThrow('frozen'); expect(request).not.toHaveBeenCalled();
});

it('includes retired IDs only under the same original frozen context', async () => {
  const older: any = structuredClone(instance); older.resourceSummary.retiredResources = { mode: 'opentofu', executionContext: context, dataDiskIds: { old: 'disk-retired' } };
  const result = await readTencentSingleRecordedResourceStatus(older, account as never, fixture().repository as never);
  expect(result.resources.some(row => row.cloudResourceId === 'disk-retired')).toBe(true);
  older.resourceSummary.retiredResources.executionContext = { ...context, cloudAccountContextId: 'foreign' }; request.mockClear();
  await expect(readTencentSingleRecordedResourceStatus(older, account as never, fixture().repository as never)).rejects.toThrow('frozen'); expect(request).not.toHaveBeenCalled();
});

it('does not turn an empty manifest into absence or perform an account-wide disk list', async () => {
  const empty: any = structuredClone(instance); empty.resourceSummary = { mode: 'opentofu', executionContext: context };
  const result = await readTencentSingleRecordedResourceStatus(empty, account as never, fixture([]).repository as never);
  expect(result.allKnownAbsent).toBeNull(); expect(result.evidence).toEqual([]); expect(request).not.toHaveBeenCalled();
});

it('excludes unverified disks and marks unknown lifecycle coverage without adopting their costs', async () => {
  const unverified: any = structuredClone(instance); unverified.resourceSummary.unverifiedDiskIds = { external: 'disk-external' };
  const result = await readTencentSingleRecordedResourceStatus(unverified, account as never, fixture().repository as never);
  expect(result.allKnownAbsent).toBeNull(); expect(result.excludedUnverifiedDiskIds).toEqual(['disk-external']);
  expect(request.mock.calls.some(([input]) => input.parameters.DiskIds?.includes('disk-external'))).toBe(false);
});

it('does not claim image, snapshot or COS retention is cleaned by a compute status read', async () => {
  const result = await readTencentSingleRecordedResourceStatus(instance as never, account as never, fixture([ledger('snapshot','snap-retained')]).repository as never);
  expect(result.allKnownAbsent).toBeNull(); expect(result.unsupportedLedgerResourceTypes).toEqual(['snapshot']);
  expect(request.mock.calls.some(([input]) => input.action === 'DescribeSnapshots')).toBe(false);
});

it.each([
  response('DiskSet', [], 1), { RequestId: 'request', TotalCount: 0 }, response('DiskSet', [{ DiskId: 'disk-foreign' }]),
  response('DiskSet', [{ DiskId: 'disk-owned' },{ DiskId: 'disk-owned' }]),
])('never interprets malformed or incomplete CBS responses as absence %#', async value => {
  const s = fixture(); request.mockImplementation(async input => input.action === 'DescribeDisks' ? value : response('InstanceSet'));
  await expect(readTencentSingleRecordedResourceStatus(instance as never, account as never, s.repository as never)).rejects.toThrow('absence is unverified');
});

it('preserves successful empty-result evidence for every documented known-ID batch', async () => {
  const ids = Array.from({ length: 101 }, (_, i) => `disk-${i}`);
  const result = await describeTencentKnownResourcesWithEvidence(account as never, 'disk', ids);
  expect(result.resources).toEqual([]); expect(result.evidence).toHaveLength(2);
  expect(request.mock.calls.map(([input]) => input.parameters.DiskIds.length)).toEqual([100,1]);
});

it('preserves the Alpha response and rejects a foreign user before any credential or cloud query', async () => {
  const s = fixture(); s.repository.getRangeInstanceById.mockResolvedValue({ ...instance, cloudProvider: 'alibaba_cloud' } as never);
  const result = await s.service.getCloudResourceStatus(instance.id, { id: 'owner-a', role: 'user' } as never);
  expect(result).not.toHaveProperty('recordedResourceStatus'); expect(s.execution.resolveInstanceAccount).not.toHaveBeenCalled(); expect(request).not.toHaveBeenCalled();
  s.execution.findCloudInstanceIdsByRangeInstanceId.mockClear();
  await expect(s.service.getCloudResourceStatus(instance.id, { id: 'foreign-user', role: 'user' } as never)).rejects.toThrow('access denied');
  expect(s.execution.findCloudInstanceIdsByRangeInstanceId).not.toHaveBeenCalled();
});
});
