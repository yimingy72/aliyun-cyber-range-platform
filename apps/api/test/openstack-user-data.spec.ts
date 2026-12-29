import {
  buildOpenStackUserData,
  preserveOpenStackHostUserData,
} from '../src/provisioning/openstack-user-data';
import { preserveDeployedRangeUserData } from '../src/provisioning/open-tofu-range-provisioner';
import { buildWindowsDnsUserData } from '../src/provisioning/renderers/guest-dns-scripts';
import type { WorkspaceState } from '../src/provisioning/opentofu-state-evidence';

describe('OpenStack cloud-init / cloudbase-init user_data injection & update preservation', () => {
  it('generates Linux #cloud-config with SSH password login and YAML-safe password escaping', () => {
    const specialPassword = `P@ss:word#1'2"3\\!`;
    const userData = buildOpenStackUserData({
      username: 'root',
      password: specialPassword,
      hostName: 'web-dmz-01',
    });

    expect(userData.startsWith('#cloud-config\n')).toBe(true);
    // P0-4: merge_how prevents template #cloud-config from clobbering runcmd/users/chpasswd
    expect(userData).toContain('merge_how:');
    expect(userData).toContain('settings: [append]');
    expect(userData).toContain('settings: [no_replace, recurse_list]');
    expect(userData).toContain('ssh_pwauth: true');
    expect(userData).toContain('disable_root: false');
    expect(userData).toContain('hostname: "web-dmz-01"');
    expect(userData).toContain(`- ${JSON.stringify(`root:${specialPassword}`)}`);
    expect(userData).toContain('PasswordAuthentication yes');
    expect(userData).toContain('PermitRootLogin yes');
    // P0-4: 00-cyber-range-auth.conf wins over Ubuntu 60-cloudimg-settings.conf
    expect(userData).toContain('/etc/ssh/sshd_config.d/00-cyber-range-auth.conf');
    expect(userData).not.toContain('99-cyber-range-auth.conf');
    // Item #15 + P0-4: block non-root metadata reads (169.254.169.254) + scrub user-data.txt without deleting scripts/*
    expect(userData).toContain('iptables -I OUTPUT 1 -m owner ! --uid-owner 0 -d 169.254.169.254 -j DROP');
    expect(userData).toContain('ip daddr 169.254.169.254 meta skuid != 0 drop');
    expect(userData).toContain('/var/lib/cloud/instance/user-data.txt');
    expect(userData).not.toContain('/scripts/*');
  });

  it('creates non-root Linux user when username is not root', () => {
    const userData = buildOpenStackUserData({
      username: 'ubuntu',
      password: 'RangePassword123!',
    });

    expect(userData).toContain('users:');
    expect(userData).toContain('name: "ubuntu"');
    expect(userData).toContain('lock_passwd: false');
    expect(userData).not.toContain('disable_root: false');
    expect(userData).toContain('"ubuntu:RangePassword123!"');
  });

  it('merges Linux credentials with shell and cloud-init bootstrap scripts into deterministic MIME multipart/mixed', () => {
    const input = {
      username: 'root',
      password: 'RangePassword123!',
      bootstrapScripts: [
        {
          key: 'install-nginx',
          name: 'Install Nginx',
          type: 'shell' as const,
          content: '#!/bin/bash\napt-get update && apt-get install -y nginx',
        },
        {
          key: 'extra-cloud',
          name: 'Extra cloud config',
          type: 'cloud-init' as const,
          content: '#cloud-config\npackages:\n  - curl\n',
        },
      ],
    };

    const first = buildOpenStackUserData(input);
    const second = buildOpenStackUserData(input);

    // Deterministic boundary prevents spurious ForceNew rebuilds on OpenTofu plan.
    expect(first).toBe(second);
    expect(first).toContain('Content-Type: multipart/mixed; boundary="==CYBER_RANGE_BOUNDARY_');
    expect(first).toContain('Content-Type: text/cloud-config; charset="utf-8"');
    expect(first).toContain('Content-Type: text/x-shellscript; charset="utf-8"');
    expect(first).toContain('apt-get install -y nginx');
    expect(first).toContain('packages:\n  - curl');
    expect(first).toContain('"root:RangePassword123!"');
  });

  it('generates Windows cloudbase-init #ps1_sysnative script with safe ASCII + Unicode smart-quote escaping and multi-script directive stripping', () => {
    const passwordWithQuotes = `Win'Pass\u2018Curly\u2019123!$`;
    const userData = buildOpenStackUserData({
      username: 'Administrator',
      password: passwordWithQuotes,
      isWindows: true,
      hostName: 'WIN-DC01',
      bootstrapScripts: [
        {
          key: 'setup-iis',
          type: 'powershell',
          content: '#ps1_sysnative\nInstall-WindowsFeature Web-Server',
        },
      ],
      customUserData: [
        '#ps1_sysnative\nWrite-Host "dns-step"',
        '<powershell>\nNew-Item -Path C:\\range-ready.txt -ItemType File\n</powershell>',
      ],
    });

    expect(userData.startsWith('#ps1_sysnative\n')).toBe(true);
    expect(userData).toContain("$crUser = 'Administrator'");
    expect(userData).toContain("$crPass = 'Win''Pass\u2018\u2018Curly\u2019\u2019123!$'");
    expect(userData).toContain("Rename-Computer -NewName 'WIN-DC01'");
    expect(userData).toContain('Install-WindowsFeature Web-Server');
    expect(userData).toContain('Write-Host "dns-step"');
    expect(userData).toContain('New-Item -Path C:\\range-ready.txt -ItemType File');
    expect(userData.match(/#ps1_sysnative/g)?.length).toBe(1);
    expect(userData).not.toContain('<powershell>');
    expect(userData).not.toContain('</powershell>');
    // Item #15: Windows Firewall blocks outbound 169.254.169.254 + scrubs cloudbase-init logs
    expect(userData).toContain('New-NetFirewallRule');
    expect(userData).toContain('169.254.169.254/32');
    expect(userData).toContain('netsh advfirewall firewall add rule');
    expect(userData).toContain('Cloudbase-Init\\log\\*');
  });

  it('builds OpenStack #ps1_sysnative Windows DNS/AD user_data with 64 KiB Nova limit', () => {
    const dnsScript = buildWindowsDnsUserData({
      provider: 'openstack',
      dns: {
        servers: ['10.20.1.5'],
        nicIds: ['app-srv-0'],
        domain: 'corp.local',
      },
      interfaces: [{ nicId: 'app-srv-0', privateIp: '10.20.1.10' }],
      scripts: [{ type: 'powershell', content: 'Write-Host "custom-step"' }],
    });

    expect(dnsScript.startsWith('#ps1_sysnative\n')).toBe(true);
    expect(dnsScript).toContain('10.20.1.5');
    expect(dnsScript).toContain('custom-step');
    expect(dnsScript).not.toContain('<powershell>');
    expect(dnsScript).not.toContain('[powershell]');

    // Exceeding 64 KiB must throw
    expect(() =>
      buildWindowsDnsUserData({
        provider: 'openstack',
        dns: { servers: ['10.20.1.5'], nicIds: ['app-srv-0'] },
        interfaces: [{ nicId: 'app-srv-0', privateIp: '10.20.1.10' }],
        scripts: [{ type: 'powershell', content: 'A'.repeat(66_000) }],
      }),
    ).toThrow('64 KiB');
  });

  it('rejects oversized user_data exceeding Nova 65535-byte base64 limit', () => {
    expect(() =>
      buildOpenStackUserData({
        username: 'root',
        password: 'RangePassword123!',
        customUserData: 'A'.repeat(55_000),
      }),
    ).toThrow('65535');
  });

  it('preserves existing deployed OpenStack host user_data during topology updates while rendering new hosts', () => {
    const serverUuid = '550e8400-e29b-41d4-a716-446655440000';
    const priorVariables = {
      region: 'RegionOne',
      zone_id: 'nova',
      hosts: [
        { key: 'dmz', name: 'DMZ', user_data: '' },
      ],
      host_user_data: {
        dmz: '#cloud-config\n# frozen-original-user-data\n',
      },
      tags: {
        CloudProvider: 'openstack',
        CloudAccountUid: 'abcd1234:proj1',
        CloudAccountContextId: 'ctx-1',
        RangeInstanceId: 'range-1',
        CreatedBy: 'cyber-range-platform',
      },
    };
    const nextVariables = {
      region: 'RegionOne',
      zone_id: 'nova',
      hosts: [
        { key: 'dmz', name: 'DMZ', user_data: 'changed-should-not-stick' },
        { key: 'app', name: 'APP', user_data: '' },
      ],
      host_user_data: {
        dmz: '#cloud-config\n# regenerated-should-be-reverted\n',
        app: '#cloud-config\n# brand-new-host\n',
      },
      tags: { ...priorVariables.tags },
    };

    const state: WorkspaceState = {
      lineage: 'lin-1',
      serial: 2,
      instances: [
        {
          module: 'module.range',
          type: 'openstack_compute_instance_v2',
          address: 'module.range.openstack_compute_instance_v2.hosts["dmz"]',
          tainted: false,
          attributes: {
            id: serverUuid,
            metadata: { ...priorVariables.tags },
          },
        },
      ],
    };

    const direct = preserveOpenStackHostUserData(new Set(['dmz']), priorVariables, nextVariables);
    expect(direct.host_user_data.dmz).toBe('#cloud-config\n# frozen-original-user-data\n');
    expect(direct.host_user_data.app).toBe('#cloud-config\n# brand-new-host\n');

    const preserved = preserveDeployedRangeUserData(
      {
        rangeInstanceId: 'range-1',
        templateModulePath: 'infra/opentofu/modules/openstack-enterprise-range',
        allocatedCidr: '10.10.0.0/16',
        runtimeConfig: {
          provider: 'openstack',
          accountUid: 'abcd1234:proj1',
          cloudAccountContextId: 'ctx-1',
          accessKeyId: 'cred',
          accessKeySecret: 'sec',
          defaultRegion: 'RegionOne',
          defaultZoneId: 'nova',
        },
      },
      state,
      priorVariables,
      nextVariables,
    );

    expect(preserved.host_user_data.dmz).toBe('#cloud-config\n# frozen-original-user-data\n');
    expect(preserved.host_user_data.app).toBe('#cloud-config\n# brand-new-host\n');
    expect(preserved.hosts[0].user_data).toBe('');
  });

  it('sanitizes quotes, CRLF, and spaces out of script.key in MIME Content-Disposition headers', () => {
    const userData = buildOpenStackUserData({
      username: 'root',
      password: 'StrongPassword!2026',
      isWindows: false,
      bootstrapScripts: [{ key: 'evil"\r\nX-Injected: pwned\nfilename="hacked', type: 'shell', content: '#!/bin/sh\necho ok\n' }],
    });
    const dispositionLines = userData.split('\n').filter((line) => line.startsWith('Content-Disposition:'));
    expect(dispositionLines.length).toBeGreaterThanOrEqual(2);
    for (const line of dispositionLines) expect(line).toMatch(/^Content-Disposition: attachment; filename="[A-Za-z0-9._-]+"$/);
    expect(userData).not.toContain('X-Injected: pwned');
  });
});
