import fs from 'node:fs';
import path from 'node:path';

import { compile } from 'tailwindcss';
import { describe, expect, it } from 'vitest';

function getRuleBlock(css: string, selector: string) {
  const escapedSelector = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = css.match(new RegExp(`${escapedSelector}\\s*\\{[\\s\\S]*?\\}`, 'm'));

  return match?.[0] ?? '';
}

function getAtRuleBlock(css: string, atRule: string) {
  const atRuleStart = css.indexOf(atRule);
  const openingBrace = css.indexOf('{', atRuleStart);

  if (atRuleStart === -1 || openingBrace === -1) {
    return '';
  }

  let depth = 0;

  for (let index = openingBrace; index < css.length; index += 1) {
    if (css[index] === '{') {
      depth += 1;
    } else if (css[index] === '}') {
      depth -= 1;

      if (depth === 0) {
        return css.slice(openingBrace + 1, index);
      }
    }
  }

  return '';
}

describe('design system CSS transition contract', () => {
  const stylesheet = ['globals.css', '../components/admin/template-editor/topology-workbench.css']
    .map(file => fs.readFileSync(path.resolve(__dirname, file), 'utf8')).join('\n');

  it('keeps one table scroller and gives cold topology the same bounded workspace footprint', () => {
    const outer = getRuleBlock(stylesheet, '.range-instance-directory-table');
    expect(outer).toContain('min-width: 0');
    expect(outer).toContain('max-width: 100%');
    expect(outer).not.toContain('overflow-x: auto');
    expect(getRuleBlock(stylesheet, ".range-instance-directory-table [data-slot='admin-data-table-frame']")).toContain('min-width: 0');
    expect(getRuleBlock(stylesheet, "[data-slot='admin-data-table-frame'] [data-slot='table']")).toContain('min-width: var(--admin-table-min-width)');
    const grid = getRuleBlock(stylesheet, '.range-instance-topology-grid');
    expect(grid).toContain('max-width: 100%');
    expect(grid).toContain('min-width: 0');
    expect(grid).toContain('height: max(680px, calc(100dvh - 240px))');
    expect(getRuleBlock(stylesheet, '.range-instance-topology-placeholder')).toContain('height: 100%');
    expect(getRuleBlock(stylesheet, '.range-instance-topology-grid:has(.topology-flow-workbench) > .template-property-panel')).toContain('position: absolute');
    const reducedMotion = stylesheet.slice(stylesheet.indexOf('@media (prefers-reduced-motion: reduce)', stylesheet.indexOf('.range-instance-topology-placeholder')));
    expect(reducedMotion).toContain('.range-instance-topology-grid > .template-property-panel');
    expect(reducedMotion).toContain('animation: none');
  });

  it('defines the Tailwind import and core shadcn tokens', () => {
    expect(stylesheet).toContain('@import "tailwindcss";');
    expect(stylesheet).toContain('--background:');
    expect(stylesheet).toContain('--foreground:');
    expect(stylesheet).toContain('--primary:');
    expect(stylesheet).toContain('--radius:');
  });

  it('keeps the shadcn CLI out of production CSS while retaining generated state and orientation variants', async () => {
    expect(stylesheet).not.toContain('shadcn/');

    for (const variant of ['data-open', 'data-closed', 'data-disabled', 'data-active', 'data-horizontal', 'data-vertical']) {
      expect(stylesheet).toContain(`@custom-variant ${variant}`);
    }

    expect(stylesheet).toContain('&:where([data-orientation="horizontal"])');
    expect(stylesheet).toContain('@custom-variant data-vertical (&[data-orientation="vertical"]);');

    const compiler = await compile(
      stylesheet
        .replace('@import "tailwindcss";', '@tailwind utilities;')
        .replace('@import "tw-animate-css";', ''),
    );
    const output = compiler.build(['group-data-horizontal/tabs:flex-col', 'group-data-vertical/tabs:flex-col']);

    expect(output).toContain(
      '.group-data-horizontal\\/tabs\\:flex-col:is(:where(.group\\/tabs):where([data-orientation="horizontal"]) *)',
    );
    expect(output).toContain(
      '.group-data-vertical\\/tabs\\:flex-col:is(:where(.group\\/tabs)[data-orientation="vertical"] *)',
    );
  });

  it('keeps the approved transition token values', () => {
    for (const token of [
      '--background: #eff4fb;',
      '--foreground: #1d2b44;',
      '--card: #ffffff;',
      '--card-foreground: #1d2b44;',
      '--popover: #ffffff;',
      '--popover-foreground: #1d2b44;',
      '--primary: #1f5fbf;',
      '--primary-foreground: #ffffff;',
      '--secondary: #edf3fb;',
      '--secondary-foreground: #21314c;',
      '--muted: #f5f7fb;',
      '--muted-foreground: #617089;',
      '--accent: #e9f1ff;',
      '--accent-foreground: #184b97;',
      '--destructive: #bf3f45;',
      '--border: #d7dfe9;',
      '--input: #d7dfe9;',
      '--ring: #1f5fbf;',
      '--radius: 0.5rem;',
    ]) {
      expect(stylesheet).toContain(token);
    }
  });

  it('defines restrained route and table feedback with a reduced-motion fallback', () => {
    const routeTransition = getRuleBlock(stylesheet, '.admin-content-transition');
    const tableRefresh = getRuleBlock(stylesheet, '.admin-data-table-refresh-indicator');
    const reducedMotion = getAtRuleBlock(stylesheet, '@media (prefers-reduced-motion: reduce)');

    expect(routeTransition).not.toContain('animation:');
    expect(tableRefresh).toContain('opacity: 1');
    expect(tableRefresh).not.toContain('animation:');
    expect(reducedMotion).toContain('animation: none !important');
    expect(reducedMotion).toContain('transition-duration: 0.01ms !important');
  });

  it('defines a centered single-surface admin login entry', () => {
    const loginShell = getRuleBlock(stylesheet, '.admin-login-shell');
    const loginLayout = getRuleBlock(stylesheet, '.admin-login-layout');
    const loginCard = getRuleBlock(stylesheet, '.admin-login-card');
    const loginForm = getRuleBlock(stylesheet, '.admin-login-form');
    const loginCopy = getRuleBlock(stylesheet, '.admin-login-copy');
    const loginCommand = getRuleBlock(stylesheet, '.admin-login-command');
    const narrowScreenRules = getAtRuleBlock(stylesheet, '@media (max-width: 720px)');

    expect(loginShell).toContain('background: #f5f7fb');
    expect(loginShell).toContain('place-items: center');
    expect(loginShell).toContain('display: grid');
    expect(loginShell).toContain('padding: 24px');
    expect(loginLayout).toContain('width: min(420px, 100%)');
    expect(loginLayout).not.toContain('grid-template-columns');
    expect(loginCard).toContain('border-radius: 6px');
    expect(loginCard).toContain('padding: 34px');
    expect(loginCard).toContain('max-width: 420px');
    expect(loginCard).toContain('animation: admin-content-enter 200ms cubic-bezier(0.2, 0.8, 0.2, 1) both');
    expect(loginForm).toContain('gap: 18px');
    expect(loginCopy).toContain('text-align: left');
    expect(loginCommand).toContain('justify-content: space-between');
    expect(loginCommand).toContain('width: 100%');
    expect(stylesheet).not.toContain('.admin-login-context');
    expect(getRuleBlock(narrowScreenRules, '.admin-login-shell')).toContain('padding: 16px');
    expect(getRuleBlock(narrowScreenRules, '.admin-login-card')).toContain('padding: 26px 22px');
  });

  it('maps generated font, sidebar, and chart utilities to light-mode tokens', () => {
    const rootTokens = getRuleBlock(stylesheet, ':root');
    const themeMapping = getRuleBlock(stylesheet, '@theme inline');

    expect(rootTokens).toContain(
      "--platform-font-sans: 'PingFang SC', 'Noto Sans CJK SC', 'Hiragino Sans GB', 'Microsoft YaHei', system-ui, sans-serif;",
    );
    expect(themeMapping).toContain('--font-sans: var(--platform-font-sans);');
    expect(themeMapping).toContain('--font-heading: var(--platform-font-sans);');
    expect(themeMapping).not.toContain('--font-sans: var(--font-sans);');

    for (const token of [
      '--sidebar:',
      '--sidebar-foreground:',
      '--sidebar-primary:',
      '--sidebar-primary-foreground:',
      '--sidebar-accent:',
      '--sidebar-accent-foreground:',
      '--sidebar-border:',
      '--sidebar-ring:',
      '--chart-1:',
      '--chart-2:',
      '--chart-3:',
      '--chart-4:',
      '--chart-5:',
    ]) {
      expect(rootTokens).toContain(token);
    }
  });
});

