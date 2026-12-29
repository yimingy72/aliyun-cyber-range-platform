import { describe, expect, it } from 'vitest';
import {
  MCP_TOOL_CATALOG,
  MCP_TOOL_DOMAINS,
  queryMcpToolSchema,
  suggestSimilarTools,
} from './mcp-tool-catalog';

describe('MCP_TOOL_CATALOG DWS metadata and progressive schema query', () => {
  it('assigns valid domain, skill, effect, risk, confirmation, and annotations to every tool', () => {
    const domainIds = new Set(MCP_TOOL_DOMAINS.map((d) => d.id));
    const skillIds = new Set(MCP_TOOL_DOMAINS.map((d) => d.skill));

    expect(MCP_TOOL_CATALOG.length).toBe(117);
    for (const entry of MCP_TOOL_CATALOG) {
      expect(domainIds.has(entry.domain), entry.name).toBe(true);
      expect(skillIds.has(entry.skill), entry.name).toBe(true);
      expect(entry.effect).toBe(entry.operationType);
      expect(['low', 'medium', 'high']).toContain(entry.risk);
      expect(['not_required', 'user_required']).toContain(entry.confirmation);
      expect(entry.annotations.readOnlyHint).toBe(entry.effect === 'read');
      expect(entry.annotations.destructiveHint).toBe(entry.effect === 'destructive');
      if (entry.effect === 'destructive') {
        expect(entry.confirmation, `${entry.name} destructive must require user confirmation`).toBe('user_required');
        expect(entry.risk, `${entry.name} destructive must be high risk`).toBe('high');
      }
    }
  });

  it('supports 4-level progressive schema discovery and blocks unfiltered --all without audit flag', () => {
    const l1 = queryMcpToolSchema();
    expect(l1.level).toBe('domains');
    if (l1.level === 'domains') {
      expect(l1.totalTools).toBe(117);
      expect(l1.domains.map((d) => d.domain)).toEqual(['cloud', 'instances', 'topology', 'teaching', 'platform']);
      expect(l1.domains.reduce((sum, d) => sum + d.toolCount, 0)).toBe(117);
      expect(l1.domains.every((d) => d.toolCount > 0)).toBe(true);
    }

    const l2 = queryMcpToolSchema({ target: 'topology', compact: true });
    expect(l2.level).toBe('domain');
    if (l2.level === 'domain') {
      expect(l2.skill).toBe('cyber-range-topology');
      expect(l2.toolCount).toBe(33);
      expect(l2.tools.some((t) => t.name === 'range_template_create')).toBe(true);
    }

    const l3 = queryMcpToolSchema({ target: 'openstack', compact: true });
    expect(l3.level).toBe('group');
    if (l3.level === 'group') {
      expect(l3.tools.map((t) => t.name)).toEqual(
        expect.arrayContaining(['openstack_account_save', 'openstack_connection_test', 'openstack_resource_discover', 'openstack_pricing_get']),
      );
    }

    const l4 = queryMcpToolSchema({
      target: 'range_instance_node_reset',
      compact: true,
      fields: ['effect', 'confirmation', 'risk'],
    });
    expect(l4.level).toBe('leaf');
    if (l4.level === 'leaf') {
      expect(l4.tool).toEqual({
        name: 'range_instance_node_reset',
        effect: 'destructive',
        risk: 'high',
        confirmation: 'user_required',
      });
    }

    const blockedAll = queryMcpToolSchema({ target: '--all' });
    expect(blockedAll.level).toBe('error');

    const auditAll = queryMcpToolSchema({ includeAllForAudit: true, compact: true });
    expect(auditAll.level).toBe('all');
    if (auditAll.level === 'all') {
      expect(auditAll.totalTools).toBe(117);
    }
  });

  it('suggests similar tools on unknown names', () => {
    const missing = queryMcpToolSchema({ target: 'range_instance_destory' });
    expect(missing.level).toBe('not_found');
    if (missing.level === 'not_found') {
      expect(missing.suggestions).toContain('range_instance_destroy');
    }
    expect(suggestSimilarTools('teaching_class_lst')).toContain('teaching_class_list');
  });
});
