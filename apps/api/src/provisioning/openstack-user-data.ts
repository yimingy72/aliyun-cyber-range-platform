import { createHash } from 'node:crypto';

const OPENSTACK_USER_DATA_MAX_BASE64_BYTES = 65_535;
const SAFE_USERNAME_PATTERN = /^[A-Za-z_][A-Za-z0-9._-]{0,63}$/;

export type OpenStackBootstrapScriptPart = {
  key?: string;
  name?: string;
  type: 'cloud-init' | 'shell' | 'powershell';
  content: string;
};

export type BuildOpenStackUserDataInput = {
  username?: string;
  password: string;
  isWindows?: boolean;
  hostName?: string;
  bootstrapScripts?: OpenStackBootstrapScriptPart[];
  customUserData?: string | string[] | null;
};

type MimePart = {
  contentType: string;
  filename: string;
  body: string;
};

function assertValidCredentials(username: string, password: string): void {
  if (!SAFE_USERNAME_PATTERN.test(username)) throw new Error(`OpenStack 实例登录用户名不合法：${username}`);
  if (!password || password.length < 6 || password.length > 128 || /[\r\n\0]/.test(password)) {
    throw new Error('OpenStack 实例登录密码不合法：长度需在 6-128 字符之间且不能包含换行或空字节。');
  }
}

