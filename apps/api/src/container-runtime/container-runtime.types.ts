import type { Duplex } from 'node:stream';

export interface OpenStackContainerPortExposure {
  containerPort: number;
  protocol?: 'tcp' | 'udp';
  hostPort?: number;
  hostIp?: string;
}

export interface OpenStackContainerBindMount {
  source: string;
  target: string;
  readonly?: boolean;
}

export interface OpenStackContainerDeviceMapping {
  hostPath: string;
  containerPath: string;
  permissions?: string;
}

export interface OpenStackContainerSecurityRule {
  direction: 'ingress' | 'egress';
  protocol: 'tcp' | 'udp' | 'icmp' | 'all';
  portRangeMin?: number;
  portRangeMax?: number;
  remoteIpPrefix?: string;
  action: 'accept' | 'drop';
  description?: string;
}

export interface OpenStackContainerPublicAccessSpec {
  mode: 'none' | 'http_proxy' | 'tcp_port_forward' | 'reserved_port_floating_ip';
  containerPort?: number;
  protocol?: 'tcp' | 'udp';
  pathPrefix?: string;
  externalPort?: number;
}

export interface OpenStackContainerNodeSpec {
  nodeKey: string;
  name: string;
  image: string;
  zoneKey: string;
  fixedIp: string;
  subnetCidr: string;
  gatewayIp?: string;
  ports?: OpenStackContainerPortExposure[];
  env?: Record<string, string>;
  command?: string[];
  entrypoint?: string[];
  workingDir?: string;
  cpuLimit?: number;
  memoryLimitMb?: number;
  pidLimit?: number;
  storageQuotaGb?: number;
  diskQuotaGb?: number;
  privileged?: boolean;
  hostNetwork?: boolean;
  hostPid?: boolean;
  hostIpc?: boolean;
  bindMounts?: OpenStackContainerBindMount[];
  devices?: OpenStackContainerDeviceMapping[];
  capabilitiesAdd?: string[];
  capabilitiesDrop?: string[];
  readonlyRootfs?: boolean;
  securityRules?: OpenStackContainerSecurityRule[];
  publicAccess?: OpenStackContainerPublicAccessSpec;
  labels?: Record<string, string>;
}

export type DockerIpvlanFlag = 'bridge' | 'private' | 'vepa';

export interface OpenStackContainerNetworkZoneSpec {
  zoneKey: string;
  name?: string;
  networkId?: string;
  subnetId?: string;
  cidr: string;
  gatewayIp?: string;
  vmFixedIps?: string[];
  internalOnly?: boolean;
  hostInterfaceHint?: string;
  ipvlanFlag?: DockerIpvlanFlag;
  mtu?: number;
}

export interface DockerMtlsCredentials {
  endpoint: string;
  caCertPem: string;
  clientCertPem: string;
  clientKeyPem: string;
  serverName?: string;
  apiVersion?: string;
  timeoutMs?: number;
  imageOperationTimeoutMs?: number;
  privateRegistryPullHost?: string;
  maxIdempotentRetries?: number;
  retryBaseDelayMs?: number;
  requestImpl?: (
    options: import('node:https').RequestOptions,
    callback?: (res: import('node:http').IncomingMessage) => void,
  ) => import('node:http').ClientRequest;
}

export interface DockerRegistryAuth {
  username: string;
  password: string;
  serveraddress: string;
  email?: string;
}

export interface DockerIpvlanNetworkCreateSpec {
  name: string;
  parentInterface: string;
  subnetCidr: string;
  gatewayIp?: string;
  internal?: boolean;
  ipvlanFlag?: DockerIpvlanFlag;
  mtu?: number;
  labels?: Record<string, string>;
}

export interface DockerIsolatedBridgeNetworkSpec {
  name: string;
  subnetCidr?: string;
  gatewayIp?: string;
  internal?: boolean;
  enableMasquerade?: boolean;
  mtu?: number;
  labels?: Record<string, string>;
}

export interface DockerContainerEndpointConfig {
  IPAMConfig?: {
    IPv4Address?: string;
  };
  Aliases?: string[];
}

