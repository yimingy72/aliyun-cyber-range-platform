import type { IncomingMessage, Server } from 'node:http';

export type HttpUpgradePredicate = (req: IncomingMessage) => boolean;

const kAllowedUpgradePredicates = Symbol('aliyunCyberRange.allowedUpgradePredicates');

type SelectiveUpgradeHttpServer = Server & {
  shouldUpgradeCallback?: (req: IncomingMessage) => boolean;
  [kAllowedUpgradePredicates]?: Set<HttpUpgradePredicate>;
};

export function isWebSocketUpgradeRequest(
  req: Pick<IncomingMessage, 'method' | 'headers'>,
): boolean {
  if (typeof req.method !== 'string' || req.method.toUpperCase() !== 'GET') {
    return false;
  }
  const rawUpgrade = req.headers?.upgrade;
  const normalized = Array.isArray(rawUpgrade) ? rawUpgrade.join(',') : rawUpgrade;
  if (typeof normalized !== 'string' || !normalized.trim()) {
    return false;
  }
  return normalized
    .split(',')
    .some((token) => token.trim().toLowerCase() === 'websocket');
}

/**
 * Installs an explicit allowlist `shouldUpgradeCallback` on a Node.js `http.Server`.
 *
 * Node.js defaults `server.shouldUpgradeCallback` to `() => server.listenerCount('upgrade') > 0`,
 * which diverts EVERY request carrying an `Upgrade` header (including Java `HttpClient`'s default
 * `Upgrade: h2c` on plain HTTP/1.1 `POST` requests) away from the normal `'request'` pipeline.
 *
 * By explicitly installing a selective callback backed by registered route predicates, only
 * genuine WebSocket handshakes targeting registered WebSocket paths enter the `'upgrade'` event;
 * all other requests (such as `Upgrade: h2c` or unsupported `Upgrade: websocket` routes) remain
 * on the standard HTTP/1.1 request pipeline and receive normal NestJS/Express responses.
 */
export function ensureSelectiveHttpUpgradePolicy(
  httpServer: Server | null | undefined,
  predicate?: HttpUpgradePredicate,
): void {
  if (!httpServer || typeof httpServer !== 'object') {
    return;
  }
  const target = httpServer as SelectiveUpgradeHttpServer;
  let predicates = target[kAllowedUpgradePredicates];
  if (!predicates) {
    predicates = new Set<HttpUpgradePredicate>();
    target[kAllowedUpgradePredicates] = predicates;
    target.shouldUpgradeCallback = (req: IncomingMessage) => {
      for (const match of predicates!) {
        if (match(req)) {
          return true;
        }
      }
      return false;
    };
  }
  if (predicate) {
    predicates.add(predicate);
  }
}
