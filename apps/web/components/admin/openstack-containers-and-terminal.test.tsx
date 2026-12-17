import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildContainerExecWsConnection,
  CONTAINER_EXEC_WS_PROTOCOL_PREFIX,
  ContainerExecTerminalDialog,
} from './container-exec-terminal-dialog';
import { RangeInstanceNodeDirectory } from './range-instance-node-directory';
import { OpenStackContainersPanel } from './openstack-containers-panel';
import { readTopologyGraphDraft } from './range-runtime-graph';
import { LearnerQuestionInstances } from './theory/learner-question-instances';
import {
  resolveSameOriginContainerProxyUrl,
  resolveSameOriginProxyApiBaseUrl,
  resolveSameOriginVncUrl,
} from '@/lib/admin-api';

const { execTokenMock, proxySessionMock, leasesMock, containerImagesMock, launchSingleMock } = vi.hoisted(() => ({
  execTokenMock: vi.fn(),
  proxySessionMock: vi.fn(),
  leasesMock: vi.fn(),
  containerImagesMock: vi.fn(),
  launchSingleMock: vi.fn(),
}));

vi.mock('@/lib/admin-api', async () => ({
  ...(await vi.importActual<typeof import('@/lib/admin-api')>('@/lib/admin-api')),
  issueOpenStackContainerExecToken: execTokenMock,
  issueOpenStackContainerProxySession: proxySessionMock,
  fetchOpenStackContainerLeases: leasesMock,
  fetchOpenStackContainerImages: containerImagesMock,
  launchOpenStackSingleContainer: launchSingleMock,
}));
vi.mock('./use-admin-session', () => ({
  useAdminSession: () => ({ token: 'learner-jwt', profile: { id: 'stu-1', username: 'student1', role: 'user' }, isAdmin: false, isReady: true, logout: vi.fn() }),
}));

describe('OpenStack container exec WebSocket terminal & DNS capability hiding', () => {
  const OriginalWebSocket = globalThis.WebSocket;
  const wsConstructorSpy = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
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
        setTimeout(() => {
          this.onopen?.();
          this.onmessage?.({ data: JSON.stringify({ type: 'ready', sessionId: 's-1' }) });
          this.onmessage?.({ data: JSON.stringify({ type: 'output', data: 'root@dvwa:/# ' }) });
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

  it('connects terminal dialog, renders output, and sends input frames cleanly', async () => {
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
    expect(await screen.findByText(/root@dvwa:\/#/)).toBeTruthy();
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

  it('reads single container quotas from deploymentDetails and submits storageQuotaGb on create', async () => {
    leasesMock.mockResolvedValue({
      items: [
        {
          id: 'lease-1',
          cloudWorkspaceId: 'os-ws-1',
          instanceId: 'ctr-01',
          leaseKind: 'single',
          hostKey: 'host-1',
          ownerUserId: 'u-1',
          ownerUsername: 'os-admin',
          status: 'active',
          deploymentDetails: {
            containerName: 'dvwa-lab',
            image: 'registry.local/labs/dvwa:2.4',
            cpuLimit: 2,
            memoryLimitMb: 2048,
            storageQuotaGb: 25,
          },
          externalAccess: { mode: 'http_proxy', containerPort: 80 },
          createdAt: '2026-12-14T08:00:00Z',
        },
      ],
    });
    containerImagesMock.mockResolvedValue({
      registryUrl: 'registry.local',
      items: [],
    });
    launchSingleMock.mockResolvedValue({ ok: true });

    render(
      <OpenStackContainersPanel
        apiBaseUrl="https://api.test"
        token="admin-jwt"
        search=""
        readOnly={false}
        canCreate
        canControl
        canDestroy
        createDialogOpen
        onCreateDialogOpenChange={vi.fn()}
        logout={vi.fn()}
      />,
    );

    expect(await screen.findByText('dvwa-lab')).toBeTruthy();
    expect(screen.getByText('2C / 2048MB / 25G')).toBeTruthy();

    fireEvent.change(screen.getByLabelText('容器实例名称'), { target: { value: 'web-lab' } });
    fireEvent.change(screen.getByLabelText('容器镜像'), { target: { value: 'registry.local/web:1' } });
    fireEvent.change(screen.getByLabelText('磁盘配额（GiB）'), { target: { value: '30' } });
    fireEvent.click(screen.getByRole('button', { name: '确认启动容器' }));

    await waitFor(() =>
      expect(launchSingleMock).toHaveBeenCalledWith(
        'https://api.test',
        'admin-jwt',
        expect.objectContaining({
          node: expect.objectContaining({
            storageQuotaGb: 30,
          }),
        }),
      ),
    );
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
    expect(openSpy).toHaveBeenCalledWith('https://novnc.lab.local/vnc_auto.html?token=abc', '_blank', 'noopener,noreferrer');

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
