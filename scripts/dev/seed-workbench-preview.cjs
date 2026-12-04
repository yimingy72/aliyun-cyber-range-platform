// Run inside the isolated preview API: docker exec -i r12-api node < scripts/dev/seed-workbench-preview.cjs
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { dirname } = require('node:path');
const { link, mkdir, unlink, writeFile } = require('node:fs/promises');
const { PrismaClient } = require('/app/packages/database/generated/client');
const { compileTemplateTopology } = require('/app/packages/scenario-runtime/dist/index.js');

const workspaceId = 'm02-space-a';
const contextId = 'workbench-preview-directory';
const regionId = 'cn-hangzhou';
const zoneId = 'cn-hangzhou-h';
const modulePathOrRef = 'infra/opentofu/modules/alicloud-enterprise-range';
const dayMs = 86_400_000;
const now = new Date();
const catalogDemo = { id: 1, name: '日志归档 · 本机演示', type: 'vm', imageId: 'm-localpreviewlogs', active: true,
  status: 'successful', creator: '演示目录', containerReference: null };
const images = [
  ['linux', 'Ubuntu · 系统基础', '用于文件系统、用户管理与服务配置练习。', '系统管理'],
  ['logs', 'Debian · 日志采集', '已配置日志目录与课堂样例数据。', '日志分析'],
  ['network', 'Rocky Linux · 网络基础', '用于地址规划、路由与连通性练习。', '网络基础'],
  ['web', 'Ubuntu · Web 服务', '用于站点配置、访问日志与应用部署。', 'Web 服务'],
  ['dns', 'Debian · 域名解析', '练习内部域名记录与解析顺序。', '网络基础'],
  ['db', 'Ubuntu · 数据库', '使用教学数据练习查询与索引。', '数据管理'],
  ['files', 'Rocky Linux · 文件共享', '练习共享目录和分组访问权限。', '系统管理'],
  ['backup', 'Debian · 数据备份', '练习备份计划、归档校验与恢复。', '数据管理'],
  ['metrics', 'Ubuntu · 指标采集', '观察节点负载与磁盘使用率。', '系统监测'],
  ['time', 'Rocky Linux · 时间服务', '练习校时配置与时钟偏差检查。', '系统管理'],
];
const scenes = [
  ['office', '办公网基础拓扑', '终端与内部服务组成的双节点网络。', ['办公终端', '内部服务'], [2, 0]],
  ['logs', '集中日志采集', '应用节点向独立采集节点汇总日志。', ['应用服务', '日志采集器'], [3, 1]],
  ['web', 'Web 服务部署', '在同一业务网段练习应用部署与验证。', ['应用节点', '验证终端'], [3, 0]],
  ['dns', '内部域名解析', '从终端验证内部域名记录。', ['查询终端', '解析服务'], [0, 4]],
  ['db', '应用与数据库', '检查应用连接和查询耗时。', ['应用服务', '数据库'], [3, 5]],
  ['files', '班级文件共享', '用两端账号验证共享目录权限。', ['学员终端', '文件服务'], [0, 6]],
  ['backup', '数据库备份与恢复', '从数据库导出样例并在备份节点核对。', ['数据库', '备份节点'], [5, 7]],
  ['metrics', '节点运行监测', '从采集节点查看服务负载。', ['指标采集', '被监测服务'], [8, 3]],
  ['time', '内网时间同步', '观察终端与时间服务的时钟偏差。', ['业务终端', '时间服务'], [2, 9]],
  ['archive', '日志归档与检索', '将采集日志归档后按日期检索。', ['日志采集', '归档节点'], [1, 7]],
];

async function installPreviewCatalog() {
  const target = process.env.MOGONG_IMAGE_CATALOG_PATH?.trim() || '/var/lib/cyber-range/mogong/image-catalog.json';
  await mkdir(dirname(target), { recursive: true });
  const staged = `${target}.${randomUUID()}.tmp`;
  const snapshot = { version: 2, capturedAt: now.toISOString(), total: 1, items: [catalogDemo] };
  await writeFile(staged, JSON.stringify(snapshot), { flag: 'wx' });
  try {
    await link(staged, target);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  } finally {
    await unlink(staged);
  }
}

