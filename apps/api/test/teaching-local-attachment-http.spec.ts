import { CanActivate, ExecutionContext, INestApplication, UnauthorizedException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import request from 'supertest';
import { Prisma } from '@aliyun-cyber-range/database/generated/client';
import { AdminAuthGuard } from '../src/admin/admin-auth.guard';
import { SystemConfigService } from '../src/admin/system-config.service';
import { PlatformAccessService } from '../src/authorization/platform-access.service';
import { PrismaService } from '../src/database/prisma.service';
import { workspaceKeySegment } from '../src/teaching/practical-attachment-store';
import { TeachingClassService } from '../src/teaching/teaching-class.service';
import { TeachingTheoryContentController } from '../src/teaching/teaching-theory-content.controller';
import { TeachingTheoryContentService } from '../src/teaching/teaching-theory-content.service';
import { WorkspaceAttachmentStorage } from '../src/teaching/workspace-attachment-storage';

type StoredAttachment = {
  id: string;
  name: string;
  size: number;
  cloudWorkspaceId: string;
  uploadedByUserId: string;
  objectKey: string;
  sha256: string;
  linkedAt: Date | null;
  verifiedAt: Date | null;
  createdAt: Date;
};

type StoredWp = {
  id: string;
  name: string;
  cloudWorkspaceId: string;
  uploadedByUserId: string;
  objectKey: string;
  size: number;
  sha256: string;
};

type StoredQuestion = {
  id: string;
  cloudWorkspaceId: string;
  createdByUserId: string;
  visibility: 'public' | 'private';
  currentVersionId: string | null;
  createdAt: Date;
  updatedAt: Date;
  deletedAt: Date | null;
};

type StoredQuestionVersion = {
  id: string;
  questionId: string;
  version: number;
  visibility: 'public' | 'private';
  type: 'practical';
  title: string;
  description: string;
  prompt: string;
  explanation: string;
  learnerExplanation: string;
  knowledgeType: string | null;
  tags: string[];
  defaultPoints: Prisma.Decimal;
  options: unknown[];
  correctOptionIds: string[];
  subquestions: unknown[];
  attachments: unknown[];
  visibleNodes: unknown[];
  imageSource: unknown;
  templateSource: unknown;
  ports: number[];
  teacherWp: string;
  teacherWpObjectId: string | null;
  createdAt: Date;
};

const USERS = {
  'teacher-a-token': { id: 'teacher-a', role: 'user', displayName: 'Teacher A', loginUsername: 'teacher-a', workspaceId: 'ws-openstack-a' },
  'teacher-b-token': { id: 'teacher-b', role: 'user', displayName: 'Teacher B', loginUsername: 'teacher-b', workspaceId: 'ws-openstack-b' },
  'teacher-a2-token': { id: 'teacher-a2', role: 'user', displayName: 'Teacher A2', loginUsername: 'teacher-a2', workspaceId: 'ws-openstack-a' },
  'readonly-token': { id: 'learner-a', role: 'user', displayName: 'Learner A', loginUsername: 'learner-a', workspaceId: 'ws-openstack-a' },
} as const;

class FakeAuthGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest();
    const header = req.headers.authorization;
    if (typeof header !== 'string' || !header.startsWith('Bearer ')) {
      throw new UnauthorizedException('Missing bearer token');
    }
    const token = header.slice('Bearer '.length) as keyof typeof USERS;
    const user = USERS[token];
    if (!user) throw new UnauthorizedException('Invalid bearer token');
    req.adminUser = { id: user.id, role: user.role, displayName: user.displayName, loginUsername: user.loginUsername };
    req.authContext = { source: 'oidc' };
    return true;
  }
}

