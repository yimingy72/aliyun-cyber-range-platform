import { Optional } from '@nestjs/common';
import { WorkspaceAttachmentStorage } from './workspace-attachment-storage';
import { checkedVisibleNodes, frozenTeachingTemplate, listTeachingTemplates, requireFrozenTeachingTemplates, requireTeachingTemplateSource, teacherTemplate } from './teaching-template-source';
import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma, type TheoryQuestionVersion } from '@aliyun-cyber-range/database/generated/client';
import { pinLegacyAttemptPapersBatch, storeAttemptPapers } from '../assessment/assessment-paper-snapshot';
import { checkPaper, practicalScoringVersion, theoryScoringVersion, type FrozenQuestion } from '../assessment/theory-assessment-paper';
import { runInSystemCloudWorkspaceScope } from '../auth/cloud-workspace-scope';
import type { AuthenticatedPlatformRequest } from '../auth/request-auth-context';
import { lockAuthorization } from '../authorization/authorization-invariants';
import { recordPlatformAudit } from '../authorization/platform-audit';
import type { PermissionKey } from '../authorization/permission-catalog';
import { hasTeachingPermission } from '../authorization/platform-access';
import { PlatformAccessService } from '../authorization/platform-access.service';
import { PrismaService } from '../database/prisma.service';
import { TeachingClassService } from './teaching-class.service';
import type { AttachmentSummary, PracticalSubquestion, TheoryChoice, TheoryCopyInput, TheoryListQuery, TheoryPage, TheoryPaperDetail, TheoryPaperInput, TheoryPaperRow,
  TheoryQuestionDetail, TheoryQuestionInput, TheoryQuestionRow, TheoryVisibility, TheoryVisibilityInput } from './theory-content-contract';
import { attachmentSelect, checkedAttachment, type AttachmentUpload } from './practical-attachment';
import { attachmentObject, attachmentStorage, deleteAttachmentObject, objectSelect, openSavedAttachmentStream, withVerifiedAttachmentObjects, type CheckAttachmentObjects, type ObjectReference, writeAttachmentObject } from './practical-attachment-store';
import { frozenTeachingImage, listTeachingImages, requireFrozenTeachingImages, requireTeachingImageSource } from './teaching-image-source';
import { searchLibrary } from './teaching-library-search';
import { contentCopyTitle, contentListQuery, contentVersionId, contentVisibility, contentVisibilityChange, expectContentVersion, maxPaperQuestions, newPaperVersion,
  newQuestionVersion, questionTagSearch, theoryStemPreview } from './theory-content-input';

const creator = { select: { id: true, displayName: true, loginUsername: true } } as const;
const questionSummary = {
  id: true, version: true, title: true, prompt: true, description: true, type: true, knowledgeType: true, tags: true, defaultPoints: true,
  attachments: true, imageSource: true, templateSource: true, teacherWp: true,
} as const;
const questionList = { createdBy: creator, currentVersion: { select: questionSummary } } as const;
const paperSummary = { id: true, version: true, title: true, description: true, questionCount: true, totalPoints: true,
  practicalQuestionCount: true, practicalPoints: true } as const;
const environmentQuestion: Prisma.TheoryQuestionVersionWhereInput = { type:'practical', OR:[
  {imageSource: {not:Prisma.AnyNull}}, {templateSource:{not:Prisma.AnyNull}},
] };
const paperList = { createdBy: creator, currentVersion: { select: { ...paperSummary,
  _count: { select: { items: { where: { questionVersion: environmentQuestion } } } },
} } } as const;
const orderedItems = {
  orderBy: { position: 'asc' },
  include: { questionVersion: { include: { question: true } } },
} as const;
const order = [{ createdAt: 'desc' }, { id: 'asc' }] as const;
type QuestionRoot = Prisma.TheoryQuestionGetPayload<{ include: typeof questionList }>;
type PaperRoot = Prisma.TheoryPaperGetPayload<{ include: typeof paperList }>;
type PaperVersionWithItems = Prisma.TheoryPaperVersionGetPayload<{ include: { items: typeof orderedItems } }>;
type PaperEntries = ReturnType<typeof newPaperVersion>['items'];
type ContentAccess = { actorId: string; workspaceId: string; platformAdmin: boolean };
type ContentRoot = Pick<QuestionRoot, 'id' | 'cloudWorkspaceId' | 'createdByUserId' | 'createdBy' | 'visibility' | 'createdAt' | 'updatedAt' | 'deletedAt'>;

function unfinishedTask(now: Date): Prisma.TheoryAssessmentTaskWhereInput {
  return { OR: [{ publishedAt: null }, { closesAt: { gt: now } }] };
}

@Injectable()
export class TeachingTheoryContentService {
  constructor(private readonly prisma: PrismaService, private readonly access: PlatformAccessService, private readonly classes: TeachingClassService,
    @Optional() private readonly fileStorage?: WorkspaceAttachmentStorage) {}

  storageForFile = (file: ObjectReference) => this.fileStorage?.forFile(file) ?? attachmentStorage();

  templateCandidates(request: AuthenticatedPlatformRequest, input: TheoryListQuery) {
    return runInSystemCloudWorkspaceScope(() => this.prisma.$transaction(async tx => {
      if (Object.keys(input).some(key => !['page', 'pageSize', 'search'].includes(key))) throw new BadRequestException('模板筛选参数无效。');
      const {page,pageSize,search}=contentListQuery(input,'questions');
      const scope=await this.resolveScope(request,['teaching.question.manage','teaching.template.use'],tx);
      return listTeachingTemplates(tx,scope.workspaceId,page,pageSize,search);
    }, {isolationLevel:'RepeatableRead'}));
  }

  templateCandidate(request:AuthenticatedPlatformRequest,id:string,versionId:string) {
    if (typeof versionId!=='string'||!versionId.trim()||versionId.length>192) throw new BadRequestException('请选择有效模板版本。');
    return runInSystemCloudWorkspaceScope(()=>this.prisma.$transaction(async tx=>{
      const scope=await this.resolveScope(request,['teaching.question.manage','teaching.template.use'],tx);
      return teacherTemplate(await requireTeachingTemplateSource(tx,scope.workspaceId,versionId,id));
    }));
  }

  imageCandidates(request: AuthenticatedPlatformRequest, input: TheoryListQuery) {
    return runInSystemCloudWorkspaceScope(() => this.prisma.$transaction(async tx => {
      if (Object.keys(input).some(key => !['page', 'pageSize', 'search'].includes(key))) throw new BadRequestException('镜像筛选参数无效。');
      const { page, pageSize, search } = contentListQuery(input, 'questions');
      const scope = await this.resolveScope(request, ['teaching.question.manage', 'teaching.image.use'], tx);
      return listTeachingImages(tx, scope.workspaceId, page, pageSize, search);
    }));
  }

  authors(request: AuthenticatedPlatformRequest, resource: 'questions' | 'papers', input: TheoryListQuery) {
    return runInSystemCloudWorkspaceScope(async () => {
      const { search } = contentListQuery(input, resource);
      const scope = await this.resolveScope(request, resource === 'questions' ? 'teaching.question.read' : 'teaching.paper.read', this.prisma);
      const active = { cloudWorkspaceId: scope.workspaceId, visibility: 'public' as const, deletedAt: null, currentVersionId: { not: null } };
      const rows = await this.prisma.platformUser.findMany({
        where: {
          ...(resource === 'questions' ? { theoryQuestions: { some: active } } : { theoryPapers: { some: active } }),
          ...(search ? { OR: [
            { displayName: { contains: search, mode: 'insensitive' } },
            { displayName: null, loginUsername: { contains: search, mode: 'insensitive' } },
          ] } : {}),
        },
        orderBy: [{ displayName: 'asc' }, { id: 'asc' }], take: 51, ...creator,
      });
      return { items: rows.slice(0, 50).map(contentCreator), truncated: rows.length > 50 };
    });
  }

