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

  it('enforces Redline #7 & P1-3: shared foundation only with disjoint Caddy HTTP proxy (30000-44999) and TCP forward (45000-59999) SG rules', async () => {
    const mainTf = await readModuleFile('main.tf');

    expect(mainTf).toContain('resource "openstack_networking_network_v2" "management"');
    expect(mainTf).toContain('resource "openstack_networking_subnet_v2" "management"');
    expect(mainTf).toContain('resource "openstack_networking_secgroup_v2" "management"');
    expect(mainTf).toContain('resource "openstack_networking_secgroup_rule_v2" "docker_mtls_ingress"');
    expect(mainTf).toContain('resource "openstack_networking_secgroup_rule_v2" "single_container_proxy_ingress"');
    expect(mainTf).toContain('resource "openstack_networking_secgroup_rule_v2" "single_container_tcp_forward_ingress"');
    expect(mainTf).toContain('resource "openstack_compute_keypair_v2" "pool"');
    expect(mainTf).toContain('resource "openstack_compute_servergroup_v2" "pool"');
    expect(mainTf).not.toContain('resource "openstack_compute_instance_v2"');
  });

  it('enforces Redline #4, #12 (MTU 1450), P0-6 (XFS data disk), and P1-3 (disjoint ranges) in variables.tf', async () => {
    const variables = await readModuleFile('variables.tf');

    expect(variables).toContain('var.docker_tls_port != 2375');
    expect(variables).toContain('cidr != "0.0.0.0/0"');
    expect(variables).toContain('!strcontains(var.docker_tls_ca_cert_pem, "PRIVATE KEY")');
    expect(variables).toContain('startswith(var.bootstrap_endpoint_url, "https://")');
    expect(variables).toContain('variable "docker_mtu"');
    expect(variables).toContain('default     = 1450');
    expect(variables).toContain('variable "docker_data_disk_device"');
    expect(variables).toContain('var.single_container_tcp_forward_port_min > var.single_container_proxy_port_max');
    expect(variables).not.toContain('docker_tls_server_key_pem');
  });

  it('enforces P0-1, P0-3, P0-5, P0-6, P1-1, P1-5, and MTU 1450 in cloud-init template', async () => {
    const cloudInit = await readModuleFile('templates/container-host-cloud-init.yaml.tftpl');

    // P0-1: No duplicate --tlsverify/--tlscacert flags in systemd override.conf (all TLS solely in daemon.json)
    expect(cloudInit).toContain('ExecStart=/usr/bin/dockerd --containerd=/run/containerd/containerd.sock\n');
    expect(cloudInit).not.toContain('--tlsverify');
    expect(cloudInit).toContain('"tls": true');
    expect(cloudInit).toContain('"tlsverify": true');
    expect(cloudInit).toContain('"mtu": $DOCKER_MTU');

    // P0-3 & P1-B: DNAT return traffic accepted BEFORE drops in nftables, and DOCKER-USER flushed + ordered with trailing RETURN
    const dnatNftIdx = cloudInit.indexOf('ct status dnat ct state established,related accept');
    const dropNftIdx = cloudInit.indexOf('ip daddr @forbidden_targets drop');
    expect(dnatNftIdx).toBeGreaterThan(-1);
    expect(dropNftIdx).toBeGreaterThan(dnatNftIdx);
    const flushIdx = cloudInit.indexOf('iptables -F DOCKER-USER');
    const dnatIptIdx = cloudInit.indexOf('iptables -A DOCKER-USER -m conntrack --ctstate ESTABLISHED,RELATED --ctstatus DNAT -j RETURN');
    const dropIptIdx = cloudInit.indexOf('iptables -A DOCKER-USER -d "$target" -j DROP');
    const tailReturnIdx = cloudInit.indexOf('iptables -A DOCKER-USER -j RETURN');
    expect(flushIdx).toBeGreaterThan(-1);
    expect(dnatIptIdx).toBeGreaterThan(flushIdx);
    expect(dropIptIdx).toBeGreaterThan(dnatIptIdx);
    expect(tailReturnIdx).toBeGreaterThan(dropIptIdx);

    // P0-5 & P1-B: Pins MGMT_MAC, reloads systemd-networkd, and writes 99-disable-secondary-network-config.cfg only AFTER getting management IP
    expect(cloudInit).toContain('MACAddress=!$MGMT_MAC');
    expect(cloudInit).toContain('networkctl reload');
    expect(cloudInit).toContain('99-disable-secondary-network-config.cfg');

    // P0-6: Runs cyber-range-ensure-xfs-pquota.sh and fails fast if not XFS+pquota
    expect(cloudInit).toContain('/usr/local/sbin/cyber-range-ensure-xfs-pquota.sh "$DOCKER_DATA_ROOT" "$DOCKER_DATA_DISK_DEVICE"');
    expect(cloudInit).toContain('FATAL (P0-6)');

    // P1-1: Idempotent nftables flush + auto-merge + After=nftables.service + sshd ListenAddress + input guard
    expect(cloudInit).toContain('flush table inet cyber_range_isolation');
    expect(cloudInit).toContain('auto-merge');
    expect(cloudInit).toContain('After=nftables.service network-online.target');
    expect(cloudInit).toContain('ListenAddress %s');
    expect(cloudInit).toContain('tcp dport { 22, ${docker_tls_port} } drop');

    // P1-5: No broken config drive shred; uses curl -K 0600 config and jq -er
    expect(cloudInit).not.toContain('CONFIG_DRIVE_BUNDLE');
    expect(cloudInit).toContain('-K "$CURL_CFG"');
    expect(cloudInit).toContain("jq -er '.serverCertPem'");
    expect(cloudInit).toContain("jq -er '.serverKeyPem'");

    // Redline #4 & #13
    expect(cloudInit).not.toContain('apt-get install');
    expect(cloudInit).not.toContain('server_key_b64');
    expect(cloudInit).not.toContain('2375');
    expect(cloudInit).not.toContain('0.0.0.0:');
  });

  it('exports pool_infrastructure including docker_mtu, docker_data_disk_device, and split port ranges', async () => {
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
      'docker_mtu',
      'docker_data_disk_device',
      'docker_data_disk_size_gb',
      'bootstrap_endpoint_url',
      'single_container_proxy_port_min',
      'single_container_proxy_port_max',
      'single_container_tcp_forward_port_min',
      'single_container_tcp_forward_port_max',
      'runtime_host_defaults',
      'golden_image_id',
    ]) {
      expect(outputs).toContain(field);
    }
  });

  it('hardens golden image builder script (P0-2, P0-5, P0-6, P1-9, MTU 1450)', async () => {
    const script = await fs.readFile(GOLDEN_IMAGE_SCRIPT, 'utf8');

    // P0-5: Golden image must NEVER bake 99-disable-secondary-network-config.cfg (blocks first-boot DHCP!)
    expect(script).not.toContain('99-disable-secondary-network-config.cfg');

    // P1-9: 90- udev ordering, refuses MGMT_MAC in prepare-ipvlan-parent, no systemctl start inside virt-customize
    expect(script).toContain('90-cyber-range-range-nic.rules');
    expect(script).not.toContain('80-cyber-range-range-nic.rules');
    expect(script).toContain('Refusing to flush or repurpose primary management interface MAC');
    expect(script).not.toContain('systemctl start containerd docker');
    expect(script).toContain('docker save -o');
    expect(script).toContain('preloaded-images');

    // P0-2, P0-6, P1-B, #12
    expect(script).toContain('cyber-range-apply-parent-netdev-guard.sh');
    expect(script).toContain('table netdev');
    expect(script).toContain('flags interval');
    expect(script).toContain('auto-merge');
    expect(script).toContain('systemctl disable docker.service docker.socket containerd.service || true');
    expect(script).toContain('DOCKER_MTU="1450"');
    expect(script).toContain('xfs.*(pquota|prjquota)');
    expect(script).toContain('dockremap');
  });

  it('serializes pool foundation tfvars cleanly via iac-runner workspace helpers', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'iac-chost-pool-'));
    try {
      const layout = createOpenTofuWorkspaceLayout({
        jobId: 'chost-pool-foundation-02',
        workspacesRootDir: tempDir,
      });
      await ensureOpenTofuWorkspace(layout);
      await writeOpenTofuAutoVariablesFile(layout, {
        pool_id: 'warm-pool-a',
        resource_name_prefix: 'cr-chost',
        control_plane_cidrs: ['10.10.0.0/24'],
        docker_tls_port: 2376,
        docker_mtu: 1450,
        golden_image_id: 'img-golden-ubuntu-docker',
        server_group_policy: 'soft-anti-affinity',
      });

      const parsed = JSON.parse(await fs.readFile(layout.varsFilePath, 'utf8'));
      expect(parsed.docker_mtu).toBe(1450);
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });
});
