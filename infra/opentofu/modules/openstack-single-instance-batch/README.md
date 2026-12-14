# OpenStack single-instance batch

Provisions a `for_each` batch of OpenStack VMs onto an existing shared Neutron network (`openstack-single-instance-network`), with per-member Neutron ports, optional Cinder boot-from-volume, sensitive cloud-init / cloudbase-init `user_data` injection, tracking metadata for orphan cleanup, and optional Port-level Floating IP allocation.

## Key behaviors

- **Dual boot mode**: Set `boot_from_volume = false` (default) to boot directly from an ephemeral root disk using `image_id`, or `boot_from_volume = true` to create a Cinder boot volume (`source_type = "image"`, `destination_type = "volume"`, `boot_index = 0`, `delete_on_termination = true`).
- **Sensitive user_data**: Supply cloud-init / cloudbase-init payloads containing passwords via the sensitive `member_user_data` map so `for_each = var.members` remains non-sensitive and secrets stay out of outputs.
- **Port-level Floating IPs**: When `allocate_public_ip = true`, allocates `openstack_networking_floatingip_v2` from `external_network_name` (or resolves the pool name from `external_network_id`) and binds it via `openstack_networking_floatingip_associate_v2` to the member's Neutron `port_id`.
- **Clean destruction**: Every `openstack_compute_instance_v2` sets `vendor_options { detach_ports_before_destroy = true }` to avoid Neutron port-in-use conflicts during batch teardown.

## Validation

```sh
tofu fmt -check -recursive infra/opentofu/modules/openstack-single-instance-batch
tofu -chdir=infra/opentofu/modules/openstack-single-instance-batch init -backend=false
tofu -chdir=infra/opentofu/modules/openstack-single-instance-batch validate
tofu -chdir=infra/opentofu/modules/openstack-single-instance-batch test -no-color
```