  questionTags(request: AuthenticatedPlatformRequest, input: unknown) {
    return runInSystemCloudWorkspaceScope(async () => {
      const search = questionTagSearch(input);
      const scope = await this.resolveScope(request, 'teaching.question.read', this.prisma);
      const rows = await this.prisma.$queryRaw<{ tag: string }[]>`
        SELECT DISTINCT tag
        FROM "TheoryQuestion" q
        JOIN "TheoryQuestionVersion" v ON v.id = q."currentVersionId"
        CROSS JOIN LATERAL unnest(v.tags) AS tags(tag)
        WHERE q."cloudWorkspaceId" = ${scope.workspaceId} AND q."deletedAt" IS NULL
          AND ((q.visibility = 'public' AND v.visibility = 'public') OR q."createdByUserId" = ${scope.actorId})
          AND (${search} = '' OR strpos(lower(tag), lower(${search})) > 0)
        ORDER BY tag
        LIMIT 51
      `;
      return { items: rows.slice(0, 50).map(row => row.tag), truncated: rows.length > 50 };
    });
  }

  questions(request: AuthenticatedPlatformRequest, input: TheoryListQuery): Promise<TheoryPage<TheoryQuestionRow>> {
    return runInSystemCloudWorkspaceScope(async () => {
      const query = contentListQuery(input, 'questions');
      const scope = await this.resolveScope(request, 'teaching.question.read', this.prisma);
      const [canManage, canEdit] = await this.listActions(request, scope, 'teaching.question.manage');
      const where: Prisma.TheoryQuestionWhereInput = {
        ...listScope(scope, query),
        currentVersion: {
          is: {
            ...(query.type ? { type: query.type } : {}),
            ...(query.category ? { AND: [{ type: query.category === 'practical' ? 'practical' : { not: 'practical' } }] } : {}),
            ...(query.knowledgeType ? { knowledgeType: query.knowledgeType } : {}),
            ...(query.tag ? { tags: { has: query.tag } } : {}),
            ...(query.search ? { OR: [
              ...searchTerms(query.search),
              { prompt: { contains: query.search, mode: 'insensitive' } },
            ] } : {}),
          },
        },
      };
      const matches = query.keyword ? await searchLibrary(this.prisma, 'questions', scope, { ...query, keyword: query.keyword }) : null;
      const [rows, total] = await Promise.all([
        this.prisma.theoryQuestion.findMany({ where: matches ? { ...where, id: { in: matches.ids } } : where,
          orderBy: [...order], skip: matches ? 0 : (query.page - 1) * query.pageSize, take: query.pageSize, include: questionList }),
        matches?.total ?? this.prisma.theoryQuestion.count({ where }),
      ]);
      const referenced = canManage ? await this.usedQuestionIds(rows.map(row => row.id), this.prisma) : new Set<string>();
      return { page: query.page, pageSize: query.pageSize, total, items: rows.map(row =>
        questionRow(row, row.currentVersion!, allowedActions(row, canManage, canEdit, referenced.has(row.id)))) };
    });
  }

  selectionScores(request: AuthenticatedPlatformRequest, versionIds: unknown) {
    if (!Array.isArray(versionIds) || !versionIds.length || versionIds.length > maxPaperQuestions)
      throw new BadRequestException('请选择有效数量的实操题。');
    const ids = versionIds.map(value => contentVersionId(value, null));
    if (new Set(ids).size !== ids.length) throw new BadRequestException('选中的题目版本重复。');
    return runInSystemCloudWorkspaceScope(async () => {
      const scope = await this.resolveScope(request, 'teaching.question.read', this.prisma);
      const versions = await this.prisma.theoryQuestionVersion.findMany({
        where: { id: { in: ids }, type: 'practical', question: { cloudWorkspaceId: scope.workspaceId, deletedAt: null } },
        select: { id: true, questionId: true, visibility: true, subquestions: true,
          question: { select: { cloudWorkspaceId: true, deletedAt: true, visibility: true, createdByUserId: true } } },
      });
      const byVersion = new Map(versions.map(version => [version.id, version]));
      return ids.map(id => {
        const version = byVersion.get(id);
        if (!version || !readableVersion(scope, version.question, version)) throw new NotFoundException('选中的实操题版本不可用，请重新选择。');
        return { questionId: version.questionId, versionId: id,
          subquestions: practicalQuestions(version.subquestions).map(({ id, prompt, points }) => ({ id, prompt, points })) };
      });
    });
  }

  question(request: AuthenticatedPlatformRequest, id: string, versionId?: string) {
    return runInSystemCloudWorkspaceScope(async () => {
      const scope = await this.resolveScope(request, 'teaching.question.read', this.prisma);
      const { root, version } = await this.loadQuestion(scope, id, versionId, this.prisma);
      const [canManage, canEdit] = await this.listActions(request, scope, 'teaching.question.manage');
      const used = canManage && (await this.usedQuestionIds([id], this.prisma)).has(id);
      const wp = version.teacherWpObjectId && await this.prisma.teachingQuestionWp.findUnique({ where: { id: version.teacherWpObjectId, cloudWorkspaceId: scope.workspaceId }, select: { name: true } });
      return questionDetail(root, version, allowedActions(root, canManage, row => version.id === root.currentVersionId && canEdit(row), used), wp ? wp.name : null);
    });
  }

  async uploadAttachment(request: AuthenticatedPlatformRequest, file: AttachmentUpload | undefined) {
    const { name, bytes } = checkedAttachment(file);
    const initial = await this.write(tx => this.resolveScope(request, 'teaching.question.manage', tx, true));
    const storage = await (this.fileStorage?.forUpload(initial.workspaceId) ?? attachmentStorage());
    const reserved = await this.write(async tx => {
      const scope = await this.resolveScope(request, 'teaching.question.manage', tx, true);
      if (scope.workspaceId !== initial.workspaceId || scope.actorId !== initial.actorId) throw new ConflictException('当前教学空间发生变化，请重新上传附件。');
      const object = attachmentObject(storage, scope.workspaceId, scope.actorId, name, bytes);
      const select = { ...attachmentSelect, ...objectSelect };
      const existing = await tx.teachingQuestionAttachment.findUnique({ where: { objectKey: object.objectKey }, select });
      if (existing) return { row: existing, storage };
      const pending = { cloudWorkspaceId: scope.workspaceId, uploadedByUserId: scope.actorId, linkedAt: null };
      if (await tx.teachingQuestionAttachment.count({ where: { ...pending, createdAt: { gt: new Date(Date.now() - 86_400_000) } } }) >= 25) {
        throw new ConflictException('待引用的附件已达上限，请先保存题目或稍后重试。');
      }
      return { row: await tx.teachingQuestionAttachment.create({ data: { name, ...object, ...pending }, select }), storage };
    });
    await writeAttachmentObject(reserved.storage, reserved.row, bytes);
    return this.write(async tx => {
      const scope = await this.resolveScope(request, 'teaching.question.manage', tx, true);
      return tx.teachingQuestionAttachment.update({ where: { id: reserved.row.id, cloudWorkspaceId: scope.workspaceId, uploadedByUserId: scope.actorId },
        data: { verifiedAt: new Date() }, select: attachmentSelect });
    });
  }

  questionAttachment(request: AuthenticatedPlatformRequest, id: string, attachmentId: string, versionId?: string) {
    return runInSystemCloudWorkspaceScope(async () => {
      const scope = await this.resolveScope(request, 'teaching.question.read', this.prisma);
      const { version } = await this.loadQuestion(scope, id, versionId, this.prisma);
      if (!attachmentSummaries(version.attachments).some(file => file.id === attachmentId)) throw new NotFoundException('附件不存在或无权下载。');
      const file = await this.prisma.teachingQuestionAttachment.findFirst({ where: { id: attachmentId, cloudWorkspaceId: scope.workspaceId, linkedAt: { not: null } },
        select: { ...attachmentSelect, ...objectSelect } });
      if (!file) throw new NotFoundException('附件不存在或无权下载。');
      const { stream } = await openSavedAttachmentStream(file, this.storageForFile);
      return { ...file, stream };
    });
  }

