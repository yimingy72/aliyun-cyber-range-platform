export const auditActionLabels: Record<string, string> = {
  platform_account_create: '创建账号', platform_account_adopt: '纳管身份', platform_account_update: '修改账号资料',
  platform_account_status: '更改账号状态', platform_account_disable: '停用账号', platform_account_enable: '启用账号',
  platform_account_password: '重设密码', platform_account_workspace_bind: '配置账号归属',
  platform_account_profile: '修改账号资料', platform_account_delete: '删除账号', platform_account_access_update: '调整账号角色与权限', platform_account_credential_claim: '领取本次凭据',
  platform_account_create_intent: '提交账号开通', platform_account_adopt_intent: '提交身份纳管',
  platform_account_profile_intent: '提交资料修改', platform_account_status_intent: '提交账号启停', platform_account_password_intent: '提交密码重设',
  platform_role_delete: '删除角色', platform_role_create: '创建角色', platform_role_update: '修改角色', platform_role_assign: '授予角色', platform_role_revoke: '撤销角色',
  platform_role_assignment_archive: '归档已撤销授权',
  teaching_learner_password_read: '查看学员账号密码', platform_account_password_read: '查看账号密码',
  teaching_import_passwords_read: '查看导入账号密码', teaching_import_passwords_download: '下载导入账号密码',
  identity_credential_claim: '领取本次凭据', identity_operation_retry: '重试身份操作',
  platform_account_operation_reconcile: '核对账号操作',
  teaching_class_create: '创建班级', teaching_class_update: '编辑班级', teaching_class_delete: '删除班级',
  teaching_class_workspace_bind: '确认班级归属', teaching_class_accounts_download: '导出班级账号',
  teaching_teacher_bind: '绑定任课老师', teaching_teacher_unbind: '解绑任课老师',
  teaching_learner_create: '创建学员账号', teaching_learner_create_intent: '提交学员开通', teaching_learner_create_reconcile: '核对学员开通',
  teaching_learner_transfer: '学员转班', teaching_learner_add: '添加学员到班级', teaching_learner_remove: '移除学员', teaching_learner_restore: '恢复学员', teaching_learner_rename: '重命名学员',
  teaching_learner_reset_password: '重置学员密码', teaching_learner_reset_password_intent: '提交学员密码重置',
  teaching_learner_reset_password_rejected: '拒绝学员密码重置', teaching_learner_password_reset_batch_intent: '提交批量密码重置',
  teaching_password_reset_batch_read: '查看批量重置密码', teaching_password_reset_batch_download: '下载批量重置密码',
  teaching_import_confirm: '确认导入名单', teaching_import_confirmation_registered: '提交名单导入',
  teaching_import_confirmation_rejected: '拒绝名单导入', teaching_import_retry: '重试导入名单', teaching_import_stop: '停止导入名单',
  teaching_import_credential_recovery_confirm: '确认恢复导入凭据', teaching_import_credential_recovery_intent: '提交导入凭据恢复',
  teaching_import_credential_recovery_retry: '重试恢复导入凭据', teaching_import_credentials_claim: '领取导入凭据', teaching_learner_credential_claim: '领取学员凭据',
  teaching_paper_create: '创建试卷', teaching_paper_update: '编辑试卷', teaching_paper_copy: '复制试卷', teaching_paper_delete: '删除试卷',
  teaching_question_create: '创建题目', teaching_question_update: '编辑题目', teaching_question_copy: '复制题目', teaching_question_delete: '删除题目',
  teaching_question_visibility_update: '修改题目公开状态', teaching_paper_visibility_update: '修改试卷公开状态',
  theory_assessment_create: '创建班级任务', theory_assessment_update_draft: '编辑班级任务草稿', theory_assessment_update_published: '更新已发布任务', theory_assessment_publish: '发布班级任务',
  theory_assessment_revoke_participant: '撤销任务参与资格', theory_assessment_publish_results: '发布历史成绩',
  mcp_server_toggle: '开关 MCP 服务', mcp_tools_update: '调整 MCP 工具开关', mcp_agent_prompt_update: '更新 MCP 引导语', mcp_config_update: '更新 MCP 配置',
};
export function auditActionLabel(action: string) { return auditActionLabels[action] ?? action; }

const accountTimeFormatter = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric',
  month: 'numeric',
  day: 'numeric',
  hour: 'numeric',
  minute: 'numeric',
  second: 'numeric',
  hour12: false,
});

export function formatAccountTime(value?: string | null) {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '—' : accountTimeFormatter.format(date);
}
