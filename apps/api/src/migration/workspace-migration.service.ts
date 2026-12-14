import type { CloudProvider } from '@aliyun-cyber-range/database/generated/client';

import { rewriteAttachmentObjectKey, syncLocalAttachmentBlob } from './attachment-migrator';
import {
  computeTemplateVersionFingerprint,
  deterministicClassCode,
  deterministicMigratedId,
  deterministicTaskOperationId,
} from './deterministic-id';
import {
  lookupVmImageMapping,
  parseContainerImageReference,
  rewriteTemplatePayloadForOpenStack,
  scanTemplatePayloadReferences,
  type ResolvedVmImageTarget,
} from './template-rewriter';
import {
  createEmptyCounter,
  normalizeImageMappingFile,
  OPENSTACK_TEMPLATE_MODULE_PATH,
  WorkspaceMigrationValidationError,
  type ImageMappingFile,
  type MappingTemplateResult,
  type WorkspaceMigrationOptions,
  type WorkspaceMigrationReport,
} from './types';

export type MigrationPrismaClient = {
  $transaction: <T>(
    fn: (tx: MigrationPrismaClient) => Promise<T>,
    options?: { maxWait?: number; timeout?: number },
  ) => Promise<T>;
  cloudWorkspace: {
    findUnique: (args: any) => Promise<any>;
  };
  cloudAccountContext: {
    findMany: (args: any) => Promise<any[]>;
  };
  cloudImageSnapshot: {
    findMany: (args: any) => Promise<any[]>;
    findFirst: (args: any) => Promise<any>;
    create: (args: any) => Promise<any>;
  };
  imageCatalogItem: {
    findMany: (args: any) => Promise<any[]>;
    findFirst: (args: any) => Promise<any>;
    create: (args: any) => Promise<any>;
  };
  platformImageAsset: {
    findMany: (args: any) => Promise<any[]>;
    findFirst: (args: any) => Promise<any>;
    create: (args: any) => Promise<any>;
  };
  platformImageTag: {
    findMany: (args: any) => Promise<any[]>;
    findFirst: (args: any) => Promise<any>;
    create: (args: any) => Promise<any>;
  };
  platformImageAssetTag: {
    findMany: (args: any) => Promise<any[]>;
    findFirst: (args: any) => Promise<any>;
    create: (args: any) => Promise<any>;
  };
  platformContainerImage: {
    findMany: (args: any) => Promise<any[]>;
  };
  openStackContainerImage: {
    findMany: (args: any) => Promise<any[]>;
    findFirst: (args: any) => Promise<any>;
    create: (args: any) => Promise<any>;
  };
  rangeTemplate: {
    findMany: (args: any) => Promise<any[]>;
    findFirst: (args: any) => Promise<any>;
    create: (args: any) => Promise<any>;
    update: (args: any) => Promise<any>;
  };
  rangeTemplateVersion: {
    findMany: (args: any) => Promise<any[]>;
    findFirst: (args: any) => Promise<any>;
    create: (args: any) => Promise<any>;
  };
  teachingQuestionAttachment: {
    findMany: (args: any) => Promise<any[]>;
    findFirst: (args: any) => Promise<any>;
    create: (args: any) => Promise<any>;
  };
  teachingQuestionWp: {
    findMany: (args: any) => Promise<any[]>;
    findFirst: (args: any) => Promise<any>;
    create: (args: any) => Promise<any>;
  };
  theoryQuestion: {
    findMany: (args: any) => Promise<any[]>;
    findFirst: (args: any) => Promise<any>;
    create: (args: any) => Promise<any>;
    update: (args: any) => Promise<any>;
  };
  theoryQuestionVersion: {
    findMany: (args: any) => Promise<any[]>;
    findFirst: (args: any) => Promise<any>;
    create: (args: any) => Promise<any>;
  };
  theoryPaper: {
    findMany: (args: any) => Promise<any[]>;
    findFirst: (args: any) => Promise<any>;
    create: (args: any) => Promise<any>;
    update: (args: any) => Promise<any>;
  };
  theoryPaperVersion: {
    findMany: (args: any) => Promise<any[]>;
    findFirst: (args: any) => Promise<any>;
    create: (args: any) => Promise<any>;
  };
  theoryPaperItem: {
    findMany: (args: any) => Promise<any[]>;
    findFirst: (args: any) => Promise<any>;
    create: (args: any) => Promise<any>;
  };
  teachingClass: {
    findMany: (args: any) => Promise<any[]>;
    findFirst: (args: any) => Promise<any>;
    create: (args: any) => Promise<any>;
  };
  classTeacher: {
    findMany: (args: any) => Promise<any[]>;
    findFirst: (args: any) => Promise<any>;
    create: (args: any) => Promise<any>;
  };
  classEnrollment: {
    findMany: (args: any) => Promise<any[]>;
    findFirst: (args: any) => Promise<any>;
    create: (args: any) => Promise<any>;
  };
  workspaceMembership: {
    findFirst: (args: any) => Promise<any>;
    create: (args: any) => Promise<any>;
  };
  theoryAssessmentTask: {
    findMany: (args: any) => Promise<any[]>;
    findFirst: (args: any) => Promise<any>;
    create: (args: any) => Promise<any>;
  };
  theoryAssessmentPaperSnapshot: {
    findMany: (args: any) => Promise<any[]>;
    findFirst: (args: any) => Promise<any>;
    create: (args: any) => Promise<any>;
  };
  theoryAssessmentParticipant: {
    findMany: (args: any) => Promise<any[]>;
    findFirst: (args: any) => Promise<any>;
    create: (args: any) => Promise<any>;
  };
};

type ResolvedTargetContext = {
  workspace: {
    id: string;
    displayName: string;
    provider: CloudProvider;
    accountUid: string | null;
    isReadOnly: boolean;
    archivedAt: Date | null;
    activeCloudAccountContextId: string | null;
  };
  accountContextId: string | null;
  accountUid: string;
  accountScopeKey: string;
  regionId: string;
  zoneId: string;
};

type SourceDataBundle = {
  sourceAssets: any[];
  sourceSnapshots: any[];
  sourceTags: any[];
  sourceAssetTags: any[];
  sourceContainerImages: any[];
  sourceTemplates: any[];
  sourceTemplateVersions: any[];
  sourceAttachments: any[];
  sourceTeacherWps: any[];
  sourceQuestions: any[];
  sourceQuestionVersions: any[];
  sourcePapers: any[];
  sourcePaperVersions: any[];
  sourcePaperItems: any[];
  sourceClasses: any[];
  sourceClassTeachers: any[];
  sourceClassEnrollments: any[];
  sourceTasks: any[];
  sourceTaskSnapshots: any[];
  sourceTaskParticipants: any[];
};

type ResolvedTargetImageMeta = {
  oldImageId: string;
  targetImageId: string;
  targetSnapshotId: string;
  targetAssetId: string;
  displayName: string;
  sourceScope: string;
  osType: string | null;
};

function isRecord(value: unknown): value is Record<string, any> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function optionalJson(value: unknown): any {
  return value === null || value === undefined ? undefined : value;
}

function addReference(map: Map<string, Set<string>>, key: string, location: string) {
  const trimmed = key.trim();
  if (!trimmed) return;
  const set = map.get(trimmed) ?? new Set<string>();
  set.add(location);
  map.set(trimmed, set);
}

export class WorkspaceMigrationService {
  constructor(private readonly prisma: MigrationPrismaClient) {}

  async generateMappingTemplate(
    sourceWorkspaceId: string,
    options?: { now?: () => Date },
  ): Promise<MappingTemplateResult> {
    const now = (options?.now ?? (() => new Date()))();
    const sourceWorkspace = await this.prisma.cloudWorkspace.findUnique({
      where: { id: sourceWorkspaceId },
    });
    if (!sourceWorkspace) {
      throw new WorkspaceMigrationValidationError(
        `源工作空间不存在：${sourceWorkspaceId}`,
        'INVALID_WORKSPACE',
      );
    }

    const bundle = await this.loadSourceWorkspaceData(sourceWorkspaceId, {
      includeTemplates: true,
      includeQuestions: true,
      includePapers: true,
      includeClasses: true,
      includeTasks: true,
      includeContainerImages: true,
    });

    const scan = this.scanAllReferences(bundle);
    const assetByImageId = new Map<string, any>();
    const snapshotByImageId = new Map<string, any>();
    for (const snap of bundle.sourceSnapshots) {
      if (nonEmptyString(snap.imageId) && !snapshotByImageId.has(snap.imageId)) {
        snapshotByImageId.set(snap.imageId, snap);
      }
    }
    for (const asset of bundle.sourceAssets) {
      if (nonEmptyString(asset.imageId) && !assetByImageId.has(asset.imageId)) {
        assetByImageId.set(asset.imageId, asset);
      }
    }

    const vmImages: Record<string, any> = {};
    const vmReferences = [...scan.vmImageRefs.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([imageId, refs]) => {
        const asset = assetByImageId.get(imageId);
        const snap = snapshotByImageId.get(imageId);
        const displayName = asset?.displayName ?? snap?.sourceImageName ?? imageId;
        vmImages[imageId] = {
          imageId: '<REPLACE_WITH_OPENSTACK_GLANCE_UUID>',
          name: displayName,
          ...(snap?.osType ? { osType: snap.osType } : {}),
          ...(snap?.platform ? { platform: snap.platform } : {}),
          ...(snap?.architecture ? { architecture: snap.architecture } : {}),
        };
        return {
          imageId,
          displayName,
          osType: snap?.osType ?? null,
          platform: snap?.platform ?? null,
          architecture: snap?.architecture ?? null,
          referencedBy: [...refs].sort(),
        };
      });

    const containerNameByRef = new Map<string, string>();
    for (const item of bundle.sourceContainerImages) {
      const ref = nonEmptyString(item.imageReference);
      if (ref) containerNameByRef.set(ref, item.displayName ?? ref);
    }

    const containerImages: Record<string, string> = {};
    const containerReferences = [...scan.containerImageRefs.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([imageRef, refs]) => {
        containerImages[imageRef] = '<REPLACE_WITH_PRIVATE_REGISTRY_REF>';
        return {
          imageRef,
          displayName: containerNameByRef.get(imageRef),
          referencedBy: [...refs].sort(),
        };
      });

    const flavorMapping: Record<string, string> = {};
    const instanceTypes = [...scan.instanceTypes.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([instanceType, refs]) => {
        if (/^ecs\./i.test(instanceType)) {
          flavorMapping[instanceType] = '<OPTIONAL_OPENSTACK_FLAVOR_OR_DELETE_FOR_AUTO>';
        }
        return { instanceType, referencedBy: [...refs].sort() };
      });

    return {
      schemaVersion: '1.0.0',
      generatedAt: now.toISOString(),
      sourceWorkspace: {
        id: sourceWorkspace.id,
        displayName: sourceWorkspace.displayName,
        provider: sourceWorkspace.provider,
        accountUid: sourceWorkspace.accountUid ?? null,
      },
      mappingTemplate: {
        schemaVersion: '1.0.0',
        generatedAt: now.toISOString(),
        sourceWorkspaceId: sourceWorkspace.id,
        vmImages,
        containerImages,
        ...(Object.keys(flavorMapping).length ? { flavorMapping } : {}),
      },
      references: {
        vmImages: vmReferences,
        containerImages: containerReferences,
        instanceTypes,
      },
    };
  }

