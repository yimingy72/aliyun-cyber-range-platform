import { describe, expect, it } from 'vitest';
import { buildVisiblePages, getPagination } from './admin-pagination';

describe('admin pagination pure logic', () => {
  it('clamps selected page and keeps slice and displayed range consistent', () => {
    expect(getPagination(101, 99, 20)).toEqual({
      totalItems: 101,
      page: 6,
      totalPages: 6,
      startIndex: 100,
      endIndex: 120,
      itemStart: 101,
      itemEnd: 101,
    });
    expect(getPagination(-5, Number.NaN, 0)).toMatchObject({
      totalItems: 0,
      page: 1,
      totalPages: 1,
      itemStart: 0,
      itemEnd: 0,
    });
    expect(getPagination(21, 1.9, 20)).toMatchObject({ page: 1, itemStart: 1, itemEnd: 20 });
  });

  it('builds strictly ordered visible page windows with boundary anchors', () => {
    expect(buildVisiblePages(6, 1)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(buildVisiblePages(10, 1)).toEqual([1, 2, 3, 4, 5, 'ellipsis-right', 10]);
    expect(buildVisiblePages(10, 5)).toEqual([1, 'ellipsis-left', 4, 5, 6, 'ellipsis-right', 10]);
    expect(buildVisiblePages(10, 10)).toEqual([1, 'ellipsis-left', 6, 7, 8, 9, 10]);
    for (const count of [1, 2, 7, 8, 10, 100]) {
      for (let page = 1; page <= count; page += 1) {
        const numbers = buildVisiblePages(count, page).filter((value): value is number => typeof value === 'number');
        expect(numbers).toContain(page);
        expect(numbers[0]).toBe(1);
        expect(numbers.at(-1)).toBe(count);
        expect(new Set(numbers).size).toBe(numbers.length);
        expect(numbers).toEqual([...numbers].sort((a, b) => a - b));
      }
    }
  });
});