describe('admin page scroll ownership', () => {
  const stylesheet = ['globals.css', '../components/admin/template-editor/topology-workbench.css']
    .map(file => fs.readFileSync(path.resolve(__dirname, file), 'utf8')).join('\n');

  it('lets expanded billing proofs grow the page while keeping the details workspace usable', () => {
    const expanded = '.billing-screen:has(#billing-pending-resources, details[open])';
    expect(getRuleBlock(stylesheet, expanded)).toContain('height: auto');
    expect(getRuleBlock(stylesheet, expanded + ' .billing-detail-workspace')).toContain('height: max(24rem, 60dvh)');
    expect(getRuleBlock(stylesheet, '.billing-pending-list .admin-paginated-list-body')).toContain('max-height: min(20rem, 45dvh)');
    const shortDesktop = getAtRuleBlock(stylesheet, '@media (min-width: 1024px) and (max-height: 720px)');
    expect(getRuleBlock(shortDesktop, '.billing-screen')).toContain('height: auto');
    expect(getRuleBlock(shortDesktop, '.billing-detail-workspace')).toContain('height: max(24rem, 60dvh)');
  });

  it('keeps shared table headers opaque and sticky below dialogs and popovers', () => {
    const table = ":is(.admin-table-scroll, [data-slot='admin-data-table-frame'])";
    const header = getRuleBlock(stylesheet, `${table} [data-slot='table-header']`);
    expect(header).toContain('position: sticky');
    expect(header).toContain('top: 0');
    expect(header).toContain('z-index: var(--layer-sticky)');
    expect(header).toContain('background: var(--muted)');
    expect(getRuleBlock(stylesheet, `${table} [data-slot='table-head']`)).toContain('box-shadow: inset 0 -1px 0 var(--border)');
    expect(stylesheet).toContain('--layer-sticky: 20');
  });

  it('uses only the paginated body as the shared tables scroll owner, including nested image tabs', () => {
    const body = getRuleBlock(stylesheet, '\n.admin-table-scroll');
    expect(fs.readFileSync(path.resolve(__dirname, '../components/admin/shared/admin-paginated-list.tsx'), 'utf8')).toContain('admin-paginated-list-body admin-table-scroll');
    expect(body).toContain('overflow: auto');
    expect(getRuleBlock(stylesheet, ".admin-table-scroll [data-slot='admin-data-table-frame']")).toContain('overflow: visible');
    const inner = getRuleBlock(stylesheet, ".admin-table-scroll [data-slot='admin-data-table-frame'] > [data-slot='table-container']");
    expect(inner).toContain('overflow: visible');
    expect(inner).toContain('max-height: none');
  });

  it('gives non-paginated tables one bounded two-axis scroll container', () => {
    const inner = getRuleBlock(stylesheet, "[data-slot='admin-data-table-frame'] > [data-slot='table-container']");
    expect(inner).toContain('overflow: auto');
    expect(inner).toContain('max-height: 70dvh');
  });

  it('defines one compact surface and responsive inset for admin list workbenches', () => {
    const surface = getRuleBlock(stylesheet, '.admin-workbench-surface');
    const narrowScreenRules = getAtRuleBlock(stylesheet, '@media (max-width: 640px)');

    expect(surface).toContain('border-radius: 6px');
    expect(surface).toContain('background: var(--card)');
    expect(surface).toContain('padding: 16px');
    expect(getRuleBlock(narrowScreenRules, '.admin-workbench-surface')).toContain('padding: 12px');
  });

  it('keeps the workspace inset while hiding the sidebar below the desktop breakpoint', () => {
    const narrowScreenRules = getAtRuleBlock(stylesheet, '@media (max-width: 1023px)');

    expect(getRuleBlock(narrowScreenRules, '.admin-workspace')).toContain('padding: 14px');
    expect(getRuleBlock(narrowScreenRules, '.admin-sidebar')).toContain('display: none');
  });

  it('keeps vertical scrolling on the outer admin content shell', () => {
    const adminMainContent = getRuleBlock(stylesheet, '.admin-main-content');

    expect(adminMainContent).toContain('overflow-y: auto');
    expect(adminMainContent).toContain('scrollbar-width: auto');
  });

  it('does not add a competing scroll container on workbench screens', () => {
    const adminWorkbenchScreen = getRuleBlock(stylesheet, '.admin-workbench-screen');
    const templateWorkbenchScreen = getRuleBlock(stylesheet, '.template-workbench-screen');

    expect(adminWorkbenchScreen).not.toMatch(/overflow-y\s*:/);
    expect(templateWorkbenchScreen).not.toMatch(/overflow-y\s*:/);
  });

  it('allows admin list sections to contain wide tables within their own scroll frames', () => {
    const adminSection = getRuleBlock(stylesheet, '.admin-screen > section');
    const adminWorkbenchPanel = getRuleBlock(stylesheet, '.admin-workbench-panel');

    expect(adminSection).toContain('min-width: 0');
    expect(adminWorkbenchPanel).toContain('grid-template-columns: minmax(0, 1fr)');
  });

  it('constrains the admin main shell so scrolling happens inside the content area', () => {
    const adminMainShell = getRuleBlock(stylesheet, '.admin-main-shell');

    expect(adminMainShell).toContain('min-height: 0');
    expect(adminMainShell).toContain('height: 100%');
    expect(adminMainShell).toContain('overflow: hidden');
  });

  it('anchors single-instance credential tooltips above the row to avoid pagination overlap', () => {
    const credentialTooltip = getRuleBlock(stylesheet, '.single-instance-credential-tooltip');

    expect(credentialTooltip).toContain('bottom: calc(100% + 8px)');
    expect(credentialTooltip).not.toContain('top: calc(100% + 8px)');
  });

  it('uses the light-blue platform treatment for single-instance credential tooltips', () => {
    const credentialTooltip = getRuleBlock(stylesheet, '.single-instance-credential-tooltip');

    expect(credentialTooltip).toContain('background: #edf5ff');
    expect(credentialTooltip).toContain('border: 1px solid #c7ddf7');
    expect(credentialTooltip).not.toContain('background: #1f2f49');
  });

  it('keeps inline topology editor feedback from expanding the desktop toolbar', () => {
    const toolbarTitle = getRuleBlock(stylesheet, '\n.template-editor-toolbar-copy h1');
    const toolbarActions = getRuleBlock(stylesheet, '.template-editor-toolbar-actions');
    const feedback = getRuleBlock(stylesheet, '.template-editor-feedback');

    expect(toolbarTitle).toContain('min-width: 0');
    expect(toolbarTitle).toContain('overflow: hidden');
    expect(toolbarTitle).toContain('text-overflow: ellipsis');
    expect(toolbarTitle).toContain('white-space: nowrap');
    expect(toolbarActions).toContain('flex-wrap: nowrap');
    expect(feedback).toContain('min-width: 0');
  });

  it('keeps paginated list frames stretched to the bottom across themes and locks tabbed/list dialog heights', () => {
    const denseTheme = fs.readFileSync(path.resolve(__dirname, 'data-dense-theme.css'), 'utf8');
    const teachingInstancesCss = fs.readFileSync(path.resolve(__dirname, '../components/admin/teaching-instances-screen.module.css'), 'utf8');
    const paperEditorCss = fs.readFileSync(path.resolve(__dirname, '../components/admin/theory/paper-editor.module.css'), 'utf8');
    const contentCatalogCss = fs.readFileSync(path.resolve(__dirname, '../components/admin/theory/content-catalog.module.css'), 'utf8');
    const workspaceCss = fs.readFileSync(path.resolve(__dirname, '../components/admin/theory/workspace.module.css'), 'utf8');

    expect(stylesheet).not.toContain('data-single-page]) {\n  flex: 0 1 auto;');
    expect(denseTheme).not.toContain('.admin-pagination-screen > .admin-workbench-surface { flex: 0 1 auto; }');
    expect(denseTheme).not.toContain('.admin-paginated-list { flex: 0 1 auto;');
    expect(teachingInstancesCss).not.toContain('flex: 0 1 auto;');
    expect(getRuleBlock(stylesheet, '.admin-paginated-list')).toContain('flex: 1 1 auto');
    expect(getRuleBlock(stylesheet, '.admin-paginated-list')).toContain('grid-template-rows: minmax(0, 1fr) auto');
    expect(stylesheet).toContain(":is(.admin-pagination-screen, .admin-dialog-content) [data-slot='table-body'] > tr:only-child > td:has(> .admin-list-empty)");
    expect(paperEditorCss).toContain('height: min(44rem, calc(100dvh - 5rem))');
    expect(contentCatalogCss).toContain('height: min(44rem, calc(100dvh - 5rem))');
    expect(workspaceCss).toContain('height: min(42rem, calc(100dvh - 5rem))');
  });
});
