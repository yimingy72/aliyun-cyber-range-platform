import React, { useEffect, useState } from 'react';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IdentityOperation, PlatformAccountDetail } from '@/lib/platform-accounts-api';
import type { TeachingClass } from '@/lib/teaching-api';
import { AdminApiError } from '@/lib/api-client';

const mocks = vi.hoisted(() => ({
  searchParams: 'view=current&classId=cls-1&taskId=task-1',
  fetchTeachingClass: vi.fn(),
  updateTeachingClass: vi.fn(),
  bindClassTeacher: vi.fn(),
  fetchTeachingTeacherCandidates: vi.fn(),
  fetchTeachingTeacherOperation: vi.fn(),
  fetchPlatformAccount: vi.fn(),
  revokeAccountRole: vi.fn(),
  fetchOpenStackPricing: vi.fn(),
  fetchOpenStackFlavors: vi.fn(),
  downloadAttachment: vi.fn(),
  theoryRequest: vi.fn(),
}));

if (typeof globalThis.ResizeObserver === 'undefined') {
  class ResizeObserverStub {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  vi.stubGlobal('ResizeObserver', ResizeObserverStub);
}

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(mocks.searchParams),
  usePathname: () => '/admin/teaching/instances',
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
}));

vi.mock('../use-admin-session', () => ({
  useAdminSession: () => ({
    isReady: true,
    token: 'test-token',
    idToken: null,
    refreshToken: null,
    profile: {
      id: 'admin-1',
      username: 'admin',
      role: 'admin',
      isPlatformManager: true,
      permissionGrants: [],
    },
    isAdmin: true,
    sessionGeneration: 1,
    login: vi.fn(),
    logout: vi.fn(),
  }),
}));

vi.mock('@/lib/teaching-api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/teaching-api')>();
  return {
    ...actual,
    fetchTeachingClass: mocks.fetchTeachingClass,
    updateTeachingClass: mocks.updateTeachingClass,
    bindClassTeacher: mocks.bindClassTeacher,
    fetchTeachingTeacherCandidates: mocks.fetchTeachingTeacherCandidates,
    fetchTeachingTeacherOperation: mocks.fetchTeachingTeacherOperation,
  };
});

vi.mock('@/lib/platform-accounts-api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/platform-accounts-api')>();
  return {
    ...actual,
    fetchPlatformAccount: mocks.fetchPlatformAccount,
    revokeAccountRole: mocks.revokeAccountRole,
  };
});

vi.mock('@/lib/admin-api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/admin-api')>();
  return {
    ...actual,
    fetchOpenStackPricing: mocks.fetchOpenStackPricing,
    fetchOpenStackFlavors: mocks.fetchOpenStackFlavors,
  };
});

vi.mock('../teaching-workspace-scope', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../teaching-workspace-scope')>();
  return {
    ...actual,
    useTeachingWorkspaceScope: () => ({
      session: {
        isReady: true,
        token: 'test-token',
        profile: { id: 'admin-1', username: 'admin', role: 'admin', isPlatformManager: true },
      },
      workspace: {
        id: 'ws-1',
        name: '测试空间',
        provider: 'openstack',
        isReadOnly: false,
        capabilities: { powerControl: true, expiryUpdate: true },
      },
      scope: 'ws-1',
      source: 'ws-1:admin-1',
      canLoad: true,
      writableWorkspace: true,
      isPlatformAdmin: true,
    }),
  };
});

vi.mock('../theory/workspace', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../theory/workspace')>();
  return {
    ...actual,
    useTheoryRequest: () => ({
      request: mocks.theoryRequest,
      downloadAttachment: mocks.downloadAttachment,
      canOpen: () => true,
      allowed: () => true,
    }),
    useTheoryRead: () => ({
      data: { items: [], total: 0, page: 1, pageSize: 20 },
      error: null,
      loading: false,
      retry: vi.fn(),
    }),
  };
});

vi.mock('../use-teaching-class-catalog', () => ({
  teachingClassCatalogKey: 'teaching-classes',
  useTeachingClassCatalog: () => ({ data: [], error: null, loading: false, reload: vi.fn() }),
}));

