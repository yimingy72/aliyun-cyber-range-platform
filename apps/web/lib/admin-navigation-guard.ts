const positionKey = 'platformNavigationPosition';
type Position = { group: string; index: number };
type Entry = { url: string; position: Position | null; key?: string; index?: number };
type PendingNavigation = { source: Entry; destination: Entry; phase: 'restoring' | 'confirming' | 'leaving' };
export type NavigationBlocker = {
  shouldBlock: () => boolean;
  confirm: (proceed: () => void | Promise<void>, cancel?: () => void, warning?: string) => void;
};
export type GuardNavigateEvent = Event & {
  navigationType: string;
  destination: { key: string; index: number; url: string; sameDocument: boolean };
};
export type GuardNavigation = EventTarget & {
  currentEntry: { key: string; index: number } | null;
  traverseTo: (key: string) => { finished: Promise<unknown> };
};
type GuardWindow = Pick<Window, 'history' | 'location' | 'addEventListener' | 'removeEventListener'> & { navigation?: GuardNavigation };

function position(state: unknown): Position | null {
  if (!state || typeof state !== 'object') return null;
  const value = (state as Record<string, unknown>)[positionKey];
  if (!value || typeof value !== 'object') return null;
  const { group, index } = value as Position;
  return typeof group === 'string' && Number.isInteger(index) ? { group, index } : null;
}
function distance(source: Entry, destination: Entry) {
  if (source.index !== undefined && destination.index !== undefined) return destination.index - source.index;
  if (source.position && destination.position?.group === source.position.group) return destination.position.index - source.position.index;
  return null;
}
function sameEntry(left: Entry, right: Entry) {
  if (left.key && right.key) return left.key === right.key;
  return Boolean(left.position && right.position?.group === left.position.group && right.position.index === left.position.index);
}

// The tracker adds one public field and preserves every router-owned state field.
export function createAdminNavigationGuard(browser: GuardWindow) {
  const { history, navigation } = browser;
  const blockers = new Set<NavigationBlocker>();
  const originalPush = history.pushState;
  const originalReplace = history.replaceState;
  const initialPosition = position(history.state) ?? { group: `${Date.now()}-${Math.random()}`, index: 0 };
  let current: Entry;
  let pending: PendingNavigation | null = null;
  let allowedKey: string | null = null;
  let allowedPopKey: string | null = null;
  const snapshot = (): Entry => ({ url: browser.location.href, position: position(history.state), key: navigation?.currentEntry?.key, index: navigation?.currentEntry?.index });
  const stamp = (state: unknown, value: Position) => state === null || typeof state === 'object' ? { ...state, [positionKey]: value } : state;
  originalReplace.call(history, stamp(history.state, initialPosition), '', browser.location.href);
  current = snapshot();
  const blocker = () => [...blockers].reverse().find(item => item.shouldBlock());

  const trackedPush: History['pushState'] = function (state, unused, url) {
    const base = current.position ?? initialPosition;
    originalPush.call(history, stamp(state, { group: base.group, index: base.index + 1 }), unused, url);
    current = snapshot();
  };
  const trackedReplace: History['replaceState'] = function (state, unused, url) {
    originalReplace.call(history, stamp(state, current.position ?? initialPosition), unused, url);
    current = snapshot();
  };

  history.pushState = trackedPush;
  history.replaceState = trackedReplace;

  const askForTraversal = (guard: NavigationBlocker, target: PendingNavigation) => {
    target.phase = 'confirming';
    guard.confirm(() => {
      if (pending !== target) return;
      const delta = distance(snapshot(), target.destination);
      if (delta === null || delta === 0) throw new Error('历史位置已变化，请重新选择要前往的页面。');
      target.phase = 'leaving';
      history.go(delta);
    }, () => { if (pending === target) pending = null; });
  };

  const onNavigate = (rawEvent: Event) => {
    const event = rawEvent as GuardNavigateEvent;
    if (event.navigationType !== 'traverse' || !event.destination.sameDocument) return;
    if (event.destination.key === allowedKey) {
      allowedKey = null;
      allowedPopKey = event.destination.key;
      return;
    }
    if (pending?.phase === 'restoring' || pending?.phase === 'leaving') return;
    const guard = blocker();
    if (!guard || !event.cancelable || !navigation) return;
    event.preventDefault();
    pending = null;
    const key = event.destination.key;
    guard.confirm(async () => {
      allowedKey = key;
      try { await navigation.traverseTo(key).finished; }
      catch (failure) {
        if (allowedPopKey === key) allowedPopKey = null;
        throw failure;
      }
      finally { if (allowedKey === key) allowedKey = null; }
    });
  };

  const onPopState = (event: PopStateEvent) => {
    const destination = snapshot();
    if (destination.key && destination.key === allowedPopKey) {
      allowedPopKey = null; pending = null; current = destination; return;
    }
    if (pending?.phase === 'leaving' && sameEntry(destination, pending.destination)) {
      pending = null; current = destination; return;
    }
    if (pending?.phase === 'restoring' && sameEntry(destination, pending.source)) {
      event.stopImmediatePropagation();
      current = destination;
      const guard = blocker();
      if (guard) askForTraversal(guard, pending);
      else pending = null;
      return;
    }
    const guard = blocker();
    if (!guard) { pending = null; current = destination; return; }
    const source = pending?.source ?? current;
    const delta = distance(destination, source);
    if (delta === null) {
      // Old unmarked entries expose no direction in browsers without Navigation API.
      // Keep the editor mounted and never guess a history.go() distance.
      event.stopImmediatePropagation();
      guard.confirm(() => { browser.location.assign(destination.url); }, undefined,
        '当前浏览器无法核验这条旧历史记录的位置。草稿仍保留在此页，地址栏已由浏览器切换。继续编辑后请使用页面内返回入口。');
      return;
    }
    if (delta === 0) { current = destination; return; }
    event.stopImmediatePropagation();
    pending = { source, destination, phase: 'restoring' };
    history.go(delta);
  };

  navigation?.addEventListener('navigate', onNavigate);
  browser.addEventListener('popstate', onPopState, true);
  return {
    confirmAction(proceed: () => void | Promise<void>) {
      const guard = blocker();
      if (guard) guard.confirm(proceed);
      else void proceed();
    },
    register(guard: NavigationBlocker) { blockers.add(guard); return () => { blockers.delete(guard); }; },
    dispose() {
      navigation?.removeEventListener('navigate', onNavigate);
      browser.removeEventListener('popstate', onPopState, true);
      if (history.pushState === trackedPush) history.pushState = originalPush;
      if (history.replaceState === trackedReplace) history.replaceState = originalReplace;
      blockers.clear();
    },
  };
}
