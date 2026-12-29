export type McpToolOperationType = 'read' | 'write' | 'destructive';
export type McpToolEffect = McpToolOperationType;
export type McpToolRisk = 'low' | 'medium' | 'high';
export type McpToolConfirmation = 'not_required' | 'user_required';

export type McpToolGroupId =
  | 'workspace_settings'
  | 'images'
  | 'templates'
  | 'single_instances'
  | 'ranges'
  | 'teaching'
  | 'billing_patrol';

export type McpToolDomainId = 'cloud' | 'instances' | 'topology' | 'teaching' | 'platform';

export type McpToolSkillId =
  | 'cyber-range-cloud'
  | 'cyber-range-instances'
  | 'cyber-range-topology'
  | 'cyber-range-teaching'
  | 'cyber-range-platform';

export type McpRoleBadge = '平台管理员' | '靶场制作员' | '靶场管理员' | '教师' | '教学管理员';

export interface McpToolGroupMeta {
  id: McpToolGroupId;
  label: string;
}

export interface McpToolDomainMeta {
  id: McpToolDomainId;
  skill: McpToolSkillId;
  label: string;
  summary: string;
}

export interface McpToolAnnotations {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}

export interface McpToolCatalogEntry {
  name: string;
  title: string;
  description: string;
  group: McpToolGroupId;
  domain: McpToolDomainId;
  skill: McpToolSkillId;
  operationType: McpToolOperationType;
  effect: McpToolEffect;
  risk: McpToolRisk;
  confirmation: McpToolConfirmation;
  workspaceScoped: boolean;
  annotations: McpToolAnnotations;
  requiredPermissions: readonly string[];
  roleLabels: readonly McpRoleBadge[];
  adminOnly: boolean;
  legacyAuthOnly?: boolean;
}

export const MCP_TOOL_GROUPS: readonly McpToolGroupMeta[] = [
  { id: 'workspace_settings', label: '工作台与云账号' },
  { id: 'images', label: '镜像管理' },
  { id: 'templates', label: '拓扑模板' },
  { id: 'single_instances', label: '独立实例' },
  { id: 'ranges', label: '编排实例与任务' },
  { id: 'teaching', label: '教学与考核' },
  { id: 'billing_patrol', label: '账单与巡检' },
] as const;

export const MCP_TOOL_GROUP_LABELS: Record<McpToolGroupId, string> = Object.fromEntries(
  MCP_TOOL_GROUPS.map((group) => [group.id, group.label]),
) as Record<McpToolGroupId, string>;

export const MCP_TOOL_DOMAINS: readonly McpToolDomainMeta[] = [
  { id: 'cloud', skill: 'cyber-range-cloud', label: '云工作空间、镜像与账单', summary: '云账号与 OpenStack/阿里云工作空间、镜像中心与容器镜像、账单台账对账与单价查询。' },
  { id: 'instances', skill: 'cyber-range-instances', label: '独立实例管理', summary: '独立靶机单台与批次启停、预约改期、共享网络、VNC/凭据导出、镜像打包与回收。' },
  { id: 'topology', skill: 'cyber-range-topology', label: '拓扑模板与编排实例', summary: '多节点拓扑模板编排/校验/发布、编排实例启动/草稿变更/节点运维/受托运维与回收。' },
  { id: 'teaching', skill: 'cyber-range-teaching', label: '教学与考核查询', summary: '班级、学员名单、题库、试卷、考核练习任务及教学实训实例只读查询。' },
  { id: 'platform', skill: 'cyber-range-platform', label: '平台诊断、任务证据与巡检治理', summary: '异步开通/销毁任务证据与云审计事件查询、后台资源巡检配置及残留云资源告警回收。' },
] as const;

export const DEFAULT_MCP_AGENT_PROMPT =
  '请连接综合靶场平台 MCP 服务（{{mcpUrl}}），完成 OAuth 登录后在当前账号权限范围内协助我查询和管理平台资源；涉及创建、修改或销毁云资源前必须先向我确认。';

const ADMIN_ONLY: readonly McpRoleBadge[] = ['平台管理员'];
const RANGE_AUTHOR_ROLES: readonly McpRoleBadge[] = ['平台管理员', '靶场制作员'];
const RANGE_VIEW_ROLES: readonly McpRoleBadge[] = ['平台管理员', '靶场制作员', '靶场管理员'];
const RANGE_DELEGATED_ROLES: readonly McpRoleBadge[] = ['平台管理员', '靶场管理员'];
const TEACHING_ROLES: readonly McpRoleBadge[] = ['平台管理员', '教师', '教学管理员'];

const DOMAIN_SKILL: Record<McpToolDomainId, McpToolSkillId> = Object.fromEntries(
  MCP_TOOL_DOMAINS.map((item) => [item.id, item.skill]),
) as Record<McpToolDomainId, McpToolSkillId>;

const PLATFORM_DOMAIN_TOOLS = new Set([
  'provision_job_get',
  'resource_patrol_get',
  'resource_patrol_manager_set',
  'resource_alert_list',
  'resource_alert_reclaim_preview',
  'resource_alert_reclaim',
]);

const GLOBAL_SCOPE_TOOLS = new Set([
  'cloud_workspace_list',
  'cloud_workspace_switch',
  'cloud_account_bind',
  'cloud_account_remove',
  'cloud_account_context_list',
  'openstack_account_save',
  'openstack_connection_test',
  'openstack_resource_discover',
]);

const IDEMPOTENT_MUTATION_TOOLS = new Set([
  'cloud_workspace_switch',
  'cloud_account_remove',
  'acr_image_catalog_sync',
  'platform_image_tags_set',
  'image_catalog_sync',
  'single_instance_power',
  'single_instance_timing_submit',
  'single_instance_schedule_cancel',
  'range_instance_save_as_template',
  'range_instance_node_reset',
  'range_instance_delegated_node_power',
  'range_instance_delegated_release',
  'billing_oss_bucket_bind',
  'billing_oss_bucket_create',
  'billing_oss_bucket_binding_end',
  'billing_sync',
  'resource_patrol_manager_set',
  'resource_alert_reclaim',
]);

