import { attachmentObject, attachmentStorage, readAttachmentObject, requireAttachmentObject, withVerifiedAttachmentObjects, writeAttachmentObject } from '../src/teaching/practical-attachment-store';

describe('teaching attachment object storage', () => {
  const previous = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.startsWith('TEACHING_ATTACHMENT_')));

  beforeEach(() => {
    for (const key of Object.keys(process.env).filter(key => key.startsWith('TEACHING_ATTACHMENT_'))) delete process.env[key];
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
    for (const key of Object.keys(process.env).filter(key => key.startsWith('TEACHING_ATTACHMENT_'))) delete process.env[key];
    Object.assign(process.env, previous);
  });

  it('requires deliberate storage configuration and limits disk storage to the preview namespace', () => {
    expect(() => attachmentStorage()).toThrow('尚未配置教学附件存储。');
    Object.assign(process.env, { TEACHING_ATTACHMENT_STORAGE: 'local-preview', TEACHING_ATTACHMENT_ENVIRONMENT: 'production',
      TEACHING_ATTACHMENT_LOCAL_ROOT: '/var/lib/teaching' });
    expect(() => attachmentStorage()).toThrow('尚未配置教学附件存储。');
  });

  it('releases the transaction for storage I/O and rejects a changed attachment on commit', async () => {
    Object.assign(process.env, { TEACHING_ATTACHMENT_STORAGE: 'oss', TEACHING_ATTACHMENT_ENVIRONMENT: 'qa',
      TEACHING_ATTACHMENT_OSS_BUCKET: 'fixture-teaching', TEACHING_ATTACHMENT_OSS_REGION: 'cn-hangzhou',
      TEACHING_ATTACHMENT_OSS_ACCESS_KEY_ID: 'FixtureAccess', TEACHING_ATTACHMENT_OSS_ACCESS_KEY_SECRET: 'fixture-secret' });
    const file = attachmentObject(attachmentStorage(), 'workspace', 'teacher', 'one.txt', Buffer.from('one'));
    let inTransaction = false;
    let attempts = 0;
    const head = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      expect(inTransaction).toBe(false);
      return new Response(null, { headers: { 'content-length': String(file.size), 'x-oss-meta-sha256': file.sha256 } });
    });
    await expect(withVerifiedAttachmentObjects(async check => {
      inTransaction = true;
      try { check([++attempts === 1 ? file : { ...file, size: file.size + 1 }]); }
      finally { inTransaction = false; }
    })).rejects.toThrow('附件已变化');
    expect(head).toHaveBeenCalledTimes(1);
    expect(attempts).toBe(2);
  });

  it('returns a concurrent publication receipt even if its earlier storage check failed', async () => {
    const file = { objectKey: 'already-published', size: 1, sha256: 'previous' };
    let committed = false;
    const receipt = await withVerifiedAttachmentObjects(async check => {
      if (!committed) {
        committed = true;
        check([file]);
      }
      return 'published';
    });
    expect(receipt).toBe('published');
  });

  it.each(['question-attachments', 'teacher-wp'] as const)('writes %s privately and checks the frozen checksum', async purpose => {
    jest.useFakeTimers().setSystemTime(new Date('2026-11-19T12:00:00Z'));
    Object.assign(process.env, { TEACHING_ATTACHMENT_STORAGE: 'oss', TEACHING_ATTACHMENT_ENVIRONMENT: 'qa',
      TEACHING_ATTACHMENT_OSS_BUCKET: 'fixture-teaching', TEACHING_ATTACHMENT_OSS_REGION: 'cn-hangzhou',
      TEACHING_ATTACHMENT_OSS_ACCESS_KEY_ID: 'FixtureAccess', TEACHING_ATTACHMENT_OSS_ACCESS_KEY_SECRET: 'fixture-secret' });
    const storage = attachmentStorage();
    const bytes = Buffer.from('fixture');
    const reference = attachmentObject(storage, 'workspace', 'teacher', '题目资料.txt', bytes, purpose);
    const fetchApi = jest.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(null, { status: 200 }))
      .mockResolvedValueOnce(new Response(bytes, { headers: { 'content-length': String(bytes.length) } }))
      .mockResolvedValueOnce(new Response(null, { headers: { 'content-length': String(bytes.length), 'x-oss-meta-sha256': reference.sha256 } }))
      .mockResolvedValueOnce(new Response('changed', { headers: { 'content-length': String(bytes.length) } }));
    await writeAttachmentObject(storage, reference, bytes);
    await requireAttachmentObject(reference, storage);
    await expect(readAttachmentObject(reference, storage)).rejects.toThrow('教学附件暂时无法读取');
    expect(fetchApi.mock.calls.map(([, options]) => options?.method)).toEqual(['PUT', 'GET', 'HEAD', 'GET']);
    const [url, options] = fetchApi.mock.calls[0];
    expect(String(url)).toMatch(new RegExp(`^https://fixture-teaching\\.oss-cn-hangzhou\\.aliyuncs\\.com/training/qa/${purpose}/`));
    expect(String(url)).not.toContain('fixture-secret');
    expect(options?.headers).toMatchObject({
      Authorization: expect.stringMatching(/^OSS4-HMAC-SHA256 Credential=FixtureAccess\/20261119\/cn-hangzhou\/oss\/aliyun_v4_request,Signature=[a-f0-9]{64}$/),
      'x-oss-object-acl': 'private',
      'x-oss-forbid-overwrite': 'true',
      'x-oss-meta-sha256': reference.sha256,
    });
  });
});
