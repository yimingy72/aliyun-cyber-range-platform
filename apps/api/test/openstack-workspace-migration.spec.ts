import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { rewriteAttachmentObjectKey, syncLocalAttachmentBlob } from '../src/migration/attachment-migrator';
import { parseMigrationCliArgs, runMigrationCli } from '../src/migration/cli';
import { computeTemplateVersionFingerprint, sha256Hex, workspaceKeySegment } from '../src/migration/deterministic-id';
import { parseContainerImageReference } from '../src/migration/template-rewriter';
import {
  normalizeImageMappingFile,
  OPENSTACK_TEMPLATE_MODULE_PATH,
  WorkspaceMigrationValidationError,
  type ImageMappingFile,
} from '../src/migration/types';
import { WorkspaceMigrationService, type MigrationPrismaClient } from '../src/migration/workspace-migration.service';

type TableName =
  | 'cloudWorkspace'
  | 'platformUser'
  | 'cloudAccountContext'
  | 'cloudImageSnapshot'
  | 'imageCatalogItem'
  | 'platformImageAsset'
  | 'platformImageTag'
  | 'platformImageAssetTag'
  | 'platformContainerImage'
  | 'openStackContainerImage'
  | 'rangeTemplate'
  | 'rangeTemplateVersion'
  | 'teachingQuestionAttachment'
  | 'teachingQuestionWp'
  | 'theoryQuestion'
  | 'theoryQuestionVersion'
  | 'theoryPaper'
  | 'theoryPaperVersion'
  | 'theoryPaperItem'
  | 'teachingClass'
  | 'classTeacher'
  | 'classEnrollment'
  | 'workspaceMembership'
  | 'theoryAssessmentTask'
  | 'theoryAssessmentPaperSnapshot'
  | 'theoryAssessmentParticipant';

function matchesWhere(row: Record<string, any>, where?: Record<string, any>): boolean {
  if (!where) return true;
  for (const [key, expected] of Object.entries(where)) {
    const actual = row[key];
    if (expected === null) {
      if (actual !== null && actual !== undefined) return false;
      continue;
    }
    if (expected && typeof expected === 'object' && !Array.isArray(expected) && !(expected instanceof Date)) {
      if ('in' in expected && Array.isArray(expected.in)) {
        if (!expected.in.includes(actual)) return false;
        continue;
      }
      if ('not' in expected) {
        if (actual === expected.not) return false;
        continue;
      }
    }
    if (actual !== expected) return false;
  }
  return true;
}

function canonicalizePgJsonb(value: unknown): any {
  if (Array.isArray(value)) return value.map(canonicalizePgJsonb);
  if (value && typeof value === 'object' && !(value instanceof Date)) {
    // PostgreSQL jsonb orders keys by byte length first, then lexicographically!
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0));
    const out: Record<string, unknown> = {};
    for (const [k, v] of entries) {
      out[k] = canonicalizePgJsonb(v);
    }
    return out;
  }
  return value;
}

class InMemoryMigrationPrisma {
  readonly tables: Record<TableName, any[]> = {
    cloudWorkspace: [],
    platformUser: [],
    cloudAccountContext: [],
    cloudImageSnapshot: [],
    imageCatalogItem: [],
    platformImageAsset: [],
    platformImageTag: [],
    platformImageAssetTag: [],
    platformContainerImage: [],
    openStackContainerImage: [],
    rangeTemplate: [],
    rangeTemplateVersion: [],
    teachingQuestionAttachment: [],
    teachingQuestionWp: [],
    theoryQuestion: [],
    theoryQuestionVersion: [],
    theoryPaper: [],
    theoryPaperVersion: [],
    theoryPaperItem: [],
    teachingClass: [],
    classTeacher: [],
    classEnrollment: [],
    workspaceMembership: [],
    theoryAssessmentTask: [],
    theoryAssessmentPaperSnapshot: [],
    theoryAssessmentParticipant: [],
  };

  writeCount = 0;
  transactionCount = 0;

  private delegate(name: TableName) {
    return {
      findUnique: async (args: { where: Record<string, any> }) => {
        const found = this.tables[name].find((row) => matchesWhere(row, args.where));
        return found ? structuredClone(found) : null;
      },
      findFirst: async (args: { where?: Record<string, any> } = {}) => {
        const found = this.tables[name].find((row) => matchesWhere(row, args.where));
        return found ? structuredClone(found) : null;
      },
      findMany: async (args: { where?: Record<string, any> } = {}) => {
        return this.tables[name].filter((row) => matchesWhere(row, args.where)).map((r) => structuredClone(r));
      },
      create: async (args: { data: Record<string, any> }) => {
        this.writeCount += 1;
        let record = structuredClone(args.data);
        if (name === 'rangeTemplateVersion') {
          for (const col of [
            'topologySpec',
            'topologyGraph',
            'scenarioTemplateSpec',
            'compiledProvisionSpec',
            'compiledSpec',
            'variableSchema',
            'outputSchema',
            'defaultNetworkPolicy',
          ]) {
            if (col in record) {
              record[col] = record[col] === undefined ? null : canonicalizePgJsonb(record[col]);
            }
          }
        }
        this.tables[name].push(record);
        return structuredClone(record);
      },
      update: async (args: { where: Record<string, any>; data: Record<string, any> }) => {
        this.writeCount += 1;
        const idx = this.tables[name].findIndex((row) => matchesWhere(row, args.where));
        if (idx < 0) throw new Error(`Record not found in ${name}`);
        this.tables[name][idx] = { ...this.tables[name][idx], ...structuredClone(args.data) };
        return structuredClone(this.tables[name][idx]);
      },
    };
  }

  asClient(): MigrationPrismaClient {
    const client: any = {
      $transaction: async <T>(fn: (tx: MigrationPrismaClient) => Promise<T>): Promise<T> => {
        this.transactionCount += 1;
        const snapshot = structuredClone(this.tables);
        const prevWrites = this.writeCount;
        try {
          return await fn(client);
        } catch (error) {
          for (const key of Object.keys(snapshot) as TableName[]) {
            this.tables[key] = snapshot[key];
          }
          this.writeCount = prevWrites;
          throw error;
        }
      },
    };
    for (const key of Object.keys(this.tables) as TableName[]) {
      client[key] = this.delegate(key);
    }
    return client as MigrationPrismaClient;
  }
}

