'use client';

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { resolveAdminApiBaseUrl } from '@/lib/admin-api-base-url';
import { AdminApiError } from '@/lib/api-client';
import {
  fetchPlatformRole,
  roleDescription,
  scopeLabels,
  type PermissionItem,
  type PlatformRole,
} from '@/lib/platform-accounts-api';
import { getErrorMessage } from '@/lib/ui-utils';
import { AdminDialog } from './shared/admin-dialog';
import { AdminNotice } from './shared/admin-notice';
import { ContentActivity } from './shared/content-activity';
import { PermissionCategoryTabs } from './shared/permission-category-tabs';
import { useAbortController, useLatestRef } from './shared/use-async-helpers';

const DIALOG_FRAME_CLASS = [
  'h-[min(44rem,calc(100dvh-4rem))] max-h-[calc(100dvh-2rem)]',
  '[&>.admin-dialog-body]:flex [&>.admin-dialog-body]:min-h-0',
  '[&>.admin-dialog-body]:flex-col [&>.admin-dialog-body]:overflow-hidden!',
].join(' ');

export type RoleDetailFocusSection = 'overview' | 'permissions';

export type AuthorizationRoleDetailDialogProps = {
  roleId: string;
  initialRole?: PlatformRole | null;
  catalog: readonly PermissionItem[] | null;
  catalogError?: string | null;
  onRetryCatalog?: () => void;
  token: string;
  writable: boolean;
  initialFocusSection?: RoleDetailFocusSection;
  returnFocusId?: string;
  onClose: () => void;
  onCopy?: (role: PlatformRole) => void;
  onEdit?: (role: PlatformRole) => void;
  onDelete?: (role: PlatformRole) => void;
  onMissing?: () => void;
};

