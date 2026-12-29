import { EventEmitter } from 'node:events';

import type {
  DockerContainerCreateOptions,
  DockerIpvlanNetworkCreateSpec,
  DockerIsolatedBridgeNetworkSpec,
  DockerMtlsClientLike,
} from '../../src/container-runtime';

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
  let seq = 0;
  const createdContainers: Array<{ id: string; pid: number; options: DockerContainerCreateOptions }> = [];
  const startedIds: string[] = [];
  const stoppedIds: string[] = [];
  const restartedIds: string[] = [];
  const removedIds: string[] = [];
  const ipvlanNetworks: Array<{ id: string; spec: DockerIpvlanNetworkCreateSpec }> = [];
  const bridgeNetworks: Array<{ id: string; spec: DockerIsolatedBridgeNetworkSpec }> = [];
  const removedNetworks: string[] = [];
  const pulledImages: string[] = [];
  const committed: Array<{ containerId: string; repo: string; tag: string }> = [];
  const pushed: Array<{ repo: string; tag: string }> = [];
  let failOnCreateName: string | null = null;
  let closed = false;
  let healthy = true;

  const client: DockerMtlsClientLike = {
    ping: jest.fn(async () => healthy),
    pullImage: jest.fn(async (image: string) => {
      pulledImages.push(image);
      return { image, statusLines: ['Downloaded'] };
    }),
    createContainer: jest.fn(async (options: DockerContainerCreateOptions) => {
      if (failOnCreateName && options.name.includes(failOnCreateName)) {
        throw new Error(`Simulated Docker create failure on ${options.name}`);
      }
      seq += 1;
      const id = `${hostKey}-ctr-${seq}`;
      const pid = 10_000 + seq;
      createdContainers.push({ id, pid, options });
      return { id, warnings: [] };
    }),
    startContainer: jest.fn(async (id: string) => {
      startedIds.push(id);
      const found = createdContainers.find((c) => c.id === id);
      if (found) found.pid += 100;
    }),
    stopContainer: jest.fn(async (id: string) => {
      stoppedIds.push(id);
    }),
    restartContainer: jest.fn(async (id: string) => {
      restartedIds.push(id);
      const found = createdContainers.find((c) => c.id === id);
      if (found) found.pid += 100;
    }),
    removeContainer: jest.fn(async (id: string) => {
      removedIds.push(id);
    }),
    inspectContainer: jest.fn(async (id: string) => {
      const found = createdContainers.find((c) => c.id === id);
      return {
        Id: id,
        Name: `/${id}`,
        State: { Running: true, Status: 'running', Pid: found?.pid ?? 12_345 },
      };
    }),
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
      seq += 1;
      const id = `${hostKey}-ipvlan-${seq}`;
      ipvlanNetworks.push({ id, spec });
      return { id };
    }),
    createIsolatedBridgeNetwork: jest.fn(async (spec: DockerIsolatedBridgeNetworkSpec) => {
      seq += 1;
      const id = `${hostKey}-bridge-${seq}`;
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
