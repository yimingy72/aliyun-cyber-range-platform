import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AdminProfile, CloudWorkspaceView } from '@/lib/admin-types';
import { createAdminHeaders } from '@/lib/admin-api';
import { clearAdminSession, readAdminSession, writeAdminSession } from '@/lib/admin-auth-storage';
import { readCloudWorkspaceSelection, readStoredCloudWorkspaceSelection, setCloudWorkspaceSelection } from '@/lib/cloud-workspace-selection';

const { profile, current, select } = vi.hoisted(() => ({ profile: vi.fn(), current: vi.fn(), select: vi.fn() }));
vi.mock('@/lib/admin-api', async () => ({
  ...(await vi.importActual<typeof import('@/lib/admin-api')>('@/lib/admin-api')),
  fetchAuthenticatedAdminProfile: profile,
  fetchCurrentCloudWorkspace: current,
  switchCloudWorkspace: select,
}));
import { CloudWorkspaceProvider, useCloudWorkspace } from './cloud-workspace-provider';

const ali: CloudWorkspaceView = {
  id: 'ali', provider: 'alibaba_cloud', accountUid: '111', displayName: '阿里训练', isReadOnly: false,
  activeCloudAccountContextId: null, contexts: [], capabilities: { provisioning: true, imageImport: true, billingSync: true },
};
const openstack: CloudWorkspaceView = { ...ali, id: 'os-1', provider: 'openstack', displayName: '私有云训练' };

function TestPage() {
  const state = useCloudWorkspace()!;
  return (
    <>
      <span>{state.isReady ? state.workspace?.displayName ?? '未绑定' : '未恢复'}</span>
      {state.error ? <p role="alert">{state.error}</p> : null}
      <button onClick={() => void state.switchTo('os-1').catch(() => undefined)}>切换私有云</button>
      <button onClick={() => void state.refreshCurrent()}>刷新配置</button>
      <button onClick={state.resetSelection}>使用默认账号</button>
      {state.isReady && state.profile?.isPlatformManager === true ? <button>绑定云账号</button> : null}
    </>
  );
}