  async deleteAttachment(request: AuthenticatedPlatformRequest, attachmentId: string) {
    const removed = await this.write(async tx => {
      const scope = await this.resolveScope(request, 'teaching.question.manage', tx, true);
      const file = await tx.teachingQuestionAttachment.findFirst({
        where: { id: attachmentId, cloudWorkspaceId: scope.workspaceId },
        select: { ...attachmentSelect, ...objectSelect, uploadedByUserId: true, linkedAt: true },
      });
      if (!file) throw new NotFoundException('附件不存在或无权删除。');
      if (!scope.platformAdmin && file.uploadedByUserId !== scope.actorId) throw new ForbiddenException('只有上传人或平台管理员可以删除未引用附件。');
      if (file.linkedAt !== null) throw new ConflictException('附件已被题目引用，无法直接删除。');
      await tx.teachingQuestionAttachment.delete({ where: { id: file.id } });
      await recordPlatformAudit(tx, request, 'teaching_attachment_delete', file.id,
        { objectKey: file.objectKey, name: file.name, size: file.size }, 'teaching_question_attachment');
      return file;
    });
    try {
      const stillReferenced = await runInSystemCloudWorkspaceScope(() =>
        this.prisma.teachingQuestionAttachment.findUnique({ where: { objectKey: removed.objectKey }, select: { id: true } }),
      );
      if (!stillReferenced) {
        const storage = await this.storageForFile(removed);
        await deleteAttachmentObject(storage, removed);
      }
    } catch {
      // Best-effort physical cleanup after DB deletion & audit commit.
    }
    return { id: removed.id, deleted: true as const };
  }

  async saveQuestion(request: AuthenticatedPlatformRequest, input: TheoryQuestionInput, id?: string) {
    const values = newQuestionVersion(input);
    const context = async (tx: Prisma.TransactionClient) => {
      const scope = await this.resolveScope(request, 'teaching.question.manage', tx, true);
      const current = id ? await this.loadQuestion(scope, id, undefined, tx) : null;
      const visibility = current?.root.visibility ?? contentVisibility(input.visibility, 'public');
      if (current) {
        this.assertAuthor(scope, current.root);
        expectContentVersion(input.expectedVersion, current.version.version);
      }
      return { scope, current, visibility };
    };
    const file = values.type === 'practical' ? input.teacherWpFile : undefined;
    const wpUpload = file && await this.storeQuestionWp(file.name, values.teacherWp, context);
    try {
      return await this.write(async (tx, checkObjects) => {
        const { scope, current, visibility } = await context(tx);
        if (current && input.learnerExplanation === undefined) values.learnerExplanation = current.version.learnerExplanation;
        let teacherWpObjectId: string | null = null;
        if (wpUpload) {
          if (wpUpload.cloudWorkspaceId !== scope.workspaceId || wpUpload.uploadedByUserId !== scope.actorId) {
            throw new ConflictException('当前教学空间发生变化，请重新上传 WP。');
          }
          const object = await tx.teachingQuestionWp.upsert({
            where: { objectKey: wpUpload.objectKey }, create: wpUpload.record, update: {}, select: { id: true },
          });
          teacherWpObjectId = object.id;
        } else if (values.type === 'practical' && current?.version.type === 'practical'
          && (input.teacherWp === undefined || values.teacherWp === current.version.teacherWp)) {
          values.teacherWp = current.version.teacherWp;
          teacherWpObjectId = current.version.teacherWpObjectId;
        }
        return this.appendQuestion(request, scope, tx, { ...values, teacherWpObjectId }, visibility, current, checkObjects);
      });
    } catch (error) {
      if (wpUpload) {
        await runInSystemCloudWorkspaceScope(async () => {
          const referenced = await this.prisma.teachingQuestionWp.findUnique({ where: { objectKey: wpUpload.objectKey }, select: { id: true } });
          if (!referenced) await deleteAttachmentObject(wpUpload.storage, wpUpload.reference);
        }).catch(() => undefined);
      }
      throw error;
    }
  }

  private async storeQuestionWp(name: string, markdown: string,
    context: (tx: Prisma.TransactionClient) => Promise<{ scope: ContentAccess }>) {
    const { scope } = await this.write(context);
    const storage = await (this.fileStorage?.forUpload(scope.workspaceId) ?? attachmentStorage());
    const bytes = Buffer.from(markdown, 'utf8');
    const object = attachmentObject(storage, scope.workspaceId, scope.actorId, name, bytes, 'teacher-wp');
    const reference = { ...object, cloudWorkspaceId: scope.workspaceId };
    await writeAttachmentObject(storage, reference, bytes);
    const record = { name, cloudWorkspaceId: scope.workspaceId, uploadedByUserId: scope.actorId, ...object };
    return { ...record, storage, reference, record };
  }

  setQuestionVisibility(request: AuthenticatedPlatformRequest, id: string, input: TheoryVisibilityInput) {
    const visibility = contentVisibilityChange(input?.visibility);
    return this.write(async (tx, checkObjects) => {
      const scope = await this.resolveScope(request, 'teaching.question.manage', tx, true);
      const { root, version } = await this.loadQuestion(scope, id, undefined, tx);
      this.assertAuthor(scope, root);
      expectContentVersion(input.expectedVersion, version.version);
      if (root.visibility === visibility) return visibilityReceipt(id, version);
      if (visibility === 'private') {
        const references = await tx.theoryPaper.findMany({
          where: { cloudWorkspaceId: scope.workspaceId, visibility: 'public', deletedAt: null,
            currentVersion: { is: { items: { some: { questionVersion: { questionId: id } } } } } },
          select: { id: true, currentVersion: { select: { title: true } } }, orderBy: { id: 'asc' }, take: 20,
        });
        if (references.length) throw new ConflictException({ code: 'QUESTION_IN_PUBLIC_PAPER', message: '题目正被公开试卷引用，请先调整试卷。',
          papers: references.map(row => ({ id: row.id, title: row.currentVersion!.title })) });
      }
      const { id: previousId, createdAt, options, subquestions, attachments, imageSource, templateSource, visibleNodes, ...content } = version;
      if (version.type === 'practical' && visibility === 'public') {
        const ids = attachmentSummaries(attachments).map(file => file.id);
        if (!imageSource && !templateSource && !ids.length) throw new BadRequestException('请选择实操环境或上传至少一份题目附件。');
        await this.verifyQuestionAttachments(tx, scope, ids, checkObjects, version);
      }
      if (imageSource && visibility === 'public') {
        await this.resolveScope(request, 'teaching.image.use', tx, true, scope.workspaceId);
        await requireTeachingImageSource(tx, scope.workspaceId, frozenTeachingImage(imageSource)!);
      }
      if (templateSource && visibility === 'public') {
        await this.resolveScope(request,'teaching.template.use',tx,true,scope.workspaceId);
        await requireTeachingTemplateSource(tx,scope.workspaceId,frozenTeachingTemplate(templateSource)!);
      }
      const saved = await tx.theoryQuestionVersion.create({ data: {
        ...content, visibleNodes: storedJson(visibleNodes), ...(templateSource ? {templateSource: storedJson(templateSource)} : {}), ...(imageSource ? { imageSource: storedJson(imageSource) } : {}), version: version.version + 1, visibility, options: storedJson(options),
        subquestions: storedJson(subquestions), attachments: storedJson(attachments),
      } });
      await tx.theoryQuestion.update({ where: { id }, data: { visibility, currentVersionId: saved.id } });
      await recordPlatformAudit(tx, request, 'teaching_question_visibility_update', id,
        { versionId: saved.id, previousVersionId: previousId, visibility }, 'theory_question');
      return visibilityReceipt(id, saved);
    });
  }

