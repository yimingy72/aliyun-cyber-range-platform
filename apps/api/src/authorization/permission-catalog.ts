export const PERMISSIONS = {
  'module.workbench.access': '进入工作台',
  'module.range.access': '进入靶场',
  'module.teaching.access': '进入教学管理',
  'module.assessment.access': '进入学习中心',
  'learning.task.participate': '参加考核并查看本人成绩',
  'teaching.question.read': '查看教学题库',
  'teaching.template.use': '使用同空间公开教学编排模板',
  'teaching.image.use': '使用同空间公开教学镜像',
  'teaching.question.manage': '创建和管理教学题目',
  'teaching.paper.read': '查看教学试卷',
  'teaching.paper.manage': '创建和管理教学试卷',
  'teaching.billing.read': '查看固定空间的教学费用',
  'teaching.instance.read': '查看所管班级的学员实例',
  'teaching.instance.topology_read': '查看所管班级的运行拓扑和 DNS 核对记录',
  'teaching.instance.read_credentials': '逐台查看本班任务靶机的登录密码',
  'teaching.instance.open_vnc': '打开本班任务靶机的 VNC 控制台',
  'teaching.instance.export_credentials': '导出本班任务的学员靶机凭据',
  'teaching.instance.node_reset': '重置所管班级原编排节点的系统盘',
  'teaching.instance.rebuild': '按原题重建所管班级的学员环境',
  'teaching.instance.topology_write': '维护所管班级的运行拓扑草稿',
  'teaching.instance.reboot': '重启所管班级的学员单机',
  'teaching.instance.power': '停机或恢复所管班级的学员单机',
  'teaching.instance.node_power': '开机、停机或重启所管班级的编排节点',
  'teaching.instance.schedule': '预约或取消本班学员单机的启停',
  'teaching.instance.expiry': '调整本班学员单机的回收时间',
  'teaching.instance.release': '回收所管班级的学员实例',
  'teaching.task.read': '查看所管班级考核',
  'teaching.task.manage': '安排和发布本班考核',
  'teaching.grade.read': '查看本班考核成绩',
  'teaching.grade.publish': '发布本班考核成绩',
  'account.self.read': '查看本人账号',
  'range.image.read': '查看已发布镜像',
  'range.image.private.read': '查看本人私有镜像',
  'range.image.write': '导入和编辑本人镜像',
  'range.image.publish': '发布和撤回镜像',
  'range.image.delete': '删除镜像（仍需所有权及来源校验）',
  'range.template.read': '查看已发布拓扑',
  'range.template.private.read': '查看本人私有拓扑',
  'range.template.write': '创建、复制和编辑本人拓扑',
  'range.template.publish': '发布和撤回拓扑',
  'range.template.delete': '删除拓扑',
  'range.instance.read': '查看本人单实例',
  'range.instance.read_all': '查看授权空间内全部单实例',
  'range.instance.create': '创建单实例',
  'range.instance.control': '启停、重启和改期单实例',
  'range.instance.reboot_all': '重启授权空间内他人的单实例',
  'range.instance.power_all': '节省停机或恢复授权空间内他人的单实例',
  'range.instance.lifecycle_verify_all': '核验授权空间内单机开通或回收失败的原始来源',
  'range.instance.power_verify_all': '核验授权空间内他人的单实例电源作业',
  'range.instance.schedule_all': '预约或取消授权空间内他人单实例的启停',
  'range.instance.expiry_all': '调整授权空间内他人单实例的回收时间',
  'range.instance.destroy': '销毁单实例',
  'range.instance.destroy_all': '回收授权空间内他人的单实例',
  'range.orchestration.read': '查看本人编排实例',
  'range.orchestration.read_all': '查看授权空间内全部编排实例',
  'range.orchestration.create': '创建编排实例',
  'range.orchestration.write': '修改编排实例拓扑',
  'range.orchestration.control': '操作编排实例节点和有效期',
  'range.orchestration.private_node_power_all': '启停或重启授权空间内他人的私人编排节点',
  'range.orchestration.class_node_power_all': '启停或重启授权空间内活动班级的编排节点（含题面隐藏节点）',
  'range.orchestration.private_destroy_all': '回收授权空间内他人的私人编排',
  'range.orchestration.class_destroy_all': '回收授权空间内活动班级的整套编排',
  'range.orchestration.destroy': '销毁编排实例',
  'range.credentials.class_read_all': '逐台查看授权空间内班级靶机的登录密码',
  'range.credentials.class_vnc_all': '打开授权空间内班级靶机的 VNC 控制台',
  'range.credentials.read': '读取实例凭据和远程控制台',
  'range.job.read': '查看本人资源任务',
  'platform.settings.manage': '管理基础配置',
  'platform.mcp.use': '查看与使用 MCP',
  'platform.mcp.manage': '管理 MCP 配置与开关',
  'iam.user.read': '查看账号',
  'iam.user.create_learner': '创建学员并加入所管班级',
  'iam.user.provision': '开通平台账号',
  'iam.role.assign': '授予角色',
  'iam.user.disable': '停用或启用账号',
  'teaching.learner.disable': '禁用本班普通学员账号',
  'teaching.learner.enable': '恢复本班教师停用的普通学员账号',
  'teaching.learner.password.read': '查看本班普通学员保存密码',
  'teaching.learner.reset_password': '重置本班普通学员密码',
  'teaching.learner.delete': '删除本班普通学员登录账号',
  'teaching.class.manage': '管理已绑定班级',
  'teaching.class.read': '查看已绑定班级',
  'teaching.class.scope_all': '管理固定范围内所有班级及学员',
  'teaching.teacher.manage': '管理固定范围内普通教师账号',
} as const;

