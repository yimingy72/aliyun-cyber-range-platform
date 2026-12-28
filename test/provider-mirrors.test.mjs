import assert from 'node:assert/strict';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs, { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os, { tmpdir } from 'node:os';
import path, { dirname, join } from 'node:path';
import test, { describe } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

describe('openstack-provider-download', () => {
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
});

describe('tencentcloud-provider-download', () => {
const repo = dirname(dirname(fileURLToPath(import.meta.url)));

const script = join(repo, 'scripts/dev/download-tencentcloud-provider.sh');

const sha256 = (value) => createHash('sha256').update(value).digest('hex');

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'tencentcloud-provider-'));
  const archive = join(root, 'provider.zip');
  const bytes = Buffer.from('local non-executable download fixture');
  writeFileSync(archive, bytes);
  const env = {
    ...process.env,
    TENCENTCLOUD_PROVIDER_VERSION: '1.83.34',
    TENCENTCLOUD_PROVIDER_SHA256: sha256(bytes),
    TENCENTCLOUD_PROVIDER_DOWNLOAD_URL: pathToFileURL(archive).href,
    TENCENTCLOUD_PROVIDER_MIRROR_HOST_PATH: join(root, 'mirror'),
  };
  const cached = join(env.TENCENTCLOUD_PROVIDER_MIRROR_HOST_PATH, 'registry.opentofu.org/tencentcloudstack/tencentcloud/terraform-provider-tencentcloud_1.83.34_linux_amd64.zip');
  return { root, archive, bytes, env, cached };
}