  copyQuestion(request: AuthenticatedPlatformRequest, id: string, input: TheoryCopyInput = {}) {
    return this.write(async (tx, checkObjects) => {
      const scope = await this.resolveScope(request, ['teaching.question.manage', 'teaching.question.read'], tx, true);
      const { version } = await this.loadQuestion(scope, id, input?.versionId, tx);
      const values = newQuestionVersion({
        ...version, visibleNodes: checkedVisibleNodes(version.visibleNodes, frozenTeachingTemplate(version.templateSource)), title: contentCopyTitle(input?.title, version.title),
        options: version.options as TheoryChoice[], defaultPoints: version.defaultPoints.toNumber(), subquestions: practicalQuestions(version.subquestions),
        attachmentIds: attachmentSummaries(version.attachments).map(file => file.id),
      });
      return this.appendQuestion(request, scope, tx, { ...values, teacherWpObjectId: version.teacherWpObjectId }, 'private', null, checkObjects, version);
    });
  }

  deleteQuestion(request: AuthenticatedPlatformRequest, id: string, expectedVersion: number) {
    return this.write(async tx => {
      const scope = await this.resolveScope(request, 'teaching.question.manage', tx, true);
      const { root, version } = await this.loadQuestion(scope, id, undefined, tx);
      this.assertAuthor(scope, root);
      expectContentVersion(expectedVersion, version.version);
      if ((await this.usedQuestionIds([id], tx)).has(id)) throw new ConflictException({ code: 'QUESTION_REFERENCED', message: '试卷版本仍引用这道题，无法删除。' });
      await tx.theoryQuestion.update({ where: { id }, data: { deletedAt: new Date() } });
      await recordPlatformAudit(tx, request, 'teaching_question_delete', id, { versionId: version.id }, 'theory_question');
      return { id, deleted: true as const };
    });
  }

  papers(request: AuthenticatedPlatformRequest, input: TheoryListQuery): Promise<TheoryPage<TheoryPaperRow>> {
    return runInSystemCloudWorkspaceScope(async () => {
      const query = contentListQuery(input, 'papers');
      const scope = await this.resolveScope(request, 'teaching.paper.read', this.prisma);
      const [canManage, canEdit] = await this.listActions(request, scope, 'teaching.paper.manage');
      const where: Prisma.TheoryPaperWhereInput = { ...listScope(scope, query),
        currentVersion: { is: query.search ? { OR: searchTerms(query.search) } : {} } };
      const matches = query.keyword || query.category ? await searchLibrary(this.prisma, 'papers', scope, query) : null;
      const [rows, total] = await Promise.all([
        this.prisma.theoryPaper.findMany({ where: matches ? { ...where, id: { in: matches.ids } } : where,
          orderBy: [...order], skip: matches ? 0 : (query.page - 1) * query.pageSize, take: query.pageSize, include: paperList }),
        matches?.total ?? this.prisma.theoryPaper.count({ where }),
      ]);
      const referenced = canManage ? await this.papersWithUnfinishedTasks(rows.map(row => row.id), this.prisma) : new Set<string>();
      return { page: query.page, pageSize: query.pageSize, total, items: rows.map(row =>
        paperRow(row, row.currentVersion!, row.currentVersion!._count.items > 0, allowedActions(row, canManage, canEdit, referenced.has(row.id)))) };
    });
  }

  paper(request: AuthenticatedPlatformRequest, id: string, versionId?: string) {
    return runInSystemCloudWorkspaceScope(async () => {
      const scope = await this.resolveScope(request, 'teaching.paper.read', this.prisma);
      const { root, version } = await this.loadPaper(scope, id, versionId, this.prisma);
      const [canManage, canEdit] = await this.listActions(request, scope, 'teaching.paper.manage');
      const used = canManage && (await this.papersWithUnfinishedTasks([id], this.prisma)).has(id);
      return paperDetail(root, version, allowedActions(root, canManage, row => version.id === root.currentVersionId && canEdit(row), used));
    });
  }

  savePaper(request: AuthenticatedPlatformRequest, input: TheoryPaperInput, id?: string) {
    const values = newPaperVersion(input);
    return this.write(async (tx, checkObjects) => {
      const scope = await this.resolveScope(request, ['teaching.paper.manage', 'teaching.question.read'], tx, true);
      const current = id ? await this.loadPaper(scope, id, undefined, tx) : null;
      const visibility = current?.root.visibility ?? contentVisibility(input.visibility, 'private');
      if (current) {
        this.assertAuthor(scope, current.root);
        expectContentVersion(input.expectedVersion, current.version.version);
      }
      return this.appendPaper(request, scope, tx, values, visibility, current, checkObjects);
    });
  }

  setPaperVisibility(request: AuthenticatedPlatformRequest, id: string, input: TheoryVisibilityInput) {
    const visibility = contentVisibilityChange(input?.visibility);
    return this.write(async tx => {
      const scope = await this.resolveScope(request, ['teaching.paper.manage', 'teaching.question.read'], tx, true);
      const { root, version } = await this.loadPaper(scope, id, undefined, tx);
      this.assertAuthor(scope, root);
      expectContentVersion(input.expectedVersion, version.version);
      if (root.visibility === visibility) return visibilityReceipt(id, version);
      if (visibility === 'public') {
        for (const item of version.items) this.assertQuestionReference(scope, visibility, item.questionVersion, root.createdByUserId);
      }
      const { id: previousId, createdAt, items, ...content } = version;
      const saved = await tx.theoryPaperVersion.create({ data: {
        ...content, version: version.version + 1, visibility,
        items: { createMany: { data: items.map(({ questionVersionId, position, points, subquestionPoints }) =>
          ({ questionVersionId, position, points, subquestionPoints: storedJson(subquestionPoints) })) } },
      } });
      await tx.theoryPaper.update({ where: { id }, data: { visibility, currentVersionId: saved.id } });
      await recordPlatformAudit(tx, request, 'teaching_paper_visibility_update', id,
        { versionId: saved.id, previousVersionId: previousId, visibility }, 'theory_paper');
      return visibilityReceipt(id, saved);
    });
  }

  copyPaper(request: AuthenticatedPlatformRequest, id: string, input: TheoryCopyInput = {}) {
    return this.write(async (tx, checkObjects) => {
      const scope = await this.resolveScope(request, ['teaching.paper.manage', 'teaching.paper.read', 'teaching.question.read'], tx, true);
      const { version } = await this.loadPaper(scope, id, input?.versionId, tx);
      return this.appendPaper(request, scope, tx, {
        title: contentCopyTitle(input?.title, version.title), description: version.description,
        items: version.items.map(item => ({ questionVersionId: item.questionVersionId,
          points: item.questionVersion.type === 'practical' ? undefined : item.points,
          subquestionPoints: item.questionVersion.type === 'practical' ? item.subquestionPoints as Record<string, number> : undefined })),
      }, 'private', null, checkObjects, version.id);
    });
  }

  paperDeletionPreview(request: AuthenticatedPlatformRequest, id: string) {
    return runInSystemCloudWorkspaceScope(() => this.prisma.$transaction(async tx => {
      const scope = await this.resolveScope(request, 'teaching.paper.manage', tx, true);
      const root = await tx.theoryPaper.findFirst({ where: { id, cloudWorkspaceId: scope.workspaceId, deletedAt: null },
        select: { createdByUserId: true, visibility: true, currentVersion: { select: { version: true, title: true } } } });
      if (!root?.currentVersion || (root.visibility === 'private' && !scope.platformAdmin && root.createdByUserId !== scope.actorId)) {
        throw new NotFoundException('试卷不存在或无权查看。');
      }
      this.assertAuthor(scope, root);
      const where = { paperVersion: { paperId: id } };
      const blocking = { ...where, ...unfinishedTask(new Date()) };
      const [active, total] = await Promise.all([
        tx.theoryAssessmentTask.count({ where: blocking }),
        tx.theoryAssessmentTask.count({ where }),
      ]);
      const preview = { ...root.currentVersion, canDelete: active === 0, hasHistory: total > active };
      if (!active) return { ...preview, tasks: [] };
      try {
        const [canReadTask, canEnterTeaching] = await Promise.all(
          (['teaching.task.read', 'module.teaching.access'] as const).map(permission =>
            this.classes.authorizedClassWhere(request.adminUser, scope.workspaceId, permission, false, tx)),
        );
        const tasks = await tx.theoryAssessmentTask.findMany({
          where: { ...blocking, class: { AND: [canReadTask, canEnterTeaching] } },
          orderBy: [{ closesAt: 'asc' }, { id: 'asc' }], take: 5, select: { title: true, className: true },
        });
        return { ...preview, tasks };
      } catch (error) {
        if (!(error instanceof ForbiddenException || error instanceof NotFoundException)) throw error;
        return { ...preview, tasks: [] };
      }
    }, { isolationLevel: 'RepeatableRead' }));
  }

