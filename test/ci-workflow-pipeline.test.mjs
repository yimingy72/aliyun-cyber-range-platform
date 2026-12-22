import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { classifyChangedFiles } from '../scripts/ci/classify-changes.mjs';
import { partitionApiTests, verifyApiTestPartition } from '../scripts/ci/select-api-tests.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

test('classifyChangedFiles skips all heavy jobs for docs-only PRs', () => {
  const result = classifyChangedFiles(['docs/operations/guide.md', 'README.md', 'AGENTS.md']);
  assert.deepEqual(result, {
    run_all: false,
    api: false,
    web: false,
    mcp: false,
    scripts_deploy: false,
    opentofu: false,
    provider_alicloud_rebuild: false,
    provider_tencent_rebuild: false,
    docker_build: false,
  });
});

test('classifyChangedFiles triggers only scripts_deploy for deploy script and root test changes', () => {
  const result = classifyChangedFiles([
    'scripts/deploy/rebind-public-url.sh',
    'test/deploy-portable-scripts.test.mjs',
  ]);
  assert.equal(result.run_all, false);
  assert.equal(result.scripts_deploy, true);
  assert.equal(result.api, false);
  assert.equal(result.web, false);
  assert.equal(result.mcp, false);
  assert.equal(result.opentofu, false);
  assert.equal(result.docker_build, false);
});

test('classifyChangedFiles triggers only web for web-only PRs', () => {
  const result = classifyChangedFiles(['apps/web/components/admin/users-screen.tsx']);
  assert.equal(result.run_all, false);
  assert.equal(result.web, true);
  assert.equal(result.api, false);
  assert.equal(result.mcp, false);
  assert.equal(result.scripts_deploy, false);
  assert.equal(result.opentofu, false);
  assert.equal(result.docker_build, false);
});

test('classifyChangedFiles triggers only api for non-provisioning API PRs', () => {
  const result = classifyChangedFiles(['apps/api/src/admin/admin-users.service.ts']);
  assert.equal(result.run_all, false);
  assert.equal(result.api, true);
  assert.equal(result.web, false);
  assert.equal(result.mcp, false);
  assert.equal(result.scripts_deploy, false);
  assert.equal(result.opentofu, false);
  assert.equal(result.docker_build, false);
});

test('classifyChangedFiles triggers api and opentofu for API provisioning changes', () => {
  const result = classifyChangedFiles(['apps/api/src/provisioning/open-tofu-range-provisioner.ts']);
  assert.equal(result.run_all, false);
  assert.equal(result.api, true);
  assert.equal(result.opentofu, true);
  assert.equal(result.web, false);
  assert.equal(result.mcp, false);
  assert.equal(result.docker_build, false);
});

test('classifyChangedFiles fans out shared workspace packages to every downstream consumer', () => {
  const scenarioRuntime = classifyChangedFiles(['packages/scenario-runtime/src/index.ts']);
  assert.equal(scenarioRuntime.api, true);
  assert.equal(scenarioRuntime.web, true);
  assert.equal(scenarioRuntime.mcp, true);
  assert.equal(scenarioRuntime.docker_build, false);

  const apiClient = classifyChangedFiles(['packages/platform-api-client/src/index.ts']);
  assert.equal(apiClient.web, true);
  assert.equal(apiClient.mcp, true);
  assert.equal(apiClient.api, true);

  const database = classifyChangedFiles(['packages/database/prisma/schema.prisma']);
  assert.equal(database.api, true);
  assert.equal(database.mcp, true);
  assert.equal(database.web, false);

  const iacRunner = classifyChangedFiles(['packages/iac-runner/src/open-tofu-runner.ts']);
  assert.equal(iacRunner.api, true);
  assert.equal(iacRunner.opentofu, true);
  assert.equal(iacRunner.web, false);

  const futureShared = classifyChangedFiles(['packages/shared/src/types.ts']);
  assert.equal(futureShared.api, true);
  assert.equal(futureShared.web, true);
  assert.equal(futureShared.mcp, true);
});

