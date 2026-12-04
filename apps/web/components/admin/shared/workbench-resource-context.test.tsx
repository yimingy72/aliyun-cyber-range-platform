import { describe, expect, it } from 'vitest';
import { workbenchReturnHref } from './workbench-resource-context';

describe('workbench resource return', () => {
  it('preserves the actual workbench instance view', () => {
    expect(workbenchReturnHref('/admin/workbench')).toBe('/admin/workbench');
    expect(workbenchReturnHref('/admin/workbench?instanceView=current')).toBe('/admin/workbench?instanceView=current');
  });

  it('rejects external, unrelated and extended return paths', () => {
    for (const value of [null, 'https://example.com/admin/workbench', '//example.com/admin/workbench', '/admin/instances', '/admin/workbench?instanceView=current&next=https://example.com', '/admin/workbench#settings']) {
      expect(workbenchReturnHref(value)).toBeNull();
    }
  });
});
