import type { SessionUserProfile } from './admin-auth.types';

export type RequestAuthContext = {
  user: SessionUserProfile;
  source: 'web' | 'mcp' | 'system';
  oauthClientId: string | null;
  oidcIdentity?: { issuer: string; subject: string };
  cloudWorkspaceId?: string | null;
  delegatedScopes?: string[];
};

export type AuthenticatedPlatformRequest = {
  headers: Record<string, string | undefined>;
  originalUrl?: string;
  url?: string;
  method?: string;
  adminUser: SessionUserProfile;
  authContext: RequestAuthContext;
};