function escapePowerShellSingleQuoted(value: string): string {
  // PowerShell treats both ASCII single quotes and Unicode curly single quotes (\u2018-\u201b) as string delimiters.
  return value.replace(/['\u2018-\u201b]/g, '$&$&');
}

const LINUX_META_GUARD_IPTABLES_CMD = [
  'iptables -C OUTPUT -m owner ! --uid-owner 0 -d 169.254.169.254 -j DROP 2>/dev/null',
  'iptables -I OUTPUT 1 -m owner ! --uid-owner 0 -d 169.254.169.254 -j DROP 2>/dev/null',
].join(' || ');

const LINUX_META_GUARD_NFT_CMD = [
  'nft add table inet cr_meta_guard 2>/dev/null',
  'nft add chain inet cr_meta_guard output "{ type filter hook output priority 0; policy accept; }" 2>/dev/null',
  'nft add rule inet cr_meta_guard output ip daddr 169.254.169.254 meta skuid != 0 drop 2>/dev/null',
].join(' && ');

const LINUX_META_GUARD_WRITE_FILES = `write_files:
  - path: /usr/local/sbin/cyber-range-meta-guard.sh
    permissions: "0755"
    content: |
      #!/bin/sh
      META_GUARDED=0
      if command -v iptables >/dev/null 2>&1; then
        if ${LINUX_META_GUARD_IPTABLES_CMD}; then
          META_GUARDED=1
        fi
      fi
      if command -v nft >/dev/null 2>&1; then
        if ${LINUX_META_GUARD_NFT_CMD}; then
          META_GUARDED=1
        fi
      fi
      if [ "$META_GUARDED" = "0" ] && command -v ip >/dev/null 2>&1; then
        ip route del 169.254.169.254/32 2>/dev/null || true
        ip route replace blackhole 169.254.169.254/32 2>/dev/null || true
      fi
  - path: /etc/systemd/system/cyber-range-meta-guard.service
    permissions: "0644"
    content: |
      [Unit]
      Description=Cyber Range Metadata Guard
      After=network-online.target
      Wants=network-online.target
      [Service]
      Type=oneshot
      ExecStart=/usr/local/sbin/cyber-range-meta-guard.sh
      RemainAfterExit=yes
      [Install]
      WantedBy=multi-user.target`;

function buildLinuxCredentialCloudConfig(input: { username: string; password: string; hostName?: string }): string {
  const isRoot = input.username === 'root';
  const trimmedHostName = input.hostName?.trim();
  const sshCmd = [
    'mkdir -p /etc/ssh/sshd_config.d',
    'printf "PasswordAuthentication yes\\n' + (isRoot ? 'PermitRootLogin yes\\n' : '') + '" > /etc/ssh/sshd_config.d/00-cyber-range-auth.conf',
    'if [ -f /etc/ssh/sshd_config ]; then sed -i -E "s/^[#[:space:]]*PasswordAuthentication.*/PasswordAuthentication yes/" /etc/ssh/sshd_config' +
      (isRoot ? '; sed -i -E "s/^[#[:space:]]*PermitRootLogin.*/PermitRootLogin yes/" /etc/ssh/sshd_config' : '') + '; fi',
    '('
      + 'systemctl try-reload-or-restart sshd || systemctl try-reload-or-restart ssh || '
      + 'systemctl reload sshd || systemctl reload ssh || service sshd reload || service ssh reload || true'
      + ')',
  ].join(' && ');
  const metaGuardCmd = [
    '/usr/local/sbin/cyber-range-meta-guard.sh',
    'if command -v systemctl >/dev/null 2>&1; then systemctl daemon-reload 2>/dev/null; systemctl enable cyber-range-meta-guard.service 2>/dev/null || true; fi',
    'rm -f /var/lib/cloud/instance/user-data.txt /var/lib/cloud/instance/user-data.txt.i /var/lib/cloud/instances/*/user-data.txt* 2>/dev/null || true',
  ].join(' ; ');

  const lines: string[] = [
    '#cloud-config', 'merge_how:', '  - name: list', '    settings: [append]', '  - name: dict', '    settings: [no_replace, recurse_list]', 'ssh_pwauth: true',
    ...(isRoot ? ['disable_root: false'] : []),
    ...(trimmedHostName && /^[A-Za-z0-9][A-Za-z0-9.-]{0,62}$/.test(trimmedHostName) ? [`hostname: ${JSON.stringify(trimmedHostName)}`, 'manage_etc_hosts: true'] : []),
    ...(!isRoot
      ? [
          'users:',
          '  - default',
          `  - name: ${JSON.stringify(input.username)}`,
          '    sudo: ALL=(ALL) NOPASSWD:ALL',
          '    shell: /bin/bash',
          '    lock_passwd: false',
        ]
      : []),
    'chpasswd:', '  expire: false', '  list:', `    - ${JSON.stringify(`${input.username}:${input.password}`)}`,
    LINUX_META_GUARD_WRITE_FILES,
    'runcmd:',
    `  - [sh, -lc, ${JSON.stringify(sshCmd)}]`,
    `  - [sh, -lc, ${JSON.stringify(metaGuardCmd)}]`,
  ];
  return `${lines.join('\n')}\n`;
}

function stripPowerShellDirective(raw: string): string {
  return raw.replace(/\r\n/g, '\n').trim().replace(/^<powershell>\s*/i, '').replace(/\s*<\/powershell>$/i, '').replace(/^#ps1(?:_sysnative|_x86)?\s*\n?/i, '').trim();
}

function buildWindowsCloudbaseInitScript(input: { username: string; password: string; hostName?: string; extraScripts: string[] }): string {
  const escapedUser = escapePowerShellSingleQuoted(input.username);
  const escapedPassword = escapePowerShellSingleQuoted(input.password);
  const lines: string[] = [
    '#ps1_sysnative',
    '$ErrorActionPreference = "Stop"',
    `$crUser = '${escapedUser}'`,
    `$crPass = '${escapedPassword}'`,
    '$crSecurePass = ConvertTo-SecureString -String $crPass -AsPlainText -Force',
    'if (Get-Command Get-LocalUser -ErrorAction SilentlyContinue) {',
    '  $existingUser = Get-LocalUser -Name $crUser -ErrorAction SilentlyContinue',
    '  if (-not $existingUser) {',
    '    New-LocalUser -Name $crUser -Password $crSecurePass -PasswordNeverExpires -AccountNeverExpires | Out-Null',
    '    Add-LocalGroupMember -Group "Administrators" -Member $crUser -ErrorAction SilentlyContinue',
    '  } else {',
    '    Set-LocalUser -Name $crUser -Password $crSecurePass -PasswordNeverExpires $true',
    '    Enable-LocalUser -Name $crUser',
    '  }',
    '} else {',
    '  & net user $crUser $crPass /active:yes | Out-Null',
    '}',
    '# Security (#15): block outbound access to OpenStack metadata endpoint 169.254.169.254 and scrub temp logs',
    'if (Get-Command New-NetFirewallRule -ErrorAction SilentlyContinue) {',
    '  if (-not (Get-NetFirewallRule -DisplayName "CyberRange-Block-Metadata-169-254" -ErrorAction SilentlyContinue)) {',
    '    New-NetFirewallRule -DisplayName "CyberRange-Block-Metadata-169-254" -Direction Outbound -RemoteAddress "169.254.169.254/32" -Action Block -Profile Any -ErrorAction SilentlyContinue | Out-Null',
    '  }',
    '} else {',
    '  & netsh advfirewall firewall add rule name="CyberRange-Block-Metadata-169-254" dir=out action=block remoteip=169.254.169.254/32 | Out-Null',
    '}',
    'Remove-Item -Path "$env:TEMP\\cloudbase-init*", "$env:ProgramFiles\\Cloudbase Solutions\\Cloudbase-Init\\log\\*" -Force -ErrorAction SilentlyContinue',
  ];

  const trimmedHostName = input.hostName?.trim();
  if (trimmedHostName && /^[A-Za-z0-9][A-Za-z0-9-]{0,14}$/.test(trimmedHostName)) {
    const escapedHost = escapePowerShellSingleQuoted(trimmedHostName);
    lines.push(`if ($env:COMPUTERNAME -ne '${escapedHost}') { try { Rename-Computer -NewName '${escapedHost}' -Force -ErrorAction SilentlyContinue } catch {} }`);
  }
  for (const [index, extra] of input.extraScripts.entries()) {
    const cleaned = stripPowerShellDirective(extra);
    if (cleaned) lines.push('', `# --- Custom Bootstrap Script ${index + 1} ---`, cleaned);
  }
  return `${lines.join('\n')}\n`;
}

function detectLinuxPartContentType(part: { type?: string; content: string }): string {
  const trimmed = part.content.trimStart();
  if (trimmed.startsWith('#cloud-config')) return 'text/cloud-config';
  if (trimmed.startsWith('#cloud-boothook')) return 'text/cloud-boothook';
  if (trimmed.startsWith('#part-handler')) return 'text/part-handler';
  if (trimmed.startsWith('#include')) return 'text/x-include-url';
  if (trimmed.startsWith('#!')) return 'text/x-shellscript';
  return part.type === 'cloud-init' ? 'text/cloud-config' : 'text/x-shellscript';
}

function normalizeLinuxPartBody(contentType: string, content: string): string {
  const normalized = content.replace(/\r\n/g, '\n');
  const suffixed = normalized.endsWith('\n') ? normalized : `${normalized}\n`;
  if (contentType === 'text/x-shellscript' && !normalized.trimStart().startsWith('#!')) return `#!/bin/sh\n${suffixed}`;
  if (contentType === 'text/cloud-config' && !normalized.trimStart().startsWith('#cloud-config')) return `#cloud-config\n${suffixed}`;
  return suffixed;
}

function extractExistingMultipartParts(raw: string): MimePart[] | null {
  const match = raw.match(/Content-Type:\s*multipart\/mixed;\s*boundary="?([^"\r\n;]+)"?/i);
  if (!match) return null;
  const sections = raw.replace(/\r\n/g, '\n').split(`--${match[1].trim()}`);
  const parts: MimePart[] = [];
  for (let i = 1; i < sections.length; i += 1) {
    if (sections[i].startsWith('--')) break;
    const trimmedSection = sections[i].replace(/^\n/, '');
    const splitIndex = trimmedSection.indexOf('\n\n');
    if (splitIndex < 0) continue;
    const headers = trimmedSection.slice(0, splitIndex);
    const body = `${trimmedSection.slice(splitIndex + 2).replace(/\n$/, '')}\n`;
    parts.push({
      contentType: headers.match(/Content-Type:\s*([^;\r\n]+)/i)?.[1]?.trim() || 'text/plain',
      filename: headers.match(/filename="?([^"\r\n;]+)"?/i)?.[1]?.trim() || `custom-part-${parts.length + 1}`,
      body,
    });
  }
  return parts.length > 0 ? parts : null;
}

function buildDeterministicMultipart(parts: MimePart[]): string {
  const safeParts = parts.map((part, index) => ({
    contentType: /^[A-Za-z0-9][A-Za-z0-9.+-]*\/[A-Za-z0-9][A-Za-z0-9.+-]*$/.test(String(part.contentType ?? '').trim()) ? String(part.contentType).trim() : 'text/plain',
    filename: String(part.filename ?? '').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 120) || `part-${index + 1}.txt`,
    body: part.body,
  }));
  const digest = createHash('sha256').update(safeParts.map((p) => `${p.contentType}\0${p.filename}\0${p.body}`).join('\0\0')).digest('hex').slice(0, 24);
  let boundary = `==CYBER_RANGE_BOUNDARY_${digest}==`;
  let salt = 0;
  while (safeParts.some((p) => p.body.includes(boundary))) boundary = `==CYBER_RANGE_BOUNDARY_${digest}_${++salt}==`;

  const chunks: string[] = [`Content-Type: multipart/mixed; boundary="${boundary}"`, 'MIME-Version: 1.0', ''];
  for (const part of safeParts) {
    chunks.push(
      `--${boundary}`,
      `Content-Type: ${part.contentType}; charset="utf-8"`,
      'MIME-Version: 1.0',
      'Content-Transfer-Encoding: 7bit',
      `Content-Disposition: attachment; filename="${part.filename}"`,
      '',
      part.body.replace(/\n$/, ''),
    );
  }
  chunks.push(`--${boundary}--`, '');
  return chunks.join('\n');
}

