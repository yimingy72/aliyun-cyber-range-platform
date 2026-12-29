'use client';

import type React from 'react';
import { Button } from '@/components/ui/button';
import type { RangeTemplateView, Scenario } from '@/lib/admin-types';
import type { RangeLaunchBatchRequest } from '@/lib/range-launch-batch';
import { TemplateMetadataDialog } from './resource-metadata-dialogs';
import type { AdminDataColumn } from './shared/admin-data-table';
import { AdminDialog } from './shared/admin-dialog';
import { AdminNotice } from './shared/admin-notice';
import { AdminRouteLink } from './shared/admin-route-link';
import { ConfirmActionDialog } from './shared/confirm-action-dialog';
import { AdminTextField } from './shared/form-fields';
import { RangeInstanceCreateDialog } from './shared/range-instance-create-dialog';

export type TemplateDraft = { name: string; description: string };
export type LaunchInstanceDraft = { usePublishedVersion?: boolean; templateId: string; templateName: string; name: string; expiresAt: string; quantity: string };
export type TemplateConfirmState = { type: 'delete'; template: Scenario } | null;

export const EMPTY_TEMPLATE_DRAFT: TemplateDraft = { name: '', description: '' };
export const EMPTY_LAUNCH_INSTANCE_DRAFT: LaunchInstanceDraft = { templateId: '', templateName: '', name: '', expiresAt: '', quantity: '1' };

export const TEMPLATE_COLUMNS: readonly AdminDataColumn[] = [
  { id: 'template', label: '拓扑名称', priority: 'primary', width: '22%', minWidth: '10rem' },
  { id: 'topology', label: '拓扑概览', priority: 'secondary', width: '17%', minWidth: '10.5rem' },
  { id: 'description', label: '拓扑描述', priority: 'detail', width: '29%', minWidth: '12rem' },
  { id: 'creator', label: '创建人', priority: 'tertiary', width: '10%', minWidth: '6.5rem' },
  { id: 'status', label: '状态', priority: 'secondary', width: '8%', minWidth: '5.5rem' },
  { id: 'actions', label: '操作', priority: 'primary', width: '14%', minWidth: '9.5rem' },
];

export const readTemplateView = (value: string | null): RangeTemplateView => (value === 'mine' ? 'mine' : 'platform');
export const matchesLaunchTarget = (request: RangeLaunchBatchRequest, target: Pick<LaunchInstanceDraft, 'templateId' | 'usePublishedVersion'>) =>
  request.payload.templateId === target.templateId && Boolean(request.payload.usePublishedVersion) === Boolean(target.usePublishedVersion);

export function readNodeCount(scenario: Scenario) {
  if (typeof scenario.nodeCount === 'number') return scenario.nodeCount;
  const g = scenario.topologyGraph;
  return g && typeof g === 'object' && 'nodes' in g && Array.isArray(g.nodes) ? g.nodes.length : 0;
}
export const readZoneCount = (s: Scenario) => (typeof s.zoneCount === 'number' ? s.zoneCount : Array.isArray(s.topologySpec?.networkZones) ? s.topologySpec.networkZones.length : 0);
export const readHostCount = (s: Scenario) => (typeof s.hostCount === 'number' ? s.hostCount : Array.isArray(s.topologySpec?.hosts) ? s.topologySpec.hosts.length : 0);
export const getScenarioDisplayName = (s: Scenario) => s.name?.trim() || s.slug;
export const getScenarioDescription = (s: Scenario) => (s as Scenario & { description?: string | null }).description?.trim() || '暂无描述';
export const buildRangeInstanceName = (t: Scenario) => `${getScenarioDisplayName(t)} 实例`;
export const isPublishedScenario = (s: Scenario) => s.status === 'published';
export const upsertScenario = (items: Scenario[], next: Scenario) => (items.some((s) => s.id === next.id) ? items.map((s) => (s.id === next.id ? next : s)) : [next, ...items]);
export const removeScenario = (items: Scenario[], id: string) => items.filter((s) => s.id !== id);
export const templateCreator = (t: Scenario) => t.createdBy?.trim() || '未记录';

type TemplatesScreenDialogsProps = {
  isPageActive: boolean;
  isSubmitting: boolean;
  actionErrorMessage: string | null;
  isCreateDialogOpen: boolean;
  createNameRef: React.RefObject<HTMLInputElement | null>;
  createDraft: TemplateDraft;
  onCreateDraftChange: (updater: (prev: TemplateDraft) => TemplateDraft) => void;
  onCloseCreate: () => void;
  onConfirmCreate: () => void;
  editingTemplate: Scenario | null;
  editingTemplateId: string | null;
  editDraft: TemplateDraft;
  onEditDraftChange: (draft: TemplateDraft) => void;
  onCloseEdit: () => void;
  onSaveEdit: (id: string) => void;
  launchConflict: RangeLaunchBatchRequest | null;
  originalLaunchHref: (req: RangeLaunchBatchRequest) => string;
  onCloseLaunchConflict: () => void;
  launchDraft: LaunchInstanceDraft;
  launchNameRef: React.RefObject<HTMLInputElement | null>;
  canLaunchRange: boolean;
  canReplayLaunch: boolean;
  launchAcceptedCount: number;
  onLaunchDraftChange: (updater: (prev: LaunchInstanceDraft) => LaunchInstanceDraft) => void;
  onCloseLaunch: () => void;
  onConfirmLaunch: () => void;
  confirmState: TemplateConfirmState;
  onCloseConfirm: () => void;
  onConfirmDelete: (id: string) => void;
};

