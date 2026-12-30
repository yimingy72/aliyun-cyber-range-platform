import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ManagedLearner,
  SingleClassImportPreview,
  TeachingClass,
  TeachingImportBatch,
  TeachingImportDetail,
  TeachingLearnerDetail,
  TeachingPasswordResetBatch,
  TeachingTeacherAccount,
} from '@/lib/teaching-api';

const mocks = vi.hoisted(() => ({
  pathname: '/admin/teaching/learners',
  searchParams: '',
  routerPush: vi.fn(),
  routerReplace: vi.fn(),
  redirect: vi.fn((url: string) => {
    throw new Error(`NEXT_REDIRECT:${url}`);
  }),
  token: 'token-initial',
  fetchManagedLearnerPage: vi.fn(),
  fetchTeachingClasses: vi.fn(),
  fetchTeachingClass: vi.fn(),
  fetchTeachingLearner: vi.fn(),
  fetchTeachingTeacherAccounts: vi.fn(),
  fetchTeachingTeacherCandidates: vi.fn(),
  createTeachingPasswordReset: vi.fn(),
  fetchTeachingPasswordReset: vi.fn(),
  previewSingleClassImport: vi.fn(),
  confirmTeachingImport: vi.fn(),
  fetchTeachingImports: vi.fn(),
  fetchTeachingImport: vi.fn(),
  fetchLegacyTeachingImports: vi.fn(),
  readTeachingLearnerPassword: vi.fn(),
}));

if (typeof globalThis.ResizeObserver === 'undefined') {
  class ResizeObserverStub {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  vi.stubGlobal('ResizeObserver', ResizeObserverStub);
}

if (typeof Element !== 'undefined' && !Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = vi.fn();
}

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(mocks.searchParams),
  usePathname: () => mocks.pathname,
  useRouter: () => ({ push: mocks.routerPush, replace: mocks.routerReplace, prefetch: vi.fn() }),
  redirect: mocks.redirect,
}));

vi.mock('./use-admin-session', () => ({
  useAdminSession: () => ({
    isReady: true,
    token: mocks.token,
    idToken: null,
    refreshToken: null,
    profile: {
      id: 'admin-1',
      username: 'admin',
      role: 'admin',
      rbacMode: 'enforce',
      isPlatformManager: true,
      permissionGrants: [],
    },
    isAdmin: true,
    sessionGeneration: 1,
    login: vi.fn(),
    logout: vi.fn(),
  }),
}));

vi.mock('./teaching-workspace-scope', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./teaching-workspace-scope')>();
  return {
    ...actual,
    useTeachingWorkspaceScope: () => ({
      session: {
        isReady: true,
        token: mocks.token,
        sessionGeneration: 1,
        profile: {
          id: 'admin-1',
          username: 'admin',
          role: 'admin',
          rbacMode: 'enforce',
          isPlatformManager: true,
          permissionGrants: [],
        },
      },
      profile: {
        id: 'admin-1',
        username: 'admin',
        role: 'admin',
        rbacMode: 'enforce',
        isPlatformManager: true,
        permissionGrants: [],
      },
      workspace: {
        id: 'ws-1',
        name: '默认教学空间',
        provider: 'openstack',
        isReadOnly: false,
      },
      scope: 'current' as const,
      source: 'ws-1:admin-1:current',
      isCurrent: () => true,
      isPlatformAdmin: true,
      ready: true,
      canLoad: true,
      writableWorkspace: true,
    }),
  };
});

vi.mock('@/lib/teaching-api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/teaching-api')>();
  return {
    ...actual,
    fetchManagedLearnerPage: mocks.fetchManagedLearnerPage,
    fetchTeachingClasses: mocks.fetchTeachingClasses,
    fetchTeachingClass: mocks.fetchTeachingClass,
    fetchTeachingLearner: mocks.fetchTeachingLearner,
    fetchTeachingTeacherAccounts: mocks.fetchTeachingTeacherAccounts,
    fetchTeachingTeacherCandidates: mocks.fetchTeachingTeacherCandidates,
    createTeachingPasswordReset: mocks.createTeachingPasswordReset,
    fetchTeachingPasswordReset: mocks.fetchTeachingPasswordReset,
    previewSingleClassImport: mocks.previewSingleClassImport,
    confirmTeachingImport: mocks.confirmTeachingImport,
    fetchTeachingImports: mocks.fetchTeachingImports,
    fetchTeachingImport: mocks.fetchTeachingImport,
    fetchLegacyTeachingImports: mocks.fetchLegacyTeachingImports,
    readTeachingLearnerPassword: mocks.readTeachingLearnerPassword,
  };
});

