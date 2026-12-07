import { createHash } from 'node:crypto';
import { attachmentObject } from '../src/teaching/practical-attachment-store';
import { WorkspaceAttachmentStorage } from '../src/teaching/workspace-attachment-storage';

describe('teaching files in the bound OSS bucket', () => {
  const original = process.env.TEACHING_ATTACHMENT_STORAGE;
  const context = { provider: 'alibaba_cloud', accountUid: '123', accountUidResolved: true, accessKeyId: 'fixture', accessKeySecret: 'fixture', defaultRegion: 'cn-beijing' };
  const bucket = 'fixture-teaching';
  afterEach(() => { if (original === undefined) delete process.env.TEACHING_ATTACHMENT_STORAGE; else process.env.TEACHING_ATTACHMENT_STORAGE = original; });
  it('pins the original bucket and workspace for later reads', async () => {
    process.env.TEACHING_ATTACHMENT_STORAGE='cloud-workspace';
    const row = { id: 'region', imageImportBucket: bucket, cloudWorkspace: { activeCloudAccountContextId: 'another-region' } };
    const db = { cloudAccountContext: { findMany: jest.fn().mockResolvedValue([row]), findFirst: jest.fn().mockResolvedValue(row) } };
    const config = { getAccountContextById: jest.fn().mockResolvedValue(context) };
    const store = new WorkspaceAttachmentStorage(db as never,config as never);
    const storage=await store.forUpload('space');
    const file={ ...attachmentObject(storage,'space','teacher','题目.txt',Buffer.from('fixture')), cloudWorkspaceId:'space' };
    expect(file.objectKey).toContain(`/${createHash('sha256').update('space').digest('hex').slice(0,32)}/123.cn-beijing.${bucket}/`);
    await expect(store.forFile(file)).resolves.toMatchObject({bucket,region:'cn-beijing'});
    const legacy = { ...file, objectKey: file.objectKey.replace(`${bucket}/`, `${bucket}.1735689600000/`) };
    await expect(store.forFile(legacy)).resolves.toMatchObject({bucket,region:'cn-beijing'});
    await expect(store.forFile({...file,cloudWorkspaceId:'other'})).rejects.toThrow();
    expect(db.cloudAccountContext.findFirst).toHaveBeenCalledTimes(2);
  });
});
