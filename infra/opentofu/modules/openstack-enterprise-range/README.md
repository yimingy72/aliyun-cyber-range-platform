# OpenStack enterprise range

Maps compiled multi-segment cyber range topologies onto OpenStack Neutron and Nova primitives while keeping input/output contracts aligned with `tencentcloud-enterprise-range` and `alicloud-enterprise-range`.

## Architecture & Constraints

- **Multi-zone networks & SNAT isolation (`non_snat_zone_mode`)**:
  - Every `network_zones` entry creates one `openstack_networking_network_v2` and one `openstack_networking_subnet_v2`.
  - Zones with `enable_snat = true` attach to the unified external router (`openstack_networking_router_v2.external[0]`, bound to `external_network_id` with `enable_snat = true`).
  - Because OpenStack Neutron routers do not support per-subnet SNAT disable on a single gateway router, zones with `enable_snat = false` follow `non_snat_zone_mode`:
    - `"isolated_router"` (default): attaches non-SNAT zones to an independent internal router (`openstack_networking_router_v2.internal[0]`) with no `external_network_id`. Non-SNAT zones route east-west among themselves with strict L3 internet isolation; dual-homed pivot/bastion hosts bridge DMZ and internal zones.
    - `"shared_router"`: attaches non-SNAT zones to the external router for direct L3 east-west routing; callers must restrict internet egress using per-NIC `security_group_rules`.
    - `"none"`: leaves non-SNAT zones unattached to any router (pure L2-only isolation).
- **Per-host, per-NIC security groups**:
  - Every NIC receives its own `openstack_networking_secgroup_v2` with `delete_default_rules = true`.
  - OpenStack Neutron security groups are allow-only (implicit default deny). Rules with `action` in `ACCEPT`/`ALLOW` are materialized; `DROP`/`DENY` rules are ignored.
  - When `default_egress_allow_all = true` (default), NICs without explicit egress rules receive a default IPv4 allow-all egress rule; NICs with explicit egress rules enforce only those rules.
- **Multi-NIC & secondary private IPs**:
  - Every NIC is created as an `openstack_networking_port_v2` with its fixed IP, dedicated security group, and `allowed_address_pairs` for `secondary_ips`.
  - Ports are attached to `openstack_compute_instance_v2` in deterministic `device_index` order (`0`, `1`, `2`, ...).
- **Direct Floating IP vs. DNAT port forwarding**:
  - Direct EIPs use `openstack_networking_floatingip_v2` + `openstack_networking_floatingip_associate_v2` bound to a target `port_id`.
  - DNAT port forwarding uses an unassociated `openstack_networking_floatingip_v2` + one or more `openstack_networking_portforwarding_v2` rules (requires the Neutron `floating-ip-port-forwarding` extension on the target OpenStack cloud). Multiple rules can share one Floating IP on distinct `(external_port, protocol)` pairs.
  - A Floating IP cannot be both directly associated and used for DNAT; this is checked automatically.

## Validation

```sh
tofu fmt -check -recursive infra/opentofu/modules/openstack-enterprise-range
tofu -chdir=infra/opentofu/modules/openstack-enterprise-range init -backend=false
tofu -chdir=infra/opentofu/modules/openstack-enterprise-range validate
tofu -chdir=infra/opentofu/modules/openstack-enterprise-range test -no-color
```