const USER_CONFIRM_NON_DESTRUCTIVE = new Set([
  'cloud_account_bind',
  'openstack_account_save',
  'cloud_config_update',
  'platform_image_tag_create',
  'platform_image_tags_set',
  'platform_image_collect',
  'platform_image_rename',
  'platform_image_publish',
  'platform_image_unpublish',
  'image_import_job_retry',
  'range_template_publish',
  'range_template_return_to_private',
  'single_instance_network_create',
  'single_instance_batch_launch',
  'single_instance_retry',
  'single_instance_pack_image',
  'single_instance_schedule_cancel',
  'single_instance_batch_export_csv',
  'range_instance_launch',
  'range_instance_retry',
  'range_instance_node_start',
  'range_instance_node_verify_dns',
  'range_instance_node_pack_image',
  'billing_oss_bucket_bind',
  'billing_oss_bucket_create',
  'billing_oss_bucket_binding_end',
  'billing_sync',
  'billing_export_platform_csv',
  'billing_export_users_csv',
  'billing_export_user_csv',
  'resource_patrol_manager_set',
]);

const HIGH_RISK_WRITES = new Set([
  'cloud_account_bind',
  'openstack_account_save',
  'cloud_config_update',
  'single_instance_network_create',
  'single_instance_batch_launch',
  'range_instance_launch',
  'billing_oss_bucket_bind',
  'billing_oss_bucket_create',
  'billing_oss_bucket_binding_end',
]);

const SENSITIVE_READS = new Set([
  'single_instance_get_access',
  'single_instance_batch_export_csv',
  'range_instance_get_access',
  'billing_export_platform_csv',
  'billing_export_users_csv',
  'billing_export_user_csv',
]);

function resolveDomain(name: string, group: McpToolGroupId): McpToolDomainId {
  if (PLATFORM_DOMAIN_TOOLS.has(name)) return 'platform';
  if (group === 'single_instances') return 'instances';
  if (group === 'templates' || group === 'ranges') return 'topology';
  if (group === 'teaching') return 'teaching';
  return 'cloud';
}

const tool = (
  name: string,
  title: string,
  description: string,
  group: McpToolGroupId,
  operationType: McpToolOperationType,
  requiredPermissions: readonly string[],
  roleLabels: readonly McpRoleBadge[],
  adminOnly = false,
): McpToolCatalogEntry => {
  const domain = resolveDomain(name, group);
  const risk: McpToolRisk = operationType === 'destructive' || HIGH_RISK_WRITES.has(name)
    ? 'high'
    : operationType === 'write' || SENSITIVE_READS.has(name)
      ? 'medium'
      : 'low';
  const confirmation: McpToolConfirmation =
    operationType === 'destructive' || USER_CONFIRM_NON_DESTRUCTIVE.has(name)
      ? 'user_required'
      : 'not_required';
  return {
    name,
    title,
    description,
    group,
    domain,
    skill: DOMAIN_SKILL[domain],
    operationType,
    effect: operationType,
    risk,
    confirmation,
    workspaceScoped: !GLOBAL_SCOPE_TOOLS.has(name),
    annotations: {
      readOnlyHint: operationType === 'read',
      destructiveHint: operationType === 'destructive',
      idempotentHint: operationType === 'read' || IDEMPOTENT_MUTATION_TOOLS.has(name),
      openWorldHint: true,
    },
    requiredPermissions,
    roleLabels,
    adminOnly,
  };
};