describe('CloudWorkspaceProvider', () => {
  beforeEach(() => {
    window.localStorage.clear(); window.sessionStorage.clear(); clearAdminSession();
    profile.mockReset(); current.mockReset(); select.mockReset();
    writeAdminSession({ token: 'fixture-token', profile: { id: 'root', username: 'admin', role: 'admin', isPlatformManager: true } });
    profile.mockResolvedValue({ id: 'root', username: 'admin', role: 'admin', isPlatformManager: true, cloudWorkspaceId: null });
    current.mockResolvedValue(ali);
    select.mockResolvedValue(openstack);
    setCloudWorkspaceSelection('root', null);
  });
  afterEach(cleanup);

  it('waits for verified profile/workspace and discards saved cross-workspace scope if manager rights drop', async () => {
    setCloudWorkspaceSelection('root', 'os-1');
    let verify!: (value: AdminProfile) => void;
    profile.mockImplementationOnce(() => new Promise(resolve => { verify = resolve; }));
    current.mockResolvedValueOnce(openstack);
    render(<CloudWorkspaceProvider><TestPage /></CloudWorkspaceProvider>);

    await waitFor(() => expect(current).toHaveBeenCalledWith(expect.any(String), 'fixture-token', 'os-1'));
    expect(screen.getByText('未恢复')).toBeTruthy();
    await act(async () => verify({ id: 'root', username: 'operator', role: 'admin', isPlatformManager: false, cloudWorkspaceId: 'ali' }));
    expect(await screen.findByText('阿里训练')).toBeTruthy();
    expect(current).toHaveBeenLastCalledWith(expect.any(String), 'fixture-token', null);
    expect(readCloudWorkspaceSelection()).toBe('ali');
  });

  it('preserves explicit workspace through token renewal and guards against stale refresh races', async () => {
    setCloudWorkspaceSelection('root', 'ali');
    render(<CloudWorkspaceProvider><TestPage /></CloudWorkspaceProvider>);
    await screen.findByText('阿里训练');

    let staleResolve!: (v: CloudWorkspaceView) => void;
    current.mockImplementationOnce(() => new Promise(done => { staleResolve = done; }));
    fireEvent.click(screen.getByText('刷新配置'));
    fireEvent.click(screen.getByText('切换私有云'));
    await screen.findByText('私有云训练');
    await act(async () => staleResolve({ ...ali, displayName: '旧阿里配置' }));
    expect(screen.getByText('私有云训练')).toBeTruthy();
    expect(readCloudWorkspaceSelection()).toBe('os-1');

    await act(async () => {
      writeAdminSession({ token: 'renewed-token', profile: { id: 'root', username: 'admin', role: 'admin', isPlatformManager: true } });
    });
    expect(screen.getByText('私有云训练')).toBeTruthy();
  });

  it('fails closed on forbidden saved scope, allows reset, and discards responses after expiry', async () => {
    setCloudWorkspaceSelection('root', 'forbidden');
    current.mockRejectedValueOnce(new Error('工作空间不可访问'));
    render(<CloudWorkspaceProvider><TestPage /></CloudWorkspaceProvider>);
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', '工作空间不可访问');
    fireEvent.click(screen.getByText('使用默认账号'));
    await screen.findByText('阿里训练');
    cleanup();

    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      current.mockReset();
      const payload = Buffer.from(JSON.stringify({ exp: Math.floor(now / 1000) + 10 })).toString('base64url');
      writeAdminSession({ token: `eyJ9.${payload}.fixture`, profile: { id: 'root', username: 'admin', role: 'admin' } });
      let finish!: (result: CloudWorkspaceView) => void;
      current.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
      render(<CloudWorkspaceProvider><TestPage /></CloudWorkspaceProvider>);
      await waitFor(() => expect(current).toHaveBeenCalledTimes(1));
      clock.mockReturnValue(now + 11_000);
      await act(async () => finish(ali));
      expect(readAdminSession()).toBeNull();
    } finally {
      clock.mockRestore();
    }
  });

  it('enforces non-admin workspace scoping and sanitizes non-admin workspace errors', async () => {
    const member: AdminProfile = {
      id: 'root', username: 'member', role: 'user', rbacMode: 'enforce', isPlatformManager: false,
      cloudWorkspaceId: 'ali', modules: ['range'], workspaceOptional: false, permissions: [],
      permissionGrants: [{ scopeType: 'workspace', scopeId: 'ali', permissions: ['module.range.access'] }],
    };
    setCloudWorkspaceSelection('root', 'os-1');
    writeAdminSession({ token: 'member-token', profile: member });
    profile.mockResolvedValue(member);
    render(<CloudWorkspaceProvider><TestPage /></CloudWorkspaceProvider>);
    await screen.findByText('阿里训练');
    expect(current).toHaveBeenCalledWith(expect.any(String), 'member-token', null);
    expect(readStoredCloudWorkspaceSelection('root')).toBe('ali');
    expect(createAdminHeaders('member-token')['x-cloud-workspace-id']).toBe('ali');
    fireEvent.click(screen.getByText('切换私有云'));
    expect(select).not.toHaveBeenCalled();
    cleanup();

    current.mockRejectedValueOnce(new Error('云空间 space-b 不可访问'));
    render(<CloudWorkspaceProvider><TestPage /></CloudWorkspaceProvider>);
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', '账号配置加载失败，请重试或联系管理员。');
  });

  it('clears workspace when permissions revoke cloud access', async () => {
    render(<CloudWorkspaceProvider><TestPage /></CloudWorkspaceProvider>);
    await screen.findByText('阿里训练');
    const learner: AdminProfile = {
      id: 'root', username: 'learner', role: 'user', isPlatformManager: false,
      rbacMode: 'enforce', modules: [], permissions: ['account.self.read'], permissionGrants: [], workspaceOptional: true,
    };
    profile.mockResolvedValue(learner);
    await act(async () => { writeAdminSession({ token: 'learner-token', profile: learner }); });
    await screen.findByText('未绑定');
    expect(readCloudWorkspaceSelection()).toBeNull();
  });
});