import TeachingImportDetailPage from '@/app/admin/teaching/imports/[batchId]/page';
import TeachingImportNewPage from '@/app/admin/teaching/imports/new/page';
import TeachingImportsPage from '@/app/admin/teaching/imports/page';
import TeachingLearnerDetailPage from '@/app/admin/teaching/learners/[learnerId]/page';
import { teachingReturnPath } from '@/lib/platform-management-navigation';
import { TeachingClassDetailScreen } from './teaching-class-detail-screen';
import { TeachingImportDialog } from './teaching-import-dialog';
import { TeachingLearnersScreen } from './teaching-learners-screen';
import { TeachingPasswordResetDialog } from './teaching-password-reset-dialog';
import { TeachingTeachersScreen } from './teaching-teachers-screen';

const secondClass: TeachingClass = {
  id: 'cls-2',
  code: 'SEC-2026B',
  name: '渗透测试实战二班',
  expiresAt: '2030-07-01T12:00:00.000Z',
  createdByUserId: 'admin-1',
  teacherIds: ['teacher-1'],
  teachers: [{ id: 'teacher-1', loginUsername: 'teacher1', displayName: '王老师', effective: true }],
  learnerCount: 15,
  cloudWorkspaceId: 'ws-1',
  cloudWorkspace: { id: 'ws-1', displayName: '默认教学空间', provider: 'openstack' },
  workspaceBindingStatus: 'bound',
  lifecycleVersion: 2,
};

const sampleClass: TeachingClass = {
  id: 'cls-1',
  code: 'SEC-2026A',
  name: '渗透测试实战一班',
  expiresAt: '2030-06-01T12:00:00.000Z',
  createdByUserId: 'admin-1',
  teacherIds: ['teacher-1'],
  teachers: [{ id: 'teacher-1', loginUsername: 'teacher1', displayName: '王老师', effective: true }],
  learnerCount: 28,
  cloudWorkspaceId: 'ws-1',
  cloudWorkspace: { id: 'ws-1', displayName: '默认教学空间', provider: 'openstack' },
  workspaceBindingStatus: 'bound',
  lifecycleVersion: 4,
};

const sampleLearner: ManagedLearner = {
  id: 'learner-1',
  username: 'alice',
  displayName: '爱丽丝',
  studentNo: '2026001',
  status: 'active',
  accountState: 'active',
  expiresAt: '2030-06-01T12:00:00.000Z',
  currentClassId: 'cls-1',
  classes: [{ id: 'cls-1', name: '渗透测试实战一班', current: true, removedAt: null }],
  accountActions: {
    identityVersion: 2,
    credentialVersion: 1,
    allowedActions: { disable: true, enable: false, resetPassword: true, delete: true, viewPassword: true },
    blockedReason: null,
    deleteImpact: { loginAccount: 'delete', history: 'retained', activities: 0, environments: 0, resourceRecovery: 'none' },
  },
};

const sampleLearnerDetail: TeachingLearnerDetail = {
  ...sampleLearner,
  history: [],
};

const sampleBatch: TeachingImportBatch = {
  id: 'batch-1',
  identityVersion: 2,
  class: { id: 'cls-1', name: '渗透测试实战一班', code: 'SEC-2026A', expiresAt: '2030-06-01T12:00:00.000Z', lifecycleVersion: 4 },
  actorUserId: 'admin-1',
  initiator: { id: 'admin-1', name: 'admin' },
  confirmationState: 'accepted',
  confirmationErrorCode: null,
  confirmationLeaseExpiresAt: null,
  createdAt: '2026-05-01T08:00:00.000Z',
  confirmedAt: '2026-05-01T08:01:00.000Z',
  stoppedAt: null,
  revision: 2,
  status: 'completed',
  summary: { total: 1, created: 1, skipped: 0, pending: 0, running: 0, failed: 0, unknown: 0, stopped: 0, credentialAvailable: 1 },
  allowedActions: { retry: false, stop: false, claimCredentials: true, viewPasswords: true },
};

