import { describe, expect, it, vi } from 'vitest';
import { createAdminNavigationGuard, type GuardNavigation, type NavigationBlocker } from './admin-navigation-guard';

type StoredEntry = { url: string; state: unknown; key: string };
function browserFixture({ navigation = false, cancelable = true, oldEntries = false, finishBeforePop = false } = {}) {
  const entries: StoredEntry[] = oldEntries
    ? [{ url: 'https://platform.invalid/list', state: null, key: 'old-list' }, { url: 'https://platform.invalid/edit', state: { routerPayload: 'original' }, key: 'old-edit' }]
    : [{ url: 'https://platform.invalid/list', state: { routerPayload: 'original' }, key: 'initial' }];
  let cursor = entries.length - 1;
  let nextKey = 0;
  const moves: Array<{ delta: number; resolve?: () => void; reject?: (failure: Error) => void }> = [];
  const delayedPops: Array<() => void> = [];
  const surface = new EventTarget();
  const navigator = new EventTarget() as GuardNavigation;
  Object.defineProperty(navigator, 'currentEntry', { get: () => ({ key: entries[cursor]!.key, index: cursor }) });
  const history = {
    get state() { return entries[cursor]!.state; },
    pushState: vi.fn((state: unknown, _unused: string, url?: string | URL | null) => {
      const currentUrl = entries[cursor]!.url;
      entries.splice(cursor + 1, entries.length, { state, url: url ? new URL(url, currentUrl).href : currentUrl, key: `pushed-${++nextKey}` });
      cursor += 1;
    }),
    replaceState: vi.fn((state: unknown, _unused: string, url?: string | URL | null) => {
      entries[cursor] = { ...entries[cursor]!, state, ...(url ? { url: new URL(url, entries[cursor]!.url).href } : {}) };
    }),
    go: vi.fn((delta = 0) => { moves.push({ delta }); }),
  } as unknown as History;
  navigator.traverseTo = vi.fn((key: string) => ({ finished: new Promise<void>((resolve, reject) => {
    const destination = entries.findIndex(entry => entry.key === key);
    if (destination < 0) { reject(new Error('历史记录已不存在')); return; }
    moves.push({ delta: destination - cursor, resolve, reject });
  }) }));
  const browser = Object.assign(surface, {
    history,
    location: { get href() { return entries[cursor]!.url; }, assign: vi.fn() },
    ...(navigation ? { navigation: navigator } : {}),
  }) as unknown as Parameters<typeof createAdminNavigationGuard>[0];
  const guard = createAdminNavigationGuard(browser);
  const consumed = vi.fn(); surface.addEventListener('popstate', consumed);
  let dirty = false;
  let prompt: { proceed: () => void | Promise<void>; cancel?: () => void; warning?: string } | null = null;
  const confirm = vi.fn<NavigationBlocker['confirm']>((proceed, cancel, warning) => { prompt = { proceed, cancel, warning }; });
  guard.register({ shouldBlock: () => dirty, confirm });
  function flush() {
    const move = moves.shift();
    if (!move) throw new Error('没有待处理的历史遍历');
    const destination = cursor + move.delta;
    if (destination < 0 || destination >= entries.length) { move.reject?.(new Error('历史位置超出范围')); return; }
    if (navigation) {
      const event = Object.assign(new Event('navigate', { cancelable }), {
        navigationType: 'traverse', destination: { key: entries[destination]!.key, index: destination, url: entries[destination]!.url, sameDocument: true },
      });
      navigator.dispatchEvent(event);
      if (event.defaultPrevented) { move.reject?.(new Error('已取消')); return; }
    }
    cursor = destination;
    const pop = () => surface.dispatchEvent(new PopStateEvent('popstate', { state: history.state }));
    if (finishBeforePop && move.resolve) {
      move.resolve();
      delayedPops.push(pop);
    } else { pop(); move.resolve?.(); }
  }
  return { browser, guard, history, entries, navigator, consumed, confirm, flush, moves,
    flushPop() { const pop = delayedPops.shift(); if (!pop) throw new Error('没有延迟的 popstate'); pop(); },
    setDirty(value: boolean) { dirty = value; }, prompt: () => prompt!, cursor: () => cursor };
}