function seedRichAliyunAndOpenStackFixture(db: InMemoryMigrationPrisma) {
  const now = new Date('2026-12-01T00:00:00.000Z');
  const srcWs = 'ws-aliyun-src';
  const dstWs = 'ws-openstack-dst';
  const srcSeg = workspaceKeySegment(srcWs);

  db.tables.cloudWorkspace.push(
    {
      id: srcWs,
      provider: 'alibaba_cloud',
      accountUid: '1234567890123456',
      displayName: 'Aliyun Legacy Prod',
      isReadOnly: false,
      activeCloudAccountContextId: 'ctx-aliyun-1',
      archivedAt: null,
    },
    {
      id: dstWs,
      provider: 'openstack',
      accountUid: 'os-proj-001',
      displayName: 'OpenStack Private Cloud',
      isReadOnly: false,
      activeCloudAccountContextId: 'ctx-os-1',
      archivedAt: null,
    },
    {
      id: 'ws-openstack-ro',
      provider: 'openstack',
      accountUid: 'os-proj-ro',
      displayName: 'OpenStack ReadOnly',
      isReadOnly: true,
      activeCloudAccountContextId: null,
      archivedAt: null,
    },
    {
      id: 'ws-tencent-dst',
      provider: 'tencent_cloud',
      accountUid: 'tc-001',
      displayName: 'Tencent Workspace',
      isReadOnly: false,
      activeCloudAccountContextId: null,
      archivedAt: null,
    },
  );

  db.tables.cloudAccountContext.push({
    id: 'ctx-os-1',
    cloudWorkspaceId: dstWs,
    displayName: 'OpenStack RegionOne',
    provider: 'openstack',
    accountUid: 'os-proj-001',
    regionId: 'RegionOne',
    zoneId: 'az-openstack-1',
    isActive: true,
    status: 'ready',
  });

  // Platform users: source-bound admin (triggers P0-2), platform manager, teacher, and class_managed learner (triggers P0-1)
  db.tables.platformUser.push(
    {
      id: 'user-admin',
      cloudWorkspaceId: srcWs,
      lifecycleType: 'staff',
      isPlatformManager: false,
      username: 'src-admin',
      displayName: 'Source Admin',
      studentNo: null,
    },
    {
      id: 'user-platform-mgr',
      cloudWorkspaceId: null,
      lifecycleType: 'staff',
      isPlatformManager: true,
      username: 'platform-mgr',
      displayName: 'Platform Manager',
      studentNo: null,
    },
    {
      id: 'user-teacher',
      cloudWorkspaceId: null,
      lifecycleType: 'staff',
      isPlatformManager: true,
      username: 'teacher01',
      displayName: 'Teacher One',
      studentNo: null,
    },
    {
      id: 'user-student-1',
      cloudWorkspaceId: srcWs,
      lifecycleType: 'class_managed',
      isPlatformManager: false,
      username: 'stu01',
      displayName: 'Student One',
      studentNo: '20260001',
    },
  );

  // Source images & tags
  db.tables.cloudImageSnapshot.push(
    {
      id: 'src-snap-web',
      cloudWorkspaceId: srcWs,
      provider: 'alibaba_cloud',
      accountUid: '1234567890123456',
      accountScopeKey: '1234567890123456',
      regionId: 'cn-beijing',
      scope: 'self',
      imageId: 'm-2zeweb001',
      sourceImageName: 'Ubuntu 22.04 Web',
      osType: 'linux',
      platform: 'Ubuntu',
      architecture: 'x86_64',
      minimumSystemDiskSize: 40,
      status: 'Available',
      isAvailable: true,
      lastSyncedAt: now,
    },
    {
      id: 'src-snap-db',
      cloudWorkspaceId: srcWs,
      provider: 'alibaba_cloud',
      accountUid: '1234567890123456',
      accountScopeKey: '1234567890123456',
      regionId: 'cn-beijing',
      scope: 'self',
      imageId: 'm-2zedb002',
      sourceImageName: 'CentOS 7 DB Legacy',
      osType: 'linux',
      platform: 'CentOS',
      architecture: 'x86_64',
      minimumSystemDiskSize: 50,
      status: 'Available',
      isAvailable: true,
      lastSyncedAt: now,
    },
  );

  db.tables.platformImageAsset.push(
    {
      id: 'src-asset-web',
      cloudWorkspaceId: srcWs,
      provider: 'alibaba_cloud',
      accountUid: '1234567890123456',
      accountScopeKey: '1234567890123456',
      regionId: 'cn-beijing',
      sourceScope: 'self',
      sourceSnapshotId: 'src-snap-web',
      imageId: 'm-2zeweb001',
      displayName: 'Ubuntu 22.04 Web Target',
      defaultHostName: 'web-01',
      defaultPassword: null,
      description: 'Web target VM',
      ownerUserId: 'user-admin',
      creatorUserId: 'user-admin',
      visibility: 'platform',
      enabled: true,
    },
    {
      id: 'src-asset-db',
      cloudWorkspaceId: srcWs,
      provider: 'alibaba_cloud',
      accountUid: '1234567890123456',
      accountScopeKey: '1234567890123456',
      regionId: 'cn-beijing',
      sourceScope: 'self',
      sourceSnapshotId: 'src-snap-db',
      imageId: 'm-2zedb002',
      displayName: 'CentOS 7 DB Target',
      defaultHostName: 'db-01',
      defaultPassword: null,
      description: 'DB target VM',
      ownerUserId: 'user-admin',
      creatorUserId: 'user-admin',
      visibility: 'platform',
      enabled: true,
    },
  );

  db.tables.platformImageTag.push({
    id: 'src-tag-linux',
    cloudWorkspaceId: srcWs,
    name: 'Linux',
    normalizedName: 'linux',
    createdByUserId: 'user-admin',
  });
  db.tables.platformImageAssetTag.push({
    cloudWorkspaceId: srcWs,
    platformImageAssetId: 'src-asset-web',
    tagId: 'src-tag-linux',
  });

  db.tables.platformContainerImage.push({
    id: 'src-acr-1',
    cloudWorkspaceId: srcWs,
    sourceId: 101,
    displayName: 'DVWA Web Container',
    creator: 'admin',
    imageReference: 'registry.cn-beijing.aliyuncs.com/cyber-range/dvwa:1.0',
    referenceStatus: 'ready',
  });

  // Template + Version with VM (ecs.* fixed + prefer-family) AND container node
  const topologyGraph = {
    schemaVersion: '2.0.0',
    nodes: [
      { id: 'sw-1', kind: 'switch', label: 'DMZ', zoneKey: 'dmz', cidr: '10.0.0.0/24', purpose: 'dmz' },
      {
        id: 'web-1',
        kind: 'ecs',
        label: 'Web Server',
        zoneKey: 'dmz',
        role: 'target',
        privateIp: '10.0.0.10',
        exposePublic: true,
        image: 'm-2zeweb001',
        platformImageAssetId: 'src-asset-web',
        imageId: 'm-2zeweb001',
        imageName: 'Ubuntu 22.04 Web Target',
        cpu: 2,
        memory: 4,
        systemDiskSize: 40,
        instanceType: 'ecs.g7.large',
        imageStrategy: { mode: 'fixed', imageId: 'm-2zeweb001' },
        instanceTypeStrategy: { mode: 'fixed', instanceType: 'ecs.g7.large' },
      },
      {
        id: 'db-1',
        kind: 'ecs',
        label: 'DB Server',
        zoneKey: 'dmz',
        role: 'database',
        privateIp: '10.0.0.20',
        exposePublic: false,
        image: 'm-2zedb002',
        platformImageAssetId: 'src-asset-db',
        imageId: 'm-2zedb002',
        imageName: 'CentOS 7 DB Target',
        cpu: 4,
        memory: 8,
        systemDiskSize: 60,
        instanceType: 'ecs.c6.xlarge',
        imageStrategy: { mode: 'fixed', imageId: 'm-2zedb002' },
        instanceTypeStrategy: {
          mode: 'prefer-family',
          preferredInstanceTypes: ['ecs.c6.xlarge'],
        },
      },
      {
        id: 'ct-dvwa',
        kind: 'container',
        label: 'DVWA Container',
        zoneKey: 'dmz',
        fixedIp: '10.0.0.30',
        image: 'registry.cn-beijing.aliyuncs.com/cyber-range/dvwa:1.0',
      },
    ],
    edges: [],
  };

  const topologySpec = {
    vpcCidr: '10.0.0.0/16',
    networkZones: [{ key: 'dmz', name: 'DMZ', cidr: '10.0.0.0/24', purpose: 'dmz', isPublicEntry: true }],
    hosts: [
      { key: 'web-1', name: 'Web Server', zoneKey: 'dmz', role: 'target', privateIp: '10.0.0.10', exposePublic: true },
      { key: 'db-1', name: 'DB Server', zoneKey: 'dmz', role: 'database', privateIp: '10.0.0.20', exposePublic: false },
    ],
    containers: [
      { key: 'ct-dvwa', name: 'DVWA Container', image: 'registry.cn-beijing.aliyuncs.com/cyber-range/dvwa:1.0', zoneKey: 'dmz', fixedIp: '10.0.0.30' },
    ],
    publicEntry: { hostKey: 'web-1' },
  };

  const scenarioTemplateSpec = {
    schemaVersion: '1.0.0',
    metadata: {
      name: 'Enterprise Web Range',
      slug: 'enterprise-web-range',
      version: '1.0.0',
      cloudProvider: 'alibaba_cloud',
      iacType: 'opentofu',
    },
    topology: {
      vpcCidr: '10.0.0.0/16',
      entryHostKey: 'web-1',
      defaultRegion: 'cn-beijing',
      defaultZoneId: 'cn-beijing-a',
    },
    hosts: [
      { key: 'web-1', name: 'Web Server', platformImageAssetId: 'src-asset-web', imageId: 'm-2zeweb001', imagePolicyRef: 'img-web', instanceTypePolicyRef: 'inst-web' },
      { key: 'db-1', name: 'DB Server', platformImageAssetId: 'src-asset-db', imageId: 'm-2zedb002', imagePolicyRef: 'img-db', instanceTypePolicyRef: 'inst-db' },
    ],
    containers: [
      { key: 'ct-dvwa', name: 'DVWA Container', image: 'registry.cn-beijing.aliyuncs.com/cyber-range/dvwa:1.0', zoneKey: 'dmz', fixedIp: '10.0.0.30' },
    ],
    runtimePreferences: {
      imagePolicies: [
        { key: 'img-web', mode: 'fixed', platformImageAssetId: 'src-asset-web', imageId: 'm-2zeweb001' },
        { key: 'img-db', mode: 'fixed', platformImageAssetId: 'src-asset-db', imageId: 'm-2zedb002' },
      ],
      instanceTypePolicies: [
        { key: 'inst-web', mode: 'fixed', instanceType: 'ecs.g7.large' },
        { key: 'inst-db', mode: 'prefer-list', preferredInstanceTypes: ['ecs.c6.xlarge'] },
      ],
    },
  };

  const compiledProvisionSpec = {
    schemaVersion: '1.0.0',
    identity: {
      templateSlug: 'enterprise-web-range',
      templateVersion: '1.0.0',
      cloudProvider: 'alibaba_cloud',
      iacType: 'opentofu',
    },
    hosts: [
      { key: 'web-1', name: 'Web Server', platformImageAssetId: 'src-asset-web', imageId: 'm-2zeweb001', imagePolicyKey: 'img-web', instanceTypePolicyKey: 'inst-web' },
      { key: 'db-1', name: 'DB Server', platformImageAssetId: 'src-asset-db', imageId: 'm-2zedb002', imagePolicyKey: 'img-db', instanceTypePolicyKey: 'inst-db' },
    ],
    containers: [
      { key: 'ct-dvwa', name: 'DVWA Container', image: 'registry.cn-beijing.aliyuncs.com/cyber-range/dvwa:1.0', zoneKey: 'dmz', fixedIp: '10.0.0.30' },
    ],
    runtimeSelections: {
      imagePolicies: {
        'img-web': { key: 'img-web', mode: 'fixed', platformImageAssetId: 'src-asset-web', imageId: 'm-2zeweb001' },
        'img-db': { key: 'img-db', mode: 'fixed', platformImageAssetId: 'src-asset-db', imageId: 'm-2zedb002' },
      },
      instanceTypePolicies: {
        'inst-web': { key: 'inst-web', mode: 'fixed', instanceType: 'ecs.g7.large' },
        'inst-db': { key: 'inst-db', mode: 'prefer-list', preferredInstanceTypes: ['ecs.c6.xlarge'] },
      },
    },
  };

  const compiledSpec = {
    schemaVersion: '1.0.0',
    resources: [
      {
        id: 'web-1',
        type: 'host',
        provider: 'alibaba_cloud',
        config: {
          label: 'Web Server',
          platformImageAssetId: 'src-asset-web',
          imageId: 'm-2zeweb001',
          imageName: 'Ubuntu 22.04 Web Target',
          cpu: 2,
          memory: 4,
          instanceType: 'ecs.g7.large',
          imageStrategy: { mode: 'fixed', imageId: 'm-2zeweb001' },
          instanceTypeStrategy: { mode: 'fixed', instanceType: 'ecs.g7.large' },
        },
      },
      {
        id: 'db-1',
        type: 'host',
        provider: 'alibaba_cloud',
        config: {
          label: 'DB Server',
          platformImageAssetId: 'src-asset-db',
          imageId: 'm-2zedb002',
          imageName: 'CentOS 7 DB Target',
          cpu: 4,
          memory: 8,
          instanceType: 'ecs.c6.xlarge',
          imageStrategy: { mode: 'fixed', imageId: 'm-2zedb002' },
          instanceTypeStrategy: { mode: 'prefer-family', preferredInstanceTypes: ['ecs.c6.xlarge'] },
        },
      },
      {
        id: 'ct-dvwa',
        type: 'container',
        provider: 'alibaba_cloud',
        config: {
          label: 'DVWA Container',
          image: 'registry.cn-beijing.aliyuncs.com/cyber-range/dvwa:1.0',
        },
      },
    ],
  };

  db.tables.rangeTemplate.push({
    id: 'src-tpl-1',
    cloudWorkspaceId: srcWs,
    name: 'Enterprise Web Range',
    createdBy: 'admin',
    ownerUserId: 'user-admin',
    creatorUserId: 'user-admin',
    description: 'Two-tier web + db + dvwa container lab',
    slug: 'enterprise-web-range',
    version: '1.0.0',
    cloudProvider: 'alibaba_cloud',
    iacType: 'opentofu',
    modulePathOrRef: 'infra/opentofu/modules/alicloud-enterprise-range',
    topologySpec,
    topologyGraph,
    scenarioTemplateSpec,
    compiledProvisionSpec,
    compiledSpec,
    variableSchema: { type: 'object' },
    outputSchema: { type: 'object' },
    defaultNetworkPolicy: null,
    visibility: 'platform',
    revision: 2,
    currentDraftVersionId: null,
    currentPublishedVersionId: 'src-tplv-1',
  });

  db.tables.rangeTemplateVersion.push({
    id: 'src-tplv-1',
    cloudWorkspaceId: srcWs,
    templateId: 'src-tpl-1',
    version: '1.0.0',
    status: 'published',
    modulePathOrRef: 'infra/opentofu/modules/alicloud-enterprise-range',
    topologySpec,
    topologyGraph,
    scenarioTemplateSpec,
    compiledProvisionSpec,
    compiledSpec,
    variableSchema: { type: 'object' },
    outputSchema: { type: 'object' },
    defaultNetworkPolicy: null,
    publishedAt: now,
  });

  // Attachment & teacher WP
  const attContent = Buffer.from('flag{migration_test_attachment}\n', 'utf8');
  const attSha = sha256Hex(attContent);
  const attObjectKey = `training/production/question-attachments/${srcSeg}/${sha256Hex('att-owner-file')}`;
  const wpContent = Buffer.from('Teacher writeup steps\n', 'utf8');
  const wpSha = sha256Hex(wpContent);
  const wpObjectKey = `training/production/teacher-wp/${srcSeg}/${sha256Hex('wp-owner-file')}`;

  db.tables.teachingQuestionAttachment.push({
    id: 'src-att-1',
    cloudWorkspaceId: srcWs,
    uploadedByUserId: 'user-teacher',
    name: 'hint.txt',
    size: attContent.length,
    objectKey: attObjectKey,
    sha256: attSha,
    verifiedAt: now,
    linkedAt: now,
  });

  db.tables.teachingQuestionWp.push({
    id: 'src-wp-1',
    cloudWorkspaceId: srcWs,
    uploadedByUserId: 'user-teacher',
    name: 'solution.txt',
    size: wpContent.length,
    objectKey: wpObjectKey,
    sha256: wpSha,
  });

  // Questions: 1 practical single-image question + 1 practical template question
  const srcWebImageSource = {
    assetId: 'src-asset-web',
    name: 'Ubuntu 22.04 Web Target',
    sourceSnapshotId: 'src-snap-web',
    cloudWorkspaceId: srcWs,
    provider: 'alibaba_cloud',
    cloudAccountUid: '1234567890123456',
    cloudAccountContextId: 'ctx-aliyun-1',
    regionId: 'cn-beijing',
    zoneId: 'cn-beijing-a',
    imageId: 'm-2zeweb001',
    sourceScope: 'self',
  };
  const srcDbImageSource = {
    assetId: 'src-asset-db',
    name: 'CentOS 7 DB Target',
    sourceSnapshotId: 'src-snap-db',
    cloudWorkspaceId: srcWs,
    provider: 'alibaba_cloud',
    cloudAccountUid: '1234567890123456',
    cloudAccountContextId: 'ctx-aliyun-1',
    regionId: 'cn-beijing',
    zoneId: 'cn-beijing-a',
    imageId: 'm-2zedb002',
    sourceScope: 'self',
  };
  const srcTemplateSource = {
    cloudWorkspaceId: srcWs,
    provider: 'alibaba_cloud',
    cloudAccountUid: '1234567890123456',
    cloudAccountContextId: 'ctx-aliyun-1',
    regionId: 'cn-beijing',
    zoneId: 'cn-beijing-a',
    templateId: 'src-tpl-1',
    versionId: 'src-tplv-1',
    version: '1.0.0',
    publishedAt: now.toISOString(),
    name: 'Enterprise Web Range',
    versionFingerprint: '0'.repeat(64),
    nodes: [
      { key: 'web-1', name: 'Web Server', imageSource: srcWebImageSource },
      { key: 'db-1', name: 'DB Server', imageSource: srcDbImageSource },
    ],
  };

  db.tables.theoryQuestion.push(
    {
      id: 'src-q-img',
      cloudWorkspaceId: srcWs,
      createdByUserId: 'user-teacher',
      visibility: 'public',
      currentVersionId: 'src-qv-img-1',
      deletedAt: null,
    },
    {
      id: 'src-q-tpl',
      cloudWorkspaceId: srcWs,
      createdByUserId: 'user-teacher',
      visibility: 'public',
      currentVersionId: 'src-qv-tpl-1',
      deletedAt: null,
    },
  );

  db.tables.theoryQuestionVersion.push(
    {
      id: 'src-qv-img-1',
      questionId: 'src-q-img',
      version: 1,
      title: 'Web Single VM Practical',
      description: 'Find the flag on web VM',
      prompt: 'Inspect /etc/flag',
      type: 'practical',
      visibility: 'public',
      knowledgeType: 'web',
      tags: ['web', 'linux'],
      options: [],
      correctOptionIds: [],
      explanation: 'Check nginx root',
      learnerExplanation: '',
      defaultPoints: '50',
      subquestions: [{ id: 'sq-1', prompt: 'Flag 1', points: 50, answers: ['flag{ok}'] }],
      attachments: [{ id: 'src-att-1', name: 'hint.txt', size: attContent.length }],
      templateSource: null,
      visibleNodes: [],
      imageSource: srcWebImageSource,
      ports: [80, 22],
      teacherWp: 'See attached writeup',
      teacherWpObjectId: 'src-wp-1',
    },
    {
      id: 'src-qv-tpl-1',
      questionId: 'src-q-tpl',
      version: 1,
      title: 'Multi-Host Range Practical',
      description: 'Pivot from web to db',
      prompt: 'Compromise db-1',
      type: 'practical',
      visibility: 'public',
      knowledgeType: 'pentest',
      tags: ['range'],
      options: [],
      correctOptionIds: [],
      explanation: 'Pivot via SSH',
      learnerExplanation: '',
      defaultPoints: '50',
      subquestions: [{ id: 'sq-2', prompt: 'DB Flag', points: 50, answers: ['flag{db}'] }],
      attachments: [],
      templateSource: srcTemplateSource,
      visibleNodes: [{ key: 'web-1', ports: [80] }],
      imageSource: null,
      ports: [],
      teacherWp: '',
      teacherWpObjectId: null,
    },
  );

  // Paper + PaperVersion + PaperItems
  db.tables.theoryPaper.push({
    id: 'src-paper-1',
    cloudWorkspaceId: srcWs,
    createdByUserId: 'user-teacher',
    visibility: 'public',
    currentVersionId: 'src-pv-1',
    deletedAt: null,
  });
  db.tables.theoryPaperVersion.push({
    id: 'src-pv-1',
    paperId: 'src-paper-1',
    version: 1,
    title: 'Midterm Practical Exam',
    description: 'Practical assessment paper',
    visibility: 'public',
    questionCount: 2,
    totalPoints: '100',
    practicalQuestionCount: 2,
    practicalPoints: '100',
  });
  db.tables.theoryPaperItem.push(
    {
      id: 'src-pi-1',
      paperVersionId: 'src-pv-1',
      questionVersionId: 'src-qv-img-1',
      position: 1,
      points: '50',
      subquestionPoints: { 'sq-1': 50 },
    },
    {
      id: 'src-pi-2',
      paperVersionId: 'src-pv-1',
      questionVersionId: 'src-qv-tpl-1',
      position: 2,
      points: '50',
      subquestionPoints: { 'sq-2': 50 },
    },
  );

  // Classes + Teachers + Enrollments + Tasks
  db.tables.teachingClass.push(
    {
      id: 'src-class-1',
      code: 'CLS-ALIYUN-01',
      name: 'Cyber Defense Class A',
      cloudWorkspaceId: srcWs,
      createdByUserId: 'user-teacher',
      expiresAt: new Date('2027-06-01T00:00:00.000Z'),
      lifecycleVersion: 1,
      takeoverRequired: false,
      deletedAt: null,
    },
    {
      id: 'src-class-deleted',
      code: 'CLS-DELETED',
      name: 'Archived Class',
      cloudWorkspaceId: srcWs,
      createdByUserId: 'user-teacher',
      expiresAt: null,
      lifecycleVersion: 1,
      takeoverRequired: false,
      deletedAt: now,
    },
  );
  db.tables.classTeacher.push({ classId: 'src-class-1', userId: 'user-teacher' });
  db.tables.classEnrollment.push(
    {
      id: 'src-enr-1',
      classId: 'src-class-1',
      userId: 'user-student-1',
      username: 'stu01',
      normalizedUsername: 'stu01',
      aliasVersion: 1,
      legacyReviewRequired: false,
      removedAt: null,
    },
    {
      id: 'src-enr-removed',
      classId: 'src-class-1',
      userId: 'user-student-removed',
      username: 'stu99',
      normalizedUsername: 'stu99',
      aliasVersion: 1,
      legacyReviewRequired: false,
      removedAt: now,
    },
  );

  const frozenTaskQuestions = [
    {
      id: 'src-pi-1',
      type: 'practical',
      title: 'Web Single VM Practical',
      stem: 'Inspect /etc/flag',
      points: 50,
      options: [],
      correctOptionIds: [],
      subquestions: [{ id: 'sq-1', prompt: 'Flag 1', points: 50, answers: ['flag{ok}'] }],
      attachments: [{ id: 'src-att-1', name: 'hint.txt', size: attContent.length }],
      imageSource: srcWebImageSource,
      ports: [80, 22],
    },
    {
      id: 'src-pi-2',
      type: 'practical',
      title: 'Multi-Host Range Practical',
      stem: 'Compromise db-1',
      points: 50,
      options: [],
      correctOptionIds: [],
      subquestions: [{ id: 'sq-2', prompt: 'DB Flag', points: 50, answers: ['flag{db}'] }],
      attachments: [],
      templateSource: srcTemplateSource,
      visibleNodes: [{ key: 'web-1', ports: [80] }],
    },
  ];

  db.tables.theoryAssessmentTask.push({
    id: 'src-task-1',
    classId: 'src-class-1',
    kind: 'assessment',
    createdByUserId: 'user-teacher',
    paperVersionId: 'src-pv-1',
    operationId: 'op-src-1',
    requestHash: 'hash-src-1',
    title: 'Midterm Practical Task',
    description: 'Complete both labs',
    className: 'Cyber Defense Class A',
    paperTitle: 'Midterm Practical Exam',
    questions: frozenTaskQuestions,
    totalPoints: '100',
    opensAt: now,
    closesAt: new Date('2027-01-01T00:00:00.000Z'),
    durationMinutes: 120,
    maxAttempts: 2,
    environmentLimit: 3,
    aggregation: 'highest',
    practiceFeedbackTiming: 'after_close',
    showPracticeExplanations: false,
    scoringVersion: 'exact_set_and_text_v1',
    revision: 1,
    publishedAt: now,
    resultsPublishedAt: null,
  });

  db.tables.theoryAssessmentPaperSnapshot.push({
    taskId: 'src-task-1',
    revision: 1,
    paperVersionId: 'src-pv-1',
    questions: frozenTaskQuestions,
    totalPoints: '100',
    scoringVersion: 'exact_set_and_text_v1',
  });

  db.tables.theoryAssessmentParticipant.push({
    taskId: 'src-task-1',
    userId: 'user-student-1',
    username: 'stu01',
    revokedAt: null,
  });

  return {
    srcWs,
    dstWs,
    attContent,
    attObjectKey,
    wpContent,
    wpObjectKey,
  };
}

