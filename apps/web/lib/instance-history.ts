import { fetchProvisionJobs } from './admin-api';
import type { RangeInstance } from './admin-types';

export async function instanceHistoryJobs(rows: RangeInstance[], apiBaseUrl: string, token: string, instanceMode: 'range' | 'single') {
  if (rows.every(row => Array.isArray(row.historyJobs))) return rows.flatMap(row => row.historyJobs!);
  // Older API versions supplied the timeline separately during a rolling upgrade.
  const ids = new Set(rows.map(row => row.id));
  return (await fetchProvisionJobs(apiBaseUrl, token, { instanceMode })).filter(job => ids.has(job.rangeInstanceId));
}
