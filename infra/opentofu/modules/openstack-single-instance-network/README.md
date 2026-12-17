# OpenStack shared single-instance network

Creates one tagged Neutron network, one IPv4 subnet (with DHCP and configurable DNS nameservers), one Neutron router attached to `external_network_id` (with SNAT enabled by default), one router interface, and one security group (`delete_default_rules = true`) owned completely by this workspace.

## Semantics

- **Compatibility aliases**: Outputs `network_id`, `subnet_id`, `router_id`, and `security_group_id` alongside multi-cloud aliases `vpc_id` (`= network_id`) and `vswitch_id` (`= subnet_id`), plus structured `network_profile` and `resource_inventory` objects matching `tencentcloud-single-instance-network`.
- **Security group rules**: Neutron security groups are allow-only with implicit deny when `delete_default_rules = true`. By default (`ingress_rules = []`, `allow_all_ingress = false`), ingress is closed and IPv4 egress is open (`allow_all_egress = true`). Pass explicit `ingress_rules` or set `allow_all_ingress = true` for open single-instance access.
- **Non-admin SNAT & AZ hints**: When `enable_snat = true`, `enable_snat` is omitted (`null`) so non-admin Neutron tenants use `enable_snat_by_default = True` without hitting 403 Forbidden (set `enable_snat = false` only when explicitly disabling SNAT). Nova `zone_id` is recorded as metadata only; use `network_availability_zone_hints` only on multi-AZ Neutron deployments.
- **No Floating IPs**: No Floating IP is allocated by this shared network module; per-instance Floating IPs belong to `openstack-single-instance-batch`.

## Validation

```sh
tofu fmt -check -recursive infra/opentofu/modules/openstack-single-instance-network
tofu -chdir=infra/opentofu/modules/openstack-single-instance-network init -backend=false
tofu -chdir=infra/opentofu/modules/openstack-single-instance-network validate
tofu -chdir=infra/opentofu/modules/openstack-single-instance-network test -no-color
```
