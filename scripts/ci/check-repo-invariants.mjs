import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { checkSkillContracts } from '../skills/check-skill-contracts.mjs';

const LEGACY_ROLE_ADMIN_ALLOWLIST = new Set([
  'apps/web/components/admin/cloud-workspace-provider.tsx',
  'apps/web/components/admin/range-instances-screen.tsx',
  'apps/web/components/admin/use-admin-session.ts',
]);

const SCREEN_POLLING_ALLOWLIST = new Set([
  'apps/web/components/admin/packed-image-tasks-dialog.tsx',
  'apps/web/components/admin/single-instances-screen.tsx',
]);

const PUBLIC_CONTROLLER_ALLOWLIST = new Set([
  'apps/api/src/app.controller.ts',
  'apps/api/src/identity/learner-auth.controller.ts',
  'apps/api/src/container-runtime/container-host-bootstrap.controller.ts',
]);

function walkFiles(dir, predicate, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.next' || entry.name === 'dist' || entry.name === '.git') continue;
    const full = resolve(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, predicate, out);
    else if (predicate(full)) out.push(full);
  }
  return out;
}

function isRuntimeSource(path) {
  return /\.(?:ts|tsx)$/.test(path) && !/\.(?:test|spec)\.(?:ts|tsx)$/.test(path);
}

function toPosix(rootDir, fullPath) {
  return relative(rootDir, fullPath).replaceAll('\\', '/');
}

function checkWebComponentsAndStyles(rootDir, errors) {
  const webAppAndComponents = [
    ...walkFiles(resolve(rootDir, 'apps/web/app'), isRuntimeSource),
    ...walkFiles(resolve(rootDir, 'apps/web/components'), isRuntimeSource),
  ];

  // Enforce cel retirement automatically once apps/web/app/cel-theme.css is removed (Wave 1A).
  const celRetired = !existsSync(resolve(rootDir, 'apps/web/app/cel-theme.css'));
  const retiredThemeRe = celRetired
    ? /data-platform-theme\s*=\s*['"](?:classic|cel)['"]|['"](?:classic|cel)['"]\s*===?\s*theme\b|\btheme\s*===?\s*['"](?:classic|cel)['"]/
    : /data-platform-theme\s*=\s*['"]classic['"]|['"]classic['"]\s*===?\s*theme\b|\btheme\s*===?\s*['"]classic['"]/;
  const retiredThemeCssRe = celRetired
    ? /data-platform-theme\s*=\s*['"](?:classic|cel)['"]/
    : /data-platform-theme\s*=\s*['"]classic['"]/;

  for (const file of webAppAndComponents) {
    const rel = toPosix(rootDir, file);
    const content = readFileSync(file, 'utf8');

    if (/<(?:select|datalist)\b/.test(content)) {
      errors.push(`[no-native-select] ${rel}: use themed components/ui Select or Combobox instead of native <select>/<datalist>.`);
    }

    if (retiredThemeRe.test(content)) {
      errors.push(`[no-retired-theme] ${rel}: classic/cel themes have been retired; only data-dense and kontur-paper are supported.`);
    }

    if (rel.startsWith('apps/web/components/') && !LEGACY_ROLE_ADMIN_ALLOWLIST.has(rel)) {
      if (/\.role\s*[!=]==?\s*['"]admin['"]/.test(content)) {
        errors.push(`[no-role-name-auth] ${rel}: do not check .role === 'admin' in components; use permission grants or isPlatformManager.`);
      }
    }

    if (rel.startsWith('apps/web/components/') && !SCREEN_POLLING_ALLOWLIST.has(rel)) {
      if (/\bsetInterval\s*\(/.test(content)) {
        errors.push(`[no-row-polling] ${rel}: avoid ad-hoc setInterval polling outside approved screen/dialog controllers.`);
      }
    }
  }

  const webCss = [
    ...walkFiles(resolve(rootDir, 'apps/web/app'), (p) => p.endsWith('.css')),
    ...walkFiles(resolve(rootDir, 'apps/web/components'), (p) => p.endsWith('.css')),
  ];

  for (const file of webCss) {
    const rel = toPosix(rootDir, file);
    const content = readFileSync(file, 'utf8');
    if (retiredThemeCssRe.test(content)) {
      errors.push(`[no-retired-theme-css] ${rel}: retired classic/cel theme CSS selector is forbidden.`);
    }
  }
}

function checkApiControllers(rootDir, errors) {
  const controllers = walkFiles(resolve(rootDir, 'apps/api/src'), (p) => p.endsWith('.controller.ts'));
  for (const file of controllers) {
    const rel = toPosix(rootDir, file);
    if (PUBLIC_CONTROLLER_ALLOWLIST.has(rel)) continue;
    const content = readFileSync(file, 'utf8');
    const controllerMatches = [...content.matchAll(/@Controller\(([^)]*)\)/g)];
    if (!controllerMatches.length) continue;

    // Split on @Controller to verify each declared controller class has AdminAuthGuard
    // either at class level or on every HTTP route handler method.
    for (let i = 0; i < controllerMatches.length; i += 1) {
      const start = controllerMatches[i].index ?? 0;
      const end = i + 1 < controllerMatches.length ? (controllerMatches[i + 1].index ?? content.length) : content.length;
      const slice = content.slice(start, end);
      const classHeader = slice.slice(0, Math.max(0, slice.indexOf('export class')));
      const hasClassGuard = /@UseGuards\([^)]*\bAdminAuthGuard\b[^)]*\)/.test(classHeader);
      if (hasClassGuard) continue;

      const routeMatches = [...slice.matchAll(/@(?:Get|Post|Put|Patch|Delete|All)\(/g)];
      const guardMatches = [...slice.matchAll(/@UseGuards\([^)]*\bAdminAuthGuard\b[^)]*\)/g)];
      if (!routeMatches.length || guardMatches.length < routeMatches.length) {
        errors.push(`[api-auth-guard] ${rel}: controller (${controllerMatches[i][1]}) is missing @UseGuards(AdminAuthGuard) coverage.`);
      }
    }
  }
}

