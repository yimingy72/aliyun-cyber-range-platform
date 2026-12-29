import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { checkRepoInvariants } from '../scripts/ci/check-repo-invariants.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function withTempRepo(files, fn) {
  const root = mkdtempSync(resolve(tmpdir(), 'repo-invariants-'));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const full = resolve(root, rel);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, content, 'utf8');
    }
    return fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('live repository satisfies all executable code, doc, and skill contract invariants', () => {
  const errors = checkRepoInvariants(repoRoot, { checkDocs: true });
  assert.deepEqual(errors, []);
});

test('flags native <select> and <datalist> in web components', () => {
  const errors = withTempRepo({
    'apps/web/components/admin/bad-filter.tsx': 'export function Bad() { return <select><option>a</option></select>; }',
  }, (root) => checkRepoInvariants(root));
  assert.ok(errors.some((e) => e.includes('[no-native-select]')));
});

test('flags retired classic and cel theme selectors in web CSS and TSX', () => {
  const errors = withTempRepo({
    'apps/web/app/bad.css': "html[data-platform-theme='classic'] { color: red; }\nhtml[data-platform-theme='cel'] { color: blue; }",
    'apps/web/components/admin/bad-theme.tsx': "export const x = (theme: string) => theme === 'cel';",
  }, (root) => checkRepoInvariants(root));
  assert.ok(errors.some((e) => e.includes('[no-retired-theme-css]')));
  assert.ok(errors.some((e) => e.includes('[no-retired-theme]')));
});

test('flags hardcoded .role === admin checks in new web components', () => {
  const errors = withTempRepo({
    'apps/web/components/admin/theory/bad-screen.tsx': "export const x = (p: any) => p.role === 'admin';",
  }, (root) => checkRepoInvariants(root));
  assert.ok(errors.some((e) => e.includes('[no-role-name-auth]')));
});

test('flags ad-hoc setInterval polling in non-allowlisted web components', () => {
  const errors = withTempRepo({
    'apps/web/components/admin/theory/row-cell.tsx': 'export const poll = () => setInterval(() => {}, 1000);',
  }, (root) => checkRepoInvariants(root));
  assert.ok(errors.some((e) => e.includes('[no-row-polling]')));
});

test('flags unguarded admin API controllers', () => {
  const errors = withTempRepo({
    'apps/api/src/teaching/unguarded.controller.ts': "@Controller('admin/teaching/foo')\nexport class FooController { @Get() list() {} }",
  }, (root) => checkRepoInvariants(root));
  assert.ok(errors.some((e) => e.includes('[api-auth-guard]')));
});

test('flags broken doc links and AGENTS.md budget/stale directives when checkDocs is enabled', () => {
  const errors = withTempRepo({
    'AGENTS.md': '代码开发已暂停\n[missing](./does-not-exist.md)\n' + 'x'.repeat(7000),
  }, (root) => checkRepoInvariants(root, { checkDocs: true, maxAgentsBytes: 6144 }));
  assert.ok(errors.some((e) => e.includes('[agents-doc-budget]')));
  assert.ok(errors.some((e) => e.includes('[agents-stale-directive]')));
  assert.ok(errors.some((e) => e.includes('[broken-doc-link]')));
});

test('resolves angle-wrapped links, spaces and route groups without false missing targets', () => {
  const errors = withTempRepo({
    'README.md': '[route](<apps/web/app/(admin-auth)/login/page.tsx>)\n[guide](<docs/Run Book.md#steps>)\n[plain](docs/(ops)/guide.md)\n',
    'apps/web/app/(admin-auth)/login/page.tsx': 'export const page = true;',
    'docs/Run Book.md': '# Steps',
    'docs/(ops)/guide.md': '# Guide',
  }, (root) => checkRepoInvariants(root, { checkDocs: true }));
  assert.deepEqual(errors, []);
});

test('still rejects missing angle-wrapped and parenthesized local links', () => {
  const errors = withTempRepo({
    'README.md': '[missing](<docs/No Guide.md>)\n[route](apps/web/app/(missing)/page.tsx)',
  }, (root) => checkRepoInvariants(root, { checkDocs: true }));
  assert.equal(errors.filter(error => error.includes('[broken-doc-link]')).length, 2);
});
