import { isIP } from 'node:net';
import type { Prisma } from '@aliyun-cyber-range/database/generated/client';
import { readTopologyRegions } from '@aliyun-cyber-range/scenario-runtime/compiled';
import { deployedDnsPolicy } from '../admin/range-dns-verification.service';

function fields(value: Prisma.JsonValue | undefined): Prisma.JsonObject {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}
function objects(value: Prisma.JsonValue | undefined) {
  return Array.isArray(value) ? value.map(fields) : [];
}
function addresses(value: Prisma.JsonValue | undefined) {
  return Array.isArray(value) && value.every((ip): ip is string => typeof ip === 'string' && Boolean(isIP(ip))) ? value : null;
}
type DnsRow = { nodeId?: string; policyHash?: string; node: string; nic: string; expected: string[]; actual: string[] | null; checkedAt: string | null; status: 'matched' | 'different' | 'unverified' | 'invalid' };

// Project the deployed graph field by field. Raw graphs can contain passwords and guest initialization scripts.
export function teachingRuntimeTopology(graphValue: Prisma.JsonValue, resourcesValue: Prisma.JsonValue) {
  const graph = fields(graphValue), resources = fields(resourcesValue);
  const hosts = fields(resources.hostIds), reports = fields(resources.dnsVerification);
  const dns: DnsRow[] = [];
  const nodes = objects(graph.nodes).flatMap(node => {
    const { id, kind } = node;
    if (typeof id !== 'string' || kind !== 'ecs' && kind !== 'switch' && kind !== 'router') return [];
    const label = typeof node.label === 'string' ? node.label : typeof fields(node.data).label === 'string' ? String(fields(node.data).label) : id;
    const position = fields(node.position);
    const nics = objects(node.nics).flatMap(nic => typeof nic.id === 'string' && typeof nic.switchId === 'string'
      ? [{ id: nic.id, switchId: nic.switchId, privateIp: typeof nic.privateIp === 'string' ? nic.privateIp : '',
        secondaryIps: addresses(nic.secondaryIps) ?? [], securityGroupRules: [] }] : []);
    if (kind === 'ecs' && node.dns) {
      try {
        const policy = deployedDnsPolicy({ runtimeTopologyGraph: { nodes: [node] } }, id);
        const report = fields(reports[id]);
        const sameHost = typeof hosts[id] === 'string' && report.instanceId === hosts[id] && report.policyHash === policy.policyHash;
        const observed = sameHost && (report.status === 'verified' || report.status === 'failed') ? objects(report.actual) : [];
        for (const nic of policy.expected) {
          const sample = observed.find(item => item.nicId === nic.nicId && item.privateIp === nic.privateIp);
          const actual = addresses(sample?.servers);
          dns.push({ nodeId: id, policyHash: policy.policyHash, node: label, nic: nic.nicId, expected: nic.servers, actual,
            checkedAt: actual && typeof report.checkedAt === 'string' ? report.checkedAt : null,
            status: actual === null ? 'unverified' : actual.length === nic.servers.length && actual.every((ip, i) => ip === nic.servers[i]) ? 'matched' : 'different' });
        }
      } catch {
        dns.push({ node: label, nic: '', expected: [], actual: null, checkedAt: null, status: 'invalid' });
      }
    }
    return [{ id, kind, label,
      ...(typeof position.x === 'number' && typeof position.y === 'number' ? { position: { x: position.x, y: position.y } } : {}),
      ...(typeof node.zoneKey === 'string' ? { zoneKey: node.zoneKey } : {}),
      ...(kind === 'switch' && typeof node.cidr === 'string' ? { cidr: node.cidr } : {}),
      ...(kind === 'ecs' ? { nics, privateIp: typeof node.privateIp === 'string' ? node.privateIp : '' } : {}),
    }];
  });
  const ids = new Set(nodes.map(node => node.id));
  const edges = objects(graph.edges).flatMap(({ id, fromNodeId, toNodeId }) =>
    typeof id === 'string' && typeof fromNodeId === 'string' && typeof toNodeId === 'string' && ids.has(fromNodeId) && ids.has(toNodeId)
      ? [{ id, fromNodeId, toNodeId, relationType: 'manual' }] : []);
  return { graph: { nodes, edges, regions: readTopologyRegions(graph.regions) }, dns };
}