function assertUserDataWithinNovaLimit(userData: string): string {
  const encodedBytes = Buffer.from(userData, 'utf8').toString('base64').length;
  if (encodedBytes > OPENSTACK_USER_DATA_MAX_BASE64_BYTES) {
    throw new Error(`OpenStack user_data Base64 编码长度（${encodedBytes} 字节）超过 Nova 65535 字节限制，请精简启动脚本。`);
  }
  return userData;
}

export function buildOpenStackUserData(input: BuildOpenStackUserDataInput): string {
  const isWindows = input.isWindows === true;
  const username = input.username?.trim() || (isWindows ? 'Administrator' : 'root');
  assertValidCredentials(username, input.password);

  const scripts = (input.bootstrapScripts ?? []).filter((s) => typeof s?.content === 'string' && s.content.trim().length > 0);
  const customUserDataList = (Array.isArray(input.customUserData) ? input.customUserData : input.customUserData ? [input.customUserData] : [])
    .filter((item): item is string => typeof item === 'string' && item.trim().length > 0);

  if (isWindows) {
    return assertUserDataWithinNovaLimit(buildWindowsCloudbaseInitScript({
      username, password: input.password, hostName: input.hostName,
      extraScripts: [...scripts.map((s) => s.content), ...customUserDataList],
    }));
  }

  const credentialCloudConfig = buildLinuxCredentialCloudConfig({ username, password: input.password, hostName: input.hostName });
  if (scripts.length === 0 && customUserDataList.length === 0) return assertUserDataWithinNovaLimit(credentialCloudConfig);

  const parts: MimePart[] = [{ contentType: 'text/cloud-config', filename: '00-cyber-range-credentials.yaml', body: credentialCloudConfig }];
  const pushLinuxPart = (part: { type?: string; content: string }, baseName: string) => {
    const existingMultipart = extractExistingMultipartParts(part.content);
    if (existingMultipart) {
      parts.push(...existingMultipart);
      return;
    }
    const contentType = detectLinuxPartContentType(part);
    parts.push({ contentType, filename: `${baseName}.${contentType === 'text/cloud-config' ? 'yaml' : 'sh'}`, body: normalizeLinuxPartBody(contentType, part.content) });
  };
  for (const [index, script] of scripts.entries()) pushLinuxPart(script, `${String(index + 1).padStart(2, '0')}-bootstrap-${script.key || index + 1}`);
  for (const [index, customEntry] of customUserDataList.entries()) pushLinuxPart({ content: customEntry }, `${90 + index}-custom-user-data`);

  return assertUserDataWithinNovaLimit(buildDeterministicMultipart(parts));
}