export type ContainerHostPlacement = 'shared_single' | 'dedicated_range' | 'dedicated_single';

export interface DockerContainerCreateOptions {
  name: string;
  image: string;
  instanceId: string;
  nodeKey: string;
  ownerId: string;
  networkName: string;
  hostPlacement?: ContainerHostPlacement;
  fixedIp?: string;
  /** Caller-declared container ports. On shared_single hosts, hostPort/hostIp are stripped (P1-2). */
  ports?: OpenStackContainerPortExposure[];
  /** Scheduler-allocated controlled host port bindings (sole PortBindings source on shared_single). */
  platformAllocatedPorts?: OpenStackContainerPortExposure[];
  env?: Record<string, string>;
  command?: string[];
  entrypoint?: string[];
  workingDir?: string;
  cpuLimit?: number;
  memoryLimitMb?: number;
  pidLimit?: number;
  storageQuotaGb?: number;
  privileged?: boolean;
  hostNetwork?: boolean;
  hostPid?: boolean;
  hostIpc?: boolean;
  bindMounts?: OpenStackContainerBindMount[];
  devices?: OpenStackContainerDeviceMapping[];
  capabilitiesAdd?: string[];
  capabilitiesDrop?: string[];
  readonlyRootfs?: boolean;
  labels?: Record<string, string>;
  tty?: boolean;
  openStdin?: boolean;
}

export interface DockerContainerInspectResult {
  Id: string;
  Name: string;
  Image?: string;
  Config?: {
    Image?: string;
    Labels?: Record<string, string>;
  };
  State?: {
    Status?: string;
    Running?: boolean;
    Pid?: number;
    ExitCode?: number;
    StartedAt?: string;
    FinishedAt?: string;
  };
  NetworkSettings?: {
    Networks?: Record<
      string,
      {
        NetworkID?: string;
        IPAddress?: string;
        Gateway?: string;
      }
    >;
  };
}

export interface DockerContainerSummary {
  Id: string;
  Names: string[];
  Image: string;
  State: string;
  Status: string;
  Labels: Record<string, string>;
}

export interface DockerNetworkInspectResult {
  Id: string;
  Name: string;
  Driver: string;
  Internal?: boolean;
  Options?: Record<string, string>;
  Labels?: Record<string, string>;
  Containers?: Record<string, { Name?: string; IPv4Address?: string }>;
}

export interface DockerExecCreateOptions {
  cmd?: string[];
  user?: string;
  workingDir?: string;
  env?: Record<string, string>;
  tty?: boolean;
  /** Initial PTY dimensions as [rows, cols] per Docker Engine API ConsoleSize. */
  consoleSize?: [number, number];
  privileged?: boolean;
  hostPlacement?: ContainerHostPlacement;
}

export interface DockerExecInspectResult {
  ID: string;
  Running: boolean;
  ExitCode: number | null;
  ContainerID?: string;
  Pid?: number;
}

export interface DockerExecStreamHandle {
  execId: string;
  tty: boolean;
  stream: Duplex;
  write(data: string | Buffer): boolean;
  close(): void;
}

export interface DockerCommitResult {
  id: string;
  imageRef: string;
}

export interface DockerPushResult {
  imageRef: string;
  digest?: string;
  statusLines: string[];
}

export type ContainerHostState =
  | 'provisioning'
  | 'ready'
  | 'warm'
  | 'leased_range'
  | 'leased_dedicated_single'
  | 'shared_single'
  | 'draining'
  | 'failed'
  | 'destroyed';