test('classifyChangedFiles triggers docker_build and domain tests for Dockerfile and Keycloak changes', () => {
  const webDockerfile = classifyChangedFiles(['apps/web/Dockerfile']);
  assert.equal(webDockerfile.docker_build, true);
  assert.equal(webDockerfile.web, true);
  assert.equal(webDockerfile.api, false);

  const keycloak = classifyChangedFiles(['infra/keycloak/realm-cyber-range.json']);
  assert.equal(keycloak.scripts_deploy, true);
  assert.equal(keycloak.docker_build, true);
  assert.equal(keycloak.api, false);

  const dockerignore = classifyChangedFiles(['.dockerignore']);
  assert.equal(dockerignore.scripts_deploy, true);
  assert.equal(dockerignore.docker_build, true);
  assert.equal(dockerignore.api, false);
  assert.equal(dockerignore.web, false);
});

test('classifyChangedFiles triggers provider rebuild flags only for provider recipe changes', () => {
  const ali = classifyChangedFiles(['scripts/provider/alicloud-fast-wait/create-delay.patch']);
  assert.equal(ali.opentofu, true);
  assert.equal(ali.provider_alicloud_rebuild, true);
  assert.equal(ali.provider_tencent_rebuild, false);

  const tencent = classifyChangedFiles(['scripts/provider/tencentcloud-idempotency/client-token.patch']);
  assert.equal(tencent.opentofu, true);
  assert.equal(tencent.provider_tencent_rebuild, true);
  assert.equal(tencent.provider_alicloud_rebuild, false);

  const tfModule = classifyChangedFiles(['infra/opentofu/modules/alicloud-vpc-single-ecs/main.tf']);
  assert.equal(tfModule.opentofu, true);
  assert.equal(tfModule.api, true);
  assert.equal(tfModule.scripts_deploy, true);
  assert.equal(tfModule.provider_alicloud_rebuild, false);
  assert.equal(tfModule.provider_tencent_rebuild, false);
});

test('classifyChangedFiles maps cross-domain consumer edges, seed script, and non-ASCII template path', () => {
  const keycloakTheme = classifyChangedFiles(['infra/keycloak/themes/cyber-range/login/login.ftl']);
  assert.equal(keycloakTheme.mcp, true);
  assert.equal(keycloakTheme.scripts_deploy, true);
  assert.equal(keycloakTheme.docker_build, true);

  const brandMark = classifyChangedFiles(['apps/web/public/brand/platform-mark.svg']);
  assert.equal(brandMark.web, true);
  assert.equal(brandMark.scripts_deploy, true);

  const apiPkg = classifyChangedFiles(['apps/api/package.json']);
  assert.equal(apiPkg.api, true);
  assert.equal(apiPkg.scripts_deploy, true);

  const iacPkg = classifyChangedFiles(['packages/iac-runner/package.json']);
  assert.equal(iacPkg.api, true);
  assert.equal(iacPkg.opentofu, true);
  assert.equal(iacPkg.scripts_deploy, true);

  const singleExecSvc = classifyChangedFiles(['apps/api/src/admin/single-instance-opentofu-execution.service.ts']);
  assert.equal(singleExecSvc.api, true);
  assert.equal(singleExecSvc.opentofu, true);

  const singleExecSpec = classifyChangedFiles(['apps/api/test/single-instance-opentofu-execution.spec.ts']);
  assert.equal(singleExecSpec.api, true);
  assert.equal(singleExecSpec.opentofu, true);

  const seedScript = classifyChangedFiles(['scripts/docker/seed-provider-mirror.sh']);
  assert.equal(seedScript.docker_build, true);
  assert.equal(seedScript.opentofu, true);
  assert.equal(seedScript.scripts_deploy, true);

  for (const apiConsumerFile of [
    'scripts/openstack/tunnel/setup-platform-wg-hub.sh',
    'deploy/current-system/Caddyfile.openstack',
    'deploy/current-system/Caddyfile.openstack.http',
    'deploy/current-system/docker-compose.openstack.yml',
    'docs/openstack-production-deployment.md',
    'docs/product/training-platform-plan/templates/学员批量创建模板.xlsx',
    'scripts/dev/start-postgres.sh',
    'scripts/dev/stop-postgres.sh',
  ]) {
    const res = classifyChangedFiles([apiConsumerFile]);
    assert.equal(res.api, true, `${apiConsumerFile} must trigger api`);
  }
});