  deletePaper(request: AuthenticatedPlatformRequest, id: string, expectedVersion: number) {
    return this.write(async tx => {
      const scope = await this.resolveScope(request, 'teaching.paper.manage', tx, true);
      const { root, version } = await this.loadPaper(scope, id, undefined, tx);
      this.assertAuthor(scope, root);
      expectContentVersion(expectedVersion, version.version);
      if ((await this.papersWithUnfinishedTasks([id], tx)).has(id)) throw new ConflictException({ code: 'PAPER_REFERENCED', message: '有未结束的任务引用这份试卷，暂时无法删除。' });
      await tx.theoryPaper.update({ where: { id }, data: { deletedAt: new Date() } });
      await recordPlatformAudit(tx, request, 'teaching_paper_delete', id, { versionId: version.id }, 'theory_paper');
      return { id, deleted: true as const };
    });
  }

  async getPublishablePaperVersion(request: AuthenticatedPlatformRequest, paperVersionId: string, workspaceId: string, classId: string,
    tx: Prisma.TransactionClient, checkObjects?: CheckAttachmentObjects) {
    await this.classes.manageable(request.adminUser, classId, workspaceId, 'teaching.paper.read', tx);
    const scope = await this.resolveScope(request, 'teaching.paper.read', tx, false, workspaceId, classId);
    const version = await tx.theoryPaperVersion.findUnique({ where: { id: paperVersionId }, include: { paper: true, items: orderedItems } });
    if (!version || !readableVersion(scope, version.paper, version)) throw new NotFoundException('试卷版本不存在或无权使用。');
    if (!version.items.length) throw new ConflictException('试卷没有可发布的题目。');
    for (const item of version.items) this.assertQuestionReference(scope, version.visibility, item.questionVersion, version.paper.createdByUserId);
    await this.verifyPaperSources(request, tx, workspaceId, version.items, classId);
    if (checkObjects) await this.verifyPracticalReadiness(tx, workspaceId, version.items, checkObjects);
    return version;
  }

  private async verifyPaperSources(request: AuthenticatedPlatformRequest, tx: Prisma.TransactionClient, workspaceId: string,
    items: PaperVersionWithItems['items'], classId?: string) {
    const sources = items.flatMap(item => {
      const source = frozenTeachingImage(item.questionVersion.imageSource);
      return source ? [source] : [];
    });
    if (sources.length) {
      await this.resolveScope(request, 'teaching.image.use', tx, false, workspaceId, classId);
      await requireFrozenTeachingImages(tx, workspaceId, sources);
    }
    const templates = items.flatMap(item => {
      const source = frozenTeachingTemplate(item.questionVersion.templateSource);
      return source ? [source] : [];
    });
    if (templates.length) {
      await this.resolveScope(request, 'teaching.template.use', tx, false, workspaceId, classId);
      await requireFrozenTeachingTemplates(tx, workspaceId, templates);
    }
  }

  private async verifyPracticalReadiness(tx: Prisma.TransactionClient, workspaceId: string, items: PaperVersionWithItems['items'], checkObjects: CheckAttachmentObjects) {
    const unavailable = items.filter(item => item.questionVersion.type === 'practical' && !item.questionVersion.imageSource
      && !item.questionVersion.templateSource && !attachmentSummaries(item.questionVersion.attachments).length);
    if (unavailable.length) throw new ConflictException({
      code: 'PRACTICAL_CONTENT_NOT_READY', message: `实操题尚未准备附件或环境：${unavailable.map(item => item.questionVersion.title).join('、')}。`,
      questionVersionIds: unavailable.map(item => item.questionVersion.id),
    });
    const ids = [...new Set(items.flatMap(item => attachmentSummaries(item.questionVersion.attachments).map(file => file.id)))];
    if (!ids.length) return;
    const files = await tx.teachingQuestionAttachment.findMany({ where: { id: { in: ids }, cloudWorkspaceId: workspaceId,
      linkedAt: { not: null }, verifiedAt: { not: null } }, select: { size: true, ...objectSelect } });
    if (files.length !== ids.length) throw new ConflictException('试卷的实操附件不可用，请核对题目版本。');
    checkObjects(files);
  }

  private async syncPublishedTasks(request: AuthenticatedPlatformRequest, scope: ContentAccess, tx: Prisma.TransactionClient,
    version: PaperVersionWithItems, ownerId: string, checkObjects: CheckAttachmentObjects) {
    // Content writes hold the exclusive authorization lock shared by task and attempt writers.
    const now = new Date();
    const where: Prisma.TheoryAssessmentTaskWhereInput = {
      paperVersion: { paperId: version.paperId }, publishedAt: { not: null }, closesAt: { gt: now },
      class: { cloudWorkspaceId: scope.workspaceId, deletedAt: null },
    };
    const tasks = await tx.theoryAssessmentTask.findMany({ where, select: {
      id: true, classId: true, revision: true, class: { select: { teachers: { select: { userId: true } } } },
      paperVersion: { select: { items: { select: { questionVersionId: true, questionVersion: { select: { imageSource: true, templateSource: true } } } } } },
    } });
    if (!tasks.length) return;
    const sourceKey = (q: { imageSource: Prisma.JsonValue; templateSource: Prisma.JsonValue }) => {
      const image = frozenTeachingImage(q.imageSource), template = frozenTeachingTemplate(q.templateSource);
      return image ? JSON.stringify(['image', image.assetId, image.sourceSnapshotId, image.cloudWorkspaceId, image.provider, image.cloudAccountUid,
        image.cloudAccountContextId, image.regionId, image.zoneId, image.imageId, image.sourceScope])
        : template ? JSON.stringify(['template', template.templateId, template.versionId, template.versionFingerprint, template.cloudWorkspaceId,
          template.provider, template.cloudAccountUid, template.cloudAccountContextId, template.regionId, template.zoneId]) : null;
    };
    const materials = version.items.map(item => ({ item, key: sourceKey(item.questionVersion) })).filter(entry => entry.key !== null);
    const candidates = tasks.map(task => {
      const granted = new Set(task.paperVersion.items.map(item => sourceKey(item.questionVersion)));
      return { task, introduced: materials.filter(entry => !granted.has(entry.key)) };
    });
    const restricted = candidates.filter(entry => entry.introduced.length || version.visibility === 'private');
    const events = restricted.length ? await tx.platformAuditEvent.findMany({ where: { targetType: 'theory_assessment', action: 'theory_assessment_publish',
      targetId: { in: restricted.map(entry => entry.task.id) } }, select: { targetId: true, actorUserId: true }, orderBy: { createdAt: 'asc' } }) : [];
    const publishers = new Map(events.map(event => [event.targetId, event.actorUserId]));
    const permissions = new Map<string, Awaited<ReturnType<PlatformAccessService['teachingScope']>>>();
    const allowed = [];
    const introduced = new Set<PaperVersionWithItems['items'][number]>();
    for (const { task, introduced: additions } of candidates) {
      if (additions.length || version.visibility === 'private') {
        const publisher = publishers.get(task.id);
        if (!publisher) continue;
        let access = permissions.get(publisher);
        if (!access) { access = await this.access.teachingScope({ id: publisher, role: 'user' }, scope.workspaceId, tx); permissions.set(publisher, access); }
        if (!access.platformAdmin && !access.workspaceWide && !task.class.teachers.some(seat => seat.userId === publisher)) continue;
        if (!access.allows('teaching.task.manage', task.classId) || !access.allows('teaching.paper.read', task.classId)
          || version.visibility === 'private' && publisher !== ownerId && !access.platformAdmin
          || additions.some(({ item }) => !access!.allows(item.questionVersion.imageSource ? 'teaching.image.use' : 'teaching.template.use', task.classId))) continue;
      }
      allowed.push(task);
      for (const { item } of additions) introduced.add(item);
    }
    if (!allowed.length) return;
    await this.verifyPaperSources(request, tx, scope.workspaceId, [...introduced]);
    await this.verifyPracticalReadiness(tx, scope.workspaceId, version.items, checkObjects);
    const paper = assessmentPaperSnapshot(version);
    await pinLegacyAttemptPapersBatch(tx, allowed);
    const allowedIds = allowed.map(task => task.id);
    await tx.theoryAssessmentTask.updateMany({
      where: { id: { in: allowedIds } },
      data: { ...paper, paperVersionId: version.id, revision: { increment: 1 } },
    });
    await storeAttemptPapers(tx, allowedIds);
  }

