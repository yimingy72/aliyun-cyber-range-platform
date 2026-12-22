import { readServerRuntimePublicConfig } from '@/lib/runtime-config';

export const dynamic = 'force-dynamic';

export function GET() {
  const config = readServerRuntimePublicConfig();
  return Response.json(config, {
    headers: {
      'Cache-Control': 'no-store, no-cache, must-revalidate',
    },
  });
}
