import { describe, expect, it } from 'vitest';
import { formatCompactTimeRange, groupRangeInstances, rangeBatchBusy, rangeBatchStatus, rangeBatchStatusEntries } from './range-instance-batches';
import { formatAdminDateTime } from './admin-screen';
import type { RangeInstance } from './admin-types';

const members: RangeInstance[] = [2, 1].map(index => ({ id: `range-${index}`, name: `靶场-${index}`, status: 'running',
  launchBatch: { id: 'batch-a', name: '靶场', index, quantity: 2 } }));
describe('range batch display groups', () => {
  it('keeps every batch intact and sorts members by their launch index', () => {
    const groups = groupRangeInstances([...members, { ...members[0], id: 'other', launchBatch: { ...members[0].launchBatch!, id: 'batch-b' } },
      { id: 'single', name: '靶场-3', status: 'running' }]);
    expect(groups).toHaveLength(3);
    expect(groups[0].instances.map(instance => instance.id)).toEqual(['range-1', 'range-2']);
    expect(groups[2].isBatch).toBe(false);
  });
  it('matches a child name but retains the full batch action scope', () => {
    const groups = groupRangeInstances(members, '  靶场-2 ');
    expect(groups).toHaveLength(1);
    expect(groups[0].instances).toHaveLength(2);
    expect(groupRangeInstances(members, '不存在')).toEqual([]);
  });
  it('summarizes real member states and blocks closure during create/update', () => {
    expect(rangeBatchStatus([{ ...members[0], status: 'destroy_failed' }, members[1]])).toBe('1 销毁失败 / 1 运行中');
    expect(rangeBatchStatusEntries([{ ...members[0], status: 'destroy_failed' }, members[1]])).toEqual([
      { status: 'destroy_failed', label: '销毁失败', count: 1, variant: 'destructive' },
      { status: 'running', label: '运行中', count: 1, variant: 'default' },
    ]);
    expect(rangeBatchStatusEntries([
      { ...members[0], status: 'destroyed' },
      { ...members[1], status: 'destroyed' },
    ])).toEqual([
      { status: 'destroyed', label: '已销毁', count: 2, variant: 'outline' },
    ]);
    expect(rangeBatchBusy(members)).toBe(false);
    for (const status of ['pending_create', 'creating', 'pending_update', 'updating']) expect(rangeBatchBusy([{ ...members[0], status }])).toBe(true);
  });
  it('formats same-day, cross-day, cross-year, and partial time ranges on a single line with full-second tooltips', () => {
    const localIso = (year: number, month: number, day: number, hour: number, minute: number, second = 0) =>
      new Date(year, month - 1, day, hour, minute, second).toISOString();
    const sameDayStart = localIso(2026, 11, 25, 13, 51, 12);
    const sameDayEnd = localIso(2026, 11, 25, 22, 0, 45);
    expect(formatCompactTimeRange(sameDayStart, sameDayEnd)).toEqual({
      display: '2026-11-25 13:51 ~ 22:00',
      full: `${formatAdminDateTime(sameDayStart)} ~ ${formatAdminDateTime(sameDayEnd)}`,
    });

    const crossDayEnd = localIso(2026, 11, 26, 2, 48, 9);
    expect(formatCompactTimeRange(sameDayStart, crossDayEnd)).toEqual({
      display: '2026-11-25 13:51 ~ 11-26 02:48',
      full: `${formatAdminDateTime(sameDayStart)} ~ ${formatAdminDateTime(crossDayEnd)}`,
    });

    const crossYearEnd = localIso(2027, 1, 2, 8, 15, 0);
    expect(formatCompactTimeRange(sameDayStart, crossYearEnd)).toEqual({
      display: '2026-11-25 13:51 ~ 2027-01-02 08:15',
      full: `${formatAdminDateTime(sameDayStart)} ~ ${formatAdminDateTime(crossYearEnd)}`,
    });

    expect(formatCompactTimeRange(sameDayStart, null)).toEqual({
      display: '2026-11-25 13:51 ~ 暂无',
      full: `${formatAdminDateTime(sameDayStart)} ~ 暂无`,
    });
    expect(formatCompactTimeRange(null, sameDayEnd)).toEqual({
      display: '暂无 ~ 2026-11-25 22:00',
      full: `暂无 ~ ${formatAdminDateTime(sameDayEnd)}`,
    });
    expect(formatCompactTimeRange(null, null)).toEqual({ display: '暂无', full: null });
  });
});
