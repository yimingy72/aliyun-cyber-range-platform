import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, mkdir, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { crc32, deflateRawSync } from 'node:zlib';
import {
  BadRequestException,
  CanActivate,
  ExecutionContext,
  INestApplication,
  UnauthorizedException,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { Prisma } from '@aliyun-cyber-range/database/generated/client';

import { AdminAuthGuard } from '../src/admin/admin-auth.guard';
import { SystemConfigService } from '../src/admin/system-config.service';
import {
  checkPaper,
  judgeSubmittedAnswers,
  publicQuestions,
  questionView,
  scoreAttempt,
  subquestionAnswerId,
  theoryScoringVersion,
  type FrozenQuestion,
} from '../src/assessment/theory-assessment-paper';
import { TheoryAssessmentService } from '../src/assessment/theory-assessment.service';
import { PlatformAccessService } from '../src/authorization/platform-access.service';
import { PrismaService } from '../src/database/prisma.service';
import { parseLearnerImport } from '../src/teaching/learner-import-parser';
import {
  importPasswordIssue,
  readImportPasswordPolicy,
} from '../src/teaching/learner-import-password-policy';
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
import { TeachingClassService } from '../src/teaching/teaching-class.service';
import { TeachingTheoryContentController } from '../src/teaching/teaching-theory-content.controller';
import { TeachingTheoryContentService } from '../src/teaching/teaching-theory-content.service';
import { newPaperVersion, newQuestionVersion } from '../src/teaching/theory-content-input';
import { WorkspaceAttachmentStorage } from '../src/teaching/workspace-attachment-storage';
import { createGate } from './support/aliyun-harness';

const OSS_ENV = {
  TEACHING_ATTACHMENT_STORAGE: 'oss',
  TEACHING_ATTACHMENT_ENVIRONMENT: 'qa',
  TEACHING_ATTACHMENT_OSS_BUCKET: 'fixture-teaching',
  TEACHING_ATTACHMENT_OSS_REGION: 'cn-hangzhou',
  TEACHING_ATTACHMENT_OSS_ACCESS_KEY_ID: 'FixtureAccess',
  TEACHING_ATTACHMENT_OSS_ACCESS_KEY_SECRET: 'fixture-secret',
};

function zipFiles(files: Record<string, string>) {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const fn = Buffer.from(name);
    const data = Buffer.from(text);
    const comp = deflateRawSync(data);
    const loc = Buffer.alloc(30);
    loc.writeUInt32LE(0x04034b50, 0);
    loc.writeUInt16LE(20, 4);
    loc.writeUInt16LE(8, 8);
    loc.writeUInt32LE(crc32(data), 14);
    loc.writeUInt32LE(comp.length, 18);
    loc.writeUInt32LE(data.length, 22);
    loc.writeUInt16LE(fn.length, 26);
    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0);
    cen.writeUInt16LE(20, 6);
    cen.writeUInt16LE(8, 10);
    cen.writeUInt32LE(crc32(data), 16);
    cen.writeUInt32LE(comp.length, 20);
    cen.writeUInt32LE(data.length, 24);
    cen.writeUInt16LE(fn.length, 28);
    cen.writeUInt32LE(offset, 42);
    localParts.push(loc, fn, comp);
    centralParts.push(cen, fn);
    offset += loc.length + fn.length + comp.length;
  }
  const dir = Buffer.concat(centralParts);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(dir.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, dir, end]);
}

const XL_NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const xlCell = (coord: string, text: string) =>
  `<c r="${coord}" t="inlineStr"><is><t xml:space="preserve">${text}</t></is></c>`;
const xlWorkbook = (data = '', extra: Record<string, string> = {}) =>
  zipFiles({
    '[Content_Types].xml':
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Override PartName="/xl/workbook.xml" ' +
      'ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
      '</Types>',
    'xl/workbook.xml':
      `<workbook xmlns="${XL_NS}" xmlns:alias="http://schemas.openxmlformats.org/officeDocument/2006/relationships">` +
      '<sheets>' +
      '<sheet name="填写说明" sheetId="1" alias:id="info"/>' +
      '<sheet name="学员导入" sheetId="2" alias:id="data"/>' +
      '</sheets></workbook>',
    'xl/_rels/workbook.xml.rels':
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="info" ' +
      'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" ' +
      'Target="worksheets/sheet1.xml"/>' +
      '<Relationship Id="data" ' +
      'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" ' +
      'Target="worksheets/sheet2.xml"/>' +
      '</Relationships>',
    'xl/worksheets/sheet1.xml': `<worksheet xmlns="${XL_NS}"><sheetData><row r="1">${xlCell('A1', '只读说明')}</row></sheetData></worksheet>`,
    'xl/worksheets/sheet2.xml': `<worksheet xmlns="${XL_NS}"><sheetData><row r="1">${xlCell('A1', '用户名')}${xlCell('B1', '初始密码')}</row>${data}</sheetData></worksheet>`,
    ...extra,
  });
const uploadFile = (content: string | Buffer, filename = 'students.csv') => ({
  filename,
  contentBase64: Buffer.from(content).toString('base64'),
});
const xlsxFile = (data = '', extra: Record<string, string> = {}) =>
  uploadFile(xlWorkbook(data, extra), 'students.xlsx');
const errCode = (code: string) => expect.objectContaining({ response: expect.objectContaining({ code }) });

const HTTP_USERS = {
  'teacher-a-token': {
    id: 'teacher-a',
    role: 'user',
    displayName: 'Teacher A',
    loginUsername: 'teacher-a',
    ws: 'ws-openstack-a',
  },
  'teacher-b-token': {
    id: 'teacher-b',
    role: 'user',
    displayName: 'Teacher B',
    loginUsername: 'teacher-b',
    ws: 'ws-openstack-b',
  },
  'teacher-a2-token': {
    id: 'teacher-a2',
    role: 'user',
    displayName: 'Teacher A2',
    loginUsername: 'teacher-a2',
    ws: 'ws-openstack-a',
  },
  'readonly-token': {
    id: 'learner-a',
    role: 'user',
    displayName: 'Learner A',
    loginUsername: 'learner-a',
    ws: 'ws-openstack-a',
  },
} as const;

