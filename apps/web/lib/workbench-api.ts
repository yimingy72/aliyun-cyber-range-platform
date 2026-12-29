import { apiRequest } from './api-client';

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
export type WorkbenchImage = WorkbenchMaterial & { enabled: boolean; sourceSnapshotAvailable?: boolean; importing?: boolean };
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

export function fetchWorkbenchInstances(baseUrl: string, token: string, workspaceId: string, page: number, signal: AbortSignal) {
  return apiRequest<WorkbenchInstancePage>(baseUrl, token, '/admin/workbench/instances', { query: { page }, workspaceId, signal, cache: 'no-store' });
}

export function fetchPersonalWorkbenchInstances(baseUrl: string, token: string, workspaceId: string, view: WorkbenchInstanceView, signal: AbortSignal) {
  return apiRequest<WorkbenchSection<WorkbenchInstance>>(baseUrl, token, '/admin/workbench/instances', { query: { instanceView: view }, workspaceId, signal, cache: 'no-store' });
}

export function fetchWorkbenchTemplates(baseUrl: string, token: string, options: { workspaceId: string; page: number; pageSize?: number; q?: string; signal: AbortSignal }) {
  return apiRequest<WorkbenchMaterialPage<WorkbenchTemplate>>(baseUrl, token, '/admin/workbench/templates', {
    query: { page: options.page, pageSize: options.pageSize ?? WORKBENCH_MATERIAL_PAGE_SIZE, q: options.q?.trim() },
    workspaceId: options.workspaceId, signal: options.signal, cache: 'no-store',
  });
}

export function fetchWorkbenchImages(baseUrl: string, token: string, options: { workspaceId: string; page: number; pageSize?: number; q?: string; signal: AbortSignal }) {
  return apiRequest<WorkbenchMaterialPage<WorkbenchImage>>(baseUrl, token, '/admin/workbench/images', {
    query: { page: options.page, pageSize: options.pageSize ?? WORKBENCH_MATERIAL_PAGE_SIZE, q: options.q?.trim() },
    workspaceId: options.workspaceId, signal: options.signal, cache: 'no-store',
  });
}

export function fetchWorkbenchHome(baseUrl: string, token: string, options: {
  workspaceId?: string | null; signal?: AbortSignal; instanceView?: WorkbenchInstanceView; includeInstances?: boolean; includeMaterials?: boolean;
}) {
  return apiRequest<WorkbenchHome>(baseUrl, token, '/admin/workbench/home', {
    query: {
      instanceView: options.instanceView,
      includeInstances: options.includeInstances === false ? '0' : undefined,
      includeMaterials: options.includeMaterials === false ? '0' : undefined,
    },
    workspaceId: options.workspaceId, signal: options.signal, cache: 'no-store',
  });
}

export function fetchWorkbenchSchedule(baseUrl: string, token: string, workspaceId: string | undefined, signal: AbortSignal) {
  return apiRequest<TeachingSchedule>(baseUrl, token, '/admin/teaching/theory/schedule', {
    query: { timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone },
    workspaceId, signal, cache: 'no-store',
  });
}