export type PermissionKey = keyof typeof PERMISSIONS;

export const PRESET_ROLE_IDS = {
  platform_admin: 'role-platform-admin',
  teacher: 'role-teacher',
  teaching_admin: 'role-teaching-admin',
  range_author: 'role-range-author',
  range_admin: 'role-range-admin',
  learner: 'role-learner',
} as const;

export const ALL_PERMISSIONS: readonly PermissionKey[] = Object.keys(PERMISSIONS) as PermissionKey[];

const THEORY_TEACHING_PERMISSIONS = [
  'teaching.question.read', 'teaching.question.manage', 'teaching.image.use', 'teaching.template.use', 'teaching.paper.read', 'teaching.paper.manage',
  'teaching.instance.read', 'teaching.instance.reboot', 'teaching.instance.power', 'teaching.instance.node_power', 'teaching.instance.release', 'teaching.instance.schedule', 'teaching.instance.expiry',
  'teaching.task.read', 'teaching.task.manage', 'teaching.grade.read', 'teaching.grade.publish',
] as const satisfies readonly PermissionKey[];

// These operations concern only the learner's own account, participation and published results.
export const LEARNER_SELF_PERMISSIONS = ['account.self.read', 'module.assessment.access', 'learning.task.participate'] as const;

const TEACHER_PERMISSIONS = [
  'module.workbench.access', 'module.teaching.access', 'account.self.read', 'platform.mcp.use', 'iam.user.create_learner',
  'teaching.learner.disable', 'teaching.learner.enable', 'teaching.learner.password.read',
  'teaching.learner.reset_password', 'teaching.learner.delete', 'teaching.class.manage', 'teaching.class.read',
  ...THEORY_TEACHING_PERMISSIONS,
] as const satisfies readonly PermissionKey[];

export const PRESET_ROLES = {
  platform_admin: {
    name: '平台管理员',
    description: '平台账号、班级、基础配置和各模块管理',
    permissions: ALL_PERMISSIONS,
  },
  teacher: {
    name: '老师',
    description: '所绑定班级的教学管理',
    permissions: [...TEACHER_PERMISSIONS, 'teaching.instance.read_credentials', 'teaching.instance.open_vnc', 'teaching.instance.export_credentials', 'teaching.instance.topology_read',
      'teaching.instance.node_reset', 'teaching.instance.rebuild', 'teaching.instance.topology_write'] as const,
  },
  teaching_admin: {
    name: '教学管理员',
    description: '管理固定范围内的普通教师、班级和学员',
    permissions: [...TEACHER_PERMISSIONS, 'teaching.class.scope_all', 'teaching.teacher.manage'] as const,
  },
  range_admin: {
    name: '靶场管理员',
    description: '在授权云账号内查看实例、维护班级编排节点并协助学员连接靶机',
    permissions: ['module.workbench.access', 'module.range.access', 'account.self.read', 'platform.mcp.use',
      'range.instance.read', 'range.instance.read_all', 'range.orchestration.read', 'range.orchestration.read_all',
      'range.orchestration.control', 'range.orchestration.class_node_power_all',
      'range.credentials.class_read_all', 'range.credentials.class_vnc_all'] as const,
  },
  range_author: {
    name: '靶场制作者',
    description: '已授权工作空间内的既有靶场能力',
    permissions: ['module.workbench.access', 'module.range.access', 'account.self.read', 'platform.mcp.use',
      ...ALL_PERMISSIONS.filter((key) => key.startsWith('range.') && !key.endsWith('_all'))] as const,
  },
  learner: {
    name: '学员',
    description: '本人账号、参加考核和查看成绩',
    permissions: LEARNER_SELF_PERMISSIONS,
  },
} satisfies Record<string, { name: string; description: string; permissions: readonly PermissionKey[] }>;