export interface PoolInfrastructureContract {
  poolId: string;
  resourceNamePrefix: string;
  managementNetworkId: string;
  managementSubnetId: string;
  managementSubnetCidr: string;
  managementSecurityGroupId: string;
  keypairName?: string | null;
  serverGroupId?: string | null;
  serverGroupPolicy?: 'soft-anti-affinity' | 'anti-affinity';
  dockerTlsPort: number;
  dockerMtu?: number;
  dockerDataDiskDevice?: string;
  dockerDataDiskSizeGb?: number;
  controlPlaneCidrs: string[];
  bootstrapEndpointUrl: string;
  dockerTlsCaCertPem: string;
  singleContainerProxyPortMin?: number;
  singleContainerProxyPortMax?: number;
  singleContainerTcpForwardPortMin?: number;
  singleContainerTcpForwardPortMax?: number;
  goldenImageId?: string;
  flavorId?: string;
  flavorName?: string;
  availabilityZone?: string;
  /**
   * Separated-deployment mode (platform deployed outside the OpenStack management subnet):
   * binds a Neutron Floating IP onto the container host management port, restricts TCP 2376
   * and Caddy proxy ingress strictly to `platformSourceCidrs` (never 0.0.0.0/0), and injects
   * internal CA trust for the platform bootstrap callback and private OCI Registry.
   */
  externalPlatformMode?: boolean;
  externalNetworkId?: string;
  platformSourceCidrs?: string[];
  privateRegistryEndpoint?: string;
  privateRegistryCaCertPem?: string;
  privateRegistryInsecure?: boolean;
}

export interface AttachedZoneHostInterface {
  zoneKey: string;
  networkId: string;
  subnetId: string;
  portId: string;
  macAddress: string;
  noFixedIp: true;
  portOwner: 'opentofu_range_state';
  linuxInterfaceName: string;
  allowedAddressPairs: string[];
  reservedContainerPortIds: string[];
  dockerNetworkName: string;
  dockerNetworkId?: string;
}

export interface ContainerHostWarmTierConfig {
  tierKey: string;
  flavorId?: string;
  flavorName: string;
  vcpus: number;
  memoryMb: number;
  diskGb: number;
  minWarmCount: number;
}

export interface ContainerHostRecord {
  hostKey: string;
  instanceId: string;
  poolId: string;
  cloudWorkspaceId?: string;
  registryPullHost?: string;
  registryProject?: string;
  flavorTierKey?: string;
  managementPortId: string;
  managementIp: string;
  managementFloatingIp?: string | null;
  managementFloatingIpId?: string | null;
  dockerEndpoint: string;
  availabilityZone: string;
  role?: string;
  state: ContainerHostState;
  /** P0-4: Explicitly tracks whether dockerd on this host was booted with userns-remap enabled. */
  usernsRemapEnabled: boolean;
  leasedRangeInstanceId: string | null;
  leasedSingleInstanceId?: string | null;
  activeSingleContainerIds: string[];
  allocatedProxyPorts?: Record<string, number>;
  allocatedTcpForwardPorts?: Record<string, number>;
  attachedZonePorts: Record<string, AttachedZoneHostInterface>;
  createdAt: string;
  lastUsedAt: string;
  healthy: boolean;
}

export interface ContainerHostPoolConfig {
  poolId: string;
  minWarmHosts: number;
  maxPoolHosts: number;
  idleTtlMs: number;
  maxSingleContainersPerHost: number;
  dockerMtu?: number;
  privateRegistryUrl?: string;
  privateRegistryPullHost?: string;
  managementSubnetCidr?: string;
  controlPlaneCidrs?: string[];
  singleContainerProxyPortMin?: number;
  singleContainerProxyPortMax?: number;
  singleContainerTcpForwardPortMin?: number;
  singleContainerTcpForwardPortMax?: number;
  warmTiers?: ContainerHostWarmTierConfig[];
  infrastructure?: PoolInfrastructureContract;
}

export interface PlannedAllowedAddressPair {
  ipAddress: string;
  cidr: string;
  nodeKey: string;
}

export interface PlannedReservedNeutronPort {
  portName: string;
  zoneKey: string;
  networkId?: string;
  subnetId?: string;
  fixedIp: string;
  nodeKey: string;
  /** P1-4: Empty string by default for ML2/OVN virtual-port FIP compatibility; ownership tracked via tags/description. */
  deviceOwner: string;
  description: string;
  owner: 'opentofu_range_state';
  tags: string[];
}

