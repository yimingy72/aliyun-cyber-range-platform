import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  createOpenTofuWorkspaceLayout,
  ensureOpenTofuWorkspace,
  writeOpenTofuAutoVariablesFile,
} from '../src/workspace-layout';

const REPO_ROOT = path.resolve(__dirname, '../../..');
const MODULE_DIR = path.join(REPO_ROOT, 'infra/opentofu/modules/openstack-container-host-pool');
const GOLDEN_IMAGE_SCRIPT = path.join(REPO_ROOT, 'scripts/openstack/build-container-host-image.sh');

async function readModuleFile(relativePath: string) {
  return fs.readFile(path.join(MODULE_DIR, relativePath), 'utf8');
}

describe('openstack-container-host-pool OpenTofu foundation module contract', () => {
  it('declares OpenTofu >= 1.13.1 and terraform-provider-openstack/openstack ~> 3.0', async () => {
    const providers = await readModuleFile('providers.tf');

    expect(providers).toMatch(/required_version\s*=\s*">= 1\.13\.1"/);
    expect(providers).toMatch(/source\s*=\s*"terraform-provider-openstack\/openstack"/);
    expect(providers).toMatch(/version\s*=\s*"~> 3\.0"/);
  });

  it('enforces Redline #7: provisions shared foundation only (network, SG, keypair, Nova server group) with zero state-managed pool VMs', async () => {
    const mainTf = await readModuleFile('main.tf');

    expect(mainTf).toContain('resource "openstack_networking_network_v2" "management"');
    expect(mainTf).toContain('resource "openstack_networking_subnet_v2" "management"');
    expect(mainTf).toContain('resource "openstack_networking_secgroup_v2" "management"');
    expect(mainTf).toContain('resource "openstack_networking_secgroup_rule_v2" "docker_mtls_ingress"');
    expect(mainTf).toContain('resource "openstack_networking_secgroup_rule_v2" "single_container_proxy_ingress"');
    expect(mainTf).toContain('resource "openstack_compute_keypair_v2" "pool"');
    expect(mainTf).toContain('resource "openstack_compute_servergroup_v2" "pool"');

    // Ephemeral pool VMs must NOT be managed by OpenTofu state (managed by runtime via Nova API).
    expect(mainTf).not.toContain('resource "openstack_compute_instance_v2"');
  });

  it('enforces Redline #4 in variables.tf: forbids private keys in CA input, forbids port 2375, forbids 0.0.0.0/0, requires HTTPS bootstrap', async () => {
    const variables = await readModuleFile('variables.tf');

    expect(variables).toContain('var.docker_tls_port != 2375');
    expect(variables).toContain('cidr != "0.0.0.0/0"');
    expect(variables).toContain('!strcontains(var.docker_tls_ca_cert_pem, "PRIVATE KEY")');
    expect(variables).toContain('startswith(var.bootstrap_endpoint_url, "https://")');
    expect(variables).not.toContain('docker_tls_server_key_pem');
    expect(variables).toContain('contains(["soft-anti-affinity", "anti-affinity"], var.server_group_policy)');
  });

  it('hardens cloud-init for single-use token bootstrap, metadata/mgmt firewall isolation, userns-remap, XFS pquota, and offline boot (Redlines #4, #5, #9, #10, #13)', async () => {
    const cloudInit = await readModuleFile('templates/container-host-cloud-init.yaml.tftpl');

    expect(cloudInit).toContain('#cloud-config');
    expect(cloudInit).toContain('169.254.169.254/32');
    expect(cloudInit).toContain('cyber-range-isolation.nft');
    expect(cloudInit).toContain('DOCKER-USER');
    expect(cloudInit).toContain('cyber-range-container-firewall.service');
    expect(cloudInit).toContain('bootstrap_token');
    expect(cloudInit).toContain('shred -u');
    expect(cloudInit).toContain('userns-remap');
    expect(cloudInit).toContain('pquota');
    expect(cloudInit).toContain('mgmt-interface.mac');
    expect(cloudInit).toContain('--tlsverify');
    expect(cloudInit).toContain('tcp://$MGMT_IP:$DOCKER_TLS_PORT');
    expect(cloudInit).toContain('"icc": false');
    expect(cloudInit).not.toContain('apt-get install');
    expect(cloudInit).not.toContain('server_key_b64');
    expect(cloudInit).not.toContain('2375');
    expect(cloudInit).not.toContain('0.0.0.0:');
  });

  it('exports pool_infrastructure contract for runtime Nova host pool manager', async () => {
    const outputs = await readModuleFile('outputs.tf');

    expect(outputs).toContain('output "pool_infrastructure"');
    for (const field of [
      'management_network_id',
      'management_subnet_id',
      'management_subnet_cidr',
      'management_security_group_id',
      'keypair_name',
      'server_group_id',
      'docker_tls_port',
      'bootstrap_endpoint_url',
      'single_container_proxy_port_min',
      'single_container_proxy_port_max',
      'runtime_host_defaults',
      'golden_image_id',
    ]) {
      expect(outputs).toContain(field);
    }
  });

  it('ships golden image builder script supporting offline Docker, XFS pquota, userns-remap, and MAC-only link-up (Redlines #5, #9, #10, #13)', async () => {
    const script = await fs.readFile(GOLDEN_IMAGE_SCRIPT, 'utf8');

    expect(script).toContain('docker.io');
    expect(script).toContain('nftables');
    expect(script).toContain('xfsprogs');
    expect(script).toContain('pquota');
    expect(script).toContain('dockremap');
    expect(script).toContain('ipvlan');
    expect(script).toContain('cyber-range-prepare-ipvlan-parent.sh');
    expect(script).toContain('ip link set dev "$FOUND_DEV" up');
    expect(script).toContain('99-disable-secondary-network-config.cfg');
  });

  it('serializes pool foundation tfvars cleanly via iac-runner workspace helpers', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'iac-chost-pool-'));
    try {
      const layout = createOpenTofuWorkspaceLayout({
        jobId: 'chost-pool-foundation-01',
        workspacesRootDir: tempDir,
      });
      await ensureOpenTofuWorkspace(layout);
      await writeOpenTofuAutoVariablesFile(layout, {
        pool_id: 'warm-pool-a',
        resource_name_prefix: 'cr-chost',
        control_plane_cidrs: ['10.10.0.0/24'],
        docker_tls_port: 2376,
        golden_image_id: 'img-golden-ubuntu-docker',
        server_group_policy: 'soft-anti-affinity',
      });

      const parsed = JSON.parse(await fs.readFile(layout.varsFilePath, 'utf8'));
      expect(parsed).toEqual({
        pool_id: 'warm-pool-a',
        resource_name_prefix: 'cr-chost',
        control_plane_cidrs: ['10.10.0.0/24'],
        docker_tls_port: 2376,
        golden_image_id: 'img-golden-ubuntu-docker',
        server_group_policy: 'soft-anti-affinity',
      });
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });
});
