import { appendFileSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const GLOBAL_PATTERNS = [
  /^(?:package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|tsconfig(?:\.[^/]+)?\.json|\.npmrc|\.nvmrc|\.node-version)$/,
  /^\.github\/workflows\//,
  /^scripts\/ci\//,
];

const KNOWN_PACKAGES = new Set([
  'database',
  'iac-runner',
  'platform-api-client',
  'scenario-runtime',
]);

const API_PATTERNS = [
  /^apps\/api\//,
  /^packages\/database\//,
  /^packages\/platform-api-client\//,
  /^packages\/scenario-runtime\//,
  /^packages\/iac-runner\//,
  /^infra\/opentofu\//,
  /^scripts\/openstack\/tunnel\//,
  /^scripts\/dev\/start-postgres\.sh$/,
  /^scripts\/dev\/stop-postgres\.sh$/,
  /^deploy\/current-system\/Caddyfile\.openstack/,
  /^deploy\/current-system\/docker-compose\.openstack\.yml$/,
  /^docs\/openstack-production-deployment\.md$/,
  /^docs\/product\/training-platform-plan\/templates\/学员批量创建模板\.xlsx$/,
  /^\.env\.example$/,
];

const WEB_PATTERNS = [
  /^apps\/web\//,
  /^packages\/platform-api-client\//,
  /^packages\/scenario-runtime\//,
];

const MCP_PATTERNS = [
  /^apps\/mcp\//,
  /^packages\/database\//,
  /^packages\/platform-api-client\//,
  /^packages\/scenario-runtime\//,
  /^infra\/keycloak\/themes\//,
];

const SCRIPTS_DEPLOY_PATTERNS = [
  /^scripts\//,
  /^deploy\//,
  /^docker-compose[^/]*\.ya?ml$/,
  /^infra\/keycloak(?:-unified)?\//,
  /^infra\/opentofu\//,
  /^test\//,
  /^\.dockerignore$/,
  /^\.env\.example$/,
  /^apps\/platform-backup\//,
  /^apps\/api\/package\.json$/,
  /^packages\/iac-runner\/package\.json$/,
  /^apps\/web\/public\/brand\/platform-mark\.svg$/,
  /^apps\/api\/src\/provisioning\/automatic-destroy-policy\.ts$/,
  /^apps\/api\/src\/provisioning\/root-wrapper-template\.ts$/,
  /^apps\/api\/Dockerfile$/,
];

const OPENTOFU_PATTERNS = [
  /^infra\/opentofu\//,
  /^infra\/terraform\//,
  /^scripts\/provider\//,
  /^scripts\/dev\/validate-opentofu-example\.sh$/,
  /^scripts\/dev\/validate-tencentcloud-opentofu\.sh$/,
  /^scripts\/dev\/download-[^/]+-provider\.sh$/,
  /^scripts\/docker\/seed-provider-mirror\.sh$/,
  /^scripts\/docker\/tencentcloud-iac\.Dockerfile$/,
  /^scripts\/docker\/check-tencentcloud-[^/]+\.cjs$/,
  /^scripts\/openstack\//,
  /^deploy\/current-system\/scripts\/docker\/seed-provider-mirror\.sh$/,
  /^packages\/iac-runner\//,
  /^apps\/api\/src\/provisioning\//,
  /^apps\/api\/src\/admin\/single-instance-opentofu-execution\.service\.ts$/,
  /^apps\/api\/test\/single-instance-opentofu-execution\.spec\.ts$/,
];

const DOCKER_BUILD_PATTERNS = [
  /(?:^|\/)Dockerfile[^/]*$/,
  /^docker-compose[^/]*\.ya?ml$/,
  /^deploy\//,
  /^infra\/keycloak\//,
  /^scripts\/docker\/seed-provider-mirror\.sh$/,
  /^\.dockerignore$/,
];

function normalizePath(raw) {
  return String(raw ?? '')
    .trim()
    .replaceAll('\\', '/')
    .replace(/^\.\//, '');
}

function matchAny(file, patterns) {
  return patterns.some((pattern) => pattern.test(file));
}

function isUnknownSharedPackage(file) {
  const match = /^packages\/([^/]+)\//.exec(file);
  return Boolean(match && !KNOWN_PACKAGES.has(match[1]));
}

export function classifyChangedFiles(rawFiles, context = {}) {
  const {
    eventName = 'pull_request',
    runFullInput = false,
    diffFailed = false,
  } = context;

  const files = [...new Set(rawFiles.map(normalizePath).filter(Boolean))];
  const forceFull =
    diffFailed ||
    eventName === 'push' ||
    (eventName === 'workflow_dispatch' && runFullInput !== false && runFullInput !== 'false');

  const globalChanged = files.some((file) => matchAny(file, GLOBAL_PATTERNS));
  const runAll = forceFull || globalChanged;

  const providerAlicloudRebuild = files.some((file) => /^scripts\/provider\/alicloud-fast-wait\//.test(file));
  const providerTencentRebuild = files.some((file) => /^scripts\/provider\/tencentcloud-idempotency\//.test(file));

  const api = runAll || files.some((file) => matchAny(file, API_PATTERNS) || isUnknownSharedPackage(file));
  const web = runAll || files.some((file) => matchAny(file, WEB_PATTERNS) || isUnknownSharedPackage(file));
  const mcp = runAll || files.some((file) => matchAny(file, MCP_PATTERNS) || isUnknownSharedPackage(file));
  const scriptsDeploy = runAll || files.some((file) => matchAny(file, SCRIPTS_DEPLOY_PATTERNS));
  const opentofu = runAll || files.some((file) => matchAny(file, OPENTOFU_PATTERNS));
  const dockerBuild = runAll || files.some((file) => matchAny(file, DOCKER_BUILD_PATTERNS));

  return {
    run_all: runAll,
    api,
    web,
    mcp,
    scripts_deploy: scriptsDeploy,
    opentofu,
    provider_alicloud_rebuild: providerAlicloudRebuild,
    provider_tencent_rebuild: providerTencentRebuild,
    docker_build: dockerBuild,
  };
}

function parseArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--files-from-stdin') {
      options.filesFromStdin = true;
    } else if (arg === '--json') {
      options.json = true;
    } else if (arg.startsWith('--')) {
      const [key, inlineValue] = arg.slice(2).split('=', 2);
      if (inlineValue !== undefined) {
        options[key] = inlineValue;
      } else {
        options[key] = argv[i + 1];
        i += 1;
      }
    }
  }
  return options;
}

function gitChangedFiles(baseSha, headSha) {
  const normalizedBase = (baseSha ?? '').trim();
  const normalizedHead = (headSha ?? 'HEAD').trim() || 'HEAD';
  if (!normalizedBase || /^0+$/.test(normalizedBase)) {
    return { files: [], diffFailed: true };
  }
  try {
    const out = execFileSync('git', ['-c', 'core.quotepath=false', 'diff', '--name-only', `${normalizedBase}...${normalizedHead}`], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { files: out.split(/\r?\n/).filter(Boolean), diffFailed: false };
  } catch {
    try {
      const out = execFileSync('git', ['-c', 'core.quotepath=false', 'diff', '--name-only', normalizedBase, normalizedHead], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      return { files: out.split(/\r?\n/).filter(Boolean), diffFailed: false };
    } catch {
      return { files: [], diffFailed: true };
    }
  }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = parseArgs(process.argv.slice(2));
  const eventName = args.event ?? process.env.GITHUB_EVENT_NAME ?? 'pull_request';
  const rawRunFull = args['run-full'] ?? process.env.INPUT_RUN_FULL;
  const runFullInput = rawRunFull === undefined || rawRunFull === ''
    ? eventName === 'workflow_dispatch'
    : rawRunFull === 'true' || rawRunFull === true;

  let files = [];
  let diffFailed = false;

  if (args.files !== undefined) {
    files = args.files.split(/[\n,]/).map((item) => item.trim()).filter(Boolean);
  } else if (args.filesFromStdin) {
    files = readFileSync(0, 'utf8').split(/\r?\n/).map((item) => item.trim()).filter(Boolean);
  } else if (eventName === 'push' || (eventName === 'workflow_dispatch' && runFullInput)) {
    // Full run; still inspect diff if base/head provided so provider rebuild flags stay accurate.
    const baseSha = args['base-sha'] ?? process.env.BASE_SHA ?? '';
    const headSha = args['head-sha'] ?? process.env.HEAD_SHA ?? 'HEAD';
    if (baseSha && !/^0+$/.test(baseSha)) {
      const result = gitChangedFiles(baseSha, headSha);
      files = result.files;
    }
  } else {
    const baseSha = args['base-sha'] ?? process.env.BASE_SHA ?? '';
    const headSha = args['head-sha'] ?? process.env.HEAD_SHA ?? 'HEAD';
    const result = gitChangedFiles(baseSha, headSha);
    files = result.files;
    diffFailed = result.diffFailed;
  }

  const outputs = classifyChangedFiles(files, { eventName, runFullInput, diffFailed });
  const githubOutputPath = args['github-output'] ?? process.env.GITHUB_OUTPUT;
  if (githubOutputPath) {
    const lines = Object.entries(outputs).map(([key, value]) => `${key}=${value ? 'true' : 'false'}`);
    appendFileSync(githubOutputPath, `${lines.join('\n')}\n`, 'utf8');
  }

  if (args.json) {
    process.stdout.write(`${JSON.stringify({ eventName, changedCount: files.length, diffFailed, outputs }, null, 2)}\n`);
  } else {
    process.stdout.write(`Event: ${eventName} | Changed files: ${files.length}${diffFailed ? ' (diff fallback -> run_all)' : ''}\n`);
    for (const [key, value] of Object.entries(outputs)) {
      process.stdout.write(`  ${key}=${value}\n`);
    }
  }
}
