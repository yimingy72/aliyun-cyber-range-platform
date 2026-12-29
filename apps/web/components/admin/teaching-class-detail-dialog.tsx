'use client';

import { ContentActivity } from '@/components/admin/shared/content-activity';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Combobox } from '@/components/ui/combobox';
import { DateTimePicker, parseLocalDate } from '@/components/ui/date-time-picker';
import { Input } from '@/components/ui/input';
import { TableRow } from '@/components/ui/table';
import type { AdminProfile } from '@/lib/admin-types';
import { AdminApiError } from '@/lib/admin-api';
import { resolveAdminApiBaseUrl } from '@/lib/admin-api-base-url';
import { useAdminScreenCache } from '@/lib/admin-screen-cache';
import { teachingClassCatalogKey } from './use-teaching-class-catalog';
import {
  bindClassTeacher, fetchTeachingClass, fetchTeachingClassExpiryImpact, fetchTeachingTeacherCandidates,
  hasTeachingPermission, unbindClassTeacher, updateTeachingClass,
  type TeachingClass, type TeachingClassImpact, type TeachingTeacher,
} from '@/lib/teaching-api';
import { AdminDataTable, AdminDataTableCell, AdminDataTableState, type AdminDataColumn } from './shared/admin-data-table';
import { TeachingConfigSheet } from './teaching-config-sheet';
import { AdminFormField } from './shared/admin-form-field';
import { AdminNotice } from './shared/admin-notice';
import { ConfirmActionDialog } from './shared/confirm-action-dialog';
import { TableLoadingState } from './shared/table-loading-state';
import { useAbortController, useDebouncedSearch, useMountedRef } from './shared/use-async-helpers';
import { teachingErrorMessage } from './teaching-workspace-scope';
import { AdminPageHeader } from './shared/admin-page-header';
import { localDateTime } from './teaching-display';
import { TeachingLearnersScreen } from './teaching-learners-screen';
import { useUnsavedChanges } from './use-unsaved-changes';

const teacherColumns: readonly AdminDataColumn[] = [
  { id: 'teacher', label: '任课老师', priority: 'primary', width: '64%', minWidth: '10rem' },
  { id: 'status', label: '状态', priority: 'primary', width: '18%', minWidth: '6.75rem' },
  { id: 'actions', label: '操作', priority: 'primary', width: '18%', minWidth: '7rem' },
];

