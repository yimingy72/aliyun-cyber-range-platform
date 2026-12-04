import { afterEach, expect, it, vi } from 'vitest';
import { fetchPlatformImages, fetchRangeInstances, fetchRangeTemplates, fetchSingleInstances } from './admin-api';

afterEach(() => vi.unstubAllGlobals());
it('serializes creator and exact resource selectors independently of owner/view', async () => {
  const request = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(JSON.stringify({ items: [] })));
  vi.stubGlobal('fetch', request);
  await fetchPlatformImages('https://fixture.invalid', 'fixture-token', 'mine', { creator: 'me', assetId: 'asset/id' });
  await fetchRangeTemplates('https://fixture.invalid', 'fixture-token', 'mine', { creator: 'me' });
  await fetchSingleInstances('https://fixture.invalid', 'fixture-token', { creator: 'me', instanceId: 'instance/id', source: 'private' });
  await fetchRangeInstances('https://fixture.invalid', 'fixture-token', { view: 'history', owner: 'all', creator: 'me', source: 'class' });
  const urls = request.mock.calls.map(call => new URL(String(call[0])));
  expect(urls.every(url => url.searchParams.get('creator') === 'me')).toBe(true);
  expect(urls[0].searchParams.get('assetId')).toBe('asset/id');
  expect(urls[2].searchParams.get('instanceId')).toBe('instance/id');
  expect(urls[2].searchParams.get('source')).toBe('private');
  expect(urls[3].searchParams.get('source')).toBe('class');
  expect(urls[3].searchParams.get('owner')).toBe('all');
  expect(urls[3].searchParams.get('view')).toBe('history');
});