export const MCP_TOOL_CATALOG: readonly McpToolCatalogEntry[] = [
  // 工作台与云账号
  tool("cloud_workspace_list", "查询云账号工作空间", "查询当前可选的云账号数据空间及能力状态。", "workspace_settings", "read", ["platform.settings.manage"], ADMIN_ONLY, true),
  tool("cloud_workspace_switch", "切换云账号数据空间", "切换当前登录账号默认使用的云账号工作空间。", "workspace_settings", "write", ["platform.settings.manage"], ADMIN_ONLY, true),
  tool("cloud_account_bind", "绑定或更新云厂商账号", "验证并绑定阿里云或 OpenStack 账号凭据到工作空间。", "workspace_settings", "write", ["platform.settings.manage"], ADMIN_ONLY, true),
  tool("cloud_account_remove", "删除云账号绑定", "删除非当前云账号绑定并清除已保存凭据。", "workspace_settings", "destructive", ["platform.settings.manage"], ADMIN_ONLY, true),
  tool("cloud_account_context_list", "查询云账号", "查询已验证的云账号、厂商和地域配置。", "workspace_settings", "read", ["platform.settings.manage"], ADMIN_ONLY, true),
  tool("openstack_account_save", "验证并保存 OpenStack 账号", "验证 OpenStack Keystone v3 凭据并加密保存绑定到独立工作空间。", "workspace_settings", "write", ["platform.settings.manage"], ADMIN_ONLY, true),
  tool("openstack_connection_test", "测试 OpenStack 连通性与时钟偏差", "只读测试 OpenStack Keystone v3 连通性、区域服务目录与时钟偏差。", "workspace_settings", "read", ["platform.settings.manage"], ADMIN_ONLY, true),
  tool("openstack_resource_discover", "发现 OpenStack 区域/可用区/外网与 Flavor", "只读查询 OpenStack 区域、可用区、外部网络、Flavor 与计算配额。", "workspace_settings", "read", ["platform.settings.manage"], ADMIN_ONLY, true),
  tool("cloud_account_instance_type_availability", "查询云账号可售机型", "查询指定云账号可用区中满足 CPU/内存规格的机型。", "workspace_settings", "read", ["platform.settings.manage"], ADMIN_ONLY, true),
  tool("cloud_config_get", "查询云基础配置", "查询当前工作空间的默认地域、可用区与云配置状态。", "workspace_settings", "read", ["platform.settings.manage"], ADMIN_ONLY),
  tool("cloud_config_update", "更新云基础配置", "更新默认地域、可用区、导入桶或云账号基础配置。", "workspace_settings", "write", ["platform.settings.manage"], ADMIN_ONLY, true),
  // 镜像管理
  tool("acr_image_catalog_list", "查询 ACR 容器镜像", "查询当前阿里云空间上次同步的 ACR 企业版镜像目录。", "images", "read", ["platform.settings.manage"], ADMIN_ONLY, true),
  tool("acr_image_catalog_sync", "同步 ACR 容器镜像", "发起当前阿里云工作空间的 ACR 镜像目录同步任务。", "images", "write", ["platform.settings.manage"], ADMIN_ONLY, true),
  tool("platform_container_image_list", "查询平台容器镜像", "查询当前工作空间已收录的容器镜像资产。", "images", "read", ["module.range.access","range.image.read"], RANGE_AUTHOR_ROLES),
  tool("platform_image_tag_list", "查询镜像标签字典", "查询当前工作空间的镜像标签定义列表。", "images", "read", ["module.range.access","range.image.read"], RANGE_AUTHOR_ROLES),
  tool("platform_image_tag_create", "创建镜像标签定义", "创建当前工作空间内的新镜像标签定义。", "images", "write", ["platform.settings.manage"], ADMIN_ONLY, true),
  tool("platform_image_tag_delete", "删除镜像标签定义", "删除指定镜像标签定义并移除相关镜像的标签关联。", "images", "destructive", ["platform.settings.manage"], ADMIN_ONLY, true),
  tool("platform_image_tags_set", "替换镜像标签关联", "为本人或可管理的镜像资产设置关联标签。", "images", "write", ["module.range.access","range.image.write"], RANGE_AUTHOR_ROLES),
  tool("platform_image_list", "查询平台镜像", "查询当前可见的平台镜像或我的私有镜像资产。", "images", "read", ["module.range.access","range.image.read"], RANGE_AUTHOR_ROLES),
  tool("platform_image_collect", "收录镜像为平台资产", "将已同步的云镜像快照纳入平台镜像资产目录。", "images", "write", ["platform.settings.manage","range.image.write"], ADMIN_ONLY, true),
  tool("platform_image_rename", "重命名平台镜像", "修改指定平台镜像资产的显示名称。", "images", "write", ["module.range.access","range.image.write"], RANGE_AUTHOR_ROLES),
  tool("platform_image_publish", "发布平台镜像", "将本人的可用私有镜像发布为平台可见。", "images", "write", ["module.range.access","range.image.publish"], RANGE_AUTHOR_ROLES),
  tool("platform_image_unpublish", "取消发布平台镜像", "将已发布的平台镜像回退为私有可见性。", "images", "write", ["module.range.access","range.image.publish"], RANGE_AUTHOR_ROLES),
  tool("platform_image_remove", "移除镜像收录", "移除平台镜像目录收录条目，保留底层云镜像。", "images", "destructive", ["module.range.access","range.image.delete"], RANGE_AUTHOR_ROLES),
  tool("platform_image_delete_owned", "删除本人云镜像", "删除本人导入或打包的云镜像及平台记录。", "images", "destructive", ["module.range.access","range.image.delete"], RANGE_AUTHOR_ROLES),
  tool("image_catalog_list", "查询云镜像目录", "查询当前云账号已同步的公共或自定义云镜像目录。", "images", "read", ["platform.settings.manage"], ADMIN_ONLY),
  tool("image_catalog_sync", "同步云镜像目录", "从当前云账号刷新公共或自定义镜像目录缓存。", "images", "write", ["platform.settings.manage"], ADMIN_ONLY),
  tool("image_catalog_custom_delete", "删除自定义云镜像", "永久删除指定的自定义云镜像及可选回收关联快照。", "images", "destructive", ["module.range.access","range.image.delete"], RANGE_AUTHOR_ROLES),
  tool("image_import_job_list", "查询镜像导入任务", "查询当前调用者可见的本地镜像导入任务状态。", "images", "read", ["module.range.access","range.image.private.read"], RANGE_AUTHOR_ROLES),
  tool("image_import_job_retry", "重试镜像导入任务", "对失败的本地镜像导入任务重新提交云端导入。", "images", "write", ["module.range.access","range.image.write"], RANGE_AUTHOR_ROLES),
  // 拓扑模板
  tool("range_template_list", "查询靶场模板", "查询当前可查看的平台模板或我的私有模板。", "templates", "read", ["module.range.access","range.template.read"], RANGE_AUTHOR_ROLES),
  tool("range_template_get", "获取靶场模板详情", "读取单个靶场模板详情及脱敏拓扑图配置。", "templates", "read", ["module.range.access","range.template.read"], RANGE_AUTHOR_ROLES),
  tool("range_template_create", "创建靶场模板", "根据拓扑图编译并保存新的靶场场景模板。", "templates", "write", ["module.range.access","range.template.write"], RANGE_AUTHOR_ROLES),
  tool("range_template_update", "更新靶场模板", "修改靶场模板的名称、描述等基础信息。", "templates", "write", ["module.range.access","range.template.write"], RANGE_AUTHOR_ROLES),
  tool("range_template_clone", "复制靶场模板", "将可见模板复制为归本人所有的可编辑私有模板。", "templates", "write", ["module.range.access","range.template.write"], RANGE_AUTHOR_ROLES),
  tool("range_template_topology_detect_and_save", "检测并保存拓扑", "编译校验靶场模板拓扑并在全部通过后保存。", "templates", "write", ["module.range.access","range.template.write"], RANGE_AUTHOR_ROLES),
  tool("range_template_publish", "发布模板到平台", "校验并发布模板为平台可见，供他人查看与启动。", "templates", "write", ["module.range.access","range.template.publish"], RANGE_AUTHOR_ROLES),
  tool("range_template_return_to_private", "回退模板为私有", "取消平台发布状态，将模板恢复为私有可见。", "templates", "write", ["module.range.access","range.template.publish"], RANGE_AUTHOR_ROLES),
  tool("range_template_delete", "删除靶场模板", "删除本人拥有的且无活动实例引用的靶场模板。", "templates", "destructive", ["module.range.access","range.template.delete"], RANGE_AUTHOR_ROLES),
  // 独立实例
  tool("single_instance_power", "立即启停一台单实例", "对独立实例执行节省停机或恢复开机操作。", "single_instances", "destructive", ["module.range.access","range.instance.control"], RANGE_AUTHOR_ROLES),
  tool("single_instance_timing_status", "查看单机预约或回收改期记录", "查询独立实例当前的启停预约与回收改期记录。", "single_instances", "read", ["module.range.access","range.instance.read"], RANGE_VIEW_ROLES),
  tool("single_instance_timing_preview", "预览单机预约或回收改期", "预览单机定时启停或回收时间变更影响与摘要。", "single_instances", "read", ["module.range.access","range.instance.control"], RANGE_AUTHOR_ROLES),
  tool("single_instance_timing_submit", "确认单机预约或回收改期", "提交已预览的独立实例定时启停或回收改期计划。", "single_instances", "destructive", ["module.range.access","range.instance.control"], RANGE_AUTHOR_ROLES),
  tool("single_instance_schedule_cancel", "取消单机启停预约", "取消尚未执行的独立实例一次性启停预约。", "single_instances", "write", ["module.range.access","range.instance.control"], RANGE_AUTHOR_ROLES),
  tool("single_instance_network_list", "查询独立实例共享网络", "查询当前云账号绑定的独立实例共享网络配置。", "single_instances", "read", ["platform.settings.manage"], ADMIN_ONLY, true),
  tool("single_instance_network_create", "创建独立实例共享网络", "在当前云账号地域创建或复用独立实例共享网络。", "single_instances", "write", ["platform.settings.manage"], ADMIN_ONLY, true),
  tool("single_instance_network_cleanup_register", "登记本轮新网络回收许可", "登记指定新建共享网络的回收许可范围。", "single_instances", "write", ["platform.settings.manage"], ADMIN_ONLY, true),
  tool("single_instance_network_destroy", "回收独立实例共享网络", "回收无实例占用的独立实例共享网络资源。", "single_instances", "destructive", ["platform.settings.manage"], ADMIN_ONLY, true),
  tool("single_instance_list", "查询独立实例", "查询当前或历史独立实例及批次列表。", "single_instances", "read", ["module.range.access","range.instance.read"], RANGE_VIEW_ROLES),
  tool("single_instance_get", "获取独立实例详情", "查询指定独立实例的运行状态与基础配置详情。", "single_instances", "read", ["module.range.access","range.instance.read"], RANGE_VIEW_ROLES),
  tool("single_instance_cloud_resource_status", "核验独立实例云资源", "只读核验独立实例关联的云端计算与网络资源状态。", "single_instances", "read", ["module.range.access","range.instance.read"], RANGE_VIEW_ROLES),
  tool("single_instance_get_access", "获取独立实例访问入口", "获取独立实例的公网/私网地址与登录凭据。", "single_instances", "read", ["module.range.access","range.instance.read","range.credentials.read"], RANGE_AUTHOR_ROLES),
  tool("single_instance_spec_check", "校验独立实例规格", "校验指定 CPU/内存规格在默认可用区是否可售。", "single_instances", "read", ["module.range.access"], RANGE_VIEW_ROLES),
  tool("single_instance_batch_launch", "批量创建独立实例", "基于平台镜像批量创建一台或多台独立靶机实例。", "single_instances", "write", ["module.range.access","range.instance.create"], RANGE_AUTHOR_ROLES),
  tool("single_instance_destroy", "销毁独立实例", "提交指定独立实例的回收销毁任务。", "single_instances", "destructive", ["module.range.access","range.instance.destroy"], RANGE_AUTHOR_ROLES),
  tool("single_instance_batch_destroy", "销毁独立实例批次", "回收指定批次中的全部独立实例资源。", "single_instances", "destructive", ["module.range.access","range.instance.destroy"], RANGE_AUTHOR_ROLES),
  tool("single_instance_retry", "重试独立实例任务", "重试创建或销毁失败的独立实例任务。", "single_instances", "write", ["module.range.access","range.instance.control"], RANGE_AUTHOR_ROLES),
  tool("single_instance_reboot", "重启独立实例", "向运行中的独立实例提交重启指令。", "single_instances", "destructive", ["module.range.access","range.instance.control"], RANGE_AUTHOR_ROLES),
  tool("single_instance_open_vnc", "打开独立实例 VNC", "获取独立实例的临时 VNC 控制台访问地址。", "single_instances", "write", ["module.range.access","range.instance.read","range.credentials.read"], RANGE_AUTHOR_ROLES),
  tool("single_instance_pack_image", "打包独立实例镜像", "将独立实例打包保存为新的私有平台镜像。", "single_instances", "write", ["module.range.access","range.instance.control","range.image.write"], RANGE_AUTHOR_ROLES),
  tool("single_instance_batch_export_csv", "导出独立实例凭据 CSV", "导出指定独立实例批次的地址与登录凭据 CSV。", "single_instances", "read", ["module.range.access","range.instance.read","range.credentials.read"], RANGE_AUTHOR_ROLES),
  // 编排实例与任务
  tool("range_instance_list", "查询编排实例", "查询当前或历史编排靶场实例列表。", "ranges", "read", ["module.range.access","range.orchestration.read"], RANGE_VIEW_ROLES),
  tool("range_instance_get", "获取编排实例详情", "查询编排靶场实例的状态、拓扑与网络诊断摘要。", "ranges", "read", ["module.range.access","range.orchestration.read"], RANGE_VIEW_ROLES),
  tool("range_instance_get_access", "获取编排实例访问入口", "获取编排靶场的公网入口与运行凭据。", "ranges", "read", ["module.range.access","range.orchestration.read","range.credentials.read"], RANGE_AUTHOR_ROLES),
  tool("range_instance_launch", "启动编排实例", "基于可见靶场模板启动一整套编排靶场环境。", "ranges", "write", ["module.range.access","range.orchestration.create"], RANGE_AUTHOR_ROLES),
  tool("range_instance_topology_save", "保存编排实例变更", "将修改后的运行拓扑保存为编排实例草稿。", "ranges", "write", ["module.range.access","range.orchestration.write"], RANGE_AUTHOR_ROLES),
  tool("range_instance_topology_discard", "放弃编排实例草稿", "放弃指定版本的已保存编排实例拓扑草稿。", "ranges", "destructive", ["module.range.access","range.orchestration.write"], RANGE_AUTHOR_ROLES),
  tool("range_instance_topology_preview", "预览编排实例变更", "预览已保存草稿的主机、网络与入口变更差异。", "ranges", "read", ["module.range.access","range.orchestration.read"], RANGE_VIEW_ROLES),
  tool("range_instance_topology_apply", "应用已预览的编排实例变更", "将已预览确认的拓扑变更应用到运行中的云端靶场。", "ranges", "destructive", ["module.range.access","range.orchestration.write","range.orchestration.control"], RANGE_AUTHOR_ROLES),
  tool("range_instance_save_as_template", "另存实例草稿为新编排拓扑", "将已保存的实例草稿另存为新的私有靶场模板。", "ranges", "write", ["module.range.access","range.orchestration.read","range.template.write"], RANGE_AUTHOR_ROLES),
  tool("range_instance_sync_template", "同步已保存草稿到来源模板", "将编排实例草稿同步写回来源靶场模板。", "ranges", "destructive", ["module.range.access","range.orchestration.write","range.template.write"], RANGE_AUTHOR_ROLES),
  tool("range_instance_retry", "重试编排实例任务", "重试创建或销毁失败的编排靶场任务。", "ranges", "write", ["module.range.access","range.orchestration.control"], RANGE_VIEW_ROLES),
  tool("range_instance_node_start", "开机编排节点", "启动编排实例中的指定主机节点。", "ranges", "write", ["module.range.access","range.orchestration.control"], RANGE_VIEW_ROLES),
  tool("range_instance_node_stop", "关机编排节点", "关闭编排实例中的指定主机节点。", "ranges", "destructive", ["module.range.access","range.orchestration.control"], RANGE_VIEW_ROLES),
  tool("range_instance_node_reboot", "重启编排节点", "重启编排实例中的指定主机节点。", "ranges", "destructive", ["module.range.access","range.orchestration.control"], RANGE_VIEW_ROLES),
  tool("range_instance_node_reset_preview", "核验编排节点系统盘重置", "只读核验编排节点（阿里云 ECS / OpenStack 云主机）系统盘重置范围并返回计划摘要。", "ranges", "read", ["module.range.access","range.orchestration.read"], RANGE_VIEW_ROLES),
  tool("range_instance_node_reset", "重置编排节点系统盘", "将编排节点（阿里云 ECS / OpenStack Nova rebuild）系统盘恢复到原镜像初始状态。", "ranges", "destructive", ["module.range.access","range.orchestration.control"], RANGE_VIEW_ROLES),
  tool("range_instance_node_verify_dns", "核验编排节点 DNS", "读取 Windows 节点实际 DNS 并核验域控 SRV 记录。", "ranges", "write", ["module.range.access","range.orchestration.control"], RANGE_VIEW_ROLES),
  tool("range_instance_node_apply_dns", "重新下发编排节点 DNS", "将部署拓扑中的 DNS 重新下发到指定节点网卡。", "ranges", "destructive", ["module.range.access","range.orchestration.control"], RANGE_VIEW_ROLES),
  tool("range_instance_node_open_vnc", "打开编排节点 VNC", "获取编排实例中指定节点的临时 VNC 地址。", "ranges", "write", ["module.range.access","range.orchestration.read","range.credentials.read"], RANGE_AUTHOR_ROLES),
  tool("range_instance_node_pack_image", "打包编排节点镜像", "将编排实例指定节点打包为新的私有平台镜像。", "ranges", "write", ["module.range.access","range.orchestration.control","range.image.write"], RANGE_AUTHOR_ROLES),
  tool("range_instance_delegated_nodes", "查看受托编排节点", "查询授权空间内受托编排实例的节点状态与可执行动作。", "ranges", "read", ["module.range.access","range.orchestration.read","range.orchestration.read_all","range.orchestration.control"], RANGE_DELEGATED_ROLES),
  tool("range_instance_delegated_node_power", "受托启停或重启编排节点", "按委派权限对授权空间内编排节点执行启停或重启。", "ranges", "destructive", ["module.range.access","range.orchestration.read","range.orchestration.read_all","range.orchestration.control"], RANGE_DELEGATED_ROLES),
  tool("range_instance_delegated_release", "受托回收整套编排", "按委派权限回收授权空间内的私人或班级编排实例。", "ranges", "destructive", ["module.range.access","range.orchestration.read","range.orchestration.read_all","range.orchestration.destroy"], ADMIN_ONLY),
  tool("range_instance_destroy", "销毁编排实例", "提交整套编排靶场实例的回收销毁任务。", "ranges", "destructive", ["module.range.access","range.orchestration.destroy"], RANGE_AUTHOR_ROLES),
  tool("provision_job_get", "查询开通任务", "查询异步开通、更新、销毁或镜像打包任务进度与证据。", "ranges", "read", ["module.range.access","range.job.read"], RANGE_AUTHOR_ROLES),
  // 教学与考核
  tool("teaching_class_list", "查询教学班级", "查询当前账号有权限查看的教学班级列表与到期状态。", "teaching", "read", ["module.teaching.access","teaching.class.read"], TEACHING_ROLES),
  tool("teaching_learner_list", "查询班级学员", "按班级或关键词查询所管班级的学员名单与状态。", "teaching", "read", ["module.teaching.access","teaching.class.read"], TEACHING_ROLES),
  tool("teaching_question_list", "查询教学题库", "按关键词、题型或可见性查询可用教学题目列表。", "teaching", "read", ["module.teaching.access","teaching.question.read"], TEACHING_ROLES),
  tool("teaching_paper_list", "查询教学试卷", "查询当前可见的教学试卷列表与版本信息。", "teaching", "read", ["module.teaching.access","teaching.paper.read"], TEACHING_ROLES),
  tool("teaching_task_list", "查询班级考核任务", "查询所管班级的考核与练习任务列表及发布状态。", "teaching", "read", ["module.teaching.access","teaching.task.read"], TEACHING_ROLES),
  tool("teaching_instance_list", "查询教学学员实例", "查询所管班级的学员单机或编排实训环境列表。", "teaching", "read", ["module.teaching.access","teaching.instance.read"], TEACHING_ROLES),
  // 账单与巡检
  tool("billing_entry_list", "查询账目与出账分类", "按视图、用户和账期只读查询空间资源账目列表。", "billing_patrol", "read", ["platform.settings.manage"], ADMIN_ONLY, true),
  tool("billing_entry_get", "查询账目明细与操作历史", "查询指定账目的资源组成、官方费用与操作历史。", "billing_patrol", "read", ["platform.settings.manage"], ADMIN_ONLY, true),
  tool("billing_monthly_diagnose", "只读核对资源月账", "按资源台账核对原云账号的官方分账月账明细。", "billing_patrol", "read", ["platform.settings.manage"], ADMIN_ONLY, true),
  tool("billing_oss_bucket_binding_list", "查询阿里云专用 OSS 桶费用归属", "查询当前空间的专用 OSS 导入桶费用归属声明。", "billing_patrol", "read", ["platform.settings.manage"], ADMIN_ONLY, true),
  tool("billing_oss_bucket_bind", "登记阿里云平台专用 OSS 桶费用归属", "声明指定阿里云 OSS 桶专供平台使用并记录生效时间。", "billing_patrol", "write", ["platform.settings.manage"], ADMIN_ONLY, true),
  tool("billing_oss_bucket_create", "创建阿里云平台专用 OSS 导入桶", "为当前阿里云账号创建平台专用的私有导入存储桶。", "billing_patrol", "write", ["platform.settings.manage"], ADMIN_ONLY, true),
  tool("billing_oss_bucket_binding_end", "结束阿里云专用 OSS 桶费用归属", "结束指定专用 OSS 桶的平台费用归属声明。", "billing_patrol", "write", ["platform.settings.manage"], ADMIN_ONLY, true),
  tool("billing_summary_get", "查询账单费用汇总", "查询统计窗口内的平台与用户费用汇总概览。", "billing_patrol", "read", ["platform.settings.manage"], ADMIN_ONLY, true),
  tool("billing_user_list", "查询用户费用汇总", "分页查询各平台用户在统计窗口内的费用汇总。", "billing_patrol", "read", ["platform.settings.manage"], ADMIN_ONLY, true),
  tool("billing_user_summary_get", "查询单个用户费用汇总", "查询指定用户在统计窗口内的费用与启动次数汇总。", "billing_patrol", "read", ["platform.settings.manage"], ADMIN_ONLY, true),
  tool("billing_user_group_list", "查询用户启动费用分组", "按用户与窗口查询实例启动维度的费用分组明细。", "billing_patrol", "read", ["platform.settings.manage"], ADMIN_ONLY, true),
  tool("billing_platform_group_list", "查询平台费用分组", "查询平台归属资源的费用分组列表。", "billing_patrol", "read", ["platform.settings.manage"], ADMIN_ONLY, true),
  tool("billing_user_item_list", "查询用户费用明细", "查询指定用户在统计窗口内的云资源账单条目。", "billing_patrol", "read", ["platform.settings.manage"], ADMIN_ONLY, true),
  tool("billing_platform_item_list", "查询平台费用明细", "查询平台归属资源在统计窗口内的账单条目。", "billing_patrol", "read", ["platform.settings.manage"], ADMIN_ONLY, true),
  tool("billing_anomaly_list", "查询账单异常", "查询未能完成归属分配的平台资源异常账单记录。", "billing_patrol", "read", ["platform.settings.manage"], ADMIN_ONLY, true),
  tool("billing_sync", "同步账单数据", "按账期从云厂商 BSS 接口刷新当前空间账单数据。", "billing_patrol", "write", ["platform.settings.manage"], ADMIN_ONLY, true),
  tool("billing_export_platform_csv", "导出平台费用 CSV", "导出统计窗口内的平台费用汇总 CSV 文件。", "billing_patrol", "read", ["platform.settings.manage"], ADMIN_ONLY, true),
  tool("billing_export_users_csv", "导出用户费用 CSV", "导出统计窗口内的全部用户费用汇总 CSV 文件。", "billing_patrol", "read", ["platform.settings.manage"], ADMIN_ONLY, true),
  tool("billing_export_user_csv", "导出单个用户费用 CSV", "导出指定用户在统计窗口内的费用条目 CSV 文件。", "billing_patrol", "read", ["platform.settings.manage"], ADMIN_ONLY, true),
  tool("openstack_pricing_get", "查看 OpenStack 内部估算价格表", "只读查看当前 OpenStack 工作空间的生效单价与历史价格版本。", "billing_patrol", "read", ["platform.settings.manage"], ADMIN_ONLY, true),
  tool("resource_patrol_get", "查询后台资源巡检目标", "查询后台资源巡检跟随的管理员账号与扫描状态。", "billing_patrol", "read", ["platform.settings.manage"], ADMIN_ONLY, true),
  tool("resource_patrol_manager_set", "指定后台巡检跟随的超管", "指定后台定时巡检跟随的管理员账号与工作空间。", "billing_patrol", "write", ["platform.settings.manage"], ADMIN_ONLY, true),
  tool("resource_alert_list", "查询当前账号资源告警", "查询当前工作空间内发现的平台残留云资源告警。", "billing_patrol", "read", ["platform.settings.manage"], ADMIN_ONLY, true),
  tool("resource_alert_reclaim_preview", "预览残留资源回收清单", "核验资源告警关联的剩余云资源清单与计划摘要。", "billing_patrol", "read", ["platform.settings.manage"], ADMIN_ONLY, true),
  tool("resource_alert_reclaim", "确认回收准确残留资源", "按已预览的计划摘要提交残留云资源回收作业。", "billing_patrol", "destructive", ["platform.settings.manage"], ADMIN_ONLY, true),
] as const;