export function TemplatesScreenDialogs(props: TemplatesScreenDialogsProps) {
  const { isPageActive, isSubmitting, actionErrorMessage, createDraft, editingTemplate, launchConflict, launchDraft, confirmState } = props;
  return (
    <>
      <AdminDialog
        size="compact"
        returnFocusId="range-create-template"
        initialFocusRef={props.createNameRef}
        open={isPageActive && props.isCreateDialogOpen}
        pending={isSubmitting}
        title="新建拓扑"
        onOpenChange={(open) => { if (!open) props.onCloseCreate(); }}
        footer={
          <>
            <Button disabled={isSubmitting} type="button" variant="outline" onClick={props.onCloseCreate}>取消</Button>
            <Button disabled={isSubmitting} type="button" onClick={props.onConfirmCreate}>创建并进入编排</Button>
          </>
        }
      >
        <div className="grid gap-3">
          {actionErrorMessage ? <AdminNotice tone="error">{actionErrorMessage}</AdminNotice> : null}
          <AdminTextField id="create-template-name" label="拓扑名称" inputRef={props.createNameRef} value={createDraft.name} onChange={(name) => props.onCreateDraftChange((p) => ({ ...p, name }))} />
          <AdminTextField id="create-template-description" label="拓扑描述" value={createDraft.description} onChange={(description) => props.onCreateDraftChange((p) => ({ ...p, description }))} />
        </div>
      </AdminDialog>

      {isPageActive && editingTemplate ? (
        <TemplateMetadataDialog
          draft={props.editDraft}
          onChange={props.onEditDraftChange}
          error={actionErrorMessage}
          returnFocusId={`range-edit-template-menu-${props.editingTemplateId}`}
          pending={isSubmitting}
          onClose={props.onCloseEdit}
          onSave={() => props.onSaveEdit(editingTemplate.id)}
        />
      ) : null}

      {launchConflict && isPageActive ? (
        <AdminDialog
          open
          size="compact"
          title="原创建请求待核验"
          onOpenChange={(open) => { if (!open) props.onCloseLaunchConflict(); }}
          footer={
            <>
              <Button type="button" variant="outline" onClick={props.onCloseLaunchConflict}>取消</Button>
              <Button asChild><AdminRouteLink href={props.originalLaunchHref(launchConflict)}>返回原拓扑核验</AdminRouteLink></Button>
            </>
          }
        >
          <p className="text-sm">「{launchConflict.templateName || launchConflict.payload.templateId}」创建结果待确认，请在{launchConflict.payload.usePublishedVersion ? '平台发布版' : '我的拓扑'}查看原请求。</p>
        </AdminDialog>
      ) : null}

      <RangeInstanceCreateDialog
        title="创建实例"
        confirmLabel="确认创建"
        initialFocusRef={props.launchNameRef}
        open={isPageActive && Boolean(launchDraft.templateId)}
        pending={isSubmitting}
        canCreate={props.canLaunchRange}
        canReplay={props.canReplayLaunch}
        onOpenChange={(open) => { if (!open) props.onCloseLaunch(); }}
        onConfirm={props.onConfirmLaunch}
        name={launchDraft.name}
        expiresAt={launchDraft.expiresAt}
        quantity={launchDraft.quantity}
        acceptedCount={props.launchAcceptedCount}
        onQuantityChange={(quantity) => props.onLaunchDraftChange((p) => ({ ...p, quantity }))}
        onNameChange={(name) => props.onLaunchDraftChange((p) => ({ ...p, name }))}
        onExpiryChange={(expiresAt) => props.onLaunchDraftChange((p) => ({ ...p, expiresAt }))}
        error={actionErrorMessage}
      />

      <ConfirmActionDialog
        confirmLabel="删除拓扑"
        description={confirmState ? `删除“${getScenarioDisplayName(confirmState.template)}”后不可恢复，需先销毁关联实例。` : ''}
        open={isPageActive && confirmState?.type === 'delete'}
        pending={isSubmitting}
        title="删除拓扑"
        onConfirm={() => { if (confirmState) props.onConfirmDelete(confirmState.template.id); }}
        onOpenChange={(open) => { if (!open) props.onCloseConfirm(); }}
      />
    </>
  );
}
