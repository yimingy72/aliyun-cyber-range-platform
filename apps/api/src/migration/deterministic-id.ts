import { createHash } from 'node:crypto';

export function sha256Hex(input: string | Buffer): string {
  return createHash('sha256').update(input).digest('hex');
}

/**
 * Generates a deterministic, URL-safe migration primary key scoped to the
 * (sourceWorkspaceId, targetWorkspaceId, entityType, sourceKey) tuple.
 * This allows repeated migration executions to be 100% idempotent without
 * altering Prisma schema or requiring external state tables.
 */
export function deterministicMigratedId(
  prefix: string,
  sourceWorkspaceId: string,
  targetWorkspaceId: string,
  sourceKey: string,
): string {
  const digest = sha256Hex(
    JSON.stringify(['openstack-workspace-migration-v1', prefix, sourceWorkspaceId, targetWorkspaceId, sourceKey]),
  ).slice(0, 22);
  return `mig_${prefix}_${digest}`;
}

export function deterministicClassCode(
  sourceWorkspaceId: string,
  targetWorkspaceId: string,
  sourceClassCode: string,
): string {
  const digest = sha256Hex(
    JSON.stringify(['openstack-workspace-migration-class-code-v1', sourceWorkspaceId, targetWorkspaceId, sourceClassCode]),
  ).slice(0, 12);
  return `mig-${digest}`;
}

export function deterministicTaskOperationId(
  sourceWorkspaceId: string,
  targetWorkspaceId: string,
  sourceTaskId: string,
): string {
  const digest = sha256Hex(
    JSON.stringify(['openstack-workspace-migration-task-op-v1', sourceWorkspaceId, targetWorkspaceId, sourceTaskId]),
  ).slice(0, 24);
  return `mig:${digest}`;
}

export function workspaceKeySegment(workspaceId: string): string {
  return sha256Hex(workspaceId).slice(0, 32);
}

/**
 * Matches teaching-template-source.ts versionFingerprint() exactly so migrated
 * TheoryQuestionVersion.templateSource and TheoryAssessmentTask.questions
 * remain valid under TeachingTemplateSource verification.
 */
export function computeTemplateVersionFingerprint(version: {
  modulePathOrRef: string;
  topologyGraph: unknown;
  topologySpec: unknown;
  scenarioTemplateSpec: unknown;
  compiledProvisionSpec: unknown;
  compiledSpec: unknown;
  variableSchema: unknown;
  outputSchema: unknown;
  defaultNetworkPolicy: unknown;
}): string {
  return sha256Hex(
    JSON.stringify([
      version.modulePathOrRef,
      version.topologyGraph,
      version.topologySpec,
      version.scenarioTemplateSpec,
      version.compiledProvisionSpec,
      version.compiledSpec,
      version.variableSchema,
      version.outputSchema,
      version.defaultNetworkPolicy,
    ]),
  );
}
