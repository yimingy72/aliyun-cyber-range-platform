import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildContainerExecWsConnection,
  clampTerminalDimensions,
  CONTAINER_EXEC_WS_PROTOCOL_PREFIX,
  ContainerExecTerminalDialog,
} from './container-exec-terminal-dialog';
import { buildContainerImageSelectOptions } from '@/lib/container-image-options';
import { RangeInstanceNodeDirectory } from './range-instance-node-directory';
import { readTopologyGraphDraft } from './range-runtime-graph';
import { LearnerQuestionInstances } from './theory/learner-question-instances';
import {
  resolveSameOriginContainerProxyUrl,
  resolveSameOriginProxyApiBaseUrl,
  resolveSameOriginVncUrl,
} from '@/lib/admin-api';

const { execTokenMock, proxySessionMock } = vi.hoisted(() => ({
  execTokenMock: vi.fn(),
  proxySessionMock: vi.fn(),
}));

vi.mock('@/lib/admin-api', async () => ({
  ...(await vi.importActual<typeof import('@/lib/admin-api')>('@/lib/admin-api')),
  issueOpenStackContainerExecToken: execTokenMock,
  issueOpenStackContainerProxySession: proxySessionMock,
}));
vi.mock('./use-admin-session', () => ({
  useAdminSession: () => ({ token: 'learner-jwt', profile: { id: 'stu-1', username: 'student1', role: 'user' }, isAdmin: false, isReady: true, logout: vi.fn() }),
}));