export interface PlannedZoneHostPortSpec {
  portName: string;
  networkId?: string;
  subnetId?: string;
  noFixedIp: true;
  portSecurityEnabled: true;
  owner: 'opentofu_range_state';
  allowedAddressPairs: PlannedAllowedAddressPair[];
  neutronUnionSecurityRules: OpenStackContainerSecurityRule[];
  tags: string[];
}

export interface PlannedParentNetdevGuard {
  zoneKey: string;
  tableName: string;
  forbiddenCidrs: string[];
  renderApplyScript(parentInterface: string): string;
}

export interface PlannedContainerNftablesPolicy {
  executionMode: 'container_netns';
  nodeKey: string;
  zoneKey: string;
  fixedIp: string;
  tableName: string;
  inputChainName: string;
  outputChainName: string;
  inputRules: string[];
  outputRules: string[];
  /** Executed inside container netns via `nsenter --net=/proc/<pid>/ns/net nft -f -`. */
  applyScript: string;
  teardownCommands: string[];
}

export interface PlannedReservedPortFloatingIpBinding {
  targetNeutronPortType: 'container_reserved_port';
  nodeKey: string;
  zoneKey: string;
  fixedIp: string;
  reservedPortName: string;
  reservedPortId?: string;
  containerPort?: number;
  protocol?: 'tcp' | 'udp';
}

export interface PlannedCaddyHttpUpstream {
  mode: 'http_proxy';
  singleInstanceId: string;
  ownerId: string;
  targetHostIp: string;
  hostPort: number;
  containerPort: number;
  upstreamUrl: string;
  pathPrefix: string;
  requirePlatformUserAuth: true;
}

export interface PlannedNeutronTcpPortForwarding {
  mode: 'tcp_port_forward';
  singleInstanceId: string;
  ownerId: string;
  hostManagementPortId: string;
  hostFloatingIp: string;
  internalIp: string;
  internalPort: number;
  externalPort: number;
  containerPort: number;
  protocol: 'tcp' | 'udp';
}

export type PlannedSingleContainerExternalAccess =
  | { mode: 'none' }
  | PlannedCaddyHttpUpstream
  | PlannedNeutronTcpPortForwarding;

export interface PlannedHostZoneAttachment {
  zoneKey: string;
  networkId?: string;
  subnetId?: string;
  subnetCidr: string;
  gatewayIp?: string;
  hostPortName: string;
  hostPortSpec: PlannedZoneHostPortSpec;
  parentNetdevGuard: PlannedParentNetdevGuard;
  interfaceMatchStrategy: 'explicit_name' | 'mac_address';
  parentInterfaceHint?: string;
  disableDhcpOnHostInterface: true;
  forbidDefaultRoute: true;
  allowedAddressPairs: PlannedAllowedAddressPair[];
  dockerIpvlanNetwork: DockerIpvlanNetworkCreateSpec;
  containerNodeKeys: string[];
}

export interface PlannedContainerBinding {
  nodeKey: string;
  containerName: string;
  zoneKey: string;
  fixedIp: string;
  dockerNetworkName: string;
  networkingConfig: {
    EndpointsConfig: Record<string, DockerContainerEndpointConfig>;
  };
  labels: Record<string, string>;
  spec: OpenStackContainerNodeSpec;
}

export interface RangeContainerIpvlanPlan {
  rangeInstanceId: string;
  tenantIsolationKey: string;
  portOwnershipMode: 'opentofu_single_owner';
  dockerMtu: number;
  zoneAttachments: PlannedHostZoneAttachment[];
  reservedPorts: PlannedReservedNeutronPort[];
  containerBindings: PlannedContainerBinding[];
  containerNftablesPolicies: PlannedContainerNftablesPolicy[];
  floatingIpBindings: PlannedReservedPortFloatingIpBinding[];
}

export interface PrecreatedOpenTofuHostZonePort {
  zoneKey: string;
  portId: string;
  macAddress: string;
  networkId: string;
  subnetId: string;
  noFixedIp: true;
  reservedContainerPortIds?: string[];
}

