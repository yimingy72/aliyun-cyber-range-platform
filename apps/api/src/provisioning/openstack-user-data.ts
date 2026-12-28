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
  if (!SAFE_USERNAME_PATTERN.test(username)) {
    throw new Error(`OpenStack 实例登录用户名不合法：${username}`);
  }
  if (!password || password.length < 6 || password.length > 128 || /[\r\n\0]/.test(password)) {
    throw new Error('OpenStack 实例登录密码不合法：长度需在 6-128 字符之间且不能包含换行或空字节。');
  }
}

function escapePowerShellSingleQuoted(value: string): string {
  // PowerShell treats both ASCII single quotes and Unicode curly single quotes (\u2018-\u201b) as string delimiters.
  return value.replace(/['\u2018-\u201b]/g, '$&$&');
}

function buildLinuxCredentialCloudConfig(input: {
  username: string;
  password: string;
  hostName?: string;
}): string {
  const isRoot = input.username === 'root';
  const lines: string[] = [
    '#cloud-config',
    'merge_how:',
    '  - name: list',
    '    settings: [append]',
    '  - name: dict',
    '    settings: [no_replace, recurse_list]',
    'ssh_pwauth: true',
  ];

  if (isRoot) {
    lines.push('disable_root: false');
  }

  const trimmedHostName = input.hostName?.trim();
  if (trimmedHostName && /^[A-Za-z0-9][A-Za-z0-9.-]{0,62}$/.test(trimmedHostName)) {
    lines.push(`hostname: ${JSON.stringify(trimmedHostName)}`);
    lines.push('manage_etc_hosts: true');
  }

  if (!isRoot) {
    lines.push('users:');
    lines.push('  - default');
    lines.push(`  - name: ${JSON.stringify(input.username)}`);
    lines.push('    sudo: ALL=(ALL) NOPASSWD:ALL');
    lines.push('    shell: /bin/bash');
    lines.push('    lock_passwd: false');
  }

  lines.push('chpasswd:');
  lines.push('  expire: false');
  lines.push('  list:');
  lines.push(`    - ${JSON.stringify(`${input.username}:${input.password}`)}`);

  lines.push('write_files:');
  lines.push('  - path: /usr/local/sbin/cyber-range-meta-guard.sh');
  lines.push('    permissions: "0755"');
  lines.push('    content: |');
  lines.push('      #!/bin/sh');
  lines.push('      META_GUARDED=0');
  lines.push('      if command -v iptables >/dev/null 2>&1; then');
  lines.push('        if iptables -C OUTPUT -m owner ! --uid-owner 0 -d 169.254.169.254 -j DROP 2>/dev/null || iptables -I OUTPUT 1 -m owner ! --uid-owner 0 -d 169.254.169.254 -j DROP 2>/dev/null; then');
  lines.push('          META_GUARDED=1');
  lines.push('        fi');
  lines.push('      fi');
  lines.push('      if command -v nft >/dev/null 2>&1; then');
  lines.push('        if nft add table inet cr_meta_guard 2>/dev/null && nft add chain inet cr_meta_guard output "{ type filter hook output priority 0; policy accept; }" 2>/dev/null && nft add rule inet cr_meta_guard output ip daddr 169.254.169.254 meta skuid != 0 drop 2>/dev/null; then');
  lines.push('          META_GUARDED=1');
  lines.push('        fi');
  lines.push('      fi');
  lines.push('      if [ "$META_GUARDED" = "0" ] && command -v ip >/dev/null 2>&1; then');
  lines.push('        ip route del 169.254.169.254/32 2>/dev/null || true');
  lines.push('        ip route replace blackhole 169.254.169.254/32 2>/dev/null || true');
  lines.push('      fi');
  lines.push('  - path: /etc/systemd/system/cyber-range-meta-guard.service');
  lines.push('    permissions: "0644"');
  lines.push('    content: |');
  lines.push('      [Unit]');
  lines.push('      Description=Cyber Range Metadata Guard');
  lines.push('      After=network-online.target');
  lines.push('      Wants=network-online.target');
  lines.push('      [Service]');
  lines.push('      Type=oneshot');
  lines.push('      ExecStart=/usr/local/sbin/cyber-range-meta-guard.sh');
  lines.push('      RemainAfterExit=yes');
  lines.push('      [Install]');
  lines.push('      WantedBy=multi-user.target');

  lines.push('runcmd:');
  lines.push(
    `  - [sh, -lc, ${JSON.stringify(
      [
        'mkdir -p /etc/ssh/sshd_config.d',
        'printf "PasswordAuthentication yes\\n' + (isRoot ? 'PermitRootLogin yes\\n' : '') + '" > /etc/ssh/sshd_config.d/00-cyber-range-auth.conf',
        'if [ -f /etc/ssh/sshd_config ]; then sed -i -E "s/^[#[:space:]]*PasswordAuthentication.*/PasswordAuthentication yes/" /etc/ssh/sshd_config' +
          (isRoot ? '; sed -i -E "s/^[#[:space:]]*PermitRootLogin.*/PermitRootLogin yes/" /etc/ssh/sshd_config' : '') +
          '; fi',
        '(systemctl try-reload-or-restart sshd || systemctl try-reload-or-restart ssh || systemctl reload sshd || systemctl reload ssh || service sshd reload || service ssh reload || true)',
      ].join(' && '),
    )}]`,
  );
  // Security (#15): block non-root local users from reading OpenStack metadata (169.254.169.254)
  // to prevent low-privilege shells in lab VMs from exfiltrating bootstrap passwords, and scrub cached user-data
  // without deleting /var/lib/cloud/instances/*/scripts/* before cc_scripts_user runs.
  lines.push(
    `  - [sh, -lc, ${JSON.stringify(
      [
        '/usr/local/sbin/cyber-range-meta-guard.sh',
        'if command -v systemctl >/dev/null 2>&1; then systemctl daemon-reload 2>/dev/null; systemctl enable cyber-range-meta-guard.service 2>/dev/null || true; fi',
        'rm -f /var/lib/cloud/instance/user-data.txt /var/lib/cloud/instance/user-data.txt.i /var/lib/cloud/instances/*/user-data.txt* 2>/dev/null || true',
      ].join(' ; '),
    )}]`,
  );

  return `${lines.join('\n')}\n`;
}

function stripPowerShellDirective(raw: string): string {
  const normalized = raw.replace(/\r\n/g, '\n').trim();
  const unwrapped = normalized
    .replace(/^<powershell>\s*/i, '')
    .replace(/\s*<\/powershell>$/i, '')
    .replace(/^#ps1(?:_sysnative|_x86)?\s*\n?/i, '');
  return unwrapped.trim();
}

function buildWindowsCloudbaseInitScript(input: {
  username: string;
  password: string;
  hostName?: string;
  extraScripts: string[];
}): string {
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
    lines.push(
      `if ($env:COMPUTERNAME -ne '${escapedHost}') { try { Rename-Computer -NewName '${escapedHost}' -Force -ErrorAction SilentlyContinue } catch {} }`,
    );
  }

  for (const [index, extra] of input.extraScripts.entries()) {
    const cleaned = stripPowerShellDirective(extra);
    if (!cleaned) continue;
    lines.push('');
    lines.push(`# --- Custom Bootstrap Script ${index + 1} ---`);
    lines.push(cleaned);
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
  if (part.type === 'cloud-init') return 'text/cloud-config';
  return 'text/x-shellscript';
}

function normalizeLinuxPartBody(contentType: string, content: string): string {
  const normalized = content.replace(/\r\n/g, '\n');
  if (contentType === 'text/x-shellscript' && !normalized.trimStart().startsWith('#!')) {
    return `#!/bin/sh\n${normalized.endsWith('\n') ? normalized : `${normalized}\n`}`;
  }
  if (contentType === 'text/cloud-config' && !normalized.trimStart().startsWith('#cloud-config')) {
    return `#cloud-config\n${normalized.endsWith('\n') ? normalized : `${normalized}\n`}`;
  }
  return normalized.endsWith('\n') ? normalized : `${normalized}\n`;
}

function extractExistingMultipartParts(raw: string): MimePart[] | null {
  const match = raw.match(/Content-Type:\s*multipart\/mixed;\s*boundary="?([^"\r\n;]+)"?/i);
  if (!match) return null;
  const boundary = match[1].trim();
  const normalized = raw.replace(/\r\n/g, '\n');
  const sections = normalized.split(`--${boundary}`);
  const parts: MimePart[] = [];
  for (let i = 1; i < sections.length; i += 1) {
    const section = sections[i];
    if (section.startsWith('--')) break;
    const trimmedSection = section.replace(/^\n/, '');
    const splitIndex = trimmedSection.indexOf('\n\n');
    if (splitIndex < 0) continue;
    const headers = trimmedSection.slice(0, splitIndex);
    const body = trimmedSection.slice(splitIndex + 2).replace(/\n$/, '') + '\n';
    const ctMatch = headers.match(/Content-Type:\s*([^;\r\n]+)/i);
    const fnMatch = headers.match(/filename="?([^"\r\n;]+)"?/i);
    parts.push({
      contentType: ctMatch?.[1]?.trim() || 'text/plain',
      filename: fnMatch?.[1]?.trim() || `custom-part-${parts.length + 1}`,
      body,
    });
  }
  return parts.length > 0 ? parts : null;
}

function sanitizeMimeFilename(raw: string, fallbackIndex: number): string {
  const sanitized = String(raw ?? '')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 120);
  return sanitized || `part-${fallbackIndex + 1}.txt`;
}