const sampleBatchDetail: TeachingImportDetail = {
  ...sampleBatch,
  page: 1,
  pageSize: 25,
  total: 1,
  credentialRecoveryAllowed: true,
  confirmationRequest: null,
  items: [
    {
      id: 'row-1',
      lineNumber: 2,
      username: 'bob',
      normalizedUsername: 'bob',
      passwordSource: 'random',
      action: 'create',
      status: 'completed',
      errorCode: null,
      message: '已创建',
      userId: 'learner-2',
      operationId: 'op-2',
      stage: 'completed',
      updatedAt: '2026-05-01T08:02:00.000Z',
      deliveryOperationId: 'op-2',
      credentialExpiresAt: null,
      credentialRecipient: null,
      credentialAvailable: true,
      credentialState: 'available',
      allowedActions: { retry: false, reconcile: false, renewCredential: false, resetPassword: true },
      reconciliation: null,
    },
  ],
};

function activateTab(tab: HTMLElement) {
  fireEvent.mouseDown(tab);
  fireEvent.click(tab);
}

describe('Track 2 teaching modal interactions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.pathname = '/admin/teaching/learners';
    mocks.searchParams = '';
    mocks.token = 'token-initial';
    mocks.fetchTeachingClasses.mockResolvedValue([sampleClass]);
    mocks.fetchTeachingClass.mockResolvedValue(sampleClass);
    mocks.fetchManagedLearnerPage.mockResolvedValue({ items: [sampleLearner], total: 1, page: 1, pageSize: 20 });
    mocks.fetchTeachingLearner.mockResolvedValue(sampleLearnerDetail);
    mocks.fetchTeachingTeacherCandidates.mockResolvedValue([]);
    mocks.fetchTeachingImports.mockResolvedValue({ items: [sampleBatch], total: 1, page: 1, pageSize: 25 });
    mocks.fetchTeachingImport.mockResolvedValue(sampleBatchDetail);
    mocks.fetchLegacyTeachingImports.mockResolvedValue({ items: [], total: 0, page: 1, pageSize: 25 });
    mocks.readTeachingLearnerPassword.mockResolvedValue({ available: false, reason: 'none' });
    mocks.fetchTeachingTeacherAccounts.mockResolvedValue({
      items: [
        {
          id: 'teacher-1',
          username: 'teacher1',
          displayName: '王老师',
          status: 'active',
          classes: [{ id: 'cls-1', name: '渗透测试实战一班' }],
          version: 1,
          pending: false,
          operationId: null,
          actions: { edit: true, reset: true, disable: true, enable: false },
        } satisfies TeachingTeacherAccount,
      ],
      pending: [],
      total: 1,
      page: 1,
      pageSize: 20,
    });
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('keeps standalone learners 5-column checkbox-free layout and opens TeachingImportDialog in-page on 导入学员 click', async () => {
    render(<TeachingLearnersScreen />);

    await screen.findByRole('button', { name: 'alice' });
    const headers = screen.getAllByRole('columnheader').map((cell) => cell.textContent?.trim());
    expect(headers).toEqual(['用户名', '所属班级', '到期时间', '状态', '操作']);
    expect(screen.queryByRole('checkbox')).toBeNull();

    const importBtn = screen.getByRole('button', { name: '导入学员' });
    await waitFor(() => expect((importBtn as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(importBtn);

    const dialog = await screen.findByRole('dialog', { name: '导入学员' }, { timeout: 5000 });
    expect(dialog.className).toContain('[&>.admin-dialog-body]:overflow-hidden!');
    expect(mocks.routerPush).not.toHaveBeenCalled();

    // Closing unmodified import dialog never prompts unsaved changes confirmation.
    fireEvent.click(within(dialog).getByRole('button', { name: '关闭' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '导入学员' })).toBeNull());
    expect(screen.queryByText('未保存的修改将丢失。')).toBeNull();
  });

  it('locks defaultClassId when opening 导入学员 from embedded class roster and completes preflight -> confirm -> detail transition', async () => {
    const onChanged = vi.fn();
    const preview: SingleClassImportPreview = {
      templateVersion: 1,
      class: sampleBatch.class,
      summary: { total: 1, create: 1, conflict: 0, skip: 0, pending: 0, review: 0, invalid: 0 },
      rows: [{ lineNumber: 2, username: 'bob', passwordSource: 'random', action: 'create', outcome: 'create', issues: [] }],
    };
    mocks.previewSingleClassImport.mockResolvedValue(preview);
    mocks.confirmTeachingImport.mockResolvedValue(sampleBatchDetail);

    render(<TeachingLearnersScreen embedded routeClassId="cls-1" embeddedClass={sampleClass} onChanged={onChanged} />);

    const importBtn = await screen.findByRole('button', { name: '导入学员' });
    await waitFor(() => expect((importBtn as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(importBtn);

    const dialog = await screen.findByRole('dialog', { name: '导入学员' }, { timeout: 5000 });
    expect(await within(dialog).findByText('渗透测试实战一班')).toBeTruthy();
    expect(within(dialog).queryByLabelText('导入目标班级')).toBeNull();

    const fileInput = within(dialog).getByLabelText('导入学员文件') as HTMLInputElement;
    const csvFile = new File(['username\nbob\n'], 'learners.csv', { type: 'text/csv' });
    fireEvent.change(fileInput, { target: { files: [csvFile] } });

    const preflightBtn = (await within(dialog).findByRole('button', { name: '预检导入' })) as HTMLButtonElement;
    await waitFor(() => expect(preflightBtn.disabled).toBe(false));

    // Trying to close while a file is selected triggers unsaved changes guard.
    fireEvent.click(within(dialog).getByRole('button', { name: '关闭' }));
    const confirmDiscard = await screen.findByRole('dialog', { name: '放弃当前导入预检' });
    fireEvent.click(within(confirmDiscard).getByRole('button', { name: '继续编辑' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '放弃当前导入预检' })).toBeNull());

    fireEvent.click(preflightBtn);
    await within(dialog).findByText('bob');

    fireEvent.click(within(dialog).getByRole('checkbox', { name: '确认创建与跳过名单' }));
    fireEvent.click(within(dialog).getByRole('button', { name: '确认创建学员' }));

    expect(await within(dialog).findByRole('tab', { name: '批次进度' })).toBeTruthy();
    await waitFor(() => expect(mocks.confirmTeachingImport).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
  });

  it('switches TeachingImportDialog views (新建导入 / 导入记录 / 批次进度), toggles legacy view, and polls live progress with active token', async () => {
    const onChanged = vi.fn();
    const runningDetail: TeachingImportDetail = {
      ...sampleBatchDetail,
      status: 'running',
      summary: { ...sampleBatchDetail.summary, created: 0, running: 1, pending: 0 },
    };
    mocks.fetchTeachingImport
      .mockResolvedValueOnce(runningDetail)
      .mockResolvedValueOnce(sampleBatchDetail);

    const view = render(
      <TeachingImportDialog defaultClassId="cls-1" lockClassId onClose={vi.fn()} onChanged={onChanged} />,
    );

    const dialog = await screen.findByRole('dialog', { name: '导入学员' });
    expect(await within(dialog).findByText('渗透测试实战一班')).toBeTruthy();

    // Switch to 导入记录 and open 历史待核验, then open 批次进度 from batch row.
    activateTab(within(dialog).getByRole('tab', { name: '导入记录' }));
    await within(dialog).findByText('SEC-2026A');
    fireEvent.click(within(dialog).getByRole('button', { name: '历史待核验' }));
    await waitFor(() => expect(mocks.fetchLegacyTeachingImports).toHaveBeenCalledTimes(1));
    fireEvent.click(within(dialog).getByRole('button', { name: '导入批次' }));

    const progressBtn = await within(dialog).findByRole('button', { name: '查看进度' });
    vi.useFakeTimers({ shouldAdvanceTime: true });
    fireEvent.click(progressBtn);

    expect(await within(dialog).findByRole('tab', { name: '批次进度' })).toBeTruthy();
    await waitFor(() => expect(mocks.fetchTeachingImport).toHaveBeenCalledTimes(1));
    expect(mocks.fetchTeachingImport).toHaveBeenLastCalledWith(
      expect.any(String),
      'token-initial',
      'batch-1',
      expect.objectContaining({ workspaceId: 'ws-1', page: 1 }),
    );

    // Token updates before next 1.5s poll tick -> live polling uses latest active token and notifies onChanged.
    mocks.token = 'token-refreshed';
    view.rerender(<TeachingImportDialog defaultClassId="cls-1" lockClassId onClose={vi.fn()} onChanged={onChanged} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1600);
    });
    await waitFor(() => expect(mocks.fetchTeachingImport).toHaveBeenCalledTimes(2));
    expect(mocks.fetchTeachingImport).toHaveBeenLastCalledWith(
      expect.any(String),
      'token-refreshed',
      'batch-1',
      expect.objectContaining({ workspaceId: 'ws-1', page: 1 }),
    );
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(await within(dialog).findByText('已完成')).toBeTruthy();
  });

  it('opens TeachingLearnerDetailDialog in-page from TeachingPasswordResetDialog 学员详情 without navigation', async () => {
    const resetBatch: TeachingPasswordResetBatch = {
      id: 'reset-batch-1',
      operationId: 'reset-batch-1',
      createdAt: '2026-05-01T08:00:00.000Z',
      status: 'completed',
      hasUnavailableItems: false,
      page: 1,
      pageSize: 25,
      total: 1,
      summary: { queued: 0, running: 0, completed: 1, failed: 0, pending: 0, identityUnconfirmed: 0 },
      items: [
        {
          id: 'op-reset-1',
          operationId: 'op-reset-1',
          userId: 'learner-1',
          username: 'alice',
          className: '渗透测试实战一班',
          state: 'completed',
          status: 'completed',
          stage: 'completed',
          errorCode: null,
          message: '密码已重置',
          credentialAvailable: false,
          credentialState: 'unavailable',
          allowedActions: { retry: false, reconcile: false, claimCredential: false, viewPassword: false },
        },
      ],
    };
    mocks.fetchTeachingPasswordReset.mockResolvedValue(resetBatch);
    let resolveLearner!: (value: TeachingLearnerDetail) => void;
    mocks.fetchTeachingLearner.mockImplementationOnce(
      () => new Promise<TeachingLearnerDetail>((resolve) => { resolveLearner = resolve; }),
    );

    render(
      <TeachingPasswordResetDialog
        initialBatchId="reset-batch-1"
        token="token-initial"
        workspaceId="ws-1"
        isPlatformAdmin
        classes={[sampleClass, secondClass]}
        writable
        onClose={vi.fn()}
      />,
    );

    const resetDialog = await screen.findByRole('dialog', { name: '批量重置密码结果' });
    expect(resetDialog.className).toContain('[&>.admin-dialog-body]:overflow-hidden!');
    const statusPill = await within(resetDialog).findByText('成功');
    expect(statusPill.className).toContain('w-fit');
    expect(statusPill.parentElement?.className).toContain('justify-items-start');

    fireEvent.click(within(resetDialog).getByRole('button', { name: '学员详情' }));

    // P2-1: shows loading indicator instead of flashing stale 待分班 / 恢复班级关系 before detail resolves.
    const detailDialog = await screen.findByRole('dialog', { name: '学员详情 · alice' });
    expect(within(detailDialog).getByRole('status', { name: '正在加载学员详情' })).toBeTruthy();
    expect(within(detailDialog).queryByText('待分班')).toBeNull();
    expect(within(detailDialog).queryByText('恢复班级关系')).toBeNull();

    await act(async () => {
      resolveLearner(sampleLearnerDetail);
    });
    expect(await within(detailDialog).findByText('调班')).toBeTruthy();
    expect(mocks.fetchTeachingLearner).toHaveBeenCalledWith(
      expect.any(String),
      'token-initial',
      'learner-1',
      expect.objectContaining({ workspaceId: 'ws-1' }),
    );
    expect(mocks.routerPush).not.toHaveBeenCalled();

    // Closing learner detail returns cleanly to the password reset batch dialog.
    fireEvent.click(within(detailDialog).getByRole('button', { name: '关闭' }));
    expect(await screen.findByRole('dialog', { name: '批量重置密码结果' })).toBeTruthy();
  });

  it('loads full workspace classes for 调班 when opening 学员详情 from embedded class bulk password reset (P1-2)', async () => {
    const resetBatch: TeachingPasswordResetBatch = {
      id: 'reset-batch-embed',
      operationId: 'reset-batch-embed',
      createdAt: '2026-05-01T08:00:00.000Z',
      status: 'completed',
      hasUnavailableItems: false,
      page: 1,
      pageSize: 25,
      total: 1,
      summary: { queued: 0, running: 0, completed: 1, failed: 0, pending: 0, identityUnconfirmed: 0 },
      items: [
        {
          id: 'op-reset-embed',
          operationId: 'op-reset-embed',
          userId: 'learner-1',
          username: 'alice',
          className: '渗透测试实战一班',
          state: 'completed',
          status: 'completed',
          stage: 'completed',
          errorCode: null,
          message: '密码已重置',
          credentialAvailable: false,
          credentialState: 'unavailable',
          allowedActions: { retry: false, reconcile: false, claimCredential: false, viewPassword: false },
        },
      ],
    };
    mocks.fetchTeachingClasses.mockResolvedValue([sampleClass, secondClass]);
    mocks.createTeachingPasswordReset.mockResolvedValue(resetBatch);
    mocks.fetchTeachingPasswordReset.mockResolvedValue(resetBatch);

    render(<TeachingLearnersScreen embedded routeClassId="cls-1" embeddedClass={sampleClass} />);

    fireEvent.click(await screen.findByRole('checkbox', { name: '选择alice' }));
    fireEvent.click(screen.getByRole('button', { name: '批量重置密码' }));

    const confirmDialog = await screen.findByRole('dialog', { name: '批量重置密码' }, { timeout: 5000 });
    fireEvent.click(within(confirmDialog).getByRole('checkbox', { name: '确认替换所选学员密码并退出登录会话' }));
    fireEvent.click(within(confirmDialog).getByRole('button', { name: '确认重置 1 人密码' }));

    const detailBtn = await screen.findByRole('button', { name: '学员详情' });
    fireEvent.click(detailBtn);

    const detailDialog = await screen.findByRole('dialog', { name: '学员详情 · alice' });
    await within(detailDialog).findByText('调班');
    const transferSelect = within(detailDialog).getByLabelText('调班目标班级') as HTMLButtonElement;
    await waitFor(() => expect(transferSelect.disabled).toBe(false));
    expect(mocks.fetchTeachingClasses).toHaveBeenCalled();
  });

  it('opens TeachingClassDetailDialog in-page from 所属班级 popover on learners screen with preserved returnTo (P1-1, P2-2)', async () => {
    mocks.searchParams = 'search=alice';
    render(<TeachingLearnersScreen />);

    const classTrigger = await screen.findByRole('button', { name: '管理学员“alice”的班级' });
    fireEvent.click(classTrigger);

    const classBtn = await screen.findByRole('button', { name: '渗透测试实战一班' });
    fireEvent.click(classBtn);

    const classDialog = await screen.findByRole('dialog', { name: '渗透测试实战一班' }, { timeout: 5000 });
    expect(classDialog.className).toContain('[&>.admin-dialog-body]:overflow-hidden!');
    expect(mocks.fetchTeachingClass).toHaveBeenCalledWith(
      expect.any(String),
      'token-initial',
      'cls-1',
      expect.objectContaining({ workspaceId: 'ws-1' }),
    );
    expect(await within(classDialog).findByText('SEC-2026A')).toBeTruthy();
    const goLearnersLink = within(classDialog).getByRole('link', { name: '前往班级学员' });
    expect(goLearnersLink.getAttribute('href')).toBe(
      '/admin/teaching/classes/cls-1?returnTo=%2Fadmin%2Fteaching%2Flearners%3Fsearch%3Dalice&tab=learners',
    );
    expect(teachingReturnPath('/admin/teaching/learners?search=alice', 'classes')).toBe('/admin/teaching/learners?search=alice');
    expect(teachingReturnPath('/admin/teaching/teachers?search=wang', 'classes')).toBe('/admin/teaching/teachers?search=wang');

    // Switch to 任课老师 tab in-page without leaving the screen.
    activateTab(within(classDialog).getByRole('tab', { name: '任课老师' }));
    expect(await within(classDialog).findByText('王老师')).toBeTruthy();
    expect(mocks.routerPush).not.toHaveBeenCalled();

    cleanup();
    render(<TeachingClassDetailScreen classId="cls-1" returnTo="/admin/teaching/learners?search=alice" />);
    expect(await screen.findByRole('button', { name: '返回学员列表' })).toBeTruthy();
  });

  it('opens TeachingClassDetailDialog in-page from 负责班级 popover on teachers screen', async () => {
    mocks.pathname = '/admin/teaching/teachers';
    render(<TeachingTeachersScreen />);

    const classTrigger = await screen.findByRole('button', { name: '管理王老师负责的班级' });
    fireEvent.click(classTrigger);

    const classBtn = await screen.findByRole('button', { name: '渗透测试实战一班' });
    fireEvent.click(classBtn);

    const classDialog = await screen.findByRole('dialog', { name: '渗透测试实战一班' }, { timeout: 5000 });
    expect(classDialog).toBeTruthy();
    expect(within(classDialog).getByRole('link', { name: '前往班级学员' }).getAttribute('href')).toContain(
      '/admin/teaching/classes/cls-1',
    );
    expect(mocks.routerPush).not.toHaveBeenCalled();
  });

  it('auto-opens modals from deep-link query params and cleans one-shot query params via history.replaceState', async () => {
    const replaceSpy = vi.spyOn(window.history, 'replaceState');

    mocks.searchParams = 'learnerId=learner-1&search=alice';
    const first = render(<TeachingLearnersScreen />);
    expect(await screen.findByRole('dialog', { name: /学员详情/ })).toBeTruthy();
    expect(replaceSpy).toHaveBeenCalledWith(expect.anything(), '', '/admin/teaching/learners?search=alice');
    first.unmount();

    replaceSpy.mockClear();
    mocks.searchParams = 'import=history&classId=cls-1';
    const second = render(<TeachingLearnersScreen />);
    const importDialog = await screen.findByRole('dialog', { name: '导入学员' });
    expect(within(importDialog).getByRole('tab', { name: '导入记录' }).getAttribute('aria-selected')).toBe('true');
    expect(replaceSpy).toHaveBeenCalledWith(expect.anything(), '', '/admin/teaching/learners?classId=cls-1');
    second.unmount();

    replaceSpy.mockClear();
    mocks.searchParams = 'importBatchId=batch-1&classId=cls-1';
    render(<TeachingLearnersScreen />);
    const detailImportDialog = await screen.findByRole('dialog', { name: '导入学员' });
    expect(within(detailImportDialog).getByRole('tab', { name: '批次进度' }).getAttribute('aria-selected')).toBe('true');
    expect(replaceSpy).toHaveBeenCalledWith(expect.anything(), '', '/admin/teaching/learners?classId=cls-1');
  });

  it('redirects legacy learner detail and import App Router pages to /admin/teaching/learners deep links', async () => {
    await expect(
      TeachingLearnerDetailPage({
        params: Promise.resolve({ learnerId: 'u-42' }),
        searchParams: Promise.resolve({ returnTo: '/admin/teaching/learners?search=bob' }),
      }),
    ).rejects.toThrow('NEXT_REDIRECT:/admin/teaching/learners?search=bob&learnerId=u-42');

    await expect(
      TeachingImportsPage({ searchParams: Promise.resolve({ classId: 'cls-1', view: 'legacy' }) }),
    ).rejects.toThrow('NEXT_REDIRECT:/admin/teaching/learners?classId=cls-1&import=history&importView=legacy');

    await expect(
      TeachingImportNewPage({ searchParams: Promise.resolve({ classId: 'cls-1' }) }),
    ).rejects.toThrow('NEXT_REDIRECT:/admin/teaching/learners?classId=cls-1&import=new');

    await expect(
      TeachingImportDetailPage({
        params: Promise.resolve({ batchId: 'batch-99' }),
        searchParams: Promise.resolve({ classId: 'cls-1' }),
      }),
    ).rejects.toThrow('NEXT_REDIRECT:/admin/teaching/learners?classId=cls-1&importBatchId=batch-99');
  });
});
