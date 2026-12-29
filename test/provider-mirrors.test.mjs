import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { describe } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const REPO_ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const SEED_SCRIPT = path.join(REPO_ROOT, 'scripts/docker/seed-provider-mirror.sh');
const sha256 = (value) => createHash('sha256').update(value).digest('hex');

function removeTempTree(dir) {
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop();
    if (!fs.existsSync(cur)) continue;
    try { fs.chmodSync(cur, 0o755); } catch {}
    for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else { try { fs.chmodSync(full, 0o644); } catch {} }
    }
  }
  fs.rmSync(dir, { recursive: true, force: true });
}

async function withTempSandbox(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    removeTempTree(dir);
  }
}

function writeProviderZip(tempRoot, mirrorRoot, { source, name, version }) {
  const zipDir = path.join(mirrorRoot, 'registry.opentofu.org', source);
  fs.mkdirSync(zipDir, { recursive: true });
  const binPath = path.join(tempRoot, `terraform-provider-${name}_v${version}`);
  fs.writeFileSync(binPath, `#!/bin/sh\necho ${name}\n`, { mode: 0o755 });
  const zipPath = path.join(zipDir, `terraform-provider-${name}_${version}_linux_amd64.zip`);
  execFileSync('zip', ['-j', '-q', zipPath, binPath]);
  return { zipPath, bytes: fs.readFileSync(zipPath), sha: sha256(fs.readFileSync(zipPath)) };
}

describe('provider-download-scripts', () => {
  for (const spec of [
    {
      name: 'alicloud',
      script: 'scripts/dev/download-alicloud-provider.sh',
      version: '1.282.0',
      relPath: 'registry.opentofu.org/aliyun/alicloud/terraform-provider-alicloud_1.282.0_linux_amd64.zip',
      envKeys: {
        mirror: 'OPENTOFU_PROVIDER_MIRROR_HOST_PATH',
        version: 'ALICLOUD_PROVIDER_VERSION',
        sha: 'ALICLOUD_PROVIDER_SHA256',
        url: 'ALICLOUD_PROVIDER_DOWNLOAD_URL',
      },
    },
    {
      name: 'openstack',
      script: 'scripts/dev/download-openstack-provider.sh',
      version: '3.5.1',
      relPath: 'registry.opentofu.org/terraform-provider-openstack/openstack/terraform-provider-openstack_3.5.1_linux_amd64.zip',
      envKeys: {
        mirror: 'OPENSTACK_PROVIDER_MIRROR_HOST_PATH',
        version: 'OPENSTACK_PROVIDER_VERSION',
        sha: 'OPENSTACK_PROVIDER_SHA256',
        url: 'OPENSTACK_PROVIDER_DOWNLOAD_URL',
      },
    },
  ]) {
    test(`${spec.script} verifies SHA-256, reuses valid cache, and rejects tampered cache or bad version`, async () => {
      await withTempSandbox(`provider-dl-${spec.name}-`, (tmp) => {
        const mirrorRoot = path.join(tmp, 'mirror');
        const sourceArchive = path.join(tmp, 'provider.zip');
        const payload = Buffer.from(`synthetic-${spec.name}-provider-archive`);
        fs.writeFileSync(sourceArchive, payload);

        const env = {
          ...process.env,
          [spec.envKeys.mirror]: mirrorRoot,
          [spec.envKeys.version]: spec.version,
          [spec.envKeys.sha]: sha256(payload),
          [spec.envKeys.url]: pathToFileURL(sourceArchive).href,
        };
        const scriptPath = path.join(REPO_ROOT, spec.script);
        execFileSync('/bin/sh', [scriptPath], { cwd: REPO_ROOT, env, stdio: 'pipe' });

        const cached = path.join(mirrorRoot, spec.relPath);
        assert.deepEqual(fs.readFileSync(cached), payload);

        // Cache reuse after source removed
        fs.rmSync(sourceArchive);
        execFileSync('/bin/sh', [scriptPath], { cwd: REPO_ROOT, env, stdio: 'pipe' });

        // Tampered cache rejected
        fs.writeFileSync(cached, Buffer.from('corrupted'));
        assert.throws(() => execFileSync('/bin/sh', [scriptPath], { cwd: REPO_ROOT, env, stdio: 'pipe' }));

        // Path traversal & unpinned hash rejected before writing
        for (const bad of [{ [spec.envKeys.version]: '../../escape' }, { [spec.envKeys.sha]: 'not-pinned' }]) {
          assert.throws(() => execFileSync('/bin/sh', [scriptPath], {
            cwd: REPO_ROOT,
            env: { ...env, [spec.envKeys.mirror]: path.join(tmp, 'fresh'), ...bad },
            stdio: 'pipe',
          }));
        }
      });
    });
  }
});

