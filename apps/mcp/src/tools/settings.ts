import type { CloudAccountContext, SaveCloudAccountInput } from '@aliyun-cyber-range/platform-api-client';
import * as z from 'zod/v4';

import { defineTool, pickOperation, requireClientMethod } from './framework';
import { cloudConfigGetInputSchema, cloudConfigUpdateInputSchema, operationSchema } from './input-schemas';
import { resultOutputSchema } from './output-schemas';
import type { ToolDefinition } from './tool-context';

function maskCloudConfig(snapshot: Record<string, unknown>) {
  return {
    ...snapshot,
    accessKeyId: snapshot.accessKeyId ? '********' : '',
    accessKeySecret: snapshot.accessKeySecret ? '********' : '',
  };
}

const providerEnum = z.enum(['alibaba_cloud', 'openstack']);
const optStr = (max: number) => z.string().trim().min(1).max(max).optional();

const openStackEndpointOverridesFields = {
  identity: optStr(512), compute: optStr(512), network: optStr(512), image: optStr(512), volumev3: optStr(512), objectStore: optStr(512),
};
const openStackContainerHostPoolFields = {
  managementNetworkId: optStr(128), managementSubnetId: optStr(128), managementSubnetCidr: optStr(64),
  managementSecurityGroupId: optStr(128), goldenImageId: optStr(128), flavorName: optStr(128), availabilityZone: optStr(128),
  externalPlatformMode: z.boolean().optional(), platformSourceCidrs: z.array(z.string()).max(32).optional(),
  controlPlaneCidrs: z.array(z.string()).max(32).optional(), bootstrapEndpointUrl: optStr(512),
  registryPullHost: optStr(255), registryCaCertPem: z.string().max(32768).optional(),
};
const openStackContainerRegistryViewFields = {
  type: z.enum(['harbor', 'oci_registry']).optional(), url: optStr(512), pullHost: optStr(255),
  project: optStr(128), username: optStr(128), hasPassword: z.boolean().optional(),
  caCertPem: z.string().max(32768).optional(), insecureSkipVerify: z.boolean().optional(),
};
const openStackProviderConfigBaseFields = {
  authUrl: z.string().trim().min(1).max(512),
  authType: z.enum(['application_credential', 'password']),
  projectId: optStr(128), projectName: optStr(128), userDomainName: optStr(128), projectDomainName: optStr(128),
  externalNetworkId: optStr(128), externalNetworkName: optStr(128), insecure: z.boolean().optional(),
  caCert: z.string().max(32768).optional(), novncPublicBaseUrl: optStr(512), novncUpstreamUrl: optStr(512),
  swiftPublicBaseUrl: optStr(512), swiftBrowserDirect: z.boolean().optional(), dnsNameservers: z.array(z.string()).max(8).optional(),
  bootFromVolume: z.boolean().optional(), endpointInterface: z.enum(['public', 'internal']).optional(),
  powerStopMode: z.enum(['os-stop', 'shelve']).optional(), targetAccessMode: z.enum(['direct_fip', 'platform_port_mapping']).optional(),
  platformIngressHost: optStr(255),
};
const openStackProviderConfigSchema = z.object({
  ...openStackProviderConfigBaseFields,
  containerHostPool: z.object(openStackContainerHostPoolFields).strict().optional(),
  containerRegistry: z.object({ ...openStackContainerRegistryViewFields, password: z.string().max(512).optional() }).strict().optional(),
  endpointOverrides: z.object(openStackEndpointOverridesFields).strict().optional(),
}).strict();
const openStackProviderConfigViewSchema = z.object({
  ...openStackProviderConfigBaseFields,
  containerHostPool: z.object(openStackContainerHostPoolFields).passthrough().optional(),
  containerRegistry: z.object(openStackContainerRegistryViewFields).passthrough().optional(),
  endpointOverrides: z.object(openStackEndpointOverridesFields).passthrough().optional(),
}).passthrough();

