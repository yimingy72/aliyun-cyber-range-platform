import { createHmac, randomUUID } from 'node:crypto';
import { isAliyunRequestTimeout, sanitizeAliyunErrorCode } from './aliyun-error-code';
import { isAliyunReadThrottlingCode, retryReadOnlyCloudRequest } from '../provisioning/provision-perf.utils';

export const ALICLOUD_RPC_SIGNATURE_METHOD = 'HMAC-SHA1';
export const ALICLOUD_RPC_SIGNATURE_VERSION = '1.0';
export const ALICLOUD_RPC_FORMAT = 'JSON';

export type AliyunRpcService = 'ecs' | 'vpc' | 'sts' | 'bss' | 'actiontrail' | 'config' | 'cr';

export const ALICLOUD_SERVICE_API_VERSIONS: Record<AliyunRpcService, string> = {
  ecs: '2014-05-26',
  vpc: '2016-04-28',
  sts: '2015-04-01',
  bss: '2017-12-14',
  actiontrail: '2020-07-06',
  config: '2020-09-07',
  cr: '2018-12-01',
};

const SAFE_REQUEST_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9-]{0,127}$/;

export function percentEncodeAliyunRpc(value: string): string {
  return encodeURIComponent(value)
    .replace(/[!'()*]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`)
    .replace(/%7E/g, '~');
}

export function compareAliyunRpcKeys(leftKey: string, rightKey: string): number {
  return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
}

export function formatAliyunTimestamp(value: Date = new Date()): string {
  return value.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

export function buildAliyunArrayParameters(prefix: string, values: readonly string[]): Record<string, string> {
  return Object.fromEntries(values.map((value, index) => [`${prefix}.${index + 1}`, value]));
}

export function signAliyunRpcQuery(
  parameters: Record<string, string>,
  accessKeySecret: string,
  method: 'GET' | 'POST' = 'GET',
): string {
  const canonicalizedQuery = Object.entries(parameters)
    .sort(([leftKey], [rightKey]) => compareAliyunRpcKeys(leftKey, rightKey))
    .map(([key, value]) => `${percentEncodeAliyunRpc(key)}=${percentEncodeAliyunRpc(value)}`)
    .join('&');
  const stringToSign = `${method}&${percentEncodeAliyunRpc('/')}&${percentEncodeAliyunRpc(canonicalizedQuery)}`;
  const signature = createHmac('sha1', `${accessKeySecret}&`).update(stringToSign).digest('base64');
  return `${canonicalizedQuery}&Signature=${percentEncodeAliyunRpc(signature)}`;
}

export type BuildAliyunSignedQueryInput = {
  action: string;
  accessKeyId: string;
  accessKeySecret: string;
  version?: string;
  service?: AliyunRpcService;
  regionId?: string;
  parameters?: Record<string, string>;
  method?: 'GET' | 'POST';
  timestamp?: Date;
};

export function buildAliyunSignedRpcQuery(input: BuildAliyunSignedQueryInput): string {
  const version = input.version ?? (input.service ? ALICLOUD_SERVICE_API_VERSIONS[input.service] : ALICLOUD_SERVICE_API_VERSIONS.ecs);
  return signAliyunRpcQuery(
    {
      Action: input.action,
      AccessKeyId: input.accessKeyId,
      Format: ALICLOUD_RPC_FORMAT,
      ...(input.regionId ? { RegionId: input.regionId } : {}),
      SignatureMethod: ALICLOUD_RPC_SIGNATURE_METHOD,
      SignatureNonce: randomUUID(),
      SignatureVersion: ALICLOUD_RPC_SIGNATURE_VERSION,
      Timestamp: formatAliyunTimestamp(input.timestamp),
      Version: version,
      ...(input.parameters ?? {}),
    },
    input.accessKeySecret,
    input.method ?? 'GET',
  );
}

export function resolveAliyunRpcEndpoint(service: AliyunRpcService, regionId?: string): string {
  if (service === 'sts') return 'https://sts.aliyuncs.com/';
  if (service === 'bss') return 'https://business.aliyuncs.com/';
  if (service === 'config') return `https://config.${regionId || 'cn-shanghai'}.aliyuncs.com/`;
  if (!regionId) {
    throw new Error(`Aliyun ${service} RPC endpoint requires regionId`);
  }
  return `https://${service}.${regionId}.aliyuncs.com/`;
}

export function readSafeAliyunRequestId(
  value: unknown,
  secrets: ReadonlyArray<string | undefined | null> = [],
): string | undefined {
  if (typeof value !== 'string' || !SAFE_REQUEST_ID_PATTERN.test(value)) {
    return undefined;
  }
  const activeSecrets = secrets.filter((secret): secret is string => Boolean(secret));
  if (activeSecrets.some((secret) => value.includes(secret))) {
    return undefined;
  }
  return value;
}

export class AliyunRpcRequestError extends Error {
  constructor(
    readonly action: string,
    readonly status: number,
    readonly code: string | null,
    readonly requestId?: string,
    message?: string,
  ) {
    super(message ?? `${action} failed: ${code ?? `HTTP_${status}`}`);
  }
}

export type AliyunRpcRequestInput = {
  accessKeyId: string;
  accessKeySecret: string;
  action: string;
  service?: AliyunRpcService;
  endpoint?: string;
  version?: string;
  regionId?: string;
  omitRegionIdParam?: boolean;
  parameters?: Record<string, string>;
  method?: 'GET' | 'POST';
  timeoutMs?: number;
  redirect?: RequestRedirect;
  fetchImpl?: typeof fetch;
  timestamp?: Date;
  retryOnThrottle?: boolean;
  extraSecrets?: ReadonlyArray<string | undefined | null>;
  errorStyle?: 'standard' | 'native';
};

export async function performAliyunRpcRequest<ResponsePayload = Record<string, unknown>>(
  input: AliyunRpcRequestInput,
): Promise<ResponsePayload> {
  const method = input.method ?? 'GET';
  const service = input.service ?? 'ecs';
  const endpoint = input.endpoint
    ? input.endpoint.startsWith('http://') || input.endpoint.startsWith('https://')
      ? input.endpoint
      : `https://${input.endpoint}/`
    : resolveAliyunRpcEndpoint(service, input.regionId);
  const fetchFn = input.fetchImpl ?? fetch;
  const secrets = [input.accessKeyId, input.accessKeySecret, ...(input.extraSecrets ?? [])].filter(
    (value): value is string => Boolean(value),
  );
  const shouldRetry =
    input.retryOnThrottle ?? (method === 'GET' && input.action.startsWith('Describe'));

  const execute = async (): Promise<ResponsePayload> => {
    const signedQuery = buildAliyunSignedRpcQuery({
      action: input.action,
      accessKeyId: input.accessKeyId,
      accessKeySecret: input.accessKeySecret,
      service,
      version: input.version,
      regionId: input.omitRegionIdParam ? undefined : input.regionId,
      parameters: input.parameters,
      method,
      timestamp: input.timestamp,
    });

    let response: Response;
    try {
      const targetUrl =
        method === 'GET'
          ? `${endpoint.endsWith('/') ? endpoint : `${endpoint}/`}?${signedQuery}`
          : endpoint;
      response = await fetchFn(targetUrl, {
        method,
        signal: AbortSignal.timeout(input.timeoutMs ?? 30_000),
        redirect: input.redirect ?? 'error',
        headers: {
          Accept: 'application/json',
          ...(method === 'POST'
            ? { 'Content-Type': 'application/x-www-form-urlencoded' }
            : {}),
        },
        ...(method === 'POST' ? { body: signedQuery } : {}),
      });
    } catch (error) {
      throw new Error(
        `Aliyun ${input.action} ${isAliyunRequestTimeout(error) ? 'request timed out' : 'request failed: NETWORK_OR_TIMEOUT'}`,
      );
    }

    let payload: unknown = null;
    try {
      payload = await response.json();
    } catch (error) {
      if (isAliyunRequestTimeout(error)) {
        throw new Error(`Aliyun ${input.action} request timed out`);
      }
      if (response.ok) {
        throw new Error(`Aliyun ${input.action} returned an invalid response`);
      }
      payload = null;
    }

    const body =
      payload && typeof payload === 'object' && !Array.isArray(payload)
        ? (payload as Record<string, unknown>)
        : null;
    const requestId = readSafeAliyunRequestId(body?.RequestId, secrets);

    if (!response.ok) {
      const code = sanitizeAliyunErrorCode(body?.Code, secrets);
      const message =
        input.errorStyle === 'native'
          ? `Aliyun ${input.action} request failed with status ${response.status}${code ? ` (${code})` : ''}`
          : `${input.action} failed: ${code ?? `HTTP_${response.status}`} (status ${response.status})`;
      throw new AliyunRpcRequestError(input.action, response.status, code, requestId, message);
    }

    if (!body) {
      throw new Error(`Aliyun ${input.action} returned an invalid response`);
    }

    if (body.Code !== undefined && (input.errorStyle === 'native' || body.Code !== 'Success')) {
      const code = sanitizeAliyunErrorCode(body.Code, secrets);
      const message =
        input.errorStyle === 'native'
          ? `Aliyun ${input.action} rejected: ${code ?? 'UNCLASSIFIED'}`
          : `${input.action} failed: ${code ?? 'UNCLASSIFIED'}`;
      throw new AliyunRpcRequestError(input.action, response.status, code, requestId, message);
    }

    return body as ResponsePayload;
  };

  if (!shouldRetry) {
    return execute();
  }

  return retryReadOnlyCloudRequest(execute, {
    isRetryable: (error) =>
      error instanceof AliyunRpcRequestError &&
      isAliyunReadThrottlingCode(error.code, error.status),
  });
}

export async function paginateAliyunPageNumber<Item>(options: {
  pageSize?: number;
  maxPages?: number;
  fetchPage: (pageNumber: number, pageSize: number) => Promise<{ items: Item[]; totalCount: number }>;
}): Promise<Item[]> {
  const pageSize = options.pageSize ?? 100;
  const maxPages = options.maxPages ?? 200;
  const all: Item[] = [];
  for (let pageNumber = 1; pageNumber <= maxPages; pageNumber += 1) {
    const { items, totalCount } = await options.fetchPage(pageNumber, pageSize);
    all.push(...items);
    if (all.length >= totalCount || items.length < pageSize) {
      break;
    }
  }
  return all;
}