describe('seed-provider-mirror', () => {
  test('seeds Alibaba Cloud + OpenStack, supports pure OpenStack, and enforces *_PROVIDER_REQUIRED', async () => {
    await withTempSandbox('provider-seed-', (tmp) => {
      const aliMirror = path.join(tmp, 'ali-mirror');
      const emptyMirror = path.join(tmp, 'empty-mirror');
      const osMirror = path.join(tmp, 'os-mirror');
      const workspacesRoot = path.join(tmp, 'workspaces');
      fs.mkdirSync(emptyMirror, { recursive: true });

      const ali = writeProviderZip(tmp, aliMirror, { source: 'aliyun/alicloud', name: 'alicloud', version: '1.282.0-range.1' });
      const osProv = writeProviderZip(tmp, osMirror, { source: 'terraform-provider-openstack/openstack', name: 'openstack', version: '3.5.1' });

      const runSeed = (env) => JSON.parse(execFileSync(
        '/bin/sh',
        [SEED_SCRIPT, 'node', '-e', 'console.log(JSON.stringify({ ali: process.env.OPENTOFU_PROVIDER_UNPACKED_MIRROR_ROOT || "", os: process.env.OPENSTACK_PROVIDER_UNPACKED_MIRROR_ROOT || "" }))'],
        { cwd: REPO_ROOT, env: { ...process.env, OPENTOFU_WORKSPACES_ROOT: workspacesRoot, ...env }, encoding: 'utf8' },
      ).trim());

      // 1. Alibaba present + missing OpenStack succeeds
      const aliOnly = runSeed({
        OPENTOFU_PROVIDER_MIRROR_ROOT: aliMirror,
        ALICLOUD_PROVIDER_VERSION: '1.282.0-range.1',
        ALICLOUD_PROVIDER_SHA256: ali.sha,
        OPENSTACK_PROVIDER_ZIP_PATH: path.join(osMirror, 'missing.zip'),
      });
      assert.ok(aliOnly.ali.endsWith(ali.sha));
      assert.equal(aliOnly.os, '');

      // 2. Both Alibaba & OpenStack unpacked read-only
      const both = runSeed({
        OPENTOFU_PROVIDER_MIRROR_ROOT: aliMirror,
        ALICLOUD_PROVIDER_VERSION: '1.282.0-range.1',
        ALICLOUD_PROVIDER_SHA256: ali.sha,
        OPENSTACK_PROVIDER_VERSION: '3.5.1',
        OPENSTACK_PROVIDER_SHA256: osProv.sha,
        OPENSTACK_PROVIDER_ZIP_PATH: osProv.zipPath,
      });
      assert.ok(both.os.endsWith(osProv.sha));
      const ready = JSON.parse(fs.readFileSync(path.join(both.os, '.provider-ready.json'), 'utf8'));
      assert.equal(ready.version, '3.5.1');
      assert.equal(ready.sha256, osProv.sha);
      const bin = path.join(both.os, 'registry.opentofu.org/terraform-provider-openstack/openstack/3.5.1/linux_amd64', ready.executable);
      assert.equal(fs.statSync(bin).mode & 0o222, 0);
      assert.ok(fs.statSync(bin).mode & 0o111);

      // 3. Pure OpenStack host (empty Alibaba mirror) succeeds
      const osOnly = runSeed({
        OPENTOFU_PROVIDER_MIRROR_ROOT: emptyMirror,
        OPENSTACK_PROVIDER_VERSION: '3.5.1',
        OPENSTACK_PROVIDER_SHA256: osProv.sha,
        OPENSTACK_PROVIDER_ZIP_PATH: osProv.zipPath,
      });
      assert.equal(osOnly.ali, '');
      assert.ok(osOnly.os.endsWith(osProv.sha));

      // 4. ALICLOUD_PROVIDER_REQUIRED=1 fails when Alibaba missing; zero providers fails fast
      for (const failEnv of [
        { OPENTOFU_PROVIDER_MIRROR_ROOT: emptyMirror, ALICLOUD_PROVIDER_REQUIRED: '1', OPENSTACK_PROVIDER_VERSION: '3.5.1', OPENSTACK_PROVIDER_SHA256: osProv.sha, OPENSTACK_PROVIDER_ZIP_PATH: osProv.zipPath },
        { OPENTOFU_PROVIDER_MIRROR_ROOT: emptyMirror, OPENSTACK_PROVIDER_ZIP_PATH: path.join(tmp, 'missing-os.zip') },
      ]) {
        assert.throws(() => execFileSync('/bin/sh', [SEED_SCRIPT, 'true'], {
          cwd: REPO_ROOT,
          env: { ...process.env, OPENTOFU_WORKSPACES_ROOT: workspacesRoot, ...failEnv },
          stdio: 'pipe',
        }));
      }
    });
  });

  test('concurrent Docker seeds reuse one immutable mirror without race failures', async () => {
    await withTempSandbox('provider-concurrent-', async (tmp) => {
      const mirrorRoot = path.join(tmp, 'mirror');
      const workspacesRoot = path.join(tmp, 'workspaces');
      const ali = writeProviderZip(tmp, mirrorRoot, { source: 'aliyun/alicloud', name: 'alicloud', version: '1.282.0' });
      const env = {
        ...process.env,
        OPENTOFU_PROVIDER_MIRROR_ROOT: mirrorRoot,
        OPENTOFU_WORKSPACES_ROOT: workspacesRoot,
        ALICLOUD_PROVIDER_VERSION: '1.282.0',
        ALICLOUD_PROVIDER_SHA256: ali.sha,
      };
      const results = await Promise.all(
        Array.from({ length: 4 }, () => promisify(execFile)('/bin/sh', [
          SEED_SCRIPT, 'node', '-e', 'process.stdout.write(process.env.OPENTOFU_PROVIDER_UNPACKED_MIRROR_ROOT)',
        ], { env })),
      );
      const readyRoot = path.join(workspacesRoot, 'provider-mirror-unpacked', ali.sha);
      assert.ok(results.every((r) => r.stdout === readyRoot));
      assert.deepEqual(fs.readdirSync(path.dirname(readyRoot)), [ali.sha]);
      const markerIno = fs.statSync(path.join(readyRoot, '.provider-ready.json')).ino;
      await promisify(execFile)('/bin/sh', [SEED_SCRIPT, 'true'], { env });
      assert.equal(fs.statSync(path.join(readyRoot, '.provider-ready.json')).ino, markerIno);
    });
  });

  test('Dockerfiles and canonical Compose stack use host provider cache and single seed script', () => {
    for (const df of ['apps/api/Dockerfile', 'deploy/current-system/apps/api/Dockerfile']) {
      const text = fs.readFileSync(path.join(REPO_ROOT, df), 'utf8');
      assert.doesNotMatch(text, /github\.com\/aliyun\/terraform-provider-alicloud\/releases/);
      assert.doesNotMatch(text, /\/opt\/provider-seed/);
      assert.match(text, /COPY scripts\/docker\/seed-provider-mirror\.sh \/usr\/local\/bin\/seed-provider-mirror\.sh/);
    }
    const baseCompose = fs.readFileSync(path.join(REPO_ROOT, 'deploy/current-system/docker-compose.yml'), 'utf8');
    assert.match(baseCompose, /\$\{OPENTOFU_PROVIDER_MIRROR_HOST_PATH:-\.\.\/\.\.\/\.local\/provider-fast-wait\/mirror\}:\/var\/lib\/cyber-range\/provider-mirror:ro/);
    assert.doesNotMatch(baseCompose, /\n  provider-mirror:\n/);
    assert.doesNotMatch(baseCompose, /TENCENTCLOUD_/);
  });
});