import { OpenStackPricingDialog } from '../openstack-pricing-dialog';
import { PlatformAccountDetailDialog } from '../platform-account-detail-dialog';
import { TeachingClassDetailDialog } from '../teaching-class-detail-dialog';
import { TeachingInstancesScreen } from '../teaching-instances-screen';
import { TeacherAccountDialog } from '../teaching-teacher-account-dialog';
import { useAbortController, useBase64FileReader, useToggleIdList } from './use-async-helpers';

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('useAbortController & async helper referential stability', () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('keeps stable return object and method identities across re-renders and cleans up safely', () => {
    const { result, rerender, unmount } = renderHook(({ tick }) => {
      void tick;
      return useAbortController();
    }, { initialProps: { tick: 0 } });

    const first = result.current;
    rerender({ tick: 1 });
    rerender({ tick: 2 });

    expect(result.current).toBe(first);
    expect(result.current.nextSignal).toBe(first.nextSignal);
    expect(result.current.abort).toBe(first.abort);
    expect(result.current.clear).toBe(first.clear);
    expect(result.current.controllerRef).toBe(first.controllerRef);

    const c1 = result.current.nextSignal();
    expect(c1.signal.aborted).toBe(false);
    expect(result.current.controllerRef.current).toBe(c1);

    const c2 = result.current.nextSignal();
    expect(c1.signal.aborted).toBe(true);
    expect(c2.signal.aborted).toBe(false);
    expect(result.current.controllerRef.current).toBe(c2);

    // Clearing a superseded controller must not wipe the current active one.
    result.current.clear(c1);
    expect(result.current.controllerRef.current).toBe(c2);

    // Unmounting aborts the active controller and clears the ref.
    unmount();
    expect(c2.signal.aborted).toBe(true);
    expect(result.current.controllerRef.current).toBeNull();
  });

  it('does not self-abort an in-flight request when state re-renders inside an effect-guarded component', async () => {
    const signals: AbortSignal[] = [];
    const deferred = createDeferred<string>();

    function Probe() {
      const abort = useAbortController();
      const [busy, setBusy] = useState(false);
      const [resultText, setResultText] = useState('idle');

      useEffect(() => () => abort.abort(), [abort]);

      async function trigger() {
        const controller = abort.nextSignal();
        signals.push(controller.signal);
        setBusy(true);
        const value = await deferred.promise;
        if (!controller.signal.aborted) {
          setResultText(value);
          setBusy(false);
        }
      }

      return (
        <div>
          <button type="button" onClick={() => void trigger()}>run</button>
          <span data-testid="state">{busy ? 'busy' : resultText}</span>
        </div>
      );
    }

    render(<Probe />);
    fireEvent.click(screen.getByRole('button', { name: 'run' }));

    expect(screen.getByTestId('state').textContent).toBe('busy');
    expect(signals).toHaveLength(1);
    expect(signals[0]!.aborted).toBe(false);

    await act(async () => {
      deferred.resolve('done');
    });
    expect(screen.getByTestId('state').textContent).toBe('done');
    expect(signals[0]!.aborted).toBe(false);
  });

  it('keeps stable helper callbacks for useToggleIdList and useBase64FileReader', () => {
    const toggleHook = renderHook(() => useToggleIdList());
    const firstToggle = toggleHook.result.current.toggle;
    const firstClear = toggleHook.result.current.clear;
    act(() => toggleHook.result.current.toggle('a'));
    expect(toggleHook.result.current.toggle).toBe(firstToggle);
    expect(toggleHook.result.current.clear).toBe(firstClear);

    const readerHook = renderHook(() => useBase64FileReader());
    const firstReader = readerHook.result.current;
    readerHook.rerender();
    expect(readerHook.result.current).toBe(firstReader);
  });
});