  async migrateWorkspace(options: WorkspaceMigrationOptions): Promise<WorkspaceMigrationReport> {
    const nowFn = options.now ?? (() => new Date());
    const startedAt = nowFn();
    const dryRun = Boolean(options.dryRun);
    const strict = options.strict !== false;
    const onConflict = options.onConflict ?? 'skip';
    const copyLocalAttachments = Boolean(options.copyLocalAttachments);
    const include = {
      includeTemplates: options.includeTemplates !== false,
      includeQuestions: options.includeQuestions !== false,
      includePapers: options.includePapers !== false,
      includeClasses: options.includeClasses !== false,
      includeTasks: options.includeTasks !== false,
      includeContainerImages: options.includeContainerImages !== false,
    };

    const { sourceWorkspace, target } = await this.validateWorkspaces(options);
    const imageMapping = normalizeImageMappingFile(options.imageMapping);
    const bundle = await this.loadSourceWorkspaceData(sourceWorkspace.id, include);

    const report = this.createInitialReport({
      startedAt,
      dryRun,
      strict,
      onConflict,
      copyLocalAttachments,
      sourceWorkspace,
      target,
      previousReport: options.previousReport,
    });

    // Scan all references and validate image mappings up front
    const scan = this.scanAllReferences(bundle);
    const unmappedVm: Array<{ imageId: string; referencedBy: string[] }> = [];
    for (const [imageId, refs] of [...scan.vmImageRefs.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      if (!lookupVmImageMapping(imageMapping, imageId)) {
        unmappedVm.push({ imageId, referencedBy: [...refs].sort() });
      }
    }
    const unmappedContainer: Array<{ imageRef: string; referencedBy: string[] }> = [];
    for (const [imageRef, refs] of [...scan.containerImageRefs.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      if (!imageMapping.containerImages[imageRef]) {
        unmappedContainer.push({ imageRef, referencedBy: [...refs].sort() });
      }
    }

    report.unmapped.vmImages = unmappedVm;
    report.unmapped.containerImages = unmappedContainer;

    if (unmappedVm.length > 0 || unmappedContainer.length > 0) {
      const missingSummary = [
        ...(unmappedVm.length
          ? [`未映射虚拟机镜像 (${unmappedVm.length}): ${unmappedVm.map((x) => x.imageId).join(', ')}`]
          : []),
        ...(unmappedContainer.length
          ? [`未映射容器镜像 (${unmappedContainer.length}): ${unmappedContainer.map((x) => x.imageRef).join(', ')}`]
          : []),
      ].join('；');

      if (strict) {
        report.errors.push(missingSummary);
        report.readyToExecute = false;
        if (!dryRun) {
          throw new WorkspaceMigrationValidationError(
            `严格模式拦截：存在未映射的存量镜像，禁止留存旧云镜像 ID。${missingSummary}`,
            'MISSING_IMAGE_MAPPINGS',
            { unmappedVmImages: unmappedVm, unmappedContainerImages: unmappedContainer },
          );
        }
      } else {
        report.warnings.push(`非严格模式告警：${missingSummary}`);
      }
    }

    // Execute migration stages: read-only simulation in dryRun, transactional commit in execute mode.
    const attachmentCopyTasks: Array<{
      kind: 'question-attachment' | 'teacher-wp';
      sourceId: string;
      targetId: string;
      name: string;
      size: number;
      sha256: string;
      sourceObjectKey: string;
      targetObjectKey: string;
    }> = [];

    if (dryRun) {
      await this.runMigrationPipeline(
        this.prisma,
        bundle,
        sourceWorkspace.id,
        target,
        imageMapping,
        { dryRun: true, strict, onConflict, now: startedAt, include },
        report,
        attachmentCopyTasks,
      );
    } else {
      await this.prisma.$transaction(
        async (tx) => {
          await this.runMigrationPipeline(
            tx,
            bundle,
            sourceWorkspace.id,
            target,
            imageMapping,
            { dryRun: false, strict, onConflict, now: startedAt, include },
            report,
            attachmentCopyTasks,
          );
          if (report.errors.length > 0 && onConflict === 'error') {
            throw new WorkspaceMigrationValidationError(
              `迁移冲突：${report.errors[0]}`,
              'MIGRATION_CONFLICT',
              { errors: report.errors },
            );
          }
        },
        { maxWait: 10_000, timeout: 120_000 },
      );
    }

    // Build attachment sync manifest and optionally copy local attachment blobs
    for (const item of attachmentCopyTasks) {
      const entry = await syncLocalAttachmentBlob({
        ...item,
        localAttachmentRoot: options.localAttachmentRoot,
        copyLocalAttachments,
        dryRun,
      });
      report.attachmentSyncManifest.push(entry);
      const mapRecord =
        item.kind === 'question-attachment'
          ? report.idMaps.attachments[item.sourceId]
          : report.idMaps.teacherWps[item.sourceId];
      if (mapRecord) {
        mapRecord.copied = entry.status === 'copied' || entry.status === 'already_present';
      }
      if (entry.status === 'missing_source_file') {
        report.warnings.push(`附件本地源文件缺失（${item.name}）：${entry.detail ?? item.sourceObjectKey}`);
      }
    }

    report.finishedAt = nowFn().toISOString();
    report.readyToExecute = report.errors.length === 0;
    return report;
  }

  private async validateWorkspaces(options: WorkspaceMigrationOptions): Promise<{
    sourceWorkspace: any;
    target: ResolvedTargetContext;
  }> {
    const sourceId = options.sourceWorkspaceId?.trim();
    const targetId = options.targetWorkspaceId?.trim();
    if (!sourceId || !targetId) {
      throw new WorkspaceMigrationValidationError(
        '必须同时指定源工作空间 ID 与目标工作空间 ID。',
        'INVALID_WORKSPACE',
      );
    }
    if (sourceId === targetId) {
      throw new WorkspaceMigrationValidationError(
        `禁止同工作空间自迁移（sourceWorkspaceId === targetWorkspaceId === ${sourceId}）。`,
        'INVALID_WORKSPACE',
      );
    }

    const [sourceWorkspace, targetWorkspace] = await Promise.all([
      this.prisma.cloudWorkspace.findUnique({ where: { id: sourceId } }),
      this.prisma.cloudWorkspace.findUnique({ where: { id: targetId } }),
    ]);

    if (!sourceWorkspace) {
      throw new WorkspaceMigrationValidationError(
        `源工作空间不存在：${sourceId}`,
        'INVALID_WORKSPACE',
      );
    }
    if (!targetWorkspace) {
      throw new WorkspaceMigrationValidationError(
        `目标工作空间不存在：${targetId}`,
        'INVALID_WORKSPACE',
      );
    }
    if (targetWorkspace.provider !== 'openstack') {
      throw new WorkspaceMigrationValidationError(
        `目标工作空间必须是 OpenStack 工作空间（当前 provider=${targetWorkspace.provider}）。`,
        'INVALID_WORKSPACE',
      );
    }
    if (targetWorkspace.isReadOnly) {
      throw new WorkspaceMigrationValidationError(
        `目标 OpenStack 工作空间为只读状态，禁止写入迁移数据（${targetId}）。`,
        'INVALID_WORKSPACE',
      );
    }
    if (targetWorkspace.archivedAt) {
      throw new WorkspaceMigrationValidationError(
        `目标 OpenStack 工作空间已归档，禁止写入迁移数据（${targetId}）。`,
        'INVALID_WORKSPACE',
      );
    }

    const contexts = await this.prisma.cloudAccountContext.findMany({
      where: { cloudWorkspaceId: targetWorkspace.id },
    });
    const preferredContext =
      contexts.find((c) => c.id === targetWorkspace.activeCloudAccountContextId) ??
      contexts.find((c) => c.isActive && c.status === 'ready') ??
      contexts.find((c) => c.status === 'ready') ??
      contexts[0] ??
      null;

    const regionId = options.targetRegionId?.trim() || preferredContext?.regionId || 'RegionOne';
    const zoneId = options.targetZoneId?.trim() || preferredContext?.zoneId || 'nova';
    const accountUid =
      preferredContext?.accountUid?.trim() ||
      targetWorkspace.accountUid?.trim() ||
      `openstack-${targetWorkspace.id}`;

    return {
      sourceWorkspace,
      target: {
        workspace: targetWorkspace,
        accountContextId: preferredContext?.id ?? null,
        accountUid,
        accountScopeKey: accountUid,
        regionId,
        zoneId,
      },
    };
  }

  private async loadSourceWorkspaceData(
    sourceWorkspaceId: string,
    include: {
      includeTemplates: boolean;
      includeQuestions: boolean;
      includePapers: boolean;
      includeClasses: boolean;
      includeTasks: boolean;
      includeContainerImages: boolean;
    },
  ): Promise<SourceDataBundle> {
    const [sourceAssets, sourceSnapshots, sourceTags, sourceAssetTags, sourceContainerImages] =
      await Promise.all([
        this.prisma.platformImageAsset.findMany({
          where: { cloudWorkspaceId: sourceWorkspaceId },
          orderBy: { id: 'asc' },
        }),
        this.prisma.cloudImageSnapshot.findMany({
          where: { cloudWorkspaceId: sourceWorkspaceId },
          orderBy: { id: 'asc' },
        }),
        this.prisma.platformImageTag.findMany({
          where: { cloudWorkspaceId: sourceWorkspaceId },
          orderBy: { id: 'asc' },
        }),
        this.prisma.platformImageAssetTag.findMany({
          where: { cloudWorkspaceId: sourceWorkspaceId },
        }),
        include.includeContainerImages
          ? this.prisma.platformContainerImage.findMany({
              where: { cloudWorkspaceId: sourceWorkspaceId },
              orderBy: { id: 'asc' },
            })
          : Promise.resolve([]),
      ]);

    const sourceTemplates = include.includeTemplates
      ? await this.prisma.rangeTemplate.findMany({
          where: { cloudWorkspaceId: sourceWorkspaceId },
          orderBy: { id: 'asc' },
        })
      : [];
    const sourceTemplateVersions =
      include.includeTemplates && sourceTemplates.length
        ? await this.prisma.rangeTemplateVersion.findMany({
            where: { cloudWorkspaceId: sourceWorkspaceId },
            orderBy: [{ templateId: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
          })
        : [];

    const sourceAttachments = include.includeQuestions
      ? await this.prisma.teachingQuestionAttachment.findMany({
          where: { cloudWorkspaceId: sourceWorkspaceId },
          orderBy: { id: 'asc' },
        })
      : [];
    const sourceTeacherWps = include.includeQuestions
      ? await this.prisma.teachingQuestionWp.findMany({
          where: { cloudWorkspaceId: sourceWorkspaceId },
          orderBy: { id: 'asc' },
        })
      : [];

    const sourcePapers = include.includePapers
      ? await this.prisma.theoryPaper.findMany({
          where: { cloudWorkspaceId: sourceWorkspaceId, deletedAt: null },
          orderBy: { id: 'asc' },
        })
      : [];
    const paperIds = sourcePapers.map((p) => p.id);
    const sourcePaperVersions = paperIds.length
      ? await this.prisma.theoryPaperVersion.findMany({
          where: { paperId: { in: paperIds } },
          orderBy: [{ paperId: 'asc' }, { version: 'asc' }],
        })
      : [];
    const paperVersionIds = sourcePaperVersions.map((pv) => pv.id);
    const sourcePaperItems = paperVersionIds.length
      ? await this.prisma.theoryPaperItem.findMany({
          where: { paperVersionId: { in: paperVersionIds } },
          orderBy: [{ paperVersionId: 'asc' }, { position: 'asc' }],
        })
      : [];

    // Load active questions PLUS any soft-deleted questions still referenced by active papers
    const allWorkspaceQuestions = include.includeQuestions
      ? await this.prisma.theoryQuestion.findMany({
          where: { cloudWorkspaceId: sourceWorkspaceId },
          orderBy: { id: 'asc' },
        })
      : [];
    const allQuestionIds = allWorkspaceQuestions.map((q) => q.id);
    const allQuestionVersions = allQuestionIds.length
      ? await this.prisma.theoryQuestionVersion.findMany({
          where: { questionId: { in: allQuestionIds } },
          orderBy: [{ questionId: 'asc' }, { version: 'asc' }],
        })
      : [];
    const referencedQuestionVersionIds = new Set(sourcePaperItems.map((item) => item.questionVersionId));
    const referencedQuestionIds = new Set(
      allQuestionVersions
        .filter((qv) => referencedQuestionVersionIds.has(qv.id))
        .map((qv) => qv.questionId),
    );
    const sourceQuestions = allWorkspaceQuestions.filter(
      (q) => q.deletedAt == null || referencedQuestionIds.has(q.id),
    );
    const includedQuestionIds = new Set(sourceQuestions.map((q) => q.id));
    const sourceQuestionVersions = allQuestionVersions.filter((qv) =>
      includedQuestionIds.has(qv.questionId),
    );

    const sourceClasses = include.includeClasses
      ? await this.prisma.teachingClass.findMany({
          where: { cloudWorkspaceId: sourceWorkspaceId, deletedAt: null },
          orderBy: { id: 'asc' },
        })
      : [];
    const classIds = sourceClasses.map((c) => c.id);
    const [sourceClassTeachers, sourceClassEnrollments, sourceTasks] = classIds.length
      ? await Promise.all([
          this.prisma.classTeacher.findMany({ where: { classId: { in: classIds } } }),
          this.prisma.classEnrollment.findMany({
            where: { classId: { in: classIds }, removedAt: null },
            orderBy: { id: 'asc' },
          }),
          include.includeTasks
            ? this.prisma.theoryAssessmentTask.findMany({
                where: { classId: { in: classIds } },
                orderBy: { id: 'asc' },
              })
            : Promise.resolve([]),
        ])
      : [[], [], []];

    const taskIds = sourceTasks.map((t) => t.id);
    const [sourceTaskSnapshots, sourceTaskParticipants] = taskIds.length
      ? await Promise.all([
          this.prisma.theoryAssessmentPaperSnapshot.findMany({
            where: { taskId: { in: taskIds } },
            orderBy: [{ taskId: 'asc' }, { revision: 'asc' }],
          }),
          this.prisma.theoryAssessmentParticipant.findMany({
            where: { taskId: { in: taskIds } },
          }),
        ])
      : [[], []];

    return {
      sourceAssets,
      sourceSnapshots,
      sourceTags,
      sourceAssetTags,
      sourceContainerImages,
      sourceTemplates,
      sourceTemplateVersions,
      sourceAttachments,
      sourceTeacherWps,
      sourceQuestions,
      sourceQuestionVersions,
      sourcePapers,
      sourcePaperVersions,
      sourcePaperItems,
      sourceClasses,
      sourceClassTeachers,
      sourceClassEnrollments,
      sourceTasks,
      sourceTaskSnapshots,
      sourceTaskParticipants,
    };
  }

  private scanAllReferences(bundle: SourceDataBundle): {
    vmImageRefs: Map<string, Set<string>>;
    containerImageRefs: Map<string, Set<string>>;
    instanceTypes: Map<string, Set<string>>;
  } {
    const vmImageRefs = new Map<string, Set<string>>();
    const containerImageRefs = new Map<string, Set<string>>();
    const instanceTypes = new Map<string, Set<string>>();

    for (const asset of bundle.sourceAssets) {
      if (nonEmptyString(asset.imageId)) {
        addReference(vmImageRefs, asset.imageId, `PlatformImageAsset:${asset.id}(${asset.displayName})`);
      }
    }

    for (const ci of bundle.sourceContainerImages) {
      if (nonEmptyString(ci.imageReference)) {
        addReference(
          containerImageRefs,
          ci.imageReference,
          `PlatformContainerImage:${ci.id}(${ci.displayName})`,
        );
      }
    }

    for (const tpl of bundle.sourceTemplates) {
      const scanned = scanTemplatePayloadReferences({
        topologyGraph: tpl.topologyGraph,
        topologySpec: tpl.topologySpec,
        scenarioTemplateSpec: tpl.scenarioTemplateSpec,
        compiledProvisionSpec: tpl.compiledProvisionSpec,
        compiledSpec: tpl.compiledSpec,
      });
      const label = `RangeTemplate:${tpl.slug}@${tpl.version}`;
      for (const id of scanned.vmImageIds) addReference(vmImageRefs, id, label);
      for (const ref of scanned.containerImageRefs) addReference(containerImageRefs, ref, label);
      for (const inst of scanned.instanceTypes) addReference(instanceTypes, inst, label);
    }

    for (const ver of bundle.sourceTemplateVersions) {
      const scanned = scanTemplatePayloadReferences({
        topologyGraph: ver.topologyGraph,
        topologySpec: ver.topologySpec,
        scenarioTemplateSpec: ver.scenarioTemplateSpec,
        compiledProvisionSpec: ver.compiledProvisionSpec,
        compiledSpec: ver.compiledSpec,
      });
      const label = `RangeTemplateVersion:${ver.id}(${ver.version})`;
      for (const id of scanned.vmImageIds) addReference(vmImageRefs, id, label);
      for (const ref of scanned.containerImageRefs) addReference(containerImageRefs, ref, label);
      for (const inst of scanned.instanceTypes) addReference(instanceTypes, inst, label);
    }

    const scanTeachingSources = (
      location: string,
      imageSource: unknown,
      templateSource: unknown,
    ) => {
      if (isRecord(imageSource) && nonEmptyString(imageSource.imageId)) {
        addReference(vmImageRefs, imageSource.imageId, `${location}:imageSource`);
      }
      if (isRecord(templateSource) && Array.isArray(templateSource.nodes)) {
        for (const node of templateSource.nodes) {
          if (isRecord(node) && isRecord(node.imageSource) && nonEmptyString(node.imageSource.imageId)) {
            addReference(vmImageRefs, node.imageSource.imageId, `${location}:templateSource.${node.key ?? 'node'}`);
          }
        }
      }
    };

    for (const qv of bundle.sourceQuestionVersions) {
      scanTeachingSources(`TheoryQuestionVersion:${qv.id}(${qv.title})`, qv.imageSource, qv.templateSource);
    }

    for (const task of bundle.sourceTasks) {
      if (Array.isArray(task.questions)) {
        for (const q of task.questions) {
          if (isRecord(q)) {
            scanTeachingSources(`TheoryAssessmentTask:${task.id}(${task.title})`, q.imageSource, q.templateSource);
          }
        }
      }
    }

    return { vmImageRefs, containerImageRefs, instanceTypes };
  }

  private createInitialReport(params: {
    startedAt: Date;
    dryRun: boolean;
    strict: boolean;
    onConflict: 'skip' | 'error';
    copyLocalAttachments: boolean;
    sourceWorkspace: any;
    target: ResolvedTargetContext;
    previousReport?: WorkspaceMigrationReport;
  }): WorkspaceMigrationReport {
    const prev = params.previousReport?.idMaps;
    return {
      schemaVersion: '1.0.0',
      mode: params.dryRun ? 'dry-run' : 'execute',
      startedAt: params.startedAt.toISOString(),
      finishedAt: params.startedAt.toISOString(),
      readyToExecute: true,
      options: {
        strict: params.strict,
        onConflict: params.onConflict,
        copyLocalAttachments: params.copyLocalAttachments,
      },
      sourceWorkspace: {
        id: params.sourceWorkspace.id,
        displayName: params.sourceWorkspace.displayName,
        provider: params.sourceWorkspace.provider,
        accountUid: params.sourceWorkspace.accountUid ?? null,
        isReadOnly: Boolean(params.sourceWorkspace.isReadOnly),
      },
      targetWorkspace: {
        id: params.target.workspace.id,
        displayName: params.target.workspace.displayName,
        provider: params.target.workspace.provider,
        accountUid: params.target.accountUid,
        isReadOnly: Boolean(params.target.workspace.isReadOnly),
        cloudAccountContextId: params.target.accountContextId,
        regionId: params.target.regionId,
        zoneId: params.target.zoneId,
      },
      summary: {
        imageSnapshots: createEmptyCounter(),
        imageCatalogItems: createEmptyCounter(),
        imageAssets: createEmptyCounter(),
        imageTags: createEmptyCounter(),
        containerImages: createEmptyCounter(),
        templates: createEmptyCounter(),
        templateVersions: createEmptyCounter(),
        attachments: createEmptyCounter(),
        teacherWps: createEmptyCounter(),
        questions: createEmptyCounter(),
        questionVersions: createEmptyCounter(),
        papers: createEmptyCounter(),
        paperVersions: createEmptyCounter(),
        classes: createEmptyCounter(),
        classMemberships: createEmptyCounter(),
        tasks: createEmptyCounter(),
      },
      idMaps: {
        imageSnapshots: { ...(prev?.imageSnapshots ?? {}) },
        imageAssets: { ...(prev?.imageAssets ?? {}) },
        imageTags: { ...(prev?.imageTags ?? {}) },
        containerImages: { ...(prev?.containerImages ?? {}) },
        templates: { ...(prev?.templates ?? {}) },
        templateVersions: { ...(prev?.templateVersions ?? {}) },
        attachments: { ...(prev?.attachments ?? {}) },
        teacherWps: { ...(prev?.teacherWps ?? {}) },
        questions: { ...(prev?.questions ?? {}) },
        questionVersions: { ...(prev?.questionVersions ?? {}) },
        papers: { ...(prev?.papers ?? {}) },
        paperVersions: { ...(prev?.paperVersions ?? {}) },
        paperItems: { ...(prev?.paperItems ?? {}) },
        classes: { ...(prev?.classes ?? {}) },
        tasks: { ...(prev?.tasks ?? {}) },
      },
      attachmentSyncManifest: [],
      unmapped: {
        vmImages: [],
        containerImages: [],
      },
      skipped: [],
      warnings: [],
      errors: [],
    };
  }

  private async runMigrationPipeline(
    tx: MigrationPrismaClient,
    bundle: SourceDataBundle,
    sourceWorkspaceId: string,
    target: ResolvedTargetContext,
    imageMapping: ImageMappingFile,
    ctx: {
      dryRun: boolean;
      strict: boolean;
      onConflict: 'skip' | 'error';
      now: Date;
      include: {
        includeTemplates: boolean;
        includeQuestions: boolean;
        includePapers: boolean;
        includeClasses: boolean;
        includeTasks: boolean;
        includeContainerImages: boolean;
      };
    },
    report: WorkspaceMigrationReport,
    attachmentCopyTasks: Array<{
      kind: 'question-attachment' | 'teacher-wp';
      sourceId: string;
      targetId: string;
      name: string;
      size: number;
      sha256: string;
      sourceObjectKey: string;
      targetObjectKey: string;
    }>,
  ): Promise<void> {
    const targetWorkspaceId = target.workspace.id;

    // -------------------------------------------------------------------------
    // Phase 1: Image Snapshots, Catalog Items, PlatformImageAssets, Tags, Container Images
    // -------------------------------------------------------------------------
    const sourceSnapshotById = new Map(bundle.sourceSnapshots.map((s) => [s.id, s]));
    const sourceAssetByImageId = new Map<string, any>();
    for (const asset of bundle.sourceAssets) {
      if (nonEmptyString(asset.imageId) && !sourceAssetByImageId.has(asset.imageId)) {
        sourceAssetByImageId.set(asset.imageId, asset);
      }
    }

    const targetImageMetaByOldImageId = new Map<string, ResolvedTargetImageMeta>();
    const targetImageMetaByOldAssetId = new Map<string, ResolvedTargetImageMeta>();

    // Collect every old VM imageId referenced in source workspace that has a mapping
    const scan = this.scanAllReferences(bundle);
    const oldVmImageIdsToProvision = new Set<string>([
      ...scan.vmImageRefs.keys(),
      ...Object.keys(imageMapping.vmImages),
    ]);

    for (const oldImageId of [...oldVmImageIdsToProvision].sort()) {
      const mapped = lookupVmImageMapping(imageMapping, oldImageId);
      if (!mapped) continue;

      const sourceAsset = sourceAssetByImageId.get(oldImageId) ?? null;
      const sourceSnap = sourceAsset?.sourceSnapshotId
        ? sourceSnapshotById.get(sourceAsset.sourceSnapshotId)
        : bundle.sourceSnapshots.find((s) => s.imageId === oldImageId) ?? null;

      const targetImageId = mapped.imageId;
      const sourceScope = mapped.sourceScope?.trim() || 'self';
      const displayName =
        mapped.name?.trim() || sourceAsset?.displayName || sourceSnap?.sourceImageName || targetImageId;
      const osType = mapped.osType ?? sourceSnap?.osType ?? 'linux';
      const platform = mapped.platform ?? sourceSnap?.platform ?? null;
      const architecture = mapped.architecture ?? sourceSnap?.architecture ?? 'x86_64';

      // 1a. CloudImageSnapshot (reuse if already synced in target workspace)
      const existingSnap = await tx.cloudImageSnapshot.findFirst({
        where: {
          cloudWorkspaceId: targetWorkspaceId,
          provider: 'openstack',
          accountScopeKey: target.accountScopeKey,
          regionId: target.regionId,
          scope: sourceScope,
          imageId: targetImageId,
        },
      });
      let targetSnapshotId: string;
      if (existingSnap) {
        targetSnapshotId = existingSnap.id;
        report.summary.imageSnapshots.skipped += 1;
        report.skipped.push({
          entityType: 'CloudImageSnapshot',
          sourceId: oldImageId,
          targetId: targetSnapshotId,
          reason: '目标工作空间已存在相同 Glance 镜像快照，直接复用。',
        });
      } else {
        targetSnapshotId =
          mapped.sourceSnapshotId ||
          deterministicMigratedId('snap', sourceWorkspaceId, targetWorkspaceId, `${oldImageId}:${targetImageId}`);
        if (!ctx.dryRun) {
          await tx.cloudImageSnapshot.create({
            data: {
              id: targetSnapshotId,
              cloudWorkspaceId: targetWorkspaceId,
              provider: 'openstack',
              accountUid: target.accountUid,
              accountScopeKey: target.accountScopeKey,
              regionId: target.regionId,
              scope: sourceScope,
              imageId: targetImageId,
              sourceImageName: displayName,
              osType,
              platform,
              architecture,
              minimumSystemDiskSize: mapped.systemDiskSize ?? sourceSnap?.minimumSystemDiskSize ?? null,
              status: 'available',
              isAvailable: true,
              lastSyncedAt: ctx.now,
            },
          });
        }
        report.summary.imageSnapshots.created += 1;
      }
      report.idMaps.imageSnapshots[oldImageId] = targetSnapshotId;

      // 1b. ImageCatalogItem
      const existingCatalog = await tx.imageCatalogItem.findFirst({
        where: {
          cloudWorkspaceId: targetWorkspaceId,
          provider: 'openstack',
          accountScopeKey: target.accountScopeKey,
          regionId: target.regionId,
          scope: sourceScope,
          imageId: targetImageId,
        },
      });
      if (existingCatalog) {
        report.summary.imageCatalogItems.skipped += 1;
      } else {
        const catalogId = deterministicMigratedId(
          'cat',
          sourceWorkspaceId,
          targetWorkspaceId,
          `${oldImageId}:${targetImageId}`,
        );
        if (!ctx.dryRun) {
          await tx.imageCatalogItem.create({
            data: {
              id: catalogId,
              cloudWorkspaceId: targetWorkspaceId,
              displayName,
              imageId: targetImageId,
              provider: 'openstack',
              scope: sourceScope,
              accountUid: target.accountUid,
              accountScopeKey: target.accountScopeKey,
              regionId: target.regionId,
              enabled: true,
              sourceSnapshotId: targetSnapshotId,
            },
          });
        }
        report.summary.imageCatalogItems.created += 1;
      }

      // 1c. PlatformImageAsset
      const existingAsset = await tx.platformImageAsset.findFirst({
        where: {
          cloudWorkspaceId: targetWorkspaceId,
          provider: 'openstack',
          accountScopeKey: target.accountScopeKey,
          regionId: target.regionId,
          imageId: targetImageId,
        },
      });
      let targetAssetId: string;
      if (existingAsset) {
        targetAssetId = existingAsset.id;
        report.summary.imageAssets.skipped += 1;
        report.skipped.push({
          entityType: 'PlatformImageAsset',
          sourceId: sourceAsset?.id ?? oldImageId,
          targetId: targetAssetId,
          reason: '目标工作空间已存在对应平台镜像资产，直接复用。',
        });
      } else {
        targetAssetId =
          mapped.platformImageAssetId ||
          deterministicMigratedId('img', sourceWorkspaceId, targetWorkspaceId, `${oldImageId}:${targetImageId}`);
        if (!ctx.dryRun) {
          await tx.platformImageAsset.create({
            data: {
              id: targetAssetId,
              cloudWorkspaceId: targetWorkspaceId,
              provider: 'openstack',
              accountUid: target.accountUid,
              accountScopeKey: target.accountScopeKey,
              regionId: target.regionId,
              sourceScope,
              sourceSnapshotId: targetSnapshotId,
              imageId: targetImageId,
              displayName,
              defaultHostName: sourceAsset?.defaultHostName ?? null,
              defaultPassword: sourceAsset?.defaultPassword ?? null,
              description: sourceAsset?.description ?? `Migrated from ${oldImageId}`,
              ownerUserId: sourceAsset?.ownerUserId ?? null,
              creatorUserId: sourceAsset?.creatorUserId ?? null,
              visibility: sourceAsset?.visibility ?? 'platform',
              enabled: sourceAsset?.enabled ?? true,
            },
          });
        }
        report.summary.imageAssets.created += 1;
      }

      const meta: ResolvedTargetImageMeta = {
        oldImageId,
        targetImageId,
        targetSnapshotId,
        targetAssetId,
        displayName,
        sourceScope,
        osType,
      };
      targetImageMetaByOldImageId.set(oldImageId, meta);
      if (sourceAsset) {
        report.idMaps.imageAssets[sourceAsset.id] = targetAssetId;
        targetImageMetaByOldAssetId.set(sourceAsset.id, meta);
      }
      report.idMaps.imageAssets[oldImageId] = targetAssetId;
    }

    // 1d. PlatformImageTag + PlatformImageAssetTag
    for (const tag of bundle.sourceTags) {
      const existingTag = await tx.platformImageTag.findFirst({
        where: { cloudWorkspaceId: targetWorkspaceId, normalizedName: tag.normalizedName },
      });
      if (existingTag) {
        report.idMaps.imageTags[tag.id] = existingTag.id;
        report.summary.imageTags.skipped += 1;
      } else {
        const newTagId = deterministicMigratedId('tag', sourceWorkspaceId, targetWorkspaceId, tag.normalizedName);
        if (!ctx.dryRun) {
          await tx.platformImageTag.create({
            data: {
              id: newTagId,
              cloudWorkspaceId: targetWorkspaceId,
              name: tag.name,
              normalizedName: tag.normalizedName,
              createdByUserId: tag.createdByUserId ?? null,
            },
          });
        }
        report.idMaps.imageTags[tag.id] = newTagId;
        report.summary.imageTags.created += 1;
      }
    }

    for (const link of bundle.sourceAssetTags) {
      const targetAssetId = report.idMaps.imageAssets[link.platformImageAssetId];
      const targetTagId = report.idMaps.imageTags[link.tagId];
      if (!targetAssetId || !targetTagId) continue;
      const existingLink = await tx.platformImageAssetTag.findFirst({
        where: { platformImageAssetId: targetAssetId, tagId: targetTagId },
      });
      if (!existingLink && !ctx.dryRun) {
        await tx.platformImageAssetTag.create({
          data: {
            cloudWorkspaceId: targetWorkspaceId,
            platformImageAssetId: targetAssetId,
            tagId: targetTagId,
          },
        });
      }
    }

    // 1e. Container Images -> OpenStackContainerImage
    if (ctx.include.includeContainerImages) {
      const containerRefsToRegister = new Map<string, { displayName?: string }>();
      for (const ci of bundle.sourceContainerImages) {
        const ref = nonEmptyString(ci.imageReference);
        if (ref && imageMapping.containerImages[ref]) {
          containerRefsToRegister.set(ref, { displayName: ci.displayName });
        }
      }
      for (const oldRef of scan.containerImageRefs.keys()) {
        if (imageMapping.containerImages[oldRef] && !containerRefsToRegister.has(oldRef)) {
          containerRefsToRegister.set(oldRef, {});
        }
      }
      for (const [oldRef, info] of containerRefsToRegister.entries()) {
        const targetRef = imageMapping.containerImages[oldRef]!;
        const parsed = parseContainerImageReference(targetRef);
        const existingCi = await tx.openStackContainerImage.findFirst({
          where: {
            cloudWorkspaceId: targetWorkspaceId,
            repository: parsed.repository,
            tag: parsed.tag,
          },
        });
        if (existingCi) {
          report.idMaps.containerImages[oldRef] = existingCi.id;
          report.summary.containerImages.skipped += 1;
        } else {
          const newId = deterministicMigratedId(
            'oci',
            sourceWorkspaceId,
            targetWorkspaceId,
            `${parsed.repository}:${parsed.tag}`,
          );
          if (!ctx.dryRun) {
            await tx.openStackContainerImage.create({
              data: {
                id: newId,
                cloudWorkspaceId: targetWorkspaceId,
                registryUrl: parsed.registryUrl,
                repository: parsed.repository,
                tag: parsed.tag,
                imageReference: targetRef,
                displayName: info.displayName || `${parsed.repository}:${parsed.tag}`,
                description: `Migrated from ${oldRef}`,
                sourceType: 'workspace_migration',
                visibility: 'platform',
                lastSyncedAt: ctx.now,
              },
            });
          }
          report.idMaps.containerImages[oldRef] = newId;
          report.summary.containerImages.created += 1;
        }
      }
    }

    const resolveVmTarget = (oldImageId: string, oldAssetId?: string): ResolvedVmImageTarget | null => {
      const meta =
        targetImageMetaByOldImageId.get(oldImageId) ??
        (oldAssetId ? targetImageMetaByOldAssetId.get(oldAssetId) : undefined);
      if (!meta) return null;
      return {
        oldImageId,
        imageId: meta.targetImageId,
        platformImageAssetId: meta.targetAssetId,
        displayName: meta.displayName,
        osType: meta.osType ?? undefined,
      };
    };

    const resolveContainerTarget = (oldRef: string): string | null =>
      imageMapping.containerImages[oldRef] ?? null;

    // -------------------------------------------------------------------------
    // Phase 2: RangeTemplate + RangeTemplateVersion
    // -------------------------------------------------------------------------
    const migratedVersionFingerprints = new Map<string, string>();
    const migratedVersionMetadata = new Map<
      string,
      {
        templateId: string;
        versionId: string;
        version: string;
        name: string;
        publishedAt: Date | null;
        fingerprint: string;
      }
    >();

    if (ctx.include.includeTemplates) {
      const versionsByTemplateId = new Map<string, any[]>();
      for (const ver of bundle.sourceTemplateVersions) {
        const list = versionsByTemplateId.get(ver.templateId) ?? [];
        list.push(ver);
        versionsByTemplateId.set(ver.templateId, list);
      }

      for (const tpl of bundle.sourceTemplates) {
        const deterministicTplId = deterministicMigratedId('tpl', sourceWorkspaceId, targetWorkspaceId, tpl.id);
        const mappedExistingId = report.idMaps.templates[tpl.id];
        const existingTpl =
          (mappedExistingId
            ? await tx.rangeTemplate.findFirst({
                where: { id: mappedExistingId, cloudWorkspaceId: targetWorkspaceId },
              })
            : null) ??
          (await tx.rangeTemplate.findFirst({
            where: { id: deterministicTplId, cloudWorkspaceId: targetWorkspaceId },
          })) ??
          (await tx.rangeTemplate.findFirst({
            where: { cloudWorkspaceId: targetWorkspaceId, slug: tpl.slug, version: tpl.version },
          }));

        let targetTemplateId: string;
        let templateAlreadyExisted = false;

        if (existingTpl) {
          templateAlreadyExisted = true;
          targetTemplateId = existingTpl.id;
          if (ctx.onConflict === 'error') {
            report.summary.templates.conflicts += 1;
            report.errors.push(
              `模板冲突：目标工作空间已存在模板 ${tpl.slug}@${tpl.version}（targetId=${existingTpl.id}）。`,
            );
            continue;
          }
          report.summary.templates.skipped += 1;
          report.skipped.push({
            entityType: 'RangeTemplate',
            sourceId: tpl.id,
            targetId: targetTemplateId,
            reason: `目标工作空间已存在模板 ${tpl.slug}@${tpl.version}。`,
          });
        } else {
          targetTemplateId = deterministicTplId;
          const rewritten = rewriteTemplatePayloadForOpenStack(
            {
              topologyGraph: tpl.topologyGraph,
              topologySpec: tpl.topologySpec,
              scenarioTemplateSpec: tpl.scenarioTemplateSpec,
              compiledProvisionSpec: tpl.compiledProvisionSpec,
              compiledSpec: tpl.compiledSpec,
            },
            {
              imageMapping,
              targetRegionId: target.regionId,
              targetZoneId: target.zoneId,
              resolveVmImageTarget: resolveVmTarget,
              resolveContainerImageTarget: resolveContainerTarget,
            },
          );
          if (rewritten.clearedInstanceTypes.length > 0) {
            report.warnings.push(
              `模板 ${tpl.slug}@${tpl.version} 已自动清除旧云专属规格族并切换为 auto：${rewritten.clearedInstanceTypes.join(', ')}`,
            );
          }

          if (!ctx.dryRun) {
            await tx.rangeTemplate.create({
              data: {
                id: targetTemplateId,
                cloudWorkspaceId: targetWorkspaceId,
                name: tpl.name,
                createdBy: tpl.createdBy ?? 'admin',
                ownerUserId: tpl.ownerUserId ?? null,
                creatorUserId: tpl.creatorUserId ?? null,
                description: tpl.description ?? null,
                slug: tpl.slug,
                version: tpl.version,
                cloudProvider: 'openstack',
                iacType: tpl.iacType ?? 'opentofu',
                modulePathOrRef: OPENSTACK_TEMPLATE_MODULE_PATH,
                topologySpec: optionalJson(rewritten.topologySpec),
                topologyGraph: optionalJson(rewritten.topologyGraph),
                scenarioTemplateSpec: optionalJson(rewritten.scenarioTemplateSpec),
                compiledProvisionSpec: optionalJson(rewritten.compiledProvisionSpec),
                compiledSpec: optionalJson(rewritten.compiledSpec),
                variableSchema: tpl.variableSchema ?? {},
                outputSchema: tpl.outputSchema ?? {},
                defaultNetworkPolicy: optionalJson(tpl.defaultNetworkPolicy),
                visibility: tpl.visibility ?? 'private',
                revision: tpl.revision ?? 1,
                currentDraftVersionId: null,
                currentPublishedVersionId: null,
              },
            });
          }
          report.summary.templates.created += 1;
        }
        report.idMaps.templates[tpl.id] = targetTemplateId;

        // Migrate versions of this template
        const versions = versionsByTemplateId.get(tpl.id) ?? [];
        for (const ver of versions) {
          const deterministicVerId = deterministicMigratedId('rtv', sourceWorkspaceId, targetWorkspaceId, ver.id);
          const mappedExistingVerId = report.idMaps.templateVersions[ver.id];
          const existingVer =
            (mappedExistingVerId
              ? await tx.rangeTemplateVersion.findFirst({
                  where: { id: mappedExistingVerId, cloudWorkspaceId: targetWorkspaceId },
                })
              : null) ??
            (await tx.rangeTemplateVersion.findFirst({
              where: { id: deterministicVerId, cloudWorkspaceId: targetWorkspaceId },
            })) ??
            (await tx.rangeTemplateVersion.findFirst({
              where: {
                cloudWorkspaceId: targetWorkspaceId,
                templateId: targetTemplateId,
                version: ver.version,
              },
            }));

          let targetVersionId: string;
          let versionPayloadForFingerprint: any;

          if (existingVer) {
            targetVersionId = existingVer.id;
            versionPayloadForFingerprint = existingVer;
            if (ctx.onConflict === 'error') {
              report.summary.templateVersions.conflicts += 1;
              report.errors.push(
                `模板版本冲突：模板 ${tpl.slug} 版本 ${ver.version} 已存在（targetId=${existingVer.id}）。`,
              );
              continue;
            }
            report.summary.templateVersions.skipped += 1;
            report.skipped.push({
              entityType: 'RangeTemplateVersion',
              sourceId: ver.id,
              targetId: targetVersionId,
              reason: `目标工作空间已存在模板版本 ${tpl.slug}@${ver.version}。`,
            });
          } else {
            targetVersionId = deterministicVerId;
            const rewrittenVer = rewriteTemplatePayloadForOpenStack(
              {
                topologyGraph: ver.topologyGraph,
                topologySpec: ver.topologySpec,
                scenarioTemplateSpec: ver.scenarioTemplateSpec,
                compiledProvisionSpec: ver.compiledProvisionSpec,
                compiledSpec: ver.compiledSpec,
              },
              {
                imageMapping,
                targetRegionId: target.regionId,
                targetZoneId: target.zoneId,
                resolveVmImageTarget: resolveVmTarget,
                resolveContainerImageTarget: resolveContainerTarget,
              },
            );
            versionPayloadForFingerprint = {
              modulePathOrRef: OPENSTACK_TEMPLATE_MODULE_PATH,
              topologyGraph: rewrittenVer.topologyGraph ?? null,
              topologySpec: rewrittenVer.topologySpec ?? null,
              scenarioTemplateSpec: rewrittenVer.scenarioTemplateSpec ?? null,
              compiledProvisionSpec: rewrittenVer.compiledProvisionSpec ?? null,
              compiledSpec: rewrittenVer.compiledSpec ?? null,
              variableSchema: ver.variableSchema ?? {},
              outputSchema: ver.outputSchema ?? {},
              defaultNetworkPolicy: ver.defaultNetworkPolicy ?? null,
            };

            if (!ctx.dryRun) {
              await tx.rangeTemplateVersion.create({
                data: {
                  id: targetVersionId,
                  cloudWorkspaceId: targetWorkspaceId,
                  templateId: targetTemplateId,
                  version: ver.version,
                  status: ver.status,
                  modulePathOrRef: OPENSTACK_TEMPLATE_MODULE_PATH,
                  topologySpec: optionalJson(rewrittenVer.topologySpec),
                  topologyGraph: optionalJson(rewrittenVer.topologyGraph),
                  scenarioTemplateSpec: optionalJson(rewrittenVer.scenarioTemplateSpec),
                  compiledProvisionSpec: optionalJson(rewrittenVer.compiledProvisionSpec),
                  compiledSpec: optionalJson(rewrittenVer.compiledSpec),
                  variableSchema: ver.variableSchema ?? {},
                  outputSchema: ver.outputSchema ?? {},
                  defaultNetworkPolicy: optionalJson(ver.defaultNetworkPolicy),
                  publishedAt: ver.publishedAt ?? null,
                },
              });
            }
            report.summary.templateVersions.created += 1;
          }

          report.idMaps.templateVersions[ver.id] = targetVersionId;
          const fingerprint = computeTemplateVersionFingerprint(versionPayloadForFingerprint);
          migratedVersionFingerprints.set(ver.id, fingerprint);
          migratedVersionMetadata.set(ver.id, {
            templateId: targetTemplateId,
            versionId: targetVersionId,
            version: ver.version,
            name: tpl.name,
            publishedAt: ver.publishedAt ?? null,
            fingerprint,
          });
        }

        // Link currentDraftVersionId / currentPublishedVersionId on newly created templates
        if (!templateAlreadyExisted && !ctx.dryRun) {
          const nextDraftId = tpl.currentDraftVersionId
            ? report.idMaps.templateVersions[tpl.currentDraftVersionId] ?? null
            : null;
          const nextPublishedId = tpl.currentPublishedVersionId
            ? report.idMaps.templateVersions[tpl.currentPublishedVersionId] ?? null
            : null;
          if (nextDraftId || nextPublishedId) {
            await tx.rangeTemplate.update({
              where: { id: targetTemplateId },
              data: {
                currentDraftVersionId: nextDraftId,
                currentPublishedVersionId: nextPublishedId,
              },
            });
          }
        }
      }
    }

    // -------------------------------------------------------------------------
    // Phase 3: Attachments, Teacher WPs, TheoryQuestion, TheoryPaper
    // -------------------------------------------------------------------------
    const remapTeachingImageSource = (source: unknown): any => {
      if (!isRecord(source)) return source;
      const oldImageId = nonEmptyString(source.imageId);
      if (!oldImageId) return source;
      const meta = targetImageMetaByOldImageId.get(oldImageId);
      if (!meta) return source;
      return {
        assetId: meta.targetAssetId,
        name: meta.displayName,
        sourceSnapshotId: meta.targetSnapshotId,
        cloudWorkspaceId: targetWorkspaceId,
        provider: 'openstack',
        cloudAccountUid: target.accountUid,
        cloudAccountContextId: target.accountContextId ?? source.cloudAccountContextId ?? 'openstack-default',
        regionId: target.regionId,
        zoneId: target.zoneId,
        imageId: meta.targetImageId,
        sourceScope: meta.sourceScope,
      };
    };

    const remapTeachingTemplateSource = (source: unknown): any => {
      if (!isRecord(source)) return source;
      const oldVersionId = nonEmptyString(source.versionId);
      const oldTemplateId = nonEmptyString(source.templateId);
      const meta = oldVersionId ? migratedVersionMetadata.get(oldVersionId) : undefined;
      const targetTemplateId =
        meta?.templateId ?? (oldTemplateId ? report.idMaps.templates[oldTemplateId] ?? oldTemplateId : oldTemplateId);
      const targetVersionId =
        meta?.versionId ?? (oldVersionId ? report.idMaps.templateVersions[oldVersionId] ?? oldVersionId : oldVersionId);
      const nodes = Array.isArray(source.nodes)
        ? source.nodes.map((node: any) =>
            isRecord(node)
              ? {
                  ...node,
                  imageSource: remapTeachingImageSource(node.imageSource),
                }
              : node,
          )
        : [];
      return {
        ...source,
        cloudWorkspaceId: targetWorkspaceId,
        provider: 'openstack',
        cloudAccountUid: target.accountUid,
        cloudAccountContextId: target.accountContextId ?? source.cloudAccountContextId ?? 'openstack-default',
        regionId: target.regionId,
        zoneId: target.zoneId,
        templateId: targetTemplateId,
        versionId: targetVersionId,
        ...(meta ? { version: meta.version, name: source.name ?? meta.name } : {}),
        ...(meta?.publishedAt ? { publishedAt: meta.publishedAt.toISOString() } : {}),
        versionFingerprint:
          (oldVersionId ? migratedVersionFingerprints.get(oldVersionId) : undefined) ?? source.versionFingerprint,
        nodes,
      };
    };

    if (ctx.include.includeQuestions) {
      // 3a. Practical Question Attachments
      for (const att of bundle.sourceAttachments) {
        const deterministicAttId = deterministicMigratedId('att', sourceWorkspaceId, targetWorkspaceId, att.id);
        const newObjectKey = rewriteAttachmentObjectKey(
          att.objectKey,
          targetWorkspaceId,
          'question-attachments',
          att.sha256,
        );
        const existingAtt =
          (report.idMaps.attachments[att.id]?.targetId
            ? await tx.teachingQuestionAttachment.findFirst({
                where: {
                  id: report.idMaps.attachments[att.id]!.targetId,
                  cloudWorkspaceId: targetWorkspaceId,
                },
              })
            : null) ??
          (await tx.teachingQuestionAttachment.findFirst({
            where: { id: deterministicAttId, cloudWorkspaceId: targetWorkspaceId },
          })) ??
          (await tx.teachingQuestionAttachment.findFirst({
            where: { objectKey: newObjectKey },
          }));

        let targetAttId: string;
        if (existingAtt) {
          targetAttId = existingAtt.id;
          report.summary.attachments.skipped += 1;
        } else {
          targetAttId = deterministicAttId;
          if (!ctx.dryRun) {
            await tx.teachingQuestionAttachment.create({
              data: {
                id: targetAttId,
                cloudWorkspaceId: targetWorkspaceId,
                uploadedByUserId: att.uploadedByUserId,
                name: att.name,
                size: att.size,
                objectKey: newObjectKey,
                sha256: att.sha256,
                verifiedAt: att.verifiedAt ?? null,
                linkedAt: att.linkedAt ?? null,
              },
            });
          }
          report.summary.attachments.created += 1;
        }
        report.idMaps.attachments[att.id] = {
          targetId: targetAttId,
          oldObjectKey: att.objectKey,
          newObjectKey: existingAtt?.objectKey ?? newObjectKey,
          sha256: att.sha256,
          size: att.size,
          name: att.name,
          copied: false,
        };
        attachmentCopyTasks.push({
          kind: 'question-attachment',
          sourceId: att.id,
          targetId: targetAttId,
          name: att.name,
          size: att.size,
          sha256: att.sha256,
          sourceObjectKey: att.objectKey,
          targetObjectKey: existingAtt?.objectKey ?? newObjectKey,
        });
      }

      // 3b. Teacher Writeups (TeachingQuestionWp)
      for (const wp of bundle.sourceTeacherWps) {
        const deterministicWpId = deterministicMigratedId('wp', sourceWorkspaceId, targetWorkspaceId, wp.id);
        const newObjectKey = rewriteAttachmentObjectKey(wp.objectKey, targetWorkspaceId, 'teacher-wp', wp.sha256);
        const existingWp =
          (report.idMaps.teacherWps[wp.id]?.targetId
            ? await tx.teachingQuestionWp.findFirst({
                where: {
                  id: report.idMaps.teacherWps[wp.id]!.targetId,
                  cloudWorkspaceId: targetWorkspaceId,
                },
              })
            : null) ??
          (await tx.teachingQuestionWp.findFirst({
            where: { id: deterministicWpId, cloudWorkspaceId: targetWorkspaceId },
          })) ??
          (await tx.teachingQuestionWp.findFirst({
            where: { objectKey: newObjectKey },
          }));

        let targetWpId: string;
        if (existingWp) {
          targetWpId = existingWp.id;
          report.summary.teacherWps.skipped += 1;
        } else {
          targetWpId = deterministicWpId;
          if (!ctx.dryRun) {
            await tx.teachingQuestionWp.create({
              data: {
                id: targetWpId,
                cloudWorkspaceId: targetWorkspaceId,
                uploadedByUserId: wp.uploadedByUserId,
                name: wp.name,
                size: wp.size,
                objectKey: newObjectKey,
                sha256: wp.sha256,
              },
            });
          }
          report.summary.teacherWps.created += 1;
        }
        report.idMaps.teacherWps[wp.id] = {
          targetId: targetWpId,
          oldObjectKey: wp.objectKey,
          newObjectKey: existingWp?.objectKey ?? newObjectKey,
          sha256: wp.sha256,
          size: wp.size,
          name: wp.name,
          copied: false,
        };
        attachmentCopyTasks.push({
          kind: 'teacher-wp',
          sourceId: wp.id,
          targetId: targetWpId,
          name: wp.name,
          size: wp.size,
          sha256: wp.sha256,
          sourceObjectKey: wp.objectKey,
          targetObjectKey: existingWp?.objectKey ?? newObjectKey,
        });
      }

      // 3c. TheoryQuestion + TheoryQuestionVersion
      const versionsByQuestionId = new Map<string, any[]>();
      for (const qv of bundle.sourceQuestionVersions) {
        const list = versionsByQuestionId.get(qv.questionId) ?? [];
        list.push(qv);
        versionsByQuestionId.set(qv.questionId, list);
      }

      for (const question of bundle.sourceQuestions) {
        const deterministicQId = deterministicMigratedId('tq', sourceWorkspaceId, targetWorkspaceId, question.id);
        const mappedExistingQId = report.idMaps.questions[question.id];
        const existingQ =
          (mappedExistingQId
            ? await tx.theoryQuestion.findFirst({
                where: { id: mappedExistingQId, cloudWorkspaceId: targetWorkspaceId },
              })
            : null) ??
          (await tx.theoryQuestion.findFirst({
            where: { id: deterministicQId, cloudWorkspaceId: targetWorkspaceId },
          }));

        let targetQId: string;
        let qAlreadyExisted = false;
        if (existingQ) {
          qAlreadyExisted = true;
          targetQId = existingQ.id;
          if (ctx.onConflict === 'error') {
            report.summary.questions.conflicts += 1;
            report.errors.push(`题目冲突：目标工作空间已存在迁移题目（sourceId=${question.id}, targetId=${existingQ.id}）。`);
            continue;
          }
          report.summary.questions.skipped += 1;
          report.skipped.push({
            entityType: 'TheoryQuestion',
            sourceId: question.id,
            targetId: targetQId,
            reason: '目标工作空间已存在对应迁移题目。',
          });
        } else {
          targetQId = deterministicQId;
          if (!ctx.dryRun) {
            await tx.theoryQuestion.create({
              data: {
                id: targetQId,
                cloudWorkspaceId: targetWorkspaceId,
                createdByUserId: question.createdByUserId,
                visibility: question.visibility,
                currentVersionId: null,
                deletedAt: question.deletedAt ?? null,
              },
            });
          }
          report.summary.questions.created += 1;
        }
        report.idMaps.questions[question.id] = targetQId;

        for (const qv of versionsByQuestionId.get(question.id) ?? []) {
          const deterministicQvId = deterministicMigratedId('tqv', sourceWorkspaceId, targetWorkspaceId, qv.id);
          const existingQv =
            (await tx.theoryQuestionVersion.findFirst({
              where: { id: deterministicQvId },
            })) ??
            (await tx.theoryQuestionVersion.findFirst({
              where: { questionId: targetQId, version: qv.version },
            }));

          let targetQvId: string;
          if (existingQv) {
            targetQvId = existingQv.id;
            if (ctx.onConflict === 'error') {
              report.summary.questionVersions.conflicts += 1;
              report.errors.push(`题目版本冲突：sourceVersionId=${qv.id} 已存在（targetId=${existingQv.id}）。`);
              continue;
            }
            report.summary.questionVersions.skipped += 1;
          } else {
            targetQvId = deterministicQvId;
            const remappedAttachments = Array.isArray(qv.attachments)
              ? qv.attachments.map((att: any) =>
                  isRecord(att) && nonEmptyString(att.id) && report.idMaps.attachments[att.id]
                    ? { ...att, id: report.idMaps.attachments[att.id]!.targetId }
                    : att,
                )
              : [];
            const remappedWpId = qv.teacherWpObjectId
              ? report.idMaps.teacherWps[qv.teacherWpObjectId]?.targetId ?? qv.teacherWpObjectId
              : null;
            const remappedImageSource = qv.imageSource ? remapTeachingImageSource(qv.imageSource) : undefined;
            const remappedTemplateSource = qv.templateSource
              ? remapTeachingTemplateSource(qv.templateSource)
              : undefined;

            if (!ctx.dryRun) {
              await tx.theoryQuestionVersion.create({
                data: {
                  id: targetQvId,
                  questionId: targetQId,
                  version: qv.version,
                  title: qv.title,
                  description: qv.description,
                  prompt: qv.prompt,
                  type: qv.type,
                  visibility: qv.visibility,
                  knowledgeType: qv.knowledgeType ?? null,
                  tags: qv.tags ?? [],
                  options: qv.options ?? [],
                  correctOptionIds: qv.correctOptionIds ?? [],
                  explanation: qv.explanation ?? '',
                  learnerExplanation: qv.learnerExplanation ?? '',
                  defaultPoints: qv.defaultPoints,
                  subquestions: qv.subquestions ?? [],
                  attachments: remappedAttachments,
                  templateSource: optionalJson(remappedTemplateSource),
                  visibleNodes: qv.visibleNodes ?? [],
                  imageSource: optionalJson(remappedImageSource),
                  ports: qv.ports ?? [],
                  teacherWp: qv.teacherWp ?? '',
                  teacherWpObjectId: remappedWpId,
                },
              });
            }
            report.summary.questionVersions.created += 1;
          }
          report.idMaps.questionVersions[qv.id] = targetQvId;
        }

        if (!qAlreadyExisted && !ctx.dryRun && question.currentVersionId) {
          const targetCurrentQvId = report.idMaps.questionVersions[question.currentVersionId] ?? null;
          if (targetCurrentQvId) {
            await tx.theoryQuestion.update({
              where: { id: targetQId },
              data: { currentVersionId: targetCurrentQvId },
            });
          }
        }
      }
    }

    // 3d. TheoryPaper + TheoryPaperVersion + TheoryPaperItem
    if (ctx.include.includePapers) {
      const versionsByPaperId = new Map<string, any[]>();
      for (const pv of bundle.sourcePaperVersions) {
        const list = versionsByPaperId.get(pv.paperId) ?? [];
        list.push(pv);
        versionsByPaperId.set(pv.paperId, list);
      }
      const itemsByPaperVersionId = new Map<string, any[]>();
      for (const item of bundle.sourcePaperItems) {
        const list = itemsByPaperVersionId.get(item.paperVersionId) ?? [];
        list.push(item);
        itemsByPaperVersionId.set(item.paperVersionId, list);
      }

      for (const paper of bundle.sourcePapers) {
        const deterministicPId = deterministicMigratedId('tp', sourceWorkspaceId, targetWorkspaceId, paper.id);
        const mappedExistingPId = report.idMaps.papers[paper.id];
        const existingP =
          (mappedExistingPId
            ? await tx.theoryPaper.findFirst({
                where: { id: mappedExistingPId, cloudWorkspaceId: targetWorkspaceId },
              })
            : null) ??
          (await tx.theoryPaper.findFirst({
            where: { id: deterministicPId, cloudWorkspaceId: targetWorkspaceId },
          }));

        let targetPaperId: string;
        let paperAlreadyExisted = false;
        if (existingP) {
          paperAlreadyExisted = true;
          targetPaperId = existingP.id;
          if (ctx.onConflict === 'error') {
            report.summary.papers.conflicts += 1;
            report.errors.push(`试卷冲突：目标工作空间已存在迁移试卷（sourceId=${paper.id}, targetId=${existingP.id}）。`);
            continue;
          }
          report.summary.papers.skipped += 1;
          report.skipped.push({
            entityType: 'TheoryPaper',
            sourceId: paper.id,
            targetId: targetPaperId,
            reason: '目标工作空间已存在对应迁移试卷。',
          });
        } else {
          targetPaperId = deterministicPId;
          if (!ctx.dryRun) {
            await tx.theoryPaper.create({
              data: {
                id: targetPaperId,
                cloudWorkspaceId: targetWorkspaceId,
                createdByUserId: paper.createdByUserId,
                visibility: paper.visibility,
                currentVersionId: null,
                deletedAt: null,
              },
            });
          }
          report.summary.papers.created += 1;
        }
        report.idMaps.papers[paper.id] = targetPaperId;

        for (const pv of versionsByPaperId.get(paper.id) ?? []) {
          const deterministicPvId = deterministicMigratedId('tpv', sourceWorkspaceId, targetWorkspaceId, pv.id);
          const existingPv =
            (await tx.theoryPaperVersion.findFirst({ where: { id: deterministicPvId } })) ??
            (await tx.theoryPaperVersion.findFirst({
              where: { paperId: targetPaperId, version: pv.version },
            }));

          let targetPvId: string;
          if (existingPv) {
            targetPvId = existingPv.id;
            if (ctx.onConflict === 'error') {
              report.summary.paperVersions.conflicts += 1;
              report.errors.push(`试卷版本冲突：sourcePaperVersionId=${pv.id} 已存在（targetId=${existingPv.id}）。`);
              continue;
            }
            report.summary.paperVersions.skipped += 1;
          } else {
            targetPvId = deterministicPvId;
            if (!ctx.dryRun) {
              await tx.theoryPaperVersion.create({
                data: {
                  id: targetPvId,
                  paperId: targetPaperId,
                  version: pv.version,
                  title: pv.title,
                  description: pv.description,
                  visibility: pv.visibility,
                  questionCount: pv.questionCount,
                  totalPoints: pv.totalPoints,
                  practicalQuestionCount: pv.practicalQuestionCount ?? 0,
                  practicalPoints: pv.practicalPoints ?? 0,
                },
              });
            }
            report.summary.paperVersions.created += 1;
          }
          report.idMaps.paperVersions[pv.id] = targetPvId;

          for (const item of itemsByPaperVersionId.get(pv.id) ?? []) {
            const targetQvId = report.idMaps.questionVersions[item.questionVersionId];
            if (!targetQvId) {
              report.warnings.push(
                `试卷项 ${item.id} 引用的题目版本 ${item.questionVersionId} 未在本次迁移中映射，跳过关联。`,
              );
              continue;
            }
            const deterministicItemId = deterministicMigratedId('tpi', sourceWorkspaceId, targetWorkspaceId, item.id);
            const existingItem =
              (await tx.theoryPaperItem.findFirst({ where: { id: deterministicItemId } })) ??
              (await tx.theoryPaperItem.findFirst({
                where: { paperVersionId: targetPvId, position: item.position },
              }));
            if (existingItem) {
              report.idMaps.paperItems[item.id] = existingItem.id;
            } else {
              if (!ctx.dryRun) {
                await tx.theoryPaperItem.create({
                  data: {
                    id: deterministicItemId,
                    paperVersionId: targetPvId,
                    questionVersionId: targetQvId,
                    position: item.position,
                    points: item.points,
                    subquestionPoints: item.subquestionPoints ?? {},
                  },
                });
              }
              report.idMaps.paperItems[item.id] = deterministicItemId;
            }
          }
        }

        if (!paperAlreadyExisted && !ctx.dryRun && paper.currentVersionId) {
          const targetCurrentPvId = report.idMaps.paperVersions[paper.currentVersionId] ?? null;
          if (targetCurrentPvId) {
            await tx.theoryPaper.update({
              where: { id: targetPaperId },
              data: { currentVersionId: targetCurrentPvId },
            });
          }
        }
      }
    }

    // -------------------------------------------------------------------------
    // Phase 4: TeachingClass, Teachers, Enrollments, WorkspaceMemberships, TheoryAssessmentTask
    // -------------------------------------------------------------------------
    const ensureWorkspaceMembership = async (userId: string) => {
      const existing = await tx.workspaceMembership.findFirst({
        where: { userId, cloudWorkspaceId: targetWorkspaceId },
      });
      if (existing) {
        report.summary.classMemberships.skipped += 1;
        return;
      }
      if (!ctx.dryRun) {
        await tx.workspaceMembership.create({
          data: {
            id: deterministicMigratedId('wsm', sourceWorkspaceId, targetWorkspaceId, userId),
            userId,
            cloudWorkspaceId: targetWorkspaceId,
            source: 'workspace_migration',
          },
        });
      }
      report.summary.classMemberships.created += 1;
    };

    if (ctx.include.includeClasses) {
      const teachersByClassId = new Map<string, any[]>();
      for (const ct of bundle.sourceClassTeachers) {
        const list = teachersByClassId.get(ct.classId) ?? [];
        list.push(ct);
        teachersByClassId.set(ct.classId, list);
      }
      const enrollmentsByClassId = new Map<string, any[]>();
      for (const enr of bundle.sourceClassEnrollments) {
        const list = enrollmentsByClassId.get(enr.classId) ?? [];
        list.push(enr);
        enrollmentsByClassId.set(enr.classId, list);
      }

      const memberUsersSeen = new Set<string>();
      for (const cls of bundle.sourceClasses) {
        const deterministicClsId = deterministicMigratedId('cls', sourceWorkspaceId, targetWorkspaceId, cls.id);
        const mappedExistingClsId = report.idMaps.classes[cls.id];
        const existingCls =
          (mappedExistingClsId
            ? await tx.teachingClass.findFirst({
                where: { id: mappedExistingClsId, cloudWorkspaceId: targetWorkspaceId },
              })
            : null) ??
          (await tx.teachingClass.findFirst({
            where: { id: deterministicClsId, cloudWorkspaceId: targetWorkspaceId },
          }));

        let targetClassId: string;
        if (existingCls) {
          targetClassId = existingCls.id;
          if (ctx.onConflict === 'error') {
            report.summary.classes.conflicts += 1;
            report.errors.push(`班级冲突：目标工作空间已存在迁移班级 ${cls.name}（targetId=${existingCls.id}）。`);
            continue;
          }
          report.summary.classes.skipped += 1;
          report.skipped.push({
            entityType: 'TeachingClass',
            sourceId: cls.id,
            targetId: targetClassId,
            reason: `目标工作空间已存在迁移班级 ${cls.name}。`,
          });
        } else {
          targetClassId = deterministicClsId;
          const newCode = deterministicClassCode(sourceWorkspaceId, targetWorkspaceId, cls.code);
          if (!ctx.dryRun) {
            await tx.teachingClass.create({
              data: {
                id: targetClassId,
                code: newCode,
                name: cls.name,
                cloudWorkspaceId: targetWorkspaceId,
                createdByUserId: cls.createdByUserId,
                expiresAt: cls.expiresAt ?? null,
                lifecycleVersion: cls.lifecycleVersion ?? 1,
                takeoverRequired: Boolean(cls.takeoverRequired),
                deletedAt: null,
              },
            });
          }
          report.summary.classes.created += 1;
        }
        report.idMaps.classes[cls.id] = targetClassId;

        if (!memberUsersSeen.has(cls.createdByUserId)) {
          memberUsersSeen.add(cls.createdByUserId);
          await ensureWorkspaceMembership(cls.createdByUserId);
        }

        for (const teacher of teachersByClassId.get(cls.id) ?? []) {
          const existingTeacher = await tx.classTeacher.findFirst({
            where: { classId: targetClassId, userId: teacher.userId },
          });
          if (!existingTeacher && !ctx.dryRun) {
            await tx.classTeacher.create({
              data: { classId: targetClassId, userId: teacher.userId },
            });
          }
          if (!memberUsersSeen.has(teacher.userId)) {
            memberUsersSeen.add(teacher.userId);
            await ensureWorkspaceMembership(teacher.userId);
          }
        }

        for (const enr of enrollmentsByClassId.get(cls.id) ?? []) {
          const deterministicEnrId = deterministicMigratedId('enr', sourceWorkspaceId, targetWorkspaceId, enr.id);
          const existingEnr =
            (await tx.classEnrollment.findFirst({ where: { id: deterministicEnrId } })) ??
            (await tx.classEnrollment.findFirst({
              where: { classId: targetClassId, userId: enr.userId, removedAt: null },
            }));
          if (!existingEnr && !ctx.dryRun) {
            await tx.classEnrollment.create({
              data: {
                id: deterministicEnrId,
                classId: targetClassId,
                userId: enr.userId,
                username: enr.username ?? null,
                normalizedUsername: enr.normalizedUsername ?? null,
                aliasVersion: enr.aliasVersion ?? 1,
                legacyReviewRequired: Boolean(enr.legacyReviewRequired),
                removedAt: null,
              },
            });
          }
          if (!memberUsersSeen.has(enr.userId)) {
            memberUsersSeen.add(enr.userId);
            await ensureWorkspaceMembership(enr.userId);
          }
        }
      }
    }

    if (ctx.include.includeTasks) {
      const snapshotsByTaskId = new Map<string, any[]>();
      for (const snap of bundle.sourceTaskSnapshots) {
        const list = snapshotsByTaskId.get(snap.taskId) ?? [];
        list.push(snap);
        snapshotsByTaskId.set(snap.taskId, list);
      }
      const participantsByTaskId = new Map<string, any[]>();
      for (const part of bundle.sourceTaskParticipants) {
        const list = participantsByTaskId.get(part.taskId) ?? [];
        list.push(part);
        participantsByTaskId.set(part.taskId, list);
      }

      const remapFrozenTaskQuestions = (questions: unknown): any => {
        if (!Array.isArray(questions)) return [];
        return questions.map((raw) => {
          if (!isRecord(raw)) return raw;
          const remappedId = nonEmptyString(raw.id) ? report.idMaps.paperItems[raw.id] ?? raw.id : raw.id;
          const remappedAttachments = Array.isArray(raw.attachments)
            ? raw.attachments.map((att: any) =>
                isRecord(att) && nonEmptyString(att.id) && report.idMaps.attachments[att.id]
                  ? { ...att, id: report.idMaps.attachments[att.id]!.targetId }
                  : att,
              )
            : raw.attachments;
          return {
            ...raw,
            id: remappedId,
            ...(remappedAttachments !== undefined ? { attachments: remappedAttachments } : {}),
            ...(raw.imageSource !== undefined
              ? { imageSource: remapTeachingImageSource(raw.imageSource) }
              : {}),
            ...(raw.templateSource !== undefined
              ? { templateSource: remapTeachingTemplateSource(raw.templateSource) }
              : {}),
          };
        });
      };

      for (const task of bundle.sourceTasks) {
        const targetClassId = report.idMaps.classes[task.classId];
        const targetPaperVersionId = report.idMaps.paperVersions[task.paperVersionId];
        if (!targetClassId || !targetPaperVersionId) {
          report.warnings.push(
            `教学任务 ${task.title}(${task.id}) 缺少目标班级或试卷版本映射，已跳过（不搬运跨云运行态）。`,
          );
          continue;
        }

        const deterministicTaskId = deterministicMigratedId('tsk', sourceWorkspaceId, targetWorkspaceId, task.id);
        const mappedExistingTaskId = report.idMaps.tasks[task.id];
        const operationId = deterministicTaskOperationId(sourceWorkspaceId, targetWorkspaceId, task.id);
        const existingTask =
          (mappedExistingTaskId
            ? await tx.theoryAssessmentTask.findFirst({ where: { id: mappedExistingTaskId } })
            : null) ??
          (await tx.theoryAssessmentTask.findFirst({ where: { id: deterministicTaskId } })) ??
          (await tx.theoryAssessmentTask.findFirst({
            where: { createdByUserId: task.createdByUserId, operationId },
          }));

        let targetTaskId: string;
        if (existingTask) {
          targetTaskId = existingTask.id;
          if (ctx.onConflict === 'error') {
            report.summary.tasks.conflicts += 1;
            report.errors.push(`教学任务冲突：目标工作空间已存在迁移任务 ${task.title}（targetId=${existingTask.id}）。`);
            continue;
          }
          report.summary.tasks.skipped += 1;
          report.skipped.push({
            entityType: 'TheoryAssessmentTask',
            sourceId: task.id,
            targetId: targetTaskId,
            reason: `目标工作空间已存在迁移任务 ${task.title}。`,
          });
        } else {
          targetTaskId = deterministicTaskId;
          const remappedQuestions = remapFrozenTaskQuestions(task.questions);
          if (!ctx.dryRun) {
            await tx.theoryAssessmentTask.create({
              data: {
                id: targetTaskId,
                classId: targetClassId,
                kind: task.kind,
                createdByUserId: task.createdByUserId,
                paperVersionId: targetPaperVersionId,
                operationId,
                requestHash: task.requestHash,
                title: task.title,
                description: task.description,
                className: task.className,
                paperTitle: task.paperTitle,
                questions: remappedQuestions,
                totalPoints: task.totalPoints,
                opensAt: task.opensAt,
                closesAt: task.closesAt,
                durationMinutes: task.durationMinutes ?? null,
                maxAttempts: task.maxAttempts ?? null,
                environmentLimit: task.environmentLimit ?? 3,
                aggregation: task.aggregation,
                practiceFeedbackTiming: task.practiceFeedbackTiming ?? 'after_close',
                showPracticeExplanations: Boolean(task.showPracticeExplanations),
                scoringVersion: task.scoringVersion ?? 'exact_set_v1',
                revision: task.revision ?? 1,
                publishedAt: task.publishedAt ?? null,
                resultsPublishedAt: task.resultsPublishedAt ?? null,
              },
            });
          }
          report.summary.tasks.created += 1;
        }
        report.idMaps.tasks[task.id] = targetTaskId;

        for (const snap of snapshotsByTaskId.get(task.id) ?? []) {
          const snapPaperVersionId = report.idMaps.paperVersions[snap.paperVersionId] ?? targetPaperVersionId;
          const existingSnap = await tx.theoryAssessmentPaperSnapshot.findFirst({
            where: { taskId: targetTaskId, revision: snap.revision },
          });
          if (!existingSnap && !ctx.dryRun) {
            await tx.theoryAssessmentPaperSnapshot.create({
              data: {
                taskId: targetTaskId,
                revision: snap.revision,
                paperVersionId: snapPaperVersionId,
                questions: remapFrozenTaskQuestions(snap.questions),
                totalPoints: snap.totalPoints,
                scoringVersion: snap.scoringVersion,
              },
            });
          }
        }

        for (const part of participantsByTaskId.get(task.id) ?? []) {
          const existingPart = await tx.theoryAssessmentParticipant.findFirst({
            where: { taskId: targetTaskId, userId: part.userId },
          });
          if (!existingPart && !ctx.dryRun) {
            await tx.theoryAssessmentParticipant.create({
              data: {
                taskId: targetTaskId,
                userId: part.userId,
                username: part.username,
                revokedAt: part.revokedAt ?? null,
              },
            });
          }
        }
      }
    }
  }
}
