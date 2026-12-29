import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type {
  ContainerExecBridgeTransport,
  ContainerHostRecord,
  DockerContainerCreateOptions,
  DockerIpvlanNetworkCreateSpec,
  DockerIsolatedBridgeNetworkSpec,
  DockerMtlsClientLike,
  OpenStackContainerHostDriver,
  PersistedContainerHostLease,
  ProvisionWarmHostRequest,
} from '../../src/container-runtime';

export const WS_MAGIC_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
export const WS_KEY = 'dGhlIHNhbXBsZSBub25jZQ==';

export const makeContainerHostRecord = (
  hostKey: string,
  state: ContainerHostRecord['state'],
  extra: Partial<ContainerHostRecord> = {},
): ContainerHostRecord => ({
  hostKey,
  instanceId: `srv-${hostKey}`,
  poolId: 'pool-a',
  managementPortId: `p-${hostKey}`,
  managementIp: '10.90.0.10',
  managementFloatingIp: '203.0.113.11',
  dockerEndpoint: 'https://10.90.0.10:2376',
  availabilityZone: 'nova',
  role: state,
  state,
  usernsRemapEnabled: state === 'shared_single',
  leasedRangeInstanceId: null,
  leasedSingleInstanceId: null,
  activeSingleContainerIds: [],
  allocatedProxyPorts: {},
  allocatedTcpForwardPorts: {},
  attachedZonePorts: {},
  createdAt: '2026-12-14T10:00:00.000Z',
  lastUsedAt: '2026-12-14T10:00:00.000Z',
  healthy: true,
  ...extra,
});

export const makeContainerLeaseRecord = (
  overrides: Partial<PersistedContainerHostLease> = {},
): PersistedContainerHostLease => ({
  id: 'lease-1',
  cloudWorkspaceId: 'ws-os-1',
  hostPoolNodeId: 'pool-node-1',
  hostKey: 'chost-1',
  leaseKind: 'single_isolated',
  instanceId: 'inst-ctr-1',
  ownerUserId: 'learner-1',
  status: 'active',
  reservedPortIds: [],
  deploymentDetails: { containerId: 'docker-ctr-abc123', nodeKey: 'web-ctr' },
  externalAccess: { mode: 'http_proxy', upstreamUrl: 'http://10.37.129.110:18080' },
  billingStartAt: new Date(),
  billingEndAt: null,
  releasedAt: null,
  createdAt: new Date(),
  updatedAt: new Date(),
  ...overrides,
});

export class FakeSocket extends EventEmitter {
  writes: Buffer[] = [];
  destroyed = false;
  ended = false;
  paused = false;
  write(chunk: string | Buffer): boolean {
    this.writes.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8'));
    return true;
  }
  end(chunk?: string | Buffer): this {
    if (chunk !== undefined) this.write(chunk);
    this.ended = true;
    this.emit('end');
    this.emit('close');
    return this;
  }
  destroy(): this {
    this.destroyed = true;
    this.emit('close');
    return this;
  }
  pause(): this {
    this.paused = true;
    return this;
  }
  resume(): this {
    this.paused = false;
    return this;
  }
  setNoDelay(): this {
    return this;
  }
  setTimeout(): this {
    return this;
  }
  writtenText(): string {
    return Buffer.concat(this.writes).toString('utf8');
  }
}