export function AuthorizationRoleDetailDialog({
  roleId,
  initialRole = null,
  catalog,
  catalogError,
  onRetryCatalog,
  token,
  writable,
  initialFocusSection = 'overview',
  returnFocusId,
  onClose,
  onCopy,
  onEdit,
  onDelete,
  onMissing,
}: AuthorizationRoleDetailDialogProps) {
  const [fetchedRole, setFetchedRole] = useState<PlatformRole | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const { nextSignal, abort, clear } = useAbortController();
  const onMissingRef = useLatestRef(onMissing);
  const permissionsSectionRef = useRef<HTMLElement | null>(null);
  const permissionsFocusRef = useRef<HTMLElement | null>(null);
  const didFocusPermissionsRef = useRef(false);

  const loadRole = useCallback(async () => {
    const controller = nextSignal();
    setLoading(true);
    setError(null);
    try {
      const loaded = await fetchPlatformRole(
        resolveAdminApiBaseUrl(),
        token,
        roleId,
        controller.signal,
      );
      if (!controller.signal.aborted) {
        setFetchedRole(loaded);
      }
    } catch (failure) {
      if (!controller.signal.aborted) {
        if (failure instanceof AdminApiError && failure.status === 404 && onMissingRef.current) {
          onMissingRef.current();
          return;
        }
        setError(getErrorMessage(failure, '角色详情加载失败，请重试。'));
      }
    } finally {
      clear(controller);
      if (!controller.signal.aborted) {
        setLoading(false);
      }
    }
  }, [clear, nextSignal, onMissingRef, roleId, token]);

  useEffect(() => {
    setFetchedRole(null);
    didFocusPermissionsRef.current = false;
    void loadRole();
    return () => abort();
  }, [abort, loadRole]);

  const displayRole = fetchedRole ?? initialRole;

  const syncPermissionsFocusTarget = useCallback(() => {
    const container = permissionsSectionRef.current;
    if (!container) {
      permissionsFocusRef.current = null;
      return;
    }
    permissionsFocusRef.current =
      container.querySelector<HTMLButtonElement>(
        '[aria-label="权限分类"] button[aria-pressed="true"]',
      )
      ?? container.querySelector<HTMLButtonElement>('[aria-label="权限分类"] button')
      ?? container;
  }, []);

  useLayoutEffect(() => {
    if (initialFocusSection !== 'permissions') {
      permissionsFocusRef.current = null;
      return;
    }
    syncPermissionsFocusTarget();
  }, [catalog, displayRole, initialFocusSection, syncPermissionsFocusTarget]);

  useEffect(() => {
    if (initialFocusSection !== 'permissions' || didFocusPermissionsRef.current) return;
    if (!displayRole || !catalog) return;
    syncPermissionsFocusTarget();
    const target = permissionsFocusRef.current;
    if (!target) return;
    didFocusPermissionsRef.current = true;
    target.focus({ preventScroll: true });
  }, [catalog, displayRole, initialFocusSection, syncPermissionsFocusTarget]);

  const titleBadge = displayRole ? (
    <span className={`admin-pill admin-pill-${displayRole.preset ? 'neutral' : 'success'}`}>
      {displayRole.preset ? '预置角色' : '自定义角色'}
    </span>
  ) : null;

  const scopesText = displayRole
    ? displayRole.availableScopes.map((scope) => scopeLabels[scope]).join('、') || '暂无可授予范围'
    : '—';
  const descriptionText = displayRole ? roleDescription(displayRole) || '—' : '—';

  const footer = (
    <div className="flex w-full flex-wrap items-center gap-2">
      {displayRole && writable ? (
        <div className="flex flex-wrap items-center gap-2">
          {onCopy ? (
            <Button
              size="sm"
              variant="outline"
              disabled={!catalog}
              onClick={() => onCopy(displayRole)}
            >
              复制角色
            </Button>
          ) : null}
          {!displayRole.preset && onEdit ? (
            <Button
              size="sm"
              variant="outline"
              disabled={!catalog}
              onClick={() => onEdit(displayRole)}
            >
              编辑角色
            </Button>
          ) : null}
          {!displayRole.preset && onDelete ? (
            <Button
              size="sm"
              variant="destructive"
              onClick={() => onDelete(displayRole)}
            >
              删除角色
            </Button>
          ) : null}
        </div>
      ) : null}
      <Button size="sm" variant="outline" className="ml-auto" onClick={onClose}>
        关闭
      </Button>
    </div>
  );

  return (
    <AdminDialog
      open
      size="wide"
      title={displayRole?.name ?? '角色详情'}
      titleBadge={titleBadge}
      className={DIALOG_FRAME_CLASS}
      initialFocusRef={initialFocusSection === 'permissions' ? permissionsFocusRef : undefined}
      returnFocusId={returnFocusId}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      footer={footer}
    >
      {error && !displayRole ? (
        <div className="flex flex-1 items-start">
          <AdminNotice
            tone="error"
            actions={
              <Button size="sm" variant="outline" onClick={() => void loadRole()}>
                重试加载
              </Button>
            }
          >
            {error}
          </AdminNotice>
        </div>
      ) : !displayRole && loading ? (
        <div className="flex flex-1 items-center justify-center">
          <ContentActivity label="正在加载角色详情" />
        </div>
      ) : displayRole ? (
        <div className="flex min-h-0 flex-1 flex-col gap-3">
          {error ? (
            <AdminNotice
              tone="error"
              actions={
                <Button size="sm" variant="outline" onClick={() => void loadRole()}>
                  重试加载
                </Button>
              }
            >
              {error}
            </AdminNotice>
          ) : null}
          <dl className="admin-dialog-summary shrink-0 sm:grid-cols-[auto_minmax(0,1fr)_auto_minmax(0,1fr)]!">
            <dt>权限总数</dt>
            <dd className="font-mono tabular-nums">{displayRole.permissions.length} 项</dd>
            <dt>关联用户</dt>
            <dd className="font-mono tabular-nums">{displayRole.memberCount ?? '未取得'}</dd>
            <dt>适用范围</dt>
            <dd>{scopesText}</dd>
            <dt>角色描述</dt>
            <dd>{descriptionText}</dd>
          </dl>
          <section
            ref={permissionsSectionRef}
            tabIndex={-1}
            aria-label="权限明细"
            className="flex min-h-0 flex-1 flex-col outline-none"
          >
            {catalogError ? (
              <AdminNotice
                tone="error"
                actions={
                  onRetryCatalog ? (
                    <Button size="sm" variant="outline" onClick={onRetryCatalog}>
                      重试权限目录
                    </Button>
                  ) : undefined
                }
              >
                {catalogError}
              </AdminNotice>
            ) : !catalog ? (
              <div className="flex flex-1 items-center justify-center">
                <ContentActivity label="正在加载权限明细" />
              </div>
            ) : (
              <PermissionCategoryTabs
                catalog={catalog}
                selected={displayRole.permissions}
                readOnly
              />
            )}
          </section>
        </div>
      ) : null}
    </AdminDialog>
  );
}