function compileScene([slug, name, description, hosts, imageIndexes], assets) {
  const nodes = hosts.map((label, i) => {
    const asset = assets[imageIndexes[i]];
    const id = `host-${i + 1}`;
    const privateIp = `10.40.1.${10 + i}`;
    return { id, kind: 'ecs', label, position: { x: 450, y: 100 + i * 175 }, zoneKey: 'lan', role: i === 0 ? 'entry' : 'internal',
      privateIp, exposePublic: false, image: asset.displayName, imageName: asset.displayName, imageId: asset.imageId,
      platformImageAssetId: asset.id, imageStrategy: { mode: 'fixed', imageId: asset.imageId }, instanceTypeStrategy: { mode: 'auto' },
      nics: [{ id: `${id}-nic`, switchId: 'switch', privateIp, secondaryIps: [], securityGroupRules: [] }],
      dnatMappings: [], networkInterfaces: [], portGroups: [], initScript: '' };
  });
  const edges = [['router', 'switch'], ...nodes.map(n => ['switch', n.id])];
  const graph = { schemaVersion: '2.0.0', nodes: [
    { id: 'router', kind: 'router', label: '路由器', position: { x: 80, y: 175 }, routeRole: 'egress', egressType: 'internet', bindEip: false },
    { id: 'switch', kind: 'switch', label: '业务网段', position: { x: 265, y: 175 }, zoneKey: 'lan', cidr: '10.40.1.0/24', purpose: 'business', aclRules: [], nat: { snatEnabled: false, dnatMappings: [] } }, ...nodes],
    edges: edges.map(([fromNodeId, toNodeId]) => ({ id: `${fromNodeId}-${toNodeId}`, fromNodeId, toNodeId, relationType: 'manual' })) };
  return JSON.parse(JSON.stringify(compileTemplateTopology(graph, { name, slug: `preview-${slug}`, description, version: 'v1', cloudProvider: 'alibaba_cloud',
    iacType: 'opentofu', modulePathOrRef, primaryVpcCidr: '10.40.0.0/16', secondaryVpcCidrs: [], publicEntryProtocols: [{ protocol: 'http', port: 80 }] })));
}

async function seedBeijingImage(tx) {
  const workspace = await tx.cloudWorkspace.findUniqueOrThrow({ where: { id: workspaceId } });
  assert(workspace.accountUid === 'r12-fake-account-a' && workspace.provider === 'alibaba_cloud' && !workspace.isReadOnly && !workspace.archivedAt);
  const identity = { cloudWorkspaceId: workspaceId, accountUid: workspace.accountUid, provider: workspace.provider, regionId: 'cn-beijing' };
  const location = 'workbench-preview-beijing';
  await tx.cloudAccountContext.upsert({ where: { id: location, ...identity }, update: {}, create: { ...identity, id: location,
    displayName: '本机演示目录 · 北京', zoneId: 'cn-beijing-b', accessKeyId: 'LOCAL_PREVIEW_ONLY', accessKeySecret: 'LOCAL_PREVIEW_ONLY',
    imageImportBucket: '', bucketStatus: 'unconfigured', status: 'ready' } });
  const source = { ...identity, accountScopeKey: workspace.accountUid, imageId: 'dry-run-image-linux' };
  const name = 'Ubuntu · 系统基础';
  const snapshot = await tx.cloudImageSnapshot.upsert({ where: { id: `${location}-source`, ...identity }, update: {},
    create: { ...source, id: `${location}-source`, scope: 'custom', sourceImageName: name, osType: 'linux', platform: 'Ubuntu',
      architecture: 'x86_64', status: 'Available', isAvailable: true, minimumSystemDiskSize: 40, lastSyncedAt: now } });
  await tx.platformImageAsset.upsert({ where: { id: `${location}-image`, ...identity }, update: {},
    create: { ...source, id: `${location}-image`, displayName: name, sourceScope: 'custom', sourceSnapshotId: snapshot.id,
      creatorUserId: 'm02-admin', ownerUserId: 'm02-admin', enabled: true, visibility: 'platform' } });
}