function sanitizeMimeContentType(raw: string): string {
  const trimmed = String(raw ?? '').trim();
  return /^[A-Za-z0-9][A-Za-z0-9.+-]*\/[A-Za-z0-9][A-Za-z0-9.+-]*$/.test(trimmed)
    ? trimmed
    : 'text/plain';
}

function buildDeterministicMultipart(parts: MimePart[]): string {
  const safeParts = parts.map((part, index) => ({
    contentType: sanitizeMimeContentType(part.contentType),
    filename: sanitizeMimeFilename(part.filename, index),
    body: part.body,
  }));
  const digest = createHash('sha256')
    .update(safeParts.map((part) => `${part.contentType}\0${part.filename}\0${part.body}`).join('\0\0'))
    .digest('hex')
    .slice(0, 24);
  let boundary = `==CYBER_RANGE_BOUNDARY_${digest}==`;
  let salt = 0;
  while (safeParts.some((part) => part.body.includes(boundary))) {
    salt += 1;
    boundary = `==CYBER_RANGE_BOUNDARY_${digest}_${salt}==`;
  }

  const chunks: string[] = [
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    'MIME-Version: 1.0',
    '',
  ];

  for (const part of safeParts) {
    chunks.push(`--${boundary}`);
    chunks.push(`Content-Type: ${part.contentType}; charset="utf-8"`);
    chunks.push('MIME-Version: 1.0');
    chunks.push('Content-Transfer-Encoding: 7bit');
    chunks.push(`Content-Disposition: attachment; filename="${part.filename}"`);
    chunks.push('');
    chunks.push(part.body.replace(/\n$/, ''));
  }

  chunks.push(`--${boundary}--`);
  chunks.push('');
  return chunks.join('\n');
}

