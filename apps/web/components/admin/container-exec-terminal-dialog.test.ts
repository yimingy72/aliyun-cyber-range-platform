import { describe, expect, it } from 'vitest';
import {
  buildContainerExecWsConnection,
  clampTerminalDimensions,
  CONTAINER_EXEC_WS_PROTOCOL_PREFIX,
} from './container-exec-terminal-dialog';
import {
  resolveSameOriginContainerProxyUrl,
  resolveSameOriginProxyApiBaseUrl,
  resolveSameOriginVncUrl,
} from '@/lib/admin-api';

describe('container exec WebSocket & same-origin proxy helpers', () => {
  it('passes exec token strictly via Sec-WebSocket-Protocol and never in URL query', () => {
    const conn = buildContainerExecWsConnection(
      'https://range.example.com',
      '/ws/openstack/containers/ctr-01/exec',
      'cexec-v1.abc.xyz',
    );
    expect(conn.url).toBe('wss://range.example.com/ws/openstack/containers/ctr-01/exec');
    expect(conn.url).not.toContain('token=');
    expect(conn.protocols).toEqual([`${CONTAINER_EXEC_WS_PROTOCOL_PREFIX}cexec-v1.abc.xyz`]);
  });

  it('aligns reverse-proxied /api WS connections to window.location.origin for LAN IP / host aliases', () => {
    const conn = buildContainerExecWsConnection(
      'https://127.0.0.1:8443/api',
      '/ws/openstack/containers/ctr-01/exec',
      'cexec-v1.lan.sig',
    );
    const expectedProtocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    expect(conn.url).toBe(`${expectedProtocol}//${window.location.host}/ws/openstack/containers/ctr-01/exec`);
    expect(conn.protocols).toEqual([`${CONTAINER_EXEC_WS_PROTOCOL_PREFIX}cexec-v1.lan.sig`]);
  });

  it('clamps terminal dimensions to valid server bounds', () => {
    expect(clampTerminalDimensions(5, 1)).toEqual({ cols: 10, rows: 4 });
    expect(clampTerminalDimensions(999, 999)).toEqual({ cols: 500, rows: 200 });
    expect(clampTerminalDimensions(Number.NaN, Number.POSITIVE_INFINITY)).toEqual({ cols: 80, rows: 24 });
  });

  it('keeps container proxy and platform VNC URLs strictly same-origin', () => {
    const expected = new URL('/container-proxy/ctr-demo-1/', window.location.origin).toString();
    expect(resolveSameOriginContainerProxyUrl('/container-proxy/ctr-demo-1/')).toBe(expected);
    expect(resolveSameOriginContainerProxyUrl('https://127.0.0.1:8443/container-proxy/ctr-demo-1/')).toBeNull();
    expect(resolveSameOriginContainerProxyUrl('//127.0.0.1:8443/container-proxy/ctr-demo-1/')).toBeNull();
    expect(resolveSameOriginContainerProxyUrl('/container-proxy/../admin')).toBeNull();

    expect(resolveSameOriginProxyApiBaseUrl('https://127.0.0.1:8443/api')).toBe(`${window.location.origin}/api`);
    expect(resolveSameOriginProxyApiBaseUrl('http://localhost:3001')).toBe('http://localhost:3001');

    expect(
      resolveSameOriginVncUrl(
        'https://127.0.0.1:8443/vnc-proxy/vnc_lite.html?path=vnc-proxy%2F%3Ftoken%3Dabc',
        'https://127.0.0.1:8443/api',
      ),
    ).toBe(`${window.location.origin}/vnc-proxy/vnc_lite.html?path=vnc-proxy%2F%3Ftoken%3Dabc`);
    expect(
      resolveSameOriginVncUrl(
        'https://novnc.external.edu/vnc-proxy/vnc_lite.html?path=vnc-proxy%2F%3Ftoken%3Dabc',
        'https://127.0.0.1:8443/api',
      ),
    ).toBe('https://novnc.external.edu/vnc-proxy/vnc_lite.html?path=vnc-proxy%2F%3Ftoken%3Dabc');
  });
});
