import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ModuleProfile } from '@/lib/admin-modules';
import { papersPath, questionsPath, returnPath } from '@/components/admin/theory/workspace';
import LegacyTeachingContent from './page';

const mocks = vi.hoisted(() => ({
  router: { replace: vi.fn() },
  ready: false,
  profile: {
    role: 'user',
    rbacMode: 'enforce',
    modules: ['teaching'],
    cloudWorkspaceId: 'class-space',
    permissionGrants: [{
      scopeType: 'workspace',
      scopeId: 'class-space',
      permissions: ['module.teaching.access', 'teaching.question.read'],
    }],
  } satisfies ModuleProfile,
}));

vi.mock('next/navigation', () => ({
  useRouter: () => mocks.router,
  usePathname: () => window.location.pathname,
  useSearchParams: () => new URLSearchParams(window.location.search),
}));

vi.mock('@/components/admin/cloud-workspace-provider', () => ({
  useCloudWorkspace: () => ({ profile: mocks.profile, workspace: { id: 'class-space' }, isReady: mocks.ready, isSwitching: false }),
}));

afterEach(() => {
  cleanup();
  mocks.ready = false;
  mocks.router.replace.mockClear();
  window.history.replaceState(null, '', '/');
});

describe('legacy teaching content links', () => {
  it('waits for the workspace permissions before resolving an old unqualified list', () => {
    window.history.replaceState(null, '', '/admin/teaching/content?search=100&page=2');
    const page = render(<LegacyTeachingContent />);
    expect(mocks.router.replace).not.toHaveBeenCalled();
    mocks.ready = true;
    page.rerender(<LegacyTeachingContent />);
    expect(mocks.router.replace).toHaveBeenCalledWith(`${questionsPath}?search=100&page=2`);
  });

  it('migrates the legacy detail but retains its list return query', () => {
    const back = '/admin/teaching/content?view=mine-questions&search=100&page=2';
    window.history.replaceState(null, '', `/admin/teaching/content/questions/question-a?returnTo=${encodeURIComponent(back)}`);
    mocks.ready = true;
    render(<LegacyTeachingContent />);
    expect(mocks.router.replace).toHaveBeenCalledWith(`${questionsPath}/question-a?returnTo=${encodeURIComponent(back)}`);
    expect(returnPath(back, questionsPath)).toBe(`${questionsPath}?view=mine-questions&search=100&page=2`);
  });

  it('limits the editor return target to the list for the same kind of content', () => {
    expect(returnPath(`${papersPath}?view=mine-papers&search=100&page=2`, papersPath))
      .toBe(`${papersPath}?view=mine-papers&search=100&page=2`);
    expect(returnPath('/admin/teaching/content?view=mine-questions&page=2', papersPath)).toBe(papersPath);
    expect(returnPath(`${questionsPath}/question-a`, questionsPath)).toBe(questionsPath);
    expect(returnPath(`https://elsewhere.invalid${questionsPath}?page=2`, questionsPath)).toBe(questionsPath);
    expect(returnPath('//local.invalid/admin/teaching/questions?page=2', questionsPath)).toBe(questionsPath);
    expect(returnPath('/admin/settings/../teaching/questions?page=2', questionsPath)).toBe(questionsPath);
  });
});