function buildCompleteImageMapping(): ImageMappingFile {
  return {
    schemaVersion: '1.0.0',
    vmImages: {
      'm-2zeweb001': {
        imageId: '11111111-2222-3333-4444-555555555551',
        name: 'OS Ubuntu 22.04 Web',
        osType: 'linux',
        platform: 'Ubuntu',
        architecture: 'x86_64',
      },
      'm-2zedb002': {
        imageId: '11111111-2222-3333-4444-555555555552',
        name: 'OS CentOS 7 DB Legacy',
        osType: 'linux',
        platform: 'CentOS',
        architecture: 'x86_64',
      },
    },
    containerImages: {
      'registry.cn-beijing.aliyuncs.com/cyber-range/dvwa:1.0':
        'registry.internal:5000/cyber-range/dvwa:1.0',
    },
  };
}

describe('OpenStack Cross-Workspace Migration Engine', () => {
  it('scans all referenced VM images, container images, and ecs.* instance types for --generate-mapping-template', async () => {
    const db = new InMemoryMigrationPrisma();
    const { srcWs } = seedRichAliyunAndOpenStackFixture(db);
    const service = new WorkspaceMigrationService(db.asClient());

    const result = await service.generateMappingTemplate(srcWs, {
      now: () => new Date('2026-12-14T08:00:00.000Z'),
    });

    expect(result.sourceWorkspace.id).toBe(srcWs);
    expect(Object.keys(result.mappingTemplate.vmImages).sort()).toEqual(['m-2zedb002', 'm-2zeweb001']);
    expect(result.mappingTemplate.vmImages['m-2zeweb001']?.imageId).toBe(
      '<REPLACE_WITH_OPENSTACK_GLANCE_UUID>',
    );
    expect(result.mappingTemplate.containerImages).toEqual({
      'registry.cn-beijing.aliyuncs.com/cyber-range/dvwa:1.0': '<REPLACE_WITH_PRIVATE_REGISTRY_REF>',
    });
    expect(Object.keys(result.mappingTemplate.flavorMapping ?? {}).sort()).toEqual([
      'ecs.c6.xlarge',
      'ecs.g7.large',
    ]);

    const webRef = result.references.vmImages.find((item) => item.imageId === 'm-2zeweb001');
    expect(webRef?.referencedBy.some((r) => r.includes('RangeTemplate:enterprise-web-range'))).toBe(true);
    expect(webRef?.referencedBy.some((r) => r.includes('TheoryQuestionVersion:src-qv-img-1'))).toBe(true);
    expect(webRef?.referencedBy.some((r) => r.includes('TheoryAssessmentTask:src-task-1'))).toBe(true);
    expect(db.writeCount).toBe(0);
  });

  it('performs zero DB writes during --dry-run and flags missing image mappings in strict mode', async () => {
    const db = new InMemoryMigrationPrisma();
    const { srcWs, dstWs } = seedRichAliyunAndOpenStackFixture(db);
    const service = new WorkspaceMigrationService(db.asClient());

    const incompleteMapping: ImageMappingFile = {
      vmImages: {
        'm-2zeweb001': { imageId: '11111111-2222-3333-4444-555555555551', name: 'OS Web' },
      },
      containerImages: {},
    };

    const dryRunReport = await service.migrateWorkspace({
      sourceWorkspaceId: srcWs,
      targetWorkspaceId: dstWs,
      imageMapping: incompleteMapping,
      dryRun: true,
      strict: true,
    });

    expect(db.writeCount).toBe(0);
    expect(db.transactionCount).toBe(0);
    expect(dryRunReport.mode).toBe('dry-run');
    expect(dryRunReport.readyToExecute).toBe(false);
    expect(dryRunReport.unmapped.vmImages.map((x) => x.imageId)).toEqual(['m-2zedb002']);
    expect(dryRunReport.unmapped.containerImages.map((x) => x.imageRef)).toEqual([
      'registry.cn-beijing.aliyuncs.com/cyber-range/dvwa:1.0',
    ]);
    expect(dryRunReport.errors.length).toBeGreaterThan(0);

    // Execute mode with strict=true MUST throw and leave DB completely untouched
    await expect(
      service.migrateWorkspace({
        sourceWorkspaceId: srcWs,
        targetWorkspaceId: dstWs,
        imageMapping: incompleteMapping,
        dryRun: false,
        strict: true,
      }),
    ).rejects.toMatchObject({
      code: 'MISSING_IMAGE_MAPPINGS',
    });
    expect(db.writeCount).toBe(0);
  });

  it('migrates templates, versions, questions, attachments, papers, classes, and tasks with deep remapping & OpenStack normalization', async () => {
    const db = new InMemoryMigrationPrisma();
    const { srcWs, dstWs, attContent, attObjectKey, wpContent, wpObjectKey } =
      seedRichAliyunAndOpenStackFixture(db);
    const service = new WorkspaceMigrationService(db.asClient());
    const mapping = buildCompleteImageMapping();
    // Test optional explicit flavor mapping for ecs.g7.large while ecs.c6.xlarge clears to auto!
    mapping.flavorMapping = { 'ecs.g7.large': 'm1.medium' };

    const attachmentRoot = await mkdtemp(join(tmpdir(), 'cr-mig-att-'));
    try {
      const srcAttFile = join(attachmentRoot, attObjectKey);
      const srcWpFile = join(attachmentRoot, wpObjectKey);
      await mkdir(dirname(srcAttFile), { recursive: true });
      await mkdir(dirname(srcWpFile), { recursive: true });
      await writeFile(srcAttFile, attContent);
      await writeFile(srcWpFile, wpContent);

      const sourceSnapshotBefore = structuredClone({
        templates: db.tables.rangeTemplate.filter((t) => t.cloudWorkspaceId === srcWs),
        questions: db.tables.theoryQuestion.filter((q) => q.cloudWorkspaceId === srcWs),
        classes: db.tables.teachingClass.filter((c) => c.cloudWorkspaceId === srcWs),
      });

      const report = await service.migrateWorkspace({
        sourceWorkspaceId: srcWs,
        targetWorkspaceId: dstWs,
        imageMapping: mapping,
        dryRun: false,
        strict: true,
        localAttachmentRoot: attachmentRoot,
        copyLocalAttachments: true,
      });

      expect(report.mode).toBe('execute');
      expect(report.readyToExecute).toBe(true);
      expect(report.errors).toEqual([]);
      expect(report.unmapped.vmImages).toEqual([]);
      expect(report.unmapped.containerImages).toEqual([]);

      // 1. Source workspace remained strictly untouched
      expect({
        templates: db.tables.rangeTemplate.filter((t) => t.cloudWorkspaceId === srcWs),
        questions: db.tables.theoryQuestion.filter((q) => q.cloudWorkspaceId === srcWs),
        classes: db.tables.teachingClass.filter((c) => c.cloudWorkspaceId === srcWs),
      }).toEqual(sourceSnapshotBefore);

      // 2. Migrated template & version checks
      const targetTemplates = db.tables.rangeTemplate.filter((t) => t.cloudWorkspaceId === dstWs);
      expect(targetTemplates).toHaveLength(1);
      const targetTpl = targetTemplates[0]!;
      expect(targetTpl.cloudProvider).toBe('openstack');
      expect(targetTpl.modulePathOrRef).toBe(OPENSTACK_TEMPLATE_MODULE_PATH);
      expect(targetTpl.currentPublishedVersionId).toBe(report.idMaps.templateVersions['src-tplv-1']);
      // P0-2: source-bound user-admin reset to null on ownerUserId while preserving creatorUserId
      expect(targetTpl.ownerUserId).toBeNull();
      expect(targetTpl.creatorUserId).toBe('user-admin');

      // P0-5: OpenStack image snapshot uses status='Available' and scope='custom' (never 'self')
      const targetSnapshots = db.tables.cloudImageSnapshot.filter((s) => s.cloudWorkspaceId === dstWs);
      expect(targetSnapshots.every((s) => s.scope === 'custom' && s.status === 'Available')).toBe(true);
      const targetAssets = db.tables.platformImageAsset.filter((a) => a.cloudWorkspaceId === dstWs);
      expect(targetAssets.every((a) => a.sourceScope === 'custom' && a.ownerUserId === null)).toBe(true);
      const targetTags = db.tables.platformImageTag.filter((t) => t.cloudWorkspaceId === dstWs);
      expect(targetTags.every((t) => t.createdByUserId === null)).toBe(true);

      const webNode = targetTpl.topologyGraph.nodes.find((n: any) => n.id === 'web-1');
      const dbNode = targetTpl.topologyGraph.nodes.find((n: any) => n.id === 'db-1');
      const ctNode = targetTpl.topologyGraph.nodes.find((n: any) => n.id === 'ct-dvwa');

      // Deep VM image remapping (no Aliyun m-2ze* left anywhere!)
      const serializedTpl = JSON.stringify(targetTpl);
      expect(serializedTpl).not.toContain('m-2zeweb001');
      expect(serializedTpl).not.toContain('m-2zedb002');
      expect(serializedTpl).not.toContain('registry.cn-beijing.aliyuncs.com');
      expect(serializedTpl).not.toContain('ecs.g7.large');
      expect(serializedTpl).not.toContain('ecs.c6.xlarge');
      expect(serializedTpl).not.toContain('alicloud-enterprise-range');

      expect(webNode.imageId).toBe('11111111-2222-3333-4444-555555555551');
      expect(webNode.platformImageAssetId).toBe(report.idMaps.imageAssets['src-asset-web']);
      expect(webNode.instanceType).toBe('m1.medium');
      expect(webNode.cpu).toBe(2);
      expect(webNode.memory).toBe(4);
      expect(webNode.systemDiskSize).toBe(40);

      // ecs.c6.xlarge cleared to auto while preserving vCPU/memory/systemDiskSize
      expect(dbNode.imageId).toBe('11111111-2222-3333-4444-555555555552');
      expect(dbNode.instanceType).toBeUndefined();
      expect(dbNode.instanceTypeStrategy).toEqual({ mode: 'auto' });
      expect(dbNode.cpu).toBe(4);
      expect(dbNode.memory).toBe(8);
      expect(dbNode.systemDiskSize).toBe(60);

      // Container node image remapped to built-in private OCI registry
      expect(ctNode.image).toBe('registry.internal:5000/cyber-range/dvwa:1.0');
      expect(targetTpl.scenarioTemplateSpec.metadata.cloudProvider).toBe('openstack');
      expect(targetTpl.scenarioTemplateSpec.topology.defaultRegion).toBe('RegionOne');
      expect(targetTpl.scenarioTemplateSpec.topology.defaultZoneId).toBe('az-openstack-1');
      expect(targetTpl.compiledProvisionSpec.identity.cloudProvider).toBe('openstack');
      expect(targetTpl.compiledSpec.resources.every((r: any) => r.provider === 'openstack')).toBe(true);

      // OpenStackContainerImage registered in target workspace
      const osContainers = db.tables.openStackContainerImage.filter((c) => c.cloudWorkspaceId === dstWs);
      expect(osContainers).toHaveLength(1);
      expect(osContainers[0]?.imageReference).toBe('registry.internal:5000/cyber-range/dvwa:1.0');
      expect(osContainers[0]?.repository).toBe('cyber-range/dvwa');
      expect(osContainers[0]?.tag).toBe('1.0');

      // 3. Attachments copied & objectKey rewritten to target workspace segment; verifiedAt updated after copy
      expect(report.attachmentSyncManifest).toHaveLength(2);
      expect(report.attachmentSyncManifest.every((m) => m.status === 'copied')).toBe(true);
      const copiedAttPath = join(attachmentRoot, report.idMaps.attachments['src-att-1']!.newObjectKey);
      const copiedAttBytes = await readFile(copiedAttPath);
      expect(copiedAttBytes.equals(attContent)).toBe(true);
      expect(report.idMaps.attachments['src-att-1']!.newObjectKey).toContain(workspaceKeySegment(dstWs));
      const migratedAttRow = db.tables.teachingQuestionAttachment.find(
        (a) => a.id === report.idMaps.attachments['src-att-1']!.targetId,
      );
      expect(migratedAttRow?.verifiedAt).not.toBeNull();
      expect(Number.isNaN(new Date(migratedAttRow?.verifiedAt).getTime())).toBe(false);

      // 4. Questions & TemplateSource fingerprint verification
      const targetTplVersion = db.tables.rangeTemplateVersion.find(
        (v) => v.id === report.idMaps.templateVersions['src-tplv-1'],
      );
      const expectedFingerprint = computeTemplateVersionFingerprint(targetTplVersion);

      const targetQImgVer = db.tables.theoryQuestionVersion.find(
        (v) => v.id === report.idMaps.questionVersions['src-qv-img-1'],
      );
      expect(targetQImgVer.imageSource.cloudWorkspaceId).toBe(dstWs);
      expect(targetQImgVer.imageSource.provider).toBe('openstack');
      expect(targetQImgVer.imageSource.imageId).toBe('11111111-2222-3333-4444-555555555551');
      expect(targetQImgVer.imageSource.assetId).toBe(report.idMaps.imageAssets['src-asset-web']);
      expect(targetQImgVer.imageSource.regionId).toBe('RegionOne');
      expect(targetQImgVer.imageSource.zoneId).toBe('az-openstack-1');
      expect(targetQImgVer.attachments[0].id).toBe(report.idMaps.attachments['src-att-1']!.targetId);
      expect(targetQImgVer.teacherWpObjectId).toBe(report.idMaps.teacherWps['src-wp-1']!.targetId);

      const targetQTplVer = db.tables.theoryQuestionVersion.find(
        (v) => v.id === report.idMaps.questionVersions['src-qv-tpl-1'],
      );
      expect(targetQTplVer.templateSource.cloudWorkspaceId).toBe(dstWs);
      expect(targetQTplVer.templateSource.provider).toBe('openstack');
      expect(targetQTplVer.templateSource.templateId).toBe(targetTpl.id);
      expect(targetQTplVer.templateSource.versionId).toBe(targetTplVersion.id);
      expect(targetQTplVer.templateSource.versionFingerprint).toBe(expectedFingerprint);
      expect(targetQTplVer.templateSource.nodes[0].imageSource.imageId).toBe(
        '11111111-2222-3333-4444-555555555551',
      );

      // 5. Paper, Class (skipping deleted class; P0-1: zero cross-workspace ClassEnrollment, emits learnerReenrollmentManifest)
      const targetPapers = db.tables.theoryPaper.filter((p) => p.cloudWorkspaceId === dstWs);
      expect(targetPapers).toHaveLength(1);
      expect(targetPapers[0]!.currentVersionId).toBe(report.idMaps.paperVersions['src-pv-1']);

      const targetClasses = db.tables.teachingClass.filter((c) => c.cloudWorkspaceId === dstWs);
      expect(targetClasses).toHaveLength(1);
      expect(targetClasses[0]!.name).toBe('Cyber Defense Class A');
      expect(targetClasses[0]!.code).not.toBe('CLS-ALIYUN-01');

      // P0-1: No cross-workspace active ClassEnrollment inserted; exported cleanly in learnerReenrollmentManifest
      const targetEnrollments = db.tables.classEnrollment.filter((e) => e.classId === targetClasses[0]!.id);
      expect(targetEnrollments).toHaveLength(0);
      expect(report.learnerReenrollmentManifest).toHaveLength(1);
      expect(report.learnerReenrollmentManifest[0]).toMatchObject({
        sourceClassId: 'src-class-1',
        sourceClassCode: 'CLS-ALIYUN-01',
        targetClassId: targetClasses[0]!.id,
        targetClassCode: targetClasses[0]!.code,
        sourceUserId: 'user-student-1',
        username: 'stu01',
        studentNo: '20260001',
        lifecycleType: 'class_managed',
      });

      // Only eligible staff/teachers receive target WorkspaceMembership (not source-bound class_managed learners)
      const targetMemberships = db.tables.workspaceMembership.filter((m) => m.cloudWorkspaceId === dstWs);
      expect(targetMemberships.map((m) => m.userId).sort()).toEqual(['user-teacher']);

      const targetTasks = db.tables.theoryAssessmentTask.filter((t) => t.classId === targetClasses[0]!.id);
      expect(targetTasks).toHaveLength(1);
      const migratedTask = targetTasks[0]!;
      expect(migratedTask.paperVersionId).toBe(report.idMaps.paperVersions['src-pv-1']);
      expect(migratedTask.questions[0].id).toBe(report.idMaps.paperItems['src-pi-1']);
      expect(migratedTask.questions[0].imageSource.imageId).toBe('11111111-2222-3333-4444-555555555551');
      expect(migratedTask.questions[0].attachments[0].id).toBe(
        report.idMaps.attachments['src-att-1']!.targetId,
      );
      expect(migratedTask.questions[1].templateSource.templateId).toBe(targetTpl.id);
      expect(migratedTask.questions[1].templateSource.versionFingerprint).toBe(expectedFingerprint);

      // 6. 100% Idempotency on repeated runs (even WITHOUT passing previousReport!)
      const tableCountsAfterFirstRun = Object.fromEntries(
        Object.entries(db.tables).map(([k, rows]) => [k, rows.length]),
      );
      const rerunReport = await service.migrateWorkspace({
        sourceWorkspaceId: srcWs,
        targetWorkspaceId: dstWs,
        imageMapping: mapping,
        dryRun: false,
        strict: true,
        onConflict: 'skip',
        localAttachmentRoot: attachmentRoot,
        copyLocalAttachments: true,
      });

      const tableCountsAfterSecondRun = Object.fromEntries(
        Object.entries(db.tables).map(([k, rows]) => [k, rows.length]),
      );
      expect(tableCountsAfterSecondRun).toEqual(tableCountsAfterFirstRun);
      expect(rerunReport.summary.templates.created).toBe(0);
      expect(rerunReport.summary.templates.skipped).toBe(1);
      expect(rerunReport.summary.questions.created).toBe(0);
      expect(rerunReport.summary.questions.skipped).toBe(2);
      expect(rerunReport.summary.papers.created).toBe(0);
      expect(rerunReport.summary.papers.skipped).toBe(1);
      expect(rerunReport.summary.classes.created).toBe(0);
      expect(rerunReport.summary.classes.skipped).toBe(1);
      expect(rerunReport.summary.tasks.created).toBe(0);
      expect(rerunReport.summary.tasks.skipped).toBe(1);
      expect(rerunReport.attachmentSyncManifest.every((m) => m.status === 'already_present')).toBe(true);

      // 7. Re-running with onConflict='error' fails loudly and rolls back transaction
      await expect(
        service.migrateWorkspace({
          sourceWorkspaceId: srcWs,
          targetWorkspaceId: dstWs,
          imageMapping: mapping,
          dryRun: false,
          strict: true,
          onConflict: 'error',
        }),
      ).rejects.toMatchObject({ code: 'MIGRATION_CONFLICT' });
      expect(
        Object.fromEntries(Object.entries(db.tables).map(([k, rows]) => [k, rows.length])),
      ).toEqual(tableCountsAfterFirstRun);
    } finally {
      await rm(attachmentRoot, { recursive: true, force: true });
    }
  });

  it('rejects invalid source/target workspaces (non-OpenStack, read-only, same workspace, missing)', async () => {
    const db = new InMemoryMigrationPrisma();
    const { srcWs, dstWs } = seedRichAliyunAndOpenStackFixture(db);
    const service = new WorkspaceMigrationService(db.asClient());
    const mapping = buildCompleteImageMapping();

    // Same workspace self-migration
    await expect(
      service.migrateWorkspace({
        sourceWorkspaceId: dstWs,
        targetWorkspaceId: dstWs,
        imageMapping: mapping,
      }),
    ).rejects.toThrow(WorkspaceMigrationValidationError);

    // Non-OpenStack target
    await expect(
      service.migrateWorkspace({
        sourceWorkspaceId: srcWs,
        targetWorkspaceId: 'ws-tencent-dst',
        imageMapping: mapping,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_WORKSPACE' });

    // Read-only OpenStack target
    await expect(
      service.migrateWorkspace({
        sourceWorkspaceId: srcWs,
        targetWorkspaceId: 'ws-openstack-ro',
        imageMapping: mapping,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_WORKSPACE' });

    // Missing source workspace
    await expect(
      service.migrateWorkspace({
        sourceWorkspaceId: 'ws-does-not-exist',
        targetWorkspaceId: dstWs,
        imageMapping: mapping,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_WORKSPACE' });
  });

  it('strips OSS binding segment when rewriting attachment objectKey for target OpenStack workspace', () => {
    const srcKey =
      'training/production/question-attachments/0123456789abcdef0123456789abcdef/12345.cn-beijing.my-oss-bucket/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const rewritten = rewriteAttachmentObjectKey(srcKey, 'ws-openstack-dst', 'question-attachments', 'a'.repeat(64));
    expect(rewritten).toBe(
      `training/production/question-attachments/${workspaceKeySegment('ws-openstack-dst')}/${'a'.repeat(64)}`,
    );
    expect(rewritten.split('/')).toHaveLength(5);
  });

  it('supports CLI parsing and end-to-end CLI execution for template generation & dry-run report', async () => {
    const parsed = parseMigrationCliArgs([
      '--source-workspace',
      'ws-src',
      '--target-workspace',
      'ws-dst',
      '--image-mapping',
      './map.json',
      '--dry-run',
      '--on-conflict',
      'error',
    ]);
    expect(parsed.sourceWorkspaceId).toBe('ws-src');
    expect(parsed.targetWorkspaceId).toBe('ws-dst');
    expect(parsed.dryRun).toBe(true);
    expect(parsed.onConflict).toBe('error');

    const db = new InMemoryMigrationPrisma();
    const { srcWs, dstWs } = seedRichAliyunAndOpenStackFixture(db);
    const workDir = await mkdtemp(join(tmpdir(), 'cr-mig-cli-'));
    try {
      const tplOut = join(workDir, 'template.json');
      const mappingPath = join(workDir, 'image-mapping.json');
      const reportOut = join(workDir, 'report.json');
      await writeFile(mappingPath, JSON.stringify(buildCompleteImageMapping()), 'utf8');

      const outLines: string[] = [];
      const errLines: string[] = [];
      const code1 = await runMigrationCli(
        ['--source-workspace', srcWs, '--generate-mapping-template', '--output', tplOut],
        { prisma: db.asClient(), stdout: (l) => outLines.push(l), stderr: (l) => errLines.push(l) },
      );
      expect(code1).toBe(0);
      expect(errLines).toEqual([]);
      const generated = JSON.parse(await readFile(tplOut, 'utf8'));
      expect(Object.keys(generated.vmImages).sort()).toEqual(['m-2zedb002', 'm-2zeweb001']);

      const code2 = await runMigrationCli(
        [
          '--source-workspace',
          srcWs,
          '--target-workspace',
          dstWs,
          '--image-mapping',
          mappingPath,
          '--dry-run',
          '--report',
          reportOut,
        ],
        { prisma: db.asClient(), stdout: (l) => outLines.push(l), stderr: (l) => errLines.push(l) },
      );
      expect(code2).toBe(0);
      const report = JSON.parse(await readFile(reportOut, 'utf8'));
      expect(report.readyToExecute).toBe(true);
      expect(report.mode).toBe('dry-run');
      expect(db.writeCount).toBe(0);
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it('preserves both published and draft RangeTemplateVersions sharing the same version string (P0-3) and uses DB-normalized jsonb fingerprint (P0-4)', async () => {
    const db = new InMemoryMigrationPrisma();
    const { srcWs, dstWs } = seedRichAliyunAndOpenStackFixture(db);

    // Add a draft version with the SAME version string '1.0.0' as the published version
    const pubVer = db.tables.rangeTemplateVersion.find((v) => v.id === 'src-tplv-1')!;
    const draftVer = {
      ...structuredClone(pubVer),
      id: 'src-tplv-1-draft',
      status: 'draft',
      publishedAt: null,
    };
    db.tables.rangeTemplateVersion.push(draftVer);
    db.tables.rangeTemplate.find((t) => t.id === 'src-tpl-1')!.currentDraftVersionId = 'src-tplv-1-draft';

    const service = new WorkspaceMigrationService(db.asClient());
    const report = await service.migrateWorkspace({
      sourceWorkspaceId: srcWs,
      targetWorkspaceId: dstWs,
      imageMapping: buildCompleteImageMapping(),
      targetOwnerUserId: 'user-platform-mgr',
    });

    expect(report.summary.templateVersions.created).toBe(2);
    const targetVersions = db.tables.rangeTemplateVersion.filter((v) => v.cloudWorkspaceId === dstWs);
    expect(targetVersions).toHaveLength(2);
    const pubTargetId = report.idMaps.templateVersions['src-tplv-1'];
    const draftTargetId = report.idMaps.templateVersions['src-tplv-1-draft'];
    expect(pubTargetId).toBeTruthy();
    expect(draftTargetId).toBeTruthy();
    expect(pubTargetId).not.toBe(draftTargetId);

    const targetTpl = db.tables.rangeTemplate.find((t) => t.cloudWorkspaceId === dstWs)!;
    expect(targetTpl.currentPublishedVersionId).toBe(pubTargetId);
    expect(targetTpl.currentDraftVersionId).toBe(draftTargetId);
    expect(targetTpl.ownerUserId).toBe('user-platform-mgr');

    // Verify fingerprint matches PG jsonb-canonicalized stored row
    const storedPubVer = db.tables.rangeTemplateVersion.find((v) => v.id === pubTargetId)!;
    const migratedQTpl = db.tables.theoryQuestionVersion.find(
      (qv) => qv.id === report.idMaps.questionVersions['src-qv-tpl-1'],
    )!;
    expect(migratedQTpl.templateSource.versionFingerprint).toBe(
      computeTemplateVersionFingerprint(storedPubVer),
    );
  });

  it('rejects invalid sourceScope="self" and reuses existing target PlatformImageAsset snapshot/scope (P0-5)', async () => {
    const db = new InMemoryMigrationPrisma();
    const { srcWs, dstWs } = seedRichAliyunAndOpenStackFixture(db);
    const service = new WorkspaceMigrationService(db.asClient());

    const badScopeMapping = buildCompleteImageMapping();
    badScopeMapping.vmImages['m-2zeweb001']!.sourceScope = 'self' as any;
    await expect(
      service.migrateWorkspace({
        sourceWorkspaceId: srcWs,
        targetWorkspaceId: dstWs,
        imageMapping: badScopeMapping,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_IMAGE_MAPPING' });

    // Pre-seed an existing synced public OpenStack asset + snapshot in target workspace
    db.tables.cloudImageSnapshot.push({
      id: 'pre-existing-os-snap-1',
      cloudWorkspaceId: dstWs,
      provider: 'openstack',
      accountUid: 'os-proj-001',
      accountScopeKey: 'os-proj-001',
      regionId: 'RegionOne',
      scope: 'public',
      imageId: '11111111-2222-3333-4444-555555555551',
      sourceImageName: 'PreSynced Public Ubuntu',
      osType: 'linux',
      status: 'Available',
      isAvailable: true,
      lastSyncedAt: new Date(),
    });
    db.tables.platformImageAsset.push({
      id: 'pre-existing-os-asset-1',
      cloudWorkspaceId: dstWs,
      provider: 'openstack',
      accountUid: 'os-proj-001',
      accountScopeKey: 'os-proj-001',
      regionId: 'RegionOne',
      sourceScope: 'public',
      sourceSnapshotId: 'pre-existing-os-snap-1',
      imageId: '11111111-2222-3333-4444-555555555551',
      displayName: 'PreSynced Public Ubuntu',
      visibility: 'platform',
      enabled: true,
    });

    const report = await service.migrateWorkspace({
      sourceWorkspaceId: srcWs,
      targetWorkspaceId: dstWs,
      imageMapping: buildCompleteImageMapping(),
    });
    const migratedQImg = db.tables.theoryQuestionVersion.find(
      (qv) => qv.id === report.idMaps.questionVersions['src-qv-img-1'],
    )!;
    expect(migratedQImg.imageSource.assetId).toBe('pre-existing-os-asset-1');
    expect(migratedQImg.imageSource.sourceSnapshotId).toBe('pre-existing-os-snap-1');
    expect(migratedQImg.imageSource.sourceScope).toBe('public');
  });

  it('hardens attachments against parent symlink escape and keeps verifiedAt=null when uncopied (P1-1), strips <OPTIONAL_> placeholders (P1-2), and catches unmapped snapshot images (P1-3)', async () => {
    // P1-2: <OPTIONAL_...> flavor placeholder is stripped cleanly
    const normalized = normalizeImageMappingFile({
      vmImages: { 'm-1': { imageId: 'uuid-1' } },
      containerImages: {},
      flavorMapping: {
        'ecs.g7.large': '<OPTIONAL_OPENSTACK_FLAVOR_OR_DELETE_FOR_AUTO>',
        'ecs.c6.xlarge': 'm1.large',
      },
    });
    expect(normalized.flavorMapping).toEqual({ 'ecs.c6.xlarge': 'm1.large' });

    // P1-4: parseContainerImageReference respects http:// & https:// registries
    expect(parseContainerImageReference('http://registry.internal:5000/lab/web:1.0').registryUrl).toBe(
      'http://registry.internal:5000',
    );
    expect(
      parseContainerImageReference('registry.internal:5000/lab/web:1.0', {
        defaultRegistryUrl: 'http://registry.internal:5000',
      }).registryUrl,
    ).toBe('http://registry.internal:5000');

    // P1-1: Parent symlink escape is rejected
    const rootDir = await mkdtemp(join(tmpdir(), 'cr-mig-symlink-'));
    const outsideDir = await mkdtemp(join(tmpdir(), 'cr-mig-outside-'));
    try {
      await mkdir(join(rootDir, 'training', 'production'), { recursive: true });
      await symlink(outsideDir, join(rootDir, 'training', 'production', 'question-attachments'));
      const srcSeg = workspaceKeySegment('ws-src');
      const dstSeg = workspaceKeySegment('ws-dst');
      const entry = await syncLocalAttachmentBlob({
        kind: 'question-attachment',
        sourceId: 'att-1',
        targetId: 'att-2',
        name: 'evil.txt',
        size: 4,
        sha256: sha256Hex('test'),
        sourceObjectKey: `training/production/question-attachments/${srcSeg}/${'a'.repeat(64)}`,
        targetObjectKey: `training/production/question-attachments/${dstSeg}/${'a'.repeat(64)}`,
        localAttachmentRoot: rootDir,
        copyLocalAttachments: true,
        dryRun: false,
      });
      expect(entry.status).toBe('missing_source_file');
      expect(entry.detail).toContain('symlink');
    } finally {
      await rm(rootDir, { recursive: true, force: true });
      await rm(outsideDir, { recursive: true, force: true });
    }

    // P1-1: When copyLocalAttachments=false, verifiedAt stays null
    const db = new InMemoryMigrationPrisma();
    const { srcWs, dstWs } = seedRichAliyunAndOpenStackFixture(db);
    const service = new WorkspaceMigrationService(db.asClient());
    const report = await service.migrateWorkspace({
      sourceWorkspaceId: srcWs,
      targetWorkspaceId: dstWs,
      imageMapping: buildCompleteImageMapping(),
      copyLocalAttachments: false,
    });
    const migratedAtt = db.tables.teachingQuestionAttachment.find(
      (a) => a.id === report.idMaps.attachments['src-att-1']!.targetId,
    );
    expect(migratedAtt?.verifiedAt).toBeNull();

    // P1-3: Unmapped VM image inside TheoryAssessmentPaperSnapshot.questions is caught by --strict
    const db2 = new InMemoryMigrationPrisma();
    seedRichAliyunAndOpenStackFixture(db2);
    db2.tables.theoryAssessmentPaperSnapshot[0].questions[0].imageSource.imageId = 'm-2zeonlyinsnap999';
    const service2 = new WorkspaceMigrationService(db2.asClient());
    await expect(
      service2.migrateWorkspace({
        sourceWorkspaceId: srcWs,
        targetWorkspaceId: dstWs,
        imageMapping: buildCompleteImageMapping(),
        strict: true,
      }),
    ).rejects.toMatchObject({ code: 'MISSING_IMAGE_MAPPINGS' });
  });
});
