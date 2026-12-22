import { readAliyunResourceCloudEvents } from '../src/admin/aliyun-resource-cloud-events';
import { readAliyunResourceConfigTimelines } from '../src/admin/aliyun-resource-config-timeline';

const now = new Date('2026-11-02T07:00:00Z');
const context: any = { provider: 'alibaba_cloud', cloudAccountContextId: 'context-1', accountUid: '100001', accountUidResolved: true,
  defaultRegion: 'cn-beijing', accessKeyId: 'fixture-key', accessKeySecret: 'fixture-secret' };
const ledger: any = { cloudResourceId: 'i-owned', cloudResourceType: 'ecs', cloudAccountUid: '100001', regionId: 'cn-beijing',
  billingStartAt: new Date('2026-10-20T03:33:58Z'), releasedAt: new Date('2026-10-28T02:13:33Z'), tagsSnapshot: { CloudAccountContextId: 'context-1' } };
const event = (overrides = {}) => ({ eventId: 'event-delete', eventTime: '2026-10-20T14:03:00Z', eventName: 'DeleteInstance',
  eventType: 'ApiCall', serviceName: 'Ecs', eventRW: 'Write', recipientAccountId: '100001', acsRegion: 'cn-beijing', requestId: 'native-delete-request',
  requestParameters: { instanceId: 'i-owned', password: 'private-password', UserData: 'private-script' }, ...overrides });
function deps(events: any[] = [event()], extra = {}) {
  const fetch = jest.fn(async (input: any) => {
    const query = new URL(String(input)).searchParams;
    return new Response(JSON.stringify({ RequestId: 'audit-query', StartTime: query.get('StartTime'), EndTime: query.get('EndTime'), Events: events, ...extra }));
  });
  return { fetch: fetch as typeof globalThis.fetch, pause: async () => {}, now: () => now };
}