export type PresetRoleKey = keyof typeof PRESET_ROLES;

export const WORKSPACE_SINGLE_REBOOT_PERMISSIONS = [
  'range.instance.read', 'range.instance.read_all', 'range.instance.control', 'range.instance.reboot_all',
] as const satisfies readonly PermissionKey[];

export const WORKSPACE_SINGLE_POWER_PERMISSIONS = [
  'range.instance.read', 'range.instance.read_all', 'range.instance.control', 'range.instance.power_all',
] as const satisfies readonly PermissionKey[];

export const WORKSPACE_SINGLE_POWER_VERIFY_PERMISSIONS = [
  'range.instance.read', 'range.instance.read_all', 'range.instance.control', 'range.instance.power_verify_all',
] as const satisfies readonly PermissionKey[];

export const WORKSPACE_SINGLE_LIFECYCLE_VERIFY_PERMISSIONS = [
  'range.instance.read', 'range.instance.read_all', 'range.job.read', 'range.instance.lifecycle_verify_all',
] as const satisfies readonly PermissionKey[];

export const WORKSPACE_SINGLE_TIMING_PERMISSIONS = {
  schedule: ['range.instance.read', 'range.instance.read_all', 'range.instance.control', 'range.instance.schedule_all'],
  expiry: ['range.instance.read', 'range.instance.read_all', 'range.instance.control', 'range.instance.expiry_all'],
} as const satisfies Record<string, readonly PermissionKey[]>;

export const WORKSPACE_SINGLE_RELEASE_PERMISSIONS = [
  'range.instance.read', 'range.instance.read_all', 'range.instance.destroy', 'range.instance.destroy_all',
] as const satisfies readonly PermissionKey[];

const CUSTOMIZABLE = new Set<PermissionKey>([
  'module.workbench.access',
  'module.range.access',
  'module.teaching.access',
  ...LEARNER_SELF_PERMISSIONS,
  ...THEORY_TEACHING_PERMISSIONS,
  'teaching.instance.read_credentials', 'teaching.instance.open_vnc', 'teaching.instance.export_credentials',
  'teaching.instance.topology_read',
  'teaching.instance.node_reset', 'teaching.instance.rebuild', 'teaching.instance.topology_write',
  'teaching.billing.read',
  ...ALL_PERMISSIONS.filter((key) => key.startsWith('range.')),
  'iam.user.read',
  'iam.user.create_learner',
  'teaching.learner.disable',
  'teaching.learner.enable',
  'teaching.learner.password.read',
  'teaching.learner.reset_password',
  'teaching.learner.delete',
  'teaching.class.manage',
  'teaching.class.read',
  'platform.mcp.use',
  'platform.mcp.manage',
]);

export type RbacMode = 'off' | 'shadow' | 'enforce';

export function platformRbacMode(): RbacMode {
  const value = process.env.PLATFORM_RBAC_MODE?.trim();
  return value === 'shadow' || value === 'enforce' ? value : 'off';
}

export function isPermission(value: string): value is PermissionKey {
  return Object.hasOwn(PERMISSIONS, value);
}

export function isPresetRole(value: string): value is PresetRoleKey {
  return Object.hasOwn(PRESET_ROLES, value);
}

export function customizablePermissions(values: readonly string[]) {
  return [...new Set(values.filter(isPermission).filter((permission) => CUSTOMIZABLE.has(permission)))];
}

export function effectivePermissions(roleKey: string, stored: readonly string[]): PermissionKey[] {
  if (isPresetRole(roleKey)) return [...PRESET_ROLES[roleKey].permissions];
  return customizablePermissions(stored);
}

export function roleHasPermission(roleKey: string, stored: readonly string[], permission: PermissionKey) {
  if (!isPresetRole(roleKey)) return CUSTOMIZABLE.has(permission) && stored.includes(permission);
  const permissions: readonly PermissionKey[] = PRESET_ROLES[roleKey].permissions;
  return permissions.includes(permission);
}