export const MCP_TOOL_CATALOG_BY_NAME: ReadonlyMap<string, McpToolCatalogEntry> = new Map(
  MCP_TOOL_CATALOG.map((entry) => [entry.name, entry]),
);

export function getMcpToolCatalogEntry(name: string): McpToolCatalogEntry | undefined {
  return MCP_TOOL_CATALOG_BY_NAME.get(name);
}

export function getActiveMcpToolCatalog(authMode?: string): readonly McpToolCatalogEntry[] {
  return authMode === 'keycloak'
    ? MCP_TOOL_CATALOG.filter((entry) => !entry.legacyAuthOnly)
    : MCP_TOOL_CATALOG;
}

export function renderMcpAgentPrompt(
  template: string | null | undefined,
  options: { mcpUrl: string; roleLabel?: string; usableToolCount?: number },
): string {
  const source = template && template.trim().length > 0 ? template.trim() : DEFAULT_MCP_AGENT_PROMPT;
  return source
    .replaceAll('{{mcpUrl}}', options.mcpUrl)
    .replaceAll('{{roleLabel}}', options.roleLabel ?? '')
    .replaceAll('{{usableToolCount}}', options.usableToolCount !== undefined ? String(options.usableToolCount) : '');
}

export interface McpToolAccessContext {
  isPlatformManager?: boolean;
  rbacMode?: 'off' | 'shadow' | 'enforce';
  role?: 'admin' | 'user';
  permissions?: ReadonlySet<string> | readonly string[] | null;
}