describe('admin unsaved history guard', () => {
  it('defers an account action until the dirty editor confirms leaving', async () => {
    const fixture = browserFixture();
    const signOut = vi.fn();
    fixture.setDirty(true);
    fixture.guard.confirmAction(signOut);
    expect(signOut).not.toHaveBeenCalled();
    await fixture.prompt().proceed();
    expect(signOut).toHaveBeenCalledOnce();
    fixture.guard.dispose();
  });

  it('cancels a cancelable Navigation traversal before the entry changes and permits the exact confirmed entry once', async () => {
    const fixture = browserFixture({ navigation: true });
    fixture.history.pushState({ routerPayload: 'editor' }, '', '/edit'); fixture.setDirty(true);
    fixture.history.go(-1); fixture.flush();
    expect(fixture.cursor()).toBe(1); expect(fixture.consumed).not.toHaveBeenCalled(); expect(fixture.confirm).toHaveBeenCalledTimes(1);
    const completing = fixture.prompt().proceed(); fixture.flush(); await completing;
    expect(fixture.cursor()).toBe(0); expect(fixture.consumed).toHaveBeenCalledTimes(1);
    fixture.history.go(1); fixture.flush();
    expect(fixture.cursor()).toBe(0); expect(fixture.confirm).toHaveBeenCalledTimes(2);
    fixture.guard.dispose();
  });


  it('retains the confirmed allowance until popstate when finished resolves first after create, replace, cancel and retry', async () => {
    const fixture = browserFixture({ navigation: true, finishBeforePop: true });
    fixture.history.pushState({ routerPayload: 'new-role' }, '', '/roles/new');
    fixture.history.replaceState({ routerPayload: 'created-role' }, '', '/roles/created');
    fixture.setDirty(true);
    fixture.history.go(-1); fixture.flush(); fixture.prompt().cancel?.();
    expect(fixture.cursor()).toBe(1); expect(fixture.confirm).toHaveBeenCalledTimes(1);
    fixture.history.go(-1); fixture.flush();
    expect(fixture.confirm).toHaveBeenCalledTimes(2);
    const leaving = fixture.prompt().proceed(); fixture.flush(); await leaving;
    expect(fixture.cursor()).toBe(0); expect(fixture.consumed).not.toHaveBeenCalled();
    fixture.flushPop();
    expect(fixture.consumed).toHaveBeenCalledTimes(1); expect(fixture.confirm).toHaveBeenCalledTimes(2);
    expect(fixture.moves).toHaveLength(0); expect(fixture.entries).toHaveLength(2);
    fixture.setDirty(false); fixture.history.go(1); fixture.flush();
    expect(fixture.cursor()).toBe(1); expect(fixture.consumed).toHaveBeenCalledTimes(2);
    fixture.setDirty(true); fixture.history.go(-1); fixture.flush();
    expect(fixture.confirm).toHaveBeenCalledTimes(3); expect(fixture.cursor()).toBe(1);
    fixture.guard.dispose();
  });

  it('leaves a canceled traversal at the same entry and protects a second back action', () => {
    const fixture = browserFixture({ navigation: true });
    fixture.history.pushState({}, '', '/edit'); fixture.setDirty(true);
    fixture.history.go(-1); fixture.flush(); fixture.prompt().cancel?.();
    expect(fixture.cursor()).toBe(1); expect(fixture.moves).toHaveLength(0);
    fixture.history.go(-1); fixture.flush();
    expect(fixture.cursor()).toBe(1); expect(fixture.confirm).toHaveBeenCalledTimes(2);
    fixture.guard.dispose();
  });

  it('allows clean back and forward without a prompt or an extra history entry', () => {
    const fixture = browserFixture({ navigation: true });
    const opaqueRouterPayload = { page: 'editor' };
    fixture.history.pushState({ routerPayload: opaqueRouterPayload }, '', '/edit');
    expect(fixture.history.state.routerPayload).toBe(opaqueRouterPayload);
    fixture.history.go(-1); fixture.flush(); fixture.history.go(1); fixture.flush();
    expect(fixture.cursor()).toBe(1); expect(fixture.entries).toHaveLength(2); expect(fixture.confirm).not.toHaveBeenCalled();
    expect(fixture.consumed).toHaveBeenCalledTimes(2); fixture.guard.dispose();
  });

  it('restores a tracked History traversal by the exact multi-entry distance before asking, then visits the selected target', () => {
    const fixture = browserFixture();
    fixture.history.pushState({}, '', '/middle'); fixture.history.pushState({}, '', '/edit'); fixture.setDirty(true);
    fixture.history.go(-2); fixture.flush();
    expect(fixture.confirm).not.toHaveBeenCalled(); expect(fixture.moves[0]?.delta).toBe(2);
    fixture.flush(); expect(fixture.cursor()).toBe(2); expect(fixture.confirm).toHaveBeenCalledTimes(1);
    fixture.prompt().proceed(); expect(fixture.moves[0]?.delta).toBe(-2); fixture.flush();
    expect(fixture.cursor()).toBe(0); expect(fixture.consumed).toHaveBeenCalledTimes(1); expect(fixture.entries).toHaveLength(3);
    fixture.guard.dispose();
  });

  it('cancels and repeats tracked back attempts without recursive history movements', () => {
    const fixture = browserFixture(); fixture.history.pushState({}, '', '/edit'); fixture.setDirty(true);
    fixture.history.go(-1); fixture.flush(); fixture.flush(); fixture.prompt().cancel?.();
    expect(fixture.cursor()).toBe(1); expect(fixture.moves).toHaveLength(0);
    fixture.history.go(-1); fixture.flush(); fixture.flush(); fixture.prompt().proceed(); fixture.flush();
    expect(fixture.cursor()).toBe(0); expect(fixture.moves).toHaveLength(0); expect(fixture.consumed).toHaveBeenCalledTimes(1);
    fixture.guard.dispose();
  });

  it('protects a forward traversal and permits it only after confirmation', () => {
    const fixture = browserFixture(); fixture.history.pushState({}, '', '/middle'); fixture.history.pushState({}, '', '/later');
    fixture.history.go(-1); fixture.flush(); fixture.consumed.mockClear(); fixture.setDirty(true);
    fixture.history.go(1); fixture.flush(); expect(fixture.moves[0]?.delta).toBe(-1); fixture.flush();
    expect(fixture.cursor()).toBe(1); fixture.prompt().proceed(); fixture.flush();
    expect(fixture.cursor()).toBe(2); expect(fixture.consumed).toHaveBeenCalledTimes(1); fixture.guard.dispose();
  });

  it('uses Navigation entry indices for a noncancelable traversal after refresh to an old unmarked entry', () => {
    const fixture = browserFixture({ navigation: true, cancelable: false, oldEntries: true }); fixture.setDirty(true);
    fixture.history.go(-1); fixture.flush(); expect(fixture.moves[0]?.delta).toBe(1); fixture.flush();
    expect(fixture.cursor()).toBe(1); expect(fixture.confirm).toHaveBeenCalledTimes(1);
    fixture.prompt().proceed(); fixture.flush();
    expect(fixture.cursor()).toBe(0); expect(fixture.entries).toHaveLength(2); expect(fixture.consumed).toHaveBeenCalledTimes(1);
    fixture.guard.dispose();
  });

  it('preserves the editor and reports an unmarked legacy entry without inventing a restoration distance', () => {
    const fixture = browserFixture({ oldEntries: true }); fixture.setDirty(true);
    fixture.history.go(-1); fixture.flush();
    expect(fixture.consumed).not.toHaveBeenCalled(); expect(fixture.moves).toHaveLength(0);
    expect(fixture.prompt().warning).toContain('无法核验'); expect(fixture.entries).toHaveLength(2);
    fixture.prompt().proceed(); expect(fixture.browser.location.assign).toHaveBeenCalledWith('https://platform.invalid/list');
    fixture.guard.dispose();
  });
});