describe('Teaching practical attachments HTTP integration (TEACHING_ATTACHMENT_STORAGE=local)', () => {
  const previous = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.startsWith('TEACHING_ATTACHMENT_')));
  let app: INestApplication;
  let storageRoot: string;
  let seq = 0;

  let attachments: Map<string, StoredAttachment>;
  let wps: Map<string, StoredWp>;
  let questions: Map<string, StoredQuestion>;
  let versions: Map<string, StoredQuestionVersion>;

  beforeEach(async () => {
    seq = 0;
    attachments = new Map();
    wps = new Map();
    questions = new Map();
    versions = new Map();

    storageRoot = await mkdtemp(join(tmpdir(), 'teaching-http-local-'));
    for (const key of Object.keys(process.env).filter(key => key.startsWith('TEACHING_ATTACHMENT_'))) delete process.env[key];
    Object.assign(process.env, {
      TEACHING_ATTACHMENT_STORAGE: 'local',
      TEACHING_ATTACHMENT_ENVIRONMENT: 'production',
      TEACHING_ATTACHMENT_LOCAL_ROOT: storageRoot,
    });

    const prismaMock: Record<string, unknown> = {
      $executeRaw: jest.fn().mockResolvedValue(1),
      $transaction: jest.fn(async (callback: (tx: unknown) => Promise<unknown>): Promise<unknown> => callback(prismaMock)),
      cloudAccountContext: {
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn().mockResolvedValue(null),
      },
      cloudWorkspace: {
        findUnique: jest.fn(async ({ where }: { where: { id: string } }) => ({
          id: where.id,
          archivedAt: null,
          isReadOnly: false,
          accountUid: `openstack-project-${where.id}`,
        })),
      },
      classTeacher: { findMany: jest.fn().mockResolvedValue([]) },
      platformAuditEvent: { create: jest.fn().mockResolvedValue({ id: 'audit-1' }) },
      teachingQuestionAttachment: {
        findUnique: jest.fn(async ({ where }: { where: { objectKey?: string; id?: string } }) => {
          if (where.objectKey) return [...attachments.values()].find(row => row.objectKey === where.objectKey) ?? null;
          if (where.id) return attachments.get(where.id) ?? null;
          return null;
        }),
        findFirst: jest.fn(async ({ where }: { where: { id?: string; cloudWorkspaceId?: string; linkedAt?: { not: null } } }) => {
          return [...attachments.values()].find(row =>
            (!where.id || row.id === where.id)
            && (!where.cloudWorkspaceId || row.cloudWorkspaceId === where.cloudWorkspaceId)
            && (!where.linkedAt || row.linkedAt !== null),
          ) ?? null;
        }),
        findMany: jest.fn(async ({ where }: { where: { id?: { in: string[] }; cloudWorkspaceId?: string; verifiedAt?: { not: null } } }) => {
          return [...attachments.values()].filter(row =>
            (!where.id?.in || where.id.in.includes(row.id))
            && (!where.cloudWorkspaceId || row.cloudWorkspaceId === where.cloudWorkspaceId)
            && (!where.verifiedAt || row.verifiedAt !== null),
          );
        }),
        count: jest.fn(async ({ where }: { where: { cloudWorkspaceId: string; uploadedByUserId: string; linkedAt: null } }) => {
          return [...attachments.values()].filter(row =>
            row.cloudWorkspaceId === where.cloudWorkspaceId
            && row.uploadedByUserId === where.uploadedByUserId
            && row.linkedAt === null,
          ).length;
        }),
        create: jest.fn(async ({ data }: { data: Omit<StoredAttachment, 'id' | 'verifiedAt' | 'createdAt'> }) => {
          const row: StoredAttachment = { ...data, id: `att-${++seq}`, verifiedAt: null, createdAt: new Date() };
          attachments.set(row.id, row);
          return row;
        }),
        update: jest.fn(async ({ where, data }: { where: { id: string }; data: Partial<StoredAttachment> }) => {
          const row = attachments.get(where.id);
          if (!row) throw new Error('Not found');
          Object.assign(row, data);
          return row;
        }),
        updateMany: jest.fn(async ({ where, data }: { where: { id?: { in: string[] }; linkedAt?: null }; data: Partial<StoredAttachment> }) => {
          let count = 0;
          for (const row of attachments.values()) {
            if ((!where.id?.in || where.id.in.includes(row.id)) && (where.linkedAt !== null || row.linkedAt === null)) {
              Object.assign(row, data);
              count += 1;
            }
          }
          return { count };
        }),
        delete: jest.fn(async ({ where }: { where: { id: string } }) => {
          const row = attachments.get(where.id);
          attachments.delete(where.id);
          return row;
        }),
      },
      teachingQuestionWp: {
        findUnique: jest.fn(async ({ where }: { where: { id?: string; objectKey?: string; cloudWorkspaceId?: string } }) => {
          return [...wps.values()].find(row =>
            (!where.id || row.id === where.id)
            && (!where.objectKey || row.objectKey === where.objectKey)
            && (!where.cloudWorkspaceId || row.cloudWorkspaceId === where.cloudWorkspaceId),
          ) ?? null;
        }),
        upsert: jest.fn(async ({ where, create }: { where: { objectKey: string }; create: Omit<StoredWp, 'id'> }) => {
          const existing = [...wps.values()].find(row => row.objectKey === where.objectKey);
          if (existing) return existing;
          const row: StoredWp = { ...create, id: `wp-${++seq}` };
          wps.set(row.id, row);
          return row;
        }),
      },
      theoryQuestion: {
        create: jest.fn(async ({ data }: { data: { cloudWorkspaceId: string; createdByUserId: string; visibility: 'public' | 'private' } }) => {
          const now = new Date();
          const row: StoredQuestion = { ...data, id: `q-${++seq}`, currentVersionId: null, createdAt: now, updatedAt: now, deletedAt: null };
          questions.set(row.id, row);
          return row;
        }),
        findUnique: jest.fn(async ({ where }: { where: { id: string; cloudWorkspaceId?: string; deletedAt?: null } }) => {
          const row = questions.get(where.id);
          if (!row) return null;
          if (where.cloudWorkspaceId && row.cloudWorkspaceId !== where.cloudWorkspaceId) return null;
          if (where.deletedAt === null && row.deletedAt !== null) return null;
          return {
            ...row,
            createdBy: { id: row.createdByUserId, displayName: row.createdByUserId, loginUsername: row.createdByUserId },
          };
        }),
        update: jest.fn(async ({ where, data }: { where: { id: string }; data: Partial<StoredQuestion> }) => {
          const row = questions.get(where.id)!;
          Object.assign(row, data, { updatedAt: new Date() });
          return {
            ...row,
            createdBy: { id: row.createdByUserId, displayName: row.createdByUserId, loginUsername: row.createdByUserId },
            currentVersion: row.currentVersionId ? versions.get(row.currentVersionId) : null,
          };
        }),
        findMany: jest.fn().mockResolvedValue([]),
      },
      theoryQuestionVersion: {
        create: jest.fn(async ({ data }: { data: Omit<StoredQuestionVersion, 'id' | 'createdAt' | 'defaultPoints'> & { defaultPoints: number | Prisma.Decimal } }) => {
          const row: StoredQuestionVersion = {
            ...data,
            id: `qv-${++seq}`,
            defaultPoints: new Prisma.Decimal(data.defaultPoints),
            createdAt: new Date(),
          };
          versions.set(row.id, row);
          return row;
        }),
        findFirst: jest.fn(async ({ where }: { where: { id: string; questionId: string } }) => {
          const row = versions.get(where.id);
          return row && row.questionId === where.questionId ? row : null;
        }),
      },
    };

    const accessMock = {
      teaching: jest.fn(async (actor: { id: string }, _perm: string, workspaceId: string) => {
        const isTeacher = actor.id.startsWith('teacher-');
        const userWorkspace = actor.id === 'teacher-b' ? 'ws-openstack-b' : 'ws-openstack-a';
        const allowedKeys = isTeacher && userWorkspace === workspaceId
          ? ['module.teaching.access', 'teaching.question.manage', 'teaching.question.read']
          : [];
        return {
          platformAdmin: false,
          member: userWorkspace === workspaceId,
          grants: allowedKeys.length
            ? [{
                id: `grant-${actor.id}`,
                userId: actor.id,
                roleKey: 'custom_teacher',
                permissions: allowedKeys,
                scopeType: 'workspace' as const,
                scopeId: workspaceId,
                status: 'active' as const,
                userStatus: 'active' as const,
              }]
            : [],
        };
      }),
    };

    const classMock = {
      workspaceId: jest.fn(async (_actor: unknown, requested: string | undefined) => requested || 'ws-openstack-a'),
    };

    const moduleRef = await Test.createTestingModule({
      controllers: [TeachingTheoryContentController],
      providers: [
        TeachingTheoryContentService,
        WorkspaceAttachmentStorage,
        { provide: PrismaService, useValue: prismaMock },
        { provide: PlatformAccessService, useValue: accessMock },
        { provide: TeachingClassService, useValue: classMock },
        { provide: SystemConfigService, useValue: { getAccountContextById: jest.fn() } },
      ],
    })
      .overrideGuard(AdminAuthGuard)
      .useClass(FakeAuthGuard)
      .compile();

    app = moduleRef.createNestApplication();
    await app.init();
  });

  afterEach(async () => {
    await app.close();
    await rm(storageRoot, { recursive: true, force: true });
    for (const key of Object.keys(process.env).filter(key => key.startsWith('TEACHING_ATTACHMENT_'))) delete process.env[key];
    Object.assign(process.env, previous);
  });

  it('supports end-to-end local upload, WP save, streaming download headers, workspace isolation, and safe deletion', async () => {
    const server = app.getHttpServer();

    // 1. Unauthenticated / unauthorized requests blocked.
    await request(server).post('/admin/teaching/theory/attachments').attach('file', Buffer.from('x'), 'a.txt').expect(401);
    await request(server)
      .post('/admin/teaching/theory/attachments')
      .set('Authorization', 'Bearer readonly-token')
      .set('x-cloud-workspace-id', 'ws-openstack-a')
      .attach('file', Buffer.from('x'), 'a.txt')
      .expect(403);

    // 2. Upload policy rejects bad Content-Type / extension / fake PDF.
    await request(server)
      .post('/admin/teaching/theory/attachments')
      .set('Authorization', 'Bearer teacher-a-token')
      .set('x-cloud-workspace-id', 'ws-openstack-a')
      .attach('file', Buffer.from('<html>bad</html>'), { filename: 'note.txt', contentType: 'text/html' })
      .expect(400);
    await request(server)
      .post('/admin/teaching/theory/attachments')
      .set('Authorization', 'Bearer teacher-a-token')
      .set('x-cloud-workspace-id', 'ws-openstack-a')
      .attach('file', Buffer.from('not-a-pdf'), { filename: 'fake.pdf', contentType: 'application/pdf' })
      .expect(400);

    // 3. Valid upload stores under OpenStack workspace physical directory without Aliyun OSS.
    const payload = Buffer.from('OpenStack 实操题附件内容\nflag{demo}\n');
    const uploadRes = await request(server)
      .post('/admin/teaching/theory/attachments')
      .set('Authorization', 'Bearer teacher-a-token')
      .set('x-cloud-workspace-id', 'ws-openstack-a')
      .attach('file', payload, { filename: '实验资料.txt', contentType: 'text/plain' })
      .expect(201);

    const uploadedId = uploadRes.body.id as string;
    const stored = attachments.get(uploadedId)!;
    expect(stored.objectKey).toMatch(new RegExp(`^training/production/question-attachments/${workspaceKeySegment('ws-openstack-a')}/[a-f0-9]{64}$`));
    const diskPath = join(storageRoot, stored.objectKey);
    expect(await readFile(diskPath)).toEqual(payload);
    expect((await stat(diskPath)).mode & 0o777).toBe(0o600);

    // 4. Create practical question with attachment and teacher WriteUp Markdown.
    const wpContent = '# OpenStack 教师参考 WriteUp\n\n步骤 1...\n';
    const questionRes = await request(server)
      .post('/admin/teaching/theory/questions')
      .set('Authorization', 'Bearer teacher-a-token')
      .set('x-cloud-workspace-id', 'ws-openstack-a')
      .send({
        type: 'practical',
        title: 'OpenStack 实操题',
        prompt: '请根据附件完成分析。',
        attachmentIds: [uploadedId],
        teacherWpFile: { name: '参考题解.md', content: wpContent },
        subquestions: [{ id: 's1', prompt: '输入 Flag', points: 5, answers: ['flag{demo}'] }],
      })
      .expect(201);

    const questionId = questionRes.body.id as string;
    expect(wps.size).toBe(1);
    const savedWp = [...wps.values()][0];
    expect(savedWp.objectKey).toMatch(new RegExp(`^training/production/teacher-wp/${workspaceKeySegment('ws-openstack-a')}/[a-f0-9]{64}$`));
    expect(await readFile(join(storageRoot, savedWp.objectKey), 'utf8')).toBe(wpContent);

    // 5. Streaming download returns exact bytes and security headers.
    const downloadRes = await request(server)
      .get(`/admin/teaching/theory/questions/${questionId}/attachments/${uploadedId}`)
      .set('Authorization', 'Bearer teacher-a-token')
      .set('x-cloud-workspace-id', 'ws-openstack-a')
      .expect(200);
    expect(downloadRes.body).toEqual(payload);
    expect(downloadRes.headers['content-type']).toBe('application/octet-stream');
    expect(downloadRes.headers['content-length']).toBe(String(payload.length));
    expect(downloadRes.headers['cache-control']).toBe('private, no-store');
    expect(downloadRes.headers['x-content-type-options']).toBe('nosniff');
    expect(downloadRes.headers['content-disposition']).toContain('attachment;');
    expect(downloadRes.headers['content-disposition']).toContain(encodeURIComponent('实验资料.txt'));

    // 6. Cross-workspace download is blocked.
    await request(server)
      .get(`/admin/teaching/theory/questions/${questionId}/attachments/${uploadedId}`)
      .set('Authorization', 'Bearer teacher-b-token')
      .set('x-cloud-workspace-id', 'ws-openstack-b')
      .expect(404);
    await request(server)
      .get(`/admin/teaching/theory/questions/${questionId}/attachments/${uploadedId}`)
      .set('Authorization', 'Bearer teacher-b-token')
      .set('x-cloud-workspace-id', 'ws-openstack-a')
      .expect(403);

    // 7. Linked attachment cannot be deleted.
    await request(server)
      .delete(`/admin/teaching/theory/attachments/${uploadedId}`)
      .set('Authorization', 'Bearer teacher-a-token')
      .set('x-cloud-workspace-id', 'ws-openstack-a')
      .expect(409);
    expect(await readFile(diskPath)).toEqual(payload);

    // 8. Unlinked attachment in workspace B can be uploaded, blocked from another teacher, and deleted with empty-dir cleanup.
    const tempUpload = await request(server)
      .post('/admin/teaching/theory/attachments')
      .set('Authorization', 'Bearer teacher-b-token')
      .set('x-cloud-workspace-id', 'ws-openstack-b')
      .attach('file', Buffer.from('temp-ws-b'), { filename: 'temp.txt', contentType: 'text/plain' })
      .expect(201);
    const tempStored = attachments.get(tempUpload.body.id)!;
    const tempDiskPath = join(storageRoot, tempStored.objectKey);
    expect(await readFile(tempDiskPath, 'utf8')).toBe('temp-ws-b');

    // Workspace A teacher cannot delete workspace B's unlinked attachment.
    await request(server)
      .delete(`/admin/teaching/theory/attachments/${tempStored.id}`)
      .set('Authorization', 'Bearer teacher-a-token')
      .set('x-cloud-workspace-id', 'ws-openstack-a')
      .expect(404);

    // Uploader deletes unlinked attachment -> disk file removed while workspace hash dir is preserved for concurrent uploads.
    await request(server)
      .delete(`/admin/teaching/theory/attachments/${tempStored.id}`)
      .set('Authorization', 'Bearer teacher-b-token')
      .set('x-cloud-workspace-id', 'ws-openstack-b')
      .expect(200)
      .expect({ id: tempStored.id, deleted: true });
    await expect(stat(tempDiskPath)).rejects.toThrow();
    expect((await stat(dirname(tempDiskPath))).isDirectory()).toBe(true);
    expect(await readdir(dirname(tempDiskPath))).toEqual([]);

    // Workspace A's files are completely unaffected.
    expect(await readFile(diskPath)).toEqual(payload);

    // 8b. Concurrent re-upload of identical content-addressed objectKey prevents physical deletion of active file.
    const dupUpload = await request(server)
      .post('/admin/teaching/theory/attachments')
      .set('Authorization', 'Bearer teacher-b-token')
      .set('x-cloud-workspace-id', 'ws-openstack-b')
      .attach('file', Buffer.from('concurrent-same-content'), { filename: 'same.txt', contentType: 'text/plain' })
      .expect(201);
    const dupStored = attachments.get(dupUpload.body.id)!;
    const dupDiskPath = join(storageRoot, dupStored.objectKey);
    // Simulate a concurrent re-upload inserting a fresh DB row for the same objectKey immediately after delete.
    const originalDelete = (app.get(PrismaService) as unknown as { teachingQuestionAttachment: { delete: jest.Mock } }).teachingQuestionAttachment.delete;
    originalDelete.mockImplementationOnce(async ({ where }: { where: { id: string } }) => {
      const removedRow = attachments.get(where.id)!;
      attachments.delete(where.id);
      attachments.set('att-concurrent-reupload', { ...removedRow, id: 'att-concurrent-reupload' });
      return removedRow;
    });
    await request(server)
      .delete(`/admin/teaching/theory/attachments/${dupStored.id}`)
      .set('Authorization', 'Bearer teacher-b-token')
      .set('x-cloud-workspace-id', 'ws-openstack-b')
      .expect(200)
      .expect({ id: dupStored.id, deleted: true });
    expect(await readFile(dupDiskPath, 'utf8')).toBe('concurrent-same-content');
    expect((app.get(PrismaService) as unknown as { platformAuditEvent: { create: jest.Mock } }).platformAuditEvent.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          action: 'teaching_attachment_delete',
          targetId: dupStored.id,
          targetType: 'teaching_question_attachment',
        }),
      }),
    );

    // 9. Another teacher in same workspace cannot delete teacher-a's unlinked attachment.
    const unlinkedA = await request(server)
      .post('/admin/teaching/theory/attachments')
      .set('Authorization', 'Bearer teacher-a-token')
      .set('x-cloud-workspace-id', 'ws-openstack-a')
      .attach('file', Buffer.from('draft-file'), { filename: 'draft.txt', contentType: 'text/plain' })
      .expect(201);
    await request(server)
      .delete(`/admin/teaching/theory/attachments/${unlinkedA.body.id}`)
      .set('Authorization', 'Bearer teacher-a2-token')
      .set('x-cloud-workspace-id', 'ws-openstack-a')
      .expect(403);

    // 10. Failed question update with new teacherWpFile cleans up orphaned WP file on disk while keeping previous WP intact.
    const wpDir = dirname(join(storageRoot, savedWp.objectKey));
    const beforeFiles = await readdir(wpDir);
    expect(beforeFiles).toHaveLength(1);
    await request(server)
      .patch(`/admin/teaching/theory/questions/${questionId}`)
      .set('Authorization', 'Bearer teacher-a-token')
      .set('x-cloud-workspace-id', 'ws-openstack-a')
      .send({
        type: 'practical',
        title: '冲突更新',
        prompt: '题干',
        expectedVersion: 999,
        attachmentIds: [uploadedId],
        teacherWpFile: { name: 'orphan.md', content: '# should be cleaned up\n' },
        subquestions: [{ id: 's1', prompt: '输入 Flag', points: 5, answers: ['flag{demo}'] }],
      })
      .expect(409);
    expect(await readdir(wpDir)).toEqual(beforeFiles);
    expect(await readFile(join(storageRoot, savedWp.objectKey), 'utf8')).toBe(wpContent);
  });
});
