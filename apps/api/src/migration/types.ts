import type { CloudProvider } from '@aliyun-cyber-range/database/generated/client';

export const OPENSTACK_TEMPLATE_MODULE_PATH = 'infra/opentofu/modules/openstack-enterprise-range';

export type OpenStackImageSourceScope = 'custom' | 'public';

export type VmImageMappingEntry = {
  imageId: string;
  name?: string;
  osType?: string;
  platform?: string;
  architecture?: string;
  sourceScope?: OpenStackImageSourceScope;
  platformImageAssetId?: string;
  sourceSnapshotId?: string;
  systemDiskSize?: number;
};

export type ImageMappingFile = {
  schemaVersion?: string;
  generatedAt?: string;
  sourceWorkspaceId?: string;
  vmImages: Record<string, VmImageMappingEntry>;
  containerImages: Record<string, string>;
  flavorMapping?: Record<string, string>;
};

export type ImageReferenceUsage = {
  imageId: string;
  displayName?: string;
  osType?: string | null;
  platform?: string | null;
  architecture?: string | null;
  referencedBy: string[];
};

export type ContainerImageReferenceUsage = {
  imageRef: string;
  displayName?: string;
  referencedBy: string[];
};

export type MappingTemplateResult = {
  schemaVersion: '1.0.0';
  generatedAt: string;
  sourceWorkspace: {
    id: string;
    displayName: string;
    provider: CloudProvider;
    accountUid: string | null;
  };
  mappingTemplate: ImageMappingFile;
  references: {
    vmImages: ImageReferenceUsage[];
    containerImages: ContainerImageReferenceUsage[];
    instanceTypes: Array<{ instanceType: string; referencedBy: string[] }>;
  };
};

export type MigrationConflictMode = 'skip' | 'error';

export type WorkspaceMigrationOptions = {
  sourceWorkspaceId: string;
  targetWorkspaceId: string;
  imageMapping?: ImageMappingFile;
  dryRun?: boolean;
  strict?: boolean;
  onConflict?: MigrationConflictMode;
  previousReport?: WorkspaceMigrationReport;
  localAttachmentRoot?: string;
  copyLocalAttachments?: boolean;
  targetRegionId?: string;
  targetZoneId?: string;
  targetOwnerUserId?: string;
  targetRegistryUrl?: string;
  includeTemplates?: boolean;
  includeQuestions?: boolean;
  includePapers?: boolean;
  includeClasses?: boolean;
  includeTasks?: boolean;
  includeContainerImages?: boolean;
  now?: () => Date;
};

export type EntityMigrationCounter = {
  created: number;
  skipped: number;
  conflicts: number;
  errors: number;
};

export type MigratedAttachmentRecord = {
  targetId: string;
  oldObjectKey: string;
  newObjectKey: string;
  sha256: string;
  size: number;
  name: string;
  copied: boolean;
};

export type AttachmentSyncManifestEntry = {
  kind: 'question-attachment' | 'teacher-wp';
  sourceId: string;
  targetId: string;
  name: string;
  size: number;
  sha256: string;
  sourceObjectKey: string;
  targetObjectKey: string;
  status:
    | 'copied'
    | 'already_present'
    | 'pending_external_sync'
    | 'dry_run_planned'
    | 'missing_source_file';
  detail?: string;
};

export type LearnerReenrollmentManifestEntry = {
  sourceClassId: string;
  sourceClassCode: string;
  sourceClassName: string;
  targetClassId: string;
  targetClassCode: string;
  sourceUserId: string;
  username: string | null;
  normalizedUsername: string | null;
  studentNo: string | null;
  displayName: string | null;
  lifecycleType: string;
  reason: string;
};

export type SkippedEntityEntry = {
  entityType: string;
  sourceId: string;
  targetId: string;
  reason: string;
};

export type WorkspaceMigrationReport = {
  schemaVersion: '1.0.0';
  mode: 'dry-run' | 'execute';
  startedAt: string;
  finishedAt: string;
  readyToExecute: boolean;
  options: {
    strict: boolean;
    onConflict: MigrationConflictMode;
    copyLocalAttachments: boolean;
  };
  sourceWorkspace: {
    id: string;
    displayName: string;
    provider: CloudProvider;
    accountUid: string | null;
    isReadOnly: boolean;
  };
  targetWorkspace: {
    id: string;
    displayName: string;
    provider: CloudProvider;
    accountUid: string | null;
    isReadOnly: boolean;
    cloudAccountContextId: string | null;
    regionId: string;
    zoneId: string;
  };
  summary: {
    imageSnapshots: EntityMigrationCounter;
    imageCatalogItems: EntityMigrationCounter;
    imageAssets: EntityMigrationCounter;
    imageTags: EntityMigrationCounter;
    containerImages: EntityMigrationCounter;
    templates: EntityMigrationCounter;
    templateVersions: EntityMigrationCounter;
    attachments: EntityMigrationCounter;
    teacherWps: EntityMigrationCounter;
    questions: EntityMigrationCounter;
    questionVersions: EntityMigrationCounter;
    papers: EntityMigrationCounter;
    paperVersions: EntityMigrationCounter;
    classes: EntityMigrationCounter;
    classMemberships: EntityMigrationCounter;
    tasks: EntityMigrationCounter;
  };
  idMaps: {
    imageSnapshots: Record<string, string>;
    imageAssets: Record<string, string>;
    imageTags: Record<string, string>;
    containerImages: Record<string, string>;
    templates: Record<string, string>;
    templateVersions: Record<string, string>;
    attachments: Record<string, MigratedAttachmentRecord>;
    teacherWps: Record<string, MigratedAttachmentRecord>;
    questions: Record<string, string>;
    questionVersions: Record<string, string>;
    papers: Record<string, string>;
    paperVersions: Record<string, string>;
    paperItems: Record<string, string>;
    classes: Record<string, string>;
    tasks: Record<string, string>;
  };
  attachmentSyncManifest: AttachmentSyncManifestEntry[];
  learnerReenrollmentManifest: LearnerReenrollmentManifestEntry[];
  unmapped: {
    vmImages: Array<{ imageId: string; referencedBy: string[] }>;
    containerImages: Array<{ imageRef: string; referencedBy: string[] }>;
  };
  skipped: SkippedEntityEntry[];
  warnings: string[];
  errors: string[];
};