const cloudContextSchema = z.object({
  cloudWorkspaceId: z.string().optional(), id: z.string(), provider: providerEnum, displayName: z.string(),
  accountUid: z.string(), regionId: z.string(), zoneId: z.string(), isActive: z.boolean(),
  status: z.enum(['provisioning', 'ready', 'degraded', 'disabled']), imageImportBucket: z.string(),
  providerConfig: openStackProviderConfigViewSchema.nullable().optional(), bucketStatus: z.string(), lastVerifiedAt: z.string().nullable().optional(),
});
const sensitiveKey = z.string().trim().min(1).refine((v) => v !== '********', 'Masked access keys cannot be reused').describe('敏感凭据，仅用于明确授权的云账号操作；不得回显。');
const cloudWorkspaceSchema = z.object({
  id: z.string(), provider: providerEnum, accountUid: z.string().nullable(), displayName: z.string(),
  isReadOnly: z.boolean(), activeCloudAccountContextId: z.string().nullable(), contexts: z.array(cloudContextSchema),
  capabilities: z.object({
    provisioning: z.boolean(), rangeProvisioning: z.boolean().optional(), imageImport: z.boolean(),
    imageExport: z.boolean().optional(), objectStorage: z.boolean().optional(), billingSync: z.boolean(),
    powerControl: z.boolean().optional(), nodeReset: z.boolean().optional(), expiryUpdate: z.boolean().optional(),
    guestDnsCommand: z.boolean().optional(), platformBackup: z.boolean().optional(),
    containerSingle: z.boolean().optional(), containerNetwork: z.boolean().optional(), containerMixedNetwork: z.boolean().optional(),
  }),
});
const openStackProbeInput = z.object({
  cloudAccountContextId: z.string().trim().min(1).optional(),
  accessKeyId: sensitiveKey.optional(), accessKeySecret: sensitiveKey.optional(),
  regionId: z.string().trim().min(1).optional(), providerConfig: openStackProviderConfigSchema.optional(),
}).strict();
const cloudConfigOutput = resultOutputSchema(z.object({ provider: providerEnum, defaultRegion: z.string(), defaultZoneId: z.string() }).passthrough());
const safeCloudContext = (value: CloudAccountContext) => cloudContextSchema.parse(value);