function assertUserDataWithinNovaLimit(userData: string): string {
  const encodedBytes = Buffer.from(userData, 'utf8').toString('base64').length;
  if (encodedBytes > OPENSTACK_USER_DATA_MAX_BASE64_BYTES) {
    throw new Error(
      `OpenStack user_data Base64 编码长度（${encodedBytes} 字节）超过 Nova 65535 字节限制，请精简启动脚本。`,
    );
  }
  return userData;
}

export function buildOpenStackUserData(input: BuildOpenStackUserDataInput): string {
  const isWindows = input.isWindows === true;
  const username = (input.username?.trim() || (isWindows ? 'Administrator' : 'root'));
  assertValidCredentials(username, input.password);

  const scripts = (input.bootstrapScripts ?? []).filter(
    (script) => typeof script?.content === 'string' && script.content.trim().length > 0,
  );
  const customUserDataList = (
    Array.isArray(input.customUserData)
      ? input.customUserData
      : input.customUserData
        ? [input.customUserData]
        : []
  ).filter((item): item is string => typeof item === 'string' && item.trim().length > 0);

  if (isWindows) {
    const extraScripts = [
      ...scripts.map((script) => script.content),
      ...customUserDataList,
    ];
    return assertUserDataWithinNovaLimit(
      buildWindowsCloudbaseInitScript({
        username,
        password: input.password,
        hostName: input.hostName,
        extraScripts,
      }),
    );
  }

  const credentialCloudConfig = buildLinuxCredentialCloudConfig({
    username,
    password: input.password,
    hostName: input.hostName,
  });

  if (scripts.length === 0 && customUserDataList.length === 0) {
    return assertUserDataWithinNovaLimit(credentialCloudConfig);
  }

  const parts: MimePart[] = [
    {
      contentType: 'text/cloud-config',
      filename: '00-cyber-range-credentials.yaml',
      body: credentialCloudConfig,
    },
  ];

  for (const [index, script] of scripts.entries()) {
    const existingMultipart = extractExistingMultipartParts(script.content);
    if (existingMultipart) {
      parts.push(...existingMultipart);
      continue;
    }
    const contentType = detectLinuxPartContentType(script);
    const ext = contentType === 'text/cloud-config' ? 'yaml' : 'sh';
    parts.push({
      contentType,
      filename: `${String(index + 1).padStart(2, '0')}-bootstrap-${script.key || index + 1}.${ext}`,
      body: normalizeLinuxPartBody(contentType, script.content),
    });
  }

  for (const [index, customEntry] of customUserDataList.entries()) {
    const existingMultipart = extractExistingMultipartParts(customEntry);
    if (existingMultipart) {
      parts.push(...existingMultipart);
    } else {
      const contentType = detectLinuxPartContentType({ content: customEntry });
      const ext = contentType === 'text/cloud-config' ? 'yaml' : 'sh';
      parts.push({
        contentType,
        filename: `${90 + index}-custom-user-data.${ext}`,
        body: normalizeLinuxPartBody(contentType, customEntry),
      });
    }
  }

  return assertUserDataWithinNovaLimit(buildDeterministicMultipart(parts));
}

