output "pool_infrastructure" {
  description = "Shared container host pool infrastructure contract consumed by ContainerHostPoolService (Nova API dynamic host lifecycle)."
  value = {
    pool_id                               = var.pool_id
    resource_name_prefix                  = var.resource_name_prefix
    management_network_id                 = local.management_network_id
    management_subnet_id                  = local.management_subnet_id
    management_subnet_cidr                = var.management_subnet_cidr
    management_security_group_id          = local.management_security_group_id
    keypair_name                          = local.keypair_name
    server_group_id                       = local.server_group_id
    server_group_policy                   = var.server_group_policy
    docker_tls_port                       = var.docker_tls_port
    docker_mtu                            = var.docker_mtu
    docker_data_disk_device               = var.docker_data_disk_device
    docker_data_disk_size_gb              = var.docker_data_disk_size_gb
    control_plane_cidrs                   = var.control_plane_cidrs
    bootstrap_endpoint_url                = var.bootstrap_endpoint_url
    docker_tls_ca_cert_pem                = var.docker_tls_ca_cert_pem
    single_container_proxy_port_min       = var.single_container_proxy_port_min
    single_container_proxy_port_max       = var.single_container_proxy_port_max
    single_container_tcp_forward_port_min = var.single_container_tcp_forward_port_min
    single_container_tcp_forward_port_max = var.single_container_tcp_forward_port_max
    owned_management_network              = var.create_management_network
    owned_management_security_group       = var.create_management_security_group
    owned_keypair                         = var.create_keypair
    owned_server_group                    = var.create_server_group
    runtime_host_defaults = {
      golden_image_id                = var.golden_image_id
      flavor_id                      = var.default_flavor_id
      flavor_name                    = var.default_flavor_name
      availability_zone              = var.availability_zone
      boot_from_volume               = var.default_boot_from_volume
      volume_size_gb                 = var.default_volume_size_gb
      volume_type                    = var.default_volume_type
      docker_data_disk_device        = var.docker_data_disk_device
      docker_data_disk_size_gb       = var.docker_data_disk_size_gb
      docker_mtu                     = var.docker_mtu
      private_registry_url           = var.private_registry_url
      min_warm_hosts                 = var.min_warm_hosts
      max_pool_hosts                 = var.max_pool_hosts
      idle_ttl_seconds               = var.idle_ttl_seconds
      max_single_containers_per_host = var.max_single_containers_per_host
    }
  }
}

output "cloud_init_template_path" {
  description = "Relative module path to the hardened offline-ready cloud-init bootstrap template (single-use token TLS fetch, zero private keys in user_data)."
  value       = "templates/container-host-cloud-init.yaml.tftpl"
}