export function canAccessMcpTool(
  entry: McpToolCatalogEntry,
  context: McpToolAccessContext,
): boolean {
  if (context.rbacMode === 'enforce') {
    if (context.permissions) {
      if (entry.adminOnly && context.isPlatformManager !== true) return false;
      const permSet = context.permissions instanceof Set ? context.permissions : new Set(context.permissions);
      return entry.requiredPermissions.every((permission) => permSet.has(permission));
    }
    return context.isPlatformManager === true;
  }
  if (entry.group === 'teaching') return false;
  if (entry.adminOnly) return context.isPlatformManager === true || context.role === 'admin';
  return true;
}

export interface McpToolSchemaLeafExtra {
  description?: string;
  requiredScopes?: readonly string[];
  parameters?: Record<string, unknown>;
  constraints?: Record<string, unknown>;
  useWhen?: string;
  avoidWhen?: string;
}

export interface McpToolSchemaQueryOptions {
  target?: string;
  compact?: boolean;
  fields?: readonly string[];
  includeAllForAudit?: boolean;
  authMode?: string;
  allowedToolNames?: ReadonlySet<string>;
  runtimeDetailsByName?: ReadonlyMap<string, McpToolSchemaLeafExtra>;
}

const COMPACT_LEAF_FIELDS = [
  'name', 'title', 'domain', 'skill', 'description', 'requiredScope', 'effect', 'risk',
  'confirmation', 'workspaceScoped', 'annotations', 'parameters', 'constraints', 'useWhen', 'avoidWhen',
] as const;