  private async loadQuestion(scope: ContentAccess, id: string, versionId: string | undefined, tx: Prisma.TransactionClient) {
    const root = await tx.theoryQuestion.findUnique({ where: { id, cloudWorkspaceId: scope.workspaceId, deletedAt: null }, include: { createdBy: creator } });
    if (!root || !readableRoot(scope, root)) throw new NotFoundException('题目不存在或无权查看。');
    const version = await tx.theoryQuestionVersion.findFirst({ where: { id: contentVersionId(versionId, root.currentVersionId), questionId: id } });
    if (!version || !readableVersion(scope, root, version)) throw new NotFoundException('题目版本不存在。');
    return { root, version };
  }

  private async loadPaper(scope: ContentAccess, id: string, versionId: string | undefined, tx: Prisma.TransactionClient) {
    const root = await tx.theoryPaper.findUnique({ where: { id, cloudWorkspaceId: scope.workspaceId, deletedAt: null }, include: { createdBy: creator } });
    if (!root || !readableRoot(scope, root)) throw new NotFoundException('试卷不存在或无权查看。');
    const version = await tx.theoryPaperVersion.findFirst({ where: { id: contentVersionId(versionId, root.currentVersionId), paperId: id }, include: { items: orderedItems } });
    if (!version || !readableVersion(scope, root, version)) throw new NotFoundException('试卷版本不存在。');
    return { root, version };
  }

  private async verifyQuestionAttachments(tx: Prisma.TransactionClient, scope: ContentAccess, attachmentIds: string[], checkObjects: CheckAttachmentObjects, previous?: TheoryQuestionVersion) {
    if (!attachmentIds.length) return [];
    const existing = attachmentSummaries(previous?.attachments).map(file => file.id);
    const where = { id: { in: attachmentIds }, cloudWorkspaceId: scope.workspaceId, verifiedAt: { not: null },
      OR: [{ uploadedByUserId: scope.actorId }, { id: { in: existing }, linkedAt: { not: null } }] };
    const files = await tx.teachingQuestionAttachment.findMany({ where, select: { ...attachmentSelect, ...objectSelect } });
    if (files.length !== attachmentIds.length) throw new NotFoundException('部分附件不存在或无权引用。');
    checkObjects(files);
    const attachments = attachmentIds.map(id => {
      const file = files.find(file => file.id === id)!;
      return { id: file.id, name: file.name, size: file.size };
    });
    await tx.teachingQuestionAttachment.updateMany({ where: { ...where, linkedAt: null }, data: { linkedAt: new Date() } });
    return attachments;
  }

  private async appendQuestion(request: AuthenticatedPlatformRequest, scope: ContentAccess, tx: Prisma.TransactionClient,
    values: ReturnType<typeof newQuestionVersion> & { teacherWpObjectId: string | null }, visibility: TheoryVisibility,
    current: { root: ContentRoot; version: TheoryQuestionVersion } | null, checkObjects: CheckAttachmentObjects, source?: TheoryQuestionVersion) {
    const { attachmentIds, imageAssetId, reselectImage, ports, templateVersionId, visibleNodes, ...content } = values;
    const previous = source ?? current?.version;
    const frozen = frozenTeachingImage(previous?.imageSource);
    // Ordinary edits keep the original identity even if the catalog now points the same asset ID elsewhere.
    const keepFrozen = !reselectImage && (imageAssetId === undefined || imageAssetId === frozen?.assetId);
    const selected = values.type === 'practical' && !templateVersionId ? (keepFrozen ? frozen : imageAssetId) : null;
    const oldTemplate=frozenTeachingTemplate(previous?.templateSource);
    const selection=values.type==='practical' && !imageAssetId
      ? (templateVersionId===undefined || templateVersionId===oldTemplate?.versionId ? oldTemplate : templateVersionId) : null;
    let templateSource=null;
    if (selection) {
      await this.resolveScope(request,'teaching.template.use',tx,true,scope.workspaceId);
      templateSource=await requireTeachingTemplateSource(tx,scope.workspaceId,selection);
    }
    const savedNodes=checkedVisibleNodes(visibleNodes ?? (templateSource && oldTemplate?.versionId===templateSource.versionId ? previous?.visibleNodes : []) ?? [],templateSource);
    let imageSource = null;
    if (selected) {
      await this.resolveScope(request, 'teaching.image.use', tx, true, scope.workspaceId);
      imageSource = await requireTeachingImageSource(tx, scope.workspaceId, selected);
    }
    const savedPorts = imageSource ? ports ?? previous?.ports ?? [] : [];
    if (!imageSource && ports?.length) throw new BadRequestException('配置端口前请选择镜像。');
    if (values.type === 'practical' && !imageSource && !templateSource && !attachmentIds.length) {
      throw new BadRequestException('请选择实操环境或上传至少一份题目附件。');
    }
    const attachments = await this.verifyQuestionAttachments(tx, scope, attachmentIds, checkObjects, previous);
    const root = current?.root ?? await tx.theoryQuestion.create({ data: { cloudWorkspaceId: scope.workspaceId, createdByUserId: scope.actorId, visibility } });
    const version = await tx.theoryQuestionVersion.create({ data: { ...content, attachments, visibleNodes: savedNodes, ...(templateSource ? {templateSource} : {}), ...(imageSource ? { imageSource } : {}), ports: savedPorts, questionId: root.id, visibility, version: (current?.version.version ?? 0) + 1 } });
    const saved = await tx.theoryQuestion.update({ where: { id: root.id }, data: { visibility, currentVersionId: version.id }, include: questionList });
    await recordPlatformAudit(tx, request, current ? 'teaching_question_update' : source ? 'teaching_question_copy' : 'teaching_question_create',
      root.id, { versionId: version.id, visibility, ...(source ? { sourceVersionId: source.id } : {}) }, 'theory_question');
    const used = Boolean(current && (await this.usedQuestionIds([root.id], tx)).has(root.id));
    const wp = version.teacherWpObjectId && await tx.teachingQuestionWp.findUnique({ where: { id: version.teacherWpObjectId, cloudWorkspaceId: scope.workspaceId }, select: { name: true } });
    return questionDetail(saved, version, { edit: true, delete: !used, copy: true }, wp ? wp.name : null);
  }

