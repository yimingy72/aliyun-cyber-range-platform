import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);
const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(CURRENT_DIR, '../../..');

interface ModuleContract {
  name: string;
  relativeDir: string;
  requiredFiles: string[];
  requiredResources: string[];
  requiredVariables: string[];
  requiredOutputs: string[];
  expectRootProviderBlock: boolean;
}

const OPENSTACK_MODULES: ModuleContract[] = [
  {
    name: 'openstack-single-instance-network',
    relativeDir: 'infra/opentofu/modules/openstack-single-instance-network',
    requiredFiles: [
      'providers.tf',
      'variables.tf',
      'main.tf',
      'outputs.tf',
      'README.md',
      'tests/network.tftest.hcl',
    ],
    requiredResources: [
      'openstack_networking_network_v2',
      'openstack_networking_subnet_v2',
      'openstack_networking_router_v2',
      'openstack_networking_router_interface_v2',
      'openstack_networking_secgroup_v2',
      'openstack_networking_secgroup_rule_v2',
    ],
    requiredVariables: [
      'network_profile_id',
      'creation_intent_id',
      'cloud_account_uid',
      'region',
      'resource_name_prefix',
      'external_network_id',
      'subnet_cidr',
      'dns_nameservers',
      'ingress_rules',
    ],
    requiredOutputs: [
      'network_id',
      'subnet_id',
      'router_id',
      'security_group_id',
      'vpc_id',
      'vswitch_id',
      'network_profile',
      'resource_inventory',
    ],
    expectRootProviderBlock: false,
  },
  {
    name: 'openstack-single-instance-batch',
    relativeDir: 'infra/opentofu/modules/openstack-single-instance-batch',
    requiredFiles: [
      'providers.tf',
      'variables.tf',
      'main.tf',
      'outputs.tf',
      'README.md',
      'tests/batch.tftest.hcl',
    ],
    requiredResources: [
      'openstack_networking_port_v2',
      'openstack_compute_instance_v2',
      'openstack_networking_floatingip_v2',
      'openstack_networking_floatingip_associate_v2',
    ],
    requiredVariables: [
      'batch_id',
      'cloud_account_uid',
      'region',
      'network_id',
      'subnet_id',
      'security_group_id',
      'external_network_name',
      'members',
      'member_user_data',
    ],
    requiredOutputs: ['members', 'resource_inventory'],
    expectRootProviderBlock: false,
  },
  {
    name: 'openstack-enterprise-range',
    relativeDir: 'infra/opentofu/modules/openstack-enterprise-range',
    requiredFiles: [
      'providers.tf',
      'variables.tf',
      'main.tf',
      'outputs.tf',
      'README.md',
      'tests/topology.tftest.hcl',
    ],
    requiredResources: [
      'openstack_networking_network_v2',
      'openstack_networking_subnet_v2',
      'openstack_networking_subnet_route_v2',
      'openstack_networking_router_v2',
      'openstack_networking_router_interface_v2',
      'openstack_networking_secgroup_v2',
      'openstack_networking_secgroup_rule_v2',
      'openstack_networking_port_v2',
      'openstack_compute_instance_v2',
      'openstack_networking_floatingip_v2',
      'openstack_networking_floatingip_associate_v2',
      'openstack_networking_portforwarding_v2',
    ],
    requiredVariables: [
      'resource_name_prefix',
      'range_instance_id',
      'region',
      'external_network_id',
      'network_zones',
      'hosts',
      'network_interfaces',
      'reserved_ports',
      'security_group_rules',
      'eips',
      'dnat_entries',
      'non_snat_zone_mode',
    ],
    requiredOutputs: [
      'vpc_id',
      'network_ids',
      'subnet_ids',
      'router_id',
      'security_group_ids',
      'port_ids',
      'reserved_port_ids',
      'hosts',
      'public_entry',
      'resource_summary',
    ],
    expectRootProviderBlock: false,
  },
  {
    name: 'platform-host-openstack',
    relativeDir: 'infra/opentofu/platform-host-openstack',
    requiredFiles: [
      'providers.tf',
      'variables.tf',
      'main.tf',
      'outputs.tf',
      'templates/cloud-init.yaml.tftpl',
      'terraform.tfvars.example',
      'README.md',
      'tests/platform-host.tftest.hcl',
    ],
    requiredResources: [
      'openstack_networking_network_v2',
      'openstack_networking_subnet_v2',
      'openstack_networking_router_v2',
      'openstack_networking_router_interface_v2',
      'openstack_networking_secgroup_v2',
      'openstack_networking_secgroup_rule_v2',
      'openstack_networking_port_v2',
      'openstack_blockstorage_volume_v3',
      'openstack_compute_instance_v2',
      'openstack_networking_floatingip_v2',
      'openstack_networking_floatingip_associate_v2',
    ],
    requiredVariables: [
      'create_network',
      'existing_network_id',
      'existing_subnet_id',
      'ssh_allowed_cidrs',
      'image_id',
      'flavor_name',
      'data_volume_size_gb',
      'data_volume_device',
      'data_mount_path',
      'install_docker',
    ],
    requiredOutputs: [
      'host_instance_id',
      'private_ip',
      'floating_ip',
      'data_volume_id',
      'ssh_command',
      'public_url',
    ],
    expectRootProviderBlock: true,
  },
];

