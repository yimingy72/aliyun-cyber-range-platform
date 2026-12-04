import { fileURLToPath } from 'node:url';

/** @type {import('next').NextConfig} */
const config = {
  devIndicators: false,
  typescript: { tsconfigPath: 'tsconfig.build.json' },
  logging: { incomingRequests: { ignore: [/^\/admin\/callback(?:[/?]|$)/] } },
  // Reuse screen references and URL inputs. Session and business data are read separately.
  experimental: { staleTimes: { dynamic: 120 } },
  outputFileTracingRoot: fileURLToPath(new URL('../../', import.meta.url)),
};

export default config;
