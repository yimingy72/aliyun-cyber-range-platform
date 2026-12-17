import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repoRoot = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const downloadScriptPath = path.join(repoRoot, 'scripts/dev/download-openstack-provider.sh');
const seedScriptPath = path.join(repoRoot, 'deploy/current-system/scripts/docker/seed-provider-mirror.sh');

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

function makeWritableRecursive(dir) {
  if (!fs.existsSync(dir)) return;
  fs.chmodSync(dir, 0o755);
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) makeWritableRecursive(full);
    else fs.chmodSync(full, 0o644);
  }
}

test('download-openstack-provider.sh verifies SHA-256, writes registry layout, and reuses valid cache', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'openstack-provider-dl-'));
  const mirrorRoot = path.join(tempRoot, 'mirror');
  const sourceArchive = path.join(tempRoot, 'provider.zip');
  const payload = Buffer.from('synthetic-openstack-provider-archive');
  const expectedSha = sha256(payload);

  try {
    fs.writeFileSync(sourceArchive, payload);
    const env = {
      ...process.env,
      OPENSTACK_PROVIDER_MIRROR_HOST_PATH: mirrorRoot,
      OPENSTACK_PROVIDER_VERSION: '3.5.1',
      OPENSTACK_PROVIDER_SHA256: expectedSha,
      OPENSTACK_PROVIDER_DOWNLOAD_URL: pathToFileURL(sourceArchive).href,
    };

    execFileSync('/bin/sh', [downloadScriptPath], { cwd: repoRoot, env, stdio: 'pipe' });
    const targetPath = path.join(
      mirrorRoot,
      'registry.opentofu.org/terraform-provider-openstack/openstack/terraform-provider-openstack_3.5.1_linux_amd64.zip',
    );
    assert.deepEqual(fs.readFileSync(targetPath), payload);

    // Cache reuse when source is gone
    fs.rmSync(sourceArchive);
    execFileSync('/bin/sh', [downloadScriptPath], { cwd: repoRoot, env, stdio: 'pipe' });

    // Refuses corrupted cache
    fs.writeFileSync(targetPath, Buffer.from('corrupted'));
    assert.throws(() => execFileSync('/bin/sh', [downloadScriptPath], { cwd: repoRoot, env, stdio: 'pipe' }));
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('seed-provider-mirror.sh skips missing OpenStack archive gracefully and unpacks it when present', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'openstack-provider-seed-'));
  const aliMirror = path.join(tempRoot, 'ali-mirror');
  const osMirror = path.join(tempRoot, 'os-mirror');
  const workspacesRoot = path.join(tempRoot, 'workspaces');

  try {
    const aliZipDir = path.join(aliMirror, 'registry.opentofu.org/aliyun/alicloud');
    fs.mkdirSync(aliZipDir, { recursive: true });
    const aliBin = path.join(tempRoot, 'terraform-provider-alicloud_v1.282.0-range.1');
    fs.writeFileSync(aliBin, '#!/bin/sh\necho ali\n', { mode: 0o755 });
    const aliZip = path.join(aliZipDir, 'terraform-provider-alicloud_1.282.0-range.1_linux_amd64.zip');
    execFileSync('zip', ['-j', '-q', aliZip, aliBin]);
    const aliSha = sha256(fs.readFileSync(aliZip));

    // 1. Missing OpenStack archive does not block container boot
    const outWithoutOs = execFileSync(
      '/bin/sh',
      [seedScriptPath, 'node', '-e', 'console.log(JSON.stringify({ ali: process.env.OPENTOFU_PROVIDER_UNPACKED_MIRROR_ROOT, os: process.env.OPENSTACK_PROVIDER_UNPACKED_MIRROR_ROOT || "" }))'],
      {
        cwd: repoRoot,
        env: {
          ...process.env,
          OPENTOFU_PROVIDER_MIRROR_ROOT: aliMirror,
          OPENTOFU_WORKSPACES_ROOT: workspacesRoot,
          ALICLOUD_PROVIDER_VERSION: '1.282.0-range.1',
          ALICLOUD_PROVIDER_SHA256: aliSha,
          OPENSTACK_PROVIDER_ZIP_PATH: path.join(osMirror, 'missing.zip'),
        },
        encoding: 'utf8',
      },
    ).trim();
    const parsedWithout = JSON.parse(outWithoutOs);
    assert.ok(parsedWithout.ali.endsWith(aliSha));
    assert.equal(parsedWithout.os, '');

    // 2. Present OpenStack archive is verified and unpacked into read-only mirror
    const osZipDir = path.join(osMirror, 'registry.opentofu.org/terraform-provider-openstack/openstack');
    fs.mkdirSync(osZipDir, { recursive: true });
    const osBin = path.join(tempRoot, 'terraform-provider-openstack_v3.5.1');
    fs.writeFileSync(osBin, '#!/bin/sh\necho os\n', { mode: 0o755 });
    const osZip = path.join(osZipDir, 'terraform-provider-openstack_3.5.1_linux_amd64.zip');
    execFileSync('zip', ['-j', '-q', osZip, osBin]);
    const osSha = sha256(fs.readFileSync(osZip));

    const outWithOs = execFileSync(
      '/bin/sh',
      [seedScriptPath, 'node', '-e', 'console.log(JSON.stringify({ os: process.env.OPENSTACK_PROVIDER_UNPACKED_MIRROR_ROOT || "" }))'],
      {
        cwd: repoRoot,
        env: {
          ...process.env,
          OPENTOFU_PROVIDER_MIRROR_ROOT: aliMirror,
          OPENTOFU_WORKSPACES_ROOT: workspacesRoot,
          ALICLOUD_PROVIDER_VERSION: '1.282.0-range.1',
          ALICLOUD_PROVIDER_SHA256: aliSha,
          OPENSTACK_PROVIDER_VERSION: '3.5.1',
          OPENSTACK_PROVIDER_SHA256: osSha,
          OPENSTACK_PROVIDER_ZIP_PATH: osZip,
        },
        encoding: 'utf8',
      },
    ).trim();
    const parsedWith = JSON.parse(outWithOs);
    assert.ok(parsedWith.os.endsWith(osSha));
    const ready = JSON.parse(fs.readFileSync(path.join(parsedWith.os, '.provider-ready.json'), 'utf8'));
    assert.equal(ready.version, '3.5.1');
    assert.equal(ready.sha256, osSha);
    assert.equal(ready.executable, 'terraform-provider-openstack_v3.5.1');
  } finally {
    makeWritableRecursive(tempRoot);
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('P0-2: seed-provider-mirror.sh boots pure OpenStack host without Alibaba or Tencent ZIPs and respects *_PROVIDER_REQUIRED', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'openstack-only-seed-'));
  const emptyAliMirror = path.join(tempRoot, 'empty-ali-mirror');
  const osMirror = path.join(tempRoot, 'os-mirror');
  const workspacesRoot = path.join(tempRoot, 'workspaces');

  try {
    fs.mkdirSync(emptyAliMirror, { recursive: true });
    const osZipDir = path.join(osMirror, 'registry.opentofu.org/terraform-provider-openstack/openstack');
    fs.mkdirSync(osZipDir, { recursive: true });
    const osBin = path.join(tempRoot, 'terraform-provider-openstack_v3.5.1');
    fs.writeFileSync(osBin, '#!/bin/sh\necho os-only\n', { mode: 0o755 });
    const osZip = path.join(osZipDir, 'terraform-provider-openstack_3.5.1_linux_amd64.zip');
    execFileSync('zip', ['-j', '-q', osZip, osBin]);
    const osSha = sha256(fs.readFileSync(osZip));

    // Pure OpenStack host: Alibaba & Tencent archives do not exist, only OpenStack exists -> succeeds!
    const out = execFileSync(
      '/bin/sh',
      [
        seedScriptPath,
        'node',
        '-e',
        'console.log(JSON.stringify({ ali: process.env.OPENTOFU_PROVIDER_UNPACKED_MIRROR_ROOT || "", tc: process.env.TENCENTCLOUD_PROVIDER_UNPACKED_MIRROR_ROOT || "", os: process.env.OPENSTACK_PROVIDER_UNPACKED_MIRROR_ROOT || "" }))',
      ],
      {
        cwd: repoRoot,
        env: {
          ...process.env,
          OPENTOFU_PROVIDER_MIRROR_ROOT: emptyAliMirror,
          OPENTOFU_WORKSPACES_ROOT: workspacesRoot,
          TENCENTCLOUD_PROVIDER_ZIP_PATH: path.join(tempRoot, 'missing-tencent.zip'),
          OPENSTACK_PROVIDER_VERSION: '3.5.1',
          OPENSTACK_PROVIDER_SHA256: osSha,
          OPENSTACK_PROVIDER_ZIP_PATH: osZip,
        },
        encoding: 'utf8',
      },
    ).trim();
    const parsed = JSON.parse(out);
    assert.equal(parsed.ali, '');
    assert.equal(parsed.tc, '');
    assert.ok(parsed.os.endsWith(osSha));

    // Explicit ALICLOUD_PROVIDER_REQUIRED=1 fails fast when Alibaba archive is missing
    assert.throws(() =>
      execFileSync('/bin/sh', [seedScriptPath, 'true'], {
        cwd: repoRoot,
        env: {
          ...process.env,
          OPENTOFU_PROVIDER_MIRROR_ROOT: emptyAliMirror,
          OPENTOFU_WORKSPACES_ROOT: workspacesRoot,
          ALICLOUD_PROVIDER_REQUIRED: '1',
          OPENSTACK_PROVIDER_VERSION: '3.5.1',
          OPENSTACK_PROVIDER_SHA256: osSha,
          OPENSTACK_PROVIDER_ZIP_PATH: osZip,
        },
        stdio: 'pipe',
      }),
    );

    // Zero providers present at all fails fast with clear error
    assert.throws(() =>
      execFileSync('/bin/sh', [seedScriptPath, 'true'], {
        cwd: repoRoot,
        env: {
          ...process.env,
          OPENTOFU_PROVIDER_MIRROR_ROOT: emptyAliMirror,
          OPENTOFU_WORKSPACES_ROOT: workspacesRoot,
          TENCENTCLOUD_PROVIDER_ZIP_PATH: path.join(tempRoot, 'missing-tc.zip'),
          OPENSTACK_PROVIDER_ZIP_PATH: path.join(tempRoot, 'missing-os.zip'),
        },
        stdio: 'pipe',
      }),
    );
  } finally {
    makeWritableRecursive(tempRoot);
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});