function editDistance(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (!m) return n;
  if (!n) return m;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const curr = [i];
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + cost);
    }
    prev = curr;
  }
  return prev[n]!;
}

export function suggestSimilarTools(
  unknownName: string,
  limit = 5,
  authMode?: string,
  allowedToolNames?: ReadonlySet<string>,
): string[] {
  const query = unknownName.trim().toLowerCase();
  if (!query) return [];
  const queryTokens = new Set(query.split(/[_\s-]+/).filter(Boolean));
  return getActiveMcpToolCatalog(authMode)
    .filter((entry) => !allowedToolNames || allowedToolNames.has(entry.name))
    .map((entry) => {
      const name = entry.name.toLowerCase();
      const tokens = name.split('_');
      const shared = tokens.filter((t) => queryTokens.has(t)).length;
      const prefixBonus = name.startsWith(query) || query.startsWith(name) ? 4 : name.includes(query) ? 2 : 0;
      const dist = editDistance(query, name);
      const score = shared * 3 + prefixBonus - dist * 0.35;
      return { name: entry.name, score, dist, shared, prefixBonus };
    })
    .filter((item) => item.shared > 0 || item.prefixBonus > 0 || item.dist <= Math.max(3, Math.floor(query.length * 0.4)))
    .sort((a, b) => b.score - a.score || a.dist - b.dist || a.name.localeCompare(b.name))
    .slice(0, limit)
    .map((item) => item.name);
}