describe('OpenStack container exec WebSocket terminal & DNS capability hiding', () => {
  const OriginalWebSocket = globalThis.WebSocket;
  const wsConstructorSpy = vi.fn();
  const wsInstances: Array<{
    send: ReturnType<typeof vi.fn>;
    close: ReturnType<typeof vi.fn>;
    onopen: (() => void) | null;
    onmessage: ((e: { data: string }) => void) | null;
    onerror: (() => void) | null;
    onclose: ((e: { code: number; reason: string }) => void) | null;
  }> = [];

  beforeEach(() => {
    vi.clearAllMocks();
    wsInstances.length = 0;
    execTokenMock.mockResolvedValue({
      token: 'cexec-v1.payload.sig',
      expiresAt: '2026-12-14T09:00:00Z',
      wsPath: '/ws/openstack/containers/ctr-01/exec',
    });

    class MockWebSocket {
      static OPEN = 1;
      static CONNECTING = 0;
      readyState = 1;
      onopen: (() => void) | null = null;
      onmessage: ((e: { data: string }) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: ((e: { code: number; reason: string }) => void) | null = null;
      send = vi.fn();
      close = vi.fn();
      constructor(url: string, protocols?: string | string[]) {
        wsConstructorSpy(url, protocols);
        wsInstances.push(this);
        setTimeout(() => {
          this.onopen?.();
          this.onmessage?.({ data: JSON.stringify({ type: 'ready', sessionId: 's-1' }) });
          this.onmessage?.({ data: JSON.stringify({ type: 'output', data: '\x1b[1;34mbin\x1b[0m root@dvwa:/# ' }) });
        }, 0);
      }
    }
    globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket;
  });

  afterEach(() => {
    globalThis.WebSocket = OriginalWebSocket;
    cleanup();
  });

  it('passes exec token strictly via Sec-WebSocket-Protocol (cexec-token.<token>) and never in URL query', () => {
    const conn = buildContainerExecWsConnection(
      'https://range.example.com',
      '/ws/openstack/containers/ctr-01/exec',
      'cexec-v1.abc.xyz',
    );
    expect(conn.url).toBe('wss://range.example.com/ws/openstack/containers/ctr-01/exec');
    expect(conn.url).not.toContain('token=');
    expect(conn.protocols).toEqual([`${CONTAINER_EXEC_WS_PROTOCOL_PREFIX}cexec-v1.abc.xyz`]);
  });

  it('mounts xterm.js terminal without command input or footer chrome, sends resize frames, and handles Enter-to-reconnect', async () => {
    render(
      <ContainerExecTerminalDialog
        apiBaseUrl="https://range.example.com"
        token="admin-jwt"
        instanceId="ctr-01"
        containerLabel="DVWA 容器"
        open
        onOpenChange={vi.fn()}
      />,
    );

    await waitFor(() =>
      expect(wsConstructorSpy).toHaveBeenCalledWith(
        'wss://range.example.com/ws/openstack/containers/ctr-01/exec',
        ['cexec-token.cexec-v1.payload.sig'],
      ),
    );
    expect(document.querySelector('.container-terminal-surface .xterm')).toBeTruthy();

    // No command input bar or footer controls ("已连接", "清屏", "重新连接", "关闭")
    expect(screen.queryByPlaceholderText('输入命令并回车执行')).toBeNull();
    expect(screen.queryByRole('button', { name: '发送' })).toBeNull();
    expect(screen.queryByRole('button', { name: '清屏' })).toBeNull();
    expect(screen.queryByRole('button', { name: '重新连接' })).toBeNull();
    expect(screen.queryByRole('button', { name: '关闭' })).toBeNull();
    expect(screen.queryByText('已连接')).toBeNull();

    // Initial resize frame sent with clamped bounds
    await waitFor(() => {
      const sentFrames = wsInstances[0]!.send.mock.calls.map(([raw]) => JSON.parse(String(raw)));
      expect(sentFrames).toContainEqual(
        expect.objectContaining({
          type: 'resize',
          cols: expect.any(Number),
          rows: expect.any(Number),
        }),
      );
    });
    expect(clampTerminalDimensions(5, 1)).toEqual({ cols: 10, rows: 4 });
    expect(clampTerminalDimensions(999, 999)).toEqual({ cols: 500, rows: 200 });

    // Raw ANSI output rendered cleanly via xterm.js without leaking raw escape sequences
    await waitFor(() => {
      const text = document.querySelector('.container-terminal-surface')?.textContent ?? '';
      expect(text).toContain('root@dvwa:/#');
      expect(text).not.toContain('[1;34m');
    });

    // Unexpected close allows pressing Enter inside xterm to reconnect cleanly
    wsInstances[0]!.onclose?.({ code: 1006, reason: '' });
    const helperTextarea = document.querySelector('.xterm-helper-textarea') as HTMLTextAreaElement | null;
    expect(helperTextarea).toBeTruthy();
    fireEvent.keyDown(helperTextarea!, { key: 'Enter', keyCode: 13 });
    await waitFor(() => expect(wsConstructorSpy).toHaveBeenCalledTimes(2));
  });

  it('keeps dialog open on Escape while connected (for vim/less/readline) and allows Escape close after disconnect', async () => {
    const onOpenChange = vi.fn();
    render(
      <ContainerExecTerminalDialog
        apiBaseUrl="https://range.example.com"
        token="admin-jwt"
        instanceId="ctr-01"
        containerLabel="DVWA 容器"
        open
        onOpenChange={onOpenChange}
      />,
    );

    await waitFor(() => expect(wsInstances).toHaveLength(1));
    await waitFor(() => {
      const text = document.querySelector('.container-terminal-surface')?.textContent ?? '';
      expect(text).toContain('root@dvwa:/#');
    });

    // While connected, Escape must NOT close the dialog so interactive apps receive ESC
    fireEvent.keyDown(document, { key: 'Escape', code: 'Escape' });
    expect(onOpenChange).not.toHaveBeenCalledWith(false);

    // After disconnect, Escape closes the dialog cleanly
    wsInstances[0]!.onclose?.({ code: 1006, reason: '' });
    fireEvent.keyDown(document, { key: 'Escape', code: 'Escape' });
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('formats concise container image dropdown labels without duplicated host:port parentheses and disambiguates only on collision', () => {
    const unique = buildContainerImageSelectOptions([
      {
        id: 'img-1',
        registryUrl: '10.37.129.2:5050',
        repository: 'lab/alpine-web',
        tag: 'v1',
        imageReference: '10.37.129.2:5050/lab/alpine-web:v1',
        displayName: 'lab/alpine-web:v1',
      },
      {
        id: 'img-2',
        registryUrl: 'registry.local',
        repository: 'labs/dvwa',
        tag: 'latest',
        imageReference: 'registry.local/labs/dvwa:latest',
        displayName: 'DVWA',
      },
    ]);
    expect(unique).toEqual([
      { label: 'lab/alpine-web:v1', value: '10.37.129.2:5050/lab/alpine-web:v1' },
      { label: 'DVWA · labs/dvwa:latest', value: 'registry.local/labs/dvwa:latest' },
    ]);

    const colliding = buildContainerImageSelectOptions([
      {
        id: 'img-a',
        registryUrl: '10.37.129.2:5050',
        repository: 'lab/alpine-web',
        tag: 'v1',
        imageReference: '10.37.129.2:5050/lab/alpine-web:v1',
        displayName: 'lab/alpine-web:v1',
      },
      {
        id: 'img-b',
        registryUrl: 'harbor.corp:5000',
        repository: 'lab/alpine-web',
        tag: 'v1',
        imageReference: 'harbor.corp:5000/lab/alpine-web:v1',
        displayName: 'lab/alpine-web:v1',
      },
    ]);
    expect(colliding).toEqual([
      { label: 'lab/alpine-web:v1 · 10.37.129.2:5050', value: '10.37.129.2:5050/lab/alpine-web:v1' },
      { label: 'lab/alpine-web:v1 · harbor.corp:5000', value: 'harbor.corp:5000/lab/alpine-web:v1' },
    ]);

    const withFallback = buildContainerImageSelectOptions(
      [
        {
          id: 'img-1',
          registryUrl: '10.37.129.110',
          repository: 'cyber-range/alpine-web',
          tag: 'v1',
          imageReference: '10.37.129.110/cyber-range/alpine-web:v1',
          displayName: 'cyber-range/alpine-web:v1',
        },
      ],
      '10.37.129.2:5050/cyber-range/alpine-web:v1',
    );
    expect(withFallback).toEqual([
      { label: '10.37.129.2:5050/cyber-range/alpine-web:v1', value: '10.37.129.2:5050/cyber-range/alpine-web:v1' },
      { label: 'cyber-range/alpine-web:v1', value: '10.37.129.110/cyber-range/alpine-web:v1' },
    ]);
  });

  it('hides DNS verify button when allowDnsVerify is false and shows container terminal/proxy buttons', () => {
    const onTerminal = vi.fn();
    const onProxy = vi.fn();
    render(
      <RangeInstanceNodeDirectory
        allowDnsVerify={false}
        allowControl
        allowVnc
        allowReset
        onOpenContainerTerminal={onTerminal}
        onOpenContainerProxy={onProxy}
        nodes={[
          {
            id: 'vm-1',
            label: '靶机 VM',
            kind: 'ecs',
            statusLabel: '运行中',
            cloudStatus: 'Running',
            ipAddresses: ['10.0.10.11'],
            dns: { servers: ['10.0.10.2'], nicIds: ['nic-1'] },
          },
          {
            id: 'ctr-web',
            label: 'Web 容器',
            kind: 'container',
            statusLabel: '运行中',
            cloudStatus: 'Running',
            ipAddresses: ['10.0.10.101'],
            httpProxyEnabled: true,
          },
        ]}
      />,
    );

    expect(screen.queryByRole('button', { name: '核验 DNS' })).toBeNull();
    expect(screen.getByRole('button', { name: '打开 VNC' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '访问服务' }));
    expect(onProxy).toHaveBeenCalledWith('ctr-web');
    fireEvent.click(screen.getByRole('button', { name: '终端' }));
    expect(onTerminal).toHaveBeenCalledWith('ctr-web', 'Web 容器');

    cleanup();
    // Without control permission, terminal button is hidden
    render(
      <RangeInstanceNodeDirectory
        allowDnsVerify={false}
        allowControl={false}
        allowVnc
        onOpenContainerTerminal={onTerminal}
        nodes={[
          {
            id: 'ctr-web',
            label: 'Web 容器',
            kind: 'container',
            statusLabel: '运行中',
            cloudStatus: 'Running',
            ipAddresses: ['10.0.10.101'],
          },
        ]}
      />,
    );
    expect(screen.queryByRole('button', { name: '终端' })).toBeNull();
  });

  it('preserves container nodes in range runtime topology graph draft', () => {
    const draft = readTopologyGraphDraft({
      schemaVersion: '2.0.0',
      nodes: [
        { id: 'sw-1', kind: 'switch', label: '子网', cidr: '10.0.1.0/24', zoneKey: 'z1' },
        {
          id: 'ctr-1',
          kind: 'container',
          label: 'DVWA 容器',
          image: 'registry/dvwa:latest',
          switchId: 'sw-1',
          zoneKey: 'z1',
          fixedIp: '10.0.1.20',
          diskQuotaGb: 15,
        },
      ],
      edges: [{ id: 'e1', fromNodeId: 'sw-1', toNodeId: 'ctr-1' }],
    });
    expect(draft?.nodes.find(n => n.id === 'ctr-1')).toMatchObject({
      kind: 'container',
      label: 'DVWA 容器',
      image: 'registry/dvwa:latest',
      switchId: 'sw-1',
      fixedIp: '10.0.1.20',
      diskQuotaGb: 15,
    });
  });

  it('renders learner OpenStack VM noVNC and container proxy/terminal using learner endpoints (never /admin/*)', async () => {
    proxySessionMock.mockResolvedValue({
      ok: true,
      instanceId: 'ctr-stu-1',
      proxyPath: '/container-proxy/ctr-stu-1/',
      expiresAt: '2026-12-14T10:00:00Z',
    });
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);
    const requestMock = vi.fn().mockResolvedValue({
      items: [
        {
          id: 'vm-stu-1',
          name: 'OpenStack 靶机 VM',
          state: 'running',
          version: 'v1',
          mode: 'single',
          kind: 'vm',
          action: null,
          canOpenVnc: true,
          vncUrl: 'https://novnc.lab.local/vnc_auto.html?token=abc',
          entries: [{ ip: '10.20.0.15', ports: [22, 80] }],
        },
        {
          id: 'ctr-stu-1',
          name: 'OpenStack 实操容器',
          state: 'running',
          version: 'v1',
          mode: 'single',
          kind: 'container',
          action: null,
          canExecTerminal: true,
          httpProxyEnabled: true,
          entries: [{ ip: '172.30.0.10', ports: [80] }],
        },
      ],
    });

    render(
      <LearnerQuestionInstances
        endpoint="/admin/learning/tasks/t-1/questions/q-1/instances"
        api={{
          request: requestMock,
          downloadAttachment: vi.fn(),
          source: 'learner:1',
          profile: { id: 'stu-1', username: 'student1', role: 'user' },
          allowed: () => true,
          canOpen: () => true,
          writableWorkspace: true,
        }}
      />,
    );

    expect(await screen.findByText('OpenStack 靶机 VM')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '打开 VNC' }));
    const vncDialog = await screen.findByRole('dialog', { name: 'VNC 控制台 · OpenStack 靶机 VM' });
    await waitFor(() => {
      expect(vncDialog.querySelector('iframe')?.getAttribute('src')).toBe(
        'https://novnc.lab.local/vnc_auto.html?token=abc',
      );
    });
    expect(openSpy).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '关闭弹窗' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'VNC 控制台 · OpenStack 靶机 VM' })).toBeNull());

    fireEvent.click(screen.getByRole('button', { name: '访问服务' }));
    await waitFor(() =>
      expect(proxySessionMock).toHaveBeenCalledWith(
        expect.any(String),
        'learner-jwt',
        'ctr-stu-1',
        '/learner/instances/ctr-stu-1/containers/proxy-session',
      ),
    );
    expect(openSpy).toHaveBeenCalledWith(
      new URL('/container-proxy/ctr-stu-1/', window.location.origin).toString(),
      '_blank',
      'noopener,noreferrer',
    );

    fireEvent.click(screen.getByRole('button', { name: '终端' }));
    expect(await screen.findByRole('dialog', { name: /容器终端 · OpenStack 实操容器/ })).toBeTruthy();
    await waitFor(() =>
      expect(execTokenMock).toHaveBeenCalledWith(
        expect.any(String),
        'learner-jwt',
        'ctr-stu-1',
        {},
        '/learner/instances/ctr-stu-1/containers/exec-token',
      ),
    );
    openSpy.mockRestore();
  });

  it('keeps container proxy URLs strictly same-origin with window.location.origin and never navigates to 127.0.0.1 or cross-host URLs', () => {
    const expected = new URL('/container-proxy/ctr-demo-1/', window.location.origin).toString();
    expect(resolveSameOriginContainerProxyUrl('/container-proxy/ctr-demo-1/')).toBe(expected);
    expect(resolveSameOriginContainerProxyUrl('https://127.0.0.1:8443/container-proxy/ctr-demo-1/')).toBeNull();
    expect(resolveSameOriginContainerProxyUrl('//127.0.0.1:8443/container-proxy/ctr-demo-1/')).toBeNull();
    expect(resolveSameOriginContainerProxyUrl('/container-proxy/../admin')).toBeNull();

    // Reverse-proxied /api base URL aligns to window.location.origin so Set-Cookie stays same-origin;
    // direct non-/api dev URLs remain untouched.
    expect(resolveSameOriginProxyApiBaseUrl('https://127.0.0.1:8443/api')).toBe(`${window.location.origin}/api`);
    expect(resolveSameOriginProxyApiBaseUrl('http://localhost:3001')).toBe('http://localhost:3001');

    // Platform /vnc-proxy URLs align to window.location.origin when served behind the same /api gateway,
    // while external VNC hosts remain untouched.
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
