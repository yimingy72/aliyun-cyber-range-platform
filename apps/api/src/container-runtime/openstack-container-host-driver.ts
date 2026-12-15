import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Injectable, Logger, Optional } from '@nestjs/common';

import { createOpenStackClient } from '../admin/openstack-account-client';
import type { OpenStackClient } from '../admin/openstack-client';
import { SystemConfigService } from '../admin/system-config.service';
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
} from './container-runtime.types';
import { DockerMtlsClient } from './docker-mtls-client';
import {
  assertNoPrivateKeyInCloudInit,
  HostBootstrapTokenService,
} from './host-bootstrap-token.service';
import {
  resolveRegistryPullHost,
  rewritePrivateRegistryImageRef,
} from './registry-endpoint';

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
const DEFAULT_SERVER_ACTIVE_MAX_WAIT_MS = 180_000;

export interface RealOpenStackContainerHostDriverOptions {
  pollIntervalMs?: number;
  maxWaitMs?: number;
}

function buildContainerHostCloudInitUserData(input: {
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
    'for attempt in 1 2 3 4 5; do',
    '  if curl -fsS --connect-timeout 10 --max-time 20 --cacert "$CURL_CA" -H "Content-Type: application/json" -d "{\\"token\\":\\"$BOOTSTRAP_TOKEN\\",\\"poolId\\":\\"$BOOTSTRAP_POOL_ID\\",\\"hostKey\\":\\"$BOOTSTRAP_HOST_KEY\\"}" "$BOOTSTRAP_ENDPOINT_URL" >"$RESP_FILE"; then break; fi',
    '  sleep 3',
    'done',
    'jq -er ".serverCertPem" "$RESP_FILE" >/etc/docker/tls/server-cert.pem',
    'jq -er ".serverKeyPem" "$RESP_FILE" >/etc/docker/tls/server-key.pem',
    'chmod 0644 /etc/docker/tls/server-cert.pem',
    'chmod 0600 /etc/docker/tls/server-key.pem',
    'shred -u "$RESP_FILE" 2>/dev/null || rm -f "$RESP_FILE"',
    'USERNS_JSON=""',
    'if [ "${DOCKER_USERNS_REMAP:-false}" = "true" ]; then USERNS_JSON="\\"userns-remap\\": \\"default\\","; fi',
    'cat >/etc/docker/daemon.json <<DEOF',
    '{',
    '  "data-root": "/var/lib/docker",',
    '  "storage-driver": "overlay2",',
    '  "mtu": ${DOCKER_MTU:-1450},',
    '  $USERNS_JSON',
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
  ];
  const runcmd: string[] = [];
  if (input.privateRegistryCaCertPem?.trim()) {
    const indentedRegCa = input.privateRegistryCaCertPem
      .trim()
      .split('\n')
      .map((line) => `      ${line}`)
      .join('\n');
    lines.push(
      '  - path: /usr/local/share/ca-certificates/cyber-range-platform-ca.crt',
      '    permissions: "0644"',
      '    content: |',
      indentedRegCa,
    );
    if (input.privateRegistryEndpoint?.trim()) {
      const sanitizedEndpoint = input.privateRegistryEndpoint.trim().replace(/^https?:\/\//i, '').replace(/\/.*$/, '');
      if (/^[A-Za-z0-9._-]+(?::\d+)?$/.test(sanitizedEndpoint)) {
        lines.push(
          `  - path: /etc/docker/certs.d/${sanitizedEndpoint}/ca.crt`,
          '    permissions: "0644"',
          '    content: |',
          indentedRegCa,
        );
      }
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

  constructor(
    @Optional() private readonly systemConfig?: SystemConfigService,
    @Optional() private readonly clientOverride?: () => Promise<OpenStackClient>,
    @Optional() private readonly bootstrapTokens?: HostBootstrapTokenService,
    @Optional() options?: RealOpenStackContainerHostDriverOptions,
  ) {
    this.pollIntervalMs = options?.pollIntervalMs ?? DEFAULT_SERVER_ACTIVE_POLL_INTERVAL_MS;
    this.maxWaitMs = options?.maxWaitMs ?? DEFAULT_SERVER_ACTIVE_MAX_WAIT_MS;
  }

  private async resolveClient(): Promise<{ client: OpenStackClient; regionId?: string }> {
    if (this.clientOverride) {
      return { client: await this.clientOverride() };
    }
    if (!this.systemConfig) {
      throw new Error('SystemConfigService is required for OpenStack container host provisioning.');
    }
    const account = await this.systemConfig.getExecutionAccountContext();
    if (account.provider !== 'openstack') {
      throw new Error(`Container host driver requires an OpenStack account context (got ${account.provider}).`);
    }
    return {
      client: createOpenStackClient(account),
      regionId: account.defaultRegion,
    };
  }

  async provisionWarmHost(request: ProvisionWarmHostRequest): Promise<ContainerHostRecord> {
    const infra = request.infrastructure;
    if (!infra) {
      throw new Error('PoolInfrastructureContract is required to provision a real OpenStack container host VM.');
    }
    if (!infra.goldenImageId?.trim()) {
      throw new Error('PoolInfrastructureContract.goldenImageId is required to boot a container host VM.');
    }
    const flavorRef =
      request.flavorId?.trim() ||
      request.flavorName?.trim() ||
      infra.flavorId?.trim() ||
      infra.flavorName?.trim();
    if (!flavorRef) {
      throw new Error('PoolInfrastructureContract.flavorId or flavorName is required to boot a container host VM.');
    }

    const externalPlatformMode = infra.externalPlatformMode === true;
    if (externalPlatformMode) {
      if (!infra.externalNetworkId?.trim()) {
        throw new Error('PoolInfrastructureContract.externalNetworkId is required when externalPlatformMode is enabled.');
      }
      const allowedCidrs = infra.platformSourceCidrs?.length ? infra.platformSourceCidrs : infra.controlPlaneCidrs;
      if (
        !allowedCidrs?.length ||
        allowedCidrs.some((cidr) => !cidr.trim() || cidr.trim() === '0.0.0.0/0' || cidr.trim() === '::/0')
      ) {
        throw new Error(
          'Separated-deployment mode forbids 0.0.0.0/0 on Docker mTLS (2376); configure explicit platformSourceCidrs/controlPlaneCidrs (e.g. x.x.x.x/32).',
        );
      }
    }

    const { client, regionId } = await this.resolveClient();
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
      await client.deletePort(mgmtPort.id, { ignoreNotFound: true, regionId }).catch(() => undefined);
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

  async destroyHost(host: ContainerHostRecord): Promise<void> {
    const { client, regionId } = await this.resolveClient();
    await client.deleteServer(host.instanceId, { ignoreNotFound: true, regionId });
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
      await client
        .deletePort(host.managementPortId, { ignoreNotFound: true, regionId })
        .catch((error) => {
          this.logger.warn(
            `Best-effort delete of container host management port ${host.managementPortId} failed: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        });
    }
  }

  async attachPortToHost(instanceId: string, portId: string): Promise<AttachedInterfaceResult> {
    const { client, regionId } = await this.resolveClient();
    const attached = await client.attachServerInterface(instanceId, portId, regionId);
    return {
      portId: attached.portId,
      macAddress: attached.macAddr,
    };
  }

  async detachPortFromHost(instanceId: string, portId: string): Promise<void> {
    const { client, regionId } = await this.resolveClient();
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
      timeoutMs: 30_000,
    });
  }

  private resolveMaintenanceHelperConfig(): { image: string; registryAuth?: DockerRegistryAuth } {
    const rawImage = process.env.OPENSTACK_CONTAINER_HELPER_IMAGE?.trim() || 'alpine:3.20';
    const image = rewritePrivateRegistryImageRef(rawImage);
    const username = process.env.OPENSTACK_REGISTRY_USERNAME?.trim();
    const password = process.env.OPENSTACK_REGISTRY_PASSWORD?.trim();
    const serveraddress = resolveRegistryPullHost();
    return {
      image,
      ...(username && password && serveraddress ? { registryAuth: { username, password, serveraddress } } : {}),
    };
  }

  async prepareIpvlanParentByMac(host: ContainerHostRecord, macAddress: string, mtu?: number): Promise<string> {
    const safeMac = macAddress.trim().toLowerCase();
    if (!/^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/.test(safeMac)) {
      throw new Error(`Invalid MAC address "${macAddress}" for ipvlan parent resolution.`);
    }
    const mtuArg = mtu && Number.isInteger(mtu) ? String(mtu) : '';
    const helper = this.resolveMaintenanceHelperConfig();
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
    const helper = this.resolveMaintenanceHelperConfig();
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
    const helper = this.resolveMaintenanceHelperConfig();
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
    const helper = this.resolveMaintenanceHelperConfig();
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
    const helper = this.resolveMaintenanceHelperConfig();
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