function extractDeclaredBlocks(hcl: string, keyword: 'variable' | 'output'): Set<string> {
  const matches = hcl.matchAll(new RegExp(`^${keyword}\\s+"([^"]+)"\\s*\\{`, 'gm'));
  return new Set(Array.from(matches, (m) => m[1]));
}

function extractResourceTypes(hcl: string): Set<string> {
  const matches = hcl.matchAll(/^resource\s+"([^"]+)"\s+"[^"]+"\s*\{/gm);
  return new Set(Array.from(matches, (m) => m[1]));
}

function findLocalTofuBinary(): string | null {
  const candidates = [process.env.TOFU_BIN, '/usr/local/bin/tofu', '/opt/homebrew/bin/tofu'].filter(
    (item): item is string => Boolean(item),
  );
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

describe('OpenStack OpenTofu modules static contract', () => {
  for (const mod of OPENSTACK_MODULES) {
    describe(mod.name, () => {
      const moduleDir = path.join(REPO_ROOT, mod.relativeDir);

      it('contains all required module files without committed .terraform caches', () => {
        for (const relFile of mod.requiredFiles) {
          expect(existsSync(path.join(moduleDir, relFile)), `missing ${mod.relativeDir}/${relFile}`).toBe(true);
        }
        expect(existsSync(path.join(moduleDir, '.terraform'))).toBe(false);
        expect(existsSync(path.join(moduleDir, '.terraform.lock.hcl'))).toBe(false);
      });

      it('pins OpenTofu >= 1.13.1 and terraform-provider-openstack/openstack', async () => {
        const providersHcl = await fs.readFile(path.join(moduleDir, 'providers.tf'), 'utf8');
        expect(providersHcl).toMatch(/required_version\s*=\s*">=\s*1\.13\.1"/);
        expect(providersHcl).toContain('source  = "terraform-provider-openstack/openstack"');
        expect(providersHcl).toMatch(/version\s*=\s*"~>\s*3\.0"/);
        if (mod.expectRootProviderBlock) {
          expect(providersHcl).toMatch(/^provider\s+"openstack"\s*\{/m);
        } else {
          expect(providersHcl).not.toMatch(/^provider\s+"openstack"\s*\{/m);
        }
      });

      it('declares all required OpenStack resources, input variables, and outputs', async () => {
        const [mainHcl, varsHcl, outputsHcl] = await Promise.all([
          fs.readFile(path.join(moduleDir, 'main.tf'), 'utf8'),
          fs.readFile(path.join(moduleDir, 'variables.tf'), 'utf8'),
          fs.readFile(path.join(moduleDir, 'outputs.tf'), 'utf8'),
        ]);

        const declaredResources = extractResourceTypes(mainHcl);
        for (const resourceType of mod.requiredResources) {
          expect(declaredResources.has(resourceType), `missing resource ${resourceType}`).toBe(true);
        }

        // Ensure deprecated compute floating IP association is never used.
        expect(declaredResources.has('openstack_compute_floatingip_associate_v2')).toBe(false);

        const declaredVariables = extractDeclaredBlocks(varsHcl, 'variable');
        for (const varName of mod.requiredVariables) {
          expect(declaredVariables.has(varName), `missing variable ${varName}`).toBe(true);
        }

        const declaredOutputs = extractDeclaredBlocks(outputsHcl, 'output');
        for (const outputName of mod.requiredOutputs) {
          expect(declaredOutputs.has(outputName), `missing output ${outputName}`).toBe(true);
        }
      });
    });
  }

  it('enforces safe non-destructive Cinder formatting and persistent layout in platform-host cloud-init', async () => {
    const [cloudInit, platformMain, enterpriseMain, singleNetMain] = await Promise.all([
      fs.readFile(path.join(REPO_ROOT, 'infra/opentofu/platform-host-openstack/templates/cloud-init.yaml.tftpl'), 'utf8'),
      fs.readFile(path.join(REPO_ROOT, 'infra/opentofu/platform-host-openstack/main.tf'), 'utf8'),
      fs.readFile(path.join(REPO_ROOT, 'infra/opentofu/modules/openstack-enterprise-range/main.tf'), 'utf8'),
      fs.readFile(path.join(REPO_ROOT, 'infra/opentofu/modules/openstack-single-instance-network/main.tf'), 'utf8'),
    ]);

    expect(cloudInit).toContain('#cloud-config');
    expect(cloudInit).toContain('blkid -o value -s TYPE');
    expect(cloudInit).toContain('blkid -o value -s PTTYPE');
    expect(cloudInit).toContain('lsblk -no TYPE');
    expect(cloudInit).toContain('wipefs -n');
    expect(cloudInit).toContain('/sys/block/*/serial');
    expect(cloudInit).toContain('mkfs.ext4 -F -L cyber-range-data');
    expect(cloudInit).not.toContain('-FF');
    expect(cloudInit).not.toContain('chown -R');

    // All 4 non-destructive blank-disk guards must execute strictly before mkfs.ext4 -F.
    const mkfsIdx = cloudInit.indexOf('mkfs.ext4 -F -L cyber-range-data');
    expect(mkfsIdx).toBeGreaterThan(0);
    for (const guard of [
      'blkid -o value -s TYPE',
      'blkid -o value -s PTTYPE',
      'lsblk -no TYPE',
      'wipefs -n',
    ]) {
      const guardIdx = cloudInit.indexOf(guard);
      expect(guardIdx, `missing guard ${guard}`).toBeGreaterThan(-1);
      expect(guardIdx, `${guard} must precede mkfs.ext4 -F`).toBeLessThan(mkfsIdx);
    }

    expect(cloudInit).toContain('systemctl daemon-reload');
    expect(cloudInit).toContain('/etc/fstab');
    expect(cloudInit).toContain('nofail');
    expect(cloudInit).toContain('ssh_authorized_keys:');
    expect(cloudInit).toContain('docker-compose-plugin');
    expect(cloudInit).toContain('/etc/sysctl.d/99-cyber-range.conf');
    expect(cloudInit).toContain('/etc/logrotate.d/cyber-range');

    for (const dir of [
      'postgres',
      'keycloak-postgres',
      'opentofu-workspaces',
      'teaching-attachments',
      'provider-mirror',
      'backups',
    ]) {
      expect(cloudInit).toContain(dir);
    }

    // Platform host attaches persistent data volume atomically via block_device and protects user_data from ForceNew rebuilds.
    expect(platformMain).not.toContain('openstack_compute_volume_attach_v2');
    expect(platformMain).toContain('delete_on_termination = false');
    expect(platformMain).toContain('ignore_changes = [user_data]');
    expect(platformMain).toContain('enable_snat = null');

    // Enterprise range enforces critical invariants via blocking preconditions (not non-blocking check blocks) and omits admin-only enable_snat = true.
    expect(enterpriseMain).not.toMatch(/^check\s+"/m);
    expect(enterpriseMain).toContain('enable_snat = null');
    expect(enterpriseMain).not.toContain('coalesce(try(data.');

    // Single-instance network omits enable_snat when true and decouples Nova zone_id from Neutron availability_zone_hints.
    expect(singleNetMain).toContain('enable_snat             = var.enable_snat ? null : false');
    expect(singleNetMain).toContain('var.network_availability_zone_hints');
  });

  const localTofu = findLocalTofuBinary();
  it.skipIf(!localTofu)('passes tofu fmt -check -recursive on all 4 OpenStack modules', async () => {
    for (const mod of OPENSTACK_MODULES) {
      const moduleDir = path.join(REPO_ROOT, mod.relativeDir);
      const { stderr } = await execFileAsync(localTofu!, ['fmt', '-check', '-recursive', moduleDir]);
      expect(stderr).toBe('');
    }
  });
});
