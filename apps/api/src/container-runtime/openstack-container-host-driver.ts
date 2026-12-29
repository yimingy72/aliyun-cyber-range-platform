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
import type {
  ContainerHostRecord,
  DockerRegistryAuth,
  PlannedContainerNftablesPolicy,
  PlannedParentNetdevGuard,
  PoolInfrastructureContract,
} from './container-runtime.types';
import {
  DockerMtlsClient,
  resolveDockerApiTimeoutMs,
  resolveDockerImageTimeoutMs,
} from './docker-mtls-client';
import {
  assertNoPrivateKeyInCloudInit,
  HostBootstrapTokenService,
} from './host-bootstrap-token.service';
import {
  extractRegistryHostPort,
  resolveConfiguredRegistryPullHost,
  resolveRegistryPullHost,
  rewritePrivateRegistryImageRef,
} from './registry-endpoint';
import {
  buildDockerRegistryAuth,
  resolveWorkspaceContainerRegistryConfig,
} from './container-registry-client';

export function readPemFromEnvOrFile(pemEnvVar: string, pathEnvVar: string): string {
  const inline = process.env[pemEnvVar]?.trim();
  if (inline) return inline.replace(/\\n/g, '\n');
  const filePath = process.env[pathEnvVar]?.trim();
  if (filePath && fs.existsSync(filePath)) {
    return fs.readFileSync(filePath, 'utf8').trim();
  }
  return '';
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
    const caCertPath = path.join(tmpDir, 'ca.crt');
    const caKeyPath = path.join(tmpDir, 'ca.key');
    const srvKeyPath = path.join(tmpDir, 'server.key');
    const srvCsrPath = path.join(tmpDir, 'server.csr');
    const srvCertPath = path.join(tmpDir, 'server.crt');
    const extPath = path.join(tmpDir, 'ext.cnf');
    fs.writeFileSync(caCertPath, input.caCertPem, { mode: 0o600 });
    fs.writeFileSync(caKeyPath, input.caKeyPem, { mode: 0o600 });
    const sanLine = uniqueIps.map((ip) => `IP:${ip}`).join(',');
    fs.writeFileSync(
      extPath,
      [
        'basicConstraints=CA:FALSE',
        'keyUsage=digitalSignature,keyEncipherment',
        'extendedKeyUsage=serverAuth',
        `subjectAltName=${sanLine}`,
      ].join('\n'),
      { mode: 0o600 },
    );
    execFileSync('openssl', ['genrsa', '-out', srvKeyPath, '2048'], { stdio: 'pipe' });
    execFileSync(
      'openssl',
      ['req', '-new', '-key', srvKeyPath, '-subj', `/CN=${input.hostKey.slice(0, 60)}`, '-out', srvCsrPath],
      { stdio: 'pipe' },
    );
    execFileSync(
      'openssl',
      [
        'x509',
        '-req',
        '-in',
        srvCsrPath,
        '-CA',
        caCertPath,
        '-CAkey',
        caKeyPath,
        '-CAcreateserial',
        '-out',
        srvCertPath,
        '-days',
        '365',
        '-sha256',
        '-extfile',
        extPath,
      ],
      { stdio: 'pipe' },
    );
    return {
      serverCertPem: fs.readFileSync(srvCertPath, 'utf8'),
      serverKeyPem: fs.readFileSync(srvKeyPath, 'utf8'),
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

const DEFAULT_SERVER_ACTIVE_POLL_INTERVAL_MS = 2_000;
const DEFAULT_SERVER_ACTIVE_MAX_WAIT_MS = 300_000;
const DEFAULT_MGMT_NETWORK_NAME = 'cr-chost-mgmt-net';
const DEFAULT_MGMT_SUBNET_NAME = 'cr-chost-mgmt-subnet';
const DEFAULT_MGMT_SG_NAME = 'cr-chost-mgmt-sg';
const DEFAULT_MGMT_ROUTER_NAME = 'cr-chost-mgmt-router';
const DEFAULT_MGMT_SUBNET_CIDR = '10.90.0.0/24';
const MAX_FLAVOR_SUMMARY_ITEMS = 12;

export async function resolveOpenStackFlavorRef(
  client: Pick<OpenStackClient, 'listFlavors'>,
  input: {
    flavorId?: string;
    flavorName?: string;
    fallbackFlavorId?: string;
    fallbackFlavorName?: string;
    regionId?: string;
  },
): Promise<string> {
  const explicitRequestId = input.flavorId?.trim();
  if (explicitRequestId) {
    return explicitRequestId;
  }

  const requestedFromRequest = input.flavorName?.trim();
  if (!requestedFromRequest) {
    const explicitFallbackId = input.fallbackFlavorId?.trim();
    if (explicitFallbackId) {
      return explicitFallbackId;
    }
  }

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
  const exactById = flavors.find((flavor) => flavor.id?.trim() === requested);
  if (exactById?.id?.trim()) {
    return exactById.id.trim();
  }
  const exactByName = flavors.find((flavor) => flavor.name?.trim() === requested);
  if (exactByName?.id?.trim()) {
    return exactByName.id.trim();
  }

  const summaryItems = flavors
    .slice(0, MAX_FLAVOR_SUMMARY_ITEMS)
    .map((flavor) => `${flavor.name || '<unnamed>'} (${flavor.id || '<no-id>'})`);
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

export function resolveContainerHostBootTimeoutMs(
  override?: number,
  env: NodeJS.ProcessEnv = process.env,
): number {
  if (typeof override === 'number' && Number.isFinite(override) && override > 0) {
    return Math.trunc(override);
  }
  const parsed = Number.parseInt(env.OPENSTACK_CONTAINER_HOST_BOOT_TIMEOUT_MS ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_SERVER_ACTIVE_MAX_WAIT_MS;
}

export function mergeWorkspaceContainerHostInfrastructure(
  baseInfra: PoolInfrastructureContract | undefined,
  account: Pick<SystemCloudAccountContext, 'providerConfig' | 'defaultZoneId'> & {
    provider?: string;
    accountUid?: string | null;
  },
  env: NodeJS.ProcessEnv = process.env,
): {
  infrastructure: PoolInfrastructureContract;
  privateRegistryPullHost?: string;
  registryProject?: string;
  registryAuth?: DockerRegistryAuth;
} {
  const poolCfg: OpenStackContainerHostPoolConfig | undefined = account.providerConfig?.containerHostPool;
  const workspaceRegistry = resolveWorkspaceContainerRegistryConfig(
    {
      provider: account.provider ?? 'openstack',
      accountUid: account.accountUid,
      providerConfig: account.providerConfig,
    },
    env,
  );
  const dockerTlsCaCertPem =
    baseInfra?.dockerTlsCaCertPem?.trim() ||
    readPemFromEnvOrFile('OPENSTACK_DOCKER_CA_CERT_PEM', 'OPENSTACK_DOCKER_CA_CERT_PATH');
  const envRegistryCaCertPem = readPemFromEnvOrFile(
    'OPENSTACK_PRIVATE_REGISTRY_CA_CERT_PEM',
    'OPENSTACK_PRIVATE_REGISTRY_CA_CERT_PATH',
  );
  const envControlPlaneCidrs = (env.OPENSTACK_CONTAINER_CONTROL_PLANE_CIDRS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const envPlatformSourceCidrs = (env.OPENSTACK_CONTAINER_PLATFORM_SOURCE_CIDRS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const envExternalPlatformMode =
    env.OPENSTACK_CONTAINER_EXTERNAL_PLATFORM_MODE === 'true' ||
    env.OPENSTACK_CONTAINER_EXTERNAL_PLATFORM_MODE === '1';
  const dockerMtu =
    baseInfra?.dockerMtu ??
    (Number.parseInt(env.OPENSTACK_CONTAINER_DOCKER_MTU ?? '1450', 10) || 1450);

  const privateRegistryPullHost =
    (workspaceRegistry.source === 'workspace' && workspaceRegistry.pullHost) ||
    poolCfg?.registryPullHost?.trim() ||
    baseInfra?.privateRegistryEndpoint?.trim() ||
    (workspaceRegistry.pullHost || undefined) ||
    resolveConfiguredRegistryPullHost(env) ||
    env.OPENSTACK_CONTAINER_REGISTRY_ENDPOINT?.trim() ||
    undefined;

  const resolvedRegistryCaCertPem =
    (workspaceRegistry.source === 'workspace' && workspaceRegistry.caCertPem) ||
    poolCfg?.registryCaCertPem?.trim() ||
    baseInfra?.privateRegistryCaCertPem?.trim() ||
    workspaceRegistry.caCertPem ||
    envRegistryCaCertPem ||
    undefined;

  const privateRegistryInsecure =
    workspaceRegistry.source === 'workspace'
      ? workspaceRegistry.insecureSkipVerify
      : Boolean(baseInfra?.privateRegistryInsecure);

  const registryAuth = buildDockerRegistryAuth(
    privateRegistryPullHost
      ? { ...workspaceRegistry, pullHost: privateRegistryPullHost }
      : workspaceRegistry,
  );

  const platformSourceCidrs =
    poolCfg?.platformSourceCidrs?.length
      ? poolCfg.platformSourceCidrs
      : baseInfra?.platformSourceCidrs?.length
        ? baseInfra.platformSourceCidrs
        : envPlatformSourceCidrs.length
          ? envPlatformSourceCidrs
          : undefined;

  const controlPlaneCidrs =
    poolCfg?.controlPlaneCidrs?.length
      ? poolCfg.controlPlaneCidrs
      : baseInfra?.controlPlaneCidrs?.length
        ? baseInfra.controlPlaneCidrs
        : envControlPlaneCidrs;

  const externalPlatformMode =
    poolCfg?.externalPlatformMode ?? baseInfra?.externalPlatformMode ?? envExternalPlatformMode;

  const infrastructure: PoolInfrastructureContract = {
    poolId: baseInfra?.poolId || env.OPENSTACK_CONTAINER_POOL_ID?.trim() || 'default-pool',
    resourceNamePrefix:
      baseInfra?.resourceNamePrefix || env.OPENSTACK_CONTAINER_RESOURCE_PREFIX?.trim() || 'cr-chost',
    managementNetworkId:
      poolCfg?.managementNetworkId?.trim() ||
      baseInfra?.managementNetworkId?.trim() ||
      env.OPENSTACK_CONTAINER_MGMT_NETWORK_ID?.trim() ||
      '',
    managementSubnetId:
      poolCfg?.managementSubnetId?.trim() ||
      baseInfra?.managementSubnetId?.trim() ||
      env.OPENSTACK_CONTAINER_MGMT_SUBNET_ID?.trim() ||
      '',
    managementSubnetCidr:
      poolCfg?.managementSubnetCidr?.trim() ||
      baseInfra?.managementSubnetCidr?.trim() ||
      env.OPENSTACK_CONTAINER_MGMT_SUBNET_CIDR?.trim() ||
      DEFAULT_MGMT_SUBNET_CIDR,
    managementSecurityGroupId:
      poolCfg?.managementSecurityGroupId?.trim() ||
      baseInfra?.managementSecurityGroupId?.trim() ||
      env.OPENSTACK_CONTAINER_MGMT_SG_ID?.trim() ||
      '',
    ...(baseInfra?.keypairName !== undefined ? { keypairName: baseInfra.keypairName } : {}),
    ...(baseInfra?.serverGroupId !== undefined ? { serverGroupId: baseInfra.serverGroupId } : {}),
    ...(baseInfra?.serverGroupPolicy ? { serverGroupPolicy: baseInfra.serverGroupPolicy } : {}),
    dockerTlsPort:
      baseInfra?.dockerTlsPort ||
      (Number.parseInt(env.OPENSTACK_DOCKER_TLS_PORT ?? '2376', 10) || 2376),
    dockerMtu,
    controlPlaneCidrs,
    bootstrapEndpointUrl:
      poolCfg?.bootstrapEndpointUrl?.trim() ||
      baseInfra?.bootstrapEndpointUrl?.trim() ||
      env.OPENSTACK_CONTAINER_BOOTSTRAP_URL?.trim() ||
      '',
    dockerTlsCaCertPem,
    ...(baseInfra?.singleContainerProxyPortMin !== undefined
      ? { singleContainerProxyPortMin: baseInfra.singleContainerProxyPortMin }
      : {}),
    ...(baseInfra?.singleContainerProxyPortMax !== undefined
      ? { singleContainerProxyPortMax: baseInfra.singleContainerProxyPortMax }
      : {}),
    ...(baseInfra?.singleContainerTcpForwardPortMin !== undefined
      ? { singleContainerTcpForwardPortMin: baseInfra.singleContainerTcpForwardPortMin }
      : {}),
    ...(baseInfra?.singleContainerTcpForwardPortMax !== undefined
      ? { singleContainerTcpForwardPortMax: baseInfra.singleContainerTcpForwardPortMax }
      : {}),
    goldenImageId:
      poolCfg?.goldenImageId?.trim() ||
      baseInfra?.goldenImageId?.trim() ||
      env.OPENSTACK_CONTAINER_GOLDEN_IMAGE_ID?.trim() ||
      undefined,
    flavorId: baseInfra?.flavorId?.trim() || env.OPENSTACK_CONTAINER_FLAVOR_ID?.trim() || undefined,
    flavorName:
      poolCfg?.flavorName?.trim() ||
      baseInfra?.flavorName?.trim() ||
      env.OPENSTACK_CONTAINER_FLAVOR_NAME?.trim() ||
      'cr.2c4g',
    availabilityZone:
      poolCfg?.availabilityZone?.trim() ||
      baseInfra?.availabilityZone?.trim() ||
      env.OPENSTACK_CONTAINER_AVAILABILITY_ZONE?.trim() ||
      account.defaultZoneId?.trim() ||
      undefined,
    externalPlatformMode,
    externalNetworkId:
      baseInfra?.externalNetworkId?.trim() ||
      account.providerConfig?.externalNetworkId?.trim() ||
      env.OPENSTACK_CONTAINER_EXTERNAL_NETWORK_ID?.trim() ||
      undefined,
    ...(platformSourceCidrs?.length ? { platformSourceCidrs } : {}),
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

export interface RealOpenStackContainerHostDriverOptions {
  pollIntervalMs?: number;
  maxWaitMs?: number;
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
  const indentedCa = input.dockerTlsCaCertPem
    .trim()
    .split('\n')
    .map((line) => `      ${line}`)
    .join('\n');
  const forbiddenCidrs = [
    '169.254.169.254/32',
    ...(input.managementSubnetCidr ? [input.managementSubnetCidr] : []),
    ...(input.controlPlaneCidrs ?? []),
  ].filter(Boolean);
  const uniqueForbidden = [...new Set(forbiddenCidrs)];
  const bootstrapScript = [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    'source /run/cyber-range-bootstrap.env',
    'trap "shred -u /run/cyber-range-bootstrap.env 2>/dev/null || rm -f /run/cyber-range-bootstrap.env" EXIT',
    'modprobe overlay || true',
    'modprobe br_netfilter || true',
    'modprobe ipvlan || true',
    'MGMT_IFACE="$(ip -4 route show default | awk \'NR==1 {print $5}\')"',
    '[ -n "$MGMT_IFACE" ] || MGMT_IFACE="$(ip -4 -o addr show scope global | awk \'NR==1 {print $2}\')"',
    'MGMT_IP="$(ip -4 -o addr show dev "$MGMT_IFACE" scope global | awk \'NR==1 {split($4,a,"/"); print a[1]}\')"',
    'MGMT_MAC="$(tr \'[:upper:]\' \'[:lower:]\' <"/sys/class/net/$MGMT_IFACE/address")"',
    'mkdir -p /etc/cyber-range /etc/systemd/network /etc/cloud/cloud.cfg.d /etc/docker /etc/docker/tls',
    'chmod 0700 /etc/docker/tls',
    'printf "%s\\n" "$MGMT_MAC" >/etc/cyber-range/mgmt-interface.mac',
    'printf "%s\\n" "$MGMT_IFACE" >/etc/cyber-range/mgmt-interface.name',
    'cat >/etc/systemd/network/90-cyber-range-no-dhcp-hotplug.network <<NETEOF',
    '[Match]',
    'MACAddress=!$MGMT_MAC',
    'Name=en* eth*',
    'Type=ether',
    'Kind=!*',
    '[Network]',
    'DHCP=no',
    'IPv6AcceptRA=no',
    'LinkLocalAddressing=no',
    'ConfigureWithoutCarrier=yes',
    'NETEOF',
    'networkctl reload >/dev/null 2>&1 || true',
    'if ! findmnt -n -o FSTYPE,OPTIONS /var/lib/docker 2>/dev/null | grep -qE "xfs.*(pquota|prjquota)"; then',
    '  mkdir -p /var/lib/docker',
    '  if [ -b /dev/vdb ]; then',
    '    blkid /dev/vdb >/dev/null 2>&1 || mkfs.xfs -f -n ftype=1 /dev/vdb',
    '    mount -o defaults,pquota /dev/vdb /var/lib/docker',
    '  else',
    '    if [ ! -f /var/lib/cyber-range-docker-xfs.img ]; then',
    '      truncate -s 8G /var/lib/cyber-range-docker-xfs.img',
    '      mkfs.xfs -f -n ftype=1 /var/lib/cyber-range-docker-xfs.img',
    '    fi',
    '    mount -o loop,pquota /var/lib/cyber-range-docker-xfs.img /var/lib/docker',
    '  fi',
    'fi',
    'nft -f /etc/nftables.d/cyber-range-isolation.nft || true',
    'CURL_CA="/etc/docker/tls/ca.pem"',
    '[ -f /usr/local/share/ca-certificates/cyber-range-platform-ca.crt ] && CURL_CA="/usr/local/share/ca-certificates/cyber-range-platform-ca.crt"',
    'RESP_FILE="/run/cyber-range-tls-bundle.json"',
    'umask 077',
    'for attempt in 1 2 3 4 5 6 7 8 9 10 11 12; do',
    '  if curl -fsS --connect-timeout 15 --max-time 30 --cacert "$CURL_CA" -H "Content-Type: application/json" -d "{\\"token\\":\\"$BOOTSTRAP_TOKEN\\",\\"poolId\\":\\"$BOOTSTRAP_POOL_ID\\",\\"hostKey\\":\\"$BOOTSTRAP_HOST_KEY\\"}" "$BOOTSTRAP_ENDPOINT_URL" >"$RESP_FILE"; then break; fi',
    '  sleep $(( attempt <= 4 ? attempt * 2 : 10 ))',
    'done',
    'jq -er ".serverCertPem" "$RESP_FILE" >/etc/docker/tls/server-cert.pem',
    'jq -er ".serverKeyPem" "$RESP_FILE" >/etc/docker/tls/server-key.pem',
    'chmod 0644 /etc/docker/tls/server-cert.pem',
    'chmod 0600 /etc/docker/tls/server-key.pem',
    'shred -u "$RESP_FILE" 2>/dev/null || rm -f "$RESP_FILE"',
    'USERNS_JSON=""',
    'if [ "${DOCKER_USERNS_REMAP:-false}" = "true" ]; then USERNS_JSON="\\"userns-remap\\": \\"default\\","; fi',
    'INSECURE_REG_JSON=""',
    'if [ -n "${DOCKER_INSECURE_REGISTRY:-}" ]; then INSECURE_REG_JSON="\\"insecure-registries\\": [\\"${DOCKER_INSECURE_REGISTRY}\\"],"; fi',
    'cat >/etc/docker/daemon.json <<DEOF',
    '{',
    '  "data-root": "/var/lib/docker",',
    '  "storage-driver": "overlay2",',
    '  "mtu": ${DOCKER_MTU:-1450},',
    '  $USERNS_JSON',
    '  $INSECURE_REG_JSON',
    '  "hosts": ["unix:///var/run/docker.sock", "tcp://$MGMT_IP:${DOCKER_TLS_PORT:-2376}"],',
    '  "tls": true,',
    '  "tlsverify": true,',
    '  "tlscacert": "/etc/docker/tls/ca.pem",',
    '  "tlscert": "/etc/docker/tls/server-cert.pem",',
    '  "tlskey": "/etc/docker/tls/server-key.pem",',
    '  "icc": false,',
    '  "live-restore": true',
    '}',
    'DEOF',
    'systemctl stop docker.socket >/dev/null 2>&1 || true',
    'systemctl disable docker.socket >/dev/null 2>&1 || true',
    'systemctl daemon-reload',
    'systemctl enable containerd docker >/dev/null 2>&1 || true',
    'systemctl restart containerd',
    'systemctl restart docker',
  ]
    .map((line) => `      ${line}`)
    .join('\n');
  const nftLines = [
    'table inet cyber_range_isolation',
    'flush table inet cyber_range_isolation',
    'table inet cyber_range_isolation {',
    '  set forbidden_targets {',
    '    type ipv4_addr',
    '    flags interval',
    '    auto-merge',
    `    elements = { ${uniqueForbidden.join(', ')} }`,
    '  }',
    '  chain container_forward_guard {',
    '    type filter hook forward priority -50; policy accept;',
    '    ct status dnat ct state established,related accept',
    '    ip daddr @forbidden_targets drop',
    '  }',
    '  chain container_input_guard {',
    '    type filter hook input priority -50; policy accept;',
    `    iifname { "docker*", "br-*" } tcp dport { 22, ${input.dockerTlsPort} } drop`,
    '    iifname { "docker*", "br-*" } ip daddr @forbidden_targets drop',
    '  }',
    '}',
  ]
    .map((line) => `      ${line}`)
    .join('\n');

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
  const lines = [
    '#cloud-config',
    'write_files:',
    '  - path: /etc/docker/tls/ca.pem',
    '    permissions: "0644"',
    '    content: |',
    indentedCa,
    '  - path: /etc/docker/certs.d/ca.pem',
    '    permissions: "0644"',
    '    content: |',
    indentedCa,
    '  - path: /etc/systemd/system/docker.service.d/override.conf',
    '    permissions: "0644"',
    '    content: |',
    '      [Service]',
    '      ExecStart=',
    '      ExecStart=/usr/bin/dockerd --containerd=/run/containerd/containerd.sock',
    '  - path: /etc/nftables.d/cyber-range-isolation.nft',
    '    permissions: "0644"',
    '    content: |',
    nftLines,
    '  - path: /usr/local/bin/cyber-range-bootstrap-docker-tls.sh',
    '    permissions: "0755"',
    '    content: |',
    bootstrapScript,
    '  - path: /run/cyber-range-bootstrap.env',
    '    permissions: "0600"',
    '    content: |',
    `      BOOTSTRAP_ENDPOINT_URL="${input.bootstrapEndpointUrl}"`,
    `      BOOTSTRAP_POOL_ID="${input.poolId}"`,
    `      BOOTSTRAP_HOST_KEY="${input.hostKey}"`,
    `      BOOTSTRAP_TOKEN="${input.bootstrapToken}"`,
    `      DOCKER_TLS_PORT="${input.dockerTlsPort}"`,
    `      DOCKER_MTU="${input.dockerMtu}"`,
    `      DOCKER_USERNS_REMAP="${input.usernsRemapRequired ? 'true' : 'false'}"`,
    ...(input.privateRegistryInsecure && safeRegistryEndpoint
      ? [`      DOCKER_INSECURE_REGISTRY="${safeRegistryEndpoint}"`]
      : []),
  ];
  const runcmd: string[] = [];
  if (input.privateRegistryCaCertPem?.trim()) {
    const indentedRegCa = input.privateRegistryCaCertPem
      .trim()
      .split('\n')
      .map((line) => `      ${line}`)
      .join('\n');
    lines.push(
      '  - path: /usr/local/share/ca-certificates/cyber-range-registry-ca.crt',
      '    permissions: "0644"',
      '    content: |',
      indentedRegCa,
    );
    if (safeRegistryEndpoint) {
      lines.push(
        `  - path: /etc/docker/certs.d/${safeRegistryEndpoint}/ca.crt`,
        '    permissions: "0644"',
        '    content: |',
        indentedRegCa,
      );
    }
    runcmd.push('  - [ "update-ca-certificates" ]');
  }
  runcmd.push('  - [ "/usr/local/bin/cyber-range-bootstrap-docker-tls.sh" ]');
  lines.push('runcmd:', ...runcmd, '');
  return lines.join('\n');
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
      return this.systemConfig.runInWorkspace(cloudWorkspaceId.trim(), () =>
        this.systemConfig!.getExecutionAccountContext(),
      );
    }
    return this.systemConfig.getExecutionAccountContext();
  }

  async resolveWorkspaceRuntimeConfig(
    cloudWorkspaceId?: string,
    baseInfrastructure?: PoolInfrastructureContract,
  ): Promise<
    | {
        infrastructure?: PoolInfrastructureContract;
        privateRegistryPullHost?: string;
        registryProject?: string;
        registryAuth?: DockerRegistryAuth;
      }
    | undefined
  > {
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
    if (this.clientOverride) {
      return { client: await this.clientOverride() };
    }
    if (!this.systemConfig) {
      throw new Error('SystemConfigService is required for OpenStack container host provisioning.');
    }
    const account = await this.resolveAccountContext(cloudWorkspaceId);
    if (!account) {
      throw new Error('OpenStack account context is unavailable for container host provisioning.');
    }
    if (account.provider !== 'openstack') {
      throw new Error(`Container host driver requires an OpenStack account context (got ${account.provider}).`);
    }
    return {
      client: createOpenStackClient(account),
      regionId: account.defaultRegion,
      account,
    };
  }

  private hasIngressTcpRule(
    rules: Array<Record<string, unknown>>,
    cidr: string,
    minPort: number,
    maxPort: number,
  ): boolean {
    const normalizedCidr = cidr.trim().toLowerCase();
    return rules.some((rule) => {
      const direction = String(rule.direction ?? '').trim().toLowerCase();
      const protocol = String(rule.protocol ?? '').trim().toLowerCase();
      const remoteIp = String(rule.remote_ip_prefix ?? rule.remoteIpPrefix ?? '').trim().toLowerCase();
      const rawMin = rule.port_range_min ?? rule.portRangeMin;
      const rawMax = rule.port_range_max ?? rule.portRangeMax;
      const ruleMin = typeof rawMin === 'number' ? rawMin : Number(rawMin);
      const ruleMax = typeof rawMax === 'number' ? rawMax : Number(rawMax);
      return (
        direction === 'ingress' &&
        protocol === 'tcp' &&
        remoteIp === normalizedCidr &&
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
    const dockerPort = infra.dockerTlsPort || 2376;
    const proxyMin = infra.singleContainerProxyPortMin ?? 30000;
    const proxyMax = infra.singleContainerProxyPortMax ?? 44999;

    for (const cidr of allowedCidrs) {
      const ethertype: 'IPv4' | 'IPv6' = cidr.includes(':') ? 'IPv6' : 'IPv4';
      if (!this.hasIngressTcpRule(existingRules, cidr, dockerPort, dockerPort)) {
        await client.createSecurityGroupRule(
          {
            securityGroupId: sg.id,
            direction: 'ingress',
            ethertype,
            protocol: 'tcp',
            portRangeMin: dockerPort,
            portRangeMax: dockerPort,
            remoteIpPrefix: cidr,
            description: 'Cyber Range Docker mTLS API',
          },
          regionId,
        );
      }
      if (!this.hasIngressTcpRule(existingRules, cidr, proxyMin, proxyMax)) {
        await client.createSecurityGroupRule(
          {
            securityGroupId: sg.id,
            direction: 'ingress',
            ethertype,
            protocol: 'tcp',
            portRangeMin: proxyMin,
            portRangeMax: proxyMax,
            remoteIpPrefix: cidr,
            description: 'Cyber Range single-container HTTP proxy ports',
          },
          regionId,
        );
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
    const lockKey = `${cloudWorkspaceId?.trim() || account?.cloudAccountContextId?.trim() || account?.accountUid?.trim() || '__default__'}::${regionId?.trim() || account?.defaultRegion?.trim() || '__default__'}`;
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
        managementSecurityGroupId:
          rawInfra.managementSecurityGroupId?.trim() || shared.managementSecurityGroupId,
      };
    }

    const task = this.ensureContainerHostInfrastructureUnlocked(client, rawInfra, account, regionId);
    this.pendingInfraInitByKey.set(lockKey, task);
    try {
      const resolved = await task;
      return { ...resolved };
    } finally {
      if (this.pendingInfraInitByKey.get(lockKey) === task) {
        this.pendingInfraInitByKey.delete(lockKey);
      }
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

    // 1. Auto-discover golden image if omitted
    if (!infra.goldenImageId?.trim() && typeof client.listImages === 'function') {
      const images = await client.listImages({ status: 'active' }, regionId);
      const byRole = images.find((img) => {
        const roleProp = String(img.properties?.cyber_range_role ?? '').trim().toLowerCase();
        const hasTag = Array.isArray(img.tags) && img.tags.some((t) => t.trim().toLowerCase() === 'cyber_range_role=container_host');
        return roleProp === 'container_host' || hasTag;
      });
      const byName = images.find((img) => /container[-_ ]?host/i.test(img.name ?? ''));
      const matched = byRole ?? byName;
      if (matched?.id) {
        infra.goldenImageId = matched.id;
      }
    }

    // 2. Auto-discover externalNetworkId when externalPlatformMode is enabled
    if (infra.externalPlatformMode === true && !infra.externalNetworkId?.trim()) {
      if (account?.providerConfig?.externalNetworkId?.trim()) {
        infra.externalNetworkId = account.providerConfig.externalNetworkId.trim();
      } else if (typeof client.listExternalNetworks === 'function') {
        const extNets = await client.listExternalNetworks(regionId);
        if (extNets[0]?.id) {
          infra.externalNetworkId = extNets[0].id;
        }
      }
    }

    // 3. Auto-discover or idempotently create management network
    if (!infra.managementNetworkId?.trim() && typeof client.listNetworks === 'function') {
      const networks = await client.listNetworks({}, regionId);
      const matchedNet =
        networks.find((n) => n.name === `${prefix}-mgmt-net` || n.name === DEFAULT_MGMT_NETWORK_NAME) ??
        networks.find((n) => (n.name ?? '').toLowerCase().includes(DEFAULT_MGMT_NETWORK_NAME));
      if (matchedNet?.id) {
        infra.managementNetworkId = matchedNet.id;
      } else if (typeof client.createNetwork === 'function') {
        const createdNet = await client.createNetwork(
          {
            name: DEFAULT_MGMT_NETWORK_NAME,
            description: 'Cyber Range container host management network (auto-provisioned)',
          },
          regionId,
        );
        infra.managementNetworkId = createdNet.id;
      }
    }

    // 4. Auto-discover or idempotently create management subnet
    if (infra.managementNetworkId?.trim() && !infra.managementSubnetId?.trim() && typeof client.listSubnets === 'function') {
      const subnets = await client.listSubnets({ network_id: infra.managementNetworkId.trim() }, regionId);
      const matchedSubnet =
        subnets.find((s) => s.name === `${prefix}-mgmt-subnet` || s.name === DEFAULT_MGMT_SUBNET_NAME) ??
        subnets.find((s) => (s.name ?? '').toLowerCase().includes(DEFAULT_MGMT_SUBNET_NAME)) ??
        subnets.find((s) => s.ipVersion === 4) ??
        subnets[0];
      if (matchedSubnet?.id) {
        infra.managementSubnetId = matchedSubnet.id;
        if (matchedSubnet.cidr) {
          infra.managementSubnetCidr = matchedSubnet.cidr;
        }
      } else if (typeof client.createSubnet === 'function') {
        const cidr = infra.managementSubnetCidr?.trim() || DEFAULT_MGMT_SUBNET_CIDR;
        const createdSubnet = await client.createSubnet(
          {
            name: DEFAULT_MGMT_SUBNET_NAME,
            networkId: infra.managementNetworkId.trim(),
            cidr,
            ipVersion: 4,
            enableDhcp: true,
            dnsNameservers: account?.providerConfig?.dnsNameservers?.length
              ? account.providerConfig.dnsNameservers
              : ['223.5.5.5', '114.114.114.114'],
            description: 'Cyber Range container host management subnet (auto-provisioned)',
          },
          regionId,
        );
        infra.managementSubnetId = createdSubnet.id;
        infra.managementSubnetCidr = createdSubnet.cidr || cidr;
      }
    }

    // 4b. Ensure external router attachment when externalPlatformMode is enabled (covers both newly created and pre-existing unattached subnets)
    if (
      infra.externalPlatformMode === true &&
      infra.externalNetworkId?.trim() &&
      infra.managementSubnetId?.trim() &&
      typeof client.listRouters === 'function' &&
      typeof client.createRouter === 'function' &&
      typeof client.addRouterInterface === 'function'
    ) {
      const routers = await client.listRouters({}, regionId).catch(() => []);
      const externalRouters = routers.filter(
        (r) =>
          r.name === DEFAULT_MGMT_ROUTER_NAME ||
          r.externalGatewayInfo?.networkId === infra.externalNetworkId!.trim(),
      );
      let alreadyAttached = false;
      if (
        externalRouters.length > 0 &&
        infra.managementNetworkId?.trim() &&
        typeof client.listPorts === 'function'
      ) {
        const ports = await client
          .listPorts({ network_id: infra.managementNetworkId.trim() }, regionId)
          .catch(() => []);
        const extRouterIds = new Set(externalRouters.map((r) => r.id));
        alreadyAttached = ports.some(
          (port) =>
            Boolean(port.deviceId && extRouterIds.has(port.deviceId)) &&
            port.fixedIps.some((ip) => ip.subnetId === infra.managementSubnetId!.trim()),
        );
      }
      if (!alreadyAttached) {
        let router =
          routers.find((r) => r.name === DEFAULT_MGMT_ROUTER_NAME) ??
          routers.find((r) => r.externalGatewayInfo?.networkId === infra.externalNetworkId!.trim());
        if (!router) {
          router = await client.createRouter(
            {
              name: DEFAULT_MGMT_ROUTER_NAME,
              externalNetworkId: infra.externalNetworkId.trim(),
              description: 'Cyber Range container host management router (auto-provisioned)',
            },
            regionId,
          );
        }
        await client.addRouterInterface(router.id, { subnetId: infra.managementSubnetId.trim() }, regionId).catch((err) => {
          const msg = err instanceof Error ? err.message : String(err);
          if (!/already has a port on subnet|already associated|409|400/i.test(msg)) {
            this.logger.warn(
              `Failed to attach management subnet ${infra.managementSubnetId} to router ${router.id}: ${msg}`,
            );
          }
        });
      }
    }

    // 5. Auto-discover or idempotently create management security group (strictly restricted to allowed CIDRs)
    if (!infra.managementSecurityGroupId?.trim() && typeof client.listSecurityGroups === 'function') {
      const allowedCidrs = (
        infra.platformSourceCidrs?.length ? infra.platformSourceCidrs : infra.controlPlaneCidrs
      )
        .map((c) => c.trim())
        .filter(Boolean);
      const groups = await client.listSecurityGroups({}, regionId);
      const matchedSg =
        groups.find((sg) => sg.name === `${prefix}-mgmt-sg` || sg.name === DEFAULT_MGMT_SG_NAME) ??
        groups.find((sg) => (sg.name ?? '').toLowerCase().includes(DEFAULT_MGMT_SG_NAME));
      if (matchedSg?.id) {
        if (allowedCidrs.some((cidr) => isWildcardCidr(cidr))) {
          throw new Error(
            '容器宿主机管理安全组（cr-chost-mgmt-sg）的 platformSourceCidrs / controlPlaneCidrs 严禁包含 /0 通配网段。',
          );
        }
        if (allowedCidrs.length > 0) {
          await this.ensureManagementSecurityGroupRules(client, matchedSg, infra, allowedCidrs, regionId);
        }
        infra.managementSecurityGroupId = matchedSg.id;
      } else if (typeof client.createSecurityGroup === 'function') {
        if (allowedCidrs.length === 0 || allowedCidrs.some((cidr) => isWildcardCidr(cidr))) {
          throw new Error(
            '自动创建容器宿主机管理安全组（cr-chost-mgmt-sg）需要配置非通配符的 platformSourceCidrs 或 controlPlaneCidrs，严禁放行 /0 通配网段（如 0.0.0.0/0 或 ::/0）。',
          );
        }
        const createdSg = await client.createSecurityGroup(
          {
            name: DEFAULT_MGMT_SG_NAME,
            description: 'Cyber Range container host management security group (auto-provisioned)',
          },
          regionId,
        );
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

  async provisionWarmHost(request: ProvisionWarmHostRequest): Promise<ContainerHostRecord> {
    const { client, regionId, account } = await this.resolveClient(request.cloudWorkspaceId);
    const mergedInfra =
      account && account.provider === 'openstack'
        ? mergeWorkspaceContainerHostInfrastructure(request.infrastructure, account).infrastructure
        : request.infrastructure;
    if (!mergedInfra) {
      throw new Error('PoolInfrastructureContract is required to provision a real OpenStack container host VM.');
    }

    const infra = await this.ensureContainerHostInfrastructure(
      client,
      mergedInfra,
      account,
      regionId,
      request.cloudWorkspaceId,
    );

    if (!infra.goldenImageId?.trim()) {
      throw new Error('PoolInfrastructureContract.goldenImageId is required to boot a container host VM.');
    }
    const configuredFlavor =
      request.flavorId?.trim() ||
      request.flavorName?.trim() ||
      infra.flavorId?.trim() ||
      infra.flavorName?.trim();
    if (!configuredFlavor) {
      throw new Error('PoolInfrastructureContract.flavorId or flavorName is required to boot a container host VM.');
    }
    if (!infra.managementNetworkId?.trim() || !infra.managementSubnetId?.trim() || !infra.managementSecurityGroupId?.trim()) {
      throw new Error(
        '容器宿主机管理网络（managementNetworkId / managementSubnetId / managementSecurityGroupId）未配置且自动探测失败。',
      );
    }

    const externalPlatformMode = infra.externalPlatformMode === true;
    const configuredCidrs = [
      ...(infra.platformSourceCidrs ?? []),
      ...(infra.controlPlaneCidrs ?? []),
    ]
      .map((c) => c.trim())
      .filter(Boolean);
    if (configuredCidrs.some((cidr) => isWildcardCidr(cidr))) {
      throw new Error(
        'Container host pool forbids /0 wildcard CIDRs on platformSourceCidrs/controlPlaneCidrs (e.g. 0.0.0.0/0, 10.0.0.0/0, ::/0).',
      );
    }
    if (externalPlatformMode) {
      if (!infra.externalNetworkId?.trim()) {
        throw new Error('PoolInfrastructureContract.externalNetworkId is required when externalPlatformMode is enabled.');
      }
      const allowedCidrs = infra.platformSourceCidrs?.length ? infra.platformSourceCidrs : infra.controlPlaneCidrs;
      if (!allowedCidrs?.length || allowedCidrs.some((cidr) => !cidr.trim() || isWildcardCidr(cidr))) {
        throw new Error(
          'Separated-deployment mode forbids /0 wildcard CIDRs on Docker mTLS (2376); configure explicit platformSourceCidrs/controlPlaneCidrs (e.g. x.x.x.x/32).',
        );
      }
    }

    const flavorRef = await resolveOpenStackFlavorRef(client, {
      flavorId: request.flavorId,
      flavorName: request.flavorName,
      fallbackFlavorId: infra.flavorId,
      fallbackFlavorName: infra.flavorName,
      regionId,
    });

    const mgmtPort = await client.createPort(
      {
        name: `${infra.resourceNamePrefix}-${request.hostKey}-mgmt`.slice(0, 64),
        networkId: infra.managementNetworkId,
        subnetId: infra.managementSubnetId,
        securityGroups: [infra.managementSecurityGroupId],
        description: `ContainerHostPool=${request.poolId} HostKey=${request.hostKey} Role=${request.role}`,
      },
      regionId,
    );

    const managementIp = mgmtPort.fixedIps[0]?.ipAddress ?? '';
    if (!managementIp) {
      await client.deletePort(mgmtPort.id, { ignoreNotFound: true, regionId }).catch(() => undefined);
      throw new Error(`Neutron management port ${mgmtPort.id} did not allocate an IPv4 address.`);
    }

    let managementFloatingIp: string | null = null;
    let managementFloatingIpId: string | null = null;
    if (externalPlatformMode) {
      try {
        const fip = await client.createFloatingIp(
          {
            floatingNetworkId: infra.externalNetworkId!.trim(),
            portId: mgmtPort.id,
            fixedIpAddress: managementIp,
            description: `ContainerHostPool=${request.poolId} HostKey=${request.hostKey} ExternalPlatformManagement`,
          },
          regionId,
        );
        managementFloatingIp = fip.floatingIpAddress;
        managementFloatingIpId = fip.id;
      } catch (error) {
        await client.deletePort(mgmtPort.id, { ignoreNotFound: true, regionId }).catch(() => undefined);
        throw error;
      }
    }

    const cleanupAllocatedNetwork = async () => {
      if (managementFloatingIpId) {
        await client.deleteFloatingIp(managementFloatingIpId, { ignoreNotFound: true, regionId }).catch(() => undefined);
      }
      await this.deletePortWithConflictRetry(client, mgmtPort.id, regionId).catch((err) => {
        this.logger.warn(
          `Best-effort delete of container host management port ${mgmtPort.id} failed: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      });
    };

    const metadata: Record<string, string> = {
      PlatformManaged: 'true',
      CreatedBy: 'cyber-range-platform',
      CloudProvider: 'openstack',
      PlatformResourceType: 'container_host',
      ContainerHostPoolId: request.poolId,
      ContainerHostKey: request.hostKey,
      ContainerHostRole: request.role,
      UsernsRemapEnabled: request.usernsRemapRequired ? 'true' : 'false',
      ...(externalPlatformMode ? { ExternalPlatformMode: 'true' } : {}),
      ...request.metadata,
    };

    const reachableManagementIp = managementFloatingIp ?? managementIp;
    let resolvedServerCertPem = request.bootstrapServerCertPem;
    let resolvedServerKeyPem = request.bootstrapServerKeyPem;
    if (!request.userData && this.bootstrapTokens && infra.bootstrapEndpointUrl?.trim() && (!resolvedServerCertPem || !resolvedServerKeyPem)) {
      const caCertPem = infra.dockerTlsCaCertPem?.trim() || readPemFromEnvOrFile('OPENSTACK_DOCKER_CA_CERT_PEM', 'OPENSTACK_DOCKER_CA_CERT_PATH');
      const caKeyPem = readPemFromEnvOrFile('OPENSTACK_DOCKER_CA_KEY_PEM', 'OPENSTACK_DOCKER_CA_KEY_PATH');
      if (caCertPem && caKeyPem) {
        const signed = generateSignedDockerServerCert({
          hostKey: request.hostKey,
          sanIps: [managementIp, ...(managementFloatingIp ? [managementFloatingIp] : [])],
          caCertPem,
          caKeyPem,
        });
        resolvedServerCertPem = signed.serverCertPem;
        resolvedServerKeyPem = signed.serverKeyPem;
      }
    }
    let userDataBase64: string | undefined;
    if (request.userData) {
      assertNoPrivateKeyInCloudInit(request.userData);
      userDataBase64 = Buffer.from(request.userData, 'utf8').toString('base64');
    } else if (
      this.bootstrapTokens &&
      infra.bootstrapEndpointUrl?.trim() &&
      resolvedServerCertPem &&
      resolvedServerKeyPem
    ) {
      const issued = await this.bootstrapTokens.issueBootstrapTokenAsync({
        poolId: request.poolId,
        hostKey: request.hostKey,
        hostRole: request.role,
        serverCertPem: resolvedServerCertPem,
        serverKeyPem: resolvedServerKeyPem,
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
        controlPlaneCidrs: [
          ...new Set([
            ...(infra.controlPlaneCidrs ?? []),
            ...(infra.platformSourceCidrs ?? []),
          ]),
        ],
        privateRegistryEndpoint: infra.privateRegistryEndpoint,
        privateRegistryCaCertPem: infra.privateRegistryCaCertPem,
        privateRegistryInsecure: infra.privateRegistryInsecure,
      });
      assertNoPrivateKeyInCloudInit(userData);
      userDataBase64 = Buffer.from(userData, 'utf8').toString('base64');
    }

    let serverId: string;
    try {
      const created = await client.createServer(
        {
          name: `${infra.resourceNamePrefix}-${request.hostKey}`.slice(0, 64),
          imageRef: infra.goldenImageId,
          flavorRef,
          availabilityZone: infra.availabilityZone,
          keyName: infra.keypairName ?? undefined,
          networks: [{ port: mgmtPort.id }],
          metadata,
          ...(userDataBase64 ? { userDataBase64, configDrive: true } : {}),
          schedulerHints: infra.serverGroupId ? { group: infra.serverGroupId } : undefined,
        },
        regionId,
      );
      serverId = created.id;
    } catch (error) {
      await cleanupAllocatedNetwork();
      throw error;
    }

    const dockerEndpoint = `https://${reachableManagementIp}:${infra.dockerTlsPort}`;
    const createdAtIso = new Date().toISOString();
    const provisioningRecord: ContainerHostRecord = {
      hostKey: request.hostKey,
      instanceId: serverId,
      poolId: request.poolId,
      ...(request.cloudWorkspaceId ? { cloudWorkspaceId: request.cloudWorkspaceId } : {}),
      ...(infra.privateRegistryEndpoint ? { registryPullHost: infra.privateRegistryEndpoint } : {}),
      ...(request.flavorTierKey ? { flavorTierKey: request.flavorTierKey } : {}),
      managementPortId: mgmtPort.id,
      managementIp,
      managementFloatingIp,
      ...(managementFloatingIpId ? { managementFloatingIpId } : {}),
      dockerEndpoint,
      availabilityZone: infra.availabilityZone ?? 'nova',
      role: request.role,
      state: 'provisioning',
      usernsRemapEnabled: request.usernsRemapRequired,
      leasedRangeInstanceId: null,
      leasedSingleInstanceId: null,
      activeSingleContainerIds: [],
      allocatedProxyPorts: {},
      allocatedTcpForwardPorts: {},
      attachedZonePorts: {},
      createdAt: createdAtIso,
      lastUsedAt: createdAtIso,
      healthy: false,
    };

    if (request.onServerCreated) {
      try {
        await request.onServerCreated(provisioningRecord);
      } catch (persistErr) {
        this.logger.warn(
          `Best-effort provisioning persistence failed for container host ${request.hostKey} (${serverId}): ${
            persistErr instanceof Error ? persistErr.message : String(persistErr)
          }`,
        );
      }
    }

    let resolvedAz = infra.availabilityZone ?? 'nova';
    try {
      const deadline = Date.now() + this.maxWaitMs;
      let becameActive = false;
      while (Date.now() < deadline) {
        const server = await client.getServer(serverId, regionId);
        if (server) {
          if (server.availabilityZone) resolvedAz = server.availabilityZone;
          const status = server.status.toUpperCase();
          if (status === 'ACTIVE') {
            becameActive = true;
            break;
          }
          if (status === 'ERROR') {
            throw new Error(
              `OpenStack container host VM ${serverId} entered ERROR state: ${server.fault?.message ?? 'unknown fault'}`,
            );
          }
        }
        await new Promise((resolve) => setTimeout(resolve, this.pollIntervalMs));
      }

      if (!becameActive) {
        throw new Error(
          `OpenStack container host VM ${serverId} timed out waiting to reach ACTIVE state after ${this.maxWaitMs}ms and was cleaned up.`,
        );
      }

      // Wait for cloud-init TLS bootstrap + dockerd mTLS readiness when real client certs are configured.
      if (!this.clientOverride) {
        const caCertPem = infra.dockerTlsCaCertPem?.trim() || readPemFromEnvOrFile('OPENSTACK_DOCKER_CA_CERT_PEM', 'OPENSTACK_DOCKER_CA_CERT_PATH');
        const clientCertPem = readPemFromEnvOrFile('OPENSTACK_DOCKER_CLIENT_CERT_PEM', 'OPENSTACK_DOCKER_CLIENT_CERT_PATH');
        const clientKeyPem = readPemFromEnvOrFile('OPENSTACK_DOCKER_CLIENT_KEY_PEM', 'OPENSTACK_DOCKER_CLIENT_KEY_PATH');
        if (caCertPem && clientCertPem && clientKeyPem) {
          const probeClient = new DockerMtlsClient({
            endpoint: dockerEndpoint,
            caCertPem,
            clientCertPem,
            clientKeyPem,
            timeoutMs: 5_000,
          });
          let dockerReady = false;
          const dockerDeadline = Date.now() + this.maxWaitMs;
          try {
            while (Date.now() < dockerDeadline) {
              if (await probeClient.ping().catch(() => false)) {
                dockerReady = true;
                break;
              }
              await new Promise((resolve) => setTimeout(resolve, Math.max(this.pollIntervalMs, 2_000)));
            }
          } finally {
            probeClient.close();
          }
          if (!dockerReady) {
            throw new Error(
              `OpenStack container host VM ${serverId} (${dockerEndpoint}) did not pass Docker mTLS /_ping readiness within ${this.maxWaitMs}ms and was cleaned up.`,
            );
          }
        }
      }
    } catch (error) {
      let cleanedUp = true;
      await client.deleteServer(serverId, { ignoreNotFound: true, regionId }).catch((deleteErr) => {
        cleanedUp = false;
        this.logger.warn(
          `Failed to clean up container host VM ${serverId} after bootstrap error: ${
            deleteErr instanceof Error ? deleteErr.message : String(deleteErr)
          }`,
        );
      });
      if (cleanedUp) {
        await this.waitForServerDeleted(client, serverId, regionId);
      }
      await cleanupAllocatedNetwork();
      if (request.onProvisionFailed) {
        try {
          await request.onProvisionFailed(
            { ...provisioningRecord, availabilityZone: resolvedAz },
            { cleanedUp, error },
          );
        } catch (persistErr) {
          this.logger.warn(
            `Best-effort failure persistence failed for container host ${request.hostKey} (${serverId}): ${
              persistErr instanceof Error ? persistErr.message : String(persistErr)
            }`,
          );
        }
      }
      throw error;
    }

    const nowIso = new Date().toISOString();
    return {
      hostKey: request.hostKey,
      instanceId: serverId,
      poolId: request.poolId,
      ...(request.cloudWorkspaceId ? { cloudWorkspaceId: request.cloudWorkspaceId } : {}),
      ...(infra.privateRegistryEndpoint ? { registryPullHost: infra.privateRegistryEndpoint } : {}),
      ...(request.flavorTierKey ? { flavorTierKey: request.flavorTierKey } : {}),
      managementPortId: mgmtPort.id,
      managementIp,
      managementFloatingIp,
      ...(managementFloatingIpId ? { managementFloatingIpId } : {}),
      dockerEndpoint,
      availabilityZone: resolvedAz,
      role: request.role,
      state: request.role === 'shared_single' ? 'shared_single' : 'warm',
      usernsRemapEnabled: request.usernsRemapRequired,
      leasedRangeInstanceId: null,
      leasedSingleInstanceId: null,
      activeSingleContainerIds: [],
      allocatedProxyPorts: {},
      allocatedTcpForwardPorts: {},
      attachedZonePorts: {},
      createdAt: createdAtIso,
      lastUsedAt: nowIso,
      healthy: true,
    };
  }

  private isPortConflictError(error: unknown): boolean {
    if (!error || typeof error !== 'object') return false;
    const record = error as { status?: unknown; statusCode?: unknown; code?: unknown; message?: unknown };
    if (record.status === 409 || record.statusCode === 409) return true;
    if (typeof record.code === 'string' && /conflict|port.?in.?use/i.test(record.code)) return true;
    if (typeof record.message === 'string' && /\b409\b|PortInUse|currently has device_id|conflict/i.test(record.message)) {
      return true;
    }
    return false;
  }

  private isServerGoneError(error: unknown): boolean {
    if (!error || typeof error !== 'object') return false;
    const record = error as { status?: unknown; statusCode?: unknown; code?: unknown; message?: unknown };
    if (record.status === 404 || record.statusCode === 404) return true;
    if (typeof record.message === 'string' && /\b404\b|not\s+found/i.test(record.message)) return true;
    return false;
  }

  private async waitForServerDeleted(
    client: OpenStackClient,
    serverId: string,
    regionId?: string,
  ): Promise<void> {
    if (typeof client.getServer !== 'function') return;
    const stepMs = Math.min(Math.max(this.pollIntervalMs, 1), 1_000);
    const maxDeleteWaitMs = Math.min(this.maxWaitMs, 30_000);
    const deadline = Date.now() + maxDeleteWaitMs;
    while (Date.now() < deadline) {
      try {
        const server = await client.getServer(serverId, regionId);
        if (!server || server.status?.toUpperCase() === 'DELETED') {
          return;
        }
      } catch (error) {
        if (this.isServerGoneError(error)) {
          return;
        }
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, stepMs));
    }
  }

  private async deletePortWithConflictRetry(
    client: OpenStackClient,
    portId: string,
    regionId?: string,
    maxAttempts = 5,
  ): Promise<void> {
    const baseDelayMs = Math.min(Math.max(this.pollIntervalMs, 1), 500);
    let lastError: unknown;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        await client.deletePort(portId, { ignoreNotFound: true, regionId });
        return;
      } catch (error) {
        lastError = error;
        if (this.isServerGoneError(error)) {
          return;
        }
        if (!this.isPortConflictError(error) || attempt >= maxAttempts) {
          throw error;
        }
        const delayMs = baseDelayMs * 2 ** (attempt - 1);
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
    if (lastError) throw lastError;
  }

  async destroyHost(host: ContainerHostRecord): Promise<void> {
    const { client, regionId } = await this.resolveClient(host.cloudWorkspaceId);
    await client.deleteServer(host.instanceId, { ignoreNotFound: true, regionId });
    await this.waitForServerDeleted(client, host.instanceId, regionId);
    if (host.managementFloatingIpId) {
      await client
        .deleteFloatingIp(host.managementFloatingIpId, { ignoreNotFound: true, regionId })
        .catch((error) => {
          this.logger.warn(
            `Best-effort delete of container host management FIP ${host.managementFloatingIpId} failed: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        });
    } else if (host.managementFloatingIp && typeof client.listFloatingIps === 'function') {
      const fips = await client.listFloatingIps({ portId: host.managementPortId }, regionId).catch(() => []);
      for (const fip of fips.filter((f) => f.floatingIpAddress === host.managementFloatingIp)) {
        await client.deleteFloatingIp(fip.id, { ignoreNotFound: true, regionId }).catch(() => undefined);
      }
    }
    if (host.managementPortId) {
      await this.deletePortWithConflictRetry(client, host.managementPortId, regionId).catch((error) => {
        this.logger.warn(
          `Best-effort delete of container host management port ${host.managementPortId} failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      });
    }
  }

  async attachPortToHost(
    instanceId: string,
    portId: string,
    cloudWorkspaceId?: string,
  ): Promise<AttachedInterfaceResult> {
    const { client, regionId } = await this.resolveClient(cloudWorkspaceId);
    const attached = await client.attachServerInterface(instanceId, portId, regionId);
    return {
      portId: attached.portId,
      macAddress: attached.macAddr,
    };
  }

  async detachPortFromHost(
    instanceId: string,
    portId: string,
    cloudWorkspaceId?: string,
  ): Promise<void> {
    const { client, regionId } = await this.resolveClient(cloudWorkspaceId);
    await client.detachServerInterface(instanceId, portId, { ignoreNotFound: true, regionId });
  }

  private createHostMtlsClient(host: ContainerHostRecord): DockerMtlsClient {
    const caCertPem = readPemFromEnvOrFile('OPENSTACK_DOCKER_CA_CERT_PEM', 'OPENSTACK_DOCKER_CA_CERT_PATH');
    const clientCertPem = readPemFromEnvOrFile('OPENSTACK_DOCKER_CLIENT_CERT_PEM', 'OPENSTACK_DOCKER_CLIENT_CERT_PATH');
    const clientKeyPem = readPemFromEnvOrFile('OPENSTACK_DOCKER_CLIENT_KEY_PEM', 'OPENSTACK_DOCKER_CLIENT_KEY_PATH');
    if (!caCertPem || !clientCertPem || !clientKeyPem) {
      throw new Error('Docker mTLS client credentials are required to execute host maintenance operations.');
    }
    return new DockerMtlsClient({
      endpoint: host.dockerEndpoint,
      caCertPem,
      clientCertPem,
      clientKeyPem,
      timeoutMs: resolveDockerApiTimeoutMs(),
      imageOperationTimeoutMs: resolveDockerImageTimeoutMs(),
      privateRegistryPullHost: host.registryPullHost || resolveRegistryPullHost() || undefined,
    });
  }

  private async resolveMaintenanceHelperConfig(
    host?: ContainerHostRecord,
  ): Promise<{ image: string; registryAuth?: DockerRegistryAuth }> {
    const rawImage = process.env.OPENSTACK_CONTAINER_HELPER_IMAGE?.trim() || 'alpine:3.20';
    const account = host?.cloudWorkspaceId
      ? await this.resolveAccountContext(host.cloudWorkspaceId).catch(() => null)
      : null;
    const workspaceReg = resolveWorkspaceContainerRegistryConfig(account);
    const pullHost =
      host?.registryPullHost ||
      workspaceReg.pullHost ||
      resolveRegistryPullHost() ||
      undefined;
    const image = rewritePrivateRegistryImageRef(rawImage, { pullHost });
    const registryAuth = buildDockerRegistryAuth(
      pullHost ? { ...workspaceReg, pullHost } : workspaceReg,
    );
    return {
      image,
      ...(registryAuth ? { registryAuth } : {}),
    };
  }

  async prepareIpvlanParentByMac(host: ContainerHostRecord, macAddress: string, mtu?: number): Promise<string> {
    const safeMac = macAddress.trim().toLowerCase();
    if (!/^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/.test(safeMac)) {
      throw new Error(`Invalid MAC address "${macAddress}" for ipvlan parent resolution.`);
    }
    const mtuArg = mtu && Number.isInteger(mtu) ? String(mtu) : '';
    const helper = await this.resolveMaintenanceHelperConfig(host);
    const docker = this.createHostMtlsClient(host);
    try {
      const cmd = `for i in 1 2 3 4 5 6 7 8 9 10; do DEV=$(chroot /host /usr/local/sbin/cyber-range-prepare-ipvlan-parent.sh '${safeMac}' '${mtuArg}' 2>/dev/null) && [ -n "$DEV" ] && { echo "$DEV"; exit 0; }; sleep 1; done; exit 1`;
      const res = await docker.runHostMaintenanceCommand({
        image: helper.image,
        command: [cmd],
        registryAuth: helper.registryAuth,
      });
      const dev = res.output.split('\n').map((l) => l.trim()).filter(Boolean).pop() ?? '';
      if (res.exitCode !== 0 || !dev) {
        throw new Error(`Failed to resolve ipvlan parent NIC for MAC ${safeMac} on ${host.hostKey}: ${res.output}`);
      }
      return dev;
    } finally {
      docker.close();
    }
  }

  async applyParentNetdevGuard(
    host: ContainerHostRecord,
    linuxInterfaceName: string,
    guard: PlannedParentNetdevGuard,
  ): Promise<void> {
    const scriptB64 = Buffer.from(guard.renderApplyScript(linuxInterfaceName), 'utf8').toString('base64');
    const helper = await this.resolveMaintenanceHelperConfig(host);
    const docker = this.createHostMtlsClient(host);
    try {
      const res = await docker.runHostMaintenanceCommand({
        image: helper.image,
        command: [`printf '%s' '${scriptB64}' | base64 -d | chroot /host /usr/sbin/nft -f -`],
        registryAuth: helper.registryAuth,
      });
      if (res.exitCode !== 0) {
        throw new Error(`Failed to apply parent netdev guard on ${host.hostKey}/${linuxInterfaceName}: ${res.output}`);
      }
    } finally {
      docker.close();
    }
  }

  async removeParentNetdevGuard(
    host: ContainerHostRecord,
    _linuxInterfaceName: string,
    guard: PlannedParentNetdevGuard,
  ): Promise<void> {
    const helper = await this.resolveMaintenanceHelperConfig(host);
    const docker = this.createHostMtlsClient(host);
    try {
      await docker.runHostMaintenanceCommand({
        image: helper.image,
        command: [`chroot /host /usr/sbin/nft delete table netdev '${guard.tableName}' 2>/dev/null || true`],
        registryAuth: helper.registryAuth,
      });
    } finally {
      docker.close();
    }
  }

  async applyContainerNetnsNftables(
    host: ContainerHostRecord,
    containerPid: number,
    policy: PlannedContainerNftablesPolicy,
  ): Promise<void> {
    if (!Number.isInteger(containerPid) || containerPid <= 1) {
      throw new Error(`Invalid container PID ${containerPid}`);
    }
    const scriptB64 = Buffer.from(policy.applyScript, 'utf8').toString('base64');
    const helper = await this.resolveMaintenanceHelperConfig(host);
    const docker = this.createHostMtlsClient(host);
    try {
      const res = await docker.runHostMaintenanceCommand({
        image: helper.image,
        command: [`printf '%s' '${scriptB64}' | base64 -d | chroot /host /usr/bin/nsenter -t ${containerPid} -n /usr/sbin/nft -f -`],
        registryAuth: helper.registryAuth,
      });
      if (res.exitCode !== 0) {
        throw new Error(`Failed to apply container netns nftables on ${host.hostKey} pid=${containerPid}: ${res.output}`);
      }
    } finally {
      docker.close();
    }
  }

  async removeContainerNetnsNftables(
    host: ContainerHostRecord,
    containerPid: number,
    policy: PlannedContainerNftablesPolicy,
  ): Promise<void> {
    if (!Number.isInteger(containerPid) || containerPid <= 1) return;
    const helper = await this.resolveMaintenanceHelperConfig(host);
    const docker = this.createHostMtlsClient(host);
    try {
      await docker.runHostMaintenanceCommand({
        image: helper.image,
        command: [`chroot /host /usr/bin/nsenter -t ${containerPid} -n /usr/sbin/nft delete table inet '${policy.tableName}' 2>/dev/null || true`],
        registryAuth: helper.registryAuth,
      });
    } finally {
      docker.close();
    }
  }
}
