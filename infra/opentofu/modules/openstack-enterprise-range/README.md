# OpenStack enterprise range

Maps compiled multi-segment cyber range topologies onto OpenStack Neutron and Nova primitives while keeping input/output contracts aligned with `tencentcloud-enterprise-range` and `alicloud-enterprise-range`.

## Architecture & Constraints

- **Multi-zone networks & SNAT isolation (`non_snat_zone_mode`)**:
  - Every `network_zones` entry creates one `openstack_networking_network_v2` and one `openstack_networking_subnet_v2`.
  - Zones with `enable_snat = true` attach to the unified external router (`openstack_networking_router_v2.external[0]`, bound to `external_network_id`; `enable_snat` is omitted so non-admin tenants use Neutron's default SNAT without triggering 403 Forbidden).
  - Because OpenStack Neutron routers do not support per-subnet SNAT disable on a single gateway router, zones with `enable_snat = false` follow `non_snat_zone_mode`:
    - `"isolated_router"` (default): attaches non-SNAT zones (unless `no_gateway = true`) to an independent internal router (`openstack_networking_router_v2.internal[0]`) with no `external_network_id`. Non-SNAT zones route east-west among themselves with strict L3 internet isolation; dual-homed pivot/bastion hosts bridge DMZ and internal zones.
    - `"shared_router"`: attaches non-SNAT zones (unless `no_gateway = true`) to the external router for direct L3 east-west routing; callers must restrict internet egress using per-NIC `security_group_rules`.
    - `"none"`: leaves non-SNAT zones unattached to any router and defaults `no_gateway = true` on their subnets to prevent dual default gateways on multi-NIC hosts.
  - Zones also support explicit `no_gateway` and `host_routes` (`openstack_networking_subnet_route_v2`) for multi-NIC routing control.
- **Per-host, per-NIC security groups**:
  - Every NIC receives its own `openstack_networking_secgroup_v2` with `delete_default_rules = true`.
  - OpenStack Neutron security groups are allow-only (implicit default deny). Rules with `action` in `ACCEPT`/`ALLOW` are materialized; `DROP`/`DENY` rules are not created as Neutron rules, and any explicit egress rule (including `DROP`/`DENY`) suppresses the fallback `default_egress` rule.
  - When `default_egress_allow_all = true` (default), NICs with zero explicit egress rules receive a default IPv4 allow-all egress rule; NICs with explicit egress rules enforce only those rules.
- **Multi-NIC, secondary private IPs & hybrid container networking (`allowed_address_pairs` / `reserved_ports`)**:
  - Every NIC is created as an `openstack_networking_port_v2` with its primary `fixed_ip` and dedicated security group. Single-IP `secondary_ips` are bound as additional Neutron `fixed_ip` blocks (IPAM-reserved and valid for Neutron port forwarding); CIDR `secondary_ips` and explicit `allowed_address_pairs` (single IP or CIDR, e.g. for Docker `ipvlan` L2 container host NICs) are added to `allowed_address_pairs`.
  - Optional `reserved_ports` creates unbound `admin_state_up = false` Neutron ports (`no_security_groups = true`) to reserve container fixed IPs in Neutron IPAM without DHCP/VM collision.
  - Ports are attached to `openstack_compute_instance_v2` in deterministic `device_index` order (`0`, `1`, `2`, ...).
- **Direct Floating IP vs. DNAT port forwarding**:
  - Direct EIPs use `openstack_networking_floatingip_v2` + `openstack_networking_floatingip_associate_v2` bound to a target `port_id`.
  - DNAT port forwarding uses an unassociated `openstack_networking_floatingip_v2` + one or more `openstack_networking_portforwarding_v2` rules (requires the Neutron `floating-ip-port-forwarding` extension on the target OpenStack cloud). Multiple rules can share one Floating IP on distinct `(external_port, protocol)` pairs.
  - Exclusivity, NIC IP ownership, and external-router attachment are enforced via blocking `lifecycle { precondition }` guards so invalid topologies fail fast at plan/apply time.

## Validation

```sh
tofu fmt -check -recursive infra/opentofu/modules/openstack-enterprise-range
tofu -chdir=infra/opentofu/modules/openstack-enterprise-range init -backend=false
tofu -chdir=infra/opentofu/modules/openstack-enterprise-range validate
tofu -chdir=infra/opentofu/modules/openstack-enterprise-range test -no-color
```