class FakeBearerGuard implements CanActivate {
  canActivate(ctx: ExecutionContext): boolean {
    const req = ctx.switchToHttp().getRequest();
    const h = req.headers.authorization;
    const user =
      typeof h === 'string' && h.startsWith('Bearer ')
        ? HTTP_USERS[h.slice(7) as keyof typeof HTTP_USERS]
        : undefined;
    if (!user) throw new UnauthorizedException('Invalid bearer token');
    req.adminUser = user;
    req.authContext = { source: 'oidc' };
    return true;
  }
}

describe('Teaching attachments (OSS + local + HTTP), R1.1 import parser, assessment invariants & reconcile safety', () => {
  const prevAttEnv = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => k.startsWith('TEACHING_ATTACHMENT_')),
  );
  const clearAttEnv = () => {
    for (const k of Object.keys(process.env)) if (k.startsWith('TEACHING_ATTACHMENT_')) delete process.env[k];
  };
  beforeEach(clearAttEnv);
  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
    clearAttEnv();
    Object.assign(process.env, prevAttEnv);
  });

  // ── 1. Attachment Object Storage (OSS + Local + Symlinks + HMAC + Content-Type) ──
  it('enforces OSS v4 signing, local 0600 streaming, traversal/symlink protection, HMAC tokens & attachment policies', async () => {
    expect(() => attachmentStorage()).toThrow('尚未配置教学附件存储。');
    Object.assign(process.env, {
      TEACHING_ATTACHMENT_STORAGE: 'local-preview',
      TEACHING_ATTACHMENT_ENVIRONMENT: 'production',
      TEACHING_ATTACHMENT_LOCAL_ROOT: '/var/lib/teaching',
    });
    expect(() => attachmentStorage()).toThrow('尚未配置教学附件存储。');

    Object.assign(process.env, OSS_ENV);
    const oss = attachmentStorage();
    const file = attachmentObject(oss, 'workspace', 'teacher', 'one.txt', Buffer.from('one'));
    let inTx = false;
    let attempts = 0;
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      expect(inTx).toBe(false);
      return new Response(null, {
        headers: { 'content-length': String(file.size), 'x-oss-meta-sha256': file.sha256 },
      });
    });
    await expect(
      withVerifiedAttachmentObjects(async (check) => {
        inTx = true;
        try {
          check([++attempts === 1 ? file : { ...file, size: file.size + 1 }]);
        } finally {
          inTx = false;
        }
      }),
    ).rejects.toThrow('附件已变化');
    expect([fetchSpy.mock.calls.length, attempts]).toEqual([1, 2]);
    fetchSpy
      .mockReset()
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response(null, { status: 404 }));
    expect([await deleteAttachmentObject(oss, file), await deleteAttachmentObject(oss, file)]).toEqual([
      { deleted: true },
      { deleted: false },
    ]);

    // OSS PUT/GET/HEAD v4 signature for both purposes
    jest.useFakeTimers().setSystemTime(new Date('2026-11-19T12:00:00Z'));
    for (const purpose of ['question-attachments', 'teacher-wp'] as const) {
      const bytes = Buffer.from('fixture');
      const ref = attachmentObject(oss, 'workspace', 'teacher', '题目资料.txt', bytes, purpose);
      fetchSpy
        .mockReset()
        .mockResolvedValueOnce(new Response(null, { status: 200 }))
        .mockResolvedValueOnce(new Response(bytes, { headers: { 'content-length': String(bytes.length) } }))
        .mockResolvedValueOnce(
          new Response(null, {
            headers: { 'content-length': String(bytes.length), 'x-oss-meta-sha256': ref.sha256 },
          }),
        )
        .mockResolvedValueOnce(
          new Response('changed', { headers: { 'content-length': String(bytes.length) } }),
        );
      await writeAttachmentObject(oss, ref, bytes);
      await requireAttachmentObject(ref, oss);
      await expect(readAttachmentObject(ref, oss)).rejects.toThrow('教学附件暂时无法读取');
      expect(String(fetchSpy.mock.calls[0][0])).toMatch(
        new RegExp(`^https://fixture-teaching\\.oss-cn-hangzhou\\.aliyuncs\\.com/training/qa/${purpose}/`),
      );
      expect(fetchSpy.mock.calls[0][1]?.headers).toMatchObject({
        Authorization: expect.stringMatching(
          /^OSS4-HMAC-SHA256 Credential=FixtureAccess\/20261119\/cn-hangzhou\/oss\/aliyun_v4_request,Signature=[a-f0-9]{64}$/,
        ),
        'x-oss-object-acl': 'private',
      });
    }
    jest.useRealTimers();

    // Production local storage: defaults, streaming 0600, workspace isolation, tampering, symlink escape, HMAC & magic bytes
    const tempDir = await mkdtemp(join(tmpdir(), 'teaching-local-store-'));
    const outsideDir = await mkdtemp(join(tmpdir(), 'teaching-outside-'));
    try {
      clearAttEnv();
      process.env.TEACHING_ATTACHMENT_STORAGE = 'local';
      expect(attachmentStorage()).toEqual({
        mode: 'local',
        environment: DEFAULT_LOCAL_ATTACHMENT_ENVIRONMENT,
        root: DEFAULT_LOCAL_ATTACHMENT_ROOT,
      });
      for (const bad of [
        { TEACHING_ATTACHMENT_LOCAL_ROOT: 'relative/path' },
        { TEACHING_ATTACHMENT_LOCAL_ROOT: '/var/lib/../etc/passwd' },
        { TEACHING_ATTACHMENT_LOCAL_ROOT: tempDir, TEACHING_ATTACHMENT_ENVIRONMENT: '../escape' },
      ]) {
        Object.assign(process.env, bad);
        expect(() => attachmentStorage()).toThrow('尚未配置教学附件存储。');
      }
      Object.assign(process.env, {
        TEACHING_ATTACHMENT_STORAGE: 'local',
        TEACHING_ATTACHMENT_ENVIRONMENT: 'production',
        TEACHING_ATTACHMENT_LOCAL_ROOT: tempDir,
      });
      const loc = attachmentStorage();
      for (const purpose of ['question-attachments', 'teacher-wp'] as const) {
        const chunks = [Buffer.from('chunk-1-'), Buffer.from('中文内容\n')];
        const full = Buffer.concat(chunks);
        const refA = {
          ...attachmentObject(loc, 'ws-a', 't1', '实验手册.txt', full, purpose),
          cloudWorkspaceId: 'ws-a',
        };
        const refB = {
          ...attachmentObject(loc, 'ws-b', 't1', '实验手册.txt', full, purpose),
          cloudWorkspaceId: 'ws-b',
        };
        await writeAttachmentStream(loc, refA, Readable.from(chunks), { maxBytes: maxAttachmentSize });
        const tp = join(tempDir, refA.objectKey);
        expect((await stat(tp)).mode & 0o777).toBe(0o600);
        const { stream, size } = await openAttachmentStream(refA, loc);
        const buf: Buffer[] = [];
        for await (const c of stream) buf.push(Buffer.from(c));
        expect([size, Buffer.concat(buf).equals(full)]).toEqual([full.length, true]);
        await expect(readAttachmentObject({ ...refA, cloudWorkspaceId: 'ws-b' }, loc)).rejects.toThrow(
          '教学附件暂时无法读取',
        );
        await writeFile(tp, Buffer.alloc(full.length, 0x41));
        await expect(openAttachmentStream(refA, loc)).rejects.toThrow('教学附件暂时无法读取');
        await writeAttachmentObject(loc, refA, full);
        await writeAttachmentObject(loc, refB, full);
        expect([await deleteAttachmentObject(loc, refA), await deleteAttachmentObject(loc, refA)]).toEqual([
          { deleted: true },
          { deleted: false },
        ]);
        expect(await readAttachmentObject(refB, loc)).toEqual(full);
        await deleteAttachmentObject(loc, refB);
      }

      // Bad streams, path traversal & leaf/dir symlink escape
      const small = Buffer.from('small');
      const sRef = { ...attachmentObject(loc, 'ws-a', 't', 'a.txt', small), cloudWorkspaceId: 'ws-a' };
      await expect(
        writeAttachmentStream(loc, sRef, Readable.from([Buffer.from('much-larger')]), { maxBytes: 4 }),
      ).rejects.toThrow('教学附件暂时无法读取');
      await expect(writeAttachmentStream(loc, sRef, Readable.from([Buffer.from('wrong')]))).rejects.toThrow(
        '教学附件暂时无法读取',
      );

      const outSec = join(outsideDir, 'secret.txt');
      await writeFile(outSec, 'top-secret');
      const secBytes = Buffer.from('top-secret');
      const secHash = createHash('sha256').update(secBytes).digest('hex');
      for (const badKey of [
        '../secret.txt',
        '/etc/passwd',
        `training/production/question-attachments/${workspaceKeySegment('ws-a')}/..\\secret`,
        `training/production/question-attachments/${workspaceKeySegment('ws-a')}/${'a'.repeat(64)}\0.txt`,
      ]) {
        await expect(
          readAttachmentObject(
            { cloudWorkspaceId: 'ws-a', objectKey: badKey, size: secBytes.length, sha256: secHash },
            loc,
          ),
        ).rejects.toThrow('教学附件暂时无法读取');
      }
      const refLeaf = {
        ...attachmentObject(loc, 'ws-a', 't', 'leaf.txt', secBytes),
        cloudWorkspaceId: 'ws-a',
      };
      await mkdir(dirname(join(tempDir, refLeaf.objectKey)), { recursive: true });
      await symlink(outSec, join(tempDir, refLeaf.objectKey));
      await expect(readAttachmentObject(refLeaf, loc)).rejects.toThrow('教学附件暂时无法读取');
      await expect(deleteAttachmentObject(loc, refLeaf)).rejects.toThrow('教学附件暂时无法读取');
      expect(await readFile(outSec, 'utf8')).toBe('top-secret');

      const refDir = {
        ...attachmentObject(loc, 'ws-sym', 't', 'd.txt', secBytes),
        cloudWorkspaceId: 'ws-sym',
      };
      const wsDir = dirname(join(tempDir, refDir.objectKey));
      await mkdir(dirname(wsDir), { recursive: true });
      await symlink(outsideDir, wsDir);
      await expect(writeAttachmentObject(loc, refDir, secBytes)).rejects.toThrow('教学附件暂时无法读取');

      // HMAC tokens & attachment policies
      const secret = 'test-hmac-secret-at-least-32-bytes-long';
      const now = 1_700_000_000_000;
      const claims = {
        action: 'download' as const,
        cloudWorkspaceId: 'ws-1',
        objectKey: `training/production/question-attachments/${workspaceKeySegment('ws-1')}/${'b'.repeat(64)}`,
        sha256: 'c'.repeat(64),
        actorId: 't1',
      };
      const tok = signAttachmentAccessToken({ ...claims, expiresAt: now + 60_000 }, secret, now);
      const [p, s] = tok.split('.');
      const flipped = `${p}.${s[0] === 'A' ? 'B' : 'A'}${s.slice(1)}`;
      expect(verifyAttachmentAccessToken(tok, claims, secret, now + 1000)).toEqual({
        valid: true,
        expiresAt: now + 60_000,
      });
      expect(verifyAttachmentAccessToken(tok, claims, secret, now + 60_000)).toEqual({
        valid: false,
        reason: 'expired',
      });
      expect(
        verifyAttachmentAccessToken(tok, { ...claims, cloudWorkspaceId: 'ws-2' }, secret, now + 1000),
      ).toEqual({ valid: false, reason: 'scope_mismatch' });
      expect(verifyAttachmentAccessToken(flipped, claims, secret, now + 1000)).toEqual({
        valid: false,
        reason: 'invalid_signature',
      });
      expect(verifyAttachmentAccessToken(`${tok}!`, claims, secret, now + 1000)).toEqual({
        valid: false,
        reason: 'malformed',
      });
      expect(() => signAttachmentAccessToken({ ...claims, expiresAt: now + 60_000 }, 'short', now)).toThrow(
        '密钥长度不足',
      );

      const txt = Buffer.from('hello');
      expect(
        checkedAttachment({
          originalname: 'g.txt',
          size: txt.length,
          buffer: txt,
          mimetype: 'text/plain; charset=utf-8',
        }).name,
      ).toBe('g.txt');
      expect(() =>
        checkedAttachment({ originalname: 'g.txt', size: txt.length, buffer: txt, mimetype: 'text/html' }),
      ).toThrow('内容类型');
      expect(() => checkedAttachment({ originalname: '../e.txt', size: txt.length, buffer: txt })).toThrow(
        '文件名无效',
      );
      expect(() =>
        checkedAttachment({
          originalname: 'fake.pdf',
          size: txt.length,
          buffer: txt,
          mimetype: 'application/pdf',
        }),
      ).toThrow('请上传有效的');
    } finally {
      await rm(tempDir, { recursive: true, force: true });
      await rm(outsideDir, { recursive: true, force: true });
    }
  });

  // ── 2. Local Attachment HTTP Integration ──
  it('runs end-to-end HTTP upload, WP save, streaming download, workspace isolation, concurrent re-upload & orphan WP cleanup', async () => {
    let seq = 0;
    const attachments = new Map<string, any>();
    const wps = new Map<string, any>();
    const questions = new Map<string, any>();
    const versions = new Map<string, any>();
    const storageRoot = await mkdtemp(join(tmpdir(), 'teaching-http-local-'));
    Object.assign(process.env, {
      TEACHING_ATTACHMENT_STORAGE: 'local',
      TEACHING_ATTACHMENT_ENVIRONMENT: 'production',
      TEACHING_ATTACHMENT_LOCAL_ROOT: storageRoot,
    });
    const prismaMock: any = {
      $executeRaw: jest.fn().mockResolvedValue(1),
      $transaction: jest.fn(async (cb: any) => cb(prismaMock)),
      cloudAccountContext: {
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn().mockResolvedValue(null),
      },
      cloudWorkspace: {
        findUnique: jest.fn(async ({ where }: any) => ({
          id: where.id,
          archivedAt: null,
          isReadOnly: false,
          accountUid: `os-${where.id}`,
        })),
      },
      classTeacher: { findMany: jest.fn().mockResolvedValue([]) },
      platformAuditEvent: { create: jest.fn().mockResolvedValue({ id: 'a1' }) },
      teachingQuestionAttachment: {
        findUnique: jest.fn(async ({ where }: any) =>
          where.objectKey
            ? ([...attachments.values()].find((r) => r.objectKey === where.objectKey) ?? null)
            : (attachments.get(where.id) ?? null),
        ),
        findFirst: jest.fn(
          async ({ where }: any) =>
            [...attachments.values()].find(
              (r) =>
                (!where.id || r.id === where.id) &&
                (!where.cloudWorkspaceId || r.cloudWorkspaceId === where.cloudWorkspaceId) &&
                (!where.linkedAt || r.linkedAt !== null),
            ) ?? null,
        ),
        findMany: jest.fn(async ({ where }: any) =>
          [...attachments.values()].filter(
            (r) =>
              (!where.id?.in || where.id.in.includes(r.id)) &&
              (!where.cloudWorkspaceId || r.cloudWorkspaceId === where.cloudWorkspaceId) &&
              (!where.verifiedAt || r.verifiedAt !== null),
          ),
        ),
        count: jest.fn(
          async ({ where }: any) =>
            [...attachments.values()].filter(
              (r) =>
                r.cloudWorkspaceId === where.cloudWorkspaceId &&
                r.uploadedByUserId === where.uploadedByUserId &&
                r.linkedAt === null,
            ).length,
        ),
        create: jest.fn(async ({ data }: any) => {
          const r = { ...data, id: `att-${++seq}`, verifiedAt: null, createdAt: new Date() };
          attachments.set(r.id, r);
          return r;
        }),
        update: jest.fn(async ({ where, data }: any) => Object.assign(attachments.get(where.id)!, data)),
        updateMany: jest.fn(async ({ where, data }: any) => {
          let c = 0;
          for (const r of attachments.values())
            if (
              (!where.id?.in || where.id.in.includes(r.id)) &&
              (where.linkedAt !== null || r.linkedAt === null)
            ) {
              Object.assign(r, data);
              c++;
            }
          return { count: c };
        }),
        delete: jest.fn(async ({ where }: any) => {
          const r = attachments.get(where.id);
          attachments.delete(where.id);
          return r;
        }),
      },
      teachingQuestionWp: {
        findUnique: jest.fn(
          async ({ where }: any) =>
            [...wps.values()].find(
              (r) =>
                (!where.id || r.id === where.id) &&
                (!where.objectKey || r.objectKey === where.objectKey) &&
                (!where.cloudWorkspaceId || r.cloudWorkspaceId === where.cloudWorkspaceId),
            ) ?? null,
        ),
        upsert: jest.fn(
          async ({ where, create }: any) =>
            [...wps.values()].find((r) => r.objectKey === where.objectKey) ??
            (() => {
              const r = { ...create, id: `wp-${++seq}` };
              wps.set(r.id, r);
              return r;
            })(),
        ),
      },
      theoryQuestion: {
        create: jest.fn(async ({ data }: any) => {
          const r = {
            ...data,
            id: `q-${++seq}`,
            currentVersionId: null,
            createdAt: new Date(),
            updatedAt: new Date(),
            deletedAt: null,
          };
          questions.set(r.id, r);
          return r;
        }),
        findUnique: jest.fn(async ({ where }: any) => {
          const r = questions.get(where.id);
          return !r ||
            (where.cloudWorkspaceId && r.cloudWorkspaceId !== where.cloudWorkspaceId) ||
            (where.deletedAt === null && r.deletedAt !== null)
            ? null
            : {
                ...r,
                createdBy: {
                  id: r.createdByUserId,
                  displayName: r.createdByUserId,
                  loginUsername: r.createdByUserId,
                },
              };
        }),
        update: jest.fn(async ({ where, data }: any) => {
          const r = Object.assign(questions.get(where.id)!, data, { updatedAt: new Date() });
          return {
            ...r,
            createdBy: {
              id: r.createdByUserId,
              displayName: r.createdByUserId,
              loginUsername: r.createdByUserId,
            },
            currentVersion: r.currentVersionId ? versions.get(r.currentVersionId) : null,
          };
        }),
        findMany: jest.fn().mockResolvedValue([]),
      },
      theoryQuestionVersion: {
        create: jest.fn(async ({ data }: any) => {
          const r = {
            ...data,
            id: `qv-${++seq}`,
            defaultPoints: new Prisma.Decimal(data.defaultPoints),
            createdAt: new Date(),
          };
          versions.set(r.id, r);
          return r;
        }),
        findFirst: jest.fn(async ({ where }: any) => {
          const r = versions.get(where.id);
          return r && r.questionId === where.questionId ? r : null;
        }),
      },
    };
    const mod = await Test.createTestingModule({
      controllers: [TeachingTheoryContentController],
      providers: [
        TeachingTheoryContentService,
        WorkspaceAttachmentStorage,
        { provide: PrismaService, useValue: prismaMock },
        {
          provide: PlatformAccessService,
          useValue: {
            teaching: jest.fn(async (actor: { id: string }, _p: string, wsId: string) => {
              const uWs = actor.id === 'teacher-b' ? 'ws-openstack-b' : 'ws-openstack-a';
              return {
                platformAdmin: false,
                member: uWs === wsId,
                grants:
                  actor.id.startsWith('teacher-') && uWs === wsId
                    ? [
                        {
                          id: `g-${actor.id}`,
                          userId: actor.id,
                          roleKey: 'custom_teacher',
                          permissions: [
                            'module.teaching.access',
                            'teaching.question.manage',
                            'teaching.question.read',
                          ],
                          scopeType: 'workspace' as const,
                          scopeId: wsId,
                          status: 'active' as const,
                          userStatus: 'active' as const,
                        },
                      ]
                    : [],
              };
            }),
          },
        },
        {
          provide: TeachingClassService,
          useValue: { workspaceId: jest.fn(async (_a: unknown, req?: string) => req || 'ws-openstack-a') },
        },
        { provide: SystemConfigService, useValue: { getAccountContextById: jest.fn() } },
      ],
    })
      .overrideGuard(AdminAuthGuard)
      .useClass(FakeBearerGuard)
      .compile();
    const app: INestApplication = mod.createNestApplication();
    await app.init();
    try {
      const srv = app.getHttpServer();
      const as = (t: keyof typeof HTTP_USERS, ws: string) => ({
        post: (p: string) =>
          request(srv).post(p).set('Authorization', `Bearer ${t}`).set('x-cloud-workspace-id', ws),
        get: (p: string) =>
          request(srv).get(p).set('Authorization', `Bearer ${t}`).set('x-cloud-workspace-id', ws),
        patch: (p: string) =>
          request(srv).patch(p).set('Authorization', `Bearer ${t}`).set('x-cloud-workspace-id', ws),
        del: (p: string) =>
          request(srv).delete(p).set('Authorization', `Bearer ${t}`).set('x-cloud-workspace-id', ws),
      });
      const ta = as('teacher-a-token', 'ws-openstack-a');
      const tb = as('teacher-b-token', 'ws-openstack-b');
      await request(srv)
        .post('/admin/teaching/theory/attachments')
        .attach('file', Buffer.from('x'), 'a.txt')
        .expect(401);
      await as('readonly-token', 'ws-openstack-a')
        .post('/admin/teaching/theory/attachments')
        .attach('file', Buffer.from('x'), 'a.txt')
        .expect(403);
      await ta
        .post('/admin/teaching/theory/attachments')
        .attach('file', Buffer.from('<html>bad</html>'), { filename: 'note.txt', contentType: 'text/html' })
        .expect(400);

      const payload = Buffer.from('OpenStack 实操题附件\nflag{demo}\n');
      const attId = (
        await ta
          .post('/admin/teaching/theory/attachments')
          .attach('file', payload, { filename: '实验资料.txt', contentType: 'text/plain' })
          .expect(201)
      ).body.id as string;
      const diskPath = join(storageRoot, attachments.get(attId)!.objectKey);
      expect((await stat(diskPath)).mode & 0o777).toBe(0o600);

      const wpContent = '# WP\n步骤 1\n';
      const qId = (
        await ta
          .post('/admin/teaching/theory/questions')
          .send({
            type: 'practical',
            title: '实操题',
            prompt: '分析',
            attachmentIds: [attId],
            teacherWpFile: { name: '题解.md', content: wpContent },
            subquestions: [{ id: 's1', prompt: 'Flag', points: 5, answers: ['flag{demo}'] }],
          })
          .expect(201)
      ).body.id as string;
      const savedWp = [...wps.values()][0];
      expect(await readFile(join(storageRoot, savedWp.objectKey), 'utf8')).toBe(wpContent);

      const dl = await ta.get(`/admin/teaching/theory/questions/${qId}/attachments/${attId}`).expect(200);
      expect(dl.body).toEqual(payload);
      expect(dl.headers).toMatchObject({
        'content-type': 'application/octet-stream',
        'cache-control': 'private, no-store',
        'x-content-type-options': 'nosniff',
      });
      await tb.get(`/admin/teaching/theory/questions/${qId}/attachments/${attId}`).expect(404);
      await as('teacher-b-token', 'ws-openstack-a')
        .get(`/admin/teaching/theory/questions/${qId}/attachments/${attId}`)
        .expect(403);
      await ta.del(`/admin/teaching/theory/attachments/${attId}`).expect(409);

      const tmpId = (
        await tb
          .post('/admin/teaching/theory/attachments')
          .attach('file', Buffer.from('tmp'), { filename: 'tmp.txt', contentType: 'text/plain' })
          .expect(201)
      ).body.id as string;
      await ta.del(`/admin/teaching/theory/attachments/${tmpId}`).expect(404);
      await tb
        .del(`/admin/teaching/theory/attachments/${tmpId}`)
        .expect(200)
        .expect({ id: tmpId, deleted: true });

      const dupId = (
        await tb
          .post('/admin/teaching/theory/attachments')
          .attach('file', Buffer.from('same-content'), { filename: 's.txt', contentType: 'text/plain' })
          .expect(201)
      ).body.id as string;
      const dupPath = join(storageRoot, attachments.get(dupId)!.objectKey);
      prismaMock.teachingQuestionAttachment.delete.mockImplementationOnce(async ({ where }: any) => {
        const r = attachments.get(where.id)!;
        attachments.delete(where.id);
        attachments.set('att-reup', { ...r, id: 'att-reup' });
        return r;
      });
      await tb.del(`/admin/teaching/theory/attachments/${dupId}`).expect(200);
      expect(await readFile(dupPath, 'utf8')).toBe('same-content');

      const draftId = (
        await ta
          .post('/admin/teaching/theory/attachments')
          .attach('file', Buffer.from('draft'), { filename: 'd.txt', contentType: 'text/plain' })
          .expect(201)
      ).body.id as string;
      await as('teacher-a2-token', 'ws-openstack-a')
        .del(`/admin/teaching/theory/attachments/${draftId}`)
        .expect(403);

      const wpDir = dirname(join(storageRoot, savedWp.objectKey));
      const beforeWp = await readdir(wpDir);
      await ta
        .patch(`/admin/teaching/theory/questions/${qId}`)
        .send({
          type: 'practical',
          title: '冲突',
          prompt: '题干',
          expectedVersion: 999,
          attachmentIds: [attId],
          teacherWpFile: { name: 'orphan.md', content: '# orphan\n' },
          subquestions: [{ id: 's1', prompt: 'Flag', points: 5, answers: ['flag{demo}'] }],
        })
        .expect(409);
      expect(await readdir(wpDir)).toEqual(beforeWp);
    } finally {
      await app.close();
      await rm(storageRoot, { recursive: true, force: true });
    }
  });

  // ── 3. R1.1 Learner Import Parser & Keycloak Password Policy ──
  it('parses real XLSX template, CSV/XLSX ST_Xstring & surrogates, rejects XXE/macros/bombs/bad CSV & enforces Java UTF-16 password policy', async () => {
    const tplPath = resolve(
      __dirname,
      '../../../docs/product/training-platform-plan/templates/学员批量创建模板.xlsx',
    );
    expect(await parseLearnerImport(uploadFile(readFileSync(tplPath), 'template.xlsx'))).toEqual([]);
    expect(
      await parseLearnerImport(
        uploadFile(
          '\uFEFF用户名,初始密码\r\n001,"  KeepSpace9!  "\r\n中文学员,"first\r\nsecond"\r\n002,\r\n,\r\n',
        ),
      ),
    ).toEqual([
      { lineNumber: 2, username: '001', password: '  KeepSpace9!  ' },
      { lineNumber: 3, username: '中文学员', password: 'first\r\nsecond' },
      { lineNumber: 5, username: '002', password: '' },
    ]);
    expect(
      await parseLearnerImport(
        xlsxFile(
          `<row r="3">${xlCell('A3', '001')}${xlCell('B3', '  Aa1!  ')}</row><row r="8"><c r="A8" t="s"><v>0</v></c></row><row r="9"><c r="B9" s="1"/></row>`,
          {
            'xl/sharedStrings.xml': `<sst xmlns="${XL_NS}"><si><r><t>中文</t></r><r><t>学员&amp;原文</t></r></si></sst>`,
          },
        ),
      ),
    ).toEqual([
      { lineNumber: 3, username: '001', password: '  Aa1!  ' },
      { lineNumber: 8, username: '中文学员&原文', password: '' },
    ]);

    for (const kind of ['inlineStr', 's', 'str'] as const) {
      const u = '_x005F_x0041_';
      const p = ' Pass_x005F_x0000__x000D__x0041__xD83D__xDE00_9! ';
      const c =
        kind === 's'
          ? '<c r="A2" t="s"><v>0</v></c><c r="B2" t="s"><v>1</v></c>'
          : kind === 'inlineStr'
            ? xlCell('A2', u) + xlCell('B2', p)
            : `<c r="A2" t="str"><v>${u}</v></c><c r="B2" t="str"><v>${p}</v></c>`;
      const ex: Record<string, string> =
        kind === 's'
          ? { 'xl/sharedStrings.xml': `<sst xmlns="${XL_NS}"><si><t>${u}</t></si><si><t>${p}</t></si></sst>` }
          : {};
      const rows = await parseLearnerImport(xlsxFile(`<row r="2">${c}</row>`, ex));
      expect(rows).toEqual([{ lineNumber: 2, username: '_x0041_', password: ' Pass_x0000_\rA😀9! ' }]);
      expect(importPasswordIssue(rows[0].password, [])).toContain('控制字符');
    }
    for (const sur of ['_xD800_', '_xDC00_', '_xD800_x_xDC00_'])
      expect(
        importPasswordIssue(
          (await parseLearnerImport(xlsxFile(`<row r="2">${xlCell('A2', 'u')}${xlCell('B2', sur)}</row>`)))[0]
            .password,
          [],
        ),
      ).toContain('Unicode');
    expect(
      (
        await parseLearnerImport(
          xlsxFile(`<row r="2">${xlCell('A2', 'u')}${xlCell('B2', '_x005F_xD800__xD83D__xDE00_')}</row>`),
        )
      )[0].password,
    ).toBe('_xD800_😀');
    expect(await parseLearnerImport(uploadFile('用户名,初始密码\n_x0041_,_x0000_'))).toEqual([
      { lineNumber: 2, username: '_x0041_', password: '_x0000_' },
    ]);

    for (const csv of [
      '姓名,学号,邮箱,用户名,初始密码,班级代码\na,b,c,d,e,f',
      '用户名,初始密码,角色\nx,,admin',
      '用户名,用户名\nx,x',
    ])
      await expect(parseLearnerImport(uploadFile(csv))).rejects.toEqual(errCode('TEMPLATE_COLUMNS'));
    for (const [rows, ex, code] of [
      ['<row r="2"><c r="A2"><f>1+1</f><v>2</v></c></row>', {}, 'XLSX_FORMULA'],
      ['<row r="2"><c r="A2"><v>001</v></c></row>', {}, 'XLSX_CELL'],
      [`<row r="2">${xlCell('C2', 'other')}</row>`, {}, 'TEMPLATE_COLUMNS'],
      [`<row r="2">${xlCell('A3', 'wrong')}</row>`, {}, 'XLSX_COORDINATE'],
      [`<row r="2">${xlCell('XFE2', 'ov')}</row>`, {}, 'XLSX_COORDINATE'],
      [`<row r="2">${xlCell('A2', '1')}${xlCell('A2', '2')}</row>`, {}, 'XLSX_COORDINATE'],
      ['', { 'xl/vbaProject.bin': 'macro' }, 'XLSX_UNSAFE'],
      [
        '',
        {
          'xl/worksheets/_rels/sheet2.xml.rels':
            '<Relationships><Relationship TargetMode="External" Target="https://bad/"/></Relationships>',
        },
        'XLSX_EXTERNAL',
      ],
      [
        '',
        { 'xl/sharedStrings.xml': '<!DOCTYPE sst [<!ENTITY x SYSTEM "file:///etc/passwd">]><sst/>' },
        'XLSX_UNSAFE',
      ],
      ['', { '../escape.xml': 'bad' }, 'XLSX_UNSAFE'],
      ['', { 'xl/workbook.xml': '<broken>' }, 'XLSX_INVALID'],
    ] as const) {
      await expect(parseLearnerImport(xlsxFile(rows, ex))).rejects.toEqual(errCode(code));
    }

    await expect(parseLearnerImport(uploadFile(Buffer.alloc(1024 * 1024 + 1)))).rejects.toEqual(
      errCode('FILE_TOO_LARGE'),
    );
    await expect(
      parseLearnerImport(
        uploadFile('用户名,初始密码\n' + Array.from({ length: 501 }, (_, i) => `u${i},`).join('\n')),
      ),
    ).rejects.toEqual(errCode('ROW_LIMIT'));
    await expect(
      parseLearnerImport(
        xlsxFile('', Object.fromEntries(Array.from({ length: 130 }, (_, i) => [`e${i}.xml`, '<e/>']))),
      ),
    ).rejects.toEqual(errCode('XLSX_UNSAFE'));
    const dup = xlWorkbook('', { 'extraA.xml': '<e/>', 'extraB.xml': '<e/>' });
    for (let pos = dup.indexOf('extraB.xml'); pos !== -1; pos = dup.indexOf('extraB.xml', pos + 10))
      dup.write('extraA.xml', pos);
    await expect(parseLearnerImport(uploadFile(dup, 'dup.xlsx'))).rejects.toEqual(errCode('XLSX_UNSAFE'));
    await expect(
      parseLearnerImport(xlsxFile('', { 'big.xml': '<r>' + 'x'.repeat(8 * 1024 * 1024) + '</r>' })),
    ).rejects.toEqual(errCode('XLSX_UNSAFE'));
    await expect(
      parseLearnerImport(
        xlsxFile('', {
          'l1.xml': '<r>' + '<n/>'.repeat(60000) + '</r>',
          'l2.xml': '<r>' + '<n/>'.repeat(60000) + '</r>',
        }),
      ),
    ).rejects.toEqual(errCode('XLSX_LIMIT'));
    await expect(parseLearnerImport(uploadFile(Buffer.from([0xff])))).rejects.toEqual(
      errCode('FILE_ENCODING'),
    );
    await expect(parseLearnerImport({ filename: 'a.csv', contentBase64: 'oops!' })).rejects.toEqual(
      errCode('FILE_INVALID'),
    );
    await expect(parseLearnerImport(uploadFile('用户名,初始密码\na,"unterm'))).rejects.toEqual(
      errCode('CSV_INVALID'),
    );
    await expect(
      parseLearnerImport({ ...uploadFile('用户名,初始密码'), classId: 'foreign' }),
    ).rejects.toEqual(errCode('FILE_INVALID'));

    expect(importPasswordIssue('x', readImportPasswordPolicy(''))).toBeNull();
    expect(
      importPasswordIssue(
        '  Aa1!  ',
        readImportPasswordPolicy(
          'length(8) and digits(1) and lowerCase(1) and upperCase(1) and specialChars(1)',
        ),
      ),
    ).toBeNull();
    expect(importPasswordIssue('𝟙', readImportPasswordPolicy('digits(1)'))).toBeTruthy();
    expect(importPasswordIssue('𝟙', readImportPasswordPolicy('specialChars(2)'))).toBeNull();
    expect(importPasswordIssue('９', readImportPasswordPolicy('digits(1)'))).toBeNull();
    for (const pol of [
      'regexPattern((a+)+)',
      'notUsername(undefined)',
      'passwordHistory(3)',
      'customPlugin(2)',
    ])
      expect(() => readImportPasswordPolicy(pol)).toThrow('无法在预检中核验');
  });

  // ── 4. Assessment Policy Invariants & reconcileAttempts Concurrency Safety ──
  it('enforces assessment payload stripping, exact flag/MCQ scoring, 500/501 limits & reconcileAttempts coalescing/chunking', async () => {
    const qSingle: FrozenQuestion = {
      id: 'q-s',
      type: 'single_choice',
      title: 'S',
      stem: 'Pick A',
      points: 5,
      options: [
        { id: 'a', text: 'A' },
        { id: 'b', text: 'B' },
      ],
      correctOptionIds: ['a'],
      learnerExplanation: 'Secret exp',
    };
    const qMulti: FrozenQuestion = {
      id: 'q-m',
      type: 'multiple_choice',
      title: 'M',
      stem: 'AB',
      points: 10,
      options: [
        { id: 'a', text: 'A' },
        { id: 'b', text: 'B' },
        { id: 'c', text: 'C' },
      ],
      correctOptionIds: ['a', 'b'],
    };
    const qPrac: FrozenQuestion = {
      id: 'q-p',
      type: 'practical',
      title: 'P',
      stem: 'Flags',
      points: 30,
      options: [],
      correctOptionIds: [],
      attachments: [{ id: 'a1', name: 'g.pdf', size: 1024 }],
      subquestions: [
        { id: 'f1', prompt: 'F1', points: 10, answers: ['FLAG{Case_Exact}', 'FLAG{Alt_Exact}'] },
        { id: 'f2', prompt: 'F2', points: 20, answers: ['FLAG{NoTrim}'] },
      ],
    };

    const pubJson = JSON.stringify(
      publicQuestions([
        { ...qSingle, teacherWp: '# Secret WP' } as FrozenQuestion,
        { ...qPrac, teacherWp: '# Practical WP' } as FrozenQuestion,
      ]),
    );
    for (const leak of [
      'correctOptionIds',
      'FLAG{Case_Exact}',
      'FLAG{NoTrim}',
      'Secret exp',
      'teacherWp',
      'Secret WP',
    ])
      expect(pubJson).not.toContain(leak);

    const id1 = subquestionAnswerId('q-p', 'f1');
    const id2 = subquestionAnswerId('q-p', 'f2');
    for (const bad of ['flag{case_exact}', ' FLAG{Case_Exact}', 'FLAG{Case_Exact} '])
      expect(
        judgeSubmittedAnswers([qPrac], [{ questionId: id1, selectedOptionIds: [], textAnswer: bad }]).get(
          id1,
        ),
      ).toBe(false);
    expect(
      scoreAttempt('exact_set_and_text_v1', [qPrac] as never, [
        { questionId: id1, selectedOptionIds: [], textAnswer: 'FLAG{Alt_Exact}' },
        { questionId: id2, selectedOptionIds: [], textAnswer: ' FLAG{NoTrim}' },
      ]).score,
    ).toBe(10);
    expect(
      scoreAttempt('exact_set_v1', [qSingle, qMulti] as never, [
        { questionId: 'q-s', selectedOptionIds: ['a'] },
        { questionId: 'q-m', selectedOptionIds: ['a'] },
      ]).score,
    ).toBe(5);
    expect(
      scoreAttempt('exact_set_v1', [qSingle, qMulti] as never, [
        { questionId: 'q-s', selectedOptionIds: ['a'] },
        { questionId: 'q-m', selectedOptionIds: ['b', 'a'] },
      ]).score,
    ).toBe(15);
    expect(() => scoreAttempt('unknown_v99', [qSingle] as never, [])).toThrow('Unsupported scoring version');

    const baseP = {
      type: 'practical' as const,
      title: 'Web',
      prompt: 'Solve',
      subquestions: [{ id: 's1', prompt: 'F1', points: 10, answers: ['FLAG{1}'] }],
    };
    for (const bad of [
      { imageAssetId: 'i1', templateVersionId: 't1' },
      { attachmentIds: ['1', '2', '3', '4', '5', '6'] },
      { teacherWpFile: { name: 'n.txt', content: '# h' } },
      { teacherWpFile: { name: 'n.md', content: 'bad\u0000' } },
    ]) {
      expect(() => newQuestionVersion({ ...baseP, ...bad })).toThrow(BadRequestException);
    }

    const mkQs = (n: number) =>
      Array.from({ length: n }, (_, i) => ({
        id: `i-${i}`,
        type: 'single_choice' as const,
        title: `Q${i}`,
        stem: 'S',
        points: 1,
        options: [
          { id: 'y', text: 'Y' },
          { id: 'n', text: 'N' },
        ],
        correctOptionIds: ['y'],
      }));
    const d500 = mkQs(500);
    expect(
      newPaperVersion({ title: 'T', items: d500.map((x) => ({ questionVersionId: x.id, points: 1 })) }).items,
    ).toHaveLength(500);
    const snap500 = checkPaper(d500);
    expect(questionView(snap500).at(-1)?.id).toBe('i-499');
    expect(
      scoreAttempt(theoryScoringVersion, snap500, [{ questionId: 'i-499', selectedOptionIds: ['y'] }]).score,
    ).toBe(1);
    const d501 = mkQs(501);
    expect(() =>
      newPaperVersion({ title: 'Over', items: d501.map((x) => ({ questionVersionId: x.id })) }),
    ).toThrow(/500/);
    expect(() => checkPaper(d501)).toThrow();

    // reconcileAttempts error isolation, mixed-batch trailing rerun, 3+ waiter coalescing & 500-ID chunking
    const g1 = createGate(),
      sA = new TheoryAssessmentService({} as any, {} as any, {} as any, {} as any),
      callsA: string[][] = [];
    jest.spyOn(sA as any, 'executeReconcileBatch').mockImplementation(async (...args: unknown[]) => {
      const ids = args[0] as string[];
      callsA.push([...ids]);
      if (callsA.length === 1) {
        await g1.promise;
        throw new Error('upstream_err');
      }
      return { processed: ids.length, finalizedIds: new Set(ids) };
    });
    const cA = sA.reconcileAttempts(['a1', 'a2']),
      cB = sA.reconcileAttempts(['a1']);
    await Promise.resolve();
    g1.release();
    await expect(cA).rejects.toThrow('upstream_err');
    await expect(cB).resolves.toBe(1);
    expect((sA as any).reconcileInFlight.size).toBe(0);

    const g2 = createGate(),
      sB = new TheoryAssessmentService({} as any, {} as any, {} as any, {} as any),
      callsB: string[][] = [];
    jest.spyOn(sB as any, 'executeReconcileBatch').mockImplementation(async (...args: unknown[]) => {
      const ids = args[0] as string[];
      callsB.push([...ids]);
      if (callsB.length === 1) {
        await g2.promise;
        return { processed: 1, finalizedIds: new Set() };
      }
      if (ids.includes('a3')) throw new Error('fresh_fail');
      return { processed: ids.length, finalizedIds: new Set(ids) };
    });
    const mA = sB.reconcileAttempts(['a1']),
      mB = sB.reconcileAttempts(['a1', 'a3']);
    await Promise.resolve();
    g2.release();
    await expect(mA).resolves.toBe(1);
    await expect(mB).rejects.toThrow('fresh_fail');
    expect(callsB).toEqual([['a1'], ['a3'], ['a1']]);

    const gf = createGate(),
      gt = createGate(),
      sC = new TheoryAssessmentService({} as any, {} as any, {} as any, {} as any);
    let runs = 0;
    jest.spyOn(sC as any, 'executeReconcileBatch').mockImplementation(async (...args: unknown[]) => {
      runs++;
      await (runs === 1 ? gf.promise : gt.promise);
      return { processed: (args[0] as string[]).length, finalizedIds: new Set<string>() };
    });
    const settled: string[] = [];
    const ps = ['A', 'B', 'C', 'D'].map((k) => sC.reconcileAttempts(['a1']).then(() => settled.push(k)));
    await Promise.resolve();
    gf.release();
    await ps[0];
    for (let i = 0; i < 8; i++) await Promise.resolve();
    expect([runs, settled]).toEqual([2, ['A']]);
    gt.release();
    await Promise.all(ps);
    expect([runs, settled.sort(), (sC as any).reconcileInFlight.size]).toEqual([2, ['A', 'B', 'C', 'D'], 0]);

    const sD = new TheoryAssessmentService({} as any, {} as any, {} as any, {} as any);
    const sizes: number[] = [];
    jest.spyOn(sD as any, 'executeReconcileBatch').mockImplementation(async (...args: unknown[]) => {
      const ids = args[0] as string[];
      sizes.push(ids.length);
      return { processed: ids.length, finalizedIds: new Set(ids) };
    });
    const bulk = Array.from({ length: 1250 }, (_, i) => `b-${i}`);
    expect(await sD.reconcileAttempts([...bulk, 'b-0', 'b-1'])).toBe(1250);
    expect(sizes).toEqual([500, 500, 250]);
  });
});