export function preserveOpenStackHostUserData<T extends { hosts?: Array<Record<string, any>>; host_user_data?: Record<string, string> }>(
  deployedHostKeys: ReadonlySet<string>,
  priorVariables: { hosts?: Array<Record<string, any>>; host_user_data?: Record<string, string> },
  nextVariables: T,
): T {
  if (deployedHostKeys.size === 0) {
    return nextVariables;
  }

  const priorUserDataMap = priorVariables.host_user_data ?? {};
  const priorHostsByKey = new Map(
    (priorVariables.hosts ?? [])
      .filter((host): host is Record<string, any> => Boolean(host && typeof host.key === 'string'))
      .map((host) => [host.key as string, host]),
  );

  const nextUserDataMap: Record<string, string> = { ...(nextVariables.host_user_data ?? {}) };
  const nextHosts = (nextVariables.hosts ?? []).map((host) => {
    if (!deployedHostKeys.has(host.key)) {
      return host;
    }
    const priorHost = priorHostsByKey.get(host.key);
    if (!priorHost) {
      throw new Error('Existing host startup data or frozen ownership cannot be verified; persisted variables were preserved');
    }
    if (typeof priorUserDataMap[host.key] === 'string') {
      nextUserDataMap[host.key] = priorUserDataMap[host.key];
    } else {
      delete nextUserDataMap[host.key];
    }
    return {
      ...host,
      user_data: typeof priorHost.user_data === 'string' ? priorHost.user_data : '',
    };
  });

  return {
    ...nextVariables,
    hosts: nextHosts,
    host_user_data: nextUserDataMap,
  };
}
