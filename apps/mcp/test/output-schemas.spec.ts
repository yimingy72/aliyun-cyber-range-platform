import { describe, expect, it } from 'vitest';
import * as z from 'zod/v4';

import { rangeLaunchInputSchema } from '../src/tools/input-schemas';
import { imageImportJobSchema, rangeInstanceDetailOutputSchema, resourceListOutputSchema, resourceOutputSchema, resultOutputSchema } from '../src/tools/output-schemas';

describe('tool output envelopes', () => {
  const schema = resultOutputSchema(z.object({ id: z.string().min(1), state: z.literal('ready') }).strict());

  it('retains each tool success contract while accepting the existing platform error envelope', () => {
    expect(schema.safeParse({ result: { id: 'resource-1', state: 'ready' } }).success).toBe(true);
    for (const error of [
      { status: 404, message: 'Platform resource not found' },
      { statusCode: 400, message: ['cpu must be an integer'], error: 'Bad Request' },
      { code: 'CONFIRMATION_REQUIRED', confirmationId: 'confirmation-1', idempotencyKey: 'stable-key', summary: { targetName: 'range-1' } },
      { message: { code: 'CONFIRMATION_REQUIRED', confirmationId: 'confirmation-1', idempotencyKey: 'stable-key' } },
    ]) expect(schema.parse({ result: { error } })).toEqual({ result: { error } });
  });

  it('does not accept incomplete successes or mixed success/error results through the error branch', () => {
    for (const result of [{}, { id: 'resource-1' }, { id: 'resource-1', state: 'running' }, { error: { status: 400 }, id: 'resource-1' }, { error: undefined }]) {
      expect(schema.safeParse({ result }).success).toBe(false);
    }
    expect(schema.safeParse({}).success).toBe(false);
  });

  it.each([null, 'stable-user-id'])('accepts optional resource creator metadata %s', creatorUserId => {
    const resource = { id: 'resource', creatorUserId };
    expect(resourceOutputSchema.parse({ result: resource })).toEqual({ result: resource });
    expect(resourceListOutputSchema.parse({ result: [resource] })).toEqual({ result: [resource] });
    expect(rangeInstanceDetailOutputSchema.parse({ result: resource })).toEqual({ result: resource });
    const job = { ...resource, status: 'importing', displayName: 'Imported image' };
    expect(imageImportJobSchema.parse(job)).toEqual(job);
  });
  it('accepts an ordinary launch without a creator and rejects a caller-supplied creator', () => {
    const input = { templateId: 'template', name: 'Range', expiresAt: '2099-01-01T00:00:00Z' };
    expect(rangeLaunchInputSchema.safeParse(input).success).toBe(true);
    expect(rangeLaunchInputSchema.safeParse({ ...input, creatorUserId: 'spoofed' }).success).toBe(false);
  });
});