test('classifyChangedFiles enables run_all for lockfile, workflow, CI scripts, master push, and diff failures', () => {
  for (const globalFile of ['pnpm-lock.yaml', 'package.json', 'pnpm-workspace.yaml', 'tsconfig.base.json', '.github/workflows/ci.yml', 'scripts/ci/setup-native-postgres.sh']) {
    const result = classifyChangedFiles([globalFile]);
    assert.equal(result.run_all, true, `${globalFile} should trigger run_all`);
    assert.equal(result.api, true);
    assert.equal(result.web, true);
    assert.equal(result.mcp, true);
    assert.equal(result.scripts_deploy, true);
    assert.equal(result.opentofu, true);
    assert.equal(result.docker_build, true);
  }

  assert.equal(classifyChangedFiles(['README.md'], { eventName: 'push' }).run_all, true);
  assert.equal(classifyChangedFiles(['README.md'], { eventName: 'workflow_dispatch', runFullInput: true }).run_all, true);
  assert.equal(classifyChangedFiles(['README.md'], { eventName: 'workflow_dispatch', runFullInput: false }).run_all, false);
  assert.equal(classifyChangedFiles([], { eventName: 'pull_request', diffFailed: true }).run_all, true);
});

test('classify-changes CLI writes valid GITHUB_OUTPUT key=value pairs', () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'ci-classify-'));
  const outputPath = join(tmpDir, 'github-output.txt');
  try {
    execFileSync(
      'node',
      [
        join(repoRoot, 'scripts/ci/classify-changes.mjs'),
        '--event=pull_request',
        '--files=apps/web/app/page.tsx',
        `--github-output=${outputPath}`,
      ],
      { cwd: repoRoot, encoding: 'utf8' },
    );
    const written = readFileSync(outputPath, 'utf8');
    assert.match(written, /^web=true$/m);
    assert.match(written, /^api=false$/m);
    assert.match(written, /^run_all=false$/m);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('select-api-tests partitions all API specs into disjoint, exhaustive unit and postgres buckets', () => {
  const partition = partitionApiTests(repoRoot);
  verifyApiTestPartition(partition);
  assert.ok(partition.all.length >= 300, `Expected >= 300 API specs, found ${partition.all.length}`);
  assert.ok(partition.unit.length >= 250, `Expected >= 250 unit specs, found ${partition.unit.length}`);
  assert.ok(partition.postgres.length >= 50, `Expected >= 50 postgres specs, found ${partition.postgres.length}`);
  assert.ok(partition.unit.includes('test/platform-port-mapping.spec.ts'));
  assert.ok(partition.unit.includes('test/admin-system-config.e2e-spec.ts'));
  assert.ok(partition.unit.includes('test/single-instance-opentofu-execution.spec.ts'));
  assert.ok(partition.postgres.includes('test/teaching-instances-postgres.e2e-spec.ts'));
  assert.ok(partition.postgres.includes('test/worker-claim-readiness.repository.e2e-spec.ts'));
  assert.ok(partition.postgres.includes('test/range-dns-state.repository.spec.ts'));
  assert.ok(partition.postgres.includes('test/range-preview-token.repository.spec.ts'));
});

test('classify-changes CLI uses core.quotepath=false for non-ASCII git paths', () => {
  const scriptSource = readFileSync(join(repoRoot, 'scripts/ci/classify-changes.mjs'), 'utf8');
  assert.match(scriptSource, /'-c',\s*'core\.quotepath=false',\s*'diff'/);
});

test('install-tofu.sh anchors version match, exports TOFU_BIN/GITHUB_PATH, and enforces pinned SHA-256', () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'ci-install-tofu-'));
  const binDir = join(tmpDir, 'bin');
  const ghPath = join(tmpDir, 'github_path');
  const ghEnv = join(tmpDir, 'github_env');
  const symlinkPath = join(tmpDir, 'usr-local-bin', 'tofu');
  const fakeTofu = join(binDir, 'tofu');
  try {
    execFileSync('mkdir', ['-p', binDir]);
    writeFileSync(fakeTofu, '#!/bin/sh\necho "OpenTofu v1.13.1"\n');
    chmodSync(fakeTofu, 0o755);
    writeFileSync(ghPath, '');
    writeFileSync(ghEnv, '');

    execFileSync('bash', [join(repoRoot, 'scripts/ci/install-tofu.sh')], {
      cwd: repoRoot,
      env: {
        ...process.env,
        TOFU_VERSION: '1.13.1',
        TOFU_INSTALL_DIR: binDir,
        TOFU_SYMLINK_PATH: symlinkPath,
        GITHUB_PATH: ghPath,
        GITHUB_ENV: ghEnv,
      },
      stdio: 'pipe',
    });
    assert.equal(readFileSync(ghPath, 'utf8').trim(), binDir);
    assert.equal(readFileSync(ghEnv, 'utf8').trim(), `TOFU_BIN=${fakeTofu}`);
    assert.equal(readlinkSync(symlinkPath), fakeTofu);

    // Anchored version check must NOT treat OpenTofu v1.13.10 as v1.13.1, and SHA-256 mismatch must fail hard.
    writeFileSync(fakeTofu, '#!/bin/sh\necho "OpenTofu v1.13.10"\n');
    const fakeTools = join(tmpDir, 'tools');
    execFileSync('mkdir', ['-p', fakeTools]);
    const fakeCurl = join(fakeTools, 'curl');
    writeFileSync(fakeCurl, '#!/bin/sh\nwhile [ "$#" -gt 0 ]; do if [ "$1" = "-o" ]; then printf "tampered" > "$2"; exit 0; fi; shift; done\nexit 1\n');
    chmodSync(fakeCurl, 0o755);
    assert.throws(
      () =>
        execFileSync('bash', [join(repoRoot, 'scripts/ci/install-tofu.sh')], {
          cwd: repoRoot,
          env: {
            ...process.env,
            PATH: `${fakeTools}:${process.env.PATH}`,
            TOFU_VERSION: '1.13.1',
            TOFU_INSTALL_DIR: binDir,
            TOFU_SYMLINK_PATH: symlinkPath,
          },
          stdio: 'pipe',
        }),
      /SHA-256 mismatch/,
    );
    assert.throws(
      () =>
        execFileSync('bash', [join(repoRoot, 'scripts/ci/install-tofu.sh')], {
          cwd: repoRoot,
          env: {
            ...process.env,
            TOFU_VERSION: '1.13.1-custom-missing-pin',
            TOFU_INSTALL_DIR: binDir,
            TOFU_SYMLINK_PATH: symlinkPath,
            TOFU_SHA256: '',
          },
          stdio: 'pipe',
        }),
      /No pinned SHA-256/,
    );
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('.github/workflows/ci.yml preserves trigger hygiene, concurrency, and verify aggregator contract', () => {
  const workflowText = readFileSync(join(repoRoot, '.github/workflows/ci.yml'), 'utf8');
  assert.match(workflowText, /^name:\s*Container verification$/m);
  assert.match(workflowText, /push:\n\s+branches:\n\s+- master/);
  assert.match(workflowText, /pull_request:\n\s+branches:\n\s+- master/);
  assert.match(workflowText, /workflow_dispatch:/);
  assert.match(workflowText, /cancel-in-progress:\s*\$\{\{\s*github\.ref != 'refs\/heads\/master'\s*\}\}/);
  assert.match(workflowText, /api-postgres:[\s\S]*?pnpm --filter @aliyun-cyber-range\/api build/);
  assert.match(workflowText, /\n  verify:\n/);
  assert.match(workflowText, /if:\s*always\(\)/);
  assert.match(workflowText, /Triggered job '.*' ended with result/);
  for (const job of ['changes', 'invariants', 'scripts-and-keycloak', 'web', 'mcp', 'api-unit', 'api-postgres', 'opentofu', 'container-build']) {
    assert.match(workflowText, new RegExp(`^\\s+- ${job}$`, 'm'), `verify job must depend on ${job}`);
  }
});
