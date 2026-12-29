import { quoteCsvCell } from '@aliyun-cyber-range/scenario-runtime/compiled';

export function provisioningBlocksAccess(phase: string | null) {
  return phase !== null && phase !== 'completed';
}

export function csvCell(value: string) {
  return quoteCsvCell(value);
}
