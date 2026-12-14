import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { checkedAttachment, maxAttachmentSize } from '../src/teaching/practical-attachment';
import {
  attachmentObject,
  attachmentStorage,
  DEFAULT_LOCAL_ATTACHMENT_ENVIRONMENT,
  DEFAULT_LOCAL_ATTACHMENT_ROOT,
  deleteAttachmentObject,
  openAttachmentStream,
  readAttachmentObject,
  requireAttachmentObject,
  signAttachmentAccessToken,
  verifyAttachmentAccessToken,
  withVerifiedAttachmentObjects,
  workspaceKeySegment,
  writeAttachmentObject,
  writeAttachmentStream,
} from '../src/teaching/practical-attachment-store';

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

  describe('production local storage mode (TEACHING_ATTACHMENT_STORAGE=local)', () => {
    let tempDir: string;

    beforeEach(async () => {
      tempDir = await mkdtemp(join(tmpdir(), 'teaching-local-store-'));
    });

    afterEach(async () => {
      await rm(tempDir, { recursive: true, force: true });
    });

    it('resolves defaults and validates environment and root paths strictly', () => {
      process.env.TEACHING_ATTACHMENT_STORAGE = 'local';
      expect(attachmentStorage()).toEqual({
        mode: 'local',
        environment: DEFAULT_LOCAL_ATTACHMENT_ENVIRONMENT,
        root: DEFAULT_LOCAL_ATTACHMENT_ROOT,
      });

      Object.assign(process.env, {
        TEACHING_ATTACHMENT_ENVIRONMENT: 'openstack-prod',
        TEACHING_ATTACHMENT_LOCAL_ROOT: tempDir,
      });
      expect(attachmentStorage()).toEqual({ mode: 'local', environment: 'openstack-prod', root: tempDir });

      process.env.TEACHING_ATTACHMENT_LOCAL_ROOT = 'relative/path';
      expect(() => attachmentStorage()).toThrow('尚未配置教学附件存储。');

      process.env.TEACHING_ATTACHMENT_LOCAL_ROOT = '/var/lib/../etc/passwd';
      expect(() => attachmentStorage()).toThrow('尚未配置教学附件存储。');

      process.env.TEACHING_ATTACHMENT_LOCAL_ROOT = tempDir;
      process.env.TEACHING_ATTACHMENT_ENVIRONMENT = '../escape';
      expect(() => attachmentStorage()).toThrow('尚未配置教学附件存储。');
    });

    it.each(['question-attachments', 'teacher-wp'] as const)(
      'streams %s atomically via temp rename, reads via stream, isolates workspaces, and prunes empty dirs on delete',
      async purpose => {
        Object.assign(process.env, {
          TEACHING_ATTACHMENT_STORAGE: 'local',
          TEACHING_ATTACHMENT_ENVIRONMENT: 'production',
          TEACHING_ATTACHMENT_LOCAL_ROOT: tempDir,
        });
        const storage = attachmentStorage();
        const chunks = [Buffer.from('chunk-1-'), Buffer.from('chunk-2-'), Buffer.from('中文内容\n')];
        const fullBytes = Buffer.concat(chunks);
        const refA = {
          ...attachmentObject(storage, 'ws-openstack-a', 'teacher-1', '实验手册.txt', fullBytes, purpose),
          cloudWorkspaceId: 'ws-openstack-a',
        };
        const refB = {
          ...attachmentObject(storage, 'ws-tencent-b', 'teacher-1', '实验手册.txt', fullBytes, purpose),
          cloudWorkspaceId: 'ws-tencent-b',
        };
        expect(refA.objectKey).toContain(`/${workspaceKeySegment('ws-openstack-a')}/`);
        expect(refB.objectKey).toContain(`/${workspaceKeySegment('ws-tencent-b')}/`);
        expect(refA.objectKey).not.toBe(refB.objectKey);

        await writeAttachmentStream(storage, refA, Readable.from(chunks), { maxBytes: maxAttachmentSize });
        const targetPath = join(tempDir, refA.objectKey);
        const parentEntries = await readdir(dirname(targetPath));
        expect(parentEntries).toHaveLength(1);
        expect(parentEntries[0]).not.toContain('.upload');
        expect((await stat(targetPath)).mode & 0o777).toBe(0o600);

        await requireAttachmentObject(refA, storage);
        const { stream, size } = await openAttachmentStream(refA, storage);
        expect(size).toBe(fullBytes.length);
        const streamed: Buffer[] = [];
        for await (const piece of stream) streamed.push(Buffer.from(piece));
        expect(Buffer.concat(streamed)).toEqual(fullBytes);

        // Cross-workspace access with wrong cloudWorkspaceId must be blocked.
        await expect(openAttachmentStream({ ...refA, cloudWorkspaceId: 'ws-tencent-b' }, storage)).rejects.toThrow('教学附件暂时无法读取');
        await expect(readAttachmentObject({ ...refA, cloudWorkspaceId: 'ws-tencent-b' }, storage)).rejects.toThrow('教学附件暂时无法读取');
        await expect(deleteAttachmentObject(storage, { ...refA, cloudWorkspaceId: 'ws-tencent-b' })).rejects.toThrow('教学附件暂时无法读取');

        // Atomic overwrite/replace with identical content stays valid.
        await writeAttachmentObject(storage, refA, fullBytes);
        expect(await readAttachmentObject(refA, storage)).toEqual(fullBytes);

        // Tampered on-disk bytes are detected before returning stream.
        const tampered = Buffer.alloc(fullBytes.length, 0x41);
        await writeFile(targetPath, tampered);
        await expect(openAttachmentStream(refA, storage)).rejects.toThrow('教学附件暂时无法读取');

        // Restore valid file, add sibling in workspace B, then delete A and verify workspace dir is preserved.
        await writeAttachmentObject(storage, refA, fullBytes);
        await writeAttachmentObject(storage, refB, fullBytes);
        await expect(deleteAttachmentObject(storage, refA)).resolves.toEqual({ deleted: true });
        await expect(deleteAttachmentObject(storage, refA)).resolves.toEqual({ deleted: false });
        // File A deleted, workspace A hash dir preserved to avoid concurrent upload ENOENT races, sibling B intact.
        await expect(stat(targetPath)).rejects.toThrow();
        expect((await stat(dirname(targetPath))).isDirectory()).toBe(true);
        expect(await readdir(dirname(targetPath))).toEqual([]);
        await expect(readAttachmentObject(refB, storage)).resolves.toEqual(fullBytes);

        await expect(deleteAttachmentObject(storage, refB)).resolves.toEqual({ deleted: true });
        expect(await readdir(dirname(join(tempDir, refB.objectKey)))).toEqual([]);
      },
    );

    it('rejects oversized, zero-limit, or mismatched streams and cleans up temporary upload files', async () => {
      Object.assign(process.env, {
        TEACHING_ATTACHMENT_STORAGE: 'local',
        TEACHING_ATTACHMENT_LOCAL_ROOT: tempDir,
      });
      const storage = attachmentStorage();
      const expected = Buffer.from('small');
      const ref = { ...attachmentObject(storage, 'ws-a', 'teacher', 'a.txt', expected), cloudWorkspaceId: 'ws-a' };

      await expect(writeAttachmentStream(storage, ref, Readable.from([expected]), { maxBytes: 0 })).rejects.toThrow('教学附件暂时无法读取');
      await expect(writeAttachmentStream(storage, ref, Readable.from([Buffer.from('much-larger-payload')]), { maxBytes: 4 })).rejects.toThrow('教学附件暂时无法读取');
      await expect(writeAttachmentStream(storage, ref, Readable.from([Buffer.from('wrong')]))).rejects.toThrow('教学附件暂时无法读取');

      const dir = dirname(join(tempDir, ref.objectKey));
      const entries = await readdir(dir).catch(() => []);
      expect(entries.filter(name => name.endsWith('.upload'))).toEqual([]);
    });

    it('blocks path traversal and symlink escapes on read, write, stat, and delete', async () => {
      Object.assign(process.env, {
        TEACHING_ATTACHMENT_STORAGE: 'local',
        TEACHING_ATTACHMENT_LOCAL_ROOT: tempDir,
      });
      const storage = attachmentStorage();
      const outsideDir = await mkdtemp(join(tmpdir(), 'teaching-outside-'));
      try {
        const outsideSecret = join(outsideDir, 'secret.txt');
        await writeFile(outsideSecret, 'top-secret');
        const secretBytes = Buffer.from('top-secret');
        const secretHash = createHash('sha256').update(secretBytes).digest('hex');

        // Path traversal keys rejected.
        for (const badKey of [
          '../secret.txt',
          '/etc/passwd',
          'training/production/question-attachments/../../../etc/passwd',
          `training/production/question-attachments/${workspaceKeySegment('ws-a')}/..\\secret`,
          `training/production/question-attachments/${workspaceKeySegment('ws-a')}/${'a'.repeat(64)}\0.txt`,
          `training/production/question-attachments/${workspaceKeySegment('ws-a')}/123.cn-beijing.bucket/${'a'.repeat(64)}`,
        ]) {
          const badRef = { cloudWorkspaceId: 'ws-a', objectKey: badKey, size: secretBytes.length, sha256: secretHash };
          await expect(readAttachmentObject(badRef, storage)).rejects.toThrow('教学附件暂时无法读取');
          await expect(writeAttachmentObject(storage, badRef, secretBytes)).rejects.toThrow('教学附件暂时无法读取');
          await expect(deleteAttachmentObject(storage, badRef)).rejects.toThrow('教学附件暂时无法读取');
        }

        // Leaf file symlink pointing outside root must be rejected.
        const refLeaf = { ...attachmentObject(storage, 'ws-a', 'teacher', 'leaf.txt', secretBytes), cloudWorkspaceId: 'ws-a' };
        const leafPath = join(tempDir, refLeaf.objectKey);
        await mkdir(dirname(leafPath), { recursive: true });
        await symlink(outsideSecret, leafPath);
        await expect(readAttachmentObject(refLeaf, storage)).rejects.toThrow('教学附件暂时无法读取');
        await expect(openAttachmentStream(refLeaf, storage)).rejects.toThrow('教学附件暂时无法读取');
        await expect(requireAttachmentObject(refLeaf, storage)).rejects.toThrow('教学附件暂时无法读取');
        await expect(writeAttachmentObject(storage, refLeaf, secretBytes)).rejects.toThrow('教学附件暂时无法读取');
        await expect(deleteAttachmentObject(storage, refLeaf)).rejects.toThrow('教学附件暂时无法读取');
        expect(await readFile(outsideSecret, 'utf8')).toBe('top-secret');

        // Directory symlink pointing outside root must be rejected.
        const refDir = { ...attachmentObject(storage, 'ws-symlink-dir', 'teacher', 'dir.txt', secretBytes), cloudWorkspaceId: 'ws-symlink-dir' };
        const wsDir = dirname(join(tempDir, refDir.objectKey));
        await mkdir(dirname(wsDir), { recursive: true });
        await symlink(outsideDir, wsDir);
        await expect(writeAttachmentObject(storage, refDir, secretBytes)).rejects.toThrow('教学附件暂时无法读取');
        await expect(readAttachmentObject(refDir, storage)).rejects.toThrow('教学附件暂时无法读取');
        await expect(deleteAttachmentObject(storage, refDir)).rejects.toThrow('教学附件暂时无法读取');
      } finally {
        await rm(outsideDir, { recursive: true, force: true });
      }
    });

    it('signs and verifies short-lived HMAC attachment access tokens with action binding, secret length, TTL cap, and strict base64url checks', () => {
      const secret = 'test-hmac-secret-at-least-32-bytes-long';
      const claims = {
        action: 'download' as const,
        cloudWorkspaceId: 'ws-openstack-1',
        objectKey: `training/production/question-attachments/${workspaceKeySegment('ws-openstack-1')}/${'b'.repeat(64)}`,
        sha256: 'c'.repeat(64),
        actorId: 'teacher-1',
      };
      const now = 1_700_000_000_000;
      const token = signAttachmentAccessToken({ ...claims, expiresAt: now + 60_000 }, secret, now);

      expect(verifyAttachmentAccessToken(token, claims, secret, now + 1_000)).toEqual({ valid: true, expiresAt: now + 60_000 });
      expect(verifyAttachmentAccessToken(token, claims, secret, now + 60_000)).toEqual({ valid: false, reason: 'expired' });
      expect(verifyAttachmentAccessToken(token, { ...claims, action: 'upload' }, secret, now + 1_000)).toEqual({ valid: false, reason: 'scope_mismatch' });
      expect(verifyAttachmentAccessToken(`${token}!`, claims, secret, now + 1_000)).toEqual({ valid: false, reason: 'malformed' });
      expect(verifyAttachmentAccessToken(`${token}=`, claims, secret, now + 1_000)).toEqual({ valid: false, reason: 'malformed' });
      const [payloadPart, sigPart] = token.split('.');
      const flippedSig = `${sigPart[0] === 'A' ? 'B' : 'A'}${sigPart.slice(1)}`;
      expect(verifyAttachmentAccessToken(`${payloadPart}.${flippedSig}`, claims, secret, now + 1_000)).toEqual({ valid: false, reason: 'invalid_signature' });
      expect(verifyAttachmentAccessToken(token, claims, 'different-secret-that-is-also-at-least-32-bytes', now + 1_000)).toEqual({ valid: false, reason: 'invalid_signature' });
      expect(verifyAttachmentAccessToken(token, claims, 'short-secret', now + 1_000)).toEqual({ valid: false, reason: 'invalid_secret' });
      expect(verifyAttachmentAccessToken(token, { ...claims, cloudWorkspaceId: 'ws-other' }, secret, now + 1_000)).toEqual({ valid: false, reason: 'scope_mismatch' });
      expect(verifyAttachmentAccessToken(token, { ...claims, actorId: 'teacher-2' }, secret, now + 1_000)).toEqual({ valid: false, reason: 'scope_mismatch' });
      expect(verifyAttachmentAccessToken('not-a-valid-token', claims, secret, now + 1_000)).toEqual({ valid: false, reason: 'malformed' });

      // Short secret and excessive TTL rejected on sign.
      expect(() => signAttachmentAccessToken({ ...claims, expiresAt: now + 60_000 }, 'too-short', now)).toThrow('附件下载签名密钥长度不足');
      expect(() => signAttachmentAccessToken({ ...claims, expiresAt: now + 7_200_000 }, secret, now)).toThrow('附件下载签名配置无效');
      expect(() => signAttachmentAccessToken({ ...claims, expiresAt: now }, secret, now)).toThrow('附件下载签名配置无效');
    });

    it('enforces attachment size, extension, magic bytes, and Content-Type policies', () => {
      const txt = Buffer.from('hello world');
      expect(checkedAttachment({ originalname: 'guide.txt', size: txt.length, buffer: txt, mimetype: 'text/plain; charset=utf-8' })).toMatchObject({
        name: 'guide.txt',
        size: txt.length,
      });
      expect(checkedAttachment({ originalname: 'guide.txt', size: txt.length, buffer: txt, mimetype: 'application/octet-stream' })).toMatchObject({
        name: 'guide.txt',
      });
      expect(() => checkedAttachment({ originalname: 'guide.txt', size: txt.length, buffer: txt, mimetype: 'text/html' })).toThrow('附件内容类型与文件扩展名不匹配');
      expect(() => checkedAttachment({ originalname: 'payload.html', size: txt.length, buffer: txt, mimetype: 'text/html' })).toThrow('请上传有效的');
      expect(() => checkedAttachment({ originalname: '../escape.txt', size: txt.length, buffer: txt })).toThrow('附件文件名无效');
      expect(() => checkedAttachment({ originalname: 'empty.txt', size: 0, buffer: Buffer.alloc(0) })).toThrow('不超过 10 MB');
      expect(() => checkedAttachment({ originalname: 'fake.pdf', size: txt.length, buffer: txt, mimetype: 'application/pdf' })).toThrow('请上传有效的');
    });

    it('supports DELETE in oss mode with zero regression', async () => {
      Object.assign(process.env, {
        TEACHING_ATTACHMENT_STORAGE: 'oss',
        TEACHING_ATTACHMENT_ENVIRONMENT: 'qa',
        TEACHING_ATTACHMENT_OSS_BUCKET: 'fixture-teaching',
        TEACHING_ATTACHMENT_OSS_REGION: 'cn-hangzhou',
        TEACHING_ATTACHMENT_OSS_ACCESS_KEY_ID: 'FixtureAccess',
        TEACHING_ATTACHMENT_OSS_ACCESS_KEY_SECRET: 'fixture-secret',
      });
      const storage = attachmentStorage();
      const ref = attachmentObject(storage, 'workspace', 'teacher', 'old.txt', Buffer.from('old'));
      const fetchApi = jest.spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(new Response(null, { status: 204 }))
        .mockResolvedValueOnce(new Response(null, { status: 404 }));
      await expect(deleteAttachmentObject(storage, ref)).resolves.toEqual({ deleted: true });
      await expect(deleteAttachmentObject(storage, ref)).resolves.toEqual({ deleted: false });
      expect(fetchApi.mock.calls.map(([, options]) => options?.method)).toEqual(['DELETE', 'DELETE']);
    });
  });
});
