import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import AdminRootPage from './page';

const { router, session } = vi.hoisted(() => ({
  router: { replace: vi.fn() },
  session: {
    isReady: true,
    token: 'restored-token',
    profile: {
      id: 'admin', username: 'admin', role: 'admin', rbacMode: 'enforce',
      modules: ['workbench'], permissions: ['module.workbench.access'],
      permissionGrants: [{ scopeType: 'platform', scopeId: '', permissions: ['module.workbench.access'] }],
    },
  },
}));
vi.mock('next/navigation', () => ({ useRouter: () => router }));
vi.mock('@/components/admin/use-admin-session', () => ({ useAdminSession: () => session }));

afterEach(() => { cleanup(); router.replace.mockClear(); window.history.replaceState(null, '', '/'); });

describe('AdminRootPage', () => {
  it('replaces /admin with the restored account’s authorized landing page', async () => {
    window.history.replaceState(null, '', '/admin?returnTo=%2Fadmin%2Fscenarios');
    render(<AdminRootPage />);
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith('/admin/workbench'));
  });
});
