import { createAdminHeaders, readJson } from './admin-api';

export type WorkbenchInstanceView = 'running' | 'current';
export type WorkbenchSection<T> = { items: T[]; total: number | null; error?: { code: string; message: string } };
export type WorkbenchInstance = {
  id: string; name: string; instanceMode: 'single' | 'range'; status: string;
  powerState: string | null; powerPhase: string | null; createdAt: string; expiresAt: string | null;
};
export type ManagedWorkbenchInstance = WorkbenchInstance & {
  createdBy: string; cloudProvider: string; source: 'private' | 'class' | 'unknown';
};
export type WorkbenchInstancePage = { items: ManagedWorkbenchInstance[]; total: number; page: number };
export type WorkbenchMaterialPage<T> = WorkbenchSection<T> & { page: number; pageSize: number };
export const WORKBENCH_INSTANCE_PAGE_SIZE = 10;
export const WORKBENCH_MATERIAL_PAGE_SIZE = 10;
type WorkbenchMaterial = {
  id: string; name: string; visibility: string; createdAt: string;
  description?: string | null; createdBy?: string; owned?: boolean;
};
export type WorkbenchTemplate = WorkbenchMaterial & { status: string; revision?: number };
export type WorkbenchImage = WorkbenchMaterial & {
  enabled: boolean; sourceSnapshotAvailable?: boolean; importing?: boolean;
};
export type WorkbenchClass = {
  id: string; name: string; code: string; expiresAt: string | null; learnerCount: number; status: 'active' | 'expired' | 'pending';
};
export type WorkbenchCapabilities = {
  personalInstances: boolean; personalTemplates: boolean; personalImages: boolean;
  teachingClasses: boolean; managementExceptions: boolean; materialsFirst: boolean;
};
export type TeachingScheduleItem = { kind?: 'assessment' | 'practice'; id: string; title: string; className: string; opensAt: string; closesAt: string };
export type SchedulePeriod = { items: TeachingScheduleItem[]; total?: number; more: boolean };
export type TeachingSchedule = {
  today: SchedulePeriod & { itemsByDeadline?: TeachingScheduleItem[] };
  upcoming: SchedulePeriod; days?: SchedulePeriod[]; serverNow: string;
};
export type WorkbenchHome = {
  instanceView: WorkbenchInstanceView;
  capabilities: WorkbenchCapabilities;
  instances: WorkbenchSection<WorkbenchInstance> | null;
  templates: WorkbenchSection<WorkbenchTemplate> | null;
  images: WorkbenchSection<WorkbenchImage> | null;
  classes: WorkbenchSection<WorkbenchClass> | null;
  exceptions: WorkbenchSection<WorkbenchInstance> | null;
};

export async function fetchWorkbenchInstances(baseUrl: string, token: string, workspaceId: string, page: number, signal: AbortSignal) {
  const query = new URLSearchParams({ page: String(page) });
  return fetch(`${baseUrl}/admin/workbench/instances?${query}`, {
    signal, headers: createAdminHeaders(token, workspaceId), cache: 'no-store',
  }).then(readJson<WorkbenchInstancePage>);
}

export async function fetchPersonalWorkbenchInstances(baseUrl: string, token: string, workspaceId: string, view: WorkbenchInstanceView, signal: AbortSignal) {
  const query = new URLSearchParams({ instanceView: view });
  return fetch(`${baseUrl}/admin/workbench/instances?${query}`, {
    signal, headers: createAdminHeaders(token, workspaceId), cache: 'no-store',
  }).then(readJson<WorkbenchSection<WorkbenchInstance>>);
}

export async function fetchWorkbenchTemplates(
  baseUrl: string,
  token: string,
  options: { workspaceId: string; page: number; pageSize?: number; q?: string; signal: AbortSignal },
) {
  const query = new URLSearchParams({
    page: String(options.page),
    pageSize: String(options.pageSize ?? WORKBENCH_MATERIAL_PAGE_SIZE),
  });
  const keyword = options.q?.trim();
  if (keyword) query.set('q', keyword);
  return fetch(`${baseUrl}/admin/workbench/templates?${query}`, {
    signal: options.signal, headers: createAdminHeaders(token, options.workspaceId), cache: 'no-store',
  }).then(readJson<WorkbenchMaterialPage<WorkbenchTemplate>>);
}

export async function fetchWorkbenchImages(
  baseUrl: string,
  token: string,
  options: { workspaceId: string; page: number; pageSize?: number; q?: string; signal: AbortSignal },
) {
  const query = new URLSearchParams({
    page: String(options.page),
    pageSize: String(options.pageSize ?? WORKBENCH_MATERIAL_PAGE_SIZE),
  });
  const keyword = options.q?.trim();
  if (keyword) query.set('q', keyword);
  return fetch(`${baseUrl}/admin/workbench/images?${query}`, {
    signal: options.signal, headers: createAdminHeaders(token, options.workspaceId), cache: 'no-store',
  }).then(readJson<WorkbenchMaterialPage<WorkbenchImage>>);
}

export async function fetchWorkbenchHome(baseUrl: string, token: string, options: {
  workspaceId?: string | null; signal?: AbortSignal; instanceView?: WorkbenchInstanceView; includeInstances?: boolean; includeMaterials?: boolean;
}) {
  const query = new URLSearchParams();
  if (options.instanceView) query.set('instanceView', options.instanceView);
  if (options.includeInstances === false) query.set('includeInstances', '0');
  if (options.includeMaterials === false) query.set('includeMaterials', '0');
  const init: RequestInit = { signal: options.signal, headers: createAdminHeaders(token, options.workspaceId), cache: 'no-store' };
  return fetch(`${baseUrl}/admin/workbench/home?${query}`, init).then(readJson<WorkbenchHome>);
}

export function fetchWorkbenchSchedule(baseUrl: string, token: string, workspaceId: string | undefined, signal: AbortSignal) {
  const calendar = new URLSearchParams({ timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone });
  return fetch(`${baseUrl}/admin/teaching/theory/schedule?${calendar}`, { signal, headers: createAdminHeaders(token, workspaceId), cache: 'no-store' })
    .then(readJson<TeachingSchedule>);
}
