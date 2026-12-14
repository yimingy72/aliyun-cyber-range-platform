import { createHash } from 'node:crypto';
import { attachmentObject, DEFAULT_LOCAL_ATTACHMENT_ROOT } from '../src/teaching/practical-attachment-store';
import { WorkspaceAttachmentStorage } from '../src/teaching/workspace-attachment-storage';

describe('teaching files in the bound OSS bucket and local storage', () => {
  const previous = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.startsWith('TEACHING_ATTACHMENT_')));
  const context = { provider: 'alibaba_cloud', accountUid: '123', accountUidResolved: true, accessKeyId: 'fixture', accessKeySecret: 'fixture', defaultRegion: 'cn-beijing' };
  const bucket = 'fixture-teaching';

  beforeEach(() => {
    for (const key of Object.keys(process.env).filter(key => key.startsWith('TEACHING_ATTACHMENT_'))) delete process.env[key];
  });

  afterEach(() => {
    for (const key of Object.keys(process.env).filter(key => key.startsWith('TEACHING_ATTACHMENT_'))) delete process.env[key];
    Object.assign(process.env, previous);
  });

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

  it('supports OpenStack, Tencent, and Aliyun workspaces without requiring Aliyun OSS in local mode', async () => {
    process.env.TEACHING_ATTACHMENT_STORAGE = 'local';
    const db = { cloudAccountContext: { findMany: jest.fn(), findFirst: jest.fn() } };
    const config = { getAccountContextById: jest.fn() };
    const store = new WorkspaceAttachmentStorage(db as never, config as never);

    for (const workspaceId of ['openstack-ws', 'tencent-ws', 'aliyun-no-oss-ws']) {
      const storage = await store.forUpload(workspaceId);
      expect(storage).toEqual({ mode: 'local', environment: 'production', root: DEFAULT_LOCAL_ATTACHMENT_ROOT });
      const attachment = { ...attachmentObject(storage, workspaceId, 'teacher', 'lab.txt', Buffer.from('data')), cloudWorkspaceId: workspaceId };
      const wp = { ...attachmentObject(storage, workspaceId, 'teacher', 'wp.md', Buffer.from('# WP'), 'teacher-wp'), cloudWorkspaceId: workspaceId };
      await expect(store.forFile(attachment)).resolves.toEqual(storage);
      await expect(store.forFile(wp)).resolves.toEqual(storage);
      await expect(store.forFile({ ...attachment, cloudWorkspaceId: 'foreign-ws' })).rejects.toThrow('教学附件不属于当前教学空间');
    }
    await expect(store.forFile({ cloudWorkspaceId: 'openstack-ws', objectKey: '../etc/passwd', size: 1, sha256: 'a'.repeat(64) })).rejects.toThrow();
    expect(db.cloudAccountContext.findMany).not.toHaveBeenCalled();
    expect(db.cloudAccountContext.findFirst).not.toHaveBeenCalled();
  });

  it('preserves static oss mode without cloudAccountContext queries and still isolates workspaces', async () => {
    Object.assign(process.env, {
      TEACHING_ATTACHMENT_STORAGE: 'oss',
      TEACHING_ATTACHMENT_ENVIRONMENT: 'production',
      TEACHING_ATTACHMENT_OSS_BUCKET: bucket,
      TEACHING_ATTACHMENT_OSS_REGION: 'cn-beijing',
      TEACHING_ATTACHMENT_OSS_ACCESS_KEY_ID: 'FixtureKey',
      TEACHING_ATTACHMENT_OSS_ACCESS_KEY_SECRET: 'FixtureSecret',
    });
    const db = { cloudAccountContext: { findMany: jest.fn(), findFirst: jest.fn() } };
    const config = { getAccountContextById: jest.fn() };
    const store = new WorkspaceAttachmentStorage(db as never, config as never);

    const storage = await store.forUpload('ws-oss');
    expect(storage).toMatchObject({ bucket, region: 'cn-beijing' });
    const file = { ...attachmentObject(storage, 'ws-oss', 'teacher', 'guide.txt', Buffer.from('ok')), cloudWorkspaceId: 'ws-oss' };
    await expect(store.forFile(file)).resolves.toMatchObject({ bucket, region: 'cn-beijing' });
    await expect(store.forFile({ ...file, cloudWorkspaceId: 'ws-other' })).rejects.toThrow('教学附件不属于当前教学空间');
    expect(db.cloudAccountContext.findMany).not.toHaveBeenCalled();
  });
});