async function seed(tx) {
  const workspace = await tx.cloudWorkspace.findUniqueOrThrow({ where: { id: workspaceId } });
  assert.equal(workspace.accountUid, 'r12-fake-account-a');
  assert.equal(workspace.provider, 'alibaba_cloud');
  assert(!workspace.archivedAt && !workspace.isReadOnly);
  assert(!workspace.activeCloudAccountContextId || workspace.activeCloudAccountContextId === contextId, 'Existing directory selection must be preserved');
  const admin = await tx.platformUser.findFirstOrThrow({ where: { id: 'm02-admin', isPlatformManager: true }, select: { id: true, username: true } });
  const author = await tx.userRoleAssignment.findFirstOrThrow({ where: { status: 'active', role: { key: 'range_author' }, user: { cloudWorkspaceId: workspaceId, status: 'active' } }, orderBy: { id: 'asc' }, select: { user: { select: { id: true, username: true } } } });
  const creators = [admin, author.user];
  const common = { cloudWorkspaceId: workspaceId, accountUid: workspace.accountUid, provider: workspace.provider, regionId };
  await tx.cloudAccountContext.upsert({ where: { id: contextId, cloudWorkspaceId: workspaceId, accountUid: workspace.accountUid }, update: {}, create: { ...common, id: contextId, displayName: '本机演示目录', zoneId,
    accessKeyId: 'LOCAL_PREVIEW_ONLY', accessKeySecret: 'LOCAL_PREVIEW_ONLY', imageImportBucket: '', bucketStatus: 'unconfigured', isActive: false, status: 'ready' } });
  await tx.cloudWorkspace.update({ where: { id: workspaceId }, data: { activeCloudAccountContextId: contextId } });
  const assets = [];
  const catalogSourceId = 'workbench-preview-mogong-source';
  await tx.cloudImageSnapshot.upsert({ where: { id: catalogSourceId, cloudWorkspaceId: workspaceId }, update: {},
    create: { ...common, id: catalogSourceId, accountScopeKey: workspace.accountUid, imageId: catalogDemo.imageId, scope: 'custom',
      sourceImageName: catalogDemo.name, osType: 'linux', platform: 'Debian', architecture: 'x86_64',
      status: 'Available', isAvailable: true, minimumSystemDiskSize: 40, lastSyncedAt: now } });
  for (const [i, [slug, displayName, description, label]] of images.entries()) {
    const source = { ...common, accountScopeKey: workspace.accountUid, imageId: `dry-run-image-${slug}` };
    const id = `workbench-preview-image-${slug}`;
    const creator = creators[i % creators.length];
    const snapshot = await tx.cloudImageSnapshot.upsert({ where: { id: `${id}-source`, cloudWorkspaceId: workspaceId }, update: {}, create: { ...source, id: `${id}-source`,
      scope: 'custom', sourceImageName: displayName, osType: 'linux', platform: displayName.split(' · ')[0], architecture: 'x86_64',
      status: 'Available', isAvailable: true, minimumSystemDiskSize: 40, lastSyncedAt: now } });
    assets.push(await tx.platformImageAsset.upsert({ where: { id, cloudWorkspaceId: workspaceId }, update: {}, create: { ...source, id, displayName, description,
      sourceScope: 'custom', sourceSnapshotId: snapshot.id, creatorUserId: creator.id, ownerUserId: creator.id,
      enabled: true, visibility: 'platform', createdAt: new Date(+now - (i + 4) * dayMs) } }));
    const normalizedName = label.toLowerCase();
    const tag = await tx.platformImageTag.upsert({ where: { cloudWorkspaceId_normalizedName: { cloudWorkspaceId: workspaceId, normalizedName } },
      create: { cloudWorkspaceId: workspaceId, name: label, normalizedName, createdByUserId: admin.id }, update: {} });
    await tx.platformImageAssetTag.createMany({ data: [{ cloudWorkspaceId: workspaceId, platformImageAssetId: id, tagId: tag.id }], skipDuplicates: true });
  }
  await seedBeijingImage(tx);
  const templates = [];
  for (const [i, scene] of scenes.entries()) {
    const [slug, name, description] = scene;
    const id = `workbench-preview-scene-${slug}`;
    const creator = creators[i % creators.length];
    const definition = { modulePathOrRef, ...compileScene(scene, assets), variableSchema: {}, outputSchema: {} };
    const createdAt = new Date(+now - (i + 2) * dayMs);
    const template = await tx.rangeTemplate.upsert({ where: { id, cloudWorkspaceId: workspaceId }, update: {}, create: { ...definition, id, cloudWorkspaceId: workspaceId, slug: `preview-${slug}`,
      name, description, version: 'v1', creatorUserId: creator.id, ownerUserId: creator.id, createdBy: creator.username, createdAt, visibility: 'platform' } });
    const versionId = `${id}-v1`;
    if (!await tx.rangeTemplateVersion.findUnique({ where: { id: versionId, cloudWorkspaceId: workspaceId, templateId: id }, select: { id: true } })) {
      await tx.rangeTemplateVersion.create({ data: { ...definition, id: versionId, templateId: id, cloudWorkspaceId: workspaceId, version: 'v1', status: 'published', createdAt, publishedAt: createdAt } });
      await tx.rangeTemplate.updateMany({ where: { id, cloudWorkspaceId: workspaceId, currentPublishedVersionId: null }, data: { currentPublishedVersionId: versionId } });
    }
    templates.push({ template, versionId, definition });
  }
  const instanceNames = ['系统管理终端', '日志分析节点', '网络配置终端', 'Web 应用节点'];
  const instanceTemplates = templates.slice(0, 3);
  for (let i = 0; i < 12; i++) {
    const creator = creators[Math.floor(i / 2) % creators.length];
    const id = `workbench-preview-instance-${i + 1}`;
    const createdAt = new Date(+now - (i * 115 + 22) * 60_000);
    const expiresAt = new Date(+createdAt + (5 + i % 4) * dayMs);
    const commonInstance = { id, cloudWorkspaceId: workspaceId, status: 'running', cloudProvider: workspace.provider,
      creatorUserId: creator.id, ownerUserId: creator.id, createdBy: creator.username, createdAt, expiresAt };
    if (i % 3 === 0) {
      const { template, versionId, definition } = instanceTemplates[(i / 3) % instanceTemplates.length];
      await tx.rangeInstance.upsert({ where: { id, cloudWorkspaceId: workspaceId }, update: {}, create: { ...commonInstance, name: `${template.name} · ${i === 9 ? '二组' : '一组'}`,
        instanceMode: 'range', templateId: template.id, sourceTemplateVersionId: versionId, templateNameSnapshot: template.name,
        templateSlugSnapshot: template.slug, templateVersionSnapshot: 'v1', templateModulePathSnapshot: modulePathOrRef,
        runtimeTopologyGraph: definition.topologyGraph, runtimeScenarioTemplateSpec: definition.scenarioTemplateSpec,
        runtimeCompiledProvisionSpec: definition.compiledProvisionSpec, resourceSummary: { mode: 'dry-run', modulePath: modulePathOrRef } } });
    } else {
      const slot = i - Math.floor(i / 3) - 1;
      const typeIndex = slot % instanceNames.length;
      const asset = assets[typeIndex];
      const name = `${instanceNames[typeIndex]} ${Math.floor(slot / instanceNames.length) + 1}`;
      const config = { platformImageAssetId: asset.id, imageId: asset.imageId, imageDisplayName: asset.displayName, cpu: 2, memory: 4, systemDiskSize: 40 };
      const batch = await tx.singleInstanceBatch.upsert({ where: { id: `${id}-batch`, cloudWorkspaceId: workspaceId }, update: {}, create: { ...config, id: `${id}-batch`, cloudWorkspaceId: workspaceId,
        name, quantity: 1, creatorUserId: creator.id, ownerUserId: creator.id, createdBy: creator.username, expiresAt, createdAt } });
      await tx.rangeInstance.upsert({ where: { id, cloudWorkspaceId: workspaceId }, update: {}, create: { ...commonInstance, name, instanceMode: 'single', singleInstanceBatchId: batch.id,
        singleInstanceConfig: { ...config, baseName: name, hostName: `preview-node-${i + 1}`, quantityIndex: 1, hostKey: 'host', regionId, zoneId,
          cloudAccountContextId: contextId, cloudAccountUid: workspace.accountUid }, resourceSummary: { mode: 'dry-run', hostIds: { host: `dry-run-${id}` } } } });
    }
  }
  await seedSchedule(tx);
}

