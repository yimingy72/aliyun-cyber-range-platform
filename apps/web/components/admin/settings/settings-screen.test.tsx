import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CloudWorkspaceView } from '@/lib/admin-types';

const { list, save, backup, remove, select, replace, logout, state } = vi.hoisted(() => ({ list: vi.fn(), save: vi.fn(), backup: vi.fn(), remove: vi.fn(), select: vi.fn(), replace: vi.fn(), logout: vi.fn(), state: { manager: true, sessionManager: true, active: true, workspaceId: 'ali' } }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ replace }) }));
vi.mock('@/lib/admin-api', async () => ({ ...await vi.importActual<typeof import('@/lib/admin-api')>('@/lib/admin-api'), fetchCloudWorkspaces: list, saveCloudAccount: save, platformBackup: backup, deleteCloudAccount: remove }));
vi.mock('../use-admin-session', () => ({ useAdminSession: () => ({ token: 'fixture-token', profile: { id: 'root', username: 'admin', role: 'admin', isPlatformManager: state.sessionManager }, isAdmin: true, isReady: true, logout }) }));
vi.mock('../cloud-workspace-provider', () => ({ cloudProviderLabel: (provider: string) => provider === 'tencent_cloud' ? '腾讯云' : '阿里云', useCloudWorkspace: () => ({ workspace: state.workspaceId === 'legacy-unbound' ? legacy : ali, profile: { id: 'root', username: 'admin', role: 'admin', isPlatformManager: state.manager }, isReady: true, isSwitching: false, refreshCurrent: async () => undefined, switchTo: select }) }));
vi.mock('../admin-page-cache', () => ({ useAdminRouteIsActive: () => state.active }));
import { SettingsScreen } from './settings-screen';
import { AdminApiError } from '@/lib/admin-api';
const ali: CloudWorkspaceView = { id: 'ali', provider: 'alibaba_cloud', accountUid: '111', displayName: '杭州训练账号', isReadOnly: false, activeCloudAccountContextId: 'ctx-ali', contexts: [{ id: 'ctx-ali', cloudWorkspaceId: 'ali', provider: 'alibaba_cloud', accountUid: '111', displayName: '杭州', regionId: 'cn-hangzhou', zoneId: 'cn-hangzhou-h', isActive: true, status: 'ready', imageImportBucket: 'owned-bucket', bucketStatus: 'ready' }], capabilities: { provisioning: true, imageImport: true, billingSync: true } };
const tencent: CloudWorkspaceView = { ...ali, id: 'tencent', provider: 'tencent_cloud', accountUid: '222', displayName: '南京训练账号', activeCloudAccountContextId: 'ctx-tencent', contexts: [{ ...ali.contexts[0]!, id: 'ctx-tencent', cloudWorkspaceId: 'tencent', provider: 'tencent_cloud', accountUid: '222', regionId: 'ap-nanjing', zoneId: 'ap-nanjing-1', imageImportBucket: '' }] };
const legacy: CloudWorkspaceView = { id: 'legacy-unbound', provider: 'alibaba_cloud', accountUid: null, displayName: '历史未绑定来源', isReadOnly: true, activeCloudAccountContextId: null, contexts: [], capabilities: { provisioning: false, imageImport: false, billingSync: false } };
function openTencent() { fireEvent.mouseDown(screen.getByRole('tab', { name: '腾讯云' }), { button: 0, ctrlKey: false }); }
async function openMore(name: string) {
  fireEvent.keyDown(await screen.findByRole('button', { name: `账号“${name}”的更多操作` }), { key: 'ArrowDown' });
  await screen.findByRole('menu');
}
function fillTencent() {
  fireEvent.click(screen.getByRole('button', { name: '绑定腾讯云账号' }));
  fireEvent.change(screen.getByLabelText('SecretId'), { target: { value: 'fixture-secret-id' } });
  fireEvent.change(screen.getByLabelText('SecretKey'), { target: { value: 'fixture-secret-key' } });
}
const accountForms = [
  { providerName: '阿里云', workspace: ali, idLabel: 'AccessKey ID', secretLabel: 'AccessKey Secret' },
  { providerName: '腾讯云', workspace: tencent, idLabel: 'SecretId', secretLabel: 'SecretKey' },
];
function expectCredentialsOnly(dialog: HTMLElement, idLabel: string, secretLabel: string) {
  const form = within(dialog).getByRole('form', { name: '云账号绑定表单' });
  const fields = Array.from(form.querySelectorAll('input'));
  expect(fields.map(field => field.name).sort()).toEqual(['accessKeyId', 'accessKeySecret']);
  expect(form.querySelectorAll('select, textarea, [role="combobox"]')).toHaveLength(0);
  const id = within(form).getByLabelText(idLabel) as HTMLInputElement;
  const secret = within(form).getByLabelText(secretLabel) as HTMLInputElement;
  expect(id.required).toBe(true);
  expect(secret.required).toBe(true);
  expect(secret.type).toBe('password');
  expect(secret.autocomplete).toBe('new-password');
  expect(id.value).toBe('');
  expect(secret.value).toBe('');
  expect(document.activeElement).toBe(id);
}
describe('settings cloud workspaces', () => {
  beforeEach(() => { vi.clearAllMocks(); state.manager = true; state.sessionManager = true; state.active = true; state.workspaceId = 'ali'; list.mockResolvedValue([ali, tencent]); save.mockResolvedValue(tencent.contexts[0]); select.mockResolvedValue(undefined); remove.mockResolvedValue({ id: tencent.id, provider: tencent.provider, accountUid: tencent.accountUid, displayName: tencent.displayName, deletedAt: '2026-10-10T00:00:00Z', retainedData: true }); });
  afterEach(() => { cleanup(); delete document.documentElement.dataset.platformTheme; });
  it('opens the short bucket form in a compact dialog and restores focus on cancel', async () => {
    render(<SettingsScreen />);
    await openMore(ali.displayName);
    fireEvent.click(screen.getByRole('menuitem', { name: '镜像导入存储桶' }));
    const dialog = await screen.findByRole('dialog', { name: '镜像导入存储桶' });
    expect(dialog.classList.contains('admin-dialog-size-compact')).toBe(true);
    expect(within(dialog).getByLabelText('OSS Bucket 名称')).toHaveProperty('value', 'owned-bucket');
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: `账号“${ali.displayName}”的更多操作` })));
  });
  it('requires an explicit backup bucket even when the account already has an image import bucket', async () => {
    const location = { bucket: 'teaching-backup', regionId: 'cn-beijing' };
    backup.mockResolvedValueOnce({ state: 'idle', message: '', location: null })
      .mockResolvedValue({ state: 'empty', message: '此桶中尚无该账号的完整平台备份。', location });
    render(<SettingsScreen apiBaseUrl="https://fixture.invalid" />);
    await openMore(ali.displayName);
    fireEvent.click(screen.getByRole('menuitem', { name: '平台数据备份' }));
    const field = await screen.findByLabelText('备份桶名称') as HTMLInputElement;
    expect(field.closest('[data-slot="sheet-content"]')).toBeTruthy();
    expect(field.value).toBe('');
    expect(screen.queryByRole('button', { name: '备份到 OSS' })).toBeNull();
    fireEvent.change(field, { target: { value: location.bucket } });
    fireEvent.change(screen.getByLabelText('桶所在地域'), { target: { value: location.regionId } });
    fireEvent.click(screen.getByRole('button', { name: '绑定并检测备份' }));
    expect(await screen.findByText(location.bucket)).toBeTruthy();
    expect(backup).toHaveBeenCalledWith('https://fixture.invalid', 'fixture-token', ali.id, 'bind', location);
    expect(screen.getByRole('button', { name: '备份到 OSS' })).toBeTruthy();
  });
  it('filters providers without switching data and keeps image queries out of settings', async () => {
    render(<SettingsScreen apiBaseUrl="https://fixture.invalid" />);
    await screen.findByText('111');
    expect(screen.queryByText('222')).toBeNull();
    openTencent();
    expect(await screen.findByText('222')).toBeTruthy();
    expect(screen.queryByText('111')).toBeNull();
    expect(select).not.toHaveBeenCalled();
    expect(screen.queryByRole('table', { name: '腾讯云镜像目录' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /切换到此账号/ }));
    await waitFor(() => expect(select).toHaveBeenCalledWith('tencent'));
  });
  it.each(accountForms)('binds $providerName using only fresh credentials without switching or retaining them', async ({ providerName, workspace, idLabel, secretLabel }) => {
    save.mockResolvedValue(workspace.contexts[0]);
    render(<SettingsScreen apiBaseUrl="https://fixture.invalid" />); await screen.findByText('111');
    if (workspace.provider === 'tencent_cloud') openTencent();
    fireEvent.click(screen.getByRole('button', { name: `绑定${providerName}账号` }));
    const dialog = await screen.findByRole('dialog', { name: `绑定${providerName}账号` });
    expectCredentialsOnly(dialog, idLabel, secretLabel);
    fireEvent.change(within(dialog).getByLabelText(idLabel), { target: { value: 'fixture-secret-id' } });
    fireEvent.change(within(dialog).getByLabelText(secretLabel), { target: { value: 'fixture-secret-key' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '验证并保存' }));
    await screen.findByText('账号已保存。');
    expect(save).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledWith('https://fixture.invalid', 'fixture-token', { provider: workspace.provider, accessKeyId: 'fixture-secret-id', accessKeySecret: 'fixture-secret-key' });
    expect(select).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByDisplayValue('fixture-secret-id')).toBeNull();
    expect(screen.queryByDisplayValue('fixture-secret-key')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: `绑定${providerName}账号` }));
    expectCredentialsOnly(screen.getByRole('dialog', { name: `绑定${providerName}账号` }), idLabel, secretLabel);
  });
  it('opens a focused dialog and clears credentials when cancelled', async () => {
    render(<SettingsScreen />); await screen.findByText('111'); openTencent(); fillTencent();
    const dialog = await screen.findByRole('dialog', { name: '绑定腾讯云账号' });
    expect(within(dialog).getByRole('form', { name: '云账号绑定表单' })).toBeTruthy();
    expect(document.activeElement).toBe(within(dialog).getByLabelText('SecretId'));
    expect((within(dialog).getByLabelText('SecretKey') as HTMLInputElement).type).toBe('password');
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(save).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '绑定腾讯云账号' }));
    expect((screen.getByLabelText('SecretId') as HTMLInputElement).value).toBe('');
    expect((screen.getByLabelText('SecretKey') as HTMLInputElement).value).toBe('');
  });
  it('shows validation errors inside the dialog and prevents closing or duplicate saves while pending', async () => {
    save.mockRejectedValueOnce(new Error('凭据验证失败'));
    render(<SettingsScreen />); await screen.findByText('111'); openTencent(); fillTencent();
    fireEvent.submit(screen.getByRole('form', { name: '云账号绑定表单' }));
    const dialog = await screen.findByRole('dialog', { name: '绑定腾讯云账号' });
    expect(await within(dialog).findByRole('alert')).toHaveProperty('textContent', '凭据验证失败');
    expect((within(dialog).getByLabelText('SecretKey') as HTMLInputElement).value).toBe('fixture-secret-key');
    let finish!: (value: typeof tencent.contexts[0]) => void;
    save.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const form = within(dialog).getByRole('form', { name: '云账号绑定表单' });
    fireEvent.submit(form); fireEvent.submit(form);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.getByRole('dialog', { name: '绑定腾讯云账号' })).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: '取消' }).hasAttribute('disabled')).toBe(true);
    expect(save).toHaveBeenCalledTimes(2);
    await act(async () => finish(tencent.contexts[0]));
    await screen.findByText('账号已保存。');
    expect(screen.queryByRole('dialog')).toBeNull();
  });
  it('dismisses a cached page dialog and clears its credentials when leaving settings', async () => {
    const page = render(<SettingsScreen />); await screen.findByText('111'); openTencent(); fillTencent();
    state.active = false; page.rerender(<SettingsScreen />);
    expect(screen.queryByRole('dialog')).toBeNull();
    state.active = true; page.rerender(<SettingsScreen />);
    await screen.findByText('222');
    fireEvent.click(screen.getByRole('button', { name: '绑定腾讯云账号' }));
    expect((screen.getByLabelText('SecretId') as HTMLInputElement).value).toBe('');
    expect((screen.getByLabelText('SecretKey') as HTMLInputElement).value).toBe('');
  });
  it('lists only identified cloud accounts and lets an old history session select a real account', async () => {
    const knownHistory = { ...ali, id: 'known-history', accountUid: '333', displayName: '已停用账号', isReadOnly: true };
    list.mockResolvedValue([ali, tencent, legacy, knownHistory]);
    state.workspaceId = legacy.id;
    render(<SettingsScreen />); await screen.findByText('111');
    const table = screen.getByRole('table', { name: '已绑定云账号' });
    expect(within(table).queryByText('历史未绑定来源')).toBeNull();
    expect(within(table).queryByText('历史来源未确认')).toBeNull();
    expect(within(table).getByText('333')).toBeTruthy();
    expect(screen.queryByText('历史工作空间')).toBeNull();
    expect(screen.queryByRole('region', { name: '历史数据' })).toBeNull();
    expect(screen.queryByRole('button', { name: '教学数据归属' })).toBeNull();
    openTencent();
    expect(select).not.toHaveBeenCalled();
    fireEvent.click(within(table).getByRole('button', { name: /切换到此账号/ }));
    await waitFor(() => expect(select).toHaveBeenCalledWith(tencent.id));
    expect(remove).not.toHaveBeenCalled();
  });
  it.each(accountForms)('edits $providerName with an explicit workspace and only fresh credentials', async ({ providerName, workspace, idLabel, secretLabel }) => {
    save.mockResolvedValue(workspace.contexts[0]);
    render(<SettingsScreen apiBaseUrl="https://fixture.invalid" />); await screen.findByText('111');
    if (workspace.provider === 'tencent_cloud') openTencent();
    await openMore(workspace.displayName);
    fireEvent.click(screen.getByRole('menuitem', { name: '编辑配置' }));
    const dialog = await screen.findByRole('dialog', { name: `编辑${providerName}账号` });
    expectCredentialsOnly(dialog, idLabel, secretLabel);
    fireEvent.change(within(dialog).getByLabelText(idLabel), { target: { value: 'fixture-id' } });
    fireEvent.change(within(dialog).getByLabelText(secretLabel), { target: { value: 'fixture-key' } });
    fireEvent.submit(screen.getByRole('form', { name: '云账号绑定表单' }));
    await screen.findByText('账号已保存。');
    expect(save).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledWith('https://fixture.invalid', 'fixture-token', { cloudWorkspaceId: workspace.id, provider: workspace.provider, accessKeyId: 'fixture-id', accessKeySecret: 'fixture-key' });
    expect(select).not.toHaveBeenCalled();
    await openMore(workspace.displayName);
    fireEvent.click(screen.getByRole('menuitem', { name: '编辑配置' }));
    expectCredentialsOnly(await screen.findByRole('dialog', { name: `编辑${providerName}账号` }), idLabel, secretLabel);
  });
  it.each(['kontur-paper', 'cel'])('keeps edit action inside the overflow menu in %s theme', async theme => {
    document.documentElement.dataset.platformTheme = theme;
    render(<SettingsScreen apiBaseUrl="https://fixture.invalid" />); await screen.findByText('111');
    expect(screen.queryByRole('button', { name: '编辑配置' })).toBeNull();
    await openMore(ali.displayName);
    fireEvent.click(screen.getByRole('menuitem', { name: '编辑配置' }));
    expectCredentialsOnly(await screen.findByRole('dialog', { name: '编辑阿里云账号' }), 'AccessKey ID', 'AccessKey Secret');
  });
  it('shows inline edit action in data-dense theme', async () => {
    document.documentElement.dataset.platformTheme = 'data-dense';
    render(<SettingsScreen apiBaseUrl="https://fixture.invalid" />); await screen.findByText('111');
    fireEvent.click(screen.getByRole('button', { name: '编辑配置' }));
    expectCredentialsOnly(await screen.findByRole('dialog', { name: '编辑阿里云账号' }), 'AccessKey ID', 'AccessKey Secret');
  });
  it('preserves current workspace on failed switch and reports its error', async () => {
    select.mockRejectedValue(new Error('账号不可切换'));
    render(<SettingsScreen />); await screen.findByText('111'); openTencent();
    fireEvent.click(screen.getByRole('button', { name: /切换到此账号/ }));
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', '账号不可切换');
    expect(screen.queryByText('当前工作空间')).toBeNull();
    expect(select).toHaveBeenCalledWith(tencent.id);
  });
  it('hides cloud account configuration and discovery from non-platform administrators', async () => {
    state.manager = false; render(<SettingsScreen />);
    expect(screen.getByText('当前账号无权访问基础配置。')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '绑定阿里云账号' })).toBeNull();
    expect(screen.queryByRole('button', { name: '教学数据归属' })).toBeNull();
    expect(screen.queryByRole('button', { name: /更多操作/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /切换/ })).toBeNull();
    expect(list).not.toHaveBeenCalled();
  });
  it('keeps binding controls based on the verified profile when same-user stored metadata loses its manager flag', async () => {
    const page = render(<SettingsScreen />); await screen.findByText('111');
    expect(screen.getByRole('button', { name: '绑定阿里云账号' })).toBeTruthy();
    state.sessionManager = false; page.rerender(<SettingsScreen />);
    expect(screen.getByRole('button', { name: '绑定阿里云账号' })).toBeTruthy();
    expect(screen.getByRole('button', { name: /更多操作/ })).toBeTruthy();
  });
  it('rejects mismatched saves and suppresses a late completion after leaving the page', async () => {
    save.mockResolvedValue(ali.contexts[0]); render(<SettingsScreen />); await screen.findByText('111'); openTencent(); fillTencent();
    fireEvent.submit(screen.getByRole('form', { name: '云账号绑定表单' }));
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', '保存返回的绑定账号不一致，请刷新核对。');
    let resolve!: (value: typeof tencent.contexts[0]) => void;
    save.mockImplementation(() => new Promise(done => { resolve = done; }));
    fireEvent.submit(screen.getByRole('form', { name: '云账号绑定表单' }));
    cleanup(); await act(async () => { resolve(tencent.contexts[0]); });
    expect(select).not.toHaveBeenCalled();
  });
  it('uses the normal session expiration path for account list failures', async () => {
    list.mockRejectedValue(new AdminApiError(401)); render(<SettingsScreen />);
    await waitFor(() => expect(logout).toHaveBeenCalled()); expect(replace).toHaveBeenCalledWith('/admin/login');
  });
  it('keeps the current marker in its account row and removes repeated explanatory blocks', async () => {
    render(<SettingsScreen />); await screen.findByText('111');
    const row = screen.getByText(ali.displayName).closest('tr')!;
    expect(within(row).getByText('当前')).toBeTruthy();
    expect(screen.queryByText('当前工作空间')).toBeNull();
    expect(screen.queryByText(/每个云厂商主账号对应独立/)).toBeNull();
    expect(screen.queryByRole('button', { name: '当前账号' })).toBeNull();
    expect(screen.queryByRole('form')).toBeNull();
    await openMore(ali.displayName);
    expect((await screen.findByRole('menuitem', { name: /删除账号/ })).getAttribute('aria-disabled')).toBe('true');
    expect(remove).not.toHaveBeenCalled();
  });
  it('confirms the exact non-current account before removing it and keeps the current account', async () => {
    render(<SettingsScreen apiBaseUrl="https://fixture.invalid" />); await screen.findByText('111'); openTencent();
    await openMore(tencent.displayName);
    fireEvent.click(screen.getByRole('menuitem', { name: '删除账号' }));
    const dialog = await screen.findByRole('dialog', { name: '删除云账号' });
    expect(within(dialog).getByText(/南京训练账号.*历史数据保留/)).toBeTruthy();
    expect(within(dialog).getByText(/腾讯云账号.*UID 222/)).toBeTruthy();
    expect(within(dialog).getByText(/账单同步将停止，未出账费用需重新绑定/)).toBeTruthy();
    expect(remove).not.toHaveBeenCalled();
    list.mockResolvedValue([ali]);
    fireEvent.click(within(dialog).getByRole('button', { name: '删除账号' }));
    await screen.findByText('账号已删除，历史数据已保留。');
    expect(remove).toHaveBeenCalledWith('https://fixture.invalid', 'fixture-token', tencent.id);
    expect(select).not.toHaveBeenCalled();
    expect(screen.queryByText('222')).toBeNull();
  });
  it('cancels without deleting and keeps the account on a server resource conflict', async () => {
    render(<SettingsScreen />); await screen.findByText('111'); openTencent(); await openMore(tencent.displayName);
    fireEvent.click(screen.getByRole('menuitem', { name: '删除账号' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: '取消' }));
    expect(remove).not.toHaveBeenCalled();
    await openMore(tencent.displayName); fireEvent.click(screen.getByRole('menuitem', { name: '删除账号' }));
    remove.mockRejectedValue(new AdminApiError(409, '该账号仍有未回收资源。'));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: '删除账号' }));
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', '该账号仍有未回收资源。');
    expect(screen.getByText('222')).toBeTruthy();
  });
  it('rejects a mismatched deletion receipt and keeps the row for reconciliation', async () => {
    remove.mockResolvedValue({ id: ali.id, provider: ali.provider, accountUid: ali.accountUid, retainedData: true });
    render(<SettingsScreen />); await screen.findByText('111'); openTencent(); await openMore(tencent.displayName);
    fireEvent.click(screen.getByRole('menuitem', { name: '删除账号' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: '删除账号' }));
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', '删除返回的账号不一致，请刷新核对。');
    expect(screen.getByText('222')).toBeTruthy();
  });
});