test('publishes only a verified download and reuses a verified cache', () => {
  const f = fixture();
  try {
    assert.equal(spawnSync('sh', [script], { env: f.env }).status, 0);
    assert.deepEqual(readFileSync(f.cached), f.bytes);
    f.env.TENCENTCLOUD_PROVIDER_DOWNLOAD_URL = 'file:///missing-fixture';
    assert.equal(spawnSync('sh', [script], { env: f.env }).status, 0);
    assert.equal(readdirSync(dirname(f.cached)).length, 1);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test('refuses a changed download and never publishes it', () => {
  const f = fixture();
  try {
    writeFileSync(f.archive, 'changed upstream fixture');
    const result = spawnSync('sh', [script], { env: f.env, encoding: 'utf8' });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /checksum mismatch/);
    assert.equal(existsSync(f.cached), false);
    assert.equal(readdirSync(dirname(f.cached)).length, 0);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test('rejects a tampered cache before download and preserves it for inspection', () => {
  const f = fixture();
  try {
    mkdirSync(dirname(f.cached), { recursive: true });
    writeFileSync(f.cached, 'invalid cache');
    const result = spawnSync('sh', [script], { env: f.env, encoding: 'utf8' });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /cache checksum mismatch/);
    assert.equal(readFileSync(f.cached, 'utf8'), 'invalid cache');
    assert.equal(readdirSync(dirname(f.cached)).length, 1);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test('rejects version path traversal and unpinned checksums before writing the mirror', () => {
  const f = fixture();
  try {
    for (const overrides of [{ TENCENTCLOUD_PROVIDER_VERSION: '../../escape' }, { TENCENTCLOUD_PROVIDER_SHA256: 'not-pinned' }]) {
      const result = spawnSync('sh', [script], { env: { ...f.env, ...overrides } });
      assert.notEqual(result.status, 0);
      assert.equal(existsSync(f.env.TENCENTCLOUD_PROVIDER_MIRROR_HOST_PATH), false);
    }
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test('falls back from the official mirror only for download failure, with the pinned hash intact', () => {
  const f = fixture();
  try {
    const bin = join(f.root, 'bin');
    mkdirSync(bin);
    const log = join(f.root, 'curl-log.jsonl');
    const fakeCurl = join(bin, 'curl');
    writeFileSync(fakeCurl, `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const url = args[args.indexOf('-o') - 1];
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(url) + '\\n');
if (url.startsWith('https://mirrors.tencent.com/')) process.exit(22);
fs.copyFileSync(${JSON.stringify(f.archive)}, args[args.indexOf('-o') + 1]);
`);
    chmodSync(fakeCurl, 0o755);
    delete f.env.TENCENTCLOUD_PROVIDER_DOWNLOAD_URL;
    f.env.PATH = `${bin}:${f.env.PATH}`;
    assert.equal(spawnSync('sh', [script], { env: f.env }).status, 0);
    const urls = readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(urls.length, 2);
    assert.match(urls[0], /^https:\/\/mirrors\.tencent\.com\/terraform\//);
    assert.match(urls[1], /^https:\/\/github\.com\/tencentcloudstack\/terraform-provider-tencentcloud\/releases\/download\/v1\.83\.34\//);
    assert.deepEqual(readFileSync(f.cached), f.bytes);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});
});

describe('provider-mirror-seed', () => {
const repoRoot = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

const downloadScriptPath = path.join(repoRoot, 'scripts/dev/download-alicloud-provider.sh');

const providerRelativePath = path.join(
  'registry.opentofu.org',
  'aliyun',
  'alicloud',
  'terraform-provider-alicloud_1.282.0_linux_amd64.zip',
);

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

test('host provider download script verifies a downloaded archive and reuses the cache', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'provider-mirror-download-'));
  const mirrorRoot = path.join(tempRoot, 'mirror');
  const sourceArchivePath = path.join(tempRoot, 'provider.zip');
  const archive = Buffer.from('provider-archive-fixture');

  try {
    fs.writeFileSync(sourceArchivePath, archive);

    const env = {
      ...process.env,
      OPENTOFU_PROVIDER_MIRROR_HOST_PATH: mirrorRoot,
      ALICLOUD_PROVIDER_VERSION: '1.282.0',
      ALICLOUD_PROVIDER_SHA256: sha256(archive),
      ALICLOUD_PROVIDER_DOWNLOAD_URL: pathToFileURL(sourceArchivePath).href,
    };

    execFileSync('/bin/sh', [downloadScriptPath], { cwd: repoRoot, env, stdio: 'pipe' });

    const providerArchivePath = path.join(mirrorRoot, providerRelativePath);
    assert.deepEqual(fs.readFileSync(providerArchivePath), archive);

    fs.rmSync(sourceArchivePath);
    execFileSync('/bin/sh', [downloadScriptPath], { cwd: repoRoot, env, stdio: 'pipe' });
    assert.deepEqual(fs.readFileSync(providerArchivePath), archive);
  } finally {
    removeTempTree(tempRoot);
  }
});

for (const scriptRelativePath of [
  'scripts/docker/seed-provider-mirror.sh',
  'deploy/current-system/scripts/docker/seed-provider-mirror.sh',
]) {
  test(`${scriptRelativePath} rejects a missing host provider cache`, () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'provider-mirror-seed-'));

    try {
      const mirrorRoot = path.join(tempRoot, 'mirror');
      const workspacesRoot = path.join(tempRoot, 'workspaces');
      let error;
      try {
        execFileSync('/bin/sh', [path.join(repoRoot, scriptRelativePath), 'true'], {
          cwd: repoRoot,
          env: {
            ...process.env,
            OPENTOFU_PROVIDER_MIRROR_ROOT: mirrorRoot,
            OPENTOFU_WORKSPACES_ROOT: workspacesRoot,
          },
          stdio: 'pipe',
        });
      } catch (caught) {
        error = caught;
      }

      assert.ok(error);
      assert.match(error.stderr.toString(), /Missing Alibaba Cloud provider cache/);
      assert.equal(fs.existsSync(path.join(mirrorRoot, 'registry.opentofu.org')), false);
      assert.equal(fs.existsSync(workspacesRoot), true);
    } finally {
      removeTempTree(tempRoot);
    }
  });

  test(`${scriptRelativePath} accepts a checksum-verified host provider cache`, () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'provider-mirror-seed-'));
    const mirrorRoot = path.join(tempRoot, 'mirror');
    const archive = providerArchiveFixture(tempRoot);

    try {
      const providerArchivePath = path.join(mirrorRoot, providerRelativePath);
      fs.mkdirSync(path.dirname(providerArchivePath), { recursive: true });
      fs.writeFileSync(providerArchivePath, archive);

      execFileSync('/bin/sh', [path.join(repoRoot, scriptRelativePath), 'true'], {
        cwd: repoRoot,
        env: {
          ...process.env,
          OPENTOFU_PROVIDER_MIRROR_ROOT: mirrorRoot,
          OPENTOFU_WORKSPACES_ROOT: path.join(tempRoot, 'workspaces'),
          ALICLOUD_PROVIDER_VERSION: '1.282.0',
          ALICLOUD_PROVIDER_SHA256: sha256(archive),
        },
        stdio: 'pipe',
      });

      assert.deepEqual(fs.readFileSync(providerArchivePath), archive);
      const readyRoot = path.join(tempRoot, 'workspaces/provider-mirror-unpacked', sha256(archive));
      const ready = JSON.parse(fs.readFileSync(path.join(readyRoot, '.provider-ready.json'), 'utf8'));
      assert.equal(ready.sha256, sha256(archive));
      const executable = path.join(readyRoot, 'registry.opentofu.org/aliyun/alicloud/1.282.0/linux_amd64', ready.executable);
      assert.equal(fs.statSync(executable).mode & 0o222, 0);
      assert.ok(fs.statSync(executable).mode & 0o111);
    } finally {
      removeTempTree(tempRoot);
    }
  });
}

function removeTempTree(dir) {
  const stack = [dir];
  while (stack.length) {
    const current = stack.pop();
    if (!fs.existsSync(current)) continue;
    try { fs.chmodSync(current, 0o755); } catch {}
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else { try { fs.chmodSync(full, 0o644); } catch {} }
    }
  }
  fs.rmSync(dir, { recursive: true, force: true });
}

test('container build and compose configuration use the host provider cache', () => {
  for (const dockerfilePath of ['apps/api/Dockerfile', 'deploy/current-system/apps/api/Dockerfile']) {
    const dockerfile = fs.readFileSync(path.join(repoRoot, dockerfilePath), 'utf8');
    assert.doesNotMatch(dockerfile, /github\.com\/aliyun\/terraform-provider-alicloud\/releases/);
    assert.doesNotMatch(dockerfile, /\/opt\/provider-seed/);
  }

  for (const [composePath, mirrorPath] of [
    ['docker-compose.yml', './.local/provider-fast-wait/mirror'],
    ['deploy/current-system/docker-compose.yml', '../../.local/provider-fast-wait/mirror'],
    ['deploy/current-system/docker-compose.images.yml', '../../.local/provider-fast-wait/mirror'],
  ]) {
    const compose = fs.readFileSync(path.join(repoRoot, composePath), 'utf8');
    assert.match(compose, new RegExp(`\\$\\{OPENTOFU_PROVIDER_MIRROR_HOST_PATH:-${mirrorPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\}:/var/lib/cyber-range/provider-mirror:ro`));
    assert.doesNotMatch(compose, /\n  provider-mirror:\n/);
  }
});

function providerArchiveFixture(tempRoot) {
  const executable = path.join(tempRoot, 'terraform-provider-alicloud_v1.282.0');
  const archive = path.join(tempRoot, 'fixture.zip');
  fs.writeFileSync(executable, 'offline provider fixture', { mode: 0o755 });
  execFileSync('zip', ['-q', '-j', archive, executable]);
  return fs.readFileSync(archive);
}

test('concurrent Docker seeds reuse one immutable mirror and publish its path to the child process', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'provider-unpacked-seed-'));
  const archive = providerArchiveFixture(tempRoot);
  const mirrorRoot = path.join(tempRoot, 'mirror');
  const archivePath = path.join(mirrorRoot, providerRelativePath);
  fs.mkdirSync(path.dirname(archivePath), { recursive: true });
  fs.writeFileSync(archivePath, archive);
  const env = { ...process.env, OPENTOFU_PROVIDER_MIRROR_ROOT: mirrorRoot,
    OPENTOFU_WORKSPACES_ROOT: path.join(tempRoot, 'workspaces'), ALICLOUD_PROVIDER_VERSION: '1.282.0', ALICLOUD_PROVIDER_SHA256: sha256(archive) };
  try {
    const results = await Promise.all(Array.from({ length: 4 }, (_, index) => promisify(execFile)('/bin/sh', [
      path.join(repoRoot, index % 2 ? 'scripts/docker/seed-provider-mirror.sh' : 'deploy/current-system/scripts/docker/seed-provider-mirror.sh'),
      'node', '-e', 'process.stdout.write(process.env.OPENTOFU_PROVIDER_UNPACKED_MIRROR_ROOT)',
    ], { env })));
    const readyRoot = path.join(tempRoot, 'workspaces/provider-mirror-unpacked', sha256(archive));
    assert.ok(results.every(result => result.stdout === readyRoot));
    assert.deepEqual(fs.readdirSync(path.dirname(readyRoot)), [sha256(archive)]);
    const marker = fs.statSync(path.join(readyRoot, '.provider-ready.json'));
    await promisify(execFile)('/bin/sh', [path.join(repoRoot, 'scripts/docker/seed-provider-mirror.sh'), 'true'], { env });
    assert.equal(fs.statSync(path.join(readyRoot, '.provider-ready.json')).ino, marker.ino);
  } finally {
    removeTempTree(tempRoot);
  }
});
});
