import { describe, expect, it } from 'vitest';

import { ADMIN_SCOPES } from '../src/auth';
import { createToolRegistry } from '../src/server';

describe('MCP runtime tool schema contracts (independent of markdown skill prose)', () => {
  const tools = createToolRegistry({} as never).listTools(ADMIN_SCOPES, 'admin');
  const adminScopeSet = new Set<string>(ADMIN_SCOPES);

  it('requires every registered tool to reject unknown fields, declare valid scopes, and provide a description', () => {
    expect(tools.length).toBeGreaterThan(0);

    for (const tool of tools) {
      expect(tool.description.trim().length, `${tool.name} description`).toBeGreaterThan(0);
      for (const scope of tool.requiredScopes) {
        expect(adminScopeSet.has(scope), `${tool.name} unknown scope ${scope}`).toBe(true);
      }

      const parsed = tool.inputSchema.safeParse({ __unknownCallerField: true });
      expect(parsed.success, `${tool.name} must reject unknown fields`).toBe(false);
      if (!parsed.success) {
        expect(parsed.error.issues.map((issue) => issue.code), tool.name).toContain('unrecognized_keys');
      }
    }
  });

  it('rejects platform-managed internal fields on range_template_create', () => {
    const createTool = tools.find((tool) => tool.name === 'range_template_create');
    expect(createTool).toBeDefined();
    const input = {
      name: 'Fixture',
      topologyGraph: {
        schemaVersion: '2.0.0',
        nodes: [
          { id: 'router', kind: 'router', label: 'Router' },
          { id: 'switch', kind: 'switch', label: 'Switch', zoneKey: 'zone-a', cidr: '10.0.1.0/24', purpose: 'lab',
            aclRules: [], nat: { snatEnabled: false, dnatMappings: [] } },
        ],
        edges: [{ id: 'edge', fromNodeId: 'router', toNodeId: 'switch', relationType: 'manual' }],
      },
    };
    expect(createTool!.inputSchema.safeParse(input).success).toBe(true);

    for (const forbiddenField of [
      'slug',
      'topologySpec',
      'scenarioTemplateSpec',
      'compiledProvisionSpec',
      'compiledSpec',
      'defaultRegion',
      'defaultZoneId',
    ]) {
      const parsed = createTool!.inputSchema.safeParse({
        ...input,
        [forbiddenField]: 'forbidden',
      });
      expect(parsed.success, `range_template_create must reject ${forbiddenField}`).toBe(false);
      if (!parsed.success) {
        expect(parsed.error.issues, `${forbiddenField} must be rejected as an unknown key`).toEqual(expect.arrayContaining([
          expect.objectContaining({ code: 'unrecognized_keys', keys: expect.arrayContaining([forbiddenField]) }),
        ]));
      }
    }
  });
});
