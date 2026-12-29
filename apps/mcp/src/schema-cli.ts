import { getRegisteredTools } from './server';
import { queryRuntimeToolSchema } from './tools/framework';

export interface SchemaCliResult {
  exitCode: number;
  stdout: string;
}

export function runSchemaCli(argv: readonly string[]): SchemaCliResult {
  let target: string | undefined;
  let compact = false;
  let includeAllForAudit = false;
  let fields: string[] | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--help' || arg === '-h') {
      return {
        exitCode: 0,
        stdout: [
          'Usage: mcp schema [domain|group|tool] [--compact] [--fields f1,f2] [--all] [--format json]',
          '',
          'Progressive 4-level Schema discovery:',
          '  mcp schema                             Level 1: domains overview',
          '  mcp schema <domain> --compact          Level 2: domain tools (cloud|instances|topology|teaching|platform)',
          '  mcp schema <group|prefix> --compact    Level 3: group/prefix tools (e.g. openstack, range_instance)',
          '  mcp schema <toolName> --compact        Level 4: exact tool contract & parameters',
          '  mcp schema <toolName> --fields a,b     Narrow field projection for leaf tool',
          '  mcp schema --all                       Audit/CI full catalog export (not for routine agent queries)',
        ].join('\n'),
      };
    }
    if (arg === '--compact') {
      compact = true;
    } else if (arg === '--all') {
      includeAllForAudit = true;
    } else if (arg === '--format') {
      i += 1; // json is the canonical structured output format
    } else if (arg.startsWith('--format=')) {
      // ignore format value (always JSON)
    } else if (arg === '--fields' && argv[i + 1]) {
      fields = argv[++i]!.split(',').map((s) => s.trim()).filter(Boolean);
    } else if (arg.startsWith('--fields=')) {
      fields = arg.slice('--fields='.length).split(',').map((s) => s.trim()).filter(Boolean);
    } else if (arg.startsWith('-')) {
      return {
        exitCode: 2,
        stdout: JSON.stringify({
          error: {
            code: 'UNKNOWN_FLAG',
            category: 'validation',
            message: `Unknown flag for schema command: ${arg}`,
            retryable: false,
            hint: 'Use --compact, --fields <a,b>, --all, --format json, or --help.',
          },
        }, null, 2),
      };
    } else if (!target) {
      target = arg;
    }
  }

  const tools = getRegisteredTools();
  const result = queryRuntimeToolSchema(tools, {
    target,
    compact,
    fields,
    includeAllForAudit,
  });

  const exitCode = result.level === 'not_found' || result.level === 'error' ? 1 : 0;
  return {
    exitCode,
    stdout: JSON.stringify(result, null, 2),
  };
}
