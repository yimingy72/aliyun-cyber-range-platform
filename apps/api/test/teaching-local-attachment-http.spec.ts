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

const USERS = {
  'teacher-a-token': { id: 'teacher-a', role: 'user', displayName: 'Teacher A', loginUsername: 'teacher-a', ws: 'ws-openstack-a' },
  'teacher-b-token': { id: 'teacher-b', role: 'user', displayName: 'Teacher B', loginUsername: 'teacher-b', ws: 'ws-openstack-b' },
  'teacher-a2-token': { id: 'teacher-a2', role: 'user', displayName: 'Teacher A2', loginUsername: 'teacher-a2', ws: 'ws-openstack-a' },
  'readonly-token': { id: 'learner-a', role: 'user', displayName: 'Learner A', loginUsername: 'learner-a', ws: 'ws-openstack-a' },
} as const;

class FakeAuthGuard implements CanActivate {
  canActivate(ctx: ExecutionContext): boolean {
    const req = ctx.switchToHttp().getRequest();
    const h = req.headers.authorization;
    if (typeof h !== 'string' || !h.startsWith('Bearer ')) throw new UnauthorizedException('Missing bearer token');
    const user = USERS[h.slice(7) as keyof typeof USERS];
    if (!user) throw new UnauthorizedException('Invalid bearer token');
    req.adminUser = user;
    req.authContext = { source: 'oidc' };
    return true;
  }
}

