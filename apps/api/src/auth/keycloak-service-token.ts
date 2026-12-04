type ClientCredentials = { tokenUrl: string; clientId: string; clientSecret: string };
type TokenEntry = { credentials: ClientCredentials; expiresAt: number; value: Promise<string> };

// Each Keycloak client owns its cache. Only its credential grant may be shared.
export class KeycloakServiceToken {
  private current?: TokenEntry;

  constructor(private readonly scope?: string) {}

  get(credentials: ClientCredentials, issue: (url: string, init: RequestInit) => Promise<{ token: string; expiresIn: number }>) {
    const previous = this.current;
    if (previous && previous.expiresAt > Date.now() && previous.credentials.tokenUrl === credentials.tokenUrl
      && previous.credentials.clientId === credentials.clientId && previous.credentials.clientSecret === credentials.clientSecret) return previous.value;

    const body = new URLSearchParams({ grant_type: 'client_credentials', client_id: credentials.clientId, client_secret: credentials.clientSecret });
    if (this.scope) body.set('scope', this.scope);
    const issued = issue(credentials.tokenUrl, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body });
    const entry: TokenEntry = { credentials, expiresAt: Infinity, value: issued.then(({ token, expiresIn }) => {
      entry.expiresAt = Date.now() + Math.max(0, expiresIn - 10) * 1000;
      return token;
    }, error => {
      if (this.current === entry) this.current = undefined;
      throw error;
    }) };
    this.current = entry;
    return entry.value;
  }
}