function summarizeEntry(entry: McpToolCatalogEntry) {
  return {
    name: entry.name,
    title: entry.title,
    summary: entry.description,
    group: entry.group,
    domain: entry.domain,
    skill: entry.skill,
    effect: entry.effect,
    risk: entry.risk,
    confirmation: entry.confirmation,
    workspaceScoped: entry.workspaceScoped,
  };
}

function buildLeafContract(
  entry: McpToolCatalogEntry,
  compact: boolean,
  fields?: readonly string[],
  extra?: McpToolSchemaLeafExtra,
): Record<string, unknown> {
  const full: Record<string, unknown> = {
    name: entry.name,
    title: entry.title,
    domain: entry.domain,
    skill: entry.skill,
    group: entry.group,
    description: extra?.description ?? entry.description,
    requiredScope: extra?.requiredScopes ?? [],
    requiredPermissions: entry.requiredPermissions,
    roleLabels: entry.roleLabels,
    adminOnly: entry.adminOnly,
    effect: entry.effect,
    risk: entry.risk,
    confirmation: entry.confirmation,
    workspaceScoped: entry.workspaceScoped,
    annotations: entry.annotations,
    parameters: extra?.parameters ?? {},
    constraints: extra?.constraints ?? {},
    useWhen: extra?.useWhen ?? entry.description,
    avoidWhen: extra?.avoidWhen ?? (entry.confirmation === 'user_required'
      ? '未经用户明确确认、或目标 ID/作用域尚未核验时禁止直接调用。'
      : '目标对象未通过真实返回值确认前禁止猜测参数调用。'),
  };
  const base = compact
    ? Object.fromEntries(COMPACT_LEAF_FIELDS.map((key) => [key, full[key]]))
    : full;
  if (fields && fields.length > 0) {
    const allowed = new Set(fields.map((f) => f.trim()).filter(Boolean));
    allowed.add('name');
    return Object.fromEntries(Object.entries(base).filter(([key]) => allowed.has(key)));
  }
  return base;
}