export function TeachingClassDetailDialog({
  classRow, token, profile, workspaceId, isPlatformAdmin, writable, onClose, onChanged, onNotice,
  presentation = 'dialog', initiallyLoaded = false, initialTab = 'learners', returnLabel = '返回班级列表', returnFocusId,
}: {
  classRow: TeachingClass; token: string; profile: AdminProfile | null; workspaceId: string;
  isPlatformAdmin: boolean; writable: boolean; presentation?: 'dialog' | 'page'; initiallyLoaded?: boolean;
  initialTab?: 'learners' | 'teachers'; returnLabel?: string; returnFocusId?: string;
  onClose: () => void; onChanged: () => void; onNotice: (message: string) => void;
}) {
  const apiBaseUrl = resolveAdminApiBaseUrl();
  const cache = useAdminScreenCache();
  const [detail, setDetail] = useState<TeachingClass | null>(initiallyLoaded ? classRow : null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [lostAccess, setLostAccess] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [name, setName] = useState(classRow.name);
  const [expiresAt, setExpiresAt] = useState(localDateTime(classRow.expiresAt).replace(' ', 'T'));
  const [impact, setImpact] = useState<TeachingClassImpact | null>(null);
  const [teacherQuery, setTeacherQuery] = useState('');
  const [pendingTeacher, setPendingTeacher] = useState<TeachingTeacher | null>(null);
  const [busy, setBusy] = useState(false);
  const { nextSignal: nextRequestSignal } = useAbortController();
  const alive = useMountedRef();
  const clearCandidatesRef = useRef<() => void>(() => {});
  const previousClassIdRef = useRef(classRow.id);
  const row = detail ?? classRow;
  const canManage = Boolean(detail) && writable && !loadError && !lostAccess
    && hasTeachingPermission(profile, 'teaching.class.manage', workspaceId, row.id);

  const clearUnauthorizedDetail = useCallback((failure: unknown) => {
    if (!(failure instanceof AdminApiError) || ![401, 403, 404].includes(failure.status)) return false;
    setLostAccess(true);
    setDetail(null);
    setName('');
    setExpiresAt('');
    setImpact(null);
    setTeacherQuery('');
    setPendingTeacher(null);
    setError(null);
    clearCandidatesRef.current();
    setLoadError(teachingErrorMessage(failure.message, isPlatformAdmin));
    return true;
  }, [isPlatformAdmin]);

  const {
    items: candidates, setItems: setCandidates, error: candidateError, loading: candidateLoading, retry: retryCandidates,
  } = useDebouncedSearch(
    canManage && initialTab === 'teachers',
    teacherQuery,
    async (q, signal) =>
      (await fetchTeachingTeacherCandidates(apiBaseUrl, token, classRow.id, q, { workspaceId, signal }))
        .filter((item) => !row.teacherIds.includes(item.id)),
    {
      fallbackError: '老师候选加载失败。',
      onError: (failure) => clearUnauthorizedDetail(failure),
      depsKey: `${apiBaseUrl}:${token}:${classRow.id}:${workspaceId}:${row.teacherIds.join('|')}:${presentation}`,
    },
  );
  clearCandidatesRef.current = () => setCandidates([]);

  useEffect(() => {
    if (lostAccess) setCandidates([]);
  }, [lostAccess, setCandidates]);

  useEffect(() => {
    if (previousClassIdRef.current !== classRow.id) {
      previousClassIdRef.current = classRow.id;
      setCandidates([]);
    }
  }, [classRow.id, setCandidates]);

  const load = useCallback(async () => {
    const controller = nextRequestSignal();
    setLoadError(null);
    try {
      const next = await fetchTeachingClass(apiBaseUrl, token, classRow.id, { workspaceId, signal: controller.signal });
      if (!controller.signal.aborted) {
        setDetail(next);
        setLostAccess(false);
        setName(next.name);
        setExpiresAt(localDateTime(next.expiresAt).replace(' ', 'T'));
        setImpact(null);
      }
    } catch (failure) {
      if (!controller.signal.aborted && !clearUnauthorizedDetail(failure)) {
        setLoadError(failure instanceof Error ? failure.message : '班级详情加载失败。');
      }
    }
  }, [apiBaseUrl, token, classRow.id, workspaceId, clearUnauthorizedDetail, nextRequestSignal]);

  useEffect(() => {
    if (!initiallyLoaded) void load();
  }, [load, initiallyLoaded]);

  const teachers = lostAccess
    ? []
    : (row.teachers ?? row.teacherIds.map((id) => ({ id, loginUsername: id, displayName: null, effective: true })));
  const selectedCandidate = candidates.find(
    (item) => item.id === teacherQuery || `${item.displayName || item.loginUsername}（${item.loginUsername}）` === teacherQuery,
  );
  const expiry = parseLocalDate(expiresAt);
  const changed = !lostAccess && (name.trim() !== row.name || expiresAt !== localDateTime(row.expiresAt).replace(' ', 'T'));
  const leave = useUnsavedChanges({ when: () => presentation === 'dialog' && changed, onClose, pending: busy });
  const shortening = Boolean(expiry && (!row.expiresAt || expiry.getTime() < Date.parse(row.expiresAt)));
  const canSave = canManage && detail !== null && row.lifecycleVersion !== undefined && Boolean(name.trim() && expiry) && changed;

  async function run(action: (signal: AbortSignal) => Promise<unknown>, message: string, close = false) {
    if (busy || !canManage) return;
    const controller = nextRequestSignal();
    setBusy(true);
    setError(null);
    try {
      await action(controller.signal);
      if (!controller.signal.aborted && alive.current) {
        cache?.invalidate(apiBaseUrl, token, teachingClassCatalogKey);
        onNotice(message);
        onChanged();
        setPendingTeacher(null);
        if (close) onClose();
        else await load();
        return true;
      }
    } catch (failure) {
      if (!controller.signal.aborted && !clearUnauthorizedDetail(failure)) {
        setPendingTeacher(null);
        setError(teachingErrorMessage(failure instanceof Error ? failure.message : '操作失败，请重试。', isPlatformAdmin));
      }
    } finally {
      if (alive.current) setBusy(false);
    }
  }

  async function save() {
    if (!canSave || !expiry || busy) return;
    if (shortening && !impact) {
      const controller = nextRequestSignal();
      setBusy(true);
      setError(null);
      try {
        const result = await fetchTeachingClassExpiryImpact(apiBaseUrl, token, row.id, expiry.toISOString(), {
          workspaceId,
          signal: controller.signal,
        });
        if (!controller.signal.aborted) setImpact(result);
      } catch (failure) {
        if (!controller.signal.aborted && !clearUnauthorizedDetail(failure)) {
          setError(teachingErrorMessage(failure instanceof Error ? failure.message : '影响预览失败，请重试。', isPlatformAdmin));
        }
      } finally {
        if (!controller.signal.aborted) setBusy(false);
      }
      return;
    }
    await run(
      (signal) =>
        updateTeachingClass(apiBaseUrl, token, row.id, {
          name: name.trim(),
          expiresAt: expiry.toISOString(),
          expectedVersion: row.lifecycleVersion!,
          ...(impact ? { impactToken: impact.impactToken, confirmImpact: true } : {}),
        }, { workspaceId, signal }),
      '班级资料已更新。',
      true,
    );
  }

  const saveButton = (
    <Button disabled={busy || !canSave} type="submit" form="teaching-class-edit">
      {busy ? '正在处理…' : shortening && !impact ? '查看期限影响' : impact ? '确认缩短并保存' : '保存班级'}
    </Button>
  );

  const editForm = (
    <>
      <form id="teaching-class-edit" className="grid gap-3 sm:grid-cols-2" onSubmit={(e) => { e.preventDefault(); void save(); }}>
        <AdminFormField htmlFor="class-edit-name" label="班级名称" required>
          <Input
            id="class-edit-name" aria-label="修改班级名称" disabled={busy || !canManage || !detail} maxLength={80}
            value={name} onChange={(e) => { setName(e.target.value); setImpact(null); }}
          />
        </AdminFormField>
        <AdminFormField htmlFor="class-edit-expiry" label="到期时间" required>
          <DateTimePicker
            id="class-edit-expiry" aria-label="修改班级到期时间" disabled={busy || !canManage || !detail}
            value={expiresAt} onValueChange={(value) => { setExpiresAt(value); setImpact(null); }}
          />
        </AdminFormField>
      </form>
      {impact ? (
        <AdminNotice tone="warning">缩短期限将影响 {impact.affectedLearnerCount} 名学员，到期后停止登录并自动收卷。</AdminNotice>
      ) : null}
    </>
  );

  const teacherContent = (
    <section aria-label="任课老师管理" className="grid gap-3">
      <div className="flex min-w-0 flex-wrap items-end gap-2">
        <AdminFormField label="选择共管老师" className="w-64">
          <Combobox
            ariaLabel="共管老师"
            value={selectedCandidate ? `${selectedCandidate.displayName || selectedCandidate.loginUsername}（${selectedCandidate.loginUsername}）` : teacherQuery}
            selectedValue={selectedCandidate?.id}
            onValueChange={setTeacherQuery}
            disabled={busy || !canManage}
            placeholder="按姓名或用户名搜索"
            options={candidates.map((item) => ({
              value: item.id,
              label: `${item.displayName || item.loginUsername}（${item.loginUsername}）`,
            }))}
          />
        </AdminFormField>
        <Button
          variant="outline"
          disabled={busy || !canManage || !selectedCandidate}
          onClick={() => {
            if (!selectedCandidate) return;
            void run(
              (signal) => bindClassTeacher(apiBaseUrl, token, row.id, selectedCandidate.id, { workspaceId, signal }),
              '已绑定共管老师。',
            ).then((succeeded) => {
              if (succeeded) setTeacherQuery('');
            });
          }}
        >
          绑定老师
        </Button>
      </div>
      {candidateError ? (
        <AdminNotice tone="error" actions={<Button size="sm" variant="outline" onClick={retryCandidates}>重试老师候选</Button>}>
          {teachingErrorMessage(candidateError, isPlatformAdmin)}
        </AdminNotice>
      ) : candidateLoading ? <ContentActivity label="正在查找可绑定老师" /> : null}
      <AdminDataTable label="任课老师" columns={teacherColumns}>
        {(tableColumns) =>
          !detail && !loadError ? (
            <TableLoadingState columnCount={tableColumns.length} rowCount={2} label="正在加载任课老师" />
          ) : teachers.length ? (
            teachers.map((teacher) => (
              <TableRow key={teacher.id}>
                {tableColumns.map((column) => (
                  <AdminDataTableCell column={column} key={column.id}>
                    {column.id === 'teacher' ? (
                      <span className="whitespace-normal wrap-anywhere">{teacher.displayName || teacher.loginUsername}</span>
                    ) : null}
                    {column.id === 'status' ? (
                      <span className={`admin-pill admin-pill-${teacher.effective === false ? 'warning' : 'success'}`}>
                        {teacher.effective === false ? '权限未生效' : '可管理'}
                      </span>
                    ) : null}
                    {column.id === 'actions' ? (
                      <Button
                        size="sm" variant="outline"
                        disabled={busy || !canManage || (teacher.effective !== false && teachers.filter((i) => i.effective !== false).length <= 1)}
                        onClick={() => setPendingTeacher(teacher)}
                      >
                        解除绑定
                      </Button>
                    ) : null}
                  </AdminDataTableCell>
                ))}
              </TableRow>
            ))
          ) : (
            <AdminDataTableState columns={tableColumns} title="暂无有效老师" description="请由管理员绑定一位可管理本班的老师。" variant="empty" />
          )
        }
      </AdminDataTable>
    </section>
  );

  const paginated = presentation === 'page' && initialTab === 'learners';
  const content = (
    <div className={paginated ? 'flex min-h-0 flex-1 flex-col gap-3' : 'grid gap-3'}>
      {loadError ? (
        <AdminNotice tone="error" actions={<Button variant="outline" onClick={() => void load()}>重新加载</Button>}>
          {teachingErrorMessage(loadError, isPlatformAdmin)}
        </AdminNotice>
      ) : null}
      {lostAccess && !loadError ? <p role="status" className="text-sm text-muted-foreground">正在重新核验班级访问权限…</p> : null}
      {error ? <AdminNotice tone="error">{error}</AdminNotice> : null}
      {!loadError && !lostAccess && (
        initialTab === 'teachers'
          ? teacherContent
          : presentation === 'dialog'
            ? editForm
            : <TeachingLearnersScreen routeClassId={row.id} embedded embeddedClass={row} onChanged={() => void load()} />
      )}
    </div>
  );

  const confirmations = (
    <>
      <ConfirmActionDialog
        open={Boolean(pendingTeacher)}
        title={pendingTeacher?.id === profile?.id ? '解除自己的班级绑定' : '解除老师绑定'}
        description={
          pendingTeacher?.id === profile?.id
            ? '解除后你将失去该班管理权限。'
            : `确认解除“${pendingTeacher?.displayName || pendingTeacher?.loginUsername || ''}”的共管权限？`
        }
        confirmLabel="确认解除"
        pending={busy}
        onOpenChange={(open) => { if (!open) setPendingTeacher(null); }}
        onConfirm={() => {
          if (!pendingTeacher) return;
          void run(
            (signal) => unbindClassTeacher(apiBaseUrl, token, row.id, pendingTeacher.id, pendingTeacher.id === profile?.id, { workspaceId, signal }),
            '已解除老师绑定。',
            pendingTeacher.id === profile?.id && !isPlatformAdmin,
          );
        }}
      />
      {leave.confirmation}
    </>
  );

  if (presentation === 'page') {
    const title = initialTab === 'teachers' ? '老师管理' : '学员管理';
    const deadline = localDateTime(row.expiresAt);
    return (
      <>
        <section className={paginated ? 'admin-workbench-surface admin-pagination-surface' : 'admin-workbench-surface'}>
          <AdminPageHeader
            title={lostAccess ? title : `${row.name} · ${title}`}
            description={paginated && !lostAccess && !loadError ? (deadline ? `班级到期时间 ${deadline}` : '班级到期时间待确认') : undefined}
            action={<Button variant="outline" onClick={onClose}>{returnLabel}</Button>}
          />
          <div className={paginated ? 'flex min-h-0 flex-1 flex-col' : 'pt-3'}>{content}</div>
        </section>
        {confirmations}
      </>
    );
  }

  const teacherSheet = initialTab === 'teachers';
  return (
    <>
      <TeachingConfigSheet
        title={teacherSheet ? (lostAccess ? '老师管理' : `${row.name} · 老师管理`) : '编辑班级'}
        returnFocusId={returnFocusId}
        pending={busy}
        onClose={leave.close}
        footer={
          <>
            <Button variant="outline" disabled={busy} onClick={leave.close}>{teacherSheet ? '关闭' : '取消'}</Button>
            {!teacherSheet && !lostAccess && saveButton}
          </>
        }
      >
        {content}
      </TeachingConfigSheet>
      {confirmations}
    </>
  );
}
