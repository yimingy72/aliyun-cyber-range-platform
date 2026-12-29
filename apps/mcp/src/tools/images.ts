import * as z from 'zod/v4';

import { defineTool, pickOperation } from './framework';
import {
  imageAssetOperationInputSchema,
  imageCatalogCustomDeleteInputSchema,
  imageCatalogListInputSchema,
  imageCatalogSyncInputSchema,
  imageCollectInputSchema,
  imageImportJobListInputSchema,
  imageImportJobRetryInputSchema,
  imageListInputSchema,
  imageRenameInputSchema,
  imageTagCreateInputSchema,
  imageTagDeleteInputSchema,
  imageTagListInputSchema,
  imageTagsSetInputSchema,
} from './input-schemas';
import {
  customImageCleanupOutputSchema,
  imageCatalogOutputSchema,
  imageImportJobListOutputSchema,
  imageImportJobSchema,
  imageTagListOutputSchema,
  imageTagOutputSchema,
  removedOutputSchema,
  resourceListOutputSchema,
  resourceOutputSchema,
  resultOutputSchema,
} from './output-schemas';
import type { ToolDefinition } from './tool-context';

const acrListInput = z.strictObject({
  page: z.number().int().min(1).max(999999).optional(),
  pageSize: z.union([z.literal(20), z.literal(50), z.literal(100)]).optional(),
  search: z.string().max(253).optional(),
});
const acrListOutput = resultOutputSchema(z.object({
  state: z.enum(['idle', 'running', 'ready', 'failed']), error: z.string().nullable(), syncedAt: z.string().nullable(),
  regionCount: z.number(), instanceCount: z.number(), repositoryCount: z.number(), imageCount: z.number(),
  page: z.number(), pageSize: z.number(), total: z.number(),
  items: z.array(z.object({
    id: z.string(), region: z.string(), instance: z.string(), repository: z.string(), tag: z.string(),
    digest: z.string().nullable(), domains: z.array(z.string()), status: z.string(), updatedAt: z.string().nullable(),
  })),
}));

