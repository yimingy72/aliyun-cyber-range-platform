import { createHttpApp } from './http-app';
import { readConfig } from './config';
import { runSchemaCli } from './schema-cli';

async function main() {
  if (process.argv[2] === 'schema') {
    const result = runSchemaCli(process.argv.slice(3));
    process.stdout.write(`${result.stdout}\n`);
    process.exitCode = result.exitCode;
    return;
  }

  const config = readConfig();
  const app = createHttpApp(config);

  await new Promise<void>((resolve) => {
    app.listen(config.port, config.host, resolve);
  });

  process.stdout.write(`mcp listening on http://${config.host}:${config.port}/mcp\n`);
}

void main();
