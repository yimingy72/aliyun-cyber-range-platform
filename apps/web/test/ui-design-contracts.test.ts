import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { ADMIN_PAGE_SIZE_OPTIONS } from '@/components/admin/admin-pagination';
import { ADMIN_TABLE_WIDTHS } from '@/components/admin/shared/admin-data-table';
import {
  defaultAdminPath,
  MODULE_LINKS,
  moduleTones,
  type ModuleProfile,
} from '@/lib/admin-modules';
import {
  DEFAULT_PLATFORM_THEME,
  PLATFORM_THEMES,
  resolvePlatformTheme,
} from '@/lib/platform-theme';

describe('UI design and navigation contracts (replaces prose design rules)', () => {
  it('retains kontur-paper (default), data-dense, and cel themes and falls back retired classic to kontur-paper', () => {
    expect(Object.keys(PLATFORM_THEMES)).toEqual(['kontur-paper', 'data-dense', 'cel']);
    expect(DEFAULT_PLATFORM_THEME).toBe('kontur-paper');
    expect(resolvePlatformTheme('kontur-paper')).toBe('kontur-paper');
    expect(resolvePlatformTheme('data-dense')).toBe('data-dense');
    expect(resolvePlatformTheme('cel')).toBe('cel');
    expect(resolvePlatformTheme('classic')).toBe('kontur-paper');
    expect(resolvePlatformTheme(undefined)).toBe('kontur-paper');
    expect(resolvePlatformTheme(null)).toBe('kontur-paper');
  });

  it('enforces exact Cel Shading CSS tokens and focus visibility', () => {
    const celCss = readFileSync(resolve(process.cwd(), 'app/cel-theme.css'), 'utf8');
    for (const token of [
      '--cel-ink: #1a1a2e;',
      '--cel-paper: #fafaf5;',
      '--cel-yellow: #f1c40f;',
      '--cel-blue: #4ea8de;',
      '--cel-green: #2ecc71;',
      '--cel-red: #e63946;',
      '--cel-outline: 3px solid var(--cel-ink);',
      '--cel-shadow: 3px 3px 0 var(--cel-ink);',
      '--radius: 0px;',
      '--page-header-size: 22px;',
      '--page-header-weight: 800;',
      ':focus-visible',
    ]) {
      expect(celCss).toContain(token);
    }
  });

  it('enforces exact Data-Dense CSS tokens, spacing, and typography', () => {
    const denseCss = readFileSync(resolve(process.cwd(), 'app/data-dense-theme.css'), 'utf8');
    for (const token of [
      '--dense-ink: #1e293b;',
      '--dense-muted: #64748b;',
      '--dense-surface: #f8fafc;',
      '--dense-line: #e2e8f0;',
      '--dense-radius: 4px;',
      '--dense-workbench-control-height: 28px;',
      '--dense-hover-duration: 120ms;',
      '--page-header-size: 18px;',
      '--page-header-weight: 650;',
      '--ui-font-table-head: .625rem;',
    ]) {
      expect(denseCss).toContain(token);
    }
  });

  it('enforces exact KONTUR Paper CSS tokens and focus visibility', () => {
    const konturCss = readFileSync(resolve(process.cwd(), 'app/kontur-paper-theme.css'), 'utf8');
    for (const token of [
      '--kontur-ink: #16150f;',
      '--kontur-paper: #f4f2ec;',
      '--kontur-card: #fbfaf6;',
      '--kontur-line: #dad5c8;',
      '--kontur-green: #1e5c42;',
      '--kontur-amber: #b7791f;',
      '--kontur-radius: 0px;',
      '--page-header-size: 20px;',
      ':focus-visible',
    ]) {
      expect(konturCss).toContain(token);
    }
  });

  it('fixes top-level module order, color tones, and capability-based default landing', () => {
    expect(MODULE_LINKS.map((item) => item.label)).toEqual([
      '工作台',
      '靶场管理',
      '教学管理',
      '学习中心',
    ]);
    expect(moduleTones).toEqual({
      workbench: 'violet',
      range: 'amber',
      teaching: 'blue',
      assessment: 'green',
    });

    const billingOnlyProfile: ModuleProfile = {
      role: 'user',
      rbacMode: 'enforce',
      cloudWorkspaceId: 'ws-1',
      modules: ['teaching'],
      permissionGrants: [
        {
          scopeType: 'workspace',
          scopeId: 'ws-1',
          permissions: ['module.teaching.access', 'teaching.billing.read'],
        },
      ],
    };
    expect(defaultAdminPath(billingOnlyProfile, { workspaceId: 'ws-1' })).toBe('/admin/teaching/billing');
  });

  it('enforces shared table width constants, page sizes, and 7-column left-aligned question bank', () => {
    expect(ADMIN_TABLE_WIDTHS.creator).toBe('7rem');
    expect(ADMIN_TABLE_WIDTHS.status).toBe('7rem');
    expect(ADMIN_TABLE_WIDTHS.dateTime).toBe('11.5rem');
    expect(ADMIN_TABLE_WIDTHS.identifier).toBe('14rem');
    expect(ADMIN_TABLE_WIDTHS.rangeActions).toBe('12rem');
    expect([...ADMIN_PAGE_SIZE_OPTIONS]).toEqual([20, 50, 100]);

    const contentLibrary = readFileSync(
      resolve(process.cwd(), 'components/admin/theory/content-library.tsx'),
      'utf8',
    );
    const questionColumnsBlock = contentLibrary.slice(
      contentLibrary.indexOf("if (resource === 'questions') return ["),
      contentLibrary.indexOf('];', contentLibrary.indexOf("if (resource === 'questions') return [")) + 2,
    );
    const columnIds = [...questionColumnsBlock.matchAll(/(?:id:\s*'|col\(')([^']+)'/g)].map((m) => m[1]);
    expect(columnIds).toEqual(['title', 'tags', 'type', 'points', 'status', 'createdAt', 'actions']);
    expect(questionColumnsBlock).not.toContain("'right'");
  });

  it('prohibits default underlines on image table names and dialog links', () => {
    const imageTableName = readFileSync(
      resolve(process.cwd(), 'components/admin/image-table-name.tsx'),
      'utf8',
    );
    expect(imageTableName).not.toMatch(/(?:^|[\s"'`])underline(?=[\s"'`]|$)/);
    expect(imageTableName).not.toContain('decoration-dotted');
    expect(imageTableName).toContain('hover:underline');
    expect(imageTableName).toContain('focus-visible:underline');

    const dialog = readFileSync(
      resolve(process.cwd(), 'components/ui/dialog.tsx'),
      'utf8',
    );
    expect(dialog).not.toContain('*:[a]:underline ');
    expect(dialog).toContain('*:[a]:no-underline');
    expect(dialog).toContain('*:[a]:hover:underline');
    expect(dialog).toContain('*:[a]:focus-visible:underline');

    const rangeInstancesScreen = readFileSync(
      resolve(process.cwd(), 'components/admin/range-instances-screen.tsx'),
      'utf8',
    );
    expect(rangeInstancesScreen).not.toMatch(/(?:^|[\s"'`])underline(?=[\s"'`]|$)/);
    expect(rangeInstancesScreen).toContain('admin-list-link');

    const instanceListCss = readFileSync(
      resolve(process.cwd(), 'components/admin/instance-list.module.css'),
      'utf8',
    );
    expect(instanceListCss).toContain('.rangeNameLink {');
    expect(instanceListCss).toContain('text-decoration-line: none;');
    expect(instanceListCss).toContain('.rangeNameLink:focus-visible');
    expect(instanceListCss).toContain('.rangeNameLink:hover:not(:disabled)');
  });
});
