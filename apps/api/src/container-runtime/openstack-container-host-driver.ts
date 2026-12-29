import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Injectable, Logger, Optional } from '@nestjs/common';

import { createOpenStackClient } from '../admin/openstack-account-client';
import type { OpenStackClient } from '../admin/openstack-client';
import {
  isWildcardCidr,
  type OpenStackContainerHostPoolConfig,
  type OpenStackSecurityGroup,
} from '../admin/openstack-types';
import { SystemConfigService, type SystemCloudAccountContext } from '../admin/system-config.service';
import { getCurrentCloudWorkspaceScope } from '../auth/cloud-workspace-scope';
import type {
  AttachedInterfaceResult,
  OpenStackContainerHostDriver,
  ProvisionWarmHostRequest,
} from './container-host-pool.service';
import { buildDockerRegistryAuth, resolveWorkspaceContainerRegistryConfig } from './container-registry-client';
import type {
  ContainerHostRecord,
  DockerRegistryAuth,
  PlannedContainerNftablesPolicy,
  PlannedParentNetdevGuard,
  PoolInfrastructureContract,
} from './container-runtime.types';
import { DockerMtlsClient, resolveDockerApiTimeoutMs, resolveDockerImageTimeoutMs } from './docker-mtls-client';
import { assertNoPrivateKeyInCloudInit, HostBootstrapTokenService } from './host-bootstrap-token.service';
import {
  extractRegistryHostPort,
  resolveConfiguredRegistryPullHost,
  resolveRegistryPullHost,
  rewritePrivateRegistryImageRef,
} from './registry-endpoint';

const DEFAULT_SERVER_ACTIVE_POLL_INTERVAL_MS = 2_000;
const DEFAULT_SERVER_ACTIVE_MAX_WAIT_MS = 300_000;
const DEFAULT_MGMT_NETWORK_NAME = 'cr-chost-mgmt-net';
const DEFAULT_MGMT_SUBNET_NAME = 'cr-chost-mgmt-subnet';
const DEFAULT_MGMT_SG_NAME = 'cr-chost-mgmt-sg';
const DEFAULT_MGMT_ROUTER_NAME = 'cr-chost-mgmt-router';
const DEFAULT_MGMT_SUBNET_CIDR = '10.90.0.0/24';
const MAX_FLAVOR_SUMMARY_ITEMS = 12;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function pollUntil(check: () => Promise<boolean>, timeoutMs: number, intervalMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await sleep(intervalMs);
  }
  return false;
}

const firstNonEmpty = (...values: Array<string | undefined | null>): string => {
  for (const v of values) {
    const trimmed = v?.trim();
    if (trimmed) return trimmed;
  }
  return '';
};

const firstNonEmptyList = (...lists: Array<readonly string[] | undefined>): string[] =>
  [...(lists.find((list) => list && list.length > 0) ?? [])];

const parseCsvList = (raw?: string): string[] =>
  (raw ?? '').split(',').map((s) => s.trim()).filter(Boolean);

const findByPrefixOrDefault = <T extends { name?: string | null }>(items: T[], prefixName: string, defaultName: string): T | undefined =>
  items.find((item) => item.name === prefixName || item.name === defaultName) ??
  items.find((item) => (item.name ?? '').toLowerCase().includes(defaultName));

const indentBlock = (text: string, spaces = 6): string =>
  text.trim().split('\n').map((line) => `${' '.repeat(spaces)}${line}`).join('\n');

const yamlWriteFile = (filePath: string, permissions: string, content: string): string[] => [
  `  - path: ${filePath}`,
  `    permissions: "${permissions}"`,
  '    content: |',
  indentBlock(content, 6),
];

export function readPemFromEnvOrFile(pemEnvVar: string, pathEnvVar: string): string {
  const inline = process.env[pemEnvVar]?.trim();
  if (inline) return inline.replace(/\\n/g, '\n');
  const filePath = process.env[pathEnvVar]?.trim();
  return filePath && fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8').trim() : '';
}

function readDockerMtlsClientPems(caOverride?: string): { caCertPem: string; clientCertPem: string; clientKeyPem: string } {
  return {
    caCertPem: caOverride?.trim() || readPemFromEnvOrFile('OPENSTACK_DOCKER_CA_CERT_PEM', 'OPENSTACK_DOCKER_CA_CERT_PATH'),
    clientCertPem: readPemFromEnvOrFile('OPENSTACK_DOCKER_CLIENT_CERT_PEM', 'OPENSTACK_DOCKER_CLIENT_CERT_PATH'),
    clientKeyPem: readPemFromEnvOrFile('OPENSTACK_DOCKER_CLIENT_KEY_PEM', 'OPENSTACK_DOCKER_CLIENT_KEY_PATH'),
  };
}

