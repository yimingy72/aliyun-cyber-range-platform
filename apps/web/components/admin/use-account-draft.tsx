'use client';

import { useUnsavedChanges } from './use-unsaved-changes';

export function useAccountDraft(dirty: boolean, onClose: () => void) {
  return useUnsavedChanges({ when: () => dirty, onClose });
}