describe('Wave 4C review regressions (P0-1, P2-1, P2-3)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.searchParams = 'view=current&classId=cls-1&taskId=task-1';
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('Flow 1 (P0-1): TeachingClassDetailDialog fetches once without infinite GET loop and completes save', async () => {
    const baseClass: TeachingClass = {
      id: 'cls-1',
      code: 'CLS-001',
      name: '渗透测试一班',
      createdByUserId: 'admin-1',
      learnerCount: 12,
      cloudWorkspaceId: 'ws-1',
      cloudWorkspace: { id: 'ws-1', displayName: '测试空间', provider: 'openstack' },
      workspaceBindingStatus: 'bound',
      expiresAt: '2030-06-01T12:00:00.000Z',
      lifecycleVersion: 3,
      teacherIds: ['teacher-1'],
      teachers: [{ id: 'teacher-1', loginUsername: 'teacher1', displayName: '张老师', effective: true }],
    };
    mocks.fetchTeachingClass.mockResolvedValue(baseClass);
    const saveDeferred = createDeferred<TeachingClass>();
    let saveSignal: AbortSignal | undefined;
    mocks.updateTeachingClass.mockImplementation((_base, _token, _id, _body, opts?: { signal?: AbortSignal }) => {
      saveSignal = opts?.signal;
      return saveDeferred.promise;
    });

    const onChanged = vi.fn();
    const onClose = vi.fn();
    const onNotice = vi.fn();

    render(
      <TeachingClassDetailDialog
        classRow={baseClass}
        token="test-token"
        profile={{ id: 'admin-1', username: 'admin', role: 'admin', isPlatformManager: true }}
        workspaceId="ws-1"
        isPlatformAdmin
        writable
        onClose={onClose}
        onChanged={onChanged}
        onNotice={onNotice}
      />,
    );

    const nameInput = await screen.findByLabelText('修改班级名称');
    await waitFor(() => expect((nameInput as HTMLInputElement).disabled).toBe(false));
    expect(mocks.fetchTeachingClass).toHaveBeenCalledTimes(1);

    fireEvent.change(nameInput, { target: { value: '渗透测试进阶班' } });
    expect(mocks.fetchTeachingClass).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: '保存班级' }));
    await waitFor(() => expect(mocks.updateTeachingClass).toHaveBeenCalledTimes(1));
    expect(saveSignal?.aborted).toBe(false);
    expect(mocks.fetchTeachingClass).toHaveBeenCalledTimes(1);

    await act(async () => {
      saveDeferred.resolve({ ...baseClass, name: '渗透测试进阶班', lifecycleVersion: 4 });
    });

    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(onNotice).toHaveBeenCalledWith('班级资料已更新。');
  });

  it('P2-3: TeachingClassDetailDialog clears stale teacher candidates on 403 authorization loss from run()', async () => {
    const baseClass: TeachingClass = {
      id: 'cls-1',
      code: 'CLS-001',
      name: '渗透测试一班',
      createdByUserId: 'admin-1',
      learnerCount: 12,
      cloudWorkspaceId: 'ws-1',
      cloudWorkspace: { id: 'ws-1', displayName: '测试空间', provider: 'openstack' },
      workspaceBindingStatus: 'bound',
      expiresAt: '2030-06-01T12:00:00.000Z',
      lifecycleVersion: 3,
      teacherIds: ['teacher-1'],
      teachers: [{ id: 'teacher-1', loginUsername: 'teacher1', displayName: '张老师', effective: true }],
    };
    mocks.fetchTeachingClass.mockResolvedValue(baseClass);
    mocks.fetchTeachingTeacherCandidates
      .mockResolvedValueOnce([{ id: 'teacher-2', loginUsername: 'teacher2', displayName: '李老师' }])
      .mockResolvedValue([]);
    mocks.bindClassTeacher.mockRejectedValueOnce(new AdminApiError(403, '无权访问此班级'));

    render(
      <TeachingClassDetailDialog
        classRow={baseClass}
        token="test-token"
        profile={{ id: 'admin-1', username: 'admin', role: 'admin', isPlatformManager: true }}
        workspaceId="ws-1"
        isPlatformAdmin
        writable
        initialTab="teachers"
        onClose={vi.fn()}
        onChanged={vi.fn()}
        onNotice={vi.fn()}
      />,
    );

    await waitFor(() => expect(mocks.fetchTeachingTeacherCandidates).toHaveBeenCalledTimes(1));
    const combo = screen.getByLabelText('共管老师');
    fireEvent.change(combo, { target: { value: 'teacher-2' } });
    const bindBtn = screen.getByRole('button', { name: '绑定老师' }) as HTMLButtonElement;
    await waitFor(() => expect(bindBtn.disabled).toBe(false));

    // Failing run() with 403 must clear unauthorized detail AND stale candidates.
    fireEvent.click(bindBtn);
    await screen.findByText('无权访问此班级');
    expect(screen.queryByRole('button', { name: '绑定老师' })).toBeNull();

    // After reloading access with empty candidate results, prior 'teacher-2' must NOT be retained.
    fireEvent.click(screen.getByRole('button', { name: '重新加载' }));
    const restoredCombo = await screen.findByLabelText('共管老师');
    fireEvent.change(restoredCombo, { target: { value: 'teacher-2' } });
    expect((screen.getByRole('button', { name: '绑定老师' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('Flow 2 (P0-1): PlatformAccountDetailDialog completes role revocation without self-aborting or locking busy state', async () => {
    const accountDetail: PlatformAccountDetail = {
      id: 'user-2',
      loginUsername: 'teacher.demo',
      displayName: '示范教师',
      status: 'active',
      accountLifecycle: 'staff',
      version: 2,
      cloudWorkspaceId: 'ws-1',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      oidcSubject: 'sub-user-2',
      accessBlockReasons: [],
      modules: ['teaching'],
      classes: [],
      availableClasses: [],
      assignments: [
        {
          id: 'assign-1',
          userId: 'user-2',
          roleKey: 'teacher',
          status: 'active',
          scopeType: 'workspace',
          scopeId: 'ws-1',
          role: {
            id: 'role-1',
            key: 'teacher',
            name: '授课老师',
            description: '授课老师',
            preset: true,
            revision: 1,
            permissions: [],
            availableScopes: ['workspace'],
            assignmentCount: 1,
          },
        },
      ],
      operations: [],
      lastAudit: [],
    };

    mocks.fetchPlatformAccount.mockResolvedValue(accountDetail);
    const revokeDeferred = createDeferred<void>();
    let revokeSignal: AbortSignal | undefined;
    mocks.revokeAccountRole.mockImplementation((_base, _token, _assignmentId, signal?: AbortSignal) => {
      revokeSignal = signal;
      return revokeDeferred.promise;
    });

    const onChanged = vi.fn();
    const onNotice = vi.fn();

    render(
      <PlatformAccountDetailDialog
        id="user-2"
        actorId="admin-1"
        token="test-token"
        writable
        roles={[]}
        onClose={vi.fn()}
        onChanged={onChanged}
        onNotice={onNotice}
      />,
    );

    const rolesTab = await screen.findByRole('tab', { name: '角色与范围' });
    fireEvent.mouseDown(rolesTab);
    fireEvent.click(rolesTab);

    const revokeBtn = await screen.findByRole('button', { name: '撤销' });
    fireEvent.click(revokeBtn);

    const confirmDialog = await screen.findByRole('dialog', { name: '撤销角色授权' });
    const confirmBtn = within(confirmDialog).getByRole('button', { name: '确认撤销' });
    fireEvent.click(confirmBtn);

    await waitFor(() => expect(mocks.revokeAccountRole).toHaveBeenCalledWith(expect.any(String), 'test-token', 'assign-1', expect.any(AbortSignal)));
    // Must stay non-aborted across the setBusy(true) re-render.
    expect(revokeSignal?.aborted).toBe(false);

    await act(async () => {
      revokeDeferred.resolve();
    });

    await waitFor(() => expect(screen.queryByRole('dialog', { name: '撤销角色授权' })).toBeNull());
    expect(onNotice).toHaveBeenCalledWith('角色授权已撤销。');
    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  it('Flow 3 (P0-1): TeachingInstancesScreen completes CSV export without self-aborting on re-render', async () => {
    const exportDeferred = createDeferred<void>();
    let exportSignal: AbortSignal | undefined;
    mocks.downloadAttachment.mockImplementation((_path, _filename, signal?: AbortSignal) => {
      exportSignal = signal;
      return exportDeferred.promise;
    });

    render(<TeachingInstancesScreen mode="single" />);

    const exportBtn = screen.getByRole('button', { name: '导出清单' });
    fireEvent.click(exportBtn);

    await waitFor(() => expect(mocks.downloadAttachment).toHaveBeenCalledTimes(1));
    expect(exportSignal?.aborted).toBe(false);

    await act(async () => {
      exportDeferred.resolve();
    });

    await screen.findByText('已导出任务实例清单。');
    expect(exportSignal?.aborted).toBe(false);
  });

  it('Flow 4 (P0-1): TeacherAccountDialog loads receipt operation once without self-abort loop', async () => {
    const receiptDeferred = createDeferred<IdentityOperation>();
    let receiptSignal: AbortSignal | undefined;
    mocks.fetchTeachingTeacherOperation.mockImplementation((_base, _token, _id, opts?: { signal?: AbortSignal }) => {
      receiptSignal = opts?.signal;
      return receiptDeferred.promise;
    });

    const onUpdate = vi.fn();

    render(
      <TeacherAccountDialog
        action={{ kind: 'receipt', operationId: 'op-teacher-pending-1' }}
        token="test-token"
        workspaceId="ws-1"
        writable
        onClose={vi.fn()}
        onUpdate={onUpdate}
        onNotice={vi.fn()}
      />,
    );

    await waitFor(() => expect(mocks.fetchTeachingTeacherOperation).toHaveBeenCalledTimes(1));
    expect(receiptSignal?.aborted).toBe(false);
    expect(screen.getByRole('status').textContent).toContain('正在查询进度');

    await act(async () => {
      receiptDeferred.resolve({
        id: 'op-teacher-pending-1',
        kind: 'teacher_create',
        status: 'completed',
        stage: 'done',
        message: '教师账号创建已完成。',
        errorCode: null,
        requiresReview: false,
        retryable: false,
        credentialAvailable: false,
        allowedActions: [],
        affectedClasses: [],
        reconciliation: {
          subject: null,
          username: 'teacher.new',
          cloudWorkspaceId: 'ws-1',
          roles: [],
          status: 'active',
          expectedUpdatedAt: '2026-01-01T00:00:00.000Z',
        },
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      });
    });

    await screen.findByLabelText('身份操作进度');
    expect(screen.getByText('已完成')).toBeTruthy();
    expect(mocks.fetchTeachingTeacherOperation).toHaveBeenCalledTimes(1);
    expect(receiptSignal?.aborted).toBe(false);
    expect(onUpdate).toHaveBeenCalledTimes(1);
  });

  it('P2-1: OpenStackPricingDialog respects open={false} without rendering dialog or fetching pricing', async () => {
    mocks.fetchOpenStackPricing.mockResolvedValue({
      currentVersion: null,
      versions: [],
    });
    mocks.fetchOpenStackFlavors.mockResolvedValue([]);

    const view = render(
      <OpenStackPricingDialog
        apiBaseUrl="http://localhost:3001"
        token="test-token"
        workspaceId="ws-1"
        open={false}
        onOpenChange={vi.fn()}
        onSaved={vi.fn()}
      />,
    );

    expect(screen.queryByRole('dialog')).toBeNull();
    expect(mocks.fetchOpenStackPricing).not.toHaveBeenCalled();

    view.rerender(
      <OpenStackPricingDialog
        apiBaseUrl="http://localhost:3001"
        token="test-token"
        workspaceId="ws-1"
        open
        onOpenChange={vi.fn()}
        onSaved={vi.fn()}
      />,
    );

    await screen.findByRole('dialog');
    await waitFor(() => expect(mocks.fetchOpenStackPricing).toHaveBeenCalledTimes(1));
  });
});
