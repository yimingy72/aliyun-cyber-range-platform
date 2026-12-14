locals {
  resolved_private_ip = try(openstack_networking_port_v2.platform.all_fixed_ips[0], "") != "" ? openstack_networking_port_v2.platform.all_fixed_ips[0] : (trimspace(var.fixed_ip) != "" ? trimspace(var.fixed_ip) : openstack_compute_instance_v2.platform.access_ip_v4)
  resolved_ssh_target = local.effective_floating_ip != null ? local.effective_floating_ip : local.resolved_private_ip
  resolved_public_host = (
    trimspace(var.public_hostname) != ""
    ? trimspace(var.public_hostname)
    : local.resolved_ssh_target
  )
}

output "host_instance_id" {
  description = "Created Nova instance UUID of the platform host."
  value       = openstack_compute_instance_v2.platform.id
}

output "port_id" {
  description = "Neutron port UUID of the platform host."
  value       = openstack_networking_port_v2.platform.id
}

output "private_ip" {
  description = "Private IPv4 address assigned to the platform host."
  value       = local.resolved_private_ip
}

output "floating_ip" {
  description = "Public Floating IPv4 address associated with the platform host, or null if private-only."
  value       = local.effective_floating_ip
  depends_on  = [openstack_networking_floatingip_associate_v2.platform]
}

output "floating_ip_id" {
  description = "Allocated Floating IP UUID (null when reusing existing_floating_ip or disabled)."
  value       = var.allocate_floating_ip ? openstack_networking_floatingip_v2.platform[0].id : null
}

output "data_volume_id" {
  description = "Persistent Cinder data volume UUID attached to the platform host at boot."
  value       = local.effective_data_volume_id
  depends_on  = [openstack_compute_instance_v2.platform]
}

output "data_volume_device" {
  description = "Expected fallback block device path for the persistent Cinder data volume (cloud-init prioritizes by-id/serial lookup)."
  value       = var.data_volume_device
}

output "data_mount_path" {
  description = "Host mount directory initialized by cloud-init for persistent platform data."
  value       = var.data_mount_path
}

output "network_id" {
  description = "Neutron network UUID used by the platform host."
  value       = local.effective_network_id
}

output "subnet_id" {
  description = "Neutron subnet UUID used by the platform host."
  value       = local.effective_subnet_id
}

output "router_id" {
  description = "Created Neutron router UUID (null when create_network = false)."
  value       = local.effective_router_id
}

output "security_group_id" {
  description = "Security group UUID protecting the platform host."
  value       = openstack_networking_secgroup_v2.platform.id
}

output "ssh_command" {
  description = "Ready-to-use SSH command to connect to the platform host."
  value       = "ssh ${var.ssh_user}@${local.resolved_ssh_target}"
  depends_on  = [openstack_networking_floatingip_associate_v2.platform]
}

output "public_url" {
  description = "Platform entrypoint URL constructed from public_hostname or Floating IP."
  value       = "${var.public_scheme}://${local.resolved_public_host}"
  depends_on  = [openstack_networking_floatingip_associate_v2.platform]
}