  private async appendPaper(request: AuthenticatedPlatformRequest, scope: ContentAccess, tx: Prisma.TransactionClient,
    values: { title: string; description: string; items: PaperEntries }, visibility: TheoryVisibility,
    current: { root: ContentRoot; version: PaperVersionWithItems } | null, checkObjects: CheckAttachmentObjects, sourceVersionId?: string) {
    const versionIds = values.items.map(item => item.questionVersionId);
    if (new Set(versionIds).size !== versionIds.length) throw new BadRequestException('同一题目只可入卷一次。');
    const versions = await tx.theoryQuestionVersion.findMany({
      where: { id: { in: versionIds }, question: { cloudWorkspaceId: scope.workspaceId } }, include: { question: true },
    });
    if (versions.length !== versionIds.length) throw new NotFoundException('部分题目版本不存在或不在当前空间。');
    if (new Set(versions.map(version => version.questionId)).size !== versions.length) throw new BadRequestException('同一题目的不同版本不能同时入卷。');
    const ownerId = current?.root.createdByUserId ?? scope.actorId;
    for (const version of versions) this.assertQuestionReference(scope, visibility, version, ownerId);
    const byId = new Map(versions.map(version => [version.id, version]));
    const items = values.items.map((item, index) => {
      const question = byId.get(item.questionVersionId)!;
      const practical = question.type === 'practical';
      const idAndPosition = { questionVersionId: question.id, position: index + 1 };
      if (!practical) {
        if (item.subquestionPoints) throw new BadRequestException('理论题不支持小题分值。');
        return { ...idAndPosition, points: item.points ?? question.defaultPoints, practical };
      }
      if (item.points !== undefined) throw new BadRequestException('实操题总分由卷内小题分值相加。');
      const subquestions = practicalQuestions(question.subquestions);
      if (Object.keys(item.subquestionPoints ?? {}).some(id => !subquestions.some(child => child.id === id))) throw new BadRequestException('卷内小题不属于所选题目版本。');
      const subquestionPoints = Object.fromEntries(subquestions.map(child =>
        [child.id, item.subquestionPoints && Object.hasOwn(item.subquestionPoints, child.id) ? item.subquestionPoints[child.id] : child.points]));
      const points = Object.values(subquestionPoints).reduce((total, value) => total.plus(value), new Prisma.Decimal(0));
      return { ...idAndPosition, points, subquestionPoints, practical };
    });
    const totalPoints = items.reduce((total, item) => total.plus(item.points), new Prisma.Decimal(0));
    const practicalItems = items.filter(item => item.practical);
    const practicalPoints = practicalItems.reduce((total, item) => total.plus(item.points), new Prisma.Decimal(0));
    const root = current?.root ?? await tx.theoryPaper.create({ data: { cloudWorkspaceId: scope.workspaceId, createdByUserId: scope.actorId, visibility } });
    const version = await tx.theoryPaperVersion.create({ data: { paperId: root.id, title: values.title, description: values.description,
      visibility, version: (current?.version.version ?? 0) + 1, questionCount: items.length, totalPoints,
      practicalQuestionCount: practicalItems.length, practicalPoints, items: { createMany: { data: items.map(({ practical, ...item }) => item) } } },
      include: { items: orderedItems } });
    const saved = await tx.theoryPaper.update({ where: { id: root.id }, data: { visibility, currentVersionId: version.id }, include: paperList });
    if (current) await this.syncPublishedTasks(request, scope, tx, version, ownerId, checkObjects);
    await recordPlatformAudit(tx, request, current ? 'teaching_paper_update' : sourceVersionId ? 'teaching_paper_copy' : 'teaching_paper_create',
      root.id, { versionId: version.id, visibility, ...(sourceVersionId ? { sourceVersionId } : {}) }, 'theory_paper');
    const used = Boolean(current && (await this.papersWithUnfinishedTasks([root.id], tx)).has(root.id));
    return paperDetail(saved, version, { edit: true, delete: !used, copy: true });
  }

  private assertQuestionReference(scope: ContentAccess, visibility: TheoryVisibility, version: {
    id: string; visibility: TheoryVisibility; question: Pick<ContentRoot, 'cloudWorkspaceId' | 'createdByUserId' | 'visibility' | 'deletedAt'>;
  }, ownerId: string) {
    const question = version.question;
    if (question.deletedAt || question.cloudWorkspaceId !== scope.workspaceId) {
      throw new ConflictException({ code: 'QUESTION_UNAVAILABLE', message: '所选题目已不可使用，请重新选题。', questionVersionId: version.id });
    }
    if ((question.visibility === 'private' || version.visibility === 'private') && (visibility === 'public' || question.createdByUserId !== ownerId)) {
      throw new ConflictException({ code: 'PRIVATE_PAPER_QUESTION', message: visibility === 'public' ? '公开试卷不能引用私有题目。' : '私有试卷只可引用本人私有题目。',
        questionVersionId: version.id });
    }
  }

  private assertAuthor(scope: ContentAccess, root: Pick<ContentRoot, 'createdByUserId'>) {
    if (!scope.platformAdmin && root.createdByUserId !== scope.actorId) throw new ForbiddenException('只有创建人或平台管理员可以修改原稿。');
  }

  private async usedQuestionIds(ids: string[], tx: Prisma.TransactionClient) {
    if (!ids.length) return new Set<string>();
    const rows = await tx.theoryQuestion.findMany({ where: { id: { in: ids }, versions: { some: { paperItems: { some: {} } } } }, select: { id: true } });
    return new Set(rows.map(row => row.id));
  }

  private async papersWithUnfinishedTasks(ids: string[], tx: Prisma.TransactionClient) {
    if (!ids.length) return new Set<string>();
    const rows = await tx.theoryPaper.findMany({ where: { id: { in: ids }, versions: { some: { assessmentTasks: { some: unfinishedTask(new Date()) } } } }, select: { id: true } });
    return new Set(rows.map(row => row.id));
  }

  private async resolveScope(request: AuthenticatedPlatformRequest, permissions: PermissionKey | [PermissionKey, ...PermissionKey[]],
    tx: Prisma.TransactionClient, write = false,
    requestedWorkspaceId = request.headers['x-cloud-workspace-id'], classId?: string): Promise<ContentAccess> {
    const actor = request.adminUser;
    const workspaceId = await this.classes.workspaceId(actor, requestedWorkspaceId, tx);
    const workspace = await tx.cloudWorkspace.findUnique({ where: { id: workspaceId }, select: { archivedAt: true, isReadOnly: true, accountUid: true } });
    if (!workspace || workspace.archivedAt) throw new NotFoundException('教学空间不可用。');
    if (write && (workspace.isReadOnly || !workspace.accountUid)) throw new ForbiddenException('当前教学空间为只读。');
    const keys = typeof permissions === 'string' ? [permissions] as const : permissions;
    const decision = await this.access.teaching(actor, keys[0], workspaceId, undefined, tx);
    const allowed = (targetClassId?: string) => hasTeachingPermission(decision.grants, actor.id, 'module.teaching.access', workspaceId, targetClassId)
      && keys.every(permission => hasTeachingPermission(decision.grants, actor.id, permission, workspaceId, targetClassId));
    if (!decision.platformAdmin && !(decision.member && allowed())) {
      if (!decision.member) throw new ForbiddenException('当前没有所需的教学模块和题卷权限。');
      const seats = await tx.classTeacher.findMany({
        where: { userId: actor.id, classId, class: { cloudWorkspaceId: workspaceId, deletedAt: null } },
        select: { classId: true },
      });
      if (!seats.some(seat => allowed(seat.classId))) throw new ForbiddenException('当前没有所需的教学模块和题卷权限。');
    }
    return { actorId: actor.id, workspaceId, platformAdmin: decision.platformAdmin };
  }

  private async listActions(request: AuthenticatedPlatformRequest, scope: ContentAccess, permission: PermissionKey) {
    const canManage = await this.resolveScope(request, permission, this.prisma, true, scope.workspaceId).then(() => true).catch(error => {
      if (error instanceof ForbiddenException || error instanceof NotFoundException) return false;
      throw error;
    });
    return [canManage, (row: ContentRoot) => canManage && (scope.platformAdmin || row.createdByUserId === scope.actorId)] as const;
  }

  private write<Result>(run: (tx: Prisma.TransactionClient, check: CheckAttachmentObjects) => Promise<Result>) {
    return withVerifiedAttachmentObjects(check => runInSystemCloudWorkspaceScope(() => this.prisma.$transaction(async tx => {
      await lockAuthorization(tx);
      return run(tx, check);
    })), this.storageForFile);
  }
}

function storedJson(value: Prisma.JsonValue) {
  return value === null ? Prisma.JsonNull : value as Prisma.InputJsonValue;
}

function visibilityReceipt(id: string, version: { id: string; version: number; visibility: TheoryVisibility }) {
  return { id, version: version.version, versionId: version.id, visibility: version.visibility };
}

