mock_provider "openstack" {
  mock_data "openstack_networking_network_v2" {
    defaults = {
      id = "ext-resolved-by-name-9999"
    }
  }
  mock_resource "openstack_networking_network_v2" {
    defaults = {
      id = "net-platform-0001"
    }
  }
  mock_resource "openstack_networking_subnet_v2" {
    defaults = {
      id = "sub-platform-0001"
    }
  }
  mock_resource "openstack_networking_router_v2" {
    defaults = {
      id          = "rtr-platform-0001"
      enable_snat = true
    }
  }
  mock_resource "openstack_networking_router_interface_v2" {
    defaults = {
      id = "rif-platform-0001"
    }
  }
  mock_resource "openstack_networking_secgroup_v2" {
    defaults = {
      id = "sg-platform-0001"
    }
  }
  mock_resource "openstack_networking_port_v2" {
    defaults = {
      id            = "port-platform-0001"
      all_fixed_ips = ["10.200.0.10"]
    }
  }
  mock_resource "openstack_blockstorage_volume_v3" {
    defaults = {
      id = "vol-platform-0001"
    }
  }
  mock_resource "openstack_compute_instance_v2" {
    defaults = {
      id           = "srv-platform-0001"
      access_ip_v4 = "10.200.0.10"
    }
  }
  mock_resource "openstack_networking_floatingip_v2" {
    defaults = {
      id      = "fip-platform-0001"
      address = "198.51.100.88"
    }
  }
  mock_resource "openstack_networking_floatingip_associate_v2" {
    defaults = {
      id = "fipa-platform-0001"
    }
  }
}

variables {
  region                = "RegionOne"
  availability_zone     = "nova"
  external_network_id   = "ext-platform-9999"
  external_network_name = "public"
  image_id              = "img-ubuntu-2404"
  flavor_name           = "8c16g"
  ssh_allowed_cidrs     = ["203.0.113.0/24"]
  data_volume_size_gb   = 150
  admin_ssh_public_keys = ["ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFixtureKey ops@example"]
}

run "resolves_router_external_network_id_from_external_network_name_and_allows_all_port_extra_rule" {
  command = plan
  variables {
    external_network_id   = ""
    external_network_name = "public"
    extra_ingress_rules = [
      { key = "all-tcp-mgmt", protocol = "tcp", cidr = "10.0.0.0/8", description = "All TCP from admin subnet" },
    ]
  }

  assert {
    condition     = openstack_networking_router_v2.platform[0].external_network_id == "ext-resolved-by-name-9999" && openstack_networking_secgroup_rule_v2.ingress["extra-all-tcp-mgmt"].port_range_min == null && openstack_networking_secgroup_rule_v2.ingress["extra-all-tcp-mgmt"].port_range_max == null
    error_message = "Router must resolve external_network_id from external_network_name and extra_ingress_rules with omitted ports must plan without coalesce errors."
  }
}

run "reuses_existing_network_and_data_volume_offline_mode" {
  command = plan
  variables {
    create_network          = false
    existing_network_id     = "net-existing-0001"
    existing_subnet_id      = "sub-existing-0001"
    existing_data_volume_id = "vol-existing-0001"
    boot_from_volume        = true
    install_docker          = false
    public_hostname         = "range.example.edu.cn"
  }

  assert {
    condition     = length(openstack_networking_network_v2.platform) == 0 && length(openstack_networking_router_v2.platform) == 0 && length(openstack_blockstorage_volume_v3.data) == 0 && openstack_compute_instance_v2.platform.block_device[0].destination_type == "volume" && openstack_compute_instance_v2.platform.block_device[1].uuid == "vol-existing-0001"
    error_message = "Reuse mode must skip creating network/router/volume and attach existing_data_volume_id via block_device."
  }

  assert {
    condition     = strcontains(openstack_compute_instance_v2.platform.user_data, "INSTALL_DOCKER=\"false\"")
    error_message = "Offline mode must disable online Docker package installation in cloud-init."
  }
}

run "rejects_reuse_network_without_existing_ids" {
  command = plan
  variables {
    create_network = false
  }
  expect_failures = [openstack_networking_port_v2.platform]
}

run "provisions_dedicated_network_host_atomic_block_device_and_floating_ip" {
  command = apply

  assert {
    condition     = length(openstack_networking_network_v2.platform) == 1 && length(openstack_networking_router_v2.platform) == 1 && openstack_networking_router_v2.platform[0].enable_snat != false && length(openstack_blockstorage_volume_v3.data) == 1
    error_message = "Default deployment must provision dedicated network, non-admin default SNAT router, and Cinder data volume."
  }

  assert {
    condition     = length(openstack_compute_instance_v2.platform.block_device) == 2 && openstack_compute_instance_v2.platform.block_device[0].boot_index == 0 && openstack_compute_instance_v2.platform.block_device[0].destination_type == "local" && openstack_compute_instance_v2.platform.block_device[1].boot_index == -1 && openstack_compute_instance_v2.platform.block_device[1].source_type == "volume" && openstack_compute_instance_v2.platform.block_device[1].uuid == "vol-platform-0001" && !openstack_compute_instance_v2.platform.block_device[1].delete_on_termination
    error_message = "Data volume must be attached atomically at boot via block_device with delete_on_termination = false."
  }

  assert {
    condition     = output.floating_ip == "198.51.100.88" && output.ssh_command == "ssh ubuntu@198.51.100.88" && output.public_url == "https://198.51.100.88" && output.data_volume_id == "vol-platform-0001"
    error_message = "Outputs must report Floating IP, ssh_command, public_url, and data_volume_id."
  }

  assert {
    condition     = strcontains(openstack_compute_instance_v2.platform.user_data, "blkid -o value -s PTTYPE") && strcontains(openstack_compute_instance_v2.platform.user_data, "wipefs -n") && strcontains(openstack_compute_instance_v2.platform.user_data, "systemctl daemon-reload") && strcontains(openstack_compute_instance_v2.platform.user_data, "mkfs.ext4 -F -L cyber-range-data") && !strcontains(openstack_compute_instance_v2.platform.user_data, "-FF") && !strcontains(openstack_compute_instance_v2.platform.user_data, "chown -R") && strcontains(openstack_compute_instance_v2.platform.user_data, "\nssh_authorized_keys:\n")
    error_message = "Rendered cloud-init must guard formatting with 4 blank-disk checks before single -F mkfs.ext4 (never -FF), avoid chown -R, and use top-level ssh_authorized_keys for default ubuntu user."
  }
}

run "ignores_user_data_drift_after_apply_without_replacing_host" {
  command = plan
  variables {
    timezone       = "UTC"
    install_docker = false
  }

  assert {
    condition     = openstack_compute_instance_v2.platform.id == "srv-platform-0001" && strcontains(openstack_compute_instance_v2.platform.user_data, "timezone: Asia/Shanghai")
    error_message = "Post-bootstrap user_data changes must be ignored so the platform host is never accidentally replaced."
  }
}