describe('Teaching practical attachments HTTP integration (TEACHING_ATTACHMENT_STORAGE=local)', () => {
  const previous = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith('TEACHING_ATTACHMENT_')));
  let app: INestApplication;
  let storageRoot: string;
  let attachments: Map<string, any>;
  let wps: Map<string, any>;

  beforeEach(async () => {
    let seq = 0;
    attachments = new Map(); wps = new Map();
    const questions = new Map<string, any>(); const versions = new Map<string, any>();
    storageRoot = await mkdtemp(join(tmpdir(), 'teaching-http-local-'));
    for (const k of Object.keys(process.env).filter((k) => k.startsWith('TEACHING_ATTACHMENT_'))) delete process.env[k];
    Object.assign(process.env, { TEACHING_ATTACHMENT_STORAGE: 'local', TEACHING_ATTACHMENT_ENVIRONMENT: 'production', TEACHING_ATTACHMENT_LOCAL_ROOT: storageRoot });

    const prismaMock: any = {
      $executeRaw: jest.fn().mockResolvedValue(1),
      $transaction: jest.fn(async (cb: (tx: unknown) => Promise<unknown>) => cb(prismaMock)),
      cloudAccountContext: { findMany: jest.fn().mockResolvedValue([]), findFirst: jest.fn().mockResolvedValue(null) },
      cloudWorkspace: { findUnique: jest.fn(async ({ where }: any) => ({ id: where.id, archivedAt: null, isReadOnly: false, accountUid: `openstack-project-${where.id}` })) },
      classTeacher: { findMany: jest.fn().mockResolvedValue([]) },
      platformAuditEvent: { create: jest.fn().mockResolvedValue({ id: 'audit-1' }) },
      teachingQuestionAttachment: {
        findUnique: jest.fn(async ({ where }: any) => where.objectKey ? [...attachments.values()].find((r) => r.objectKey === where.objectKey) ?? null : attachments.get(where.id) ?? null),
        findFirst: jest.fn(async ({ where }: any) => [...attachments.values()].find((r) => (!where.id || r.id === where.id) && (!where.cloudWorkspaceId || r.cloudWorkspaceId === where.cloudWorkspaceId) && (!where.linkedAt || r.linkedAt !== null)) ?? null),
        findMany: jest.fn(async ({ where }: any) => [...attachments.values()].filter((r) => (!where.id?.in || where.id.in.includes(r.id)) && (!where.cloudWorkspaceId || r.cloudWorkspaceId === where.cloudWorkspaceId) && (!where.verifiedAt || r.verifiedAt !== null))),
        count: jest.fn(async ({ where }: any) => [...attachments.values()].filter((r) => r.cloudWorkspaceId === where.cloudWorkspaceId && r.uploadedByUserId === where.uploadedByUserId && r.linkedAt === null).length),
        create: jest.fn(async ({ data }: any) => { const r = { ...data, id: `att-${++seq}`, verifiedAt: null, createdAt: new Date() }; attachments.set(r.id, r); return r; }),
        update: jest.fn(async ({ where, data }: any) => { const r = attachments.get(where.id); if (!r) throw new Error('Not found'); Object.assign(r, data); return r; }),
        updateMany: jest.fn(async ({ where, data }: any) => { let count = 0; for (const r of attachments.values()) if ((!where.id?.in || where.id.in.includes(r.id)) && (where.linkedAt !== null || r.linkedAt === null)) { Object.assign(r, data); count += 1; } return { count }; }),
        delete: jest.fn(async ({ where }: any) => { const r = attachments.get(where.id); attachments.delete(where.id); return r; }),
      },
      teachingQuestionWp: {
        findUnique: jest.fn(async ({ where }: any) => [...wps.values()].find((r) => (!where.id || r.id === where.id) && (!where.objectKey || r.objectKey === where.objectKey) && (!where.cloudWorkspaceId || r.cloudWorkspaceId === where.cloudWorkspaceId)) ?? null),
        upsert: jest.fn(async ({ where, create }: any) => { const ex = [...wps.values()].find((r) => r.objectKey === where.objectKey); if (ex) return ex; const r = { ...create, id: `wp-${++seq}` }; wps.set(r.id, r); return r; }),
      },
      theoryQuestion: {
        create: jest.fn(async ({ data }: any) => { const r = { ...data, id: `q-${++seq}`, currentVersionId: null, createdAt: new Date(), updatedAt: new Date(), deletedAt: null }; questions.set(r.id, r); return r; }),
        findUnique: jest.fn(async ({ where }: any) => { const r = questions.get(where.id); if (!r || (where.cloudWorkspaceId && r.cloudWorkspaceId !== where.cloudWorkspaceId) || (where.deletedAt === null && r.deletedAt !== null)) return null; return { ...r, createdBy: { id: r.createdByUserId, displayName: r.createdByUserId, loginUsername: r.createdByUserId } }; }),
        update: jest.fn(async ({ where, data }: any) => { const r = questions.get(where.id)!; Object.assign(r, data, { updatedAt: new Date() }); return { ...r, createdBy: { id: r.createdByUserId, displayName: r.createdByUserId, loginUsername: r.createdByUserId }, currentVersion: r.currentVersionId ? versions.get(r.currentVersionId) : null }; }),
        findMany: jest.fn().mockResolvedValue([]),
      },
      theoryQuestionVersion: {
        create: jest.fn(async ({ data }: any) => { const r = { ...data, id: `qv-${++seq}`, defaultPoints: new Prisma.Decimal(data.defaultPoints), createdAt: new Date() }; versions.set(r.id, r); return r; }),
        findFirst: jest.fn(async ({ where }: any) => { const r = versions.get(where.id); return r && r.questionId === where.questionId ? r : null; }),
      },
    };
    const accessMock = {
      teaching: jest.fn(async (actor: { id: string }, _p: string, wsId: string) => {
        const userWs = actor.id === 'teacher-b' ? 'ws-openstack-b' : 'ws-openstack-a';
        const ok = actor.id.startsWith('teacher-') && userWs === wsId;
        return { platformAdmin: false, member: userWs === wsId, grants: ok ? [{ id: `g-${actor.id}`, userId: actor.id, roleKey: 'custom_teacher', permissions: ['module.teaching.access', 'teaching.question.manage', 'teaching.question.read'], scopeType: 'workspace' as const, scopeId: wsId, status: 'active' as const, userStatus: 'active' as const }] : [] };
      }),
    };
    const mod = await Test.createTestingModule({
      controllers: [TeachingTheoryContentController],
      providers: [
        TeachingTheoryContentService, WorkspaceAttachmentStorage,
        { provide: PrismaService, useValue: prismaMock }, { provide: PlatformAccessService, useValue: accessMock },
        { provide: TeachingClassService, useValue: { workspaceId: jest.fn(async (_a: unknown, req?: string) => req || 'ws-openstack-a') } },
        { provide: SystemConfigService, useValue: { getAccountContextById: jest.fn() } },
      ],
    }).overrideGuard(AdminAuthGuard).useClass(FakeAuthGuard).compile();
    app = mod.createNestApplication();
    await app.init();
  });

  afterEach(async () => {
    await app.close();
    await rm(storageRoot, { recursive: true, force: true });
    for (const k of Object.keys(process.env).filter((k) => k.startsWith('TEACHING_ATTACHMENT_'))) delete process.env[k];
    Object.assign(process.env, previous);
  });

  it('supports end-to-end local upload, WP save, streaming download headers, workspace isolation, concurrent-reupload safety & orphan cleanup', async () => {
    const srv = app.getHttpServer();
    const as = (token: keyof typeof USERS, ws: string) => ({
      post: (p: string) => request(srv).post(p).set('Authorization', `Bearer ${token}`).set('x-cloud-workspace-id', ws),
      get: (p: string) => request(srv).get(p).set('Authorization', `Bearer ${token}`).set('x-cloud-workspace-id', ws),
      patch: (p: string) => request(srv).patch(p).set('Authorization', `Bearer ${token}`).set('x-cloud-workspace-id', ws),
      del: (p: string) => request(srv).delete(p).set('Authorization', `Bearer ${token}`).set('x-cloud-workspace-id', ws),
    });
    const ta = as('teacher-a-token', 'ws-openstack-a');
    const tb = as('teacher-b-token', 'ws-openstack-b');

    // Auth & upload policy
    await request(srv).post('/admin/teaching/theory/attachments').attach('file', Buffer.from('x'), 'a.txt').expect(401);
    await as('readonly-token', 'ws-openstack-a').post('/admin/teaching/theory/attachments').attach('file', Buffer.from('x'), 'a.txt').expect(403);
    await ta.post('/admin/teaching/theory/attachments').attach('file', Buffer.from('<html>bad</html>'), { filename: 'note.txt', contentType: 'text/html' }).expect(400);
    await ta.post('/admin/teaching/theory/attachments').attach('file', Buffer.from('not-a-pdf'), { filename: 'fake.pdf', contentType: 'application/pdf' }).expect(400);

    // Valid upload + 0600 permissions
    const payload = Buffer.from('OpenStack 实操题附件内容\nflag{demo}\n');
    const uploadedId = (await ta.post('/admin/teaching/theory/attachments').attach('file', payload, { filename: '实验资料.txt', contentType: 'text/plain' }).expect(201)).body.id as string;
    const stored = attachments.get(uploadedId)!;
    expect(stored.objectKey).toMatch(new RegExp(`^training/production/question-attachments/${workspaceKeySegment('ws-openstack-a')}/[a-f0-9]{64}$`));
    const diskPath = join(storageRoot, stored.objectKey);
    expect(await readFile(diskPath)).toEqual(payload);
    expect((await stat(diskPath)).mode & 0o777).toBe(0o600);

    // Question + teacher WP save + streaming download headers + cross-workspace block + linked delete 409
    const wpContent = '# OpenStack 教师参考 WriteUp\n\n步骤 1...\n';
    const qId = (await ta.post('/admin/teaching/theory/questions').send({ type: 'practical', title: 'OpenStack 实操题', prompt: '请根据附件完成分析。', attachmentIds: [uploadedId], teacherWpFile: { name: '参考题解.md', content: wpContent }, subquestions: [{ id: 's1', prompt: '输入 Flag', points: 5, answers: ['flag{demo}'] }] }).expect(201)).body.id as string;
    const savedWp = [...wps.values()][0];
    expect(savedWp.objectKey).toMatch(new RegExp(`^training/production/teacher-wp/${workspaceKeySegment('ws-openstack-a')}/[a-f0-9]{64}$`));
    expect(await readFile(join(storageRoot, savedWp.objectKey), 'utf8')).toBe(wpContent);

    const dl = await ta.get(`/admin/teaching/theory/questions/${qId}/attachments/${uploadedId}`).expect(200);
    expect(dl.body).toEqual(payload);
    expect(dl.headers).toMatchObject({ 'content-type': 'application/octet-stream', 'content-length': String(payload.length), 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff' });
    expect(dl.headers['content-disposition']).toContain('attachment;');
    expect(dl.headers['content-disposition']).toContain(encodeURIComponent('实验资料.txt'));
    await tb.get(`/admin/teaching/theory/questions/${qId}/attachments/${uploadedId}`).expect(404);
    await as('teacher-b-token', 'ws-openstack-a').get(`/admin/teaching/theory/questions/${qId}/attachments/${uploadedId}`).expect(403);
    await ta.del(`/admin/teaching/theory/attachments/${uploadedId}`).expect(409);

    // Unlinked upload/delete in ws-b + cross-workspace/same-workspace owner checks + concurrent re-upload safety
    const tempId = (await tb.post('/admin/teaching/theory/attachments').attach('file', Buffer.from('temp-ws-b'), { filename: 'temp.txt', contentType: 'text/plain' }).expect(201)).body.id as string;
    const tempPath = join(storageRoot, attachments.get(tempId)!.objectKey);
    await ta.del(`/admin/teaching/theory/attachments/${tempId}`).expect(404);
    await tb.del(`/admin/teaching/theory/attachments/${tempId}`).expect(200).expect({ id: tempId, deleted: true });
    await expect(stat(tempPath)).rejects.toThrow();
    expect(await readdir(dirname(tempPath))).toEqual([]);
    expect(await readFile(diskPath)).toEqual(payload);

    const dupId = (await tb.post('/admin/teaching/theory/attachments').attach('file', Buffer.from('concurrent-same-content'), { filename: 'same.txt', contentType: 'text/plain' }).expect(201)).body.id as string;
    const dupPath = join(storageRoot, attachments.get(dupId)!.objectKey);
    (app.get(PrismaService) as any).teachingQuestionAttachment.delete.mockImplementationOnce(async ({ where }: any) => {
      const removed = attachments.get(where.id)!; attachments.delete(where.id); attachments.set('att-concurrent-reupload', { ...removed, id: 'att-concurrent-reupload' }); return removed;
    });
    await tb.del(`/admin/teaching/theory/attachments/${dupId}`).expect(200).expect({ id: dupId, deleted: true });
    expect(await readFile(dupPath, 'utf8')).toBe('concurrent-same-content');
    expect((app.get(PrismaService) as any).platformAuditEvent.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ action: 'teaching_attachment_delete', targetId: dupId, targetType: 'teaching_question_attachment' }) }));

    const draftId = (await ta.post('/admin/teaching/theory/attachments').attach('file', Buffer.from('draft-file'), { filename: 'draft.txt', contentType: 'text/plain' }).expect(201)).body.id as string;
    await as('teacher-a2-token', 'ws-openstack-a').del(`/admin/teaching/theory/attachments/${draftId}`).expect(403);

    // Failed question update cleans up orphaned WP file
    const wpDir = dirname(join(storageRoot, savedWp.objectKey));
    const beforeFiles = await readdir(wpDir);
    await ta.patch(`/admin/teaching/theory/questions/${qId}`).send({ type: 'practical', title: '冲突更新', prompt: '题干', expectedVersion: 999, attachmentIds: [uploadedId], teacherWpFile: { name: 'orphan.md', content: '# orphan\n' }, subquestions: [{ id: 's1', prompt: '输入 Flag', points: 5, answers: ['flag{demo}'] }] }).expect(409);
    expect(await readdir(wpDir)).toEqual(beforeFiles);
    expect(await readFile(join(storageRoot, savedWp.objectKey), 'utf8')).toBe(wpContent);
  });
});
