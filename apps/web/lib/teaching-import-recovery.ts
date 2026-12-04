export type TeachingImportRecovery = { operationId: string; classId: string };

export function readTeachingImportRecovery(actorId: string, workspaceId: string): TeachingImportRecovery[] {
  try {
    const saved: unknown = JSON.parse(sessionStorage.getItem(`teaching-imports:${actorId}:${workspaceId}`) ?? '[]');
    return Array.isArray(saved) ? saved.filter((item): item is TeachingImportRecovery => Boolean(item)
      && typeof item.operationId === 'string' && typeof item.classId === 'string').slice(0, 10) : [];
  } catch { return []; }
}

export function rememberTeachingImport(actorId: string, workspaceId: string, value: TeachingImportRecovery, keep = true) {
  try {
    const other = readTeachingImportRecovery(actorId, workspaceId).filter(item => item.operationId !== value.operationId);
    sessionStorage.setItem(`teaching-imports:${actorId}:${workspaceId}`, JSON.stringify((keep ? [value, ...other] : other).slice(0, 10)));
  } catch { /* The server retains accepted batches when browser storage is unavailable. */ }
}
