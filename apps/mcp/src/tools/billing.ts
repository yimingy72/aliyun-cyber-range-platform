import type { BillingEntriesInput, BillingGroupInput, BillingWindowInput, BindOssBillingInput } from '@aliyun-cyber-range/platform-api-client';
import * as z from 'zod/v4';

import { defineTool, pickOperation, requireClientMethod } from './framework';
import {
  billingAnomaliesInputSchema,
  billingEntriesInputSchema,
  billingEntryDetailInputSchema,
  billingExportPlatformCsvInputSchema,
  billingExportUserCsvInputSchema,
  billingExportUsersCsvInputSchema,
  billingPlatformGroupsInputSchema,
  billingPlatformItemsInputSchema,
  billingSummaryInputSchema,
  billingSyncInputSchema,
  billingUserGroupsInputSchema,
  billingUserItemsInputSchema,
  billingUserSummaryInputSchema,
  billingUsersInputSchema,
  operationSchema,
} from './input-schemas';
import {
  billingAnomalyListOutputSchema,
  billingGroupListOutputSchema,
  billingLineItemListOutputSchema,
  billingSummaryOutputSchema,
  billingSyncOutputSchema,
  billingUserListOutputSchema,
  billingUserSummarySchema,
  csvExportOutputSchema,
  resultOutputSchema,
} from './output-schemas';
import type { ToolDefinition } from './tool-context';

function toCsvExport(fileName: string, csv: string) {
  let quoted = false;
  let hasContent = false;
  let rows = 0;
  for (const char of csv) {
    if (char === '"') quoted = !quoted;
    if (char === '\n' && !quoted) {
      if (hasContent) rows++;
      hasContent = false;
    } else if (char !== '\r') {
      hasContent = true;
    }
  }
  if (hasContent) rows++;
  return { fileName, rowCount: Math.max(rows - 1, 0), csv };
}

const ossBindingSchema = z.object({
  ledgerId: z.string(), bucketName: z.string(), cloudWorkspaceId: z.string(), cloudAccountUid: z.string(), regionId: z.string(),
  effectiveStartAt: z.iso.datetime({ offset: true }), effectiveEndAt: z.iso.datetime({ offset: true }).nullable(),
  declaredAt: z.iso.datetime({ offset: true }), declaredByUserId: z.string(), bucketCreatedAt: z.iso.datetime({ offset: true }),
  verifiedAt: z.iso.datetime({ offset: true }), officialRequestId: z.string(), status: z.enum(['active', 'ended']),
});

