const filterKeys = ['type', 'search', 'status', 'roleKey', 'workspaceId', 'lifecycle', 'page', 'pageSize'] as const;

export function teachingWorkbenchReturn(value: string | null) {
  if (!value || value.split('?')[0] !== '/admin/workbench' || value.includes('#')) return null;
  return teachingWorkbenchHref(new URLSearchParams(value.split('?')[1]));
}

export function teachingWorkbenchHref(query: Pick<URLSearchParams, 'get'>, day = query.get('date')) {
  const valid = new URLSearchParams();
  const view = query.get('instanceView');
  if (view === 'current' || view === 'running') valid.set('instanceView', view);
  const page = query.get('instancePage');
  if (page && /^\d+$/.test(page) && Number.isSafeInteger(Number(page)) && Number(page) > 1) valid.set('instancePage', String(Number(page)));
  if (day && /^[1-9]\d{3}-\d{2}-\d{2}$/.test(day)) valid.set('date', day);
  return `/admin/workbench${valid.size ? `?${valid}` : ''}`;
}

export function managementReturnPath(value: string | null | undefined, section: 'accounts' | 'roles'): string {
  const path = `/admin/workbench/${section}`;
  if (!value || value.includes('\\') || (!value.startsWith(`${path}?`) && value !== path)) return path;
  try {
    const parsed = new URL(value, 'https://platform.invalid');
    if (parsed.origin !== 'https://platform.invalid' || parsed.pathname !== path || parsed.hash) return path;
    const params = new URLSearchParams();
    for (const key of section === 'accounts' ? [...filterKeys, 'view', 'classId'] : filterKeys) {
      const item = parsed.searchParams.get(key);
      if (item && item.length <= 200) params.set(key, item);
    }
    return `${path}${params.size ? `?${params}` : ''}`;
  } catch { return path; }
}

export function teachingReturnPath(value: string | null | undefined, section: 'classes' | 'learners'): string {
  const fallback = `/admin/teaching/${section}`;
  if (section === 'classes' && (value === '/admin/workbench' || value === '/admin/workbench?instanceView=current')) return value;
  if (!value || value.includes('\\') || !value.startsWith('/admin/teaching/')) return fallback;
  try {
    const parsed = new URL(value, 'https://platform.invalid');
    const classDetail = section === 'learners' && /^\/admin\/teaching\/classes\/[a-zA-Z0-9_-]+$/.test(parsed.pathname);
    const teacherList = section === 'classes' && parsed.pathname === '/admin/teaching/teachers';
    const learnerList = section === 'classes' && parsed.pathname === '/admin/teaching/learners';
    if (
      parsed.origin !== 'https://platform.invalid' ||
      parsed.hash ||
      (parsed.pathname !== fallback && !classDetail && !teacherList && !learnerList)
    ) {
      return fallback;
    }
    const params = new URLSearchParams();
    const keys = teacherList
      ? ['search', 'status', 'page', 'pageSize']
      : learnerList
        ? ['search', 'status', 'classId', 'page', 'pageSize']
        : ['search', 'status', 'classId', 'teacherId', 'page', 'pageSize', 'scope', 'tab', 'learnerSearch', 'learnerStatus', 'learnerPage'];
    for (const key of keys) {
      const item = parsed.searchParams.get(key);
      if (item && item.length <= 200) params.set(key, item);
    }
    if (classDetail && parsed.searchParams.has('returnTo')) {
      params.set('returnTo', teachingReturnPath(parsed.searchParams.get('returnTo'), 'classes'));
    }
    return `${parsed.pathname}${params.size ? `?${params}` : ''}`;
  } catch { return fallback; }
}

export function teachingClassHref(id: string, returnTo: string, tab?: 'learners' | 'teachers') {
  const query = new URLSearchParams({ returnTo: teachingReturnPath(returnTo, 'classes') });
  if (tab) query.set('tab', tab);
  return `/admin/teaching/classes/${encodeURIComponent(id)}?${query}`;
}

export function teachingLearnersDeepLink(
  query: Record<string, string | string[] | undefined>,
  extra: Record<string, string | undefined>,
  includeClassId = false,
) {
  const first = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value);
  const parsed = new URL(teachingReturnPath(first(query.returnTo), 'learners'), 'https://platform.invalid');
  const next = parsed.pathname === '/admin/teaching/learners' ? new URLSearchParams(parsed.searchParams) : new URLSearchParams();
  if (includeClassId) {
    const classId = first(query.classId);
    if (classId) next.set('classId', classId);
  }
  for (const [key, value] of Object.entries(extra)) if (value) next.set(key, value);
  return `/admin/teaching/learners?${next}`;
}