describe('native cloud resource event evidence', () => {
  it('queries only the recorded ID and time window and projects write events without credentials or raw arguments', async () => {
    const d = deps([event(), event({ eventId: 'read-event', eventName: 'DescribeInstances', eventRW: 'Read' })]);
    const result = await readAliyunResourceCloudEvents(context, ledger, d);
    expect(result).toMatchObject({ complete: true, errorCode: null, requestIds: ['audit-query'], events: [{
      eventName: 'DeleteInstance', eventTime: '2026-10-20T14:03:00.000Z', parameters: { InstanceId: 'i-owned' }, errorCode: null,
    }] });
    expect(result.events).toHaveLength(1);
    expect(JSON.stringify(result)).not.toMatch(/fixture-key|fixture-secret|private-password|private-script|requestParameters/);
    const query = new URL(String((d.fetch as jest.Mock).mock.calls[0][0])).searchParams;
    expect(query.get('Action')).toBe('LookupEvents'); expect(query.get('Version')).toBe('2020-07-06');
    expect(query.get('LookupAttribute.1.Key')).toBe('ResourceName'); expect(query.get('LookupAttribute.1.Value')).toBe('i-owned');
    expect(query.get('StartTime')).toBe('2026-10-20T03:28:58Z'); expect(query.get('EndTime')).toBe('2026-10-28T02:18:33Z');
  });
  it.each([{ accountUid: 'other' }, { defaultRegion: 'cn-hangzhou' }, { provider: 'tencent_cloud' }])
    ('rejects an account or region mismatch before calling the cloud: %j', async change => {
      const d = deps(); const result = await readAliyunResourceCloudEvents({ ...context, ...change }, ledger, d);
      expect(result.complete).toBe(false); expect(d.fetch).not.toHaveBeenCalled();
    });
  it.each([{ recipientAccountId: 'other' }, { eventTime: '2026-10-19T00:00:00Z' }])
    ('does not adopt a page containing foreign or out-of-window events: %j', async change => {
      const result = await readAliyunResourceCloudEvents(context, ledger, deps([event(change)]));
      expect(result.complete).toBe(false); expect(result.errorCode).toBe('CLOUD_EVENTS_INCOMPLETE');
    });
  it('retains a failed delete as a failure and never treats an empty lookup as proof of deletion', async () => {
    const failed = await readAliyunResourceCloudEvents(context, ledger, deps([event({ errorCode: 'OperationConflict' })]));
    expect(failed.events[0].errorCode).toBe('OperationConflict');
    expect(await readAliyunResourceCloudEvents(context, ledger, deps([]))).toMatchObject({ complete: true, events: [] });
  });
  it('rejects repeated pages and does not expose cloud response messages', async () => {
    const repeated = await readAliyunResourceCloudEvents(context, ledger, deps([event()], { NextToken: 'same-token' }));
    expect(repeated.complete).toBe(false);
    const d = deps(); d.fetch = jest.fn(async () => new Response(JSON.stringify({ Code: 'Forbidden', Message: 'fixture-secret' }), { status: 403 })) as any;
    const rejected = await readAliyunResourceCloudEvents(context, ledger, d);
    expect(rejected).toMatchObject({ complete: false, errorCode: 'Forbidden' }); expect(JSON.stringify(rejected)).not.toContain('fixture-secret');
  });

  it('projects config timelines with redaction, permission short-circuit, and bounded selection', async () => {
    const timelineNow = new Date('2026-11-03T02:00:00Z');
    const record = { AccountId: context.accountUid, Region: context.defaultRegion, ResourceId: ledger.cloudResourceId, ResourceType: 'ACS::ECS::Instance',
      ResourceEventType: 'REMOVE', CaptureTime: String(Date.parse('2026-10-20T14:10:00Z')), ResourceCreateTime: String(Date.parse('2026-10-20T03:39:00Z')),
      ConfigurationDiff: 'private secret script', Tags: 'fixture-secret' };
    const cfgResp = (timeline: any): any => ({ ok: true, json: async () => ({ RequestId: 'request-config', ResourceConfigurationTimeline: timeline }) });
    const cfgDeps = (fetch: any) => ({ fetch, pause: async () => {}, now: () => timelineNow });

    const fetchOk = jest.fn().mockResolvedValueOnce(cfgResp({ MaxResults: 100, ConfigurationList: [record], NextToken: 'page-2' }))
      .mockResolvedValueOnce(cfgResp({ MaxResults: 100, ConfigurationList: [{ ...record, CaptureTime: String(Date.parse('2026-10-20T03:40:00Z')), ResourceEventType: 'DISCOVERED' }] }));
    const okResult = await readAliyunResourceConfigTimelines(context, [ledger], cfgDeps(fetchOk));
    expect(okResult).toMatchObject({ complete: true, resources: [{ complete: true, records: [{ resourceEventType: 'REMOVE' }, { resourceEventType: 'DISCOVERED' }] }] });
    expect(JSON.stringify(okResult)).not.toMatch(/private|secret|ConfigurationDiff|Tags/);

    const fetchDenied = jest.fn().mockResolvedValue({ ok: false, json: async () => ({ Code: 'NoPermission', RequestId: 'request-denied', Message: context.accessKeySecret }) });
    const deniedResult = await readAliyunResourceConfigTimelines(context, [ledger, { ...ledger, cloudResourceId: 'd-owned', cloudResourceType: 'disk' }], cfgDeps(fetchDenied));
    expect(deniedResult).toMatchObject({ complete: false, resources: [{ errorCode: 'NoPermission' }], unqueriedResourceIds: ['d-owned'] });
    expect(fetchDenied).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(deniedResult)).not.toContain(context.accessKeySecret);

    for (const bad of [{ ...record, AccountId: 'foreign' }, { ...record, ResourceId: 'i-foreign' }, { ...record, CaptureTime: '0' }]) {
      const badFetch = jest.fn().mockResolvedValue(cfgResp({ TotalCount: 1, ConfigurationList: [bad] }));
      expect(await readAliyunResourceConfigTimelines(context, [ledger], cfgDeps(badFetch))).toMatchObject({ complete: false, resources: [{ errorCode: 'CONFIG_TIMELINE_INCOMPLETE' }] });
    }

    for (const invalidScope of [{ ...ledger, cloudAccountUid: 'foreign' }, { ...ledger, tagsSnapshot: {} }, { ...ledger, billingStartAt: new Date('2020-01-01') }]) {
      const scopeFetch = jest.fn();
      expect(await readAliyunResourceConfigTimelines(context, [invalidScope], cfgDeps(scopeFetch))).toMatchObject({ complete: false });
      expect(scopeFetch).not.toHaveBeenCalled();
    }

    const fetchUnused = jest.fn();
    expect(await readAliyunResourceConfigTimelines(context, Array.from({ length: 21 }, (_, n) => ({ ...ledger, cloudResourceId: 'i-' + n })), cfgDeps(fetchUnused)))
      .toMatchObject({ complete: false, reasonCode: 'SELECT_1_TO_20_RESOURCES' });
    expect(fetchUnused).not.toHaveBeenCalled();
  });
});