export function queryMcpToolSchema(options: McpToolSchemaQueryOptions = {}) {
  const activeCatalog = getActiveMcpToolCatalog(options.authMode);
  const catalog = options.allowedToolNames
    ? activeCatalog.filter((entry) => options.allowedToolNames!.has(entry.name))
    : activeCatalog;
  const compact = options.compact === true;
  const target = options.target?.trim() ?? '';

  if (options.includeAllForAudit) {
    return {
      level: 'all' as const,
      auditOnly: true as const,
      totalTools: catalog.length,
      tools: catalog.map((entry) =>
        buildLeafContract(entry, compact, options.fields, options.runtimeDetailsByName?.get(entry.name)),
      ),
    };
  }

  if (target === '--all' || target === '*' || target === 'all') {
    return {
      level: 'error' as const,
      code: 'ALL_SCHEMA_AUDIT_ONLY' as const,
      message: '禁止在常规业务任务中全量拉取所有工具 Schema；请按 domains -> domain -> group -> leaf 渐进查询，或仅在审计时显式传 includeAllForAudit: true。',
    };
  }

  // Level 1: domains overview
  if (!target) {
    return {
      level: 'domains' as const,
      totalTools: catalog.length,
      domains: MCP_TOOL_DOMAINS.map((meta) => {
        const items = catalog.filter((entry) => entry.domain === meta.id);
        return {
          domain: meta.id,
          skill: meta.skill,
          label: meta.label,
          summary: meta.summary,
          toolCount: items.length,
          groups: [...new Set(items.map((item) => item.group))],
        };
      }).filter((d) => !options.allowedToolNames || d.toolCount > 0),
    };
  }

  const normalized = target.toLowerCase();

  // Level 2: exact domain or skill id
  const domainMeta = MCP_TOOL_DOMAINS.find((d) => d.id === normalized || d.skill === normalized);
  if (domainMeta) {
    const items = catalog.filter((entry) => entry.domain === domainMeta.id);
    if (options.allowedToolNames && items.length === 0) {
      return {
        level: 'not_found' as const,
        code: 'UNKNOWN_SCHEMA_TARGET' as const,
        target,
        message: `未找到当前会话权限内可访问的领域：${target}`,
        suggestions: [],
      };
    }
    return {
      level: 'domain' as const,
      domain: domainMeta.id,
      skill: domainMeta.skill,
      label: domainMeta.label,
      summary: domainMeta.summary,
      toolCount: items.length,
      tools: items.map(summarizeEntry),
    };
  }

  // Level 4: exact tool leaf
  const exactTool = catalog.find((entry) => entry.name === target);
  if (exactTool) {
    return {
      level: 'leaf' as const,
      tool: buildLeafContract(exactTool, compact, options.fields, options.runtimeDetailsByName?.get(exactTool.name)),
    };
  }

  // Level 3: group id or prefix match
  const groupMatches = catalog.filter(
    (entry) => entry.group === normalized || entry.name.startsWith(`${normalized}_`) || entry.name.startsWith(normalized),
  );
  if (groupMatches.length > 0) {
    return {
      level: 'group' as const,
      query: target,
      matchCount: groupMatches.length,
      tools: groupMatches.map(summarizeEntry),
    };
  }

  return {
    level: 'not_found' as const,
    code: 'UNKNOWN_SCHEMA_TARGET' as const,
    target,
    message: `未找到匹配的领域、分组或工具：${target}`,
    suggestions: suggestSimilarTools(target, 5, options.authMode, options.allowedToolNames),
  };
}