export const settingsTools: ToolDefinition[] = [
  defineTool('cloud_workspace_list', {
    requiredScopes: ['settings:read'], inputSchema: z.object({}).strict(), outputSchema: resultOutputSchema(z.array(cloudWorkspaceSchema)),
    call: async ({ client }) => z.array(cloudWorkspaceSchema).parse(await client.listCloudWorkspaces()),
  }),
  defineTool('cloud_workspace_switch', {
    requiredScopes: ['settings:write'], inputSchema: z.object({ cloudWorkspaceId: z.string().trim().min(1).max(192) }).strict(),
    outputSchema: resultOutputSchema(cloudWorkspaceSchema),
    call: async ({ client }, args) => cloudWorkspaceSchema.parse(await client.switchCloudWorkspace(args.cloudWorkspaceId as string)),
  }),
  defineTool('cloud_account_bind', {
    requiredScopes: ['settings:write'],
    inputSchema: operationSchema.extend({
      provider: providerEnum, cloudWorkspaceId: optStr(192), displayName: optStr(80),
      regionId: z.string().trim().min(1).optional(), zoneId: z.string().trim().min(1).optional(),
      accessKeyId: sensitiveKey, accessKeySecret: sensitiveKey, imageImportBucket: z.string().max(63).optional(),
      providerConfig: openStackProviderConfigSchema.optional(),
    }).strict(),
    outputSchema: resultOutputSchema(cloudContextSchema),
    async call({ client }, args) {
      const { idempotencyKey: _i, confirmationId: _c, ...payload } = args;
      return safeCloudContext(await client.saveCloudAccountBinding(payload as SaveCloudAccountInput, pickOperation(args)));
    },
  }),
  defineTool('cloud_account_remove', {
    requiredScopes: ['settings:write'],
    inputSchema: operationSchema.extend({ cloudWorkspaceId: z.string().trim().min(1).max(192) }).strict(),
    outputSchema: resultOutputSchema(z.object({ id: z.string(), provider: providerEnum, accountUid: z.string(), displayName: z.string(), deletedAt: z.string(), retainedData: z.literal(true) })),
    async call({ client }, args) {
      return z.object({ id: z.string(), provider: providerEnum, accountUid: z.string(), displayName: z.string(), deletedAt: z.string(), retainedData: z.literal(true) })
        .parse(await client.deleteCloudWorkspace(args.cloudWorkspaceId as string, pickOperation(args)));
    },
  }),
  defineTool('cloud_account_context_list', {
    requiredScopes: ['settings:read'], inputSchema: z.object({ includeInactive: z.boolean().optional() }).strict(),
    outputSchema: resultOutputSchema(z.array(cloudContextSchema)),
    call: async ({ client }, args) => (await client.listCloudAccountContexts(args.includeInactive === true)).map(safeCloudContext),
  }),
  defineTool('cloud_account_instance_type_availability', {
    requiredScopes: ['settings:read'],
    inputSchema: z.object({ cloudAccountContextId: z.string().trim().min(1), cpu: z.number().int().min(1).max(1024), memory: z.number().int().min(1).max(4096) }).strict(),
    outputSchema: resultOutputSchema(z.object({
      cpu: z.number(), memory: z.number(), regionId: z.string(), zoneId: z.string(), exactAvailable: z.boolean(),
      matches: z.array(z.object({ instanceTypeId: z.string(), cpu: z.number(), memoryGiB: z.number(), family: z.string().nullable(), generation: z.string().nullable(), architecture: z.string().nullable() })),
      warning: z.string().nullable(),
    })),
    call: ({ client }, args) => client.getCloudAccountInstanceTypeAvailability(args.cloudAccountContextId as string, args.cpu as number, args.memory as number),
  }),
  defineTool('cloud_config_get', {
    requiredScopes: ['settings:read'], inputSchema: cloudConfigGetInputSchema, outputSchema: cloudConfigOutput,
    call: async ({ client }) => maskCloudConfig(await client.fetchCloudConfig()),
  }),
  defineTool('cloud_config_update', {
    requiredScopes: ['settings:write'], inputSchema: cloudConfigUpdateInputSchema, outputSchema: cloudConfigOutput,
    async call({ client }, args) {
      const { idempotencyKey: _i, confirmationId: _c, ...payload } = args;
      return maskCloudConfig(await client.saveCloudConfig(payload, pickOperation(args)));
    },
  }),
  defineTool('openstack_account_save', {
    requiredScopes: ['settings:write'],
    inputSchema: operationSchema.extend({
      cloudWorkspaceId: optStr(192), displayName: optStr(80),
      regionId: z.string().trim().min(1).optional(), zoneId: z.string().trim().min(1).optional(),
      accessKeyId: sensitiveKey, accessKeySecret: sensitiveKey, providerConfig: openStackProviderConfigSchema,
    }).strict(),
    outputSchema: resultOutputSchema(cloudContextSchema),
    async call({ client }, args) {
      const { idempotencyKey: _i, confirmationId: _c, ...rest } = args;
      return safeCloudContext(await client.saveCloudAccountBinding({ ...(rest as Omit<SaveCloudAccountInput, 'provider'>), provider: 'openstack' }, pickOperation(args)));
    },
  }),
  defineTool('openstack_connection_test', {
    requiredScopes: ['settings:read'], inputSchema: openStackProbeInput,
    outputSchema: resultOutputSchema(z.object({
      ok: z.literal(true), provider: z.literal('openstack'), valid: z.literal(true),
      projectId: z.string(), accountUid: z.string(), regions: z.array(z.string()), services: z.array(z.string()),
      expiresAt: z.string(), clockSkewSeconds: z.number().optional(), clockSkewWarning: z.string().optional(),
    }).passthrough()),
    call({ client }, args) {
      if (typeof args.cloudAccountContextId === 'string' && args.cloudAccountContextId.trim()) {
        return requireClientMethod(client, 'testSavedOpenStackConnection', 'OpenStack 连通性测试接口不可用。')(args.cloudAccountContextId.trim());
      }
      return requireClientMethod(client, 'testOpenStackConnection', 'OpenStack 连通性测试接口不可用。')({
        accessKeyId: String(args.accessKeyId ?? ''), accessKeySecret: String(args.accessKeySecret ?? ''),
        regionId: args.regionId as string | undefined, providerConfig: args.providerConfig as NonNullable<SaveCloudAccountInput['providerConfig']>,
      });
    },
  }),
  defineTool('openstack_resource_discover', {
    requiredScopes: ['settings:read'], inputSchema: openStackProbeInput,
    outputSchema: resultOutputSchema(z.object({
      provider: z.literal('openstack'), accountUid: z.string(), projectId: z.string(), selectedRegionId: z.string(),
      regions: z.array(z.object({ id: z.string() }).passthrough()),
      availabilityZones: z.array(z.object({ zoneName: z.string(), available: z.boolean() }).passthrough()),
      externalNetworks: z.array(z.object({ id: z.string(), name: z.string() }).passthrough()),
      flavors: z.array(z.object({ id: z.string(), name: z.string(), vcpus: z.number(), ram: z.number(), disk: z.number() }).passthrough()),
    }).passthrough()),
    call: ({ client }, args) => requireClientMethod(client, 'discoverOpenStackResources', 'OpenStack 资源发现接口不可用。')(args),
  }),
  defineTool('openstack_pricing_get', {
    requiredScopes: ['billing:read'], inputSchema: z.object({}).strict(),
    outputSchema: resultOutputSchema(z.object({
      billingSource: z.literal('internal_estimate'), billingSourceLabel: z.string(),
      pricingStatus: z.enum(['configured', 'unconfigured']), pricingStatusLabel: z.string(),
      currentVersion: z.record(z.string(), z.unknown()).nullable(), versions: z.array(z.record(z.string(), z.unknown())),
    }).passthrough()),
    call: ({ client }) => requireClientMethod(client, 'getOpenStackPricing', 'OpenStack 价格表查询接口不可用。')(),
  }),
];