export const billingTools: ToolDefinition[] = [
  defineTool('billing_entry_list', {
    requiredScopes: ['billing:read'], inputSchema: billingEntriesInputSchema,
    outputSchema: resultOutputSchema(z.object({ version: z.literal(2), items: z.array(z.record(z.string(), z.unknown())), total: z.number().int().nonnegative() }).passthrough()),
    call: ({ client }, args) => requireClientMethod(client, 'listBillingEntries', 'Billing entries are unavailable')(args as BillingEntriesInput),
  }),
  defineTool('billing_entry_get', {
    requiredScopes: ['billing:read'], inputSchema: billingEntryDetailInputSchema,
    outputSchema: resultOutputSchema(z.object({ entry: z.record(z.string(), z.unknown()), resources: z.array(z.record(z.string(), z.unknown())), events: z.array(z.record(z.string(), z.unknown())) }).passthrough()),
    call({ client }, args) {
      const { entryId, ...window } = args as { entryId: string; startAt?: string; endAt?: string };
      return requireClientMethod(client, 'getBillingEntryDetail', 'Billing entry details are unavailable')(entryId, window);
    },
  }),
  defineTool('billing_monthly_diagnose', {
    requiredScopes: ['billing:read'],
    inputSchema: z.strictObject({
      billingCycle: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
      ledgerIds: z.array(z.string().regex(/^[A-Za-z0-9_-]{1,128}$/)).min(1).max(100).refine((ids) => new Set(ids).size === ids.length),
    }),
    outputSchema: resultOutputSchema(z.object({
      billingCycle: z.string(), coverage: z.literal('official_monthly_diagnostic_only'), complete: z.boolean(),
      billingWrites: z.literal(0), resources: z.array(z.record(z.string(), z.unknown())), queries: z.array(z.record(z.string(), z.unknown())),
    }).passthrough()),
    call: ({ client }, args) => requireClientMethod(client, 'diagnoseBillingMonth', 'Monthly billing diagnostics are unavailable')(args as { billingCycle: string; ledgerIds: string[] }),
  }),
  defineTool('billing_oss_bucket_binding_list', {
    requiredScopes: ['billing:read'], inputSchema: z.object({}).strict(), outputSchema: resultOutputSchema(z.array(ossBindingSchema)),
    call: async ({ client }) => z.array(ossBindingSchema).parse(await client.listOssBillingBindings()),
  }),
  defineTool('billing_oss_bucket_bind', {
    requiredScopes: ['billing:sync', 'settings:write'],
    inputSchema: operationSchema.extend({ bucketName: z.string().regex(/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/), effectiveStartAt: z.iso.datetime({ offset: true }), dedicated: z.literal(true) }).strict(),
    outputSchema: resultOutputSchema(ossBindingSchema),
    async call({ client }, args) {
      const { idempotencyKey: _i, confirmationId: _c, ...payload } = args;
      return ossBindingSchema.parse(await client.bindOssBilling(payload as BindOssBillingInput, pickOperation(args)));
    },
  }),
  defineTool('billing_oss_bucket_create', {
    requiredScopes: ['billing:sync', 'settings:write'],
    inputSchema: operationSchema.extend({ dedicated: z.literal(true) }).strict(), outputSchema: resultOutputSchema(ossBindingSchema),
    call: async ({ client }, args) => ossBindingSchema.parse(await client.createDedicatedOssBucket({ dedicated: true }, pickOperation(args))),
  }),
  defineTool('billing_oss_bucket_binding_end', {
    requiredScopes: ['billing:sync', 'settings:write'],
    inputSchema: operationSchema.extend({ ledgerId: z.string().trim().min(1).max(192) }).strict(), outputSchema: resultOutputSchema(ossBindingSchema),
    call: async ({ client }, args) => ossBindingSchema.parse(await client.endOssBillingBinding(args.ledgerId as string, pickOperation(args))),
  }),
  defineTool('billing_summary_get', {
    requiredScopes: ['billing:read'], inputSchema: billingSummaryInputSchema, outputSchema: billingSummaryOutputSchema,
    call: ({ client }, args) => client.getBillingSummary(args as BillingWindowInput),
  }),
  defineTool('billing_user_list', {
    requiredScopes: ['billing:read'], inputSchema: billingUsersInputSchema, outputSchema: billingUserListOutputSchema,
    call: ({ client }, args) => client.listBillingUsers(args as BillingWindowInput),
  }),
  defineTool('billing_user_summary_get', {
    requiredScopes: ['billing:read'], inputSchema: billingUserSummaryInputSchema, outputSchema: resultOutputSchema(billingUserSummarySchema),
    call({ client }, args) {
      const { userId, ...window } = args as BillingWindowInput & { userId: string };
      return client.getBillingUserSummary(userId, window);
    },
  }),
  defineTool('billing_user_group_list', {
    requiredScopes: ['billing:read'], inputSchema: billingUserGroupsInputSchema, outputSchema: billingGroupListOutputSchema,
    call: ({ client }, args) => client.listBillingUserGroups(args as BillingGroupInput),
  }),
  defineTool('billing_platform_group_list', {
    requiredScopes: ['billing:read'], inputSchema: billingPlatformGroupsInputSchema, outputSchema: billingGroupListOutputSchema,
    call: ({ client }, args) => client.listBillingPlatformGroups(args as BillingWindowInput),
  }),
  defineTool('billing_user_item_list', {
    requiredScopes: ['billing:read'], inputSchema: billingUserItemsInputSchema, outputSchema: billingLineItemListOutputSchema,
    call({ client }, args) {
      const { userId, ...window } = args as BillingWindowInput & { userId: string };
      return client.listBillingUserItems(userId, window);
    },
  }),
  defineTool('billing_platform_item_list', {
    requiredScopes: ['billing:read'], inputSchema: billingPlatformItemsInputSchema, outputSchema: billingLineItemListOutputSchema,
    call: ({ client }, args) => client.listBillingPlatformItems(args as BillingWindowInput),
  }),
  defineTool('billing_anomaly_list', {
    requiredScopes: ['billing:read'], inputSchema: billingAnomaliesInputSchema, outputSchema: billingAnomalyListOutputSchema,
    call: ({ client }, args) => client.listBillingAnomalies(args as BillingWindowInput),
  }),
  defineTool('billing_sync', {
    requiredScopes: ['billing:sync'], inputSchema: billingSyncInputSchema, outputSchema: billingSyncOutputSchema,
    call: ({ client }, args) => client.syncBilling(args as Pick<BillingWindowInput, 'startAt' | 'endAt'>),
  }),
  defineTool('billing_export_platform_csv', {
    requiredScopes: ['billing:read'], inputSchema: billingExportPlatformCsvInputSchema, outputSchema: csvExportOutputSchema,
    call: async ({ client }, args) => toCsvExport('platform-billing.csv', await client.exportPlatformBillingCsv(args as Pick<BillingWindowInput, 'startAt' | 'endAt'>)),
  }),
  defineTool('billing_export_users_csv', {
    requiredScopes: ['billing:read'], inputSchema: billingExportUsersCsvInputSchema, outputSchema: csvExportOutputSchema,
    call: async ({ client }, args) => toCsvExport('billing-users.csv', await client.exportBillingUsersCsv(args as Pick<BillingWindowInput, 'startAt' | 'endAt'>)),
  }),
  defineTool('billing_export_user_csv', {
    requiredScopes: ['billing:read'], inputSchema: billingExportUserCsvInputSchema, outputSchema: csvExportOutputSchema,
    async call({ client }, args) {
      const { userId, ...window } = args as Pick<BillingWindowInput, 'startAt' | 'endAt'> & { userId: string };
      return toCsvExport(`billing-user-${userId}.csv`, await client.exportBillingUserItemsCsv(userId, window));
    },
  }),
];