export function createFakeDockerClient(hostKey = 'chost-1') {
  let seq = 0,
    failOnCreateName: string | null = null,
    closed = false,
    healthy = true;
  const createdContainers: Array<{ id: string; pid: number; options: DockerContainerCreateOptions }> = [];
  const startedIds: string[] = [],
    stoppedIds: string[] = [],
    restartedIds: string[] = [],
    removedIds: string[] = [];
  const ipvlanNetworks: Array<{ id: string; spec: DockerIpvlanNetworkCreateSpec }> = [],
    bridgeNetworks: Array<{ id: string; spec: DockerIsolatedBridgeNetworkSpec }> = [];
  const removedNetworks: string[] = [],
    pulledImages: string[] = [];
  const committed: Array<{ containerId: string; repo: string; tag: string }> = [],
    pushed: Array<{ repo: string; tag: string }> = [];
  const client: DockerMtlsClientLike = {
    ping: jest.fn(async () => healthy),
    pullImage: jest.fn(async (image: string) => {
      pulledImages.push(image);
      return { image, statusLines: ['Downloaded'] };
    }),
    createContainer: jest.fn(async (options: DockerContainerCreateOptions) => {
      if (failOnCreateName && options.name.includes(failOnCreateName))
        throw new Error(`Simulated Docker create failure on ${options.name}`);
      const id = `${hostKey}-ctr-${++seq}`,
        pid = 10_000 + seq;
      createdContainers.push({ id, pid, options });
      return { id, warnings: [] };
    }),
    startContainer: jest.fn(async (id: string) => {
      startedIds.push(id);
      const f = createdContainers.find((c) => c.id === id);
      if (f) f.pid += 100;
    }),
    stopContainer: jest.fn(async (id: string) => {
      stoppedIds.push(id);
    }),
    restartContainer: jest.fn(async (id: string) => {
      restartedIds.push(id);
      const f = createdContainers.find((c) => c.id === id);
      if (f) f.pid += 100;
    }),
    removeContainer: jest.fn(async (id: string) => {
      removedIds.push(id);
    }),
    inspectContainer: jest.fn(async (id: string) => ({
      Id: id,
      Name: `/${id}`,
      State: {
        Running: true,
        Status: 'running',
        Pid: createdContainers.find((c) => c.id === id)?.pid ?? 12_345,
      },
    })),
    listContainers: jest.fn(async () => []),
    commitContainer: jest.fn(async ({ containerId, repo, tag }) => {
      committed.push({ containerId, repo, tag });
      return { id: `sha256:commit-${containerId}`, imageRef: `${repo}:${tag}` };
    }),
    pushImage: jest.fn(async ({ repo, tag }) => {
      pushed.push({ repo, tag });
      return { imageRef: `${repo}:${tag}`, digest: 'sha256:pushed-digest', statusLines: ['Pushed'] };
    }),
    createIpvlanNetwork: jest.fn(async (spec: DockerIpvlanNetworkCreateSpec) => {
      const id = `${hostKey}-ipvlan-${++seq}`;
      ipvlanNetworks.push({ id, spec });
      return { id };
    }),
    createIsolatedBridgeNetwork: jest.fn(async (spec: DockerIsolatedBridgeNetworkSpec) => {
      const id = `${hostKey}-bridge-${++seq}`;
      bridgeNetworks.push({ id, spec });
      return { id };
    }),
    inspectNetwork: jest.fn(async (id: string) => ({ Id: id, Name: id, Driver: 'bridge' })),
    removeNetwork: jest.fn(async (id: string) => {
      removedNetworks.push(id);
    }),
    createExec: jest.fn(async () => ({ id: 'exec-1' })),
    startExecStream: jest.fn(),
    resizeExec: jest.fn(async () => undefined),
    inspectExec: jest.fn(async () => ({ ID: 'exec-1', Running: false, ExitCode: 0 })),
    close: jest.fn(() => {
      closed = true;
    }),
  };
  return {
    client,
    state: {
      createdContainers,
      startedIds,
      stoppedIds,
      restartedIds,
      removedIds,
      ipvlanNetworks,
      bridgeNetworks,
      removedNetworks,
      pulledImages,
      committed,
      pushed,
      isClosed: () => closed,
      setFailOnCreateName: (name: string | null) => {
        failOnCreateName = name;
      },
      setHealthy: (v: boolean) => {
        healthy = v;
      },
    },
  };
}