function checkDocHygiene(rootDir, errors, maxAgentsBytes) {
  const agentsPath = resolve(rootDir, 'AGENTS.md');
  if (existsSync(agentsPath)) {
    const size = statSync(agentsPath).size;
    if (size > maxAgentsBytes) {
      errors.push(`[agents-doc-budget] AGENTS.md is ${size} bytes (budget: <= ${maxAgentsBytes} bytes). Convert rules to tests/lints instead of prose.`);
    }
    const text = readFileSync(agentsPath, 'utf8');
    for (const stalePattern of [/代码开发已暂停/, /源码继续暂停/, /暂不恢复.*开发/]) {
      if (stalePattern.test(text)) {
        errors.push(`[agents-stale-directive] AGENTS.md contains stale session pause directive matching ${stalePattern}.`);
      }
    }
  }

  const mdRoots = [
    resolve(rootDir, 'AGENTS.md'),
    resolve(rootDir, 'README.md'),
    resolve(rootDir, 'apps/mcp/README.md'),
    ...walkFiles(resolve(rootDir, 'deploy'), (p) => p.endsWith('.md')),
    ...walkFiles(resolve(rootDir, 'docs'), (p) => p.endsWith('.md')),
    ...walkFiles(resolve(rootDir, 'skills'), (p) => p.endsWith('.md')),
    ...walkFiles(resolve(rootDir, 'infra'), (p) => p.endsWith('.md')),
    ...walkFiles(resolve(rootDir, 'scripts'), (p) => p.endsWith('.md')),
  ].filter((p) => existsSync(p));

  for (const file of mdRoots) {
    const rel = toPosix(rootDir, file);
    const content = readFileSync(file, 'utf8')
      .replace(/```[\s\S]*?```/g, '')
      .replace(/<!--[\s\S]*?-->/g, '');
    for (const match of content.matchAll(/\[[^\]]*\]\((?:<([^>]+)>|((?:[^()\s]|\([^()\r\n]*\))+))(?:\s+["'][^"']*["'])?\)/g)) {
      const rawTarget = match[1] ?? match[2];
      if (!rawTarget || /^(?:[a-z][a-z\d+.-]*:|#)/i.test(rawTarget)) continue;
      const targetPath = rawTarget.split('#')[0];
      if (!targetPath) continue;
      const resolved = resolve(dirname(file), targetPath);
      if (!existsSync(resolved)) {
        errors.push(`[broken-doc-link] ${rel} links to missing target "${rawTarget}".`);
      }
    }
  }
}

export function checkRepoInvariants(rootDir, options = {}) {
  const { checkDocs = false, checkSkills, maxAgentsBytes = 6144 } = options;
  const errors = [];
  checkWebComponentsAndStyles(rootDir, errors);
  checkApiControllers(rootDir, errors);
  if (checkDocs) {
    checkDocHygiene(rootDir, errors, maxAgentsBytes);
  }
  const shouldCheckSkills =
    checkSkills ??
    (existsSync(resolve(rootDir, 'skills/multi')) ||
      existsSync(resolve(rootDir, 'packages/scenario-runtime/src/mcp-tool-catalog.ts')));
  if (shouldCheckSkills) {
    const skillResult = checkSkillContracts(rootDir);
    errors.push(...skillResult.errors);
  }
  return errors;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
  const checkDocs = process.argv.includes('--check-docs');
  const errors = checkRepoInvariants(repoRoot, { checkDocs });
  if (errors.length) {
    for (const err of errors) console.error(err);
    process.exit(1);
  }
  console.log(`Repo invariants passed (${checkDocs ? 'code + docs + skills' : 'code + skills'}).`);
}
