import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import {
  copyProviderArchiveAtomically,
  writeProviderConfigAtomically,
  prepareOpenTofuProviderEnv,
  migrateAliCloudWorkspaceProvider,
  OPENSTACK_PROVIDER_VERSION,
  OPENSTACK_PROVIDER_LINUX_AMD64_SHA256,
  OPENSTACK_PROVIDER_SOURCE,
} from '../src/provisioning/provider-mirror-publication';

const checksum = (data: Buffer) => createHash('sha256').update(data).digest('hex');
describe('provider mirror publication across concurrent jobs', () => {
  let root: string;
  beforeEach(async () => { root = await fs.mkdtemp(path.join(os.tmpdir(), 'provider-publication-')); });
  afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });

  it('migrates only the known Alibaba Cloud constraint while preserving state, inputs, and other providers', async () => {
    const versions = `terraform {\n required_providers {\n  alicloud = { source = "aliyun/alicloud"\n version = "~> 1.253"\n }\n other = { source = "example/other"\n version = "~> 1.253"\n }\n }\n}\n`;
    await fs.writeFile(path.join(root, 'versions.tf'), versions);
    await fs.writeFile(path.join(root, 'terraform.tfstate'), 'unchanged state');
    await fs.writeFile(path.join(root, 'terraform.tfvars.json'), 'unchanged inputs');
    await migrateAliCloudWorkspaceProvider(root);
    expect(await fs.readFile(path.join(root, 'versions.tf'), 'utf8')).toBe(versions.replace('version = "~> 1.253"', 'version = "= 1.282.0-range.1"'));
    const updated = await fs.stat(path.join(root, 'versions.tf'));
    await migrateAliCloudWorkspaceProvider(root);
    expect((await fs.stat(path.join(root, 'versions.tf'))).ino).toBe(updated.ino);
    expect(await fs.readFile(path.join(root, 'terraform.tfstate'), 'utf8')).toBe('unchanged state');
    expect(await fs.readFile(path.join(root, 'terraform.tfvars.json'), 'utf8')).toBe('unchanged inputs');
    await fs.writeFile(path.join(root, 'versions.tf'), versions.replace('~> 1.253', '= 9.0.0'));
    await expect(migrateAliCloudWorkspaceProvider(root)).rejects.toThrow('not supported');
  });

  it('readers see complete old or new archives while multiple jobs publish replacements', async () => {
    const first = Buffer.alloc(8 * 1024 * 1024, 0x61), second = Buffer.alloc(first.length, 0x62);
    const sourceA = path.join(root, 'a.zip'), sourceB = path.join(root, 'b.zip'), destination = path.join(root, 'mirror/provider.zip');
    await fs.writeFile(sourceA, first); await fs.writeFile(sourceB, second);
    await copyProviderArchiveAtomically(sourceA, destination);
    const allowed = new Set([checksum(first), checksum(second)]);
    let running = true, reads = 0;
    const reader = (async () => {
      while (running) { expect(allowed.has(checksum(await fs.readFile(destination)))).toBe(true); reads++; }
    })();
    try {
      await Promise.all([sourceA, sourceB].map(async source => {
        for (let i = 0; i < 12; i++) await copyProviderArchiveAtomically(source, destination);
      }));
    } finally { running = false; await reader; }
    expect(reads).toBeGreaterThan(0);
    expect(await fs.readdir(path.dirname(destination))).toEqual(['provider.zip']);
  });

  it('publishes complete CLI config and keeps an existing archive if a copy fails', async () => {
    const destination = path.join(root, 'provider.zip'), config = path.join(root, 'tofu.tfrc');
    await fs.writeFile(destination, 'previous verified archive');
    await expect(copyProviderArchiveAtomically(path.join(root, 'missing.zip'), destination)).rejects.toThrow();
    expect(await fs.readFile(destination, 'utf8')).toBe('previous verified archive');
    await Promise.all(Array.from({ length: 12 }, () => writeProviderConfigAtomically(config, 'provider_installation {\n}\n')));
    expect(await fs.readFile(config, 'utf8')).toBe('provider_installation {\n}\n');
    expect((await fs.readdir(root)).sort()).toEqual(['provider.zip', 'tofu.tfrc']);
  });

  it('retains the traditional packed ZIP environment and leaves caller credentials out of the helper', async () => {
    const source = path.join(root, 'terraform-provider-alicloud_1.282.0_linux_amd64.zip');
    await fs.writeFile(source, 'legacy mock archive');
    const env = await prepareOpenTofuProviderEnv({ providerZipPath: source, workspacesRootDir: root });
    expect(Object.keys(env)).toEqual(['TF_CLI_CONFIG_FILE']);
    expect(await fs.readFile(path.join(root, 'provider-mirror/registry.opentofu.org/aliyun/alicloud', path.basename(source)), 'utf8')).toBe('legacy mock archive');
    expect(await fs.readFile(env.TF_CLI_CONFIG_FILE!, 'utf8')).toContain(JSON.stringify(path.join(root, 'provider-mirror')));
    expect(await prepareOpenTofuProviderEnv({ workspacesRootDir: root })).toEqual({});
  });

  it('rejects Tencent archives that differ from the audited patched provider before publishing', async () => {
    const source = path.join(root,'terraform-provider-tencentcloud_1.83.34-range.1_linux_amd64.zip');
    await fs.writeFile(source,'tampered archive');
    await expect(prepareOpenTofuProviderEnv({ provider: 'tencent_cloud', providerZipPath: source, workspacesRootDir: root })).rejects.toThrow('checksum mismatch');
    await expect(prepareOpenTofuProviderEnv({ provider: 'tencent_cloud', providerZipPath: '/terraform-provider-tencentcloud_1.83.34_linux_amd64.zip', workspacesRootDir: root })).rejects.toThrow('ClientToken');
  });

  it.each(['1.282.0', '1.282.0-range.1'])('reuses ready read-only mirror %s without copying archives or replacing identical CLI config', async version => {
    const sha256 = checksum(Buffer.from('fixture'));
    const unpackedMirrorRootDir = path.join(root, 'unpacked', sha256);
    const executable = `terraform-provider-alicloud_v${version}`;
    const binary = path.join(unpackedMirrorRootDir, 'registry.opentofu.org/aliyun/alicloud', version, 'linux_amd64', executable);
    await fs.mkdir(path.dirname(binary), { recursive: true });
    await fs.writeFile(binary, 'offline fixture', { mode: 0o555 });
    await fs.writeFile(path.join(unpackedMirrorRootDir, '.provider-ready.json'), JSON.stringify({ sha256, version, platform: 'linux_amd64', executable }));
    const options = { workspacesRootDir: root, unpackedMirrorRootDir,
      providerZipPath: path.join(root, `terraform-provider-alicloud_${version}_linux_amd64.zip`) };
    const first = await prepareOpenTofuProviderEnv(options);
    const before = await fs.stat(first.TF_CLI_CONFIG_FILE!);
    const repeated = await Promise.all(Array.from({ length: 12 }, () => prepareOpenTofuProviderEnv(options)));
    expect(repeated.every(env => env.TF_CLI_CONFIG_FILE === first.TF_CLI_CONFIG_FILE)).toBe(true);
    expect((await fs.stat(first.TF_CLI_CONFIG_FILE!)).ino).toBe(before.ino);
    expect(await fs.readFile(first.TF_CLI_CONFIG_FILE!, 'utf8')).toContain(JSON.stringify(unpackedMirrorRootDir));
    expect((await fs.readdir(path.join(root, 'provider-mirror'))).every(name => name.endsWith('.tfrc'))).toBe(true);
    await expect(prepareOpenTofuProviderEnv({ ...options, providerZipPath: '/different_1.0.0.zip' })).rejects.toThrow('differs');
    await fs.chmod(binary, 0o755);
    await expect(prepareOpenTofuProviderEnv(options)).rejects.toThrow('read-only');
  });

  it('publishes and validates OpenStack packed archive and unpacked read-only mirror', async () => {
    const mockBytes = Buffer.from('synthetic-openstack-provider-zip');
    const mockSha = checksum(mockBytes);
    const archiveName = `terraform-provider-openstack_${OPENSTACK_PROVIDER_VERSION}_linux_amd64.zip`;
    const source = path.join(root, archiveName);
    await fs.writeFile(source, mockBytes);

    // Rejects wrong checksum against default pinned SHA-256
    await expect(
      prepareOpenTofuProviderEnv({ provider: 'openstack', providerZipPath: source, workspacesRootDir: root }),
    ).rejects.toThrow('checksum mismatch');

    // Rejects unpinned archive filename
    await expect(
      prepareOpenTofuProviderEnv({
        provider: 'openstack',
        providerZipPath: path.join(root, 'terraform-provider-openstack_0.0.1_linux_amd64.zip'),
        workspacesRootDir: root,
      }),
    ).rejects.toThrow('pinned provider archive');

    // Publishes when checksum matches expectedSha256
    const packedEnv = await prepareOpenTofuProviderEnv({
      provider: 'openstack',
      providerZipPath: source,
      workspacesRootDir: root,
      expectedSha256: mockSha,
    });
    expect(Object.keys(packedEnv)).toEqual(['TF_CLI_CONFIG_FILE']);
    expect(packedEnv.TF_CLI_CONFIG_FILE).toContain('tofu-openstack.tfrc');
    const tfrc = await fs.readFile(packedEnv.TF_CLI_CONFIG_FILE!, 'utf8');
    expect(tfrc).toContain(`registry.opentofu.org/${OPENSTACK_PROVIDER_SOURCE}`);
    expect(
      await fs.readFile(
        path.join(root, `provider-mirror/registry.opentofu.org/${OPENSTACK_PROVIDER_SOURCE}`, archiveName),
      ),
    ).toEqual(mockBytes);

    // Unpacked read-only mirror verification
    const unpackedMirrorRootDir = path.join(root, 'unpacked', OPENSTACK_PROVIDER_LINUX_AMD64_SHA256);
    const executable = `terraform-provider-openstack_v${OPENSTACK_PROVIDER_VERSION}`;
    const binary = path.join(
      unpackedMirrorRootDir,
      `registry.opentofu.org/${OPENSTACK_PROVIDER_SOURCE}`,
      OPENSTACK_PROVIDER_VERSION,
      'linux_amd64',
      executable,
    );
    await fs.mkdir(path.dirname(binary), { recursive: true });
    await fs.writeFile(binary, 'openstack-binary', { mode: 0o555 });
    await fs.writeFile(
      path.join(unpackedMirrorRootDir, '.provider-ready.json'),
      JSON.stringify({
        sha256: OPENSTACK_PROVIDER_LINUX_AMD64_SHA256,
        version: OPENSTACK_PROVIDER_VERSION,
        platform: 'linux_amd64',
        executable,
      }),
    );

    const unpackedEnv = await prepareOpenTofuProviderEnv({
      provider: 'openstack',
      workspacesRootDir: root,
      unpackedMirrorRootDir,
      providerZipPath: source,
    });
    expect(unpackedEnv.TF_CLI_CONFIG_FILE).toContain(`tofu-openstack-unpacked-${OPENSTACK_PROVIDER_LINUX_AMD64_SHA256}.tfrc`);
    expect(await fs.readFile(unpackedEnv.TF_CLI_CONFIG_FILE!, 'utf8')).toContain(
      `registry.opentofu.org/${OPENSTACK_PROVIDER_SOURCE}`,
    );

    // P2: Empty env overrides fall back to pinned defaults instead of treating '' as valid
    const prevSha = process.env.OPENSTACK_PROVIDER_SHA256;
    const prevVer = process.env.OPENSTACK_PROVIDER_VERSION;
    try {
      process.env.OPENSTACK_PROVIDER_SHA256 = '';
      process.env.OPENSTACK_PROVIDER_VERSION = '';
      const fallbackEnv = await prepareOpenTofuProviderEnv({
        provider: 'openstack',
        workspacesRootDir: root,
        unpackedMirrorRootDir,
        providerZipPath: source,
      });
      expect(fallbackEnv.TF_CLI_CONFIG_FILE).toContain(`tofu-openstack-unpacked-${OPENSTACK_PROVIDER_LINUX_AMD64_SHA256}.tfrc`);
    } finally {
      if (prevSha === undefined) delete process.env.OPENSTACK_PROVIDER_SHA256;
      else process.env.OPENSTACK_PROVIDER_SHA256 = prevSha;
      if (prevVer === undefined) delete process.env.OPENSTACK_PROVIDER_VERSION;
      else process.env.OPENSTACK_PROVIDER_VERSION = prevVer;
    }
  });
});