export function createFakeContainerHostDriver(
  opts: { withNetnsHooks?: boolean; subnetPrefix?: string } = {},
) {
  let seq = 0;
  const provisionedRequests: ProvisionWarmHostRequest[] = [],
    destroyedHosts: string[] = [];
  const attachedPorts: Array<{ instanceId: string; portId: string }> = [],
    detachedPorts: Array<{ instanceId: string; portId: string }> = [];
  const netnsApplied: Array<{ hostKey: string; pid: number; nodeKey: string }> = [],
    netnsRemoved: Array<{ hostKey: string; pid: number; nodeKey: string }> = [];
  const prefix = opts.subnetPrefix ?? '10.99.0';
  const driver: OpenStackContainerHostDriver = {
    provisionWarmHost: jest.fn(async (req: ProvisionWarmHostRequest) => {
      provisionedRequests.push(req);
      const n = ++seq;
      return {
        hostKey: req.hostKey,
        instanceId: `nova-vm-${n}`,
        poolId: req.poolId,
        flavorTierKey: req.flavorTierKey,
        managementPortId: `mgmt-port-${n}`,
        managementIp: `${prefix}.${10 + n}`,
        dockerEndpoint: `https://${prefix}.${10 + n}:2376`,
        availabilityZone: 'nova',
        state: 'warm' as const,
        usernsRemapEnabled: false,
        leasedRangeInstanceId: null,
        activeSingleContainerIds: [],
        attachedZonePorts: {},
        createdAt: new Date().toISOString(),
        lastUsedAt: new Date().toISOString(),
        healthy: true,
      };
    }),
    destroyHost: jest.fn(async (host) => {
      destroyedHosts.push(host.hostKey);
    }),
    attachPortToHost: jest.fn(async (instanceId, portId) => {
      attachedPorts.push({ instanceId, portId });
      return {
        portId,
        macAddress: `fa:16:3e:00:00:${String(attachedPorts.length).padStart(2, '0')}`,
        linuxInterfaceName: `eth${attachedPorts.length}`,
      };
    }),
    detachPortFromHost: jest.fn(async (instanceId, portId) => {
      detachedPorts.push({ instanceId, portId });
    }),
    ...(opts.withNetnsHooks
      ? {
          applyContainerNetnsNftables: jest.fn(async (host, pid, policy) => {
            netnsApplied.push({ hostKey: host.hostKey, pid, nodeKey: policy.nodeKey });
          }),
          removeContainerNetnsNftables: jest.fn(async (host, pid, policy) => {
            netnsRemoved.push({ hostKey: host.hostKey, pid, nodeKey: policy.nodeKey });
          }),
        }
      : {}),
  };
  return {
    driver,
    provisionedRequests,
    attachedPorts,
    detachedPorts,
    destroyedHosts,
    netnsApplied,
    netnsRemoved,
  };
}

export function createMockExecTransport() {
  const sentMessages: string[] = [],
    closeEvents: Array<{ code?: number; reason?: string }> = [];
  let messageListener: ((raw: string | Buffer) => void) | null = null,
    closeListener: ((code?: number, reason?: string) => void) | null = null;
  const transport: ContainerExecBridgeTransport = {
    send: jest.fn((p: string) => {
      sentMessages.push(p);
    }),
    close: jest.fn((code?: number, reason?: string) => {
      closeEvents.push({ code, reason });
    }),
    onMessage: (l) => {
      messageListener = l;
    },
    onClose: (l) => {
      closeListener = l;
    },
  };
  return {
    transport,
    sentMessages,
    closeEvents,
    parsedMessages: () => sentMessages.map((m) => JSON.parse(m)),
    emitClientMessage: (msg: unknown) => {
      messageListener?.(typeof msg === 'string' ? msg : JSON.stringify(msg));
    },
    emitClientClose: (code = 1000, reason = 'normal') => {
      closeListener?.(code, reason);
    },
  };
}

export function createExecDockerClient(options?: { delayStartMs?: number }) {
  const stream = new PassThrough(),
    writtenInputs: string[] = [],
    resizes: Array<{ execId: string; cols: number; rows: number }> = [];
  let streamClosed = false;
  const dockerClient = {
    createExec: jest.fn(async () => ({ id: 'exec-abc' })),
    startExecStream: jest.fn(async (execId: string) => {
      if (options?.delayStartMs) await new Promise((r) => setTimeout(r, options.delayStartMs));
      return {
        execId,
        tty: true,
        stream,
        write: (d: string | Buffer) => {
          writtenInputs.push(Buffer.isBuffer(d) ? d.toString('utf8') : d);
          return true;
        },
        close: () => {
          streamClosed = true;
          if (!stream.destroyed) stream.destroy();
        },
      };
    }),
    resizeExec: jest.fn(async (execId: string, cols: number, rows: number) => {
      resizes.push({ execId, cols, rows });
    }),
    inspectExec: jest.fn(async () => ({ ID: 'exec-abc', Running: false, ExitCode: 0 })),
  } as unknown as DockerMtlsClientLike;
  return { dockerClient, stream, writtenInputs, resizes, isStreamClosed: () => streamClosed };
}
