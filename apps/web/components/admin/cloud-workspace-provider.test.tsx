import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AdminProfile, CloudWorkspaceView } from '@/lib/admin-types';
import { createAdminHeaders } from '@/lib/admin-api';
import { clearAdminSession, readAdminSession, writeAdminSession } from '@/lib/admin-auth-storage';
import { readCloudWorkspaceSelection, readStoredCloudWorkspaceSelection, setCloudWorkspaceSelection } from '@/lib/cloud-workspace-selection';
const { profile, current, select } = vi.hoisted(() => ({ profile: vi.fn(), current: vi.fn(), select: vi.fn() }));
vi.mock('@/lib/admin-api', async () => ({ ...await vi.importActual<typeof import('@/lib/admin-api')>('@/lib/admin-api'), fetchAuthenticatedAdminProfile: profile, fetchCurrentCloudWorkspace: current, switchCloudWorkspace: select }));
import { CloudWorkspaceProvider, useCloudWorkspace } from './cloud-workspace-provider';
const ali: CloudWorkspaceView = { id: 'ali', provider: 'alibaba_cloud', accountUid: '111', displayName: '阿里训练', isReadOnly: false, activeCloudAccountContextId: null, contexts: [], capabilities: { provisioning: true, imageImport: true, billingSync: true } };
const tencent = { ...ali, id: 'tencent', provider: 'tencent_cloud' as const, displayName: '腾讯训练' };
function TestPage() {
  const state = useCloudWorkspace()!;
  return <><span>{state.isReady ? state.workspace?.displayName ?? '未绑定' : '未恢复'}</span>{state.error ? <p role="alert">{state.error}</p> : null}<button onClick={() => void state.switchTo('tencent').catch(() => undefined)}>切换腾讯</button><button onClick={() => void state.refreshCurrent()}>刷新配置</button><button onClick={state.resetSelection}>使用默认账号</button>{state.isReady && state.profile?.isPlatformManager === true ? <button>绑定云账号</button> : null}</>;
}
describe('cloud workspace request selection', () => {
  beforeEach(() => {
    window.localStorage.clear(); window.sessionStorage.clear(); clearAdminSession(); vi.clearAllMocks();
    writeAdminSession({ token: 'fixture-token', profile: { id: 'root', username: 'admin', role: 'admin' } });
    profile.mockResolvedValue({ id: 'root', username: 'admin', role: 'admin', isPlatformManager: true, cloudWorkspaceId: null });
    current.mockResolvedValue(ali); select.mockResolvedValue(tencent); setCloudWorkspaceSelection('root', null);
  });
  afterEach(cleanup);
  it('waits for verified profile and workspace before establishing a business request scope', async () => {
    let resolve!: (value: typeof ali) => void; current.mockImplementation(() => new Promise(done => { resolve = done; }));
    render(<CloudWorkspaceProvider><TestPage /></CloudWorkspaceProvider>);
    expect(screen.getByText('未恢复')).toBeTruthy(); expect(readCloudWorkspaceSelection()).toBeNull();
    await waitFor(() => expect(current).toHaveBeenCalledTimes(1));
    await act(async () => resolve(ali));
    expect(await screen.findByText('阿里训练')).toBeTruthy(); expect(readCloudWorkspaceSelection()).toBe('ali');
  });
  it('starts the saved workspace read in parallel but discards it when the verified role loses cross-workspace access', async () => {
    writeAdminSession({ token: 'fixture-token', profile: { id: 'root', username: 'operator', role: 'admin', isPlatformManager: true } });
    setCloudWorkspaceSelection('root', 'tencent');
    let verify!: (value: AdminProfile) => void;
    profile.mockImplementationOnce(() => new Promise(resolve => { verify = resolve; }));
    current.mockResolvedValueOnce(tencent);
    render(<CloudWorkspaceProvider><TestPage /></CloudWorkspaceProvider>);

    await waitFor(() => expect(current).toHaveBeenCalledWith(expect.any(String), 'fixture-token', 'tencent'));
    expect(screen.getByText('未恢复')).toBeTruthy();
    expect(screen.queryByText('腾讯训练')).toBeNull();

    await act(async () => verify({ id: 'root', username: 'operator', role: 'admin', isPlatformManager: false, cloudWorkspaceId: 'ali' }));
    expect(await screen.findByText('阿里训练')).toBeTruthy();
    expect(current).toHaveBeenLastCalledWith(expect.any(String), 'fixture-token', null);
    expect(readCloudWorkspaceSelection()).toBe('ali');
  });
  it('keeps an explicit window selection through token renewal and switches only on a deliberate action', async () => {
    setCloudWorkspaceSelection('root', 'ali');
    render(<CloudWorkspaceProvider><TestPage /></CloudWorkspaceProvider>);
    await screen.findByText('阿里训练');
    expect(current).toHaveBeenCalledWith(expect.any(String), 'fixture-token', 'ali');
    fireEvent.click(screen.getByText('切换腾讯'));
    await screen.findByText('腾讯训练'); expect(readCloudWorkspaceSelection()).toBe('tencent');
    await act(async () => { writeAdminSession({ token: 'renewed-token', profile: { id: 'root', username: 'admin', role: 'admin', isPlatformManager: true } }); });
    expect(screen.getByText('腾讯训练')).toBeTruthy(); expect(current).toHaveBeenCalledTimes(1);
  });
  it('fails closed for an invalid saved scope and allows an explicit reset', async () => {
    setCloudWorkspaceSelection('root', 'forbidden'); current.mockRejectedValueOnce(new Error('工作空间不可访问'));
    render(<CloudWorkspaceProvider><TestPage /></CloudWorkspaceProvider>);
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', '工作空间不可访问');
    expect(screen.queryByText('阿里训练')).toBeNull(); expect(readCloudWorkspaceSelection()).toBe('forbidden');
    fireEvent.click(screen.getByText('使用默认账号'));
    await screen.findByText('阿里训练'); expect(current).toHaveBeenLastCalledWith(expect.any(String), 'fixture-token', null);
  });
  it('keeps the previous selection if the switch fails or replies with a different workspace', async () => {
    select.mockResolvedValue({ ...tencent, id: 'other' });
    render(<CloudWorkspaceProvider><TestPage /></CloudWorkspaceProvider>); await screen.findByText('阿里训练');
    fireEvent.click(screen.getByText('切换腾讯')); await waitFor(() => expect(select).toHaveBeenCalledTimes(1));
    expect(screen.getByText('阿里训练')).toBeTruthy(); expect(readCloudWorkspaceSelection()).toBe('ali');
  });
  it('waits for token renewal instead of querying metadata with an expiring credential', async () => {
    const token = (expiresAt: number) => `${Buffer.from('{}').toString('base64url')}.${Buffer.from(JSON.stringify({ exp: expiresAt })).toString('base64url')}.fixture`;
    const initial = { token: token(Math.floor(Date.now() / 1000) - 1), refreshToken: 'fixture-refresh', profile: { id: 'root', username: 'admin', role: 'admin' as const } };
    writeAdminSession(initial); render(<CloudWorkspaceProvider><TestPage /></CloudWorkspaceProvider>);
    expect(current).not.toHaveBeenCalled();
    await act(async () => writeAdminSession({ ...initial, token: token(Math.floor(Date.now() / 1000) + 3600) }));
    await screen.findByText('阿里训练'); expect(current).toHaveBeenCalledTimes(1);
  });
  it('does not let a delayed refresh from A replace B after a same-user account switch', async () => {
    render(<CloudWorkspaceProvider><TestPage /></CloudWorkspaceProvider>); await screen.findByText('阿里训练');
    let resolve!: (value: CloudWorkspaceView) => void;
    current.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    fireEvent.click(screen.getByText('刷新配置'));
    fireEvent.click(screen.getByText('切换腾讯'));
    await screen.findByText('腾讯训练'); expect(readCloudWorkspaceSelection()).toBe('tencent');
    await act(async () => { resolve({ ...ali, displayName: '旧阿里配置' }); });
    expect(screen.getByText('腾讯训练')).toBeTruthy(); expect(screen.queryByText('旧阿里配置')).toBeNull();
    expect(readCloudWorkspaceSelection()).toBe('tencent');
  });
  it('restores the latest selection if it changes while the initial workspace read is pending', async () => {
    let finish!: (result: CloudWorkspaceView) => void;
    setCloudWorkspaceSelection('root', 'ali');
    current.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; })).mockResolvedValue(tencent);
    render(<CloudWorkspaceProvider><TestPage /></CloudWorkspaceProvider>);
    await waitFor(() => expect(current).toHaveBeenCalledWith(expect.any(String), 'fixture-token', 'ali'));
    setCloudWorkspaceSelection('root', 'tencent');
    await act(async () => finish(ali));
    await screen.findByText('腾讯训练');
    expect(readStoredCloudWorkspaceSelection('root')).toBe('tencent');
    expect(current).toHaveBeenLastCalledWith(expect.any(String), 'fixture-token', 'tencent');
  });
  it('discards an initial workspace response if the login expired during the read', async () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      const payload = Buffer.from(JSON.stringify({ exp: Math.floor(now / 1000) + 10 })).toString('base64url');
      writeAdminSession({ token: `eyJ9.${payload}.fixture`, profile: { id: 'root', username: 'admin', role: 'admin' } });
      let finish!: (result: CloudWorkspaceView) => void;
      current.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
      render(<CloudWorkspaceProvider><TestPage /></CloudWorkspaceProvider>);
      await waitFor(() => expect(current).toHaveBeenCalledTimes(1));
      clock.mockReturnValue(now + 11_000);
      await act(async () => finish(ali));
      expect(readAdminSession()).toBeNull();
      expect(screen.queryByText('阿里训练')).toBeNull();
    } finally {
      clock.mockRestore();
    }
  });
  it('keeps the newer refresh when concurrent requests resolve in reverse order', async () => {
    render(<CloudWorkspaceProvider><TestPage /></CloudWorkspaceProvider>); await screen.findByText('阿里训练');
    let older!: (value: CloudWorkspaceView) => void; let newer!: (value: CloudWorkspaceView) => void;
    current.mockImplementationOnce(() => new Promise(done => { older = done; })).mockImplementationOnce(() => new Promise(done => { newer = done; }));
    fireEvent.click(screen.getByText('刷新配置')); fireEvent.click(screen.getByText('刷新配置'));
    await act(async () => { newer({ ...ali, displayName: '最新阿里配置' }); });
    expect(screen.getByText('最新阿里配置')).toBeTruthy();
    await act(async () => { older({ ...ali, displayName: '旧阿里配置' }); });
    expect(screen.getByText('最新阿里配置')).toBeTruthy(); expect(screen.queryByText('旧阿里配置')).toBeNull();
    expect(readCloudWorkspaceSelection()).toBe('ali');
  });
  it('retains server-verified management permission when an older same-identity session writer drops extra fields', async () => {
    render(<CloudWorkspaceProvider><TestPage /></CloudWorkspaceProvider>); await screen.findByText('阿里训练');
    expect(screen.getByRole('button', { name: '绑定云账号' })).toBeTruthy();
    await act(async () => { writeAdminSession({ token: 'fixture-token', profile: { id: 'root', username: 'admin', role: 'admin' } }); });
    expect(screen.getByRole('button', { name: '绑定云账号' })).toBeTruthy();
    expect(current).toHaveBeenCalledTimes(1);
  });
  it('invalidates verified management permission immediately when the identity changes and waits for new verification', async () => {
    render(<CloudWorkspaceProvider><TestPage /></CloudWorkspaceProvider>); await screen.findByText('阿里训练');
    let resolveProfile!: (value: Record<string, unknown>) => void;
    profile.mockImplementationOnce(() => new Promise(done => { resolveProfile = done; }));
    await act(async () => { writeAdminSession({ token: 'member-token', profile: { id: 'member', username: 'operator', role: 'admin', isPlatformManager: true } }); });
    expect(screen.queryByRole('button', { name: '绑定云账号' })).toBeNull();
    expect(screen.getByText('未恢复')).toBeTruthy();
    await act(async () => { resolveProfile({ id: 'member', username: 'operator', role: 'admin', isPlatformManager: false }); });
    await screen.findByText('阿里训练');
    expect(screen.queryByRole('button', { name: '绑定云账号' })).toBeNull();
  });
  it('clears a stale workspace when the verified account no longer needs cloud access', async () => {
    const learner = { id: 'root', username: 'learner', role: 'user' as const, rbacMode: 'enforce' as const,
      modules: [], permissions: ['account.self.read'], permissionGrants: [], workspaceOptional: true };
    setCloudWorkspaceSelection('root', 'old-space');
    writeAdminSession({ token: 'learner-token', profile: learner });
    profile.mockResolvedValue(learner);
    render(<CloudWorkspaceProvider><TestPage /></CloudWorkspaceProvider>);
    await screen.findByText('未绑定');
    expect(current).not.toHaveBeenCalled();
    expect(readCloudWorkspaceSelection()).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });
  it('restores a teaching workspace for a teacher with no range access', async () => {
    const teacher = { id: 'root', username: 'teacher', role: 'user' as const, rbacMode: 'enforce' as const,
      modules: ['teaching' as const], permissions: ['module.teaching.access', 'teaching.class.read'],
      permissionGrants: [{ scopeType: 'workspace' as const, scopeId: 'ali', permissions: ['module.teaching.access', 'teaching.class.read'] }], workspaceOptional: true };
    writeAdminSession({ token: 'teacher-token', profile: teacher }); profile.mockResolvedValue(teacher);
    render(<CloudWorkspaceProvider><TestPage /></CloudWorkspaceProvider>);
    await screen.findByText('阿里训练');
    expect(current).toHaveBeenCalledWith(expect.any(String), 'teacher-token', null);
    expect(readCloudWorkspaceSelection()).toBe('ali');
    expect(screen.queryByRole('button', { name: '绑定云账号' })).toBeNull();
  });
  it('keeps personal account access ready when a teacher has no available workspace', async () => {
    const teacher = { id: 'root', username: 'teacher', role: 'user' as const, rbacMode: 'enforce' as const,
      modules: ['teaching' as const], permissions: ['teaching.class.read'], permissionGrants: [], workspaceOptional: true };
    writeAdminSession({ token: 'teacher-token', profile: teacher }); profile.mockResolvedValue(teacher); current.mockResolvedValue(null);
    render(<CloudWorkspaceProvider><TestPage /></CloudWorkspaceProvider>);
    await screen.findByText('未绑定');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(readCloudWorkspaceSelection()).toBeNull();
  });
  it.each(['teaching', 'range'] as const)('ignores a non-admin %s account’s stored cross-workspace selection and rejects manual switching', async moduleName => {
    const member: AdminProfile = { id: 'root', username: 'member', role: 'user', rbacMode: 'enforce', isPlatformManager: false,
      cloudWorkspaceId: 'ali', modules: [moduleName], workspaceOptional: moduleName !== 'range',
      permissions: [],
      permissionGrants: [{ scopeType: 'workspace', scopeId: 'ali', permissions: [`module.${moduleName}.access`] }] };
    setCloudWorkspaceSelection('root', 'tencent');
    writeAdminSession({ token: 'member-token', profile: member }); profile.mockResolvedValue(member);
    render(<CloudWorkspaceProvider><TestPage /></CloudWorkspaceProvider>);
    await screen.findByText('阿里训练');
    expect(current).toHaveBeenCalledWith(expect.any(String), 'member-token', null);
    expect(readStoredCloudWorkspaceSelection('root')).toBe('ali');
    expect(createAdminHeaders('member-token')['x-cloud-workspace-id']).toBe('ali');
    fireEvent.click(screen.getByText('切换腾讯'));
    await act(async () => undefined);
    expect(select).not.toHaveBeenCalled();
    expect(screen.getByText('阿里训练')).toBeTruthy();
  });
  it('refreshes a fixed account from the server without sending a client-selected workspace', async () => {
    const member: AdminProfile = { id: 'root', username: 'member', role: 'user', rbacMode: 'enforce', isPlatformManager: false,
      cloudWorkspaceId: 'ali', modules: ['range'], workspaceOptional: false, permissions: [], permissionGrants: [] };
    writeAdminSession({ token: 'member-token', profile: member }); profile.mockResolvedValue(member);
    render(<CloudWorkspaceProvider><TestPage /></CloudWorkspaceProvider>); await screen.findByText('阿里训练');
    setCloudWorkspaceSelection('root', 'tencent'); current.mockResolvedValueOnce(ali);
    fireEvent.click(screen.getByText('刷新配置'));
    await waitFor(() => expect(current).toHaveBeenCalledTimes(2));
    expect(current).toHaveBeenLastCalledWith(expect.any(String), 'member-token', null);
    await waitFor(() => expect(readCloudWorkspaceSelection()).toBe('ali'));
    expect(screen.queryByText('腾讯训练')).toBeNull();
  });
  it('keeps account configuration errors free of workspace implementation details for non-admin users', async () => {
    const member: AdminProfile = { id: 'root', username: 'member', role: 'user', rbacMode: 'enforce', modules: ['range'], workspaceOptional: false,
      permissions: [], permissionGrants: [] };
    writeAdminSession({ token: 'member-token', profile: member }); profile.mockResolvedValue(member);
    current.mockRejectedValueOnce(new Error('云空间 space-b 不可访问，请重新选择工作空间'));
    render(<CloudWorkspaceProvider><TestPage /></CloudWorkspaceProvider>);
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', '账号配置加载失败，请重试或联系管理员。');
    expect(screen.queryByText(/space-b/)).toBeNull();
  });
  it('revalidates changed authorization for the same user without restoring revoked cloud access', async () => {
    render(<CloudWorkspaceProvider><TestPage /></CloudWorkspaceProvider>);
    await screen.findByText('阿里训练');
    const learner = { id: 'root', username: 'learner', role: 'user' as const, isPlatformManager: false,
      rbacMode: 'enforce' as const, modules: [], permissions: ['account.self.read'], permissionGrants: [], workspaceOptional: true };
    profile.mockResolvedValue(learner);
    await act(async () => { writeAdminSession({ token: 'learner-token', profile: learner }); });
    await screen.findByText('未绑定');
    expect(screen.queryByRole('button', { name: '绑定云账号' })).toBeNull();
    expect(current).toHaveBeenCalledTimes(1);
    expect(readCloudWorkspaceSelection()).toBeNull();
  });

});