function listScope(scope: ContentAccess, query: ReturnType<typeof contentListQuery>) {
  return { cloudWorkspaceId: scope.workspaceId, deletedAt: null,
    ...(query.view === 'platform' ? { visibility: 'public' as const, createdByUserId: query.authorId }
      : { createdByUserId: scope.actorId, visibility: query.visibility }) };
}

function searchTerms(search: string) {
  const match = { contains: search, mode: 'insensitive' as const };
  return [{ title: match }, { description: match }];
}

function readableRoot(scope: ContentAccess, root: Pick<ContentRoot, 'cloudWorkspaceId' | 'createdByUserId' | 'visibility' | 'deletedAt'>) {
  return root.cloudWorkspaceId === scope.workspaceId && !root.deletedAt
    && (root.visibility === 'public' || root.createdByUserId === scope.actorId || scope.platformAdmin);
}

function readableVersion(scope: ContentAccess, root: Parameters<typeof readableRoot>[1], version: { visibility: TheoryVisibility }) {
  return readableRoot(scope, root) && (version.visibility === 'public' || root.createdByUserId === scope.actorId || scope.platformAdmin);
}

function allowedActions(root: ContentRoot, canManage: boolean, canEdit: (root: ContentRoot) => boolean, used: boolean) {
  const edit = canEdit(root);
  return { edit, delete: edit && !used, copy: canManage };
}

function contentRow(root: ContentRoot, version: { id: string; version: number; title: string; description: string; visibility?: TheoryVisibility },
  actions: TheoryQuestionRow['allowedActions']) {
  return { id: root.id, versionId: version.id, version: version.version, title: version.title, description: version.description,
    visibility: version.visibility ?? root.visibility, createdAt: root.createdAt, updatedAt: root.updatedAt, createdByUserId: root.createdByUserId,
    creator: contentCreator(root.createdBy), allowedActions: actions };
}

function contentCreator(user: ContentRoot['createdBy']) {
  return { id: user.id, displayName: user.displayName || user.loginUsername };
}

function questionRow(root: ContentRoot, version: NonNullable<QuestionRoot['currentVersion']>, actions: TheoryQuestionRow['allowedActions']): TheoryQuestionRow {
  const practical = version.type === 'practical';
  return { ...contentRow(root, version, actions), type: version.type, knowledgeType: version.knowledgeType, tags: version.tags,
    defaultPoints: version.defaultPoints.toNumber(), category: practical ? 'practical' : 'theory',
    ...(practical
      ? { readiness: attachmentReadiness(version.attachments, version.imageSource || version.templateSource), hasWp: !!version.teacherWp }
      : { stemPreview: theoryStemPreview(version.prompt) }) };
}

function teacherImageView(version: TheoryQuestionVersion) {
  const source = frozenTeachingImage(version.imageSource);
  const template=frozenTeachingTemplate(version.templateSource);
  return { template: template ? teacherTemplate(template) : null, visibleNodes: checkedVisibleNodes(version.visibleNodes ?? [],template), image: source ? { id: source.assetId, name: source.name, regionId: source.regionId } : null, ports: version.ports ?? [] };
}

function questionDetail(root: ContentRoot, version: TheoryQuestionVersion, actions: TheoryQuestionRow['allowedActions'], teacherWpFilename: string | null = null): TheoryQuestionDetail {
  return { ...questionRow(root, version, actions), prompt: version.prompt, options: version.options as TheoryChoice[],
    correctOptionIds: version.correctOptionIds, explanation: version.explanation, learnerExplanation: version.learnerExplanation,
    ...(version.type === 'practical' ? { subquestions: practicalQuestions(version.subquestions), ...teacherImageView(version), attachments: attachmentSummaries(version.attachments),
      teacherWp: version.teacherWp, teacherWpFilename } : {}) };
}

function paperRow(root: ContentRoot, version: Omit<NonNullable<PaperRoot['currentVersion']>, '_count'>, hasEnvironmentQuestions: boolean, actions: TheoryPaperRow['allowedActions']): TheoryPaperRow {
  const { questionCount, practicalQuestionCount } = version;
  return { ...contentRow(root, version, actions), questionCount, totalPoints: version.totalPoints.toNumber(), practicalQuestionCount, hasEnvironmentQuestions,
    practicalPoints: version.practicalPoints.toNumber(), theoryQuestionCount: questionCount - practicalQuestionCount,
    theoryPoints: version.totalPoints.minus(version.practicalPoints).toNumber(),
    category: !practicalQuestionCount ? 'theory' : questionCount === practicalQuestionCount ? 'practical' : 'mixed' };
}

function paperDetail(root: ContentRoot, version: PaperVersionWithItems, actions: TheoryPaperRow['allowedActions']): TheoryPaperDetail {
  return { ...paperRow(root, version, version.items.some(item => item.questionVersion.type === 'practical' && !!(item.questionVersion.imageSource || item.questionVersion.templateSource)), actions), items: version.items.map(({ id, position, points, questionVersionId, questionVersion, subquestionPoints }) =>
    ({ id, position, points: points.toNumber(), questionVersionId, questionId: questionVersion.questionId,
      ...(questionVersion.type === 'practical' ? { subquestionPoints: subquestionPoints as Record<string, number> } : {}),
      question: { title: questionVersion.title, description: questionVersion.description, prompt: questionVersion.prompt, type: questionVersion.type,
        knowledgeType: questionVersion.knowledgeType, tags: questionVersion.tags, defaultPoints: questionVersion.defaultPoints.toNumber(),
        options: questionVersion.options as TheoryChoice[],
        ...(questionVersion.type === 'practical' ? { hasWp: !!questionVersion.teacherWp, readiness: attachmentReadiness(questionVersion.attachments, questionVersion.imageSource || questionVersion.templateSource),
          subquestions: practicalQuestions(questionVersion.subquestions).map(({ id, prompt, points }) => ({ id, prompt, points })),
          ...teacherImageView(questionVersion), attachments: attachmentSummaries(questionVersion.attachments) } : {}) } })) };
}

function attachmentReadiness(value: Prisma.JsonValue, image: Prisma.JsonValue) {
  return image || attachmentSummaries(value).length ? 'ready' as const : 'preparing' as const;
}

export function attachmentSummaries(value: Prisma.JsonValue | undefined) {
  return Array.isArray(value) ? value as AttachmentSummary[] : [];
}

export function practicalQuestions(value: Prisma.JsonValue) {
  return Array.isArray(value) ? value as PracticalSubquestion[] : [];
}

export function assessmentPaperSnapshot(version: PaperVersionWithItems) {
  const questions = checkPaper(version.items.map(({ id, points, questionVersion, subquestionPoints }): FrozenQuestion => ({
    id, title: questionVersion.title, stem: questionVersion.prompt, type: questionVersion.type, points: Number(points),
    options: questionVersion.options as FrozenQuestion['options'], correctOptionIds: questionVersion.correctOptionIds,
    ...(questionVersion.learnerExplanation ? { learnerExplanation: questionVersion.learnerExplanation } : {}),
    ...(questionVersion.type === 'practical' ? {
      ...(questionVersion.imageSource ? { imageSource: frozenTeachingImage(questionVersion.imageSource)!, ports: questionVersion.ports } : {}),
      ...(questionVersion.templateSource ? { templateSource: frozenTeachingTemplate(questionVersion.templateSource)!,
        visibleNodes: checkedVisibleNodes(questionVersion.visibleNodes, frozenTeachingTemplate(questionVersion.templateSource)) } : {}),
      attachments: attachmentSummaries(questionVersion.attachments),
      subquestions: practicalQuestions(questionVersion.subquestions).map(item => ({
        ...item, points: (subquestionPoints as Record<string, number>)[item.id],
      })),
    } : {}),
  })));
  return { questions, paperTitle: version.title, totalPoints: version.totalPoints,
    scoringVersion: version.practicalQuestionCount ? practicalScoringVersion : theoryScoringVersion };
}