function generateSignedDockerServerCert(input: {
  hostKey: string;
  sanIps: string[];
  caCertPem: string;
  caKeyPem: string;
}): { serverCertPem: string; serverKeyPem: string } {
  const uniqueIps = [...new Set(input.sanIps.map((ip) => ip.trim()).filter(Boolean))];
  if (uniqueIps.length === 0) {
    throw new Error(`Cannot sign Docker server cert for "${input.hostKey}": no SAN IPs provided.`);
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-docker-cert-'));
  try {
    const p = (name: string) => path.join(tmpDir, name);
    fs.writeFileSync(p('ca.crt'), input.caCertPem, { mode: 0o600 });
    fs.writeFileSync(p('ca.key'), input.caKeyPem, { mode: 0o600 });
    fs.writeFileSync(
      p('ext.cnf'),
      [
        'basicConstraints=CA:FALSE',
        'keyUsage=digitalSignature,keyEncipherment',
        'extendedKeyUsage=serverAuth',
        `subjectAltName=${uniqueIps.map((ip) => `IP:${ip}`).join(',')}`,
      ].join('\n'),
      { mode: 0o600 },
    );
    execFileSync('openssl', ['genrsa', '-out', p('server.key'), '2048'], { stdio: 'pipe' });
    execFileSync('openssl', ['req', '-new', '-key', p('server.key'), '-subj', `/CN=${input.hostKey.slice(0, 60)}`, '-out', p('server.csr')], { stdio: 'pipe' });
    execFileSync(
      'openssl',
      ['x509', '-req', '-in', p('server.csr'), '-CA', p('ca.crt'), '-CAkey', p('ca.key'), '-CAcreateserial', '-out', p('server.crt'), '-days', '365', '-sha256', '-extfile', p('ext.cnf')],
      { stdio: 'pipe' },
    );
    return {
      serverCertPem: fs.readFileSync(p('server.crt'), 'utf8'),
      serverKeyPem: fs.readFileSync(p('server.key'), 'utf8'),
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

export async function resolveOpenStackFlavorRef(
  client: Pick<OpenStackClient, 'listFlavors'>,
  input: { flavorId?: string; flavorName?: string; fallbackFlavorId?: string; fallbackFlavorName?: string; regionId?: string },
): Promise<string> {
  if (input.flavorId?.trim()) return input.flavorId.trim();
  const requestedFromRequest = input.flavorName?.trim();
  if (!requestedFromRequest && input.fallbackFlavorId?.trim()) return input.fallbackFlavorId.trim();

  const requested = requestedFromRequest || input.fallbackFlavorName?.trim();
  if (!requested) {
    throw new Error('PoolInfrastructureContract.flavorId or flavorName is required to boot a container host VM.');
  }
  const regionLabel = input.regionId?.trim() || 'default';
  if (typeof client.listFlavors !== 'function') {
    throw new Error(
      `无法解析 OpenStack 容器宿主机 Flavor "${requested}"（区域: ${regionLabel}）：OpenStack 客户端未提供 listFlavors 方法，已拒绝将未解析的名称直接传递给 Nova。`,
    );
  }

  const flavors = await client.listFlavors(input.regionId);
  const matched =
    flavors.find((f) => f.id?.trim() === requested) ?? flavors.find((f) => f.name?.trim() === requested);
  if (matched?.id?.trim()) return matched.id.trim();

  const summaryItems = flavors.slice(0, MAX_FLAVOR_SUMMARY_ITEMS).map((f) => `${f.name || '<unnamed>'} (${f.id || '<no-id>'})`);
  const availableSummary =
    flavors.length === 0
      ? '当前区域无可用 Flavor'
      : flavors.length > MAX_FLAVOR_SUMMARY_ITEMS
        ? `${summaryItems.join(', ')} ...（共 ${flavors.length} 个）`
        : summaryItems.join(', ');
  throw new Error(
    `未找到 OpenStack 容器宿主机 Flavor "${requested}"（区域: ${regionLabel}），已拒绝向 Nova 传递未解析的 flavorRef。当前区域可用 Flavor 摘要：[${availableSummary}]`,
  );
}

export function resolveContainerHostBootTimeoutMs(override?: number, env: NodeJS.ProcessEnv = process.env): number {
  if (typeof override === 'number' && Number.isFinite(override) && override > 0) return Math.trunc(override);
  const parsed = Number.parseInt(env.OPENSTACK_CONTAINER_HOST_BOOT_TIMEOUT_MS ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_SERVER_ACTIVE_MAX_WAIT_MS;
}

export function mergeWorkspaceContainerHostInfrastructure(
  baseInfra: PoolInfrastructureContract | undefined,
  account: Pick<SystemCloudAccountContext, 'providerConfig' | 'defaultZoneId'> & { provider?: string; accountUid?: string | null },
  env: NodeJS.ProcessEnv = process.env,
): {
  infrastructure: PoolInfrastructureContract;
  privateRegistryPullHost?: string;
  registryProject?: string;
  registryAuth?: DockerRegistryAuth;
} {
  const poolCfg: OpenStackContainerHostPoolConfig | undefined = account.providerConfig?.containerHostPool;
  const workspaceRegistry = resolveWorkspaceContainerRegistryConfig(
    { provider: account.provider ?? 'openstack', accountUid: account.accountUid, providerConfig: account.providerConfig },
    env,
  );
  const dockerTlsCaCertPem =
    baseInfra?.dockerTlsCaCertPem?.trim() || readPemFromEnvOrFile('OPENSTACK_DOCKER_CA_CERT_PEM', 'OPENSTACK_DOCKER_CA_CERT_PATH');
  const envRegistryCaCertPem = readPemFromEnvOrFile('OPENSTACK_PRIVATE_REGISTRY_CA_CERT_PEM', 'OPENSTACK_PRIVATE_REGISTRY_CA_CERT_PATH');
  const envControlPlaneCidrs = parseCsvList(env.OPENSTACK_CONTAINER_CONTROL_PLANE_CIDRS);
  const envPlatformSourceCidrs = parseCsvList(env.OPENSTACK_CONTAINER_PLATFORM_SOURCE_CIDRS);
  const envExternalPlatformMode =
    env.OPENSTACK_CONTAINER_EXTERNAL_PLATFORM_MODE === 'true' || env.OPENSTACK_CONTAINER_EXTERNAL_PLATFORM_MODE === '1';

  const privateRegistryPullHost =
    firstNonEmpty(
      workspaceRegistry.source === 'workspace' ? workspaceRegistry.pullHost : undefined,
      poolCfg?.registryPullHost,
      baseInfra?.privateRegistryEndpoint,
      workspaceRegistry.pullHost,
      resolveConfiguredRegistryPullHost(env),
      env.OPENSTACK_CONTAINER_REGISTRY_ENDPOINT,
    ) || undefined;

  const resolvedRegistryCaCertPem =
    firstNonEmpty(
      workspaceRegistry.source === 'workspace' ? workspaceRegistry.caCertPem : undefined,
      poolCfg?.registryCaCertPem,
      baseInfra?.privateRegistryCaCertPem,
      workspaceRegistry.caCertPem,
      envRegistryCaCertPem,
    ) || undefined;

  const privateRegistryInsecure =
    workspaceRegistry.source === 'workspace' ? workspaceRegistry.insecureSkipVerify : Boolean(baseInfra?.privateRegistryInsecure);
  const registryAuth = buildDockerRegistryAuth(
    privateRegistryPullHost ? { ...workspaceRegistry, pullHost: privateRegistryPullHost } : workspaceRegistry,
  );
  const platformSourceCidrs = firstNonEmptyList(poolCfg?.platformSourceCidrs, baseInfra?.platformSourceCidrs, envPlatformSourceCidrs);
  const controlPlaneCidrs = firstNonEmptyList(poolCfg?.controlPlaneCidrs, baseInfra?.controlPlaneCidrs, envControlPlaneCidrs);

  const infrastructure: PoolInfrastructureContract = {
    poolId: firstNonEmpty(baseInfra?.poolId, env.OPENSTACK_CONTAINER_POOL_ID) || 'default-pool',
    resourceNamePrefix: firstNonEmpty(baseInfra?.resourceNamePrefix, env.OPENSTACK_CONTAINER_RESOURCE_PREFIX) || 'cr-chost',
    managementNetworkId: firstNonEmpty(poolCfg?.managementNetworkId, baseInfra?.managementNetworkId, env.OPENSTACK_CONTAINER_MGMT_NETWORK_ID),
    managementSubnetId: firstNonEmpty(poolCfg?.managementSubnetId, baseInfra?.managementSubnetId, env.OPENSTACK_CONTAINER_MGMT_SUBNET_ID),
    managementSubnetCidr: firstNonEmpty(poolCfg?.managementSubnetCidr, baseInfra?.managementSubnetCidr, env.OPENSTACK_CONTAINER_MGMT_SUBNET_CIDR) || DEFAULT_MGMT_SUBNET_CIDR,
    managementSecurityGroupId: firstNonEmpty(poolCfg?.managementSecurityGroupId, baseInfra?.managementSecurityGroupId, env.OPENSTACK_CONTAINER_MGMT_SG_ID),
    ...(baseInfra?.keypairName !== undefined ? { keypairName: baseInfra.keypairName } : {}),
    ...(baseInfra?.serverGroupId !== undefined ? { serverGroupId: baseInfra.serverGroupId } : {}),
    ...(baseInfra?.serverGroupPolicy ? { serverGroupPolicy: baseInfra.serverGroupPolicy } : {}),
    dockerTlsPort: baseInfra?.dockerTlsPort || (Number.parseInt(env.OPENSTACK_DOCKER_TLS_PORT ?? '2376', 10) || 2376),
    dockerMtu: baseInfra?.dockerMtu ?? (Number.parseInt(env.OPENSTACK_CONTAINER_DOCKER_MTU ?? '1450', 10) || 1450),
    controlPlaneCidrs,
    bootstrapEndpointUrl: firstNonEmpty(poolCfg?.bootstrapEndpointUrl, baseInfra?.bootstrapEndpointUrl, env.OPENSTACK_CONTAINER_BOOTSTRAP_URL),
    dockerTlsCaCertPem,
    ...(baseInfra?.singleContainerProxyPortMin !== undefined ? { singleContainerProxyPortMin: baseInfra.singleContainerProxyPortMin } : {}),
    ...(baseInfra?.singleContainerProxyPortMax !== undefined ? { singleContainerProxyPortMax: baseInfra.singleContainerProxyPortMax } : {}),
    ...(baseInfra?.singleContainerTcpForwardPortMin !== undefined ? { singleContainerTcpForwardPortMin: baseInfra.singleContainerTcpForwardPortMin } : {}),
    ...(baseInfra?.singleContainerTcpForwardPortMax !== undefined ? { singleContainerTcpForwardPortMax: baseInfra.singleContainerTcpForwardPortMax } : {}),
    goldenImageId: firstNonEmpty(poolCfg?.goldenImageId, baseInfra?.goldenImageId, env.OPENSTACK_CONTAINER_GOLDEN_IMAGE_ID) || undefined,
    flavorId: firstNonEmpty(baseInfra?.flavorId, env.OPENSTACK_CONTAINER_FLAVOR_ID) || undefined,
    flavorName: firstNonEmpty(poolCfg?.flavorName, baseInfra?.flavorName, env.OPENSTACK_CONTAINER_FLAVOR_NAME) || 'cr.2c4g',
    availabilityZone: firstNonEmpty(poolCfg?.availabilityZone, baseInfra?.availabilityZone, env.OPENSTACK_CONTAINER_AVAILABILITY_ZONE, account.defaultZoneId) || undefined,
    externalPlatformMode: poolCfg?.externalPlatformMode ?? baseInfra?.externalPlatformMode ?? envExternalPlatformMode,
    externalNetworkId: firstNonEmpty(baseInfra?.externalNetworkId, account.providerConfig?.externalNetworkId, env.OPENSTACK_CONTAINER_EXTERNAL_NETWORK_ID) || undefined,
    ...(platformSourceCidrs.length ? { platformSourceCidrs } : {}),
    ...(privateRegistryPullHost ? { privateRegistryEndpoint: privateRegistryPullHost } : {}),
    ...(resolvedRegistryCaCertPem ? { privateRegistryCaCertPem: resolvedRegistryCaCertPem } : {}),
    ...(privateRegistryInsecure ? { privateRegistryInsecure: true } : {}),
  };

  return {
    infrastructure,
    ...(privateRegistryPullHost ? { privateRegistryPullHost } : {}),
    ...(workspaceRegistry.project ? { registryProject: workspaceRegistry.project } : {}),
    ...(registryAuth ? { registryAuth } : {}),
  };
}

// ==================== Cloud-Init Template Builders ====================

const CLOUD_INIT_BOOTSTRAP_SCRIPT = `#!/usr/bin/env bash
set -euo pipefail
source /run/cyber-range-bootstrap.env
trap "shred -u /run/cyber-range-bootstrap.env 2>/dev/null || rm -f /run/cyber-range-bootstrap.env" EXIT
modprobe overlay || true
modprobe br_netfilter || true
modprobe ipvlan || true
MGMT_IFACE="$(ip -4 route show default | awk 'NR==1 {print $5}')"
[ -n "$MGMT_IFACE" ] || MGMT_IFACE="$(ip -4 -o addr show scope global | awk 'NR==1 {print $2}')"
MGMT_IP="$(ip -4 -o addr show dev "$MGMT_IFACE" scope global | awk 'NR==1 {split($4,a,"/"); print a[1]}')"
MGMT_MAC="$(tr '[:upper:]' '[:lower:]' <"/sys/class/net/$MGMT_IFACE/address")"
mkdir -p /etc/cyber-range /etc/systemd/network /etc/cloud/cloud.cfg.d /etc/docker /etc/docker/tls
chmod 0700 /etc/docker/tls
printf "%s\\n" "$MGMT_MAC" >/etc/cyber-range/mgmt-interface.mac
printf "%s\\n" "$MGMT_IFACE" >/etc/cyber-range/mgmt-interface.name
cat >/etc/systemd/network/90-cyber-range-no-dhcp-hotplug.network <<NETEOF
[Match]
MACAddress=!$MGMT_MAC
Name=en* eth*
Type=ether
Kind=!*
[Network]
DHCP=no
IPv6AcceptRA=no
LinkLocalAddressing=no
ConfigureWithoutCarrier=yes
NETEOF
networkctl reload >/dev/null 2>&1 || true
if ! findmnt -n -o FSTYPE,OPTIONS /var/lib/docker 2>/dev/null | grep -qE "xfs.*(pquota|prjquota)"; then
  mkdir -p /var/lib/docker
  if [ -b /dev/vdb ]; then
    blkid /dev/vdb >/dev/null 2>&1 || mkfs.xfs -f -n ftype=1 /dev/vdb
    mount -o defaults,pquota /dev/vdb /var/lib/docker
  else
    if [ ! -f /var/lib/cyber-range-docker-xfs.img ]; then
      truncate -s 8G /var/lib/cyber-range-docker-xfs.img
      mkfs.xfs -f -n ftype=1 /var/lib/cyber-range-docker-xfs.img
    fi
    mount -o loop,pquota /var/lib/cyber-range-docker-xfs.img /var/lib/docker
  fi
fi
nft -f /etc/nftables.d/cyber-range-isolation.nft || true
CURL_CA="/etc/docker/tls/ca.pem"
[ -f /usr/local/share/ca-certificates/cyber-range-platform-ca.crt ] && CURL_CA="/usr/local/share/ca-certificates/cyber-range-platform-ca.crt"
RESP_FILE="/run/cyber-range-tls-bundle.json"
umask 077
for attempt in 1 2 3 4 5 6 7 8 9 10 11 12; do
  if curl -fsS --connect-timeout 15 --max-time 30 --cacert "$CURL_CA" -H "Content-Type: application/json" -d "{\\"token\\":\\"$BOOTSTRAP_TOKEN\\",\\"poolId\\":\\"$BOOTSTRAP_POOL_ID\\",\\"hostKey\\":\\"$BOOTSTRAP_HOST_KEY\\"}" "$BOOTSTRAP_ENDPOINT_URL" >"$RESP_FILE"; then break; fi
  sleep $(( attempt <= 4 ? attempt * 2 : 10 ))
done
jq -er ".serverCertPem" "$RESP_FILE" >/etc/docker/tls/server-cert.pem
jq -er ".serverKeyPem" "$RESP_FILE" >/etc/docker/tls/server-key.pem
chmod 0644 /etc/docker/tls/server-cert.pem
chmod 0600 /etc/docker/tls/server-key.pem
shred -u "$RESP_FILE" 2>/dev/null || rm -f "$RESP_FILE"
USERNS_JSON=""
if [ "\${DOCKER_USERNS_REMAP:-false}" = "true" ]; then USERNS_JSON="\\"userns-remap\\": \\"default\\","; fi
INSECURE_REG_JSON=""
if [ -n "\${DOCKER_INSECURE_REGISTRY:-}" ]; then INSECURE_REG_JSON="\\"insecure-registries\\": [\\"\${DOCKER_INSECURE_REGISTRY}\\"],"; fi
cat >/etc/docker/daemon.json <<DEOF
{
  "data-root": "/var/lib/docker",
  "storage-driver": "overlay2",
  "mtu": \${DOCKER_MTU:-1450},
  $USERNS_JSON
  $INSECURE_REG_JSON
  "hosts": ["unix:///var/run/docker.sock", "tcp://$MGMT_IP:\${DOCKER_TLS_PORT:-2376}"],
  "tls": true,
  "tlsverify": true,
  "tlscacert": "/etc/docker/tls/ca.pem",
  "tlscert": "/etc/docker/tls/server-cert.pem",
  "tlskey": "/etc/docker/tls/server-key.pem",
  "icc": false,
  "live-restore": true
}
DEOF
systemctl stop docker.socket >/dev/null 2>&1 || true
systemctl disable docker.socket >/dev/null 2>&1 || true
systemctl daemon-reload
systemctl enable containerd docker >/dev/null 2>&1 || true
systemctl restart containerd
systemctl restart docker`;

function renderCloudInitNftables(uniqueForbidden: string[], dockerTlsPort: number): string {
  return `table inet cyber_range_isolation
flush table inet cyber_range_isolation
table inet cyber_range_isolation {
  set forbidden_targets {
    type ipv4_addr
    flags interval
    auto-merge
    elements = { ${uniqueForbidden.join(', ')} }
  }
  chain container_forward_guard {
    type filter hook forward priority -50; policy accept;
    ct status dnat ct state established,related accept
    ip daddr @forbidden_targets drop
  }
  chain container_input_guard {
    type filter hook input priority -50; policy accept;
    iifname { "docker*", "br-*" } tcp dport { 22, ${dockerTlsPort} } drop
    iifname { "docker*", "br-*" } ip daddr @forbidden_targets drop
  }
}`;
}

export function buildContainerHostCloudInitUserData(input: {
  poolId: string;
  hostKey: string;
  bootstrapEndpointUrl: string;
  bootstrapToken: string;
  dockerTlsCaCertPem: string;
  dockerTlsPort: number;
  dockerMtu: number;
  usernsRemapRequired: boolean;
  managementSubnetCidr?: string;
  controlPlaneCidrs?: string[];
  privateRegistryEndpoint?: string;
  privateRegistryCaCertPem?: string;
  privateRegistryInsecure?: boolean;
}): string {
  const uniqueForbidden = [
    ...new Set(['169.254.169.254/32', ...(input.managementSubnetCidr ? [input.managementSubnetCidr] : []), ...(input.controlPlaneCidrs ?? [])].filter(Boolean)),
  ];
  const rawPrivateRegistryEndpoint = input.privateRegistryEndpoint?.trim() ?? '';
  const candidateEndpoint = extractRegistryHostPort(rawPrivateRegistryEndpoint);
  const safeRegistryEndpoint =
    candidateEndpoint &&
    !candidateEndpoint.includes('/') &&
    !candidateEndpoint.includes('..') &&
    !candidateEndpoint.startsWith('.') &&
    !candidateEndpoint.endsWith('.') &&
    /^(?:[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?|\[[0-9A-Fa-f:]+\])(?::\d{1,5})?$/.test(candidateEndpoint)
      ? candidateEndpoint
      : '';
  if (rawPrivateRegistryEndpoint && !safeRegistryEndpoint) {
    throw new Error('Invalid privateRegistryEndpoint for container host cloud-init.');
  }

  const bootstrapEnv = [
    `BOOTSTRAP_ENDPOINT_URL="${input.bootstrapEndpointUrl}"`,
    `BOOTSTRAP_POOL_ID="${input.poolId}"`,
    `BOOTSTRAP_HOST_KEY="${input.hostKey}"`,
    `BOOTSTRAP_TOKEN="${input.bootstrapToken}"`,
    `DOCKER_TLS_PORT="${input.dockerTlsPort}"`,
    `DOCKER_MTU="${input.dockerMtu}"`,
    `DOCKER_USERNS_REMAP="${input.usernsRemapRequired ? 'true' : 'false'}"`,
    ...(input.privateRegistryInsecure && safeRegistryEndpoint ? [`DOCKER_INSECURE_REGISTRY="${safeRegistryEndpoint}"`] : []),
  ].join('\n');

  const lines = [
    '#cloud-config',
    'write_files:',
    ...yamlWriteFile('/etc/docker/tls/ca.pem', '0644', input.dockerTlsCaCertPem),
    ...yamlWriteFile('/etc/docker/certs.d/ca.pem', '0644', input.dockerTlsCaCertPem),
    ...yamlWriteFile(
      '/etc/systemd/system/docker.service.d/override.conf',
      '0644',
      '[Service]\nExecStart=\nExecStart=/usr/bin/dockerd --containerd=/run/containerd/containerd.sock',
    ),
    ...yamlWriteFile('/etc/nftables.d/cyber-range-isolation.nft', '0644', renderCloudInitNftables(uniqueForbidden, input.dockerTlsPort)),
    ...yamlWriteFile('/usr/local/bin/cyber-range-bootstrap-docker-tls.sh', '0755', CLOUD_INIT_BOOTSTRAP_SCRIPT),
    ...yamlWriteFile('/run/cyber-range-bootstrap.env', '0600', bootstrapEnv),
  ];

  const runcmd: string[] = [];
  if (input.privateRegistryCaCertPem?.trim()) {
    lines.push(...yamlWriteFile('/usr/local/share/ca-certificates/cyber-range-registry-ca.crt', '0644', input.privateRegistryCaCertPem));
    if (safeRegistryEndpoint) {
      lines.push(...yamlWriteFile(`/etc/docker/certs.d/${safeRegistryEndpoint}/ca.crt`, '0644', input.privateRegistryCaCertPem));
    }
    runcmd.push('  - [ "update-ca-certificates" ]');
  }
  runcmd.push('  - [ "/usr/local/bin/cyber-range-bootstrap-docker-tls.sh" ]');
  lines.push('runcmd:', ...runcmd, '');
  return lines.join('\n');
}

export interface RealOpenStackContainerHostDriverOptions {
  pollIntervalMs?: number;
  maxWaitMs?: number;
}

@Injectable()
export class RealOpenStackContainerHostDriver implements OpenStackContainerHostDriver {
  private readonly logger = new Logger(RealOpenStackContainerHostDriver.name);
  private readonly pollIntervalMs: number;
  private readonly maxWaitMs: number;
  private readonly pendingInfraInitByKey = new Map<string, Promise<PoolInfrastructureContract>>();

  constructor(
    @Optional() private readonly systemConfig?: SystemConfigService,
    @Optional() private readonly clientOverride?: () => Promise<OpenStackClient>,
    @Optional() private readonly bootstrapTokens?: HostBootstrapTokenService,
    @Optional() options?: RealOpenStackContainerHostDriverOptions,
  ) {
    this.pollIntervalMs = options?.pollIntervalMs ?? DEFAULT_SERVER_ACTIVE_POLL_INTERVAL_MS;
    this.maxWaitMs = resolveContainerHostBootTimeoutMs(options?.maxWaitMs);
  }

  private async resolveAccountContext(cloudWorkspaceId?: string): Promise<SystemCloudAccountContext | null> {
    if (!this.systemConfig) return null;
    const scope = getCurrentCloudWorkspaceScope();
    if (
      cloudWorkspaceId?.trim() &&
      (!scope || 'system' in scope || scope.cloudWorkspaceId !== cloudWorkspaceId.trim()) &&
      typeof this.systemConfig.runInWorkspace === 'function'
    ) {
      return this.systemConfig.runInWorkspace(cloudWorkspaceId.trim(), () => this.systemConfig!.getExecutionAccountContext());
    }
    return this.systemConfig.getExecutionAccountContext();
  }

  async resolveWorkspaceRuntimeConfig(cloudWorkspaceId?: string, baseInfrastructure?: PoolInfrastructureContract) {
    if (!this.systemConfig) return undefined;
    try {
      const account = await this.resolveAccountContext(cloudWorkspaceId);
      if (!account || account.provider !== 'openstack') return undefined;
      return mergeWorkspaceContainerHostInfrastructure(baseInfrastructure, account);
    } catch {
      return undefined;
    }
  }

  private async resolveClient(cloudWorkspaceId?: string): Promise<{
    client: OpenStackClient;
    regionId?: string;
    account?: SystemCloudAccountContext;
  }> {
    if (this.clientOverride) return { client: await this.clientOverride() };
    if (!this.systemConfig) throw new Error('SystemConfigService is required for OpenStack container host provisioning.');
    const account = await this.resolveAccountContext(cloudWorkspaceId);
    if (!account) throw new Error('OpenStack account context is unavailable for container host provisioning.');
    if (account.provider !== 'openstack') {
      throw new Error(`Container host driver requires an OpenStack account context (got ${account.provider}).`);
    }
    return { client: createOpenStackClient(account), regionId: account.defaultRegion, account };
  }

  private hasIngressTcpRule(rules: Array<Record<string, unknown>>, cidr: string, minPort: number, maxPort: number): boolean {
    const normalizedCidr = cidr.trim().toLowerCase();
    return rules.some((r) => {
      const ruleMin = Number(r.port_range_min ?? r.portRangeMin);
      const ruleMax = Number(r.port_range_max ?? r.portRangeMax);
      return (
        String(r.direction ?? '').trim().toLowerCase() === 'ingress' &&
        String(r.protocol ?? '').trim().toLowerCase() === 'tcp' &&
        String(r.remote_ip_prefix ?? r.remoteIpPrefix ?? '').trim().toLowerCase() === normalizedCidr &&
        Number.isFinite(ruleMin) &&
        Number.isFinite(ruleMax) &&
        ruleMin <= minPort &&
        ruleMax >= maxPort
      );
    });
  }

  private async ensureManagementSecurityGroupRules(
    client: OpenStackClient,
    sg: OpenStackSecurityGroup,
    infra: PoolInfrastructureContract,
    allowedCidrs: string[],
    regionId: string | undefined,
  ): Promise<void> {
    if (typeof client.createSecurityGroupRule !== 'function') return;
    const existingRules = Array.isArray(sg.securityGroupRules) ? sg.securityGroupRules : [];
    const portRules = [
      { min: infra.dockerTlsPort || 2376, max: infra.dockerTlsPort || 2376, description: 'Cyber Range Docker mTLS API' },
      {
        min: infra.singleContainerProxyPortMin ?? 30000,
        max: infra.singleContainerProxyPortMax ?? 44999,
        description: 'Cyber Range single-container HTTP proxy ports',
      },
    ];
    for (const cidr of allowedCidrs) {
      const ethertype: 'IPv4' | 'IPv6' = cidr.includes(':') ? 'IPv6' : 'IPv4';
      for (const pr of portRules) {
        if (!this.hasIngressTcpRule(existingRules, cidr, pr.min, pr.max)) {
          await client.createSecurityGroupRule(
            {
              securityGroupId: sg.id,
              direction: 'ingress',
              ethertype,
              protocol: 'tcp',
              portRangeMin: pr.min,
              portRangeMax: pr.max,
              remoteIpPrefix: cidr,
              description: pr.description,
            },
            regionId,
          );
        }
      }
    }
  }

  private async ensureContainerHostInfrastructure(
    client: OpenStackClient,
    rawInfra: PoolInfrastructureContract,
    account: SystemCloudAccountContext | undefined,
    regionId: string | undefined,
    cloudWorkspaceId?: string,
  ): Promise<PoolInfrastructureContract> {
    const lockKey = `${firstNonEmpty(cloudWorkspaceId, account?.cloudAccountContextId, account?.accountUid) || '__default__'}::${firstNonEmpty(regionId, account?.defaultRegion) || '__default__'}`;
    const existing = this.pendingInfraInitByKey.get(lockKey);
    if (existing) {
      const shared = await existing;
      return {
        ...rawInfra,
        goldenImageId: rawInfra.goldenImageId?.trim() || shared.goldenImageId,
        externalNetworkId: rawInfra.externalNetworkId?.trim() || shared.externalNetworkId,
        managementNetworkId: rawInfra.managementNetworkId?.trim() || shared.managementNetworkId,
        managementSubnetId: rawInfra.managementSubnetId?.trim() || shared.managementSubnetId,
        managementSubnetCidr: rawInfra.managementSubnetCidr?.trim() || shared.managementSubnetCidr,
        managementSecurityGroupId: rawInfra.managementSecurityGroupId?.trim() || shared.managementSecurityGroupId,
      };
    }

    const task = this.ensureContainerHostInfrastructureUnlocked(client, rawInfra, account, regionId);
    this.pendingInfraInitByKey.set(lockKey, task);
    try {
      return { ...(await task) };
    } finally {
      if (this.pendingInfraInitByKey.get(lockKey) === task) this.pendingInfraInitByKey.delete(lockKey);
    }
  }

  private async ensureContainerHostInfrastructureUnlocked(
    client: OpenStackClient,
    rawInfra: PoolInfrastructureContract,
    account: SystemCloudAccountContext | undefined,
    regionId: string | undefined,
  ): Promise<PoolInfrastructureContract> {
    const infra: PoolInfrastructureContract = { ...rawInfra };
    const prefix = infra.resourceNamePrefix?.trim() || 'cr-chost';

    // 1. Auto-discover golden image
    if (!infra.goldenImageId?.trim() && typeof client.listImages === 'function') {
      const images = await client.listImages({ status: 'active' }, regionId);
      const matched =
        images.find(
          (img) =>
            String(img.properties?.cyber_range_role ?? '').trim().toLowerCase() === 'container_host' ||
            (Array.isArray(img.tags) && img.tags.some((t) => t.trim().toLowerCase() === 'cyber_range_role=container_host')),
        ) ?? images.find((img) => /container[-_ ]?host/i.test(img.name ?? ''));
      if (matched?.id) infra.goldenImageId = matched.id;
    }

    // 2. Auto-discover externalNetworkId when externalPlatformMode is enabled
    if (infra.externalPlatformMode === true && !infra.externalNetworkId?.trim()) {
      if (account?.providerConfig?.externalNetworkId?.trim()) {
        infra.externalNetworkId = account.providerConfig.externalNetworkId.trim();
      } else if (typeof client.listExternalNetworks === 'function') {
        const extNets = await client.listExternalNetworks(regionId);
        if (extNets[0]?.id) infra.externalNetworkId = extNets[0].id;
      }
    }

    // 3. Auto-discover or create management network
    if (!infra.managementNetworkId?.trim() && typeof client.listNetworks === 'function') {
      const matchedNet = findByPrefixOrDefault(await client.listNetworks({}, regionId), `${prefix}-mgmt-net`, DEFAULT_MGMT_NETWORK_NAME);
      if (matchedNet?.id) {
        infra.managementNetworkId = matchedNet.id;
      } else if (typeof client.createNetwork === 'function') {
        infra.managementNetworkId = (
          await client.createNetwork({ name: DEFAULT_MGMT_NETWORK_NAME, description: 'Cyber Range container host management network (auto-provisioned)' }, regionId)
        ).id;
      }
    }

    // 4. Auto-discover or create management subnet
    if (infra.managementNetworkId?.trim() && !infra.managementSubnetId?.trim() && typeof client.listSubnets === 'function') {
      const subnets = await client.listSubnets({ network_id: infra.managementNetworkId.trim() }, regionId);
      const matchedSubnet =
        findByPrefixOrDefault(subnets, `${prefix}-mgmt-subnet`, DEFAULT_MGMT_SUBNET_NAME) ??
        subnets.find((s) => s.ipVersion === 4) ??
        subnets[0];
      if (matchedSubnet?.id) {
        infra.managementSubnetId = matchedSubnet.id;
        if (matchedSubnet.cidr) infra.managementSubnetCidr = matchedSubnet.cidr;
      } else if (typeof client.createSubnet === 'function') {
        const cidr = infra.managementSubnetCidr?.trim() || DEFAULT_MGMT_SUBNET_CIDR;
        const createdSubnet = await client.createSubnet(
          {
            name: DEFAULT_MGMT_SUBNET_NAME,
            networkId: infra.managementNetworkId.trim(),
            cidr,
            ipVersion: 4,
            enableDhcp: true,
            dnsNameservers: account?.providerConfig?.dnsNameservers?.length ? account.providerConfig.dnsNameservers : ['223.5.5.5', '114.114.114.114'],
            description: 'Cyber Range container host management subnet (auto-provisioned)',
          },
          regionId,
        );
        infra.managementSubnetId = createdSubnet.id;
        infra.managementSubnetCidr = createdSubnet.cidr || cidr;
      }
    }

    // 4b. Ensure external router attachment when externalPlatformMode is enabled
    if (
      infra.externalPlatformMode === true &&
      infra.externalNetworkId?.trim() &&
      infra.managementSubnetId?.trim() &&
      typeof client.listRouters === 'function' &&
      typeof client.createRouter === 'function' &&
      typeof client.addRouterInterface === 'function'
    ) {
      const extNetId = infra.externalNetworkId.trim();
      const mgmtSubnetId = infra.managementSubnetId.trim();
      const routers = await client.listRouters({}, regionId).catch(() => []);
      const extRouters = routers.filter((r) => r.name === DEFAULT_MGMT_ROUTER_NAME || r.externalGatewayInfo?.networkId === extNetId);
      let alreadyAttached = false;
      if (extRouters.length > 0 && infra.managementNetworkId?.trim() && typeof client.listPorts === 'function') {
        const ports = await client.listPorts({ network_id: infra.managementNetworkId.trim() }, regionId).catch(() => []);
        const extRouterIds = new Set(extRouters.map((r) => r.id));
        alreadyAttached = ports.some((port) => Boolean(port.deviceId && extRouterIds.has(port.deviceId)) && port.fixedIps.some((ip) => ip.subnetId === mgmtSubnetId));
      }
      if (!alreadyAttached) {
        const router =
          routers.find((r) => r.name === DEFAULT_MGMT_ROUTER_NAME) ??
          routers.find((r) => r.externalGatewayInfo?.networkId === extNetId) ??
          (await client.createRouter({ name: DEFAULT_MGMT_ROUTER_NAME, externalNetworkId: extNetId, description: 'Cyber Range container host management router (auto-provisioned)' }, regionId));
        await client.addRouterInterface(router.id, { subnetId: mgmtSubnetId }, regionId).catch((err) => {
          const msg = err instanceof Error ? err.message : String(err);
          if (!/already has a port on subnet|already associated|409|400/i.test(msg)) {
            this.logger.warn(`Failed to attach management subnet ${mgmtSubnetId} to router ${router.id}: ${msg}`);
          }
        });
      }
    }

    // 5. Auto-discover or create management security group (strictly restricted to allowed CIDRs)
    if (!infra.managementSecurityGroupId?.trim() && typeof client.listSecurityGroups === 'function') {
      const allowedCidrs = (infra.platformSourceCidrs?.length ? infra.platformSourceCidrs : infra.controlPlaneCidrs).map((c) => c.trim()).filter(Boolean);
      const matchedSg = findByPrefixOrDefault(await client.listSecurityGroups({}, regionId), `${prefix}-mgmt-sg`, DEFAULT_MGMT_SG_NAME);
      if (matchedSg?.id) {
        if (allowedCidrs.some((cidr) => isWildcardCidr(cidr))) {
          throw new Error('容器宿主机管理安全组（cr-chost-mgmt-sg）的 platformSourceCidrs / controlPlaneCidrs 严禁包含 /0 通配网段。');
        }
        if (allowedCidrs.length > 0) await this.ensureManagementSecurityGroupRules(client, matchedSg, infra, allowedCidrs, regionId);
        infra.managementSecurityGroupId = matchedSg.id;
      } else if (typeof client.createSecurityGroup === 'function') {
        if (allowedCidrs.length === 0 || allowedCidrs.some((cidr) => isWildcardCidr(cidr))) {
          throw new Error('自动创建容器宿主机管理安全组（cr-chost-mgmt-sg）需要配置非通配符的 platformSourceCidrs 或 controlPlaneCidrs，严禁放行 /0 通配网段（如 0.0.0.0/0 或 ::/0）。');
        }
        const createdSg = await client.createSecurityGroup({ name: DEFAULT_MGMT_SG_NAME, description: 'Cyber Range container host management security group (auto-provisioned)' }, regionId);
        try {
          await this.ensureManagementSecurityGroupRules(client, createdSg, infra, allowedCidrs, regionId);
        } catch (err) {
          if (typeof client.deleteSecurityGroup === 'function') {
            await client.deleteSecurityGroup(createdSg.id, { ignoreNotFound: true, regionId }).catch(() => undefined);
          }
          throw err;
        }
        infra.managementSecurityGroupId = createdSg.id;
      }
    }

    return infra;
  }

  private async buildHostRecord(
    request: ProvisionWarmHostRequest,
    infra: PoolInfrastructureContract,
    info: {
      serverId: string; mgmtPortId: string; managementIp: string; managementFloatingIp: string | null;
      managementFloatingIpId: string | null; dockerEndpoint: string; availabilityZone: string;
      state: ContainerHostRecord['state']; createdAt: string; lastUsedAt: string; healthy: boolean;
    },
  ): Promise<ContainerHostRecord> {
    return {
      hostKey: request.hostKey, instanceId: info.serverId, poolId: request.poolId,
      ...(request.cloudWorkspaceId ? { cloudWorkspaceId: request.cloudWorkspaceId } : {}),
      ...(infra.privateRegistryEndpoint ? { registryPullHost: infra.privateRegistryEndpoint } : {}),
      ...(request.flavorTierKey ? { flavorTierKey: request.flavorTierKey } : {}),
      managementPortId: info.mgmtPortId, managementIp: info.managementIp, managementFloatingIp: info.managementFloatingIp,
      ...(info.managementFloatingIpId ? { managementFloatingIpId: info.managementFloatingIpId } : {}),
      dockerEndpoint: info.dockerEndpoint, availabilityZone: info.availabilityZone, role: request.role, state: info.state,
      usernsRemapEnabled: request.usernsRemapRequired, leasedRangeInstanceId: null, leasedSingleInstanceId: null,
      activeSingleContainerIds: [], allocatedProxyPorts: {}, allocatedTcpForwardPorts: {}, attachedZonePorts: {},
      createdAt: info.createdAt, lastUsedAt: info.lastUsedAt, healthy: info.healthy,
    };
  }

  private validateProvisionContracts(request: ProvisionWarmHostRequest, infra: PoolInfrastructureContract): void {
    if (!infra.goldenImageId?.trim()) throw new Error('PoolInfrastructureContract.goldenImageId is required to boot a container host VM.');
    if (!firstNonEmpty(request.flavorId, request.flavorName, infra.flavorId, infra.flavorName)) {
      throw new Error('PoolInfrastructureContract.flavorId or flavorName is required to boot a container host VM.');
    }
    if (!infra.managementNetworkId?.trim() || !infra.managementSubnetId?.trim() || !infra.managementSecurityGroupId?.trim()) {
      throw new Error('容器宿主机管理网络（managementNetworkId / managementSubnetId / managementSecurityGroupId）未配置且自动探测失败。');
    }
    const configuredCidrs = [...(infra.platformSourceCidrs ?? []), ...(infra.controlPlaneCidrs ?? [])].map((c) => c.trim()).filter(Boolean);
    if (configuredCidrs.some((cidr) => isWildcardCidr(cidr))) {
      throw new Error('Container host pool forbids /0 wildcard CIDRs on platformSourceCidrs/controlPlaneCidrs (e.g. 0.0.0.0/0, 10.0.0.0/0, ::/0).');
    }
    if (infra.externalPlatformMode === true) {
      if (!infra.externalNetworkId?.trim()) throw new Error('PoolInfrastructureContract.externalNetworkId is required when externalPlatformMode is enabled.');
      const allowedCidrs = infra.platformSourceCidrs?.length ? infra.platformSourceCidrs : infra.controlPlaneCidrs;
      if (!allowedCidrs?.length || allowedCidrs.some((cidr) => !cidr.trim() || isWildcardCidr(cidr))) {
        throw new Error('Separated-deployment mode forbids /0 wildcard CIDRs on Docker mTLS (2376); configure explicit platformSourceCidrs/controlPlaneCidrs (e.g. x.x.x.x/32).');
      }
    }
  }

  async provisionWarmHost(request: ProvisionWarmHostRequest): Promise<ContainerHostRecord> {
    const { client, regionId, account } = await this.resolveClient(request.cloudWorkspaceId);
    const mergedInfra =
      account?.provider === 'openstack'
        ? mergeWorkspaceContainerHostInfrastructure(request.infrastructure, account).infrastructure
        : request.infrastructure;
    if (!mergedInfra) throw new Error('PoolInfrastructureContract is required to provision a real OpenStack container host VM.');

    const infra = await this.ensureContainerHostInfrastructure(client, mergedInfra, account, regionId, request.cloudWorkspaceId);
    this.validateProvisionContracts(request, infra);
    const externalPlatformMode = infra.externalPlatformMode === true;

    const flavorRef = await resolveOpenStackFlavorRef(client, {
      flavorId: request.flavorId, flavorName: request.flavorName,
      fallbackFlavorId: infra.flavorId, fallbackFlavorName: infra.flavorName, regionId,
    });

    const mgmtPort = await client.createPort({
      name: `${infra.resourceNamePrefix}-${request.hostKey}-mgmt`.slice(0, 64),
      networkId: infra.managementNetworkId, subnetId: infra.managementSubnetId,
      securityGroups: [infra.managementSecurityGroupId],
      description: `ContainerHostPool=${request.poolId} HostKey=${request.hostKey} Role=${request.role}`,
    }, regionId);
    const managementIp = mgmtPort.fixedIps[0]?.ipAddress ?? '';
    if (!managementIp) {
      await client.deletePort(mgmtPort.id, { ignoreNotFound: true, regionId }).catch(() => undefined);
      throw new Error(`Neutron management port ${mgmtPort.id} did not allocate an IPv4 address.`);
    }

    let managementFloatingIp: string | null = null;
    let managementFloatingIpId: string | null = null;
    if (externalPlatformMode) {
      try {
        const fip = await client.createFloatingIp({
          floatingNetworkId: infra.externalNetworkId!.trim(), portId: mgmtPort.id, fixedIpAddress: managementIp,
          description: `ContainerHostPool=${request.poolId} HostKey=${request.hostKey} ExternalPlatformManagement`,
        }, regionId);
        managementFloatingIp = fip.floatingIpAddress;
        managementFloatingIpId = fip.id;
      } catch (error) {
        await client.deletePort(mgmtPort.id, { ignoreNotFound: true, regionId }).catch(() => undefined);
        throw error;
      }
    }

    const cleanupAllocatedNetwork = async () => {
      if (managementFloatingIpId) await client.deleteFloatingIp(managementFloatingIpId, { ignoreNotFound: true, regionId }).catch(() => undefined);
      await this.deletePortWithConflictRetry(client, mgmtPort.id, regionId).catch((err) =>
        this.logger.warn(`Best-effort delete of container host management port ${mgmtPort.id} failed: ${err instanceof Error ? err.message : String(err)}`),
      );
    };

    const reachableManagementIp = managementFloatingIp ?? managementIp;
    const userDataBase64 = await this.buildBootstrapUserDataBase64(request, infra, managementIp, managementFloatingIp, reachableManagementIp);

    let serverId: string;
    try {
      serverId = (await client.createServer({
        name: `${infra.resourceNamePrefix}-${request.hostKey}`.slice(0, 64),
        imageRef: infra.goldenImageId!, flavorRef, availabilityZone: infra.availabilityZone,
        keyName: infra.keypairName ?? undefined, networks: [{ port: mgmtPort.id }],
        metadata: {
          PlatformManaged: 'true', CreatedBy: 'cyber-range-platform', CloudProvider: 'openstack',
          PlatformResourceType: 'container_host', ContainerHostPoolId: request.poolId,
          ContainerHostKey: request.hostKey, ContainerHostRole: request.role,
          UsernsRemapEnabled: request.usernsRemapRequired ? 'true' : 'false',
          ...(externalPlatformMode ? { ExternalPlatformMode: 'true' } : {}),
          ...request.metadata,
        },
        ...(userDataBase64 ? { userDataBase64, configDrive: true } : {}),
        schedulerHints: infra.serverGroupId ? { group: infra.serverGroupId } : undefined,
      }, regionId)).id;
    } catch (error) {
      await cleanupAllocatedNetwork();
      throw error;
    }

    const dockerEndpoint = `https://${reachableManagementIp}:${infra.dockerTlsPort}`;
    const createdAtIso = new Date().toISOString();
    const baseInfo = { serverId, mgmtPortId: mgmtPort.id, managementIp, managementFloatingIp, managementFloatingIpId, dockerEndpoint, createdAt: createdAtIso };
    const provisioningRecord = await this.buildHostRecord(request, infra, {
      ...baseInfo, availabilityZone: infra.availabilityZone ?? 'nova', state: 'provisioning', lastUsedAt: createdAtIso, healthy: false,
    });
    if (request.onServerCreated) {
      await Promise.resolve(request.onServerCreated(provisioningRecord)).catch((persistErr) =>
        this.logger.warn(`Best-effort provisioning persistence failed for container host ${request.hostKey} (${serverId}): ${persistErr instanceof Error ? persistErr.message : String(persistErr)}`),
      );
    }

    let resolvedAz = infra.availabilityZone ?? 'nova';
    try {
      resolvedAz = await this.waitForServerActiveAndDockerReady(client, serverId, regionId, infra, dockerEndpoint, resolvedAz);
    } catch (error) {
      let cleanedUp = true;
      await client.deleteServer(serverId, { ignoreNotFound: true, regionId }).catch((deleteErr) => {
        cleanedUp = false;
        this.logger.warn(`Failed to clean up container host VM ${serverId} after bootstrap error: ${deleteErr instanceof Error ? deleteErr.message : String(deleteErr)}`);
      });
      if (cleanedUp) await this.waitForServerDeleted(client, serverId, regionId);
      await cleanupAllocatedNetwork();
      if (request.onProvisionFailed) {
        await Promise.resolve(request.onProvisionFailed({ ...provisioningRecord, availabilityZone: resolvedAz }, { cleanedUp, error })).catch((persistErr) =>
          this.logger.warn(`Best-effort failure persistence failed for container host ${request.hostKey} (${serverId}): ${persistErr instanceof Error ? persistErr.message : String(persistErr)}`),
        );
      }
      throw error;
    }

    return this.buildHostRecord(request, infra, {
      ...baseInfo, availabilityZone: resolvedAz, state: request.role === 'shared_single' ? 'shared_single' : 'warm',
      lastUsedAt: new Date().toISOString(), healthy: true,
    });
  }

  private async buildBootstrapUserDataBase64(
    request: ProvisionWarmHostRequest,
    infra: PoolInfrastructureContract,
    managementIp: string,
    managementFloatingIp: string | null,
    reachableManagementIp: string,
  ): Promise<string | undefined> {
    if (request.userData) {
      assertNoPrivateKeyInCloudInit(request.userData);
      return Buffer.from(request.userData, 'utf8').toString('base64');
    }
    if (!this.bootstrapTokens || !infra.bootstrapEndpointUrl?.trim()) return undefined;

    let serverCertPem = request.bootstrapServerCertPem;
    let serverKeyPem = request.bootstrapServerKeyPem;
    if (!serverCertPem || !serverKeyPem) {
      const caCertPem = infra.dockerTlsCaCertPem?.trim() || readPemFromEnvOrFile('OPENSTACK_DOCKER_CA_CERT_PEM', 'OPENSTACK_DOCKER_CA_CERT_PATH');
      const caKeyPem = readPemFromEnvOrFile('OPENSTACK_DOCKER_CA_KEY_PEM', 'OPENSTACK_DOCKER_CA_KEY_PATH');
      if (caCertPem && caKeyPem) {
        const signed = generateSignedDockerServerCert({
          hostKey: request.hostKey,
          sanIps: [managementIp, ...(managementFloatingIp ? [managementFloatingIp] : [])],
          caCertPem,
          caKeyPem,
        });
        serverCertPem = signed.serverCertPem;
        serverKeyPem = signed.serverKeyPem;
      }
    }
    if (!serverCertPem || !serverKeyPem) return undefined;

    const issued = await this.bootstrapTokens.issueBootstrapTokenAsync({
      poolId: request.poolId,
      hostKey: request.hostKey,
      hostRole: request.role,
      serverCertPem,
      serverKeyPem,
      expectedManagementIp: reachableManagementIp,
    });
    const userData = buildContainerHostCloudInitUserData({
      poolId: request.poolId,
      hostKey: request.hostKey,
      bootstrapEndpointUrl: infra.bootstrapEndpointUrl.trim(),
      bootstrapToken: issued.token,
      dockerTlsCaCertPem: infra.dockerTlsCaCertPem || '',
      dockerTlsPort: infra.dockerTlsPort,
      dockerMtu: request.dockerMtu,
      usernsRemapRequired: request.usernsRemapRequired,
      managementSubnetCidr: infra.managementSubnetCidr,
      controlPlaneCidrs: [...new Set([...(infra.controlPlaneCidrs ?? []), ...(infra.platformSourceCidrs ?? [])])],
      privateRegistryEndpoint: infra.privateRegistryEndpoint,
      privateRegistryCaCertPem: infra.privateRegistryCaCertPem,
      privateRegistryInsecure: infra.privateRegistryInsecure,
    });
    assertNoPrivateKeyInCloudInit(userData);
    return Buffer.from(userData, 'utf8').toString('base64');
  }

  private async waitForServerActiveAndDockerReady(
    client: OpenStackClient,
    serverId: string,
    regionId: string | undefined,
    infra: PoolInfrastructureContract,
    dockerEndpoint: string,
    initialAz: string,
  ): Promise<string> {
    let resolvedAz = initialAz;
    const becameActive = await pollUntil(
      async () => {
        const server = await client.getServer(serverId, regionId);
        if (!server) return false;
        if (server.availabilityZone) resolvedAz = server.availabilityZone;
        const status = server.status.toUpperCase();
        if (status === 'ACTIVE') return true;
        if (status === 'ERROR') {
          throw new Error(`OpenStack container host VM ${serverId} entered ERROR state: ${server.fault?.message ?? 'unknown fault'}`);
        }
        return false;
      },
      this.maxWaitMs,
      this.pollIntervalMs,
    );
    if (!becameActive) {
      throw new Error(`OpenStack container host VM ${serverId} timed out waiting to reach ACTIVE state after ${this.maxWaitMs}ms and was cleaned up.`);
    }

    if (!this.clientOverride) {
      const pems = readDockerMtlsClientPems(infra.dockerTlsCaCertPem);
      if (pems.caCertPem && pems.clientCertPem && pems.clientKeyPem) {
        const probeClient = new DockerMtlsClient({ endpoint: dockerEndpoint, ...pems, timeoutMs: 5_000 });
        try {
          const dockerReady = await pollUntil(() => probeClient.ping().catch(() => false), this.maxWaitMs, Math.max(this.pollIntervalMs, 2_000));
          if (!dockerReady) {
            throw new Error(`OpenStack container host VM ${serverId} (${dockerEndpoint}) did not pass Docker mTLS /_ping readiness within ${this.maxWaitMs}ms and was cleaned up.`);
          }
        } finally {
          probeClient.close();
        }
      }
    }
    return resolvedAz;
  }

  private isPortConflictError(error: unknown): boolean {
    if (!error || typeof error !== 'object') return false;
    const r = error as { status?: unknown; statusCode?: unknown; code?: unknown; message?: unknown };
    return (
      r.status === 409 || r.statusCode === 409 ||
      (typeof r.code === 'string' && /conflict|port.?in.?use/i.test(r.code)) ||
      (typeof r.message === 'string' && /\b409\b|PortInUse|currently has device_id|conflict/i.test(r.message))
    );
  }

  private isServerGoneError(error: unknown): boolean {
    if (!error || typeof error !== 'object') return false;
    const r = error as { status?: unknown; statusCode?: unknown; message?: unknown };
    return r.status === 404 || r.statusCode === 404 || (typeof r.message === 'string' && /\b404\b|not\s+found/i.test(r.message));
  }

  private async waitForServerDeleted(client: OpenStackClient, serverId: string, regionId?: string): Promise<void> {
    if (typeof client.getServer !== 'function') return;
    await pollUntil(
      async () => {
        try {
          const server = await client.getServer(serverId, regionId);
          return !server || server.status?.toUpperCase() === 'DELETED';
        } catch (error) {
          return this.isServerGoneError(error) || true;
        }
      },
      Math.min(this.maxWaitMs, 30_000),
      Math.min(Math.max(this.pollIntervalMs, 1), 1_000),
    );
  }

  private async deletePortWithConflictRetry(client: OpenStackClient, portId: string, regionId?: string, maxAttempts = 5): Promise<void> {
    const baseDelayMs = Math.min(Math.max(this.pollIntervalMs, 1), 500);
    let lastError: unknown;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        await client.deletePort(portId, { ignoreNotFound: true, regionId });
        return;
      } catch (error) {
        lastError = error;
        if (this.isServerGoneError(error)) return;
        if (!this.isPortConflictError(error) || attempt >= maxAttempts) throw error;
        await sleep(baseDelayMs * 2 ** (attempt - 1));
      }
    }
    if (lastError) throw lastError;
  }

  async destroyHost(host: ContainerHostRecord): Promise<void> {
    const { client, regionId } = await this.resolveClient(host.cloudWorkspaceId);
    await client.deleteServer(host.instanceId, { ignoreNotFound: true, regionId });
    await this.waitForServerDeleted(client, host.instanceId, regionId);
    if (host.managementFloatingIpId) {
      await client.deleteFloatingIp(host.managementFloatingIpId, { ignoreNotFound: true, regionId }).catch((error) =>
        this.logger.warn(`Best-effort delete of container host management FIP ${host.managementFloatingIpId} failed: ${error instanceof Error ? error.message : String(error)}`),
      );
    } else if (host.managementFloatingIp && typeof client.listFloatingIps === 'function') {
      const fips = await client.listFloatingIps({ portId: host.managementPortId }, regionId).catch(() => []);
      for (const fip of fips.filter((f) => f.floatingIpAddress === host.managementFloatingIp)) {
        await client.deleteFloatingIp(fip.id, { ignoreNotFound: true, regionId }).catch(() => undefined);
      }
    }
    if (host.managementPortId) {
      await this.deletePortWithConflictRetry(client, host.managementPortId, regionId).catch((error) =>
        this.logger.warn(`Best-effort delete of container host management port ${host.managementPortId} failed: ${error instanceof Error ? error.message : String(error)}`),
      );
    }
  }

  async attachPortToHost(instanceId: string, portId: string, cloudWorkspaceId?: string): Promise<AttachedInterfaceResult> {
    const { client, regionId } = await this.resolveClient(cloudWorkspaceId);
    const attached = await client.attachServerInterface(instanceId, portId, regionId);
    return { portId: attached.portId, macAddress: attached.macAddr };
  }

  async detachPortFromHost(instanceId: string, portId: string, cloudWorkspaceId?: string): Promise<void> {
    const { client, regionId } = await this.resolveClient(cloudWorkspaceId);
    await client.detachServerInterface(instanceId, portId, { ignoreNotFound: true, regionId });
  }

  private async runHostMaintenance(host: ContainerHostRecord, command: string): Promise<{ exitCode: number; output: string }> {
    const pems = readDockerMtlsClientPems();
    if (!pems.caCertPem || !pems.clientCertPem || !pems.clientKeyPem) {
      throw new Error('Docker mTLS client credentials are required to execute host maintenance operations.');
    }
    const rawImage = process.env.OPENSTACK_CONTAINER_HELPER_IMAGE?.trim() || 'alpine:3.20';
    const account = host.cloudWorkspaceId ? await this.resolveAccountContext(host.cloudWorkspaceId).catch(() => null) : null;
    const workspaceReg = resolveWorkspaceContainerRegistryConfig(account);
    const pullHost = host.registryPullHost || workspaceReg.pullHost || resolveRegistryPullHost() || undefined;
    const image = rewritePrivateRegistryImageRef(rawImage, { pullHost });
    const registryAuth = buildDockerRegistryAuth(pullHost ? { ...workspaceReg, pullHost } : workspaceReg);
    const docker = new DockerMtlsClient({
      endpoint: host.dockerEndpoint, ...pems,
      timeoutMs: resolveDockerApiTimeoutMs(),
      imageOperationTimeoutMs: resolveDockerImageTimeoutMs(),
      privateRegistryPullHost: host.registryPullHost || resolveRegistryPullHost() || undefined,
    });
    try {
      return await docker.runHostMaintenanceCommand({ image, command: [command], ...(registryAuth ? { registryAuth } : {}) });
    } finally {
      docker.close();
    }
  }

  async prepareIpvlanParentByMac(host: ContainerHostRecord, macAddress: string, mtu?: number): Promise<string> {
    const safeMac = macAddress.trim().toLowerCase();
    if (!/^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/.test(safeMac)) {
      throw new Error(`Invalid MAC address "${macAddress}" for ipvlan parent resolution.`);
    }
    const mtuArg = mtu && Number.isInteger(mtu) ? String(mtu) : '';
    const res = await this.runHostMaintenance(
      host,
      `for i in 1 2 3 4 5 6 7 8 9 10; do DEV=$(chroot /host /usr/local/sbin/cyber-range-prepare-ipvlan-parent.sh '${safeMac}' '${mtuArg}' 2>/dev/null) && [ -n "$DEV" ] && { echo "$DEV"; exit 0; }; sleep 1; done; exit 1`,
    );
    const dev = res.output.split('\n').map((l) => l.trim()).filter(Boolean).pop() ?? '';
    if (res.exitCode !== 0 || !dev) {
      throw new Error(`Failed to resolve ipvlan parent NIC for MAC ${safeMac} on ${host.hostKey}: ${res.output}`);
    }
    return dev;
  }

  async applyParentNetdevGuard(host: ContainerHostRecord, linuxInterfaceName: string, guard: PlannedParentNetdevGuard): Promise<void> {
    const scriptB64 = Buffer.from(guard.renderApplyScript(linuxInterfaceName), 'utf8').toString('base64');
    const res = await this.runHostMaintenance(host, `printf '%s' '${scriptB64}' | base64 -d | chroot /host /usr/sbin/nft -f -`);
    if (res.exitCode !== 0) {
      throw new Error(`Failed to apply parent netdev guard on ${host.hostKey}/${linuxInterfaceName}: ${res.output}`);
    }
  }

  async removeParentNetdevGuard(host: ContainerHostRecord, _linuxInterfaceName: string, guard: PlannedParentNetdevGuard): Promise<void> {
    await this.runHostMaintenance(host, `chroot /host /usr/sbin/nft delete table netdev '${guard.tableName}' 2>/dev/null || true`);
  }

  async applyContainerNetnsNftables(host: ContainerHostRecord, containerPid: number, policy: PlannedContainerNftablesPolicy): Promise<void> {
    if (!Number.isInteger(containerPid) || containerPid <= 1) throw new Error(`Invalid container PID ${containerPid}`);
    const scriptB64 = Buffer.from(policy.applyScript, 'utf8').toString('base64');
    const res = await this.runHostMaintenance(
      host,
      `printf '%s' '${scriptB64}' | base64 -d | chroot /host /usr/bin/nsenter -t ${containerPid} -n /usr/sbin/nft -f -`,
    );
    if (res.exitCode !== 0) {
      throw new Error(`Failed to apply container netns nftables on ${host.hostKey} pid=${containerPid}: ${res.output}`);
    }
  }

  async removeContainerNetnsNftables(host: ContainerHostRecord, containerPid: number, policy: PlannedContainerNftablesPolicy): Promise<void> {
    if (!Number.isInteger(containerPid) || containerPid <= 1) return;
    await this.runHostMaintenance(
      host,
      `chroot /host /usr/bin/nsenter -t ${containerPid} -n /usr/sbin/nft delete table inet '${policy.tableName}' 2>/dev/null || true`,
    );
  }
}
