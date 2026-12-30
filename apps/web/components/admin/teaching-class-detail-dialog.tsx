'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Combobox } from '@/components/ui/combobox';
import { DateTimePicker, parseLocalDate } from '@/components/ui/date-time-picker';
import { Input } from '@/components/ui/input';
import { TableRow } from '@/components/ui/table';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { AdminApiError } from '@/lib/admin-api';
import { resolveAdminApiBaseUrl } from '@/lib/admin-api-base-url';
import { useAdminScreenCache } from '@/lib/admin-screen-cache';
import type { AdminProfile } from '@/lib/admin-types';
import {
  bindClassTeacher,
  fetchTeachingClass,
  fetchTeachingClassExpiryImpact,
  fetchTeachingTeacherCandidates,
  hasTeachingPermission,
  unbindClassTeacher,
  updateTeachingClass,
  type TeachingClass,
  type TeachingClassImpact,
  type TeachingTeacher,
} from '@/lib/teaching-api';
import {
  AdminDataTable,
  AdminDataTableCell,
  AdminDataTableState,
  type AdminDataColumn,
} from './shared/admin-data-table';
import { AdminDialog } from './shared/admin-dialog';
import { AdminFormField } from './shared/admin-form-field';
import { AdminNotice } from './shared/admin-notice';
import { AdminPageHeader } from './shared/admin-page-header';
import { AdminRouteLink } from './shared/admin-route-link';
import { ConfirmActionDialog } from './shared/confirm-action-dialog';
import { ContentActivity } from './shared/content-activity';
import { TableLoadingState } from './shared/table-loading-state';
import {
  useAbortController,
  useDebouncedSearch,
  useLatestRef,
  useMountedRef,
} from './shared/use-async-helpers';
import { TeachingConfigSheet } from './teaching-config-sheet';
import { localDateTime, teachingClassStatus } from './teaching-display';
import { TeachingLearnersScreen } from './teaching-learners-screen';
import { teachingErrorMessage } from './teaching-workspace-scope';
import { teachingClassCatalogKey } from './use-teaching-class-catalog';
import { useUnsavedChanges } from './use-unsaved-changes';

const teacherColumns: readonly AdminDataColumn[] = [
  { id: 'teacher', label: '任课老师', priority: 'primary', width: '64%', minWidth: '10rem' },
  { id: 'status', label: '状态', priority: 'primary', width: '18%', minWidth: '6.75rem' },
  { id: 'actions', label: '操作', priority: 'primary', width: '18%', minWidth: '7rem' },
];

const QUICK_MODAL_CLASS = [
  'h-[min(32rem,calc(100dvh-4rem))]! max-h-[calc(100dvh-2rem)]!',
  '[&>.admin-dialog-body]:flex! [&>.admin-dialog-body]:min-h-0!',
  '[&>.admin-dialog-body]:flex-col! [&>.admin-dialog-body]:overflow-hidden!',
].join(' ');