export const imageTools: ToolDefinition[] = [
  defineTool('acr_image_catalog_list', {
    requiredScopes: ['images:read'], inputSchema: acrListInput, outputSchema: acrListOutput,
    call: ({ client }, args) => client.listAcrImageCatalog(args as z.infer<typeof acrListInput>),
  }),
  defineTool('acr_image_catalog_sync', {
    requiredScopes: ['images:read'], inputSchema: z.strictObject({}), outputSchema: resultOutputSchema(z.object({ state: z.literal('running') })),
    call: ({ client }) => client.syncAcrImageCatalog(),
  }),
  defineTool('platform_container_image_list', {
    requiredScopes: ['images:read'], inputSchema: z.strictObject({}), outputSchema: resourceListOutputSchema,
    call: ({ client }) => client.listPlatformContainerImages(),
  }),
  defineTool('platform_image_tag_list', {
    requiredScopes: ['images:read'], inputSchema: imageTagListInputSchema, outputSchema: imageTagListOutputSchema,
    call: ({ client }) => client.listPlatformImageTags(),
  }),
  defineTool('platform_image_tag_create', {
    requiredScopes: ['images:write'], inputSchema: imageTagCreateInputSchema, outputSchema: imageTagOutputSchema,
    call: ({ client }, args) => client.createPlatformImageTag(args.name as string, pickOperation(args)),
  }),
  defineTool('platform_image_tag_delete', {
    requiredScopes: ['images:write'], inputSchema: imageTagDeleteInputSchema, outputSchema: removedOutputSchema('platformImageTagId'),
    call: ({ client }, args) => client.deletePlatformImageTag(args.platformImageTagId as string, pickOperation(args)),
  }),
  defineTool('platform_image_tags_set', {
    requiredScopes: ['images:write'], inputSchema: imageTagsSetInputSchema, outputSchema: resourceOutputSchema,
    call: ({ client }, args) => client.setPlatformImageTags(args.platformImageAssetId as string, args.tagIds as string[], pickOperation(args)),
  }),
  defineTool('platform_image_list', {
    requiredScopes: ['images:read'], inputSchema: imageListInputSchema, outputSchema: resourceListOutputSchema,
    call: ({ client }, args) => client.listPlatformImages((args.view as 'platform' | 'mine' | undefined) ?? 'platform'),
  }),
  defineTool('platform_image_collect', {
    requiredScopes: ['images:write'], inputSchema: imageCollectInputSchema, outputSchema: resourceOutputSchema,
    call: ({ client }, args) => {
      const visibility = args.visibility as 'private' | undefined;
      return client.collectPlatformImage(
        { snapshotId: args.snapshotId as string, displayName: args.displayName as string, ...(visibility ? { visibility } : {}) },
        pickOperation(args),
      );
    },
  }),
  defineTool('platform_image_rename', {
    requiredScopes: ['images:write'], inputSchema: imageRenameInputSchema, outputSchema: resourceOutputSchema,
    call: ({ client }, args) => client.renamePlatformImage(args.platformImageAssetId as string, args.displayName as string, pickOperation(args)),
  }),
  defineTool('platform_image_publish', {
    requiredScopes: ['images:write'], inputSchema: imageAssetOperationInputSchema, outputSchema: resourceOutputSchema,
    call: ({ client }, args) => client.publishPlatformImage(args.platformImageAssetId as string, pickOperation(args)),
  }),
  defineTool('platform_image_unpublish', {
    requiredScopes: ['images:write'], inputSchema: imageAssetOperationInputSchema, outputSchema: resourceOutputSchema,
    call: ({ client }, args) => client.unpublishPlatformImage(args.platformImageAssetId as string, pickOperation(args)),
  }),
  defineTool('platform_image_remove', {
    requiredScopes: ['images:write'], inputSchema: imageAssetOperationInputSchema, outputSchema: removedOutputSchema('platformImageAssetId'),
    async call({ client }, args) {
      const id = args.platformImageAssetId as string;
      await client.removePlatformImage(id, pickOperation(args));
      return { removed: true, platformImageAssetId: id };
    },
  }),
  defineTool('platform_image_delete_owned', {
    requiredScopes: ['images:write'], inputSchema: imageAssetOperationInputSchema, outputSchema: resourceOutputSchema,
    call: ({ client }, args) => client.deleteOwnedPlatformImage(args.platformImageAssetId as string, pickOperation(args)),
  }),
  defineTool('image_catalog_list', {
    requiredScopes: ['images:read'], inputSchema: imageCatalogListInputSchema, outputSchema: imageCatalogOutputSchema,
    call: ({ client }, args) => client.listImageCatalog(args.scope as 'public' | 'custom'),
  }),
  defineTool('image_catalog_sync', {
    requiredScopes: ['images:read'], inputSchema: imageCatalogSyncInputSchema, outputSchema: imageCatalogOutputSchema,
    call: ({ client }, args) => client.syncImageCatalog(args.scope as 'public' | 'custom'),
  }),
  defineTool('image_catalog_custom_delete', {
    requiredScopes: ['images:write'], inputSchema: imageCatalogCustomDeleteInputSchema, outputSchema: customImageCleanupOutputSchema,
    call: ({ client }, args) => client.removeCustomImageSnapshot(
      args.snapshotId as string,
      { deleteOwnedSnapshots: args.deleteOwnedSnapshots as boolean | undefined },
      pickOperation(args),
    ),
  }),
  defineTool('image_import_job_list', {
    requiredScopes: ['images:read'], inputSchema: imageImportJobListInputSchema, outputSchema: imageImportJobListOutputSchema,
    call: ({ client }) => client.listImageImportJobs(),
  }),
  defineTool('image_import_job_retry', {
    requiredScopes: ['images:write'], inputSchema: imageImportJobRetryInputSchema, outputSchema: resultOutputSchema(imageImportJobSchema),
    call: ({ client }, args) => client.retryImageImport(args.imageImportJobId as string),
  }),
];