export interface SingleContainerIsolationPlan {
  singleInstanceId: string;
  ownerId: string;
  tenantIsolationKey: string;
  network: DockerIsolatedBridgeNetworkSpec;
  containerName: string;
  labels: Record<string, string>;
  spec: OpenStackContainerNodeSpec;
}

export interface ManagedContainerDeployment {
  deploymentMode: 'range_hybrid' | 'single_isolated' | 'single_dedicated_fallback';
  instanceId: string;
  ownerId: string;
  hostKey: string;
  nodeKey: string;
  zoneKey: string;
  containerId: string;
  containerPid?: number;
  containerName: string;
  dockerNetworkName: string;
  dockerNetworkId: string;
  fixedIp?: string;
  allocatedProxyPort?: number;
  allocatedTcpForwardPort?: number;
  externalTcpForwardKey?: string;
  spec: OpenStackContainerNodeSpec;
  status: 'running' | 'stopped' | 'removed';
}

export interface RangeContainersDeploymentResult {
  rangeInstanceId: string;
  hostKey: string;
  hostInstanceId: string;
  plan: RangeContainerIpvlanPlan;
  attachedZones: AttachedZoneHostInterface[];
  containers: ManagedContainerDeployment[];
  appliedNftablesPolicies: PlannedContainerNftablesPolicy[];
  floatingIpBindings: PlannedReservedPortFloatingIpBinding[];
}

export interface SingleContainerDeploymentResult {
  singleInstanceId: string;
  ownerId: string;
  hostKey: string;
  hostInstanceId: string;
  placement: 'shared_single' | 'dedicated_fallback';
  isolationFallbackReasons: string[];
  externalAccess: PlannedSingleContainerExternalAccess;
  plan: SingleContainerIsolationPlan;
  container: ManagedContainerDeployment;
}

export interface ContainerSnapshotResult {
  instanceId: string;
  nodeKey: string;
  containerId: string;
  commitId: string;
  imageRef: string;
  digest?: string;
}

export interface HostBootstrapTokenPayload {
  v: 1;
  jti: string;
  poolId: string;
  hostKey: string;
  hostRole: 'warm' | 'shared_single' | 'dedicated';
  expectedManagementIp?: string;
  action: 'host_tls_bootstrap';
  iat: number;
  exp: number;
}

export interface HostTlsBundle {
  poolId: string;
  hostKey: string;
  serverCertPem: string;
  serverKeyPem: string;
}

export interface IssuedHostBootstrapToken {
  token: string;
  jti: string;
  payload: HostBootstrapTokenPayload;
  expiresAt: string;
}

export interface ContainerExecTokenPayload {
  v: 1;
  jti: string;
  userId: string;
  workspaceId: string;
  instanceId: string;
  hostKey: string;
  containerId: string;
  action: 'container_exec';
  iat: number;
  exp: number;
  shell?: string[];
  user?: string;
  maxSessionEndAt?: number;
}

export interface ContainerExecTokenExpectedContext {
  userId: string;
  workspaceId: string;
  instanceId: string;
  containerId?: string;
}

export type ContainerExecControlMessage =
  | { type: 'input'; data: string }
  | { type: 'resize'; cols: number; rows: number }
  | { type: 'ping' };

export type ContainerExecServerMessage =
  | { type: 'ready'; sessionId: string; instanceId: string; containerId: string }
  | { type: 'output'; data: string }
  | { type: 'exit'; exitCode: number | null }
  | { type: 'pong'; timestamp: number }
  | { type: 'error'; code: string; message: string };

export interface ContainerExecBridgeTransport {
  send(payload: string): void;
  close(code?: number, reason?: string): void;
  onMessage(listener: (raw: string | Buffer) => void): void;
  onClose(listener: (code?: number, reason?: string) => void): void;
}

export interface ContainerExecSessionPublicInfo {
  sessionId: string;
  userId: string;
  workspaceId: string;
  instanceId: string;
  containerId: string;
  startedAt: string;
  lastActivityAt: string;
}
