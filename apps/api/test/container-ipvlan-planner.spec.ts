import {
  planRangeContainerIpvlan,
  planSingleContainerIsolation,
  type OpenStackContainerNetworkZoneSpec,
  type OpenStackContainerNodeSpec,
} from '../src/container-runtime';

describe('container-ipvlan-planner', () => {
  const baseZones: OpenStackContainerNetworkZoneSpec[] = [
    {
      zoneKey: 'dmz',
      networkId: 'net-dmz',
      subnetId: 'subnet-dmz',
      cidr: '192.168.10.0/24',
      gatewayIp: '192.168.10.1',
      vmFixedIps: ['192.168.10.10', '192.168.10.11'],
    },
    {
      zoneKey: 'corp',
      networkId: 'net-corp',
      subnetId: 'subnet-corp',
      cidr: '10.10.20.0/24',
      gatewayIp: '10.10.20.1',
      vmFixedIps: ['10.10.20.5'],
      internalOnly: true,
      hostInterfaceHint: 'ens5',
    },
    {
      // VM-only zone: container host must NOT attach an unnecessary NIC here.
      zoneKey: 'db-vm-only',
      networkId: 'net-db',
      subnetId: 'subnet-db',
      cidr: '10.10.30.0/24',
      gatewayIp: '10.10.30.1',
      vmFixedIps: ['10.10.30.10'],
    },
  ];

  const baseContainers: OpenStackContainerNodeSpec[] = [
    {
      nodeKey: 'web-nginx',
      name: 'Web Frontend',
      image: 'registry.internal:5000/web/nginx:1.27',
      zoneKey: 'dmz',
      fixedIp: '192.168.10.20',
      subnetCidr: '192.168.10.0/24',
      gatewayIp: '192.168.10.1',
    },
    {
      nodeKey: 'waf-proxy',
      name: 'WAF Proxy',
      image: 'registry.internal:5000/sec/waf:1.0',
      zoneKey: 'dmz',
      fixedIp: '192.168.10.21',
      subnetCidr: '192.168.10.0/24',
      gatewayIp: '192.168.10.1',
    },
    {
      nodeKey: 'internal-api',
      name: 'Internal API',
      image: 'registry.internal:5000/app/api:2.1',
      zoneKey: 'corp',
      fixedIp: '10.10.20.50',
      subnetCidr: '10.10.20.0/24',
      gatewayIp: '10.10.20.1',
    },
  ];

  it('plans one host NIC per container-bearing zone, reserved Neutron ports, allowed_address_pairs, and ipvlan L2 bindings', () => {
    const plan = planRangeContainerIpvlan({
      rangeInstanceId: 'range-inst-alpha',
      ownerId: 'user-alice',
      networkZones: baseZones,
      containerNodes: baseContainers,
    });

    // Only corp and dmz have container nodes (sorted deterministically); db-vm-only is omitted.
    expect(plan.portOwnershipMode).toBe('opentofu_single_owner');
    expect(plan.zoneAttachments.map((z) => z.zoneKey)).toEqual(['corp', 'dmz']);

    const corpZone = plan.zoneAttachments[0];
    expect(corpZone.interfaceMatchStrategy).toBe('explicit_name');
    expect(corpZone.disableDhcpOnHostInterface).toBe(true);
    expect(corpZone.forbidDefaultRoute).toBe(true);
    expect(corpZone.hostPortSpec.noFixedIp).toBe(true);
    expect(corpZone.hostPortSpec.owner).toBe('opentofu_range_state');
    expect(corpZone.parentInterfaceHint).toBe('ens5');
    expect(corpZone.dockerIpvlanNetwork.parentInterface).toBe('ens5');
    expect(corpZone.dockerIpvlanNetwork.internal).toBe(true);
    expect(corpZone.allowedAddressPairs).toEqual([
      { ipAddress: '10.10.20.50', cidr: '10.10.20.50/32', nodeKey: 'internal-api' },
    ]);

    const dmzZone = plan.zoneAttachments[1];
    expect(dmzZone.interfaceMatchStrategy).toBe('mac_address');
    expect(dmzZone.hostPortSpec.noFixedIp).toBe(true);
    expect(dmzZone.allowedAddressPairs).toEqual([
      { ipAddress: '192.168.10.21', cidr: '192.168.10.21/32', nodeKey: 'waf-proxy' },
      { ipAddress: '192.168.10.20', cidr: '192.168.10.20/32', nodeKey: 'web-nginx' },
    ]);

    // One OpenTofu-owned unbound reserved port per container IP with empty deviceOwner (P1-4 OVN virtual port FIP compat).
    expect(plan.dockerMtu).toBe(1450);
    expect(plan.reservedPorts).toHaveLength(3);
    expect(plan.reservedPorts.every((p) => p.deviceOwner === '')).toBe(true);
    expect(plan.reservedPorts.every((p) => p.owner === 'opentofu_range_state')).toBe(true);
    expect(plan.reservedPorts.every((p) => p.tags.includes('PlatformResourceType=container-reserved-port'))).toBe(true);
    expect(plan.reservedPorts.map((p) => p.fixedIp)).toEqual([
      '10.10.20.50',
      '192.168.10.21',
      '192.168.10.20',
    ]);

    // Container endpoint bindings pin exact fixed IPv4 addresses on their zone's ipvlan network.
    const webBinding = plan.containerBindings.find((b) => b.nodeKey === 'web-nginx');
    expect(webBinding).toBeDefined();
    expect(webBinding!.networkingConfig.EndpointsConfig[dmzZone.dockerIpvlanNetwork.name]).toMatchObject({
      IPAMConfig: { IPv4Address: '192.168.10.20' },
    });
  });

  it('produces zero naming/label collisions when two range instances reuse identical CIDRs and identical fixed IPs', () => {
    const planA = planRangeContainerIpvlan({
      rangeInstanceId: 'range-inst-team-a',
      ownerId: 'team-a',
      networkZones: baseZones,
      containerNodes: baseContainers,
    });
    const planB = planRangeContainerIpvlan({
      rangeInstanceId: 'range-inst-team-b',
      ownerId: 'team-b',
      networkZones: baseZones,
      containerNodes: baseContainers,
    });

    expect(planA.tenantIsolationKey).not.toBe(planB.tenantIsolationKey);

    // Both plans preserve the exact identical topology CIDRs and fixed IPs.
    expect(planA.containerBindings.map((b) => b.fixedIp)).toEqual(planB.containerBindings.map((b) => b.fixedIp));
    expect(planA.zoneAttachments.map((z) => z.subnetCidr)).toEqual(planB.zoneAttachments.map((z) => z.subnetCidr));

    // Yet every Docker network name, reserved port name, host NIC port name, and container name is strictly disjoint.
    const aNetNames = new Set(planA.zoneAttachments.map((z) => z.dockerIpvlanNetwork.name));
    for (const z of planB.zoneAttachments) {
      expect(aNetNames.has(z.dockerIpvlanNetwork.name)).toBe(false);
    }

    const aPortNames = new Set(planA.reservedPorts.map((p) => p.portName));
    for (const p of planB.reservedPorts) {
      expect(aPortNames.has(p.portName)).toBe(false);
    }

    const aContainerNames = new Set(planA.containerBindings.map((b) => b.containerName));
    for (const b of planB.containerBindings) {
      expect(aContainerNames.has(b.containerName)).toBe(false);
    }
  });

  it('detects VM IP conflicts, duplicate container IPs, gateway/network/broadcast IPs, and CIDR mismatches', () => {
    // Collides with VM fixed IP 192.168.10.10
    expect(() =>
      planRangeContainerIpvlan({
        rangeInstanceId: 'range-conflict-vm',
        networkZones: baseZones,
        containerNodes: [{ ...baseContainers[0], fixedIp: '192.168.10.10' }],
      }),
    ).toThrow(/IP conflict.*vm:192\.168\.10\.10/);

    // Two containers claim identical fixed IP
    expect(() =>
      planRangeContainerIpvlan({
        rangeInstanceId: 'range-conflict-ctr',
        networkZones: baseZones,
        containerNodes: [
          baseContainers[0],
          { ...baseContainers[1], fixedIp: '192.168.10.20' },
        ],
      }),
    ).toThrow(/IP conflict.*container:web-nginx/);

    // Gateway IP collision
    expect(() =>
      planRangeContainerIpvlan({
        rangeInstanceId: 'range-conflict-gw',
        networkZones: baseZones,
        containerNodes: [{ ...baseContainers[0], fixedIp: '192.168.10.1' }],
      }),
    ).toThrow(/IP conflict.*gateway:dmz/);

    // Network address or broadcast address
    expect(() =>
      planRangeContainerIpvlan({
        rangeInstanceId: 'range-net-addr',
        networkZones: baseZones,
        containerNodes: [{ ...baseContainers[0], fixedIp: '192.168.10.0' }],
      }),
    ).toThrow(/network or broadcast/);

    expect(() =>
      planRangeContainerIpvlan({
        rangeInstanceId: 'range-bcast-addr',
        networkZones: baseZones,
        containerNodes: [{ ...baseContainers[0], fixedIp: '192.168.10.255' }],
      }),
    ).toThrow(/network or broadcast/);

    // Outside subnet CIDR
    expect(() =>
      planRangeContainerIpvlan({
        rangeInstanceId: 'range-outside-cidr',
        networkZones: baseZones,
        containerNodes: [{ ...baseContainers[0], fixedIp: '192.168.11.20' }],
      }),
    ).toThrow(/outside zone/);

    // Mismatched node subnetCidr vs zone CIDR
    expect(() =>
      planRangeContainerIpvlan({
        rangeInstanceId: 'range-bad-cidr',
        networkZones: baseZones,
        containerNodes: [{ ...baseContainers[0], subnetCidr: '192.168.99.0/24' }],
      }),
    ).toThrow(/does not match zone/);
  });

  it('plans strictly isolated per-user single-container networks', () => {
    const planUser1 = planSingleContainerIsolation({
      singleInstanceId: 'single-001',
      ownerId: 'student-1',
      node: baseContainers[0],
    });
    const planUser2 = planSingleContainerIsolation({
      singleInstanceId: 'single-002',
      ownerId: 'student-2',
      node: baseContainers[0],
    });

    expect(planUser1.network.name).not.toBe(planUser2.network.name);
    expect(planUser1.containerName).not.toBe(planUser2.containerName);
    expect(planUser1.network.labels?.['cyber-range.owner-id']).toBe('student-1');
    expect(planUser2.network.labels?.['cyber-range.owner-id']).toBe('student-2');
  });

  it('generates container-netns nftables (hook input/output), parent netdev guard, direction-split union SG, ipvlan_flag=private, and reserved-port FIP bindings (P0-2, P1-4, P1-6, #11, #12)', () => {
    const plan = planRangeContainerIpvlan({
      rangeInstanceId: 'range-nft-fip',
      dockerMtu: 1450,
      networkZones: [{ ...baseZones[0], ipvlanFlag: 'private' }],
      managementSubnetCidr: '10.240.0.0/24',
      controlPlaneCidrs: ['10.10.0.0/24'],
      containerNodes: [
        {
          ...baseContainers[0],
          // Only ingress allowlist specified; egress must remain unrestricted in union SG (P1-6)!
          securityRules: [
            { direction: 'ingress', protocol: 'tcp', portRangeMin: 80, portRangeMax: 80, remoteIpPrefix: '0.0.0.0/0', action: 'accept' },
          ],
          publicAccess: {
            mode: 'reserved_port_floating_ip',
            containerPort: 80,
            protocol: 'tcp',
          },
        },
        {
          ...baseContainers[1],
          securityRules: [
            { direction: 'ingress', protocol: 'tcp', portRangeMin: 443, portRangeMax: 443, remoteIpPrefix: '192.168.10.0/24', action: 'accept' },
            // Drop-only egress denylist must NOT append a blanket egress drop (P1-6)!
            { direction: 'egress', protocol: 'tcp', portRangeMin: 25, portRangeMax: 25, remoteIpPrefix: '0.0.0.0/0', action: 'drop' },
          ],
        },
      ],
    });

    // P0-2 & #12: ipvlan_flag=private + MTU 1450 + parent netdev guard
    expect(plan.zoneAttachments[0].dockerIpvlanNetwork.ipvlanFlag).toBe('private');
    expect(plan.zoneAttachments[0].dockerIpvlanNetwork.mtu).toBe(1450);
    const parentScript = plan.zoneAttachments[0].parentNetdevGuard.renderApplyScript('ens4');
    expect(parentScript).toContain('table netdev');
    expect(parentScript).toContain('hook egress device "ens4"');
    expect(parentScript).toContain('169.254.169.254/32');

    // P1-6: Direction-split Neutron union SG: ingress has union [80, 443], egress stays allow-all
    const unionRules = plan.zoneAttachments[0].hostPortSpec.neutronUnionSecurityRules;
    const unionIngress = unionRules.filter((r) => r.direction === 'ingress');
    const unionEgress = unionRules.filter((r) => r.direction === 'egress');
    expect(unionIngress.map((r) => r.portRangeMin).sort((a, b) => (a ?? 0) - (b ?? 0))).toEqual([80, 443]);
    expect(unionEgress).toEqual([
      expect.objectContaining({ direction: 'egress', protocol: 'all', action: 'accept' }),
    ]);

    // P0-2 & P1-6: Container-netns nftables (`hook input` + `hook output`, idempotent flush, metadata/mgmt/control-plane drop)
    const webNft = plan.containerNftablesPolicies.find((p) => p.nodeKey === 'web-nginx')!;
    expect(webNft.executionMode).toBe('container_netns');
    expect(webNft.applyScript).toContain(`flush table inet ${webNft.tableName}`);
    expect(webNft.applyScript).toContain('type filter hook input');
    expect(webNft.applyScript).toContain('type filter hook output');
    expect(webNft.outputRules).toContain('ip daddr 169.254.169.254/32 drop');
    expect(webNft.outputRules).toContain('ip daddr 10.240.0.0/24 drop');
    expect(webNft.outputRules).toContain('ip daddr 10.10.0.0/24 drop');
    expect(webNft.inputRules).toContain('ip saddr 0.0.0.0/0 tcp dport 80 accept');
    expect(webNft.inputRules[webNft.inputRules.length - 1]).toBe('drop');

    // Drop-only egress denylist on waf-proxy must NOT end with blanket `drop`
    const wafNft = plan.containerNftablesPolicies.find((p) => p.nodeKey === 'waf-proxy')!;
    expect(wafNft.outputRules).toContain('ip daddr 0.0.0.0/0 tcp dport 25 drop');
    expect(wafNft.outputRules[wafNft.outputRules.length - 1]).not.toBe('drop');

    // P1-6: Runtime whitelist rejects invalid rule protocol/direction/action
    expect(() =>
      planRangeContainerIpvlan({
        rangeInstanceId: 'range-bad-rule',
        networkZones: [baseZones[0]],
        containerNodes: [
          {
            ...baseContainers[0],
            securityRules: [
              { direction: 'ingress', protocol: 'tcp; drop' as 'tcp', action: 'accept' },
            ],
          },
        ],
      }),
    ).toThrow(/Invalid container security rule protocol/);

    // Addition #11: Floating IP binds to the container's Neutron reserved port
    expect(plan.floatingIpBindings).toHaveLength(1);
    expect(plan.floatingIpBindings[0]).toMatchObject({
      targetNeutronPortType: 'container_reserved_port',
      nodeKey: 'web-nginx',
      fixedIp: '192.168.10.20',
      containerPort: 80,
    });
  });
});
