type JobIntent = { jobType: string; topologySnapshot?: unknown };

function operation(job: JobIntent) {
  const snapshot = job.topologySnapshot;
  return snapshot && typeof snapshot === 'object' && 'operation' in snapshot ? snapshot.operation : undefined;
}

export function isProvisionLaunchJob(job: JobIntent | null | undefined) {
  if (!job) return false;
  const intent = operation(job);
  return job.jobType === 'retry' ? intent === 'create'
    : job.jobType === 'create' && (intent == null || intent === 'create');
}

export function isProvisionResourceCreationJob(job: JobIntent | null | undefined) {
  if (job?.jobType !== 'update') return isProvisionLaunchJob(job);
  const intent = operation(job);
  return intent == null || intent === 'update';
}

export function isProvisionDestroyJob(job: JobIntent | null | undefined, verifiedLegacyRetry = false) {
  if (!job) return false;
  const intent = operation(job);
  return job.jobType === 'destroy' || job.jobType === 'retry' && (intent === 'destroy' || intent == null && verifiedLegacyRetry);
}
