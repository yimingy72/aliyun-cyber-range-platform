import { ServiceUnavailableException } from '@nestjs/common';
import { KeycloakServiceToken } from '../auth/keycloak-service-token';

export type KeycloakClientCredentials = {
  clientId: string;
  clientSecret: string;
  tokenUrl: string;
  adminUrl: string;
};

export type KeycloakClientOptions = {
  scope?: string;
  timeoutMs?: number;
  unavailableMessage: string;
  onTimeout?: () => Error;
};

export function buildKeycloakRealmAdminUrl(baseUrl: string, realm: string): string {
  return `${baseUrl.replace(/\/$/, '')}/admin/realms/${encodeURIComponent(realm)}`;
}

export class KeycloakClient {
  private readonly serviceToken: KeycloakServiceToken;
  private readonly timeoutMs: number;
  private readonly unavailableMessage: string;
  private readonly onTimeout?: () => Error;

  constructor(options: KeycloakClientOptions) {
    this.serviceToken = new KeycloakServiceToken(options.scope ?? 'kc-admin-api');
    this.timeoutMs = options.timeoutMs ?? 5000;
    this.unavailableMessage = options.unavailableMessage;
    this.onTimeout = options.onTimeout;
  }

  getToken(config: KeycloakClientCredentials): Promise<string> {
    return this.serviceToken.get(config, async (url, init) => {
      const body = await this.requestJson(url, init);
      if (typeof body.access_token !== 'string' || typeof body.expires_in !== 'number') {
        throw new ServiceUnavailableException(this.unavailableMessage);
      }
      return { token: body.access_token, expiresIn: body.expires_in };
    });
  }

  async rawFetch(url: string, init: RequestInit, timeoutMs = this.timeoutMs): Promise<Response> {
    try {
      return await fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
    } catch {
      if (this.onTimeout) {
        throw this.onTimeout();
      }
      throw new ServiceUnavailableException(this.unavailableMessage);
    }
  }

  async requestJson<T = any>(
    url: string,
    init: RequestInit,
    options?: { onNotFound?: () => Error },
  ): Promise<T> {
    const response = await this.rawFetch(url, init);
    if (options?.onNotFound && response.status === 404) {
      throw options.onNotFound();
    }
    if (!response.ok) {
      throw new ServiceUnavailableException(this.unavailableMessage);
    }
    return response.json() as Promise<T>;
  }
}
