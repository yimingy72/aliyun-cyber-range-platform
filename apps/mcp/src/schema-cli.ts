import { getRegisteredTools } from './server';
import { queryRuntimeToolSchema } from './tools/framework';

export interface SchemaCliResult {
  exitCode: number;
  stdout: string;
}

function cliValidationError(code: string, message: string, hint: string): SchemaCliResult {
  return {
    exitCode: 2,
    stdout: JSON.stringify({
      error: {
        code,
        category: 'validation',
        message,
        retryable: false,
        hint,
      },
    }, null, 2),
  };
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
      const next = argv[i + 1];
      if (!next || next.startsWith('-')) {
        return cliValidationError('MISSING_FLAG_VALUE', '--format requires a value.', 'Pass --format json.');
      }
      if (next !== 'json') {
        return cliValidationError('UNSUPPORTED_FORMAT', `Unsupported format: ${next}`, 'Only --format json is supported.');
      }
      i += 1;
    } else if (arg.startsWith('--format=')) {
      const val = arg.slice('--format='.length);
      if (!val || val.startsWith('-') || val !== 'json') {
        return cliValidationError('UNSUPPORTED_FORMAT', `Unsupported format: ${val || '(empty)'}`, 'Only --format json is supported.');
      }
    } else if (arg === '--fields') {
      const next = argv[i + 1];
      if (!next || next.startsWith('-')) {
        return cliValidationError('MISSING_FLAG_VALUE', '--fields requires a comma-separated field list.', 'Example: --fields effect,risk,confirmation');
      }
      const parsed = next.split(',').map((s) => s.trim()).filter(Boolean);
      if (parsed.length === 0) {
        return cliValidationError('INVALID_FIELDS', '--fields must include at least one non-empty field name.', 'Example: --fields effect,risk,confirmation');
      }
      fields = parsed;
      i += 1;
    } else if (arg.startsWith('--fields=')) {
      const val = arg.slice('--fields='.length);
      if (!val || val.startsWith('-')) {
        return cliValidationError('MISSING_FLAG_VALUE', '--fields requires a comma-separated field list.', 'Example: --fields effect,risk,confirmation');
      }
      const parsed = val.split(',').map((s) => s.trim()).filter(Boolean);
      if (parsed.length === 0) {
        return cliValidationError('INVALID_FIELDS', '--fields must include at least one non-empty field name.', 'Example: --fields effect,risk,confirmation');
      }
      fields = parsed;
    } else if (arg.startsWith('-')) {
      return cliValidationError(
        'UNKNOWN_FLAG',
        `Unknown flag for schema command: ${arg}`,
        'Use --compact, --fields <a,b>, --all, --format json, or --help.',
      );
    } else if (!target) {
      target = arg;
    } else {
      return cliValidationError(
        'TOO_MANY_ARGUMENTS',
        `Unexpected extra positional argument: ${arg}`,
        'Pass at most one [domain|group|tool] target.',
      );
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