export function preserveOpenStackHostUserData<T extends { hosts?: Array<Record<string, any>>; host_user_data?: Record<string, string> }>(
  deployedHostKeys: ReadonlySet<string>,
  priorVariables: { hosts?: Array<Record<string, any>>; host_user_data?: Record<string, string> },
  nextVariables: T,
): T {
  if (deployedHostKeys.size === 0) return nextVariables;
  const priorUserDataMap = priorVariables.host_user_data ?? {};
  const priorHostsByKey = new Map(
    (priorVariables.hosts ?? []).filter((h): h is Record<string, any> => Boolean(h && typeof h.key === 'string')).map((h) => [h.key as string, h]),
  );
  const nextUserDataMap: Record<string, string> = { ...(nextVariables.host_user_data ?? {}) };
  const nextHosts = (nextVariables.hosts ?? []).map((host) => {
    if (!deployedHostKeys.has(host.key)) return host;
    const priorHost = priorHostsByKey.get(host.key);
    if (!priorHost) throw new Error('Existing host startup data or frozen ownership cannot be verified; persisted variables were preserved');
    if (typeof priorUserDataMap[host.key] === 'string') nextUserDataMap[host.key] = priorUserDataMap[host.key];
    else delete nextUserDataMap[host.key];
    return { ...host, user_data: typeof priorHost.user_data === 'string' ? priorHost.user_data : '' };
  });
  return { ...nextVariables, hosts: nextHosts, host_user_data: nextUserDataMap };
}