export class WorkspaceMigrationValidationError extends Error {
  constructor(
    message: string,
    readonly code:
      | 'INVALID_WORKSPACE'
      | 'MISSING_IMAGE_MAPPINGS'
      | 'MIGRATION_CONFLICT'
      | 'INVALID_IMAGE_MAPPING',
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'WorkspaceMigrationValidationError';
  }
}

export function createEmptyCounter(): EntityMigrationCounter {
  return { created: 0, skipped: 0, conflicts: 0, errors: 0 };
}

export function normalizeImageMappingFile(raw?: Partial<ImageMappingFile> | null): ImageMappingFile {
  const vmImages: Record<string, VmImageMappingEntry> = {};
  const containerImages: Record<string, string> = {};
  const flavorMapping: Record<string, string> = {};

  if (raw?.vmImages && typeof raw.vmImages === 'object') {
    for (const [oldId, entry] of Object.entries(raw.vmImages) as Array<[string, unknown]>) {
      const key = oldId.trim();
      if (!key) continue;
      if (typeof entry === 'string') {
        const trimmed = entry.trim();
        if (trimmed && !isPlaceholderMappingValue(trimmed)) {
          vmImages[key] = { imageId: trimmed };
        }
      } else if (entry && typeof entry === 'object') {
        const obj = entry as VmImageMappingEntry;
        if (typeof obj.imageId === 'string') {
          const trimmed = obj.imageId.trim();
          if (trimmed && !isPlaceholderMappingValue(trimmed)) {
            vmImages[key] = { ...obj, imageId: trimmed };
          }
        }
      }
    }
  }

  if (raw?.containerImages && typeof raw.containerImages === 'object') {
    for (const [oldRef, targetRef] of Object.entries(raw.containerImages)) {
      const key = oldRef.trim();
      if (!key || typeof targetRef !== 'string') continue;
      const trimmed = targetRef.trim();
      if (trimmed && !isPlaceholderMappingValue(trimmed)) {
        containerImages[key] = trimmed;
      }
    }
  }

  if (raw?.flavorMapping && typeof raw.flavorMapping === 'object') {
    for (const [oldFlavor, targetFlavor] of Object.entries(raw.flavorMapping)) {
      const key = oldFlavor.trim();
      if (!key || typeof targetFlavor !== 'string') continue;
      const trimmed = targetFlavor.trim();
      if (trimmed && !isPlaceholderMappingValue(trimmed)) {
        flavorMapping[key] = trimmed;
      }
    }
  }

  return {
    schemaVersion: raw?.schemaVersion ?? '1.0.0',
    ...(raw?.generatedAt ? { generatedAt: raw.generatedAt } : {}),
    ...(raw?.sourceWorkspaceId ? { sourceWorkspaceId: raw.sourceWorkspaceId } : {}),
    vmImages,
    containerImages,
    ...(Object.keys(flavorMapping).length ? { flavorMapping } : {}),
  };
}

export function normalizeOpenStackSourceScope(raw?: string | null): OpenStackImageSourceScope {
  if (raw === undefined || raw === null || raw.trim() === '') return 'custom';
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'custom' || normalized === 'public') return normalized;
  throw new WorkspaceMigrationValidationError(
    `无效的 OpenStack 镜像 sourceScope "${raw}"：仅允许 "custom" 或 "public"。`,
    'INVALID_IMAGE_MAPPING',
  );
}

export function isPlaceholderMappingValue(value: string): boolean {
  const normalized = value.trim();
  return (
    normalized.length === 0 ||
    normalized.startsWith('<REPLACE_') ||
    normalized.startsWith('<OPTIONAL_') ||
    normalized.startsWith('<TODO') ||
    /^<[A-Z0-9_ -]+>$/.test(normalized) ||
    normalized === 'REPLACE_WITH_GLANCE_UUID' ||
    normalized === 'REPLACE_WITH_REGISTRY_REF'
  );
}