export function TeachingClassDetailDialog({
  classRow,
  classId,
  initialName,
  token,
  profile,
  workspaceId,
  isPlatformAdmin,
  writable,
  onClose,
  onChanged,
  onNotice,
  presentation = 'dialog',
  initiallyLoaded = false,
  initialTab = 'learners',
  allowTabSwitch = false,
  learnersHref,
  returnLabel = '返回班级列表',
  returnFocusId,
}: {
  classRow?: TeachingClass;
  classId?: string;
  initialName?: string;
  token: string;
  profile: AdminProfile | null;
  workspaceId: string;
  isPlatformAdmin: boolean;
  writable: boolean;
  presentation?: 'dialog' | 'page';
  initiallyLoaded?: boolean;
  initialTab?: 'learners' | 'teachers' | 'edit';
  allowTabSwitch?: boolean;
  learnersHref?: string;
  returnLabel?: string;
  returnFocusId?: string;
  onClose: () => void;
  onChanged: () => void;
  onNotice: (message: string) => void;
}) {
  const apiBaseUrl = resolveAdminApiBaseUrl();
  const cache = useAdminScreenCache();
  const targetClassId = classRow?.id ?? classId ?? '';
  const fallbackRow = useMemo<TeachingClass>(
    () =>
      classRow ?? {
        id: targetClassId,
        code: '',
        name: initialName ?? '',
        expiresAt: null,
        createdByUserId: '',
        teacherIds: [],
        learnerCount: 0,
        cloudWorkspaceId: workspaceId,
        cloudWorkspace: null,
        workspaceBindingStatus: 'bound',
      },
    [classRow, targetClassId, initialName, workspaceId],
  );
  const tabbedModal = presentation === 'dialog' && (allowTabSwitch || !classRow);
  const [activeTab, setActiveTab] = useState<'edit' | 'teachers'>(
    initialTab === 'teachers' ? 'teachers' : 'edit',
  );
  const [detail, setDetail] = useState<TeachingClass | null>(initiallyLoaded && classRow ? classRow : null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [lostAccess, setLostAccess] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [name, setName] = useState(fallbackRow.name);
  const [expiresAt, setExpiresAt] = useState(localDateTime(fallbackRow.expiresAt).replace(' ', 'T'));
  const [impact, setImpact] = useState<TeachingClassImpact | null>(null);
  const [teacherQuery, setTeacherQuery] = useState('');
  const [pendingTeacher, setPendingTeacher] = useState<TeachingTeacher | null>(null);
  const [busy, setBusy] = useState(false);
  const { nextSignal: nextRequestSignal } = useAbortController();
  const alive = useMountedRef();
  const tokenRef = useLatestRef(token);
  const hasToken = Boolean(token);
  const clearCandidatesRef = useRef<() => void>(() => {});
  const previousClassIdRef = useRef(targetClassId);
  const row = detail ?? fallbackRow;
  const canManage =
    Boolean(detail) &&
    writable &&
    !loadError &&
    !lostAccess &&
    hasTeachingPermission(profile, 'teaching.class.manage', workspaceId, row.id);
  const showingTeachers = tabbedModal ? activeTab === 'teachers' : initialTab === 'teachers';

  const clearUnauthorizedDetail = useCallback(
    (failure: unknown) => {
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
    },
    [isPlatformAdmin],
  );

  const {
    items: candidates,
    setItems: setCandidates,
    error: candidateError,
    loading: candidateLoading,
    retry: retryCandidates,
  } = useDebouncedSearch(
    canManage && showingTeachers,
    teacherQuery,
    async (q, signal) =>
      (await fetchTeachingTeacherCandidates(apiBaseUrl, tokenRef.current, targetClassId, q, { workspaceId, signal }))
        .filter((item) => !row.teacherIds.includes(item.id)),
    {
      fallbackError: '老师候选加载失败。',
      onError: (failure) => clearUnauthorizedDetail(failure),
      depsKey: `${apiBaseUrl}:${hasToken}:${targetClassId}:${workspaceId}:${row.teacherIds.join('|')}:${presentation}:${showingTeachers}`,
    },
  );
  clearCandidatesRef.current = () => setCandidates([]);

  useEffect(() => {
    if (lostAccess) setCandidates([]);
  }, [lostAccess, setCandidates]);

  useEffect(() => {
    if (previousClassIdRef.current !== targetClassId) {
      previousClassIdRef.current = targetClassId;
      setCandidates([]);
    }
  }, [targetClassId, setCandidates]);

  const load = useCallback(async () => {
    const activeToken = tokenRef.current;
    if (!targetClassId || !activeToken) return;
    const controller = nextRequestSignal();
    setLoadError(null);
    try {
      const next = await fetchTeachingClass(apiBaseUrl, activeToken, targetClassId, {
        workspaceId,
        signal: controller.signal,
      });
      if (!controller.signal.aborted && alive.current) {
        setDetail(next);
        setLostAccess(false);
        setName(next.name);
        setExpiresAt(localDateTime(next.expiresAt).replace(' ', 'T'));
        setImpact(null);
      }
    } catch (failure) {
      if (!controller.signal.aborted && alive.current && !clearUnauthorizedDetail(failure)) {
        setLoadError(failure instanceof Error ? failure.message : '班级详情加载失败。');
      }
    }
  }, [apiBaseUrl, hasToken, targetClassId, workspaceId, clearUnauthorizedDetail, nextRequestSignal, tokenRef, alive]);

  const hasInitialClassRow = Boolean(classRow);
  useEffect(() => {
    if (!initiallyLoaded || !hasInitialClassRow) void load();
  }, [load, initiallyLoaded, hasInitialClassRow]);

  const teachers = lostAccess
    ? []
    : (row.teachers ?? row.teacherIds.map((id) => ({ id, loginUsername: id, displayName: null, effective: true })));
  const selectedCandidate = candidates.find(
    (item) =>
      item.id === teacherQuery ||
      `${item.displayName || item.loginUsername}（${item.loginUsername}）` === teacherQuery,
  );
  const expiry = parseLocalDate(expiresAt);
  const changed =
    Boolean(detail) &&
    !lostAccess &&
    (name.trim() !== detail!.name || expiresAt !== localDateTime(detail!.expiresAt).replace(' ', 'T'));
  const leave = useUnsavedChanges({
    when: () => presentation === 'dialog' && changed,
    onClose,
    pending: busy,
  });
  const shortening = Boolean(expiry && (!row.expiresAt || expiry.getTime() < Date.parse(row.expiresAt)));
  const canSave =
    canManage && detail !== null && row.lifecycleVersion !== undefined && Boolean(name.trim() && expiry) && changed;

  async function run(action: (activeToken: string, signal: AbortSignal) => Promise<unknown>, message: string, close = false) {
    const activeToken = tokenRef.current;
    if (busy || !canManage || !activeToken) return;
    const controller = nextRequestSignal();
    setBusy(true);
    setError(null);
    try {
      await action(activeToken, controller.signal);
      if (!controller.signal.aborted && alive.current) {
        cache?.invalidate(apiBaseUrl, activeToken, teachingClassCatalogKey);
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
    const activeToken = tokenRef.current;
    if (!canSave || !expiry || busy || !activeToken) return;
    if (shortening && !impact) {
      const controller = nextRequestSignal();
      setBusy(true);
      setError(null);
      try {
        const result = await fetchTeachingClassExpiryImpact(
          apiBaseUrl,
          activeToken,
          row.id,
          expiry.toISOString(),
          { workspaceId, signal: controller.signal },
        );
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
      (activeTok, signal) =>
        updateTeachingClass(
          apiBaseUrl,
          activeTok,
          row.id,
          {
            name: name.trim(),
            expiresAt: expiry.toISOString(),
            expectedVersion: row.lifecycleVersion!,
            ...(impact ? { impactToken: impact.impactToken, confirmImpact: true } : {}),
          },
          { workspaceId, signal },
        ),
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
      <form
        id="teaching-class-edit"
        className="grid gap-3 sm:grid-cols-2"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <AdminFormField htmlFor="class-edit-name" label="班级名称" required>
          <Input
            id="class-edit-name"
            aria-label="修改班级名称"
            disabled={busy || !canManage || !detail}
            maxLength={80}
            value={name}
            onChange={(event) => {
              setName(event.target.value);
              setImpact(null);
            }}
          />
        </AdminFormField>
        <AdminFormField htmlFor="class-edit-expiry" label="到期时间" required>
          <DateTimePicker
            id="class-edit-expiry"
            aria-label="修改班级到期时间"
            disabled={busy || !canManage || !detail}
            value={expiresAt}
            onValueChange={(value) => {
              setExpiresAt(value);
              setImpact(null);
            }}
          />
        </AdminFormField>
      </form>
      {impact ? (
        <AdminNotice tone="warning">
          缩短期限将影响 {impact.affectedLearnerCount} 名学员，到期后停止登录并自动收卷。
        </AdminNotice>
      ) : null}
    </>
  );

  const teacherContent = (
    <section aria-label="任课老师管理" className="grid gap-3">
      {canManage ? (
        <div className="flex min-w-0 flex-wrap items-end gap-2">
          <AdminFormField label="选择共管老师" className="w-64">
            <Combobox
              ariaLabel="共管老师"
              value={
                selectedCandidate
                  ? `${selectedCandidate.displayName || selectedCandidate.loginUsername}（${selectedCandidate.loginUsername}）`
                  : teacherQuery
              }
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
                (activeTok, signal) =>
                  bindClassTeacher(apiBaseUrl, activeTok, row.id, selectedCandidate.id, { workspaceId, signal }),
                '已绑定共管老师。',
              ).then((succeeded) => {
                if (succeeded) setTeacherQuery('');
              });
            }}
          >
            绑定老师
          </Button>
        </div>
      ) : null}
      {candidateError ? (
        <AdminNotice
          tone="error"
          actions={
            <Button size="sm" variant="outline" onClick={retryCandidates}>
              重试老师候选
            </Button>
          }
        >
          {teachingErrorMessage(candidateError, isPlatformAdmin)}
        </AdminNotice>
      ) : candidateLoading ? (
        <ContentActivity label="正在查找可绑定老师" />
      ) : null}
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
                      <span className="whitespace-normal wrap-anywhere">
                        {teacher.displayName || teacher.loginUsername}
                      </span>
                    ) : null}
                    {column.id === 'status' ? (
                      <span className={`admin-pill admin-pill-${teacher.effective === false ? 'warning' : 'success'}`}>
                        {teacher.effective === false ? '权限未生效' : '可管理'}
                      </span>
                    ) : null}
                    {column.id === 'actions' ? (
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={
                          busy ||
                          !canManage ||
                          (teacher.effective !== false && teachers.filter((i) => i.effective !== false).length <= 1)
                        }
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
            <AdminDataTableState
              columns={tableColumns}
              title="暂无有效老师"
              description="请由管理员绑定一位可管理本班的老师。"
              variant="empty"
            />
          )
        }
      </AdminDataTable>
    </section>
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
        onOpenChange={(open) => {
          if (!open) setPendingTeacher(null);
        }}
        onConfirm={() => {
          if (!pendingTeacher) return;
          void run(
            (activeTok, signal) =>
              unbindClassTeacher(
                apiBaseUrl,
                activeTok,
                row.id,
                pendingTeacher.id,
                pendingTeacher.id === profile?.id,
                { workspaceId, signal },
              ),
            '已解除老师绑定。',
            pendingTeacher.id === profile?.id && !isPlatformAdmin,
          );
        }}
      />
      {leave.confirmation}
    </>
  );

  const paginated = presentation === 'page' && initialTab === 'learners';
  const statusNotices = (
    <>
      {loadError ? (
        <AdminNotice
          tone="error"
          actions={
            <Button variant="outline" onClick={() => void load()}>
              重新加载
            </Button>
          }
        >
          {teachingErrorMessage(loadError, isPlatformAdmin)}
        </AdminNotice>
      ) : null}
      {lostAccess && !loadError ? (
        <p role="status" className="text-sm text-muted-foreground">
          正在重新核验班级访问权限…
        </p>
      ) : null}
      {error ? <AdminNotice tone="error">{error}</AdminNotice> : null}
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
            description={
              paginated && !lostAccess && !loadError
                ? deadline
                  ? `班级到期时间 ${deadline}`
                  : '班级到期时间待确认'
                : undefined
            }
            action={
              <Button variant="outline" onClick={onClose}>
                {returnLabel}
              </Button>
            }
          />
          <div className={paginated ? 'flex min-h-0 flex-1 flex-col' : 'pt-3'}>
            <div className={paginated ? 'flex min-h-0 flex-1 flex-col gap-3' : 'grid gap-3'}>
              {statusNotices}
              {!loadError && !lostAccess ? (
                initialTab === 'teachers' ? (
                  teacherContent
                ) : (
                  <TeachingLearnersScreen
                    routeClassId={row.id}
                    embedded
                    embeddedClass={row}
                    onChanged={() => void load()}
                  />
                )
              ) : null}
            </div>
          </div>
        </section>
        {confirmations}
      </>
    );
  }

  if (tabbedModal) {
    const statusInfo =
      detail && !lostAccess && !loadError
        ? detail.takeoverRequired
          ? { tone: 'warning', label: '待接管' }
          : teachingClassStatus(detail)
        : null;
    return (
      <>
        <AdminDialog
          open
          size="wide"
          title={lostAccess ? '班级详情' : row.name || '班级详情'}
          titleBadge={
            statusInfo ? <span className={`admin-pill admin-pill-${statusInfo.tone}`}>{statusInfo.label}</span> : undefined
          }
          className={QUICK_MODAL_CLASS}
          returnFocusId={returnFocusId}
          pending={busy}
          onOpenChange={(open) => {
            if (!open) leave.close();
          }}
          footer={
            <div className="flex w-full flex-wrap items-center gap-2">
              {learnersHref && !lostAccess && !loadError ? (
                <Button variant="ghost" size="sm" className="me-auto" asChild>
                  <AdminRouteLink href={learnersHref}>前往班级学员</AdminRouteLink>
                </Button>
              ) : null}
              <div className="ms-auto flex items-center gap-2">
                <Button variant="outline" disabled={busy} onClick={leave.close}>
                  {activeTab === 'teachers' || !canManage ? '关闭' : '取消'}
                </Button>
                {activeTab === 'edit' && !lostAccess && canManage ? saveButton : null}
              </div>
            </div>
          }
        >
          <div className="flex min-h-0 flex-1 flex-col gap-3">
            {statusNotices}
            {!loadError && !lostAccess ? (
              <Tabs
                value={activeTab}
                onValueChange={(next) => setActiveTab(next as 'edit' | 'teachers')}
                className="flex min-h-0 flex-1 flex-col gap-3"
              >
                <TabsList variant="line" aria-label="班级详情视图" className="w-fit shrink-0">
                  <TabsTrigger value="edit">基本信息</TabsTrigger>
                  <TabsTrigger value="teachers">任课老师</TabsTrigger>
                </TabsList>
                <TabsContent value="edit" className="mt-0 flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto pt-1">
                  {!detail ? (
                    <ContentActivity label="正在加载班级详情" />
                  ) : (
                    <>
                      <dl className="grid grid-cols-2 gap-3 rounded-[var(--radius)] border border-border bg-muted/25 px-3.5 py-2.5 text-sm">
                        <div className="grid gap-0.5">
                          <dt className="text-xs text-muted-foreground">班级代码</dt>
                          <dd className="break-all font-mono text-xs text-foreground">{detail.code || '—'}</dd>
                        </div>
                        <div className="grid gap-0.5">
                          <dt className="text-xs text-muted-foreground">班级学员</dt>
                          <dd className="font-mono text-xs text-foreground tabular-nums">{detail.learnerCount} 人</dd>
                        </div>
                      </dl>
                      {editForm}
                    </>
                  )}
                </TabsContent>
                <TabsContent value="teachers" className="mt-0 flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto pt-1">
                  {teacherContent}
                </TabsContent>
              </Tabs>
            ) : null}
          </div>
        </AdminDialog>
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
            <Button variant="outline" disabled={busy} onClick={leave.close}>
              {teacherSheet ? '关闭' : '取消'}
            </Button>
            {!teacherSheet && !lostAccess ? saveButton : null}
          </>
        }
      >
        <div className="grid gap-3">
          {statusNotices}
          {!loadError && !lostAccess ? (teacherSheet ? teacherContent : editForm) : null}
        </div>
      </TeachingConfigSheet>
      {confirmations}
    </>
  );
}