async function seedSchedule(tx) {
  const teacherId = 'm02-teacher';
  const source = await tx.theoryAssessmentTask.findFirstOrThrow({ where: { class: { cloudWorkspaceId: workspaceId }, createdByUserId: teacherId,
    publishedAt: { not: null }, scoringVersion: 'exact_set_v1', paperVersion: { items: { none: { questionVersion: { type: 'practical' } } } } }, orderBy: { createdAt: 'asc' },
    select: { paperVersionId: true, paperTitle: true, totalPoints: true, questions: true, scoringVersion: true, classId: true } });
  const classes = await tx.teachingClass.findMany({ where: { cloudWorkspaceId: workspaceId, deletedAt: null, expiresAt: { gt: new Date(+now + 8 * dayMs) },
    teachers: { some: { userId: teacherId } }, OR: [{ name: 'Web 基础训练班' }, { id: source.classId }] },
    include: { enrollments: { where: { removedAt: null, legacyReviewRequired: false, username: { not: null }, user: { status: 'active', lifecycleType: 'class_managed', accountDeletedAt: null, accessBlockReasons: { isEmpty: true } } }, select: { userId: true, username: true } } }, orderBy: { name: 'asc' } });
  const enrolled = classes.filter(c => c.enrollments.length > 0);
  assert(enrolled.length, 'An active local teaching class is required');
  const subjects = ['网络地址与子网', 'Linux 文件管理', '应用日志判读', '服务运行状态', 'Web 服务基础', '课堂知识回顾', '网络配置复习'];
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  const midnight = Date.parse(`${today}T00:00:00+08:00`);
  for (let offset = 0; offset <= 7; offset++) {
    const start = midnight + offset * dayMs;
    const day = new Date(start + 8 * 3600_000).toISOString().slice(0, 10);
    const weekday = new Date(`${day}T12:00:00Z`).getUTCDay();
    for (const [index, kind] of ['practice', 'assessment'].entries()) {
      const cls = enrolled[index % enrolled.length];
      const operationId = `workbench-preview-${day}-${kind}`;
      const exists = await tx.theoryAssessmentTask.findUnique({ where: { createdByUserId_operationId: { createdByUserId: teacherId, operationId } }, select: { id: true } });
      if (exists) continue;
      const title = `${subjects[(weekday + index) % subjects.length]}${index ? '考核' : '练习'}`;
      await tx.theoryAssessmentTask.create({ data: { ...source, id: randomUUID(), classId: cls.id, className: cls.name, createdByUserId: teacherId,
        operationId, requestHash: operationId, title, description: `完成《${source.paperTitle}》中的基础知识题。`, kind, aggregation: 'highest',
        opensAt: new Date(start + (index ? 14 : 9) * 3600_000), closesAt: new Date(start + (index ? 17 : 21) * 3600_000),
        durationMinutes: index ? 60 : null, maxAttempts: index ? 1 : null, practiceFeedbackTiming: index ? 'after_close' : 'after_submit',
        publishedAt: new Date(Math.min(+now, start - 3600_000)), participants: { create: cls.enrollments } } });
    }
  }
}

const database = new URL(process.env.DATABASE_URL);
assert(database.hostname === 'r12-postgres' && database.pathname === '/r12_runtime' && process.env.RANGE_PROVISIONER_MODE === 'dry-run', 'Local dry-run preview required');
const db = new PrismaClient();
const regionalOnly = process.argv.includes('--regional-images');
db.$transaction(regionalOnly ? seedBeijingImage : seed, { timeout: 30000, isolationLevel: 'Serializable' })
  .then(() => regionalOnly ? undefined : installPreviewCatalog())
  .then(() => console.log(regionalOnly ? 'Beijing preview image ready.' : `Preview ready: 8 single instances, 4 orchestrated instances, ${scenes.length} topologies, ${images.length + 1} images, and an 8-day schedule.`))
  .catch(error => { console.error(error.message); process.exitCode = 1; }).finally(() => db.$disconnect());
