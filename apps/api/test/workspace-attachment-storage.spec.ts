import { createHash } from 'node:crypto';
import { attachmentObject } from '../src/teaching/practical-attachment-store';
import { WorkspaceAttachmentStorage } from '../src/teaching/workspace-attachment-storage';

describe('teaching files in the bound OSS bucket', () => {
  const original = process.env.TEACHING_ATTACHMENT_STORAGE;
  const context = { provider: 'alibaba_cloud', accountUid: '123', accountUidResolved: true, accessKeyId: 'fixture', accessKeySecret: 'fixture', defaultRegion: 'cn-beijing' };
  const bucket = 'fixture-teaching';
  const xml = (grant: string) => `<BucketInfo><Bucket><Name>${bucket}</Name><Location>oss-cn-beijing</Location><Owner><ID>123</ID></Owner><CreationDate>2025-01-01T00:00:00Z</CreationDate><AccessControlList><Grant>${grant}</Grant></AccessControlList></Bucket></BucketInfo>`;
  afterEach(() => { jest.restoreAllMocks(); if (original === undefined) delete process.env.TEACHING_ATTACHMENT_STORAGE; else process.env.TEACHING_ATTACHMENT_STORAGE = original; });
  function setup(grant: string, policy?: object) {
    process.env.TEACHING_ATTACHMENT_STORAGE='cloud-workspace';
    const row = { id: 'region', imageImportBucket: bucket, cloudWorkspace: { activeCloudAccountContextId: 'another-region' } };
    const db = { cloudAccountContext: { findMany: jest.fn().mockResolvedValue([row]), findFirst: jest.fn().mockResolvedValue(row) } };
    const config = { getAccountContextById: jest.fn().mockResolvedValue(context) };
    jest.spyOn(globalThis,'fetch').mockImplementation(async url => {
      if (String(url).endsWith('?policy')) return policy ? new Response(JSON.stringify(policy)) : new Response('<Code>NoSuchBucketPolicy</Code>', { status: 404 });
      return new Response(xml(grant), { headers:{'x-oss-request-id':'fixture'} });
    });
    return { store: new WorkspaceAttachmentStorage(db as never,config as never), db };
  }
  it('pins the original bucket and workspace for later reads', async () => {
    const { store,db } = setup('private');
    const storage=await store.forUpload('space');
    const file={ ...attachmentObject(storage,'space','teacher','题目.txt',Buffer.from('fixture')), cloudWorkspaceId:'space' };
    expect(file.objectKey).toContain(`/${createHash('sha256').update('space').digest('hex').slice(0,32)}/123.cn-beijing.${bucket}.`);
    await expect(store.forFile(file)).resolves.toMatchObject({bucket,region:'cn-beijing'});
    await expect(store.forFile({...file,cloudWorkspaceId:'other'})).rejects.toThrow();
    expect(db.cloudAccountContext.findFirst).toHaveBeenCalledTimes(1);
  });
  it('rejects a bucket with public read access before writing the file',async () => {
    const {store}=setup('public-read');await expect(store.forUpload('space')).rejects.toThrow('私有访问权限');
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });
  it('rejects public access to teaching files through a private bucket policy', async () => {
    const { store } = setup('private', { Statement: [{ Effect: 'Allow', Principal: '*', Resource: `acs:oss:*:*:${bucket}/training/*` }] });
    await expect(store.forUpload('space')).rejects.toThrow('私有访问权限');
  });
});
