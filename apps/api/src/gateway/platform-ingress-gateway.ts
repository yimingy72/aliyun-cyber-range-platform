import { timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import net from 'node:net';

import {
  collectLocalHostIpv4s,
  collectPlatformInternalIps,
  resolvePlatformInternalNetworkGuards,
  validateForwardTarget,
  type ForwardTargetGuardOptions,
  type Ipv4CidrEntry,
} from './port-mapping-target-guard';

export type GatewayMappingSpec = {
  id: string;
  publicPort: number;
  targetIp: string;
  targetPort: number;
  protocol?: string;
  label?: string;
};

export type PlatformIngressGatewayLogger = {
  log(message: string): void;
  warn(message: string): void;
  error(message: string): void;
};

export type PlatformIngressGatewayOptions = {
  fetchActiveMappings: () => Promise<GatewayMappingSpec[]>;
  fetchBlockedControlPlaneIps?: () => Promise<ReadonlySet<string>>;
  listenHost?: string;
  syncIntervalMs?: number;
  healthHost?: string;
  healthPort?: number | null;
  refreshToken?: string;
  idleTimeoutMs?: number;
  upstreamConnectTimeoutMs?: number;
  maxConnectionsPerPort?: number;
  /**
   * Test-only hook allowing local loopback echo servers during automated tests.
   * Never populated from environment variables.
   */
  allowLoopbackTargetsForTest?: boolean;
  logger?: PlatformIngressGatewayLogger;
};

type ActiveSession = {
  generation: number;
  clientSocket: net.Socket;
  upstreamSocket: net.Socket;
  destroy(): void;
};

type ActivePortListener = {
  publicPort: number;
  mappingId: string;
  targetIp: string;
  targetPort: number;
  generation: number;
  server: net.Server;
  sessions: Set<ActiveSession>;
};

const DEFAULT_SYNC_INTERVAL_MS = 1_500;
const DEFAULT_HEALTH_HOST = '127.0.0.1';
const DEFAULT_HEALTH_PORT = 3099;
const DEFAULT_IDLE_TIMEOUT_MS = 30 * 60 * 1_000;
const DEFAULT_UPSTREAM_CONNECT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_CONNECTIONS_PER_PORT = 200;
const KEEP_ALIVE_DELAY_MS = 30_000;
const INTERNAL_NETWORK_REFRESH_MS = 60_000;

function safeTokenEquals(expected: string, provided: string | undefined): boolean {
  if (!provided) return false;
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(provided, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export class PlatformIngressGateway {
  private readonly listenHost: string;
  private readonly syncIntervalMs: number;
  private readonly healthHost: string;
  private readonly healthPort: number | null;
  private readonly refreshToken: string | null;
  private readonly idleTimeoutMs: number;
  private readonly upstreamConnectTimeoutMs: number;
  private readonly maxConnectionsPerPort: number;
  private readonly allowLoopbackTargetsForTest: boolean;
  private readonly logger: PlatformIngressGatewayLogger;
  private readonly listeners = new Map<number, ActivePortListener>();

  private blockedInternalIps: Set<string>;
  private blockedInternalCidrs: Ipv4CidrEntry[] = [];
  private blockedLocalIps: Set<string>;
  private lastInternalNetworkRefreshAt = 0;

  private healthServer: http.Server | null = null;
  private resolvedHealthPort: number | null = null;
  private syncTimer: NodeJS.Timeout | null = null;
  private syncInFlight: Promise<void> | null = null;
  private resyncRequested = false;
  private stopped = false;
  private lastSyncAt: string | null = null;
  private lastSyncError: string | null = null;
  private blockedControlPlaneIps: ReadonlySet<string> = new Set();

  constructor(private readonly options: PlatformIngressGatewayOptions) {
    this.listenHost = options.listenHost ?? '0.0.0.0';
    this.syncIntervalMs = Math.max(100, options.syncIntervalMs ?? DEFAULT_SYNC_INTERVAL_MS);
    this.healthHost = options.healthHost ?? DEFAULT_HEALTH_HOST;
    this.healthPort = options.healthPort === undefined ? DEFAULT_HEALTH_PORT : options.healthPort;
    this.refreshToken = options.refreshToken?.trim() || null;
    this.idleTimeoutMs = Math.max(1_000, options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS);
    this.upstreamConnectTimeoutMs = Math.max(
      500,
      options.upstreamConnectTimeoutMs ?? DEFAULT_UPSTREAM_CONNECT_TIMEOUT_MS,
    );
    this.maxConnectionsPerPort = Math.max(
      1,
      options.maxConnectionsPerPort ?? DEFAULT_MAX_CONNECTIONS_PER_PORT,
    );
    this.allowLoopbackTargetsForTest = options.allowLoopbackTargetsForTest === true;
    this.logger = options.logger ?? {
      log: (msg) => console.log(`[PlatformIngressGateway] ${msg}`),
      warn: (msg) => console.warn(`[PlatformIngressGateway] WARN: ${msg}`),
      error: (msg) => console.error(`[PlatformIngressGateway] ERROR: ${msg}`),
    };
    this.blockedInternalIps = collectPlatformInternalIps();
    this.blockedLocalIps = collectLocalHostIpv4s();
  }

  getHealthPort(): number | null {
    return this.resolvedHealthPort;
  }

  getActivePorts(): number[] {
    return [...this.listeners.keys()].sort((a, b) => a - b);
  }

  getStats() {
    let activeConnections = 0;
    for (const listener of this.listeners.values()) {
      activeConnections += listener.sessions.size;
    }
    return {
      status: this.stopped ? 'stopped' : 'ok',
      activeListeners: this.listeners.size,
      activeConnections,
      lastSyncAt: this.lastSyncAt,
      lastSyncError: this.lastSyncError,
    };
  }

  async start(): Promise<void> {
    this.stopped = false;
    await this.refreshInternalNetworkGuards(true);
    if (this.healthPort !== null) {
      await this.startHealthServer();
    }
    await this.syncOnce();
    this.syncTimer = setInterval(() => {
      void this.syncOnce();
    }, this.syncIntervalMs);
    this.syncTimer.unref();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.syncTimer) {
      clearInterval(this.syncTimer);
      this.syncTimer = null;
    }
    if (this.syncInFlight) {
      await this.syncInFlight.catch(() => undefined);
    }
    const closers: Array<Promise<void>> = [];
    for (const [port, entry] of this.listeners.entries()) {
      this.listeners.delete(port);
      closers.push(this.closeListener(entry));
    }
    if (this.healthServer) {
      const server = this.healthServer;
      this.healthServer = null;
      this.resolvedHealthPort = null;
      closers.push(
        new Promise<void>((resolve) => {
          server.close(() => resolve());
          // P2-3: Ensure keep-alive HTTP connections do not stall graceful shutdown.
          server.closeAllConnections?.();
        }),
      );
    }
    await Promise.all(closers);
  }

  async syncOnce(): Promise<void> {
    if (this.stopped) return;
    if (this.syncInFlight) {
      this.resyncRequested = true;
      await this.syncInFlight;
      return;
    }

    const run = async () => {
      try {
        do {
          this.resyncRequested = false;
          if (this.stopped) return;
          await this.reconcileMappings();
        } while (this.resyncRequested && !this.stopped);
      } finally {
        this.syncInFlight = null;
      }
    };

    this.syncInFlight = run();
    await this.syncInFlight;
  }

  private async refreshInternalNetworkGuards(force = false): Promise<void> {
    const now = Date.now();
    if (!force && now - this.lastInternalNetworkRefreshAt < INTERNAL_NETWORK_REFRESH_MS) {
      return;
    }
    this.lastInternalNetworkRefreshAt = now;
    try {
      const resolved = await resolvePlatformInternalNetworkGuards(process.env);
      this.blockedInternalIps = resolved.internalIps;
      this.blockedInternalCidrs = resolved.internalCidrs;
      this.blockedLocalIps = collectLocalHostIpv4s();
    } catch {
      // Retain previous guard sets on transient lookup error.
    }
  }

  private guardOptions(): ForwardTargetGuardOptions {
    return {
      blockedControlPlaneIps: this.blockedControlPlaneIps,
      blockedInternalIps: this.blockedInternalIps,
      blockedInternalCidrs: this.blockedInternalCidrs,
      blockedLocalIps: this.blockedLocalIps,
      gatewayHealthPort: this.resolvedHealthPort ?? this.healthPort ?? undefined,
      allowLoopbackForTest: this.allowLoopbackTargetsForTest,
    };
  }

  private async reconcileMappings(): Promise<void> {
    try {
      await this.refreshInternalNetworkGuards(false);
      if (this.options.fetchBlockedControlPlaneIps) {
        this.blockedControlPlaneIps = await this.options
          .fetchBlockedControlPlaneIps()
          .catch(() => this.blockedControlPlaneIps);
      }
      const rows = await this.options.fetchActiveMappings();
      const desired = new Map<number, GatewayMappingSpec>();
      const guard = this.guardOptions();

      for (const row of rows) {
        const protocol = (row.protocol ?? 'tcp').toLowerCase();
        if (protocol !== 'tcp') continue;
        if (!Number.isInteger(row.publicPort) || row.publicPort < 1 || row.publicPort > 65535) {
          this.logger.warn(`Skipping mapping ${row.id}: invalid publicPort ${String(row.publicPort)}`);
          continue;
        }
        if (this.resolvedHealthPort && row.publicPort === this.resolvedHealthPort) {
          this.logger.warn(`Skipping mapping ${row.id}: publicPort ${row.publicPort} collides with health port`);
          continue;
        }
        const check = validateForwardTarget(row.targetIp, row.targetPort, guard);
        if (!check.ok) {
          this.logger.warn(
            `Rejected unsafe mapping ${row.id} (:${row.publicPort} -> ${row.targetIp}:${row.targetPort}): ${check.reason}`,
          );
          continue;
        }
        desired.set(row.publicPort, {
          ...row,
          targetIp: check.targetIp,
          targetPort: check.targetPort,
          protocol: 'tcp',
        });
      }

      // 1. Immediately close listeners for released or invalid ports.
      const closePromises: Array<Promise<void>> = [];
      for (const [port, entry] of this.listeners.entries()) {
        if (!desired.has(port)) {
          this.listeners.delete(port);
          this.logger.log(`Closing released port listener :${port} (mapping=${entry.mappingId})`);
          closePromises.push(this.closeListener(entry));
        }
      }
      if (closePromises.length > 0) {
        await Promise.all(closePromises);
      }

      // 2. Open new listeners or smoothly retarget existing listeners.
      for (const [port, mapping] of desired.entries()) {
        if (this.stopped) return;
        const existing = this.listeners.get(port);
        if (existing) {
          const targetChanged =
            existing.targetIp !== mapping.targetIp ||
            existing.targetPort !== mapping.targetPort ||
            existing.mappingId !== mapping.id;
          if (targetChanged) {
            this.logger.log(
              `Retargeting :${port} from ${existing.targetIp}:${existing.targetPort} to ${mapping.targetIp}:${mapping.targetPort}`,
            );
            const previousGen = existing.generation;
            existing.generation += 1;
            existing.mappingId = mapping.id;
            existing.targetIp = mapping.targetIp;
            existing.targetPort = mapping.targetPort;
            this.destroySessionsUpToGeneration(existing, previousGen);
          }
          continue;
        }
        await this.openListener(mapping);
      }

      this.lastSyncAt = new Date().toISOString();
      this.lastSyncError = null;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.lastSyncError = message;
      this.logger.error(`Port mapping sync failed: ${message}`);
    }
  }

  private async openListener(mapping: GatewayMappingSpec): Promise<void> {
    const entry: ActivePortListener = {
      publicPort: mapping.publicPort,
      mappingId: mapping.id,
      targetIp: mapping.targetIp,
      targetPort: mapping.targetPort,
      generation: 1,
      server: null as unknown as net.Server,
      sessions: new Set<ActiveSession>(),
    };

    const server = net.createServer((clientSocket) => {
      this.handleClientConnection(entry, clientSocket);
    });
    entry.server = server;

    server.on('error', (err) => {
      this.logger.error(`Listener error on :${entry.publicPort}: ${err.message}`);
      if (this.listeners.get(entry.publicPort) === entry) {
        this.listeners.delete(entry.publicPort);
      }
      this.destroyAllSessions(entry);
      try {
        server.close();
      } catch {
        // Ignore close errors.
      }
    });

    await new Promise<void>((resolve) => {
      const onError = (err: Error) => {
        this.logger.error(`Failed to bind :${mapping.publicPort}: ${err.message}`);
        server.removeListener('listening', onListening);
        resolve();
      };
      const onListening = () => {
        server.removeListener('error', onError);
        this.listeners.set(mapping.publicPort, entry);
        this.logger.log(
          `Listening on ${this.listenHost}:${mapping.publicPort} -> ${mapping.targetIp}:${mapping.targetPort} (mapping=${mapping.id})`,
        );
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(mapping.publicPort, this.listenHost);
    });
  }

  private handleClientConnection(entry: ActivePortListener, clientSocket: net.Socket): void {
    if (this.stopped || this.listeners.get(entry.publicPort) !== entry) {
      clientSocket.destroy();
      return;
    }
    if (entry.sessions.size >= this.maxConnectionsPerPort) {
      this.logger.warn(
        `Connection limit (${this.maxConnectionsPerPort}) reached on :${entry.publicPort}; rejecting client.`,
      );
      clientSocket.destroy();
      return;
    }

    const targetCheck = validateForwardTarget(entry.targetIp, entry.targetPort, this.guardOptions());
    if (!targetCheck.ok) {
      this.logger.warn(
        `Blocked runtime connection on :${entry.publicPort} -> ${entry.targetIp}:${entry.targetPort}: ${targetCheck.reason}`,
      );
      clientSocket.destroy();
      return;
    }

    const sessionGeneration = entry.generation;
    clientSocket.setNoDelay(true);
    clientSocket.setKeepAlive(true, KEEP_ALIVE_DELAY_MS);
    clientSocket.setTimeout(this.idleTimeoutMs);

    const upstreamSocket = net.createConnection({
      host: targetCheck.targetIp,
      port: targetCheck.targetPort,
    });
    upstreamSocket.setNoDelay(true);
    upstreamSocket.setKeepAlive(true, KEEP_ALIVE_DELAY_MS);

    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      clearTimeout(connectTimer);
      // P2-3: Deleting this exact session object guarantees stale close events
      // from an older generation can NEVER underflow or decrement new connections.
      entry.sessions.delete(session);
      if (!clientSocket.destroyed) clientSocket.destroy();
      if (!upstreamSocket.destroyed) upstreamSocket.destroy();
    };

    const session: ActiveSession = {
      generation: sessionGeneration,
      clientSocket,
      upstreamSocket,
      destroy: cleanup,
    };
    entry.sessions.add(session);

    const connectTimer = setTimeout(() => {
      if (!upstreamSocket.destroyed) {
        upstreamSocket.destroy(new Error('Upstream connect timeout'));
      }
      cleanup();
    }, this.upstreamConnectTimeoutMs);
    connectTimer.unref();

    upstreamSocket.once('connect', () => {
      clearTimeout(connectTimer);
      if (cleaned) return;
      upstreamSocket.setTimeout(this.idleTimeoutMs);
      clientSocket.pipe(upstreamSocket);
      upstreamSocket.pipe(clientSocket);
    });

    clientSocket.on('timeout', cleanup);
    upstreamSocket.on('timeout', cleanup);
    clientSocket.on('error', cleanup);
    upstreamSocket.on('error', cleanup);
    clientSocket.on('close', cleanup);
    upstreamSocket.on('close', cleanup);
  }

  private destroySessionsUpToGeneration(entry: ActivePortListener, maxGeneration: number): void {
    for (const session of [...entry.sessions]) {
      if (session.generation <= maxGeneration) {
        session.destroy();
      }
    }
  }

  private destroyAllSessions(entry: ActivePortListener): void {
    for (const session of [...entry.sessions]) {
      session.destroy();
    }
  }

  private closeListener(entry: ActivePortListener): Promise<void> {
    this.destroyAllSessions(entry);
    return new Promise<void>((resolve) => {
      try {
        entry.server.close(() => resolve());
      } catch {
        resolve();
      }
    });
  }

  private startHealthServer(): Promise<void> {
    const server = http.createServer((req, res) => {
      const urlPath = (req.url ?? '/').split('?')[0];
      if (req.method === 'GET' && urlPath === '/healthz') {
        const payload = JSON.stringify(this.getStats());
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(payload);
        return;
      }
      if (req.method === 'POST' && urlPath === '/internal/refresh') {
        if (this.refreshToken) {
          const provided =
            typeof req.headers['x-gateway-refresh-token'] === 'string'
              ? req.headers['x-gateway-refresh-token']
              : undefined;
          if (!safeTokenEquals(this.refreshToken, provided)) {
            res.writeHead(401, { 'content-type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: 'Unauthorized' }));
            return;
          }
        }
        void this.syncOnce()
          .then(() => {
            res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: true, ...this.getStats() }));
          })
          .catch((err) => {
            res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
            res.end(
              JSON.stringify({
                ok: false,
                error: err instanceof Error ? err.message : String(err),
              }),
            );
          });
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Not Found' }));
    });

    this.healthServer = server;
    return new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.healthPort ?? DEFAULT_HEALTH_PORT, this.healthHost, () => {
        server.removeListener('error', reject);
        // P2-3: Attach post-listen error listener so runtime HTTP server errors never crash the process.
        server.on('error', (err) => {
          this.logger.error(`Health server error: ${err.message}`);
        });
        const addr = server.address();
        this.resolvedHealthPort =
          addr && typeof addr === 'object' ? addr.port : (this.healthPort ?? DEFAULT_HEALTH_PORT);
        this.logger.log(
          `Health endpoint listening on http://${this.healthHost}:${this.resolvedHealthPort}/healthz`,
        );
        resolve();
      });
    });
  }
}
